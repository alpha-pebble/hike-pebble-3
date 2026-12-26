// ============================================================================
// Hike Pebble 3 backend: takes the GPX the phone uploads, keeps it, shows it on a map.
// No dependencies and no database. Run: node server.js   (Node 18+, needs qr.js next to it)
//
// Running it for yourself? Set SINGLE_USER=1 and read no further: "/" is your hike list.
//
// Pages
//   GET  /             the list (SINGLE_USER), or a page about this server
//   GET  /u/<space>    one install's private list; the 10-character space is the credential
//   GET  /t/<id>       one hike: download, copy, rename, delete
//   GET  /m/<id>       its map and elevation profile
//   GET  /d/<id>       its .gpx
//   GET  /latest       302 to the newest map (SINGLE_USER)
//   GET  /admin        spaces: promote, block, drop (needs ADMIN_TOKEN)
// For the phone
//   POST /upload[?sid=<key>]   body = GPX, X-Space / X-Token headers -> JSON { url, space, ... }
//        sid is the phone's session key: copies of one hike overwrite one entry
//   GET  /qr/<space>   the space's address as a QR bitmap the watch can draw
// For the pages (only for whoever owns the hike)
//   POST /name/<id> · /del/<id> · /dem/<id>
//   GET  /strava/auth · /strava/callback · POST /strava/send/<id>   (SINGLE_USER, needs keys)
//
// Environment
//   PORT (8080) · DATA_DIR (./data) · PUBLIC_URL (https://your.host, what the watch is told)
//   SINGLE_USER=1   self-hosting: one list, nothing expires, no quotas
//   UPLOAD_TOKEN    uploads must send the same value in X-Token
//   TTL_HOURS       expiry for non-guest hikes; 0 (default) keeps them forever
//   TILE_URL · TILE_ATTRIB   map tiles; OpenStreetMap by default, see the tile policy at
//                   operations.osmfoundation.org/policies/tiles before pointing a crowd at it
//   ADMIN_TOKEN · OWNER_SPACE · SRC_URL   for a public instance
//   STRAVA_CLIENT_ID · STRAVA_CLIENT_SECRET   (callback = <PUBLIC_URL>/strava/callback)
//   OPENTOPO_URL · OPENMETEO_URL   the elevation providers
// ============================================================================

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const qrcode = require('./qr.js');

const VERSION = '3.1';
const PORT = process.env.PORT || 8080;

// ---------------------------------------------------------------------------
// SINGLE_USER=1 is the self-hosting mode: one implicit space, no expiry, no
// quotas, no admin, and "/" is your hike list instead of a splash. Multi-user
// mode is what the public instance runs. Both share one code path; the flag
// only changes policy, so there is never a second implementation to keep in sync.
// ---------------------------------------------------------------------------
const SINGLE_USER = process.env.SINGLE_USER === '1';
const LOCAL_SPACE = 'LOCALLOCAL';               // the implicit space in SINGLE_USER mode
const OWNER_SPACE = (process.env.OWNER_SPACE || '').toUpperCase();
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const SRC_URL = process.env.SRC_URL || '';      // shown on the splash if set

const TTL_MS = (Number(process.env.TTL_HOURS) || 0) * 3600 * 1000;   // 0 = keep forever
const MAX_BYTES = 2 * 1024 * 1024;              // a 15000-point GPX is ~1.6 MB
// guest policy (friends and the owner are exempt from all of it)
const GUEST_TTL_MS      = 7 * 24 * 3600 * 1000;
const GUEST_MAX_TRACKS  = 20;
const GUEST_MAX_BYTES   = 10 * 1024 * 1024;
const GLOBAL_MAX_BYTES  = 5 * 1024 * 1024 * 1024;
// DEM proxies a third-party API that allows 1000 requests a day and one a second. One
// request covers 100 points, so the server's budget is counted in requests, not in hikes.
const DEM_SPACE_DAY     = 3;                    // corrections per guest per day
const DEM_SERVER_DAY    = 800;                  // requests per day for all guests together
// Rate limiting is per SPACE, i.e. per install, because that is the thing that can
// misbehave. Per-IP is only a crude flood guard and must stay generous: mobile carriers
// put hundreds of subscribers behind one CGNAT address, and a 4-hour hike legitimately
// uploads ~25 times (a checkpoint every 10 minutes plus the final export).
const UPLOAD_SPACE_HOUR = 60;
const UPLOAD_IP_HOUR    = 300;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const TOKEN = process.env.UPLOAD_TOKEN || '';
const STRAVA_ID = SINGLE_USER ? (process.env.STRAVA_CLIENT_ID || '') : '';   // one account, so one user
const STRAVA_SECRET = process.env.STRAVA_CLIENT_SECRET || '';
const OPENTOPO_URL = process.env.OPENTOPO_URL || 'https://api.opentopodata.org/v1/ned10m';
const OPENMETEO_URL = process.env.OPENMETEO_URL || 'https://api.open-meteo.com/v1/elevation';
const TILE_URL = process.env.TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_ATTRIB = process.env.TILE_ATTRIB ||
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const TILE_ORIGIN = TILE_URL.replace(/^(https?:\/\/[^\/]+).*$/, '$1').replace('{s}', '*');
fs.mkdirSync(DATA_DIR, { recursive: true });

const fileFor = (id) => path.join(DATA_DIR, id + '.gpx');
const bakFor  = (id) => path.join(DATA_DIR, id + '.gpx.bak');
const nameFor = (id) => path.join(DATA_DIR, id + '.name.txt');
const metaFor = (id) => path.join(DATA_DIR, id + '.meta.json');
const demFor  = (id) => path.join(DATA_DIR, id + '.dem.json');
const tokFile = path.join(DATA_DIR, 'strava.json');
const SPACE_DIR = path.join(DATA_DIR, 'spaces');
const spaceFile = (sp) => path.join(SPACE_DIR, sp + '.json');
fs.mkdirSync(SPACE_DIR, { recursive: true });

// ---------- spaces ----------
// A space is the whole identity system: no accounts, no registration. 10 uppercase
// base32 characters (~50 bits) minted by the server, kept by the phone, and typed or
// scanned by the human. Short enough to read off a watch, long enough that guessing it
// over HTTP is hopeless. Compared case-insensitively so it can be typed any way.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const SPACE_RE = /^[A-Z2-7]{10}$/;
function normSpace(v) {
  if (!v) return null;
  const s = String(v).trim().toUpperCase();
  return SPACE_RE.test(s) ? s : null;
}
function mintSpace() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const b = crypto.randomBytes(10);
    let s = '';
    for (let i = 0; i < 10; i++) s += B32[b[i] % 32];
    if (!fs.existsSync(spaceFile(s))) return s;
  }
  throw new Error('could not mint a space');
}
function readSpaceRec(sp) {
  try { return JSON.parse(fs.readFileSync(spaceFile(sp), 'utf8')); } catch (e) { return null; }
}
function writeSpaceRec(sp, rec) {
  try { fs.writeFileSync(spaceFile(sp), JSON.stringify(rec)); } catch (e) {}
}
function newSpaceRec() {
  return { tier: 'guest', created: Date.now(), seen: Date.now(), tracks: 0, bytes: 0,
           ip: '', blocked: false, demDay: '', demCount: 0, sessions: {} };
}
// Tier decides policy: guests expire and are capped, friends and the owner are not.
function tierOf(sp, rec) {
  if (SINGLE_USER) return 'owner';
  if (OWNER_SPACE && sp === OWNER_SPACE) return 'owner';
  return (rec && rec.tier === 'friend') ? 'friend' : 'guest';
}
const isGuest = (sp, rec) => tierOf(sp, rec) === 'guest';
function listSpaces() {
  try {
    return fs.readdirSync(SPACE_DIR).filter((f) => f.endsWith('.json'))
      .map((f) => { const sp = f.slice(0, -5); return { sp: sp, rec: readSpaceRec(sp) }; })
      .filter((x) => x.rec);
  } catch (e) { return []; }
}
// server-wide DEM budget for the day, one tiny file next to the data
const demStatFile = path.join(DATA_DIR, 'dem-day.json');
function readServerDem(day) {
  try {
    const j = JSON.parse(fs.readFileSync(demStatFile, 'utf8'));
    return j.day === day ? (j.n || 0) : 0;
  } catch (e) { return 0; }
}
function bumpServerDem(day, by) {
  try { fs.writeFileSync(demStatFile, JSON.stringify({ day: day, n: readServerDem(day) + by })); } catch (e) {}
}

// Admin is off unless ADMIN_TOKEN is set. Put Caddy basic_auth in front of /admin* as
// well: two independent gates mean a misconfigured proxy alone cannot expose it.
function adminOk(req, u) {
  if (!ADMIN_TOKEN) return false;
  if (req.headers['x-admin'] === ADMIN_TOKEN) return true;
  if (u && u.searchParams.get('t') === ADMIN_TOKEN) return true;
  return cookie(req, 'adm') === ADMIN_TOKEN;
}
function cookie(req, name) {
  for (const kv of String(req.headers.cookie || '').split(';'))
    if (kv.trim().startsWith(name + '=')) return kv.trim().slice(name.length + 1);
  return '';
}
const setCookie = (name, value, days) => name + '=' + value + '; Path=/; HttpOnly; Max-Age=' + days * 86400 +
  '; SameSite=Lax' + (/^https:/.test(process.env.PUBLIC_URL || '') ? '; Secure' : '');

