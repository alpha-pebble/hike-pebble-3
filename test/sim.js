// Simulated PebbleKit JS environment: lets test/*.js load the REAL src/pkjs/index.js
// and drive it with synthetic GPS fixes on a fake clock. Node 18+, zero deps.
const path = require('path');

const IDX = path.join(__dirname, '..', 'src', 'pkjs', 'index.js');

function boot(opts) {
  opts = opts || {};
  const S = {
    now: opts.startMs || 1780000000000,
    sent: [],            // every Pebble.sendAppMessage payload
    uploads: [],         // every XHR body
    geoCb: null,
    gpsOn: false,
    watchRegs: 0,
    pollFix: null,       // answer for getCurrentPosition (null = shim never calls back)
    intervals: [],
    appmsg: null,
  };
  Date.now = () => S.now;

  global.Pebble = {
    addEventListener: (ev, cb) => {
      if (ev === 'appmessage') S.appmsg = cb;
      if (ev === 'showConfiguration') S.showConfig = cb;
      // captured as well as deferred, so a test can run the boot path synchronously
      if (ev === 'ready') { S.readyCb = cb; setImmediate(() => cb()); }
    },
    sendAppMessage: (m) => S.sent.push(m),
    openURL: (u) => { S.opened = u; },
  };
  Object.defineProperty(global, 'navigator', { configurable: true, value: { geolocation: {
    watchPosition: (ok) => { S.geoCb = ok; S.gpsOn = true; return ++S.watchRegs; },
    clearWatch: () => { S.geoCb = null; S.gpsOn = false; },
    getCurrentPosition: (ok) => { if (S.pollFix) ok(S.pollFix); },
  }}});
  global.localStorage = {
    _s: Object.assign({}, opts.storage || {}),   // pre-seed to simulate a restart
    getItem(k) { return this._s[k] || null; },
    setItem(k, v) { this._s[k] = v; },
    removeItem(k) { delete this._s[k]; },
  };
  // S.httpFail: array of URL substrings whose requests should fail (network error),
  // so tests can kill a backend hostname and watch the failover.
  S.httpFail = [];
  S.space = null;            // the space this fake server has minted, if any
  S.tier = 'guest';
  S.trackSeq = 0;
  S.hold = false; S.held = [];
  S.release = () => { const h = S.held.splice(0); h.forEach((f) => f()); };
  global.XMLHttpRequest = function () {
    this.headers = {};
    this.open = function (m, u) { this.method = m; this.url = u; };
    this.setRequestHeader = function (k, v) { this.headers[k] = v; };
    // S.hold: requests stay on the air until S.release(), to see what overlaps
    this.send = function (body) {
      var self = this;
      if (S.hold) { S.held.push(function () { self.answer(body); }); return; }
      this.answer(body);
    };
    this.answer = function (body) {
      var self = this;
      var host = this.url.replace(/\/(upload|qr)\b.*$/, '');
      if (this.method !== 'GET') S.uploads.push({ url: this.url, body: body, headers: this.headers });
      if (S.httpFail.some(function (f) { return self.url.indexOf(f) >= 0; })) {
        if (this.onerror) this.onerror();
        return;
      }
      if (S.httpStatus && S.httpStatus !== 200) {   // let a test make the server refuse
        this.status = S.httpStatus;
        this.responseText = 'refused by the test';
        if (this.onload) this.onload();
        return;
      }
      if (S.forgotten && this.headers['X-Space'] === S.forgotten) {   // the server lost our space
        this.status = 404; this.responseText = 'unknown space';
        if (this.onload) this.onload();
        return;
      }
      this.status = 200;
      if (/\/qr\//.test(this.url)) {
        // the real endpoint returns a packed QR; 79 bytes is version 2 (25x25)
        var bits = Buffer.alloc(79); bits[0] = 0xff;
        this.responseText = JSON.stringify({ size: 25, version: 2,
          text: (host + '/u/' + S.space).toUpperCase(), bits: bits.toString('base64') });
      } else {
        // mint a space on the first upload, then honour the X-Space header
        if (!S.space) S.space = 'TESTSPACE7';
        var sp = this.headers['X-Space'] || S.space;
        var id = 'a1b2c3d4e5f' + (++S.trackSeq);
        this.responseText = JSON.stringify({
          url: host + '/t/' + id, space: sp, spaceUrl: host + '/u/' + sp,
          tier: S.tier, keepDays: S.tier === 'guest' ? 7 : 0
        });
      }
      if (this.onload) this.onload();
    };
  };
  global.setInterval = (fn) => { S.intervals.push(fn); return S.intervals.length; };
  global.clearInterval = (id) => { if (id) S.intervals[id - 1] = null; };

  // The published sources ship a NON-URL placeholder for the backend address, so tests
  // substitute real hosts. Loading through new Function (rather than require) also
  // mirrors PebbleKit JS more closely: there, the file is the whole scope.
  const PLACEHOLDER = '["SET BACKEND URL - see README"]';
  let src = require('fs').readFileSync(IDX, 'utf8');
  if (src.indexOf(PLACEHOLDER) < 0) throw new Error('backend placeholder not found in index.js');
  const hostList = opts.hosts || ['https://primary.test', 'https://spare.test'];
  src = src.replace(PLACEHOLDER, JSON.stringify(hostList));
  S.hosts = hostList;
  new Function(src)();

  // ---- driving helpers ----
  S.advance = (ms) => { S.now += ms; };
  S.timers = () => S.intervals.forEach((fn) => fn && fn());   // fire all setInterval bodies
  S.cmd = (payload) => S.appmsg({ payload: payload });
  S.pos = (lat, lon, o) => {
    o = o || {};
    return {
      coords: {
        latitude: lat, longitude: lon,
        altitude: (o.ele === undefined) ? 20 : o.ele,
        accuracy: (o.acc === undefined) ? 8 : o.acc,
        altitudeAccuracy: (o.vacc === undefined) ? 5 : o.vacc,
        speed: (o.speed === undefined) ? 1.2 : o.speed,
      },
      timestamp: S.now - (o.age || 0),
    };
  };
  S.fix = (lat, lon, o) => { if (S.geoCb) S.geoCb(S.pos(lat, lon, o)); };
  S.poll = (lat, lon, o) => { S.pollFix = S.pos(lat, lon, o); S.timers(); S.pollFix = null; };
  S.last = (key) => { const m = S.sent.filter((x) => key in x).pop(); return m ? m[key] : null; };
  S.clear = () => { S.sent = []; S.uploads = []; };
  S.ready = () => { if (S.readyCb) S.readyCb(); };     // run the boot path now
  S.gear = () => { if (S.showConfig) S.showConfig(); };
  return S;
}

// tiny assertion collector
function suite(name) {
  const rows = [];
  return {
    check(label, ok, extra) {
      rows.push(!!ok);
      console.log((ok ? '  PASS ' : '  FAIL ') + label + (extra !== undefined && extra !== null && extra !== '' ? '  [' + extra + ']' : ''));
    },
    done() {
      const pass = rows.filter(Boolean).length;
      console.log('  ' + pass + '/' + rows.length + ' ' + name + (pass === rows.length ? '  OK' : '  <-- FAILURES'));
      return pass === rows.length;
    },
  };
}

function haversine(la1, lo1, la2, lo2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

module.exports = { boot, suite, haversine, IDX };
