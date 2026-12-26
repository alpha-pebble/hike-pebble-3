// v3.0 multi-user mode: spaces, tiers, quotas, validation, admin, headers.
// test_server.js covers the same server in SINGLE_USER mode.
// Run: node test/test_spaces.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const { suite } = require('./sim');

const PORT = 8172;
const ADMIN = 'test-admin-token';
process.env.PORT = String(PORT);
process.env.DATA_DIR = path.join(__dirname, '.tmp-spaces');
process.env.PUBLIC_URL = 'http://127.0.0.1:' + PORT;
process.env.ADMIN_TOKEN = ADMIN;
process.env.SRC_URL = 'https://example.invalid/src';
delete process.env.SINGLE_USER;
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
require(path.join(__dirname, '..', 'server', 'server.js'));

const T = suite('spaces');
function req(method, p, body, headers) {
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, method: method, path: p,
      headers: Object.assign({ 'Content-Type': 'application/gpx+xml' }, headers || {}) },
      (resp) => { let d = ''; resp.on('data', (c) => d += c);
        resp.on('end', () => res({ status: resp.statusCode, headers: resp.headers, body: d })); });
    r.on('error', rej); if (body) r.write(body); r.end();
  });
}
// a valid track: n points, plausible coordinates, optional extra padding
function gpxOf(n, pad) {
  let g = '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<gpx version="1.1" creator="PebbleGPS v3.0" xmlns="http://www.topografix.com/GPX/1/1">\n' +
          '<trk><trkseg>\n';
  for (let i = 0; i < n; i++)
    g += '<trkpt lat="' + (45 + i * 0.0002).toFixed(6) + '" lon="-30.000000"><ele>' +
         (10 + (i % 40)) + '.0</ele><time>2026-09-04T10:' + String(i % 60).padStart(2, '0') +
         ':00Z</time></trkpt>\n';
  g += '</trkseg></trk>\n';
  if (pad) g += '<!-- ' + 'x'.repeat(pad) + ' -->\n';
  return g + '</gpx>\n';
}
const J = (r) => { try { return JSON.parse(r.body); } catch (e) { return {}; } };