// A /t/ or /m/ link is made to be shared, so having it must not be enough to rename or
// delete the hike. That takes the space: opening /u/<space> leaves it in a cookie, and
// the list page also sends it as a header.
function ownsTrack(req, id) {
  if (SINGLE_USER || adminOk(req)) return true;
  const sp = (readMeta(id) || {}).space;
  return !!sp && (normSpace(req.headers['x-space']) || normSpace(cookie(req, 'sp'))) === sp;
}

const clientIp = (req) =>
  String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// ---------- upload validation ----------
// The endpoint is open to anyone who has the app, so it must not become file hosting.
// A body has to actually BE a GPX track, and be about the size a GPX track of that
// many points would be — otherwise a payload could ride along in a 2 MB comment.
function gpxProblem(gpx) {
  if (gpx.indexOf('<gpx') === -1) return 'not a GPX file';
  const g = parseGpx(gpx);
  // One point is a real recording: start, change your mind, stop. The map page has
  // handled single-point tracks since v2.0. Requiring two bought nothing against abuse
  // either — the size-vs-points rule below caps a 1-point file at ~6 KB, and that is
  // what actually stops this being file hosting.
  if (g.trk.length < 1) return 'no track points';
  for (const q of g.trk) {
    if (!(q[0] >= -90 && q[0] <= 90) || !(q[1] >= -180 && q[1] <= 180)) return 'coordinate out of range';
    if (!isFinite(q[2]) || q[2] < -500 || q[2] > 9000) return 'elevation out of range';
  }
  const expected = 5000 + g.trk.length * 400 + g.wpt.length * 600;
  if (gpx.length > expected) return 'unexpected content for ' + g.trk.length + ' points';
  return null;
}

// ---------- upload rate limits ----------
const hits = new Map();
function allowed(key, perHour) {
  if (!key || SINGLE_USER) return true;
  const now = Date.now(), cut = now - 3600000;
  let a = (hits.get(key) || []).filter((t) => t > cut);
  if (a.length >= perHour) { hits.set(key, a); return false; }
  a.push(now); hits.set(key, a);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => t > cut)) hits.delete(k);
  return true;
}

// Deploy marker: mtime of THIS script at startup — homepage footer shows it so a
// redeploy+restart is verifiable at a glance.
let SCRIPT_TS = 'unknown';
try {
  const d = new Date(fs.statSync(__filename).mtimeMs), p = (n) => String(n).padStart(2, '0');
  SCRIPT_TS = d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
              ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ' UTC';
} catch (e) {}

function base(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'https';
  return proto + '://' + req.headers.host;
}
function dropTrack(id) {
  for (const p2 of [fileFor(id), bakFor(id), nameFor(id), metaFor(id), demFor(id)])
    try { fs.unlinkSync(p2); } catch (e) {}
}
// Expire guest tracks, then hold the disk ceiling by evicting the oldest. Friends and
// the owner never expire. Swept at most once a minute so uploads stay cheap.
let lastSweep = 0;
function cleanup(force) {
  const now = Date.now();
  if (!force && now - lastSweep < 60000) return;
  lastSweep = now;
  const tierCache = new Map();
  const tierFor = (sp) => {
    if (!sp) return 'guest';
    if (!tierCache.has(sp)) tierCache.set(sp, tierOf(sp, readSpaceRec(sp)));
    return tierCache.get(sp);
  };
  let live = [];
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (!f.endsWith('.gpx')) continue;
      const id = f.slice(0, -4);
      let st; try { st = fs.statSync(path.join(DATA_DIR, f)); } catch (e) { continue; }
      const meta = readMeta(id) || {};
      const tier = tierFor(meta.space);
      const age = now - st.mtimeMs;
      const ttl = (tier === 'guest') ? GUEST_TTL_MS : TTL_MS;   // TTL_MS is 0 by default
      if (ttl && age > ttl) { dropTrack(id); continue; }
      live.push({ id: id, t: st.mtimeMs, bytes: st.size, space: meta.space });
    }
  } catch (e) { return; }
  let total = live.reduce((a, x) => a + x.bytes, 0);
  if (total > GLOBAL_MAX_BYTES) {
    live.sort((a, b) => a.t - b.t);                              // oldest first
    for (const x of live) {
      if (total <= GLOBAL_MAX_BYTES) break;
      if (tierFor(x.space) !== 'guest') continue;                // never evict a friend
      dropTrack(x.id); total -= x.bytes;
      console.log('evicted ' + x.id + ' (disk ceiling)');
    }
  }
  recountSpaces(live);
}
// Space counters are derived from the files, so they cannot drift after expiry.
function recountSpaces(live) {
  const agg = new Map();
  for (const x of live) {
    if (!x.space) continue;
    const a = agg.get(x.space) || { n: 0, b: 0 };
    a.n++; a.b += x.bytes; agg.set(x.space, a);
  }
  for (const { sp, rec } of listSpaces()) {
    const a = agg.get(sp) || { n: 0, b: 0 };
    if (rec.tracks !== a.n || rec.bytes !== a.b) {
      rec.tracks = a.n; rec.bytes = a.b; writeSpaceRec(sp, rec);
    }
  }
}
// A space id in a URL is the only credential there is, so it must not leak. The
// referrer header is the classic way it would: every OSM tile request from a map page
// would carry the full page URL. noindex keeps tracks out of search engines.
//
// Hence strict-origin rather than no-referrer, which is what this was until the tiles
// got blocked. The space id lives in the PATH (/u/<space>), and strict-origin sends the
// origin only - "https://hike.example.com/", never the path - so the credential is just as
// private. What no-referrer also hid was us: OSM's tile policy asks a client to identify
// itself by Referer or User-Agent, a browser cannot set the User-Agent, and with the
// Referer stripped too we were by their definition an unidentified app.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://unpkg.com",
  "style-src 'self' 'unsafe-inline' https://unpkg.com",
  "img-src 'self' data: https://unpkg.com " + TILE_ORIGIN,
  "connect-src 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'"
].join('; ');
function send(res, code, type, body, extra) {
  res.writeHead(code, Object.assign({
    'Content-Type': type,
    'Referrer-Policy': 'strict-origin',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': CSP,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Token,X-Space'
  }, extra || {}));
  res.end(body);
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function readBody(req, res, limit, cb) {
  let size = 0, over = false; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > limit) over = true; else chunks.push(c); });
  req.on('end', () => { try { cb(over, Buffer.concat(chunks)); } catch (e) { oops(res, e); } });
}
function hikeName(id) {
  try { return fs.readFileSync(nameFor(id), 'utf8').trim().slice(0, 60); } catch (e) { return ''; }
}

