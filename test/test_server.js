// Server in SINGLE_USER mode — the self-hosting configuration: one implicit space, no
// expiry, no quotas, "/" is the hike list. Covers upload/session mapping, the map page
// and its inline JS, Pause waypoints, displacement speed, and per-track delete.
// test_spaces.js covers the same server in multi-user mode.
// Run: node test/test_server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const { suite } = require('./sim');

const PORT = 8171;
process.env.PORT = String(PORT);
process.env.DATA_DIR = path.join(__dirname, '.tmp-data');
process.env.PUBLIC_URL = 'http://127.0.0.1:' + PORT;
process.env.SINGLE_USER = '1';
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
require(path.join(__dirname, '..', 'server', 'server.js'));

const T = suite('server');
function req(method, p, body) {
  return new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, method: method, path: p,
      headers: { 'Content-Type': 'application/gpx+xml' } },
      (resp) => { let d = ''; resp.on('data', (c) => d += c); resp.on('end', () => res({ status: resp.statusCode, headers: resp.headers, body: d })); });
    r.on('error', rej); if (body) r.write(body); r.end();
  });
}
const FIX = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8');

setTimeout(async () => {
  try {
    // synthetic track with one Marker and one Pause waypoint
    let gpx = '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="PebbleGPS" xmlns="http://www.topografix.com/GPX/1/1">\n' +
      '<wpt lat="45.000000" lon="-30.000000"><ele>10.0</ele><time>2026-07-03T15:00:00Z</time><name>Marker 1</name><sym>Flag, Blue</sym></wpt>\n' +
      '<wpt lat="45.001000" lon="-30.000500"><ele>12.0</ele><time>2026-07-03T15:05:00Z</time><name>Pause 1</name><sym>Parking Area</sym></wpt>\n' +
      '<trk><trkseg>\n';
    for (let i = 0; i < 24; i++)
      gpx += '<trkpt lat="' + (45 + i * 0.0002).toFixed(6) + '" lon="-30.0"><ele>' + (10 + i * 3) +
             '</ele><time>' + new Date(Date.UTC(2026, 6, 3, 15, i % 50, (i * 7) % 60)).toISOString().replace(/\.\d{3}Z/, 'Z') + '</time></trkpt>\n';
    gpx += '</trkseg></trk>\n</gpx>\n';

    const sess = 'aa11bb22cc';
    const up = await req('POST', '/upload?sid=' + sess, gpx);
    const sid = (JSON.parse(up.body).url || '').split('/t/')[1];
    T.check('POST /upload returns a track URL', up.status === 200 && /^[a-f0-9]{12}$/.test(sid || ''), sid);
    T.check('the public id is not the session key', sid !== sess);
    const again = await req('POST', '/upload?sid=' + sess, gpx);
    T.check('same session key maps back to the same track', JSON.parse(again.body).url.endsWith(sid));
    const files = fs.readdirSync(process.env.DATA_DIR);
    T.check('same session overwrites one entry (+ .bak)',
            files.filter((f) => f.endsWith('.gpx')).length === 1 && files.some((f) => f.endsWith('.bak')));

    const home = (await req('GET', '/')).body;
    T.check('homepage lists distance and gain', /\d+(\.\d+)? mi/.test(home) && /↑\d+ ft/.test(home));
    T.check('homepage shows the deploy marker', /server\.js: \d{4}-\d\d-\d\d/.test(home));
    T.check('self-hosted mode is stated in the footer', home.indexOf('self-hosted') > 0);
    const lat = await req('GET', '/latest');
    T.check('/latest redirects to the newest map', lat.status === 302 && lat.headers.location === '/m/' + sid);

    const mp = (await req('GET', '/m/' + sid)).body;
    const inline = [...mp.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]).find((s) => s.includes('var TRK'));
    let compiles = true; try { new Function(inline); } catch (e) { compiles = false; console.log('    ' + e.message); }
    T.check('map page inline JS compiles', compiles);
    T.check('Pause waypoints drawn distinctly from markers',
            mp.indexOf("nm.indexOf('Pause')===0") > 0 && mp.indexOf('circleMarker') > 0);
    T.check('elevation profile + speed scrubber present', mp.indexOf('id="prof"') > 0 && mp.indexOf("' mph'") > 0);

    // real jittery track: displacement-based speed must not show impossible values
    const real = FIX('jitter-speed.gpx');
    const rid = JSON.parse((await req('POST', '/upload', real)).body).url.split('/t/')[1];
    const rmp = (await req('GET', '/m/' + rid)).body;
    const SAMP = JSON.parse(rmp.match(/var SAMP=(\[\[.*?\]\]);/)[1]);
    const sp = SAMP.map((s) => s[5]).filter((v) => v > 0);
    T.check('real track: no speed above 12 mph (jitter suppressed)', Math.max(...sp) <= 120,
            'max ' + (Math.max(...sp) / 10).toFixed(1) + ' mph');

    // ---- delete one track (button + confirmation on the pages, real removal here) ----
    const home2 = (await req('GET', '/')).body;
    T.check('list has a delete button per row', /class="del"[^>]*onclick="del\(/.test(home2));
    T.check('delete confirm names the track', home2.indexOf('Delete this track permanently?') > 0);
    const view2 = (await req('GET', '/t/' + sid)).body;
    T.check('viewer has a Delete button', view2.indexOf('Delete</button>') > 0 &&
            view2.indexOf('Delete this hike permanently?') > 0);
    let inline2 = [...view2.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]).find((x) => x.includes('function del()'));
    let ok2 = true; try { new Function(inline2); } catch (e) { ok2 = false; console.log('    ' + e.message); }
    T.check('viewer inline JS compiles', ok2);

    // a name with an apostrophe must not break the inline script (it used to)
    await req('POST', '/name/' + sid, "Bob's <b>walk</b>");
    const view3 = (await req('GET', '/t/' + sid)).body;
    let inline3 = [...view3.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]).find((x) => x.includes('function del()'));
    let ok3 = true; try { new Function(inline3); } catch (e) { ok3 = false; console.log('    ' + e.message); }
    T.check("apostrophe in a hike name keeps the inline JS valid", ok3);
    T.check('...and cannot inject a script tag', inline3.indexOf('<b>') === -1);

    const before = fs.readdirSync(process.env.DATA_DIR).filter((f) => f.startsWith(sid)).length;
    const del = await req('POST', '/del/' + sid);
    const after = fs.readdirSync(process.env.DATA_DIR).filter((f) => f.startsWith(sid)).length;
    T.check('POST /del removes the track and every sidecar', del.status === 200 && before > 1 && after === 0,
            before + ' files -> ' + after);
    T.check('deleted track 404s afterwards', (await req('GET', '/t/' + sid)).status === 404);
    T.check('deleting a non-existent id 404s', (await req('POST', '/del/ffffffffff')).status === 404);

    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
    process.exit(T.done() ? 0 : 1);
  } catch (e) { console.error(e); process.exit(1); }
}, 300);