setTimeout(async () => {
  try {
    // ---- 1. first upload mints a space ----
    const a1 = await req('POST', '/upload?sid=sess1', gpxOf(20));
    const A = J(a1);
    T.check('first upload succeeds and returns JSON', a1.status === 200 && !!A.url, a1.status + ' ' + a1.body.slice(0, 60));
    T.check('a space was minted, 10 chars base32', /^[A-Z2-7]{10}$/.test(A.space || ''), A.space);
    T.check('response carries the space URL', A.spaceUrl === 'http://127.0.0.1:' + PORT + '/u/' + A.space);
    T.check('new space is a guest with a retention window', A.tier === 'guest' && A.keepDays === 7,
            A.tier + ' / ' + A.keepDays + ' d');
    const idA = A.url.split('/t/')[1];
    T.check('track id is random, not the session key', idA !== 'sess1' && /^[a-f0-9]{12}$/.test(idA), idA);

    // ---- 2. same session overwrites one entry; a new session makes a new one ----
    const a2 = J(await req('POST', '/upload?sid=sess1', gpxOf(25), { 'X-Space': A.space }));
    T.check('same session key overwrites the same track', a2.url === A.url, a2.url);
    const a3 = J(await req('POST', '/upload?sid=sess2', gpxOf(20), { 'X-Space': A.space }));
    T.check('a new session key makes a new track', a3.url !== A.url && !!a3.url);
    T.check('...in the same space', a3.space === A.space);

    // ---- 3. lowercase space id is accepted (typed by a human) ----
    const a4 = J(await req('POST', '/upload?sid=sess3', gpxOf(20), { 'X-Space': A.space.toLowerCase() }));
    T.check('space id is case-insensitive', a4.space === A.space, a4.space);

    // ---- 4. isolation ----
    const B = J(await req('POST', '/upload?sid=other', gpxOf(20)));
    T.check('a second install gets a different space', B.space && B.space !== A.space);
    const listA = (await req('GET', '/u/' + A.space)).body;
    const listB = (await req('GET', '/u/' + B.space)).body;
    T.check('space A lists its own tracks', (listA.match(/\/t\/[a-f0-9]{12}/g) || []).length === 3,
            (listA.match(/\/t\/[a-f0-9]{12}/g) || []).length + ' tracks');
    T.check('space B does not see A tracks', listB.indexOf(idA) === -1);
    T.check('unknown space is 404', (await req('GET', '/u/ZZZZZZZZZZ')).status === 404);

    // A QR encodes uppercase (alphanumeric mode has no lowercase), so scanning one
    // requests /U/CODE. The browser lowercases the host but never the path.
    const upper = await req('GET', '/U/' + A.space);
    T.check('scanning the QR (/U/CODE) is not a 404',
            upper.status === 301 && upper.headers.location === '/u/' + A.space,
            upper.status + ' -> ' + upper.headers.location);
    const lowerCode = await req('GET', '/u/' + A.space.toLowerCase());
    T.check('a hand-typed lowercase code redirects to canonical too',
            lowerCode.status === 301 && lowerCode.headers.location === '/u/' + A.space);
    T.check('the canonical form serves the page directly',
            (await req('GET', '/u/' + A.space)).status === 200);
    T.check('/QR/CODE works for the same reason',
            (await req('GET', '/QR/' + A.space)).status === 200);

    // ---- 5. no global listing, and no global "latest" ----
    const root = (await req('GET', '/')).body;
    T.check('root is the splash, not a track list', root.indexOf('Test server') > 0 && root.indexOf(idA) === -1);
    T.check('splash states the retention and links the sources',
            root.indexOf('deleted after 7 days') > 0 && root.indexOf('example.invalid/src') > 0);
    T.check('/latest is disabled in multi-user mode', (await req('GET', '/latest')).status === 404);

    // ---- 6. upload validation ----
    T.check('rejects non-GPX', (await req('POST', '/upload', 'hello there')).status === 400);
    // one point is a real recording (start, change your mind, stop) and the map page
    // has handled it since v2.0 — rejecting it broke a first real-world test
    T.check('accepts a 1-point track', (await req('POST', '/upload?sid=onept', gpxOf(1))).status === 200);
    T.check('rejects a track with no points at all',
            (await req('POST', '/upload', gpxOf(0))).status === 400);
    const junk = await req('POST', '/upload', gpxOf(2, 200000));
    T.check('rejects padding smuggled into a valid track', junk.status === 400, junk.body);
    const big = await req('POST', '/upload', gpxOf(40000));
    T.check('rejects a body over the 2 MB cap', big.status === 413, big.status);
    let bad = gpxOf(5).replace('lat="45.000000"', 'lat="991.0"');
    T.check('rejects out-of-range coordinates', (await req('POST', '/upload', bad)).status === 400);

    // ---- 7. headers and robots ----
    const h = (await req('GET', '/')).headers;
    // Both constraints at once: origin-only keeps the space id (which lives in the path)
    // out of tile requests, while still telling OSM who is asking. no-referrer satisfied
    // the first and failed the second, and their servers blocked us for it.
    T.check('Referrer-Policy: strict-origin - origin identifies us, path stays private',
            h['referrer-policy'] === 'strict-origin');
    T.check('X-Robots-Tag noindex', /noindex/.test(h['x-robots-tag'] || ''));
    T.check('nosniff + CSP present', h['x-content-type-options'] === 'nosniff' && !!h['content-security-policy']);
    T.check('CSP allows the Leaflet CDN and OSM tiles',
            /unpkg\.com/.test(h['content-security-policy']) &&
            /tile\.openstreetmap\.org/.test(h['content-security-policy']));
    const lic = await req('GET', '/license');
    T.check('the instance serves its own license, linked from every footer',
            lic.status === 200 && /I DO NOT CARE LICENSE/.test(lic.body) &&
            root.indexOf('href="/license"') > 0);
    const rb = await req('GET', '/robots.txt');
    T.check('robots.txt disallows everything', rb.status === 200 && /Disallow: \//.test(rb.body));

    // ---- 8. guest quota ----
    const q = J(await req('POST', '/upload?sid=q0', gpxOf(20)));
    for (let i = 1; i < 20; i++) await req('POST', '/upload?sid=q' + i, gpxOf(20), { 'X-Space': q.space });
    const over = await req('POST', '/upload?sid=q99', gpxOf(20), { 'X-Space': q.space });
    T.check('guest space caps at 20 tracks', over.status === 507, over.status + ' ' + over.body);
    const stillOk = await req('POST', '/upload?sid=q0', gpxOf(22), { 'X-Space': q.space });
    T.check('...but updating an existing track still works', stillOk.status === 200);

    // ---- 9. admin ----
    T.check('admin is invisible without the token', (await req('GET', '/admin')).status === 404);
    const adm = await req('GET', '/admin', null, { 'X-Admin': ADMIN });
    T.check('admin lists the spaces', adm.status === 200 && adm.body.indexOf(A.space) > 0 &&
            adm.body.indexOf(B.space) > 0);
    T.check('admin shows tier, size and last IP columns',
            /<th>tier<\/th>/.test(adm.body) && /<th>last IP<\/th>/.test(adm.body));
    T.check('admin ?t=token sets a cookie and redirects',
            (await req('GET', '/admin?t=' + ADMIN)).status === 302);

    await req('POST', '/admin/tier/' + B.space, 'friend', { 'X-Admin': ADMIN });
    const bFriend = J(await req('POST', '/upload?sid=other', gpxOf(20), { 'X-Space': B.space }));
    T.check('promoted space becomes a friend with no expiry',
            bFriend.tier === 'friend' && bFriend.keepDays === 0, bFriend.tier);
    const listB2 = (await req('GET', '/u/' + B.space)).body;
    T.check('friend list says kept indefinitely', listB2.indexOf('kept indefinitely') > 0);

    await req('POST', '/admin/block/' + q.space, '1', { 'X-Admin': ADMIN });
    const blocked = await req('POST', '/upload?sid=q0', gpxOf(20), { 'X-Space': q.space });
    T.check('blocked space cannot upload', blocked.status === 403, blocked.status);

    const filesBefore = fs.readdirSync(process.env.DATA_DIR).filter((f) => f.endsWith('.gpx')).length;
    const dropped = await req('POST', '/admin/drop/' + q.space, '', { 'X-Admin': ADMIN });
    const filesAfter = fs.readdirSync(process.env.DATA_DIR).filter((f) => f.endsWith('.gpx')).length;
    T.check('admin drop removes the space and all its tracks',
            dropped.status === 200 && filesAfter === filesBefore - 20,
            filesBefore + ' -> ' + filesAfter);
    T.check('dropped space 404s', (await req('GET', '/u/' + q.space)).status === 404);
    T.check('uploading to a dropped space 404s',
            (await req('POST', '/upload?sid=x', gpxOf(20), { 'X-Space': q.space })).status === 404);

    // ---- 9b. the QR endpoint the phone relays to the watch ----
    const qrr = await req('GET', '/qr/' + A.space);
    const qj = JSON.parse(qrr.body);
    T.check('GET /qr/<space> returns a packed matrix', qrr.status === 200 && qj.size === 25 &&
            Buffer.from(qj.bits, 'base64').length === 79, qj.size + ' / ' +
            Buffer.from(qj.bits || '', 'base64').length + ' bytes');
    T.check('the encoded text is the uppercase space URL',
            qj.text === ('http://127.0.0.1:' + PORT + '/u/' + A.space).toUpperCase(), qj.text);
    T.check('/qr for an unknown space is 404', (await req('GET', '/qr/ZZZZZZZZZZ')).status === 404);
    T.check('the space page offers the same QR as inline SVG',
            listA.indexOf('<svg') > 0 || (await req('GET', '/u/' + A.space)).body.indexOf('<svg') > 0);

    // ---- 9c. a shared link lets you look, not touch ----
    const vis = { '/t/': (await req('GET', '/t/' + idA)).body, '/m/': (await req('GET', '/m/' + idA)).body };
    T.check('a visitor sees no Delete, Rename or DEM button',
            !/onclick="(del|rn)\(\)"/.test(vis['/t/']) && vis['/m/'].indexOf('id="dembtn"') === -1);
    for (const act of ['name', 'dem', 'del'])
      T.check('a visitor cannot POST /' + act, (await req('POST', '/' + act + '/' + idA, 'x')).status === 403);
    T.check('...nor with somebody else\'s space',
            (await req('POST', '/del/' + idA, '', { 'X-Space': B.space })).status === 403);
    const ck = String((await req('GET', '/u/' + A.space)).headers['set-cookie'] || '').split(';')[0];
    const mine = (await req('GET', '/t/' + idA, null, { Cookie: ck })).body;
    T.check('opening your own list is what makes you the owner', /onclick="del\(\)"/.test(mine) &&
            mine.indexOf("location.href='/u/" + A.space + "'") > 0, ck);
    T.check('the owner can rename', (await req('POST', '/name/' + idA, 'Lake loop', { Cookie: ck })).status === 200);
    T.check('...and delete', (await req('POST', '/del/' + idA, '', { 'X-Space': A.space })).status === 200 &&
            (await req('GET', '/t/' + idA)).status === 404);

    // ---- 9d. nothing a stranger sends may take the server down ----
    T.check('"GET //" is a 400, not a crash', (await req('GET', '//')).status === 400);
    const t0 = Date.now();
    const open = await req('POST', '/upload', '<gpx>' + '<trkpt lat="1" lon="2">'.repeat(85000));
    T.check('2 MB of unclosed points is refused at once', open.status === 400 && Date.now() - t0 < 2000,
            (Date.now() - t0) + ' ms');
    T.check('...and the server is still there', (await req('GET', '/')).status === 200);
    T.check('Strava stays off in multi-user mode', (await req('GET', '/strava/auth')).status === 404);
    T.check('tiles are credited with a link to the copyright page',
            vis['/m/'].indexOf('openstreetmap.org/copyright') > 0);

    // ---- 9e. a hike uploaded late keeps its own date ----
    const day = (ms) => new Date(ms).toISOString().slice(0, 10);
    const past = Date.now() - 3 * 86400000;
    const dated = (t) => gpxOf(20).replace(/<time>[^<]*<\/time>/g, '')
      .replace(/<\/ele>/g, '</ele><time>' + new Date(t).toISOString().slice(0, 19) + 'Z</time>');
    const late = J(await req('POST', '/upload?sid=late', dated(past)));
    const lateList = (await req('GET', '/u/' + late.space)).body;
    T.check('a hike sent three days late is listed under its own day', (lateList.match(/<li>.*?<\/li>/g) || [])
            .map((r) => (r.match(/\d{4}-\d\d-\d\d/) || [])[0]).join() === day(past), day(past));
    T.check('...but its 7 days count from the upload', /7 d left/.test(lateList));
    const lateFile = await req('GET', '/d/' + late.url.split('/t/')[1]);
    T.check('...and the file name agrees', String(lateFile.headers['content-disposition'])
            .indexOf(day(past).replace(/-/g, '')) > 0, lateFile.headers['content-disposition']);
    const odd = J(await req('POST', '/upload?sid=odd', dated(Date.UTC(2099, 0)), { 'X-Space': late.space }));
    T.check('a clock from the future is not believed', !!odd.url &&
            (await req('GET', '/u/' + late.space)).body.indexOf('2099') < 0);

    // ---- 10. guest tracks expire, friends do not ----
    const exp = J(await req('POST', '/upload?sid=old', gpxOf(20)));
    const oldId = exp.url.split('/t/')[1];
    const eightDays = Date.now() - 8 * 86400000;
    fs.utimesSync(path.join(process.env.DATA_DIR, oldId + '.gpx'), eightDays / 1000, eightDays / 1000);
    const bId = bFriend.url.split('/t/')[1];
    fs.utimesSync(path.join(process.env.DATA_DIR, bId + '.gpx'), eightDays / 1000, eightDays / 1000);
    await req('GET', '/admin', null, { 'X-Admin': ADMIN });          // forces a sweep
    T.check('an 8-day-old guest track is gone', (await req('GET', '/t/' + oldId)).status === 404);
    T.check('an 8-day-old friend track survives', (await req('GET', '/t/' + bId)).status === 200);

    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
    process.exit(T.done() ? 0 : 1);
  } catch (e) { console.error(e); process.exit(1); }
}, 300);