// ---------- GPX parsing + stats ----------
function haversine(la1, lo1, la2, lo2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
// Walks the text once. The obvious /<trkpt ...>([\s\S]*?)<\/trkpt>/g is quadratic on a file
// full of openings that are never closed: 2 MB of those held the whole server for some twenty seconds.
function eachPoint(gpx, tag, cb) {
  const open = '<' + tag + ' ', close = '</' + tag + '>';
  let i = 0;
  while ((i = gpx.indexOf(open, i)) !== -1) {
    const gt = gpx.indexOf('>', i);
    if (gt === -1) return;
    const at = gpx.slice(i + open.length, gt).match(/^lat="([-\d.]+)" lon="([-\d.]+)"$/);
    if (!at) { i = gt + 1; continue; }
    const end = gpx.indexOf(close, gt);
    if (end === -1) return;
    cb(parseFloat(at[1]), parseFloat(at[2]), gpx.slice(gt + 1, end));
    i = end + close.length;
  }
}
function parseGpx(gpx) {
  const trk = [], wpt = [];
  eachPoint(gpx, 'trkpt', (lat, lon, body) => {
    const ele = (body.match(/<ele>([-\d.]+)<\/ele>/) || ['', '0'])[1];
    const tm = (body.match(/<time>([^<]+)<\/time>/) || ['', ''])[1];
    trk.push([lat, lon, parseFloat(ele), tm ? Date.parse(tm) : NaN]);
  });
  eachPoint(gpx, 'wpt', (lat, lon, body) => {
    wpt.push([lat, lon, (body.match(/<name>([^<]*)<\/name>/) || ['', ''])[1]]);
  });
  return { trk, wpt };
}
// Same median->EMA pipeline the phone now runs, so the website's "raw GPS" gain agrees
// with what the watch displayed instead of being ~2.5x higher. DEM series are already
// smooth (measured step-to-step sd 0.76 m vs 1.17 m for GPS) and are NOT smoothed.
function smoothEle(eles, w, alpha) {
  const out = []; const buf = []; let sm = null;
  for (const v of eles) {
    buf.push(v); if (buf.length > w) buf.shift();
    if (buf.length === w) {
      const srt = buf.slice().sort((a, b) => a - b);
      const med = srt[(w - 1) >> 1];
      sm = (sm === null) ? med : alpha * med + (1 - alpha) * sm;
      out.push(sm);
    }
  }
  return out;
}
function deadbandGainM(eles, db) {
  let gain = 0, anchor = null;
  for (const e of eles) {
    if (anchor === null) anchor = e;
    else if (e >= anchor + db) { gain += e - anchor; anchor = e; }
    else if (e <= anchor - db) anchor = e;
  }
  return gain;
}
function computeMeta(gpx) {
  const g = parseGpx(gpx);
  let dist = 0;
  for (let i = 1; i < g.trk.length; i++)
    dist += haversine(g.trk[i-1][0], g.trk[i-1][1], g.trk[i][0], g.trk[i][1]);
  const last = g.trk.length ? g.trk[g.trk.length - 1][3] : NaN;
  return {
    pts: g.trk.length, wpts: g.wpt.length,
    end: isNaN(last) ? 0 : last,
    mi: +(dist / 1609.344).toFixed(2),
    gainFt: Math.round(deadbandGainM(smoothEle(g.trk.map(p => p[2]), 5, 0.5), 3) * 3.28084)
  };
}
function readMeta(id) {
  try { return JSON.parse(fs.readFileSync(metaFor(id), 'utf8')); } catch (e) {}
  try {                                            // lazy-compute for pre-v2 files
    const meta = computeMeta(fs.readFileSync(fileFor(id), 'utf8'));
    fs.writeFileSync(metaFor(id), JSON.stringify(meta));
    return meta;
  } catch (e) { return null; }
}
// When the hike ended, for lists and file names. The upload can come a day later, so the file
// time is only the fallback: no times in the track, or a clock that was plainly wrong.
function hikeTime(id, uploaded) {
  const end = (readMeta(id) || {}).end;
  return (end > Date.UTC(2020, 0) && end < uploaded + 86400000) ? end : uploaded;
}
function readDem(id) {
  try { return JSON.parse(fs.readFileSync(demFor(id), 'utf8')); } catch (e) { return null; }
}

// ---------- DEM correction (OpenTopoData ned10m primary, Open-Meteo fallback) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchJson(url, opts, timeoutMs) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs || 15000);
  try {
    const r = await fetch(url, Object.assign({ signal: ac.signal }, opts || {}));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
async function demOpenTopo(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i += 100) {
    if (i) await sleep(1050);                      // public instance: 1 req/s
    const locs = pts.slice(i, i + 100).map((p) => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join('|');
    const j = await fetchJson(OPENTOPO_URL + '?locations=' + locs);
    for (const r of j.results) {
      if (r.elevation == null) throw new Error('no coverage');
      out.push(r.elevation);
    }
  }
  return out;
}
async function demOpenMeteo(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i += 100) {
    const chunk = pts.slice(i, i + 100);
    const j = await fetchJson(OPENMETEO_URL +
      '?latitude=' + chunk.map((p) => p[0].toFixed(6)).join(',') +
      '&longitude=' + chunk.map((p) => p[1].toFixed(6)).join(','));
    for (const e of j.elevation) out.push(e);
  }
  return out;
}
// One correction at a time: the provider allows one request a second, whoever is asking.
let demQueue = Promise.resolve();
function demCorrect(id) {
  const run = demQueue.then(() => demCorrectNow(id));
  demQueue = run.catch(() => {});
  return run;
}
async function demCorrectNow(id) {
  const g = parseGpx(fs.readFileSync(fileFor(id), 'utf8'));
  if (g.trk.length < 2) throw new Error('track too short');
  let ele;
  try { ele = await demOpenTopo(g.trk); }
  catch (e) { console.log('opentopo failed (' + e.message + '), trying open-meteo'); ele = await demOpenMeteo(g.trk); }
  if (ele.length !== g.trk.length) throw new Error('provider returned ' + ele.length + '/' + g.trk.length);
  const gainM = deadbandGainM(ele, 3);
  const dem = { ele: ele.map((v) => +v.toFixed(1)), gainM: +gainM.toFixed(1) };
  fs.writeFileSync(demFor(id), JSON.stringify(dem));
  return dem;
}

// ---------- profile (raw + optional DEM series) ----------
function buildProfile(trk, demEle) {
  const n = trk.length;
  if (n < 2) return null;
  const cum = [0];
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + haversine(trk[i-1][0], trk[i-1][1], trk[i][0], trk[i][1]);
  const totalM = cum[n - 1] || 1;
  const M2FT = 3.28084, M2MI = 1 / 1609.344;
  // local speed (tenths of mph): straight-line displacement over ~40 s, not spanning
  // pauses >30 s — net displacement cancels GPS zigzag; cap 12 mph (glitch -> hidden)
  const speedAt = (i) => {
    if (isNaN(trk[i][3])) return -1;
    let j = i;
    while (j > 0) {
      if (trk[j][3] - trk[j - 1][3] > 30000) break;
      if (trk[i][3] - trk[j - 1][3] > 40000) break;
      j--;
    }
    const dt = (trk[i][3] - trk[j][3]) / 1000;
    if (dt < 15) return -1;
    const disp = haversine(trk[j][0], trk[j][1], trk[i][0], trk[i][1]);
    const mph = (disp / dt) * 2.2369363;
    return (mph < 0 || mph > 12) ? -1 : Math.round(mph * 10);
  };
  // Slope, measured over a >=25 m window centred on the point, from the best elevation
  // series available (DEM if corrected). Same idea as the watch's Grade corner.
  const eleSrc = demEle || trk.map((p) => p[2]);
  const gradeAt = (i) => {
    let j = i; while (j > 0 && cum[i] - cum[j] < 25) j--;
    let k = i; while (k < n - 1 && cum[k] - cum[i] < 25) k++;
    const dd = cum[k] - cum[j];
    if (dd < 15) return 0;
    return (eleSrc[k] - eleSrc[j]) / dd * 100;
  };
  // Footpath-style slope bands: 0 easy · 1 3-7% · 2 7-16% · 3 16-25% · 4 >25% · 5 steep descent
  const bandOf = (g) => (g >= 25 ? 4 : g >= 16 ? 3 : g >= 7 ? 2 : g >= 3 ? 1 : g <= -16 ? 5 : 0);
  const bands = [];
  for (let i = 0; i < n; i++) bands.push(bandOf(gradeAt(i)));

  const N = Math.min(n, 400), step = (n - 1) / (N - 1);
  const samp = [];
  let minFt = Infinity, maxFt = -Infinity;
  for (let k = 0; k < N; k++) {
    const i = (k === N - 1) ? n - 1 : Math.round(k * step);
    const e = [
      Number((cum[i] / totalM).toFixed(4)),   // 0 distance fraction
      Math.round(trk[i][2] * M2FT),            // 1 raw elevation ft
      Number((cum[i] * M2MI).toFixed(2)),      // 2 distance mi
      Number(trk[i][0].toFixed(5)),            // 3 lat
      Number(trk[i][1].toFixed(5)),            // 4 lon
      speedAt(i),                              // 5 speed, tenths of mph
      Math.round(gradeAt(i))                   // 6 grade %
    ];
    if (demEle) e.push(Math.round(demEle[i] * M2FT));   // 7 DEM elevation ft
    samp.push(e);
    if (e[1] < minFt) minFt = e[1];
    if (e[1] > maxFt) maxFt = e[1];
    if (demEle) { if (e[7] < minFt) minFt = e[7]; if (e[7] > maxFt) maxFt = e[7]; }
  }
  return {
    samp, bands, totalMi: totalM * M2MI, minFt, maxFt,
    gainFt: Math.round(deadbandGainM(smoothEle(trk.map((p) => p[2]), 5, 0.5), 3) * 3.28084)
  };
}

// ---------- Strava (env-gated scaffold) ----------
function stravaTokens() { try { return JSON.parse(fs.readFileSync(tokFile, 'utf8')); } catch (e) { return null; } }
async function stravaEnsureToken() {
  let tok = stravaTokens();
  if (!tok) throw new Error('Strava not connected — open /strava/auth in a browser first');
  if (tok.expires_at * 1000 > Date.now() + 60000) return tok.access_token;
  const j = await fetchJson('https://www.strava.com/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'client_id=' + STRAVA_ID + '&client_secret=' + STRAVA_SECRET +
          '&grant_type=refresh_token&refresh_token=' + tok.refresh_token
  });
  fs.writeFileSync(tokFile, JSON.stringify(j));
  return j.access_token;
}
async function stravaUpload(id) {
  const access = await stravaEnsureToken();
  const gpxBuf = fs.readFileSync(fileFor(id));
  const name = hikeName(id) || 'Pebble hike';
  const b = '----pgt' + crypto.randomBytes(8).toString('hex');
  let head = '';
  for (const [k, v] of [['data_type', 'gpx'], ['name', name], ['activity_type', 'hike']])
    head += '--' + b + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + v + '\r\n';
  head += '--' + b + '\r\nContent-Disposition: form-data; name="file"; filename="hike.gpx"\r\n' +
          'Content-Type: application/gpx+xml\r\n\r\n';
  const body = Buffer.concat([Buffer.from(head), gpxBuf, Buffer.from('\r\n--' + b + '--\r\n')]);
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 30000);
  try {
    const r = await fetch('https://www.strava.com/api/v3/uploads', {
      method: 'POST', signal: ac.signal,
      headers: { 'Authorization': 'Bearer ' + access, 'Content-Type': 'multipart/form-data; boundary=' + b },
      body
    });
    return { status: r.status, text: await r.text() };
  } finally { clearTimeout(t); }
}


// The string a space's QR encodes. Uppercase throughout: QR alphanumeric mode has no
// lowercase letters, and staying in that mode is what keeps the symbol at 25x25 —
// small enough to draw on a 200 px watch screen. Host names are case-insensitive and
// space ids are generated uppercase, so nothing is lost.
function spaceQrText(req, sp) {
  return (base(req) + '/u/' + sp).replace(/^https?:\/\//i, function (m) {
    return m.toUpperCase();
  }).toUpperCase();
}
function spaceQrSvg(req, sp, px) {
  let q;
  try { q = qrcode.encode(spaceQrText(req, sp)); } catch (e) { return ''; }
  const n = q.size, Q = 4, W = n + 2 * Q;
  let d = '';
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++)
      if (q.modules[i][j]) d += 'M' + (j + Q) + ' ' + (i + Q) + 'h1v1h-1z';
  return '<svg width="' + px + '" height="' + px + '" viewBox="0 0 ' + W + ' ' + W +
         '" shape-rendering="crispEdges" role="img" aria-label="QR code for this page">' +
         '<rect width="' + W + '" height="' + W + '" fill="#fff"/>' +
         '<path d="' + d + '" fill="#000"/></svg>';
}
// ---------- pages ----------
function viewer(id, gpx, own, home) {
  const meta = readMeta(id) || { pts: 0, wpts: 0, mi: 0, gainFt: 0 };
  const nm = hikeName(id);
  // Safe to drop inside a single-quoted JS string. esc() does NOT escape apostrophes,
  // so a hike named "Bob's walk" used to break the whole inline script — taking
  // Rename and Copy down with it.
  const nmJs   = JSON.stringify(nm || 'Your hike').replace(/</g, '\\u003c');
  const nmEdit = JSON.stringify(nm).replace(/</g, '\\u003c');
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Pebble hike</title>
<style>body{font-family:-apple-system,Helvetica,Arial,sans-serif;margin:0;padding:18px;background:#f5f5f7;color:#111}
h1{font-size:20px;margin:0 0 4px}.sub{color:#666;margin:0 0 16px}
a.btn,button{display:inline-block;font-size:17px;padding:12px 16px;border-radius:10px;border:0;background:#0a7;color:#fff;text-decoration:none;margin:0 8px 8px 0;cursor:pointer}
a.btn.map{background:#e8500a}button.sec{background:#888}button.str{background:#fc4c02}button.dgr{background:#c92a2a}
textarea{width:100%;height:40vh;margin-top:14px;border:1px solid #ccc;border-radius:8px;font-family:monospace;font-size:12px;box-sizing:border-box}</style></head>
<body>
<h1 id="nm">🥾 ${esc(nm || 'Your hike')}</h1>
<p class="sub">${meta.mi} mi · ↑${meta.gainFt} ft · ${meta.pts} points · ${meta.wpts} markers</p>
<a class="btn map" href="/m/${id}">🗺 Map</a>
<a class="btn" href="/d/${id}">⬇ Download .gpx</a>
${own ? '<button class="sec" onclick="rn()">✏ Rename</button>' : ''}
<button class="sec" onclick="cp()">Copy</button>
${own ? '<button class="dgr" onclick="del()">🗑 Delete</button>' : ''}
${STRAVA_ID ? '<button class="str" onclick="strava()">→ Strava</button>' : ''}
<textarea id="g" readonly>${esc(gpx)}</textarea>
<script>
function cp(){var t=document.getElementById('g');t.focus();t.select();
try{navigator.clipboard.writeText(t.value).then(function(){alert('Copied')});}catch(e){document.execCommand('copy');alert('Copied');}}
function del(){if(!confirm('Delete this hike permanently?'+String.fromCharCode(10,10)+${nmJs}+String.fromCharCode(10,10)+'This cannot be undone.'))return;
fetch('/del/${id}',{method:'POST'}).then(function(r){if(r.ok)location.href='${home}';else alert('Delete failed: HTTP '+r.status);})
.catch(function(){alert('Delete failed');});}
function rn(){var v=prompt('Hike name:',${nmEdit});if(v===null)return;
fetch('/name/${id}',{method:'POST',body:v}).then(function(r){if(r.ok)document.getElementById('nm').textContent='🥾 '+(v||'Your hike');else alert('Rename failed: HTTP '+r.status);});}
${STRAVA_ID ? `function strava(){var b=event.target;b.disabled=true;b.textContent='Uploading…';
fetch('/strava/send/${id}',{method:'POST'}).then(function(r){return r.text();}).then(function(t){alert(t);b.disabled=false;b.textContent='→ Strava';})
.catch(function(e){alert('failed: '+e);b.disabled=false;b.textContent='→ Strava';});}` : ''}
</script>
</body></html>`;
}

function mapPage(id, gpx, own, home) {
  const g = parseGpx(gpx);
  const dem = readDem(id);
  const demEle = (dem && dem.ele && dem.ele.length === g.trk.length) ? dem.ele : null;
  const r5 = (p) => [Number(p[0].toFixed(5)), Number(p[1].toFixed(5))];
  const trk = JSON.stringify(g.trk.map(r5));
  const wpt = JSON.stringify(g.wpt.map((w) => [Number(w[0].toFixed(5)), Number(w[1].toFixed(5)), w[2] || '']));
  const start = g.trk.length ? g.trk[0] : (g.wpt.length ? g.wpt[0] : null);
  const gmaps = start
    ? 'https://www.google.com/maps?q=' + start[0].toFixed(6) + ',' + start[1].toFixed(6)
    : 'https://www.google.com/maps';

  const prof = buildProfile(g.trk, demEle);
  let profPanel = '', profJs = 'var SAMP=null;', mapBottom = 0;
  if (prof) {
    mapBottom = 152;
    const W = 1000, H = 140, top = 8, bot = 6;
    const range = (prof.maxFt - prof.minFt) || 1;
    const X = (frac) => (frac * W).toFixed(1);
    const Y = (ft) => (H - bot - (ft - prof.minFt) / range * (H - top - bot)).toFixed(1);
    // Colour the profile by slope, Footpath-style: the shape tells you where the climbs
    // are, the colour tells you how hard. One <path> per contiguous run of a band.
    const BANDC = ['#495057', '#f59f00', '#e8590c', '#c92a2a', '#7d1a1a', '#1c7ed6'];
    const BANDW = [2, 3, 3, 4, 4, 3];
    let area = 'M0,' + H, demLine = '', segs = '', run = '', runBand = -1;
    const flushRun = () => {
      if (run && runBand >= 0)
        segs += '<path d="' + run + '" fill="none" stroke="' + BANDC[runBand] +
                '" stroke-width="' + BANDW[runBand] + '" stroke-linecap="round" ' +
                'vector-effect="non-scaling-stroke"/>';
      run = '';
    };
    prof.samp.forEach((s, k) => {
      const x = X(s[0]), y = Y(s[1]);
      area += 'L' + x + ',' + y;
      if (demEle) demLine += (demLine ? 'L' : 'M') + x + ',' + Y(s[7]);
      const g = s[6];
      const b = (g >= 25 ? 4 : g >= 16 ? 3 : g >= 7 ? 2 : g >= 3 ? 1 : g <= -16 ? 5 : 0);
      if (k === 0) { run = 'M' + x + ',' + y; runBand = b; return; }
      run += 'L' + x + ',' + y;
      if (b !== runBand) { flushRun(); run = 'M' + x + ',' + y; runBand = b; }
    });
    flushRun();
    area += 'L' + W + ',' + H + 'Z';
    const flat = prof.maxFt === prof.minFt;
    let stat = '&#x2195; ' + prof.minFt + '&ndash;' + prof.maxFt + ' ft &middot; &#x2191;' + prof.gainFt + ' ft' +
               (demEle ? ' raw &middot; <b style="color:#087f5b">&#x2191;' + Math.round(dem.gainM * 3.28084) + ' ft DEM</b>' : ' gain') +
               ' &middot; ' + prof.totalMi.toFixed(2) + ' mi' + (flat ? ' &middot; (no elevation variation)' : '');
    const legend = '<span class="leg">' +
      '<i style="background:#f59f00"></i>3-7%' +
      '<i style="background:#e8590c"></i>7-16%' +
      '<i style="background:#c92a2a"></i>16-25%' +
      '<i style="background:#7d1a1a"></i>25%+' +
      '<i style="background:#1c7ed6"></i>-16%' +
      '</span>';
    profPanel =
      '<div class="profile"><div class="phead"><span id="stat">' + stat + legend + '</span><span id="cur"></span></div>' +
      '<svg id="prof" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' +
      '<path d="' + area + '" fill="rgba(73,80,87,.13)"/>' + segs +
      (demLine ? '<path d="' + demLine + '" fill="none" stroke="#087f5b" stroke-width="2" stroke-dasharray="5 4" vector-effect="non-scaling-stroke"/>' : '') +
      '<line id="cross" x1="0" y1="0" x2="0" y2="' + H + '" stroke="#05c" stroke-width="1.5" vector-effect="non-scaling-stroke" style="display:none"/>' +
      '</svg></div>';
    profJs = 'var SAMP=' + JSON.stringify(prof.samp) + ';var HASDEM=' + (demEle ? 'true' : 'false') +
             ';var BANDS="' + prof.bands.join('') + '";';
  } else {
    mapBottom = 46;
    const nPts = g.trk.length;
    profPanel = '<div class="profile note"><div class="phead">&#x1F4C8; No elevation profile &mdash; this track logged ' +
      nPts + ' GPS point' + (nPts === 1 ? '' : 's') + '. A profile needs at least two points over some distance ' +
      '(track points log every ~10 m of movement, so a stationary or indoor test produces none).</div></div>';
    profJs = 'var SAMP=null;var HASDEM=false;';
  }
  // Always say something about DEM state — a silently missing button is indistinguishable
  // from a broken one (field report 2026-08-20).
  let demBtn;
  if (!prof) {
    demBtn = '<span class="dis" title="A DEM pass needs at least two track points over some ' +
             'distance; this track has ' + g.trk.length + '.">&#x26F0; DEM n/a</span>';
  } else if (!own) {
    demBtn = demEle ? '<span class="dis" title="Elevations corrected">&#x26F0; DEM &#x2713;</span>' : '';
  } else if (demEle) {
    demBtn = '<a href="#" id="dembtn" onclick="dem();return false" ' +
             'title="Elevations already corrected. Click to run the DEM pass again.">' +
             '&#x26F0; DEM &#x2713; redo</a>';
  } else {
    demBtn = '<a href="#" id="dembtn" onclick="dem();return false">&#x26F0; DEM correct</a>';
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Hike map</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin=""/>
<style>html,body{margin:0;height:100%}#map{position:absolute;top:0;left:0;right:0;bottom:${mapBottom}px}
.bar{position:absolute;top:0;left:0;right:0;z-index:1000;display:flex;gap:12px;align-items:center;
padding:10px 14px;background:rgba(255,255,255,.92);font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;box-shadow:0 1px 4px rgba(0,0,0,.2)}
.leaflet-top{margin-top:42px}
.bar a{color:#0a7;text-decoration:none;font-weight:600;white-space:nowrap}.bar .sp{flex:1}.bar .info{color:#555;font-weight:400;font-size:13px}
.bar .dis{color:#aaa;font-weight:600;white-space:nowrap;cursor:help}
.profile{position:absolute;left:0;right:0;bottom:0;height:152px;background:#fff;box-shadow:0 -1px 6px rgba(0,0,0,.18);font-family:-apple-system,Helvetica,Arial,sans-serif}
.profile.note{height:46px}.profile.note .phead{color:#666;line-height:1.3}
.phead{padding:8px 12px 4px;font-size:13px;color:#333}#cur{color:#05c;font-weight:600}
.leg{margin-left:10px;color:#777;font-size:11px;white-space:nowrap}
.leg i{display:inline-block;width:9px;height:9px;border-radius:2px;margin:0 3px 0 8px;vertical-align:-1px}
#prof{display:block;width:100%;height:112px;touch-action:none;cursor:crosshair}</style></head>
<body>
<div class="bar"><a href="${home}">${own ? '↩ hikes' : 'About'}</a><span class="info">${g.trk.length} pts · ${g.wpt.length} markers</span><span class="sp"></span>${demBtn}<a href="${gmaps}">⤴ Google Maps</a></div>
<div id="map"></div>
${profPanel}
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
<script>
var TRK=${trk},WPT=${wpt};
${profJs}
var map=L.map('map',{zoomControl:true});
L.tileLayer(${JSON.stringify(TILE_URL)},{maxZoom:19,attribution:${JSON.stringify(TILE_ATTRIB).replace(/</g, '\\u003c')}}).addTo(map);
if(TRK.length>=2){
  // Track coloured by slope band, so steep pitches are visible on the map itself
  // (the profile legend explains the colours). One polyline per contiguous run.
  var BC=['#495057','#f59f00','#e8590c','#c92a2a','#7d1a1a','#1c7ed6'];
  var line=null;
  if(typeof BANDS==='string'&&BANDS.length===TRK.length){
    var st=0;
    for(var q=1;q<=TRK.length;q++){
      if(q===TRK.length||BANDS[q]!==BANDS[st]){
        var seg=TRK.slice(st,Math.min(q+1,TRK.length));
        if(seg.length>1){var b=+BANDS[st];
          var pl=L.polyline(seg,{color:BC[b],weight:b?5:4,opacity:.95}).addTo(map);
          if(!line)line=pl;}
        st=q;
      }
    }
  }
  if(!line)line=L.polyline(TRK,{color:'#495057',weight:4,opacity:.9}).addTo(map);
  map.fitBounds(L.polyline(TRK).getBounds(),{paddingTopLeft:[30,64],paddingBottomRight:[30,30]});
  L.circleMarker(TRK[0],{radius:7,color:'#fff',weight:2,fillColor:'#0a0',fillOpacity:1}).addTo(map).bindPopup('Start');
  L.circleMarker(TRK[TRK.length-1],{radius:7,color:'#fff',weight:2,fillColor:'#c00',fillOpacity:1}).addTo(map).bindPopup('End');
}else if(TRK.length===1){
  map.setView(TRK[0],15);
  L.circleMarker(TRK[0],{radius:7,color:'#fff',weight:2,fillColor:'#0a0',fillOpacity:1}).addTo(map).bindPopup('Start');
}else if(WPT.length){map.setView([WPT[0][0],WPT[0][1]],15);}
else{map.setView([0,0],2);}
for(var i=0;i<WPT.length;i++){var w=WPT[i],nm=w[2]||('Marker '+(i+1));
  if(nm.indexOf('Pause')===0){L.circleMarker([w[0],w[1]],{radius:6,color:'#fff',weight:2,fillColor:'#f59f00',fillOpacity:1}).addTo(map).bindPopup(nm);}
  else{L.marker([w[0],w[1]]).addTo(map).bindPopup(nm);}}

function dem(){var b=document.getElementById('dembtn');if(b){b.textContent='correcting…';}
fetch('/dem/${id}',{method:'POST'}).then(function(r){return r.text().then(function(t){if(!r.ok)throw new Error(t);location.reload();});})
.catch(function(e){alert('DEM failed: '+e.message);if(b)b.innerHTML='&#x26F0; DEM correct';});}

var prof=document.getElementById('prof'),hl=null;
if(SAMP&&prof){
  var cross=document.getElementById('cross'),cur=document.getElementById('cur'),st=document.getElementById('stat');
  function scrub(clientX){
    var r=prof.getBoundingClientRect();
    var f=Math.max(0,Math.min(1,(clientX-r.left)/r.width));
    var best=0,bd=2;
    for(var i=0;i<SAMP.length;i++){var d=Math.abs(SAMP[i][0]-f);if(d<bd){bd=d;best=i;}}
    var s=SAMP[best];
    cross.setAttribute('x1',s[0]*1000);cross.setAttribute('x2',s[0]*1000);cross.style.display='';
    var sp=s[5],speed=(sp&&sp>0)?(' · '+(sp/10).toFixed(1)+' mph'):'';
    var ele=s[1]+' ft'+(HASDEM?(' / '+s[7]+' DEM'):'');
    var gr=(s[6]!==undefined&&s[6]!==0)?(' · '+(s[6]>0?'+':'')+s[6]+'%'):'';
    if(st)st.style.display='none';
    cur.textContent=ele+' @ '+s[2]+' mi'+speed+gr;
    var ll=[s[3],s[4]];
    if(!hl){hl=L.circleMarker(ll,{radius:6,color:'#05c',weight:3,fillColor:'#fff',fillOpacity:1}).addTo(map);}
    else hl.setLatLng(ll);
  }
  function clear(){cross.style.display='none';cur.textContent='';if(st)st.style.display='';if(hl){map.removeLayer(hl);hl=null;}}
  prof.addEventListener('mousemove',function(e){scrub(e.clientX);});
  prof.addEventListener('mouseleave',clear);
  prof.addEventListener('touchstart',function(e){scrub(e.touches[0].clientX);},{passive:true});
  prof.addEventListener('touchmove',function(e){scrub(e.touches[0].clientX);},{passive:true});
  prof.addEventListener('touchend',clear);
}
</script>
</body></html>`;
}

// ---------- server ----------

// ---------- pages ----------
const PAGE_CSS =
  'body{font-family:-apple-system,Helvetica,Arial,sans-serif;margin:0;padding:18px;' +
  'background:#f5f5f7;color:#111;-webkit-text-size-adjust:100%}' +
  'h1{font-size:21px;margin:0 0 4px}p{line-height:1.5}' +
  'ul{list-style:none;padding:0;margin:0}' +
  'li{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid #ddd}' +
  'li span{flex:1}li.empty{color:#666;display:block}' +
  '.dt{color:#888;font-size:12px;margin-left:8px}' +
  '.meta{display:block;color:#0a7;font-size:13px;font-weight:600}' +
  'a{color:#0a7;text-decoration:none;font-weight:600}' +
  'a.dl{color:#fff;background:#0a7;padding:8px 12px;border-radius:8px;white-space:nowrap}' +
  'a.del{color:#c92a2a;background:#ffe3e3;padding:8px 11px;border-radius:8px;font-weight:700}' +
  'a.big{display:inline-block;color:#fff;background:#0a7;padding:12px 18px;border-radius:10px;margin:6px 0}' +
  '.sub{color:#666;margin:0 0 16px}' +
  '.warn{background:#fff4e5;border-left:4px solid #e8590c;padding:10px 14px;border-radius:6px;margin:16px 0}' +
  '.ver{color:#999;font-size:12px;margin-top:22px}.ver a{font-weight:400;color:#0a7}' +
  'table{border-collapse:collapse;width:100%;font-size:14px}' +
  'th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #ddd;white-space:nowrap}' +
  'th{color:#666;font-weight:600}' +
  'button{font:inherit;padding:5px 9px;border:0;border-radius:6px;background:#888;color:#fff;cursor:pointer}' +
  'button.d{background:#c92a2a}button.f{background:#0a7}';

const delJs = (sp) =>
  '<script>function del(id,label){' +
  'if(!confirm("Delete this track permanently?" + String.fromCharCode(10,10) + label + ' +
  'String.fromCharCode(10,10) + "This cannot be undone."))return;' +
  'var x=new XMLHttpRequest();x.open("POST","/del/"+id,true);' +
  'x.onload=function(){if(x.status===200)location.reload();else alert("Delete failed: HTTP "+x.status)};' +
  'x.onerror=function(){alert("Delete failed")};' +
  'x.setRequestHeader("X-Space",' + JSON.stringify(sp) + ');x.send();}</scr' + 'ipt>';

function page(title, body, extraHead) {
  return '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex,nofollow">' +
    '<title>' + title + '</title><style>' + PAGE_CSS + '</style>' + (extraHead || '') +
    '</head><body>' + body + '</body></html>';
}
// The instance states its own terms, so the footer link works whether or not the
// sources have been published anywhere yet.
const LICENSE_TEXT = "I DO NOT CARE LICENSE\n\nPermission is granted to anyone to use this software for any purpose.\nYou may copy it, modify it, break it, fix it, sell it, gift it, rebrand it,\nfork it, merge it, compile it, decompile it, print it out and fold it into\na paper airplane.\n\nNo fee. No permission slips. No drama.\n\nAI VIBE CODING DISCLAIMER (a.k.a. \"Who wrote this?\")\nThis software was made by AI vibing.\nOr by a human vibing.\nOr a human with AI.\nOr neither.\nHonestly: I do not care.\n\nTHIS SOFTWARE IS PROVIDED \"AS IS\", \"AS AVAILABLE\", \"AS WHATEVER\".\nI DO NOT CARE about:\n- whether it works,\n- whether it doesn't,\n- whether it deletes your files,\n- whether it makes your toaster send emails,\n- whether it causes your build to fail five minutes before a demo.\n\nNO WARRANTY. NO PROMISES. NO SUPPORT OBLIGATIONS.\nIf it breaks, you get to keep both pieces.\n\nIN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY CLAIM, DAMAGES, OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT, OR OTHERWISE, ARISING\nFROM, OUT OF, OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER\nDEALINGS IN THE SOFTWARE.\n\nIn conclusion:\nYou can do anything with it.\nIf anything goes wrong - I do not care.\n";
function footer() {
  const strava = STRAVA_ID
    ? (' \u00b7 Strava: ' + (stravaTokens() ? 'connected' : '<a href="/strava/auth">connect</a>')) : '';
  return '<p class="ver">hike server v' + VERSION + ' \u00b7 server.js: ' + SCRIPT_TS +
         (SINGLE_USER ? ' · self-hosted' : '') + strava +
         '<br>© 2026 · <a href="/license">I DO NOT CARE LICENSE</a></p>';
}

function hikeListPage(req, sp, rec) {
  const pad = (n) => String(n).padStart(2, '0');
  const tier = tierOf(sp, rec);
  const items = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.gpx'))
    .map((f) => ({ id: f.slice(0, -4), t: fs.statSync(path.join(DATA_DIR, f)).mtimeMs }))
    .filter((it) => {
      const meta = readMeta(it.id) || {};
      return SINGLE_USER ? (!meta.space || meta.space === sp) : meta.space === sp;
    })
    .map((it) => ({ id: it.id, t: it.t, hike: hikeTime(it.id, it.t) }))
    .sort((a, b) => b.hike - a.hike);
  let rows = items.map((it) => {
    const d = new Date(it.hike);
    const when = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
                 ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ' UTC';
    const meta = readMeta(it.id);
    const nm = hikeName(it.id);
    const label = nm ? esc(nm) + ' <span class="dt">' + when + '</span>' : when;
    const stats = meta ? '<span class="meta">' + meta.mi + ' mi \u00b7 \u2191' + meta.gainFt + ' ft</span>' : '';
    let left = '';
    if (tier === 'guest') {
      const days = Math.max(0, Math.ceil((GUEST_TTL_MS - (Date.now() - it.t)) / 86400000));
      left = ' <span class="dt">' + (days ? days + ' d left' : 'expiring') + '</span>';
    }
    const who = esc(JSON.stringify((nm || when)).replace(/</g, '\\u003c'));
    return '<li><span>' + label + left + stats + '</span>' +
           '<a href="/m/' + it.id + '">\ud83d\uddfa map</a>' +
           '<a href="/t/' + it.id + '">view</a>' +
           '<a class="dl" href="/d/' + it.id + '">\u2b07 download</a>' +
           '<a class="del" href="#" title="Delete permanently" onclick="del(&quot;' + it.id +
           '&quot;,' + who + ');return false">\u2715</a></li>';
  }).join('');
  if (!rows) rows = '<li class="empty">No tracks yet \u2014 finish a hike and press Select on the summary.</li>';

  let head = '<h1>\ud83e\udd7e Your hikes</h1>';
  if (!SINGLE_USER) {
    head += '<p class="sub">' + esc(sp) + ' \u00b7 ' +
      (tier === 'guest'
        ? 'tracks are deleted after ' + Math.round(GUEST_TTL_MS / 86400000) + ' days'
        : 'kept indefinitely (' + tier + ')') +
      ' \u00b7 <a href="/">about</a></p>' +
      '<details><summary>This page is private \u2014 QR to open it on a phone</summary>' +
      '<p>' + spaceQrSvg(req, sp, 180) + '</p></details>' +
      // teach this browser the space, so the splash can offer a way back
      '<script>try{localStorage.setItem("hikeSpace",' + JSON.stringify(sp) + ')}catch(e){}</scr' + 'ipt>';
  }
  return page('Your hikes', head + '<ul>' + rows + '</ul>' + footer(), delJs(sp));
}

// The splash carries everything a first-time visitor has to be told. Plain, short
// English on purpose: most readers are not native speakers.
function splashPage(req) {
  const days = Math.round(GUEST_TTL_MS / 86400000);
  const src = SRC_URL
    ? '<p><a class="big" href="' + esc(SRC_URL) + '">\u2192 Source code</a></p>'
    : '<p class="sub">Source code: not published yet.</p>';
  return page('Hike Pebble 3',
    '<h1>Hike Pebble 3</h1>' +
    '<p class="sub">GPS hike tracker for Pebble Time 2.</p>' +
    '<div class="warn"><b>Test server</b><br>' +
    'No guarantees. No support. Tracks are deleted after ' + days + ' days.<br>' +
    'This server may be shut down at any time, without notice.<br>' +
    'Download your .gpx if you want to keep it.<br>' +
    'Anyone who has your link can see your hikes.</div>' +
    '<p>Keep your hikes: run your own server. It is two small files.</p>' + src +
    '<h1>Where is my list?</h1>' +
    '<p>On the watch: <b>Settings \u2192 My link</b>.<br>' +
    'Scan the QR code, or type the short address it shows.</p>' +
    '<p id="mine"></p>' +
    '<script>try{var s=localStorage.getItem("hikeSpace");' +
    'if(s)document.getElementById("mine").innerHTML=' +
    '"<a class=\\"big\\" href=\\"/u/"+encodeURIComponent(s)+"\\">My hikes</a>";}catch(e){}</scr' + 'ipt>' +
    footer());
}

// One page: who exists, how much they use, and the three actions that matter.
function adminPage(req) {
  const spaces = listSpaces().sort((a, b) => (b.rec.seen || 0) - (a.rec.seen || 0));
  const fmt = (t) => t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '-';
  let totalB = 0, totalN = 0;
  const rows = spaces.map(({ sp, rec }) => {
    const tier = tierOf(sp, rec);
    totalB += rec.bytes || 0; totalN += rec.tracks || 0;
    const act = (tier === 'owner') ? '<td colspan="2">owner</td>' :
      '<td>' + (tier === 'friend'
        ? '<button onclick="act(\'tier\',\'' + sp + '\',\'guest\')">to guest</button>'
        : '<button class="f" onclick="act(\'tier\',\'' + sp + '\',\'friend\')">make friend</button>') +
      '</td><td>' +
      (rec.blocked
        ? '<button onclick="act(\'block\',\'' + sp + '\',\'0\')">unblock</button>'
        : '<button onclick="act(\'block\',\'' + sp + '\',\'1\')">block</button>') +
      ' <button class="d" onclick="drop(\'' + sp + '\')">drop</button></td>';
    return '<tr><td><a href="/u/' + sp + '">' + sp + '</a>' + (rec.blocked ? ' ⛔' : '') +
           '</td><td>' + tier + '</td><td>' + (rec.tracks || 0) + '</td><td>' +
           ((rec.bytes || 0) / 1048576).toFixed(1) + ' MB</td><td>' + fmt(rec.created) +
           '</td><td>' + fmt(rec.seen) + '</td><td>' + esc(rec.ip || '-') + '</td>' + act + '</tr>';
  }).join('');
  const js = '<script>' +
    'function post(u,b){var x=new XMLHttpRequest();x.open("POST",u,true);' +
    'x.onload=function(){location.reload()};x.onerror=function(){alert("failed")};x.send(b);}' +
    'function act(k,sp,v){post("/admin/"+k+"/"+sp,v);}' +
    'function drop(sp){if(confirm("Delete space "+sp+" and ALL its tracks?"))post("/admin/drop/"+sp,"");}' +
    '</scr' + 'ipt>';
  return page('admin',
    '<h1>Spaces</h1><p class="sub">' + spaces.length + ' spaces · ' + totalN + ' tracks · ' +
    (totalB / 1048576).toFixed(1) + ' MB of ' + Math.round(GLOBAL_MAX_BYTES / 1048576) + ' MB · ' +
    'guests keep ' + Math.round(GUEST_TTL_MS / 86400000) + ' days</p>' +
    '<table><tr><th>space</th><th>tier</th><th>tracks</th><th>size</th><th>created</th>' +
    '<th>last seen</th><th>last IP</th><th colspan="2">actions</th></tr>' +
    (rows || '<tr><td colspan="9">no spaces yet</td></tr>') + '</table>' + footer(), js);
}

function notFoundPage(req) {
  return page('Not found',
    '<h1>Not found</h1>' +
    '<p class="sub">This link does not exist, or the tracks behind it have expired.</p>' +
    '<p><a href="/">About this server</a></p>' + footer());
}

const NOT_YOURS = 'only the owner can do that: open your own list first (watch: Settings, My link)';

// Whatever a request does, it must not take the process down with it.
function oops(res, e) {
  console.log('request failed: ' + (e && e.stack || e));
  if (!res.headersSent) send(res, 500, 'text/plain', 'server error'); else res.end();
}
const server = http.createServer((req, res) => {
  try { handle(req, res); } catch (e) { oops(res, e); }
});
function handle(req, res) {
  let u;
  try { u = new URL(req.url, 'http://x'); }              // "GET //" is enough to make this throw
  catch (e) { return send(res, 400, 'text/plain', 'bad request'); }
  const p = u.pathname;

  if (req.method === 'OPTIONS') return send(res, 204, 'text/plain', '');

  if (req.method === 'POST' && p === '/upload') {
    if (TOKEN && req.headers['x-token'] !== TOKEN && u.searchParams.get('token') !== TOKEN)
      return send(res, 403, 'text/plain', 'bad token');
    const ip = clientIp(req);
    if (!allowed('ip:' + ip, UPLOAD_IP_HOUR)) return send(res, 429, 'text/plain', 'too many uploads, try later');
    readBody(req, res, MAX_BYTES, (over, buf) => {
      if (over) return send(res, 413, 'text/plain', 'too large');
      const gpx = buf.toString('utf8');
      const bad = gpxProblem(gpx);
      if (bad) return send(res, 400, 'text/plain', bad);
      cleanup();

      // --- which space does this belong to? ---
      let sp, rec;
      if (SINGLE_USER) {
        sp = LOCAL_SPACE;
        rec = readSpaceRec(sp) || newSpaceRec();
      } else {
        sp = normSpace(req.headers['x-space'] || u.searchParams.get('space'));
        if (sp) {
          rec = readSpaceRec(sp);
          if (!rec) return send(res, 404, 'text/plain', 'unknown space');
          if (rec.blocked) return send(res, 403, 'text/plain', 'space blocked');
        } else {
          sp = mintSpace(); rec = newSpaceRec();     // first ever upload from this install
        }
      }

      if (!allowed('sp:' + sp, UPLOAD_SPACE_HOUR))
        return send(res, 429, 'text/plain', 'too many uploads from this space, try later');

      // --- the session key maps to one stable public id, so the watch's mid-hike
      //     checkpoints keep overwriting a single entry. The key itself never appears
      //     in a URL, which is why the public id can be random and unguessable. ---
      const sid = String(u.searchParams.get('sid') || '').slice(0, 24);
      const key = /^[A-Za-z0-9_-]{1,24}$/.test(sid) ? sid : null;
      rec.sessions = rec.sessions || {};
      let id = key ? rec.sessions[key] : null;
      const isNew = !(id && fs.existsSync(fileFor(id)));
      if (isNew) {
        do { id = crypto.randomBytes(6).toString('hex'); } while (fs.existsSync(fileFor(id)));
      }

      if (isNew && isGuest(sp, rec)) {
        if (rec.tracks >= GUEST_MAX_TRACKS)
          return send(res, 507, 'text/plain', 'this space is full (' + GUEST_MAX_TRACKS + ' tracks)');
        if (rec.bytes + buf.length > GUEST_MAX_BYTES)
          return send(res, 507, 'text/plain', 'this space is full (' +
                      Math.round(GUEST_MAX_BYTES / 1048576) + ' MB)');
      }

      try { if (fs.existsSync(fileFor(id))) fs.copyFileSync(fileFor(id), bakFor(id)); } catch (e) {}
      fs.writeFileSync(fileFor(id), gpx);
      const meta = computeMeta(gpx); meta.space = sp;
      try { fs.writeFileSync(metaFor(id), JSON.stringify(meta)); } catch (e) {}
      try { fs.unlinkSync(demFor(id)); } catch (e) {}   // track changed -> old DEM invalid

      if (key) {
        rec.sessions[key] = id;
        const keys = Object.keys(rec.sessions);
        if (keys.length > 60) delete rec.sessions[keys[0]];
      }
      rec.seen = Date.now(); rec.ip = ip;
      if (isNew) { rec.tracks = (rec.tracks || 0) + 1; rec.bytes = (rec.bytes || 0) + buf.length; }
      writeSpaceRec(sp, rec);

      const b = base(req);
      send(res, 200, 'application/json', JSON.stringify({
        url: b + '/t/' + id,
        space: sp,
        spaceUrl: b + '/u/' + sp,
        tier: tierOf(sp, rec),
        keepDays: isGuest(sp, rec) ? Math.round(GUEST_TTL_MS / 86400000) : 0
      }));
    });
    return;
  }

  let m = p.match(/^\/name\/([a-f0-9]{6,})$/);
  if (req.method === 'POST' && m && fs.existsSync(fileFor(m[1]))) {
    const id = m[1];
    if (!ownsTrack(req, id)) return send(res, 403, 'text/plain', NOT_YOURS);
    readBody(req, res, 200, (over, buf) => {
      const nm = buf.toString('utf8').trim().slice(0, 60);
      try {
        if (nm) fs.writeFileSync(nameFor(id), nm);
        else try { fs.unlinkSync(nameFor(id)); } catch (e) {}
        send(res, 200, 'text/plain', 'ok');
      } catch (e) { send(res, 500, 'text/plain', 'failed'); }
    });
    return;
  }

  // Delete one hike and every sidecar it owns. No archive, no trash — the button
  // asks for confirmation in the browser and this actually removes the files.
  m = p.match(/^\/del\/([a-f0-9]{6,})$/);
  if (req.method === 'POST' && m && fs.existsSync(fileFor(m[1]))) {
    const id = m[1];
    if (!ownsTrack(req, id)) return send(res, 403, 'text/plain', NOT_YOURS);
    let gone = 0;
    for (const f of [fileFor(id), bakFor(id), nameFor(id), metaFor(id), demFor(id)]) {
      try { fs.unlinkSync(f); gone++; } catch (e) {}
    }
    console.log('deleted ' + id + ' (' + gone + ' files)');
    return send(res, 200, 'text/plain', 'ok');
  }

  m = p.match(/^\/dem\/([a-f0-9]{6,})$/);
  if (req.method === 'POST' && m && fs.existsSync(fileFor(m[1]))) {
    const id = m[1];
    if (!ownsTrack(req, id)) return send(res, 403, 'text/plain', NOT_YOURS);
    // Guests get a hard daily allowance, so one enthusiast cannot burn the provider's
    // quota (or get this server's IP blocked) for everyone.
    const dmeta = readMeta(id) || {};
    const dsp = dmeta.space || (SINGLE_USER ? LOCAL_SPACE : null);
    const drec = dsp ? readSpaceRec(dsp) : null;
    if (dsp && isGuest(dsp, drec)) {
      const today = new Date().toISOString().slice(0, 10);
      const cost = Math.ceil((dmeta.pts || 0) / 100);
      if (readServerDem(today) + cost > DEM_SERVER_DAY)
        return send(res, 429, 'text/plain', 'DEM limit for today reached on this server');
      const rec2 = drec || newSpaceRec();
      if (rec2.demDay !== today) { rec2.demDay = today; rec2.demCount = 0; }
      if (rec2.demCount >= DEM_SPACE_DAY)
        return send(res, 429, 'text/plain',
                    'DEM limit reached (' + DEM_SPACE_DAY + ' per day) — try again tomorrow');
      rec2.demCount++; writeSpaceRec(dsp, rec2);
      bumpServerDem(today, cost);
    }
    try { fs.unlinkSync(demFor(id)); } catch (e) {}   // allow an explicit redo
    demCorrect(id)
      .then((dem) => send(res, 200, 'application/json',
        JSON.stringify({ ok: true, gainFt: Math.round(dem.gainM * 3.28084) })))
      .catch((e) => send(res, 502, 'text/plain', String(e.message || e)));
    return;
  }

  if (req.method === 'GET' && p === '/strava/auth') {
    if (!STRAVA_ID) return send(res, 404, 'text/plain', 'set STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET first');
    const url = 'https://www.strava.com/oauth/authorize?client_id=' + STRAVA_ID +
      '&response_type=code&redirect_uri=' + encodeURIComponent(base(req) + '/strava/callback') +
      '&approval_prompt=auto&scope=activity:write';
    return send(res, 302, 'text/plain', '', { Location: url });
  }
  if (req.method === 'GET' && p === '/strava/callback') {
    if (!STRAVA_ID) return send(res, 404, 'text/plain', 'not configured');
    const code = u.searchParams.get('code');
    if (!code) return send(res, 400, 'text/plain', 'no code');
    fetchJson('https://www.strava.com/oauth/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'client_id=' + STRAVA_ID + '&client_secret=' + STRAVA_SECRET + '&code=' + code + '&grant_type=authorization_code'
    }).then((j) => {
      fs.writeFileSync(tokFile, JSON.stringify(j));
      send(res, 200, 'text/html', '<h2>Strava connected ✓</h2><a href="/">back to hikes</a>');
    }).catch((e) => send(res, 502, 'text/plain', 'token exchange failed: ' + e.message));
    return;
  }
  m = p.match(/^\/strava\/send\/([a-f0-9]{6,})$/);
  if (req.method === 'POST' && m && fs.existsSync(fileFor(m[1]))) {
    if (!STRAVA_ID) return send(res, 404, 'text/plain', 'not configured');
    stravaUpload(m[1])
      .then((r) => send(res, r.status < 300 ? 200 : 502, 'text/plain',
        r.status < 300 ? 'Sent to Strava ✓ (processing)' : 'Strava said HTTP ' + r.status + ': ' + r.text))
      .catch((e) => send(res, 502, 'text/plain', String(e.message || e)));
    return;
  }

  // Self-hosting convenience only: in multi-user mode a global "newest" would hand
  // out whoever uploaded last, which is someone else's track.
  if (req.method === 'GET' && p === '/latest' && SINGLE_USER) {
    const items = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.gpx'))
      .map((f) => ({ id: f.slice(0, -4), t: fs.statSync(path.join(DATA_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (!items.length) return send(res, 302, 'text/plain', '', { Location: '/' });
    return send(res, 302, 'text/plain', '', { Location: '/m/' + items[0].id });
  }

  const showTrack = (render, id) => {
    const own = ownsTrack(req, id), sp = (readMeta(id) || {}).space;
    const home = (own && !SINGLE_USER && sp) ? '/u/' + sp : '/';
    send(res, 200, 'text/html; charset=utf-8', render(id, fs.readFileSync(fileFor(id), 'utf8'), own, home));
  };
  m = p.match(/^\/t\/([a-f0-9]{6,})$/);
  if (req.method === 'GET' && m && fs.existsSync(fileFor(m[1]))) {
    return showTrack(viewer, m[1]);
  }
  m = p.match(/^\/m\/([a-f0-9]{6,})$/);
  if (req.method === 'GET' && m && fs.existsSync(fileFor(m[1]))) {
    return showTrack(mapPage, m[1]);
  }
  m = p.match(/^\/d\/([a-f0-9]{6,})$/);
  if (req.method === 'GET' && m && fs.existsSync(fileFor(m[1]))) {
    const d = new Date(hikeTime(m[1], fs.statSync(fileFor(m[1])).mtimeMs));
    const pad = (n) => String(n).padStart(2, '0');
    const nm = hikeName(m[1]).replace(/[^\w\- ]/g, '').trim().replace(/ +/g, '-');
    const fn = (nm ? nm + '-' : 'hike-') + d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) +
               '-' + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + '.gpx';
    return send(res, 200, 'application/gpx+xml', fs.readFileSync(fileFor(m[1])),
      { 'Content-Disposition': 'attachment; filename="' + fn + '"' });
  }

  // ---------- admin ----------
  if (p === '/admin' || p.indexOf('/admin/') === 0) {
    if (!adminOk(req, u)) return send(res, 404, 'text/plain', 'not found');
    // arriving with ?t=<token> sets a cookie so the token stops travelling in URLs
    if (req.method === 'GET' && p === '/admin' && u.searchParams.get('t') === ADMIN_TOKEN)
      return send(res, 302, 'text/plain', '', {
        Location: '/admin',
        'Set-Cookie': setCookie('adm', ADMIN_TOKEN, 30)
      });
    if (req.method === 'GET' && p === '/admin') {
      cleanup(true);
      return send(res, 200, 'text/html; charset=utf-8', adminPage(req));
    }
    let am = p.match(/^\/admin\/(tier|block|drop)\/([A-Za-z2-7]{10})$/);
    if (req.method === 'POST' && am) {
      const sp = normSpace(am[2]);
      const rec = sp && readSpaceRec(sp);
      if (!rec) return send(res, 404, 'text/plain', 'unknown space');
      if (am[1] === 'drop') {
        let n = 0;
        for (const f of fs.readdirSync(DATA_DIR)) {
          if (!f.endsWith('.gpx')) continue;
          const id = f.slice(0, -4);
          if ((readMeta(id) || {}).space === sp) { dropTrack(id); n++; }
        }
        try { fs.unlinkSync(spaceFile(sp)); } catch (e) {}
        console.log('admin: dropped space ' + sp + ' (' + n + ' tracks)');
        return send(res, 200, 'text/plain', 'dropped ' + n);
      }
      readBody(req, res, 100, (over, buf) => {
        const v = buf.toString('utf8').trim();
        if (am[1] === 'tier') rec.tier = (v === 'friend') ? 'friend' : 'guest';
        else rec.blocked = (v === '1');
        writeSpaceRec(sp, rec);
        console.log('admin: ' + sp + ' ' + am[1] + '=' + v);
        send(res, 200, 'text/plain', 'ok');
      });
      return;
    }
    return send(res, 404, 'text/plain', 'not found');
  }

  // The phone fetches this once and forwards the bytes to the watch, which blits them
  // directly. That is why there is no QR code on the phone or on the watch at all.
  m = p.match(/^\/[qQ][rR]\/([A-Za-z2-7]{10})$/);
  if (req.method === 'GET' && m) {
    const sp = normSpace(m[1]);
    if (!sp || !readSpaceRec(sp)) return send(res, 404, 'text/plain', 'unknown space');
    try {
      const q = qrcode.pack(spaceQrText(req, sp));
      return send(res, 200, 'application/json', JSON.stringify({
        size: q.size, version: q.version, text: spaceQrText(req, sp),
        bits: q.bytes.toString('base64')
      }));
    } catch (e) { return send(res, 500, 'text/plain', String(e.message || e)); }
  }

  if (req.method === 'GET' && p === '/license')
    return send(res, 200, 'text/plain; charset=utf-8', LICENSE_TEXT);

  if (req.method === 'GET' && p === '/robots.txt')
    return send(res, 200, 'text/plain', 'User-agent: *\nDisallow: /\n');

  // "/" is the splash in multi-user mode and your own list when self-hosting.
  if (req.method === 'GET' && p === '/') {
    cleanup();
    if (SINGLE_USER) {
      const rec = readSpaceRec(LOCAL_SPACE) || newSpaceRec();
      return send(res, 200, 'text/html; charset=utf-8', hikeListPage(req, LOCAL_SPACE, rec));
    }
    return send(res, 200, 'text/html; charset=utf-8', splashPage(req));
  }

  // A space's own list. The 10-char id in the URL IS the credential — there is no
  // global listing anywhere, and tracks live at flat /t/<id> so sharing one hike
  // never exposes the rest of the space.
  // The path is matched case-insensitively on purpose. A QR encodes its URL in
  // alphanumeric mode, which has no lowercase letters, so scanning one asks for
  // "/U/CODE": the browser lowercases the host for you but never the path. Anything
  // that is not already canonical redirects to /u/<UPPERCASE CODE>, so a scan and a
  // bookmark end up at the same clean address.
  m = p.match(/^\/[uU]\/([A-Za-z2-7]{10})$/);
  if (req.method === 'GET' && m) {
    const sp = normSpace(m[1]);
    const rec = sp && readSpaceRec(sp);
    if (!rec) return send(res, 404, 'text/html; charset=utf-8', notFoundPage(req));
    if (p !== '/u/' + sp)
      return send(res, 301, 'text/plain', '', { Location: '/u/' + sp });
    cleanup();
    return send(res, 200, 'text/html; charset=utf-8', hikeListPage(req, sp, rec),
                { 'Set-Cookie': setCookie('sp', sp, 365) });
  }
  send(res, 404, 'text/plain', 'not found or expired');
}

server.listen(PORT, () => console.log('hike server v' + VERSION + ' listening on ' + PORT +
  (TOKEN ? ' (upload token required)' : '') + (TTL_MS ? '' : ' (hikes kept forever)')));
