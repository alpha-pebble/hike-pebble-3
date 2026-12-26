// ============================================================================
// Hike Pebble 3, phone side (PebbleKit JS): the GPS brain, the track log and the
// GPX export. The watch only shows what it is told and sends button presses.
//
// JS_VERSION must match APP_VERSION in main.c, VERSION in server.js and the project's
// App Version. The console prints it at boot: if the log does not say the version you
// expect, this file was not re-pasted.
//
// Commands from the watch (CMD):
//    1 start            2 pause              3 resume           4 stop
//    5 restore a session after the watchapp was relaunched (stays paused)
//    7 drop a marker    8 final export       9 export mid-hike
//   10 settings changed mid-hike
//   11 pre-warm: the watch is on its start screen, so no hike is running
//   12 "I am tracking and hear nothing": recycle GPS, or pick the session up again
//   13 how far am I from where I paused?    14 send my link and its QR
// FIX to the watch: 0 no fix yet, 1 tracking fix, 2 ready (start screen),
//   3 this script has just booted and does not know what the watch is doing
// ============================================================================

var JS_VERSION = "3.1";   // keep in sync with main.c APP_VERSION

var watchId = null;
var tracking = false, paused = false;
var lastLat = null, lastLon = null, lastT = 0;   // accumulation point
var rawLat = null, rawLon = null;                // last fix position (for waypoints)
var distM = 0, gainM = 0;
var anchorElev = null, curElev = null, curAcc = null;
var haveFix = false;
var sunLat = null, sunLon = null;                // where to work out the sunset for
var speedEma = -1;                               // smoothed speed, cm/s
var startLat = null, startLon = null;            // trailhead (first accepted fix)
var sid = null;                                  // session id -> one server entry per hike
var eleRejects = 0, distRejects = 0;             // consecutive-glitch counters
var lastEleT = 0;
var eleBuf = [], eleSm = null;                   // elevation median buffer + smoothed value
var lastGainLat = null, lastGainLon = null;      // movement gate for gain accumulation
var lastGoodEle = null;                          // never write a fake 0.0 m into the GPX
var gpsStartT = 0, warmLat = null, warmLon = null, warmOk = false;   // first-fix warm-up
var warmAnchorT = 0;   // when the current pairing anchor ARRIVED (cache arrives instantly)
var warmPoll = 0;      // active poll while warming — stationary iOS stops pushing fixes
var lastLiveT = 0, lastRecycleT = 0;     // GPS-dead watchdog: last USABLE fix (fresh/accepted)
var gradeRing = [];                              // [{d: distM, e: elev}] for grade %
var msgCount = 0, lastCkptPts = 0, lastSaePts = 0;
var profWinMin = 0;   // Profile-corner sparkline window (min) from the watch; 0 = all time
// v2.4: BACK_M must come from a trustworthy position only (an inaccurate or cached
// fix used to publish a bogus distance-to-trailhead and break auto-finish).
var backLat = null, backLon = null;
// v2.4: anchor the trailhead at START from the BEST fix of the first seconds, not
// from whatever fix happens to arrive once the hiker is already moving.
var anchorAcc = 1e9, anchorUntil = 0, startPoll = 0;
var ANCHOR_MS = 20000;         // pick the best-accuracy fix within this window
// v2.4: resume probe — displacement from the pause point is the only signal that
// separates "walking the route again" from "milling around a shop".
var pLat = null, pLon = null, probing = false, probeStop = 0;
var PROBE_FIRE_M = 120;        // report-and-stop threshold (watch decides too)
var PROBE_MAX_MS = 80000;      // hard stop so a probe can never run forever

// track log + waypoints (parallel arrays, kept compact)
var tLat = [], tLon = [], tEle = [], tT = [];
var wLat = [], wLon = [], wEle = [], wT = [], wKind = [];   // kind: 0 marker · 1 pause
var lastLogLat = null, lastLogLon = null;

var DEADBAND_M   = 3;
var ACC_GATE     = 40;    // horizontal accuracy gate, m
var VRATE_MAX    = 3;     // max plausible vertical rate, m/s
// NOTE: there is NO vertical-accuracy gate any more, because there is no such data.
// Read from the (now open-source) Pebble app: the PKJS bridge builds the position as
//   { coords: { latitude, longitude, accuracy, altitude, heading, speed } }
// -- no altitudeAccuracy, no timestamp. CLLocation.verticalAccuracy is never read.
// So altitude quality has to come from ROBUST STATISTICS instead of a quality field.
//
// Elevation pipeline (v2.7): median (kills spikes) -> light EMA (kills jitter) -> deadband.
// Measured against USGS ned10m on two real tracks: per-sample altitude is already
// barometer-class (sd 2.4 m, iOS fuses the phone barometer into CLLocation.altitude),
// so the old 2.7x gain over-report was the deadband RECTIFYING that noise, not a bad
// sensor. This pipeline cut false gain on flat ground by ~9x while keeping a real
// 600 m climb within 1.2 % and rolling terrain within 8 %.
var ELE_MED_W    = 5;     // median window (centred -> costs a 2-sample lag)
var ELE_EMA      = 0.5;   // light smoothing applied after the median
var GAIN_MOVE_M  = 10;    // never accumulate gain unless we actually moved this far
var SPEED_CAP    = 7;     // max plausible ground speed, m/s (~15.7 mph)
var GLITCH_RESET = 3;     // consecutive rejects before re-anchoring (real change, not glitch)
var MIN_MOVE     = 5;
var TRACK_MIN_M  = 10;    // log a track point at most every 10 m
var MAX_PTS      = 15000;
var GRADE_SPAN_M = 30;    // grade % measured over at least this distance
// Auto-upload interval comes from the watch (Settings -> Auto upload). 0 = off, which
// is the default: every copy re-sends the whole track, so a 4-hour hike at 10 minutes
// is ~24 uploads and ~2 MB of mobile data. The timer ticks once a minute and compares
// elapsed time, so changing the setting mid-hike takes effect immediately.
var CKPT_TICK_MS = 60 * 1000;
var ckptMin = 0, lastCkptT = 0;

// GPS warm-up: iOS serves a cached last-known location as the first fix(es) after
// watchPosition starts (maximumAge:0 is NOT honored by the Pebble app shim) — it can
// be hours old and miles away. We CANNOT test its age: the bridge does not pass
// pos.timestamp (verified in the app source), so staleness is detected purely by
// ARRIVAL TIME (a cache is served in the first ~1 s) and by CONSISTENCY between fixes.
var WARM_MIN_MS  = 3000;   // ignore everything in the first seconds after GPS start
var WARM_ACC     = 50;     // accuracy gate during warm-up, m (consistency is the real guard)
var WARM_DIST    = 150;    // two consecutive fixes must agree within this, m
// Stationary fallback: with no movement iOS may deliver too few fixes to ever pair.
// Accept a single good fix once WARM_SOLO_MS has passed, provided that fix ARRIVED at
// least WARM_ANCHOR_MIN_MS after GPS start — the cached fix lands in the first ~1 s,
// so it can never qualify. (This used to require a fresh pos.timestamp, which the
// bridge never sends, so the whole fallback was dead code.)
var WARM_SOLO_MS       = 10000;
var WARM_ANCHOR_MIN_MS = 2000;
// Tracking watchdog: recycle the subscription after this long without a live fix.
// Generous on purpose — rest stops legitimately stop deliveries; the fast path for
// real outages is the watch's movement-gated CMD 12 kick at 45 s.
var GPS_DEAD_MS  = 120000;

// ===========================================================================
//  BACKEND ADDRESS - the one thing to set before building.
//
//  Put your own server here. The backend is two small files; see the README for
//  how to run it. List more than one host and they are tried in order, which is
//  useful if you have a spare name for the same machine.
//
//      var UPLOAD_HOSTS = ["https://hike.example.com"];
//
//  Leaving the placeholder makes the watch show NO BACKEND instead of failing
//  like a network error. That is deliberate: a build where this was forgotten
//  then announces itself on the very first export rather than in the reviews.
// ===========================================================================
var UPLOAD_HOSTS = ["SET BACKEND URL - see README"];
var UPLOAD_TOKEN = "";    // optional; must match server env UPLOAD_TOKEN if set
var hostIdx      = 0;     // index into UPLOAD_HOSTS that last worked
var lastUrl      = "";    // opened by the ⚙ gear icon: this install's own list

// The whole identity system, v3.0: the server mints a 10-character space on the first
// upload and we keep it here. No account, no registration, nothing to log in to. It is
// also the credential for the private list page, so it is never put in a query string.
var SPACE = null;
var spaceTier = '', spaceKeepDays = 0;

// A URL is required; anything else means the build was never configured.
function backendConfigured() {
  for (var i = 0; i < UPLOAD_HOSTS.length; i++)
    if (/^https?:\/\//i.test(UPLOAD_HOSTS[i])) return true;
  return false;
}

function haversine(la1, lo1, la2, lo2) {
  var R = 6371000, rad = Math.PI / 180;
  var dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
  var a = Math.sin(dLa / 2) * Math.sin(dLa / 2) +
          Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) * Math.sin(dLo / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function bearingTo(la1, lo1, la2, lo2) {          // initial bearing, degrees 0-359
  var rad = Math.PI / 180;
  var y = Math.sin((lo2 - lo1) * rad) * Math.cos(la2 * rad);
  var x = Math.cos(la1 * rad) * Math.sin(la2 * rad) -
          Math.sin(la1 * rad) * Math.cos(la2 * rad) * Math.cos((lo2 - lo1) * rad);
  return Math.round((Math.atan2(y, x) * 180 / Math.PI + 360) % 360);
}

// Minutes until today's sunset at lat/lon (SunCalc-style; validated to ~1 min).
// Returns -1 while the sun is down, all the way to sunrise, and -2 if it never sets (polar).
function minutesToSunset(lat, lon, nowMs) {
  var rad = Math.PI / 180, dayMs = 86400000, J1970 = 2440588, J2000 = 2451545;
  function toJulian(ms)  { return ms / dayMs - 0.5 + J1970; }
  function fromJulian(j) { return (j + 0.5 - J1970) * dayMs; }
  function toDays(ms)    { return toJulian(ms) - J2000; }
  var e = rad * 23.4397;
  function solarMeanAnomaly(d) { return rad * (357.5291 + 0.98560028 * d); }
  function eclipticLongitude(M) {
    var C = rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    return M + C + rad * 102.9372 + Math.PI;
  }
  var lw = rad * -lon, phi = rad * lat, d = toDays(nowMs);
  var n = Math.round(d - 0.0009 - lw / (2 * Math.PI));
  var ds = 0.0009 + lw / (2 * Math.PI) + n;
  var M = solarMeanAnomaly(ds), L = eclipticLongitude(M);
  var dec = Math.asin(Math.sin(e) * Math.sin(L));
  var cosw = (Math.sin(-0.833 * rad) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (cosw > 1) return -1;                        // polar night
  if (cosw < -1) return -2;
  var half = Math.acos(cosw) / (2 * Math.PI);     // half of the daylight, in days
  var noon = J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  // before sunrise it is still last night, not "16 hours to sunset"
  if (nowMs < fromJulian(noon - half)) return -1;
  var min = Math.round((fromJulian(noon + half) - nowMs) / 60000);
  return (min < 0) ? -1 : min;
}

// ---------- session persistence (survives a Pebble-app/JS restart) ----------
function saveSession() {
  try {
    if (!tracking) { localStorage.removeItem("pgt"); return; }
    var t = [], w = [], i;
    for (i = 0; i < tLat.length; i++)
      t.push([+tLat[i].toFixed(6), +tLon[i].toFixed(6), +tEle[i].toFixed(1), (tT[i] / 1000) | 0]);
    for (i = 0; i < wLat.length; i++)
      w.push([+wLat[i].toFixed(6), +wLon[i].toFixed(6), +wEle[i].toFixed(1), (wT[i] / 1000) | 0, wKind[i] || 0]);
    localStorage.setItem("pgt", JSON.stringify({
      v: 2, sid: sid, distM: Math.round(distM), gainM: Math.round(gainM),
      startLat: startLat, startLon: startLon, deadband: DEADBAND_M,
      prof: profWinMin, ckpt: ckptMin, t: t, w: w
    }));
    lastSaePts = tLat.length;
  } catch (e) { console.log("save failed: " + e); }
}
function restoreSession() {
  try {
    var s = JSON.parse(localStorage.getItem("pgt") || "null");
    if (!s || s.v !== 2 || !s.t) return false;
    var i;
    tLat = []; tLon = []; tEle = []; tT = []; wLat = []; wLon = []; wEle = []; wT = []; wKind = [];
    for (i = 0; i < s.t.length; i++) { tLat.push(s.t[i][0]); tLon.push(s.t[i][1]); tEle.push(s.t[i][2]); tT.push(s.t[i][3] * 1000); }
    for (i = 0; i < s.w.length; i++) { wLat.push(s.w[i][0]); wLon.push(s.w[i][1]); wEle.push(s.w[i][2]); wT.push(s.w[i][3] * 1000); wKind.push(s.w[i][4] || 0); }
    if (tLat.length) { lastLogLat = tLat[tLat.length - 1]; lastLogLon = tLon[tLon.length - 1]; }
    distM = s.distM || 0; gainM = s.gainM || 0;
    startLat = s.startLat; startLon = s.startLon;
    sid = s.sid; DEADBAND_M = s.deadband || DEADBAND_M;
    if (s.prof != null) profWinMin = s.prof;       // without these a recovered hike quietly
    if (s.ckpt != null) ckptMin = s.ckpt;          // lost its auto-upload and profile window
    lastCkptT = Date.now();
    tracking = true; paused = true; haveFix = false; anchorElev = null;
    lastLat = null; lastLon = null; gradeRing = [];
    console.log("restored session " + sid + ": " + tLat.length + " pts, " + (distM | 0) + " m");
    return true;
  } catch (e) { console.log("restore failed: " + e); return false; }
}

function sendToWatch(fix) {
  var msg = {
    "DIST_M": Math.round(distM),
    "GAIN_M": Math.round(gainM),
    "ACC_M":  (curAcc == null) ? 0 : Math.round(curAcc),
    "FIX":    fix,
    "SUNSET_MIN": (sunLat === null) ? -2 : minutesToSunset(sunLat, sunLon, Date.now()),
    "SPEED_CMS":  (speedEma < 0) ? -1 : Math.round(speedEma)
  };
  // a paused GPS probe must not touch elevation stats (max elev / gain live off this)
  // smoothed value: keeps the Altitude corner steady and stops a single spike from
  // setting a bogus MAX ELEV in the summary
  var showEle = (eleSm != null) ? eleSm : curElev;
  if (showEle != null && !(tracking && paused)) msg["ELEV_M"] = Math.round(showEle);
  // BACK_M only from a warm, accurate position — the watch's auto-finish trusts it
  if (startLat != null && backLat != null) {
    msg["BACK_M"]   = Math.round(haversine(backLat, backLon, startLat, startLon));
    msg["BACK_BRG"] = bearingTo(backLat, backLon, startLat, startLon);
  }
  msg["GRADE_PCT"] = gradeNow();
  if ((++msgCount % 15) === 0) {                 // sparkline ~every 15 fixes
    var prof = buildProfileBytes();
    if (prof) msg["ELEV_PROF"] = prof;
  }
  Pebble.sendAppMessage(msg);
}

function gradeNow() {                             // % over the last >=30 m; -128 unknown
  var n = gradeRing.length;
  if (n < 2) return -128;
  var now = gradeRing[n - 1], j = n - 2;
  while (j > 0 && now.d - gradeRing[j].d < GRADE_SPAN_M) j--;
  var dd = now.d - gradeRing[j].d;
  if (dd < GRADE_SPAN_M * 0.8) return -128;
  var g = Math.round((now.e - gradeRing[j].e) / dd * 100);
  if (g > 40) g = 40; if (g < -40) g = -40;
  return g;
}
function buildProfileBytes() {                    // 24 bytes, elevation 0..200 normalized
  var n = tEle.length;
  if (n < 2) return null;
  var lo = 0;
  if (profWinMin > 0) {                           // sliding window: last profWinMin minutes
    var cutoff = Date.now() - profWinMin * 60000;
    lo = n - 1;
    while (lo > 0 && tT[lo - 1] >= cutoff) lo--;
    if (n - lo < 2) lo = n - 2;                   // keep at least 2 points to draw a line
  }
  var m = n - lo, out = [], N = 24, mn = 1e9, mx = -1e9, i, v;
  for (i = 0; i < N; i++) {
    v = tEle[lo + Math.round(i * (m - 1) / (N - 1))];
    out.push(v);
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  var range = (mx - mn) < 2 ? 2 : (mx - mn);
  for (i = 0; i < N; i++) out[i] = Math.round((out[i] - mn) / range * 200);
  return out;
}

function onPosition(pos) {
  var c = pos.coords, now = Date.now();
  curAcc = c.accuracy;
  var goodAcc = (c.accuracy == null) || (c.accuracy <= ACC_GATE);

  // --- elevation gate: plausible vertical rate only (no accuracy field exists) ---
  if (c.altitude !== null && c.altitude !== undefined) {
    var rOk = true;
    if (curElev != null && lastEleT > 0) {
      var dtE = (now - lastEleT) / 1000;
      if (dtE <= 0) rOk = (Math.abs(c.altitude - curElev) < 2);   // duplicate: only if consistent
      else if (Math.abs(c.altitude - curElev) / dtE > VRATE_MAX) rOk = false;
    }
    if (rOk || eleRejects >= GLITCH_RESET) {
      curElev = c.altitude; lastEleT = now; eleRejects = 0; lastGoodEle = c.altitude;
    } else {
      eleRejects++;
    }
  }

  // --- live speed: clamp + EMA (display only; GPX keeps raw positions) ---
  if (c.speed != null && c.speed >= 0) {
    var cms = Math.round(Math.min(c.speed, SPEED_CAP) * 100);
    speedEma = (speedEma < 0) ? cms : Math.round(0.4 * cms + 0.6 * speedEma);
  } else speedEma = -1;

  sunLat = c.latitude; sunLon = c.longitude;

  // --- warm-up: reject the cached/stale first fixes until two consecutive fresh,
  //     accurate, mutually-consistent fixes arrive (>=3 s after GPS start).
  //     Runs while idle too (CMD 11 pre-warm), so START can be instant.
  if (!warmOk) {
    var wAcc = (c.accuracy == null) || (c.accuracy <= WARM_ACC);
    var wTime = (now - gpsStartT) >= WARM_MIN_MS;
    // identical re-serve (the shim handing back the same fix): same coordinates.
    // A re-serve must never confirm itself as the second half of a pair.
    var wSameFix = (warmLat !== null && c.latitude === warmLat && c.longitude === warmLon);
    if (wAcc && !wSameFix) {
      lastLiveT = now;                     // usable delivery — feeds the watchdog
      var wConsistent = (warmLat !== null) &&
                        haversine(warmLat, warmLon, c.latitude, c.longitude) <= WARM_DIST;
      if (wConsistent && wTime) { warmOk = true; stopWarmPoll(); }   // pair confirmed
      if (!wConsistent) warmAnchorT = now;   // first fix, or a jump -> new lineage
      warmLat = c.latitude; warmLon = c.longitude;
    }
    // bad/duplicate fix: keep the anchor — accuracy dips or re-serves must not erase
    // pairing progress (an early reset here starved stationary warm-ups in the field)
  }

  // Position for markers. The first fixes after every GPS start are a cached location,
  // possibly miles away, so once we know where we are they must not overwrite it.
  if (warmOk || rawLat === null) { rawLat = c.latitude; rawLon = c.longitude; }

  // trustworthy position for BACK_M / the trailhead anchor / the probe
  if (warmOk && goodAcc) {
    backLat = c.latitude; backLon = c.longitude;
    // anchor (or improve) the trailhead during the opening window after START
    if (tracking && now < anchorUntil && (c.accuracy == null || c.accuracy < anchorAcc)) {
      startLat = c.latitude; startLon = c.longitude;
      anchorAcc = (c.accuracy == null) ? 30 : c.accuracy;
    }
  }

  // --- paused GPS probe: answer "how far from the pause point am I?" ---
  if (probing && tracking && paused) {
    if (warmOk && goodAcc && pLat !== null) {
      var pd = Math.round(haversine(c.latitude, c.longitude, pLat, pLon));
      Pebble.sendAppMessage({ "PAUSE_D_M": pd });      // minimal msg: mutates nothing else
      if (pd >= PROBE_FIRE_M) { probing = false; stopGps(); }
    }
    if (now > probeStop) { probing = false; stopGps(); }
    return;                                            // never accumulate while paused
  }

  if (tracking && !paused && goodAcc) {
    if (!warmOk) { sendToWatch(0); return; }           // watch keeps showing "GPS..."
    haveFix = true; lastLiveT = now;
    if (startLat === null) { startLat = c.latitude; startLon = c.longitude; anchorAcc = (c.accuracy == null) ? 30 : c.accuracy; }

    // --- distance with speed gate (teleport/jitter glitches rejected) ---
    if (lastLat !== null) {
      var d = haversine(lastLat, lastLon, c.latitude, c.longitude);
      var dtD = (now - lastT) / 1000;
      var tooFast = (dtD > 0) && (d / dtD > SPEED_CAP);
      if (tooFast && distRejects < GLITCH_RESET) {
        distRejects++;
      } else {
        if (tooFast) { /* consistent -> re-anchor without adding distance */ }
        else if (d >= MIN_MOVE) distM += d;
        if (!tooFast && d < MIN_MOVE) { /* keep anchor */ }
        else { lastLat = c.latitude; lastLon = c.longitude; lastT = now; }
        distRejects = 0;
      }
    } else {
      lastLat = c.latitude; lastLon = c.longitude; lastT = now;
    }

    // --- elevation smoothing, fed ONLY by positionally-sane fixes ---
    // A fix the speed gate just rejected as a teleport is not trustworthy vertically
    // either; letting its altitude into the filter is how a glitch burst (e.g. a run of
    // phone-reported 0.0 m) survives a median and becomes permanent invented gain.
    if (distRejects === 0 && curElev != null && lastEleT === now) {
      eleBuf.push(curElev);
      if (eleBuf.length > ELE_MED_W) eleBuf.shift();
      if (eleBuf.length === ELE_MED_W) {
        var srt = eleBuf.slice().sort(function (a, b) { return a - b; });
        var med = srt[(ELE_MED_W - 1) >> 1];
        eleSm = (eleSm === null) ? med : ELE_EMA * med + (1 - ELE_EMA) * eleSm;
      }
    }

    // --- gain: smoothed elevation, deadband, and ONLY while actually moving ---
    // Standing still used to be a major false-gain source: samples pile up at one spot
    // and the deadband rectifies their noise into permanent gain (measured ~250 ft from
    // a single 10-minute rest stop). No movement -> no gain, by construction.
    if (eleSm != null && lastEleT === now) {
      var movedEnough = (lastGainLat === null) ||
        haversine(lastGainLat, lastGainLon, c.latitude, c.longitude) >= GAIN_MOVE_M;
      if (movedEnough) {
        lastGainLat = c.latitude; lastGainLon = c.longitude;
        if (anchorElev === null) anchorElev = eleSm;
        else if (eleSm >= anchorElev + DEADBAND_M) { gainM += (eleSm - anchorElev); anchorElev = eleSm; }
        else if (eleSm <= anchorElev - DEADBAND_M) { anchorElev = eleSm; }
        gradeRing.push({ d: distM, e: eleSm });
        if (gradeRing.length > 40) gradeRing.shift();
      }
    }

    // --- track log (only clean fixes reach the GPX) ---
    if (distRejects === 0 && tLat.length < MAX_PTS &&
        (lastLogLat === null || haversine(lastLogLat, lastLogLon, c.latitude, c.longitude) >= TRACK_MIN_M)) {
      tLat.push(c.latitude); tLon.push(c.longitude);
      tEle.push(curElev != null ? curElev : (lastGoodEle != null ? lastGoodEle : 0));
      tT.push(now);
      lastLogLat = c.latitude; lastLogLon = c.longitude;
      var every = (tLat.length > 4000) ? 60 : 15;
      if (tLat.length - lastSaePts >= every) saveSession();
    }
  }
  var fixv = 0;                                        // 0 none/warming · 1 fix · 2 idle-ready
  if (tracking && !paused && goodAcc && haveFix) fixv = 1;
  else if (!tracking && warmOk) fixv = 2;
  sendToWatch(fixv);
}

function onError(err) {
  console.log("geo error " + err.code + ": " + err.message);
  sendToWatch(0);
}

// Accept the warm-up and tell the watch right away (no need to wait for a fix).
function warmAccept() {
  if (warmOk) return;
  warmOk = true; stopWarmPoll();
  if (tracking && !paused) { haveFix = true; sendToWatch(1); }
  else if (!tracking) sendToWatch(2);
}
// Stationary fallback: a single good fix is accepted once WARM_SOLO_MS has passed with
// nothing contradicting it, provided it arrived too late to be the cached one.
function warmSoloCheck() {
  if (warmOk || warmLat === null) return;
  var now = Date.now();
  if ((now - gpsStartT) >= WARM_SOLO_MS &&
      (warmAnchorT - gpsStartT) >= WARM_ANCHOR_MIN_MS) warmAccept();
}
// While warming, poll actively: a stationary phone gets no watchPosition pushes
// (iOS is change-triggered), but getCurrentPosition forces a fix each call.
function pollWarm() {
  if (watchId === null) { stopWarmPoll(); return; }
  warmSoloCheck();
  if (warmOk) { stopWarmPoll(); return; }
  if (navigator.geolocation.getCurrentPosition) {
    navigator.geolocation.getCurrentPosition(onPosition, function () {},
      { enableHighAccuracy: true, maximumAge: 0, timeout: 8000 });
  }
}
function startWarmPoll() { if (!warmPoll) warmPoll = setInterval(pollWarm, 3000); }
function stopWarmPoll() { if (warmPoll) { clearInterval(warmPoll); warmPoll = 0; } }

// Anchor poll: right after START the hiker is usually standing still, and iOS pushes
// nothing while stationary — so force fixes for ANCHOR_MS and keep the best one.
// Without this the trailhead lands wherever the first fix after moving arrived.
function startAnchorPoll() {
  anchorUntil = Date.now() + ANCHOR_MS; anchorAcc = 1e9;
  if (startPoll) return;
  startPoll = setInterval(function () {
    if (Date.now() > anchorUntil || !tracking) {
      clearInterval(startPoll); startPoll = 0; return;
    }
    if (navigator.geolocation.getCurrentPosition)
      navigator.geolocation.getCurrentPosition(onPosition, function () {},
        { enableHighAccuracy: true, maximumAge: 0, timeout: 8000 });
  }, 3000);
}

function startGps() {
  if (watchId === null) {
    gpsStartT = Date.now(); lastLiveT = gpsStartT;                   // fresh warm-up
    warmOk = false; warmLat = null; warmAnchorT = 0;
    watchId = navigator.geolocation.watchPosition(onPosition, onError,
      { enableHighAccuracy: true, maximumAge: 0 });
    startWarmPoll();
  }
}
function stopGps() {
  stopWarmPoll();
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
}
// After long signal loss iOS can leave the subscription a zombie — callbacks never
// resume until watchPosition is re-registered (a watchapp restart "fixed" it only
// because it did this as a side effect). Recycle it deliberately instead.
function recycleGps(reason) {
  var now = Date.now();
  if (now - lastRecycleT < 30000) return;        // don't thrash while signal is dark
  lastRecycleT = now;
  console.log('GPS recycle: ' + reason);
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  stopWarmPoll();
  startGps();                                     // new subscription + fresh warm-up
}
setInterval(function () {                         // GPS-dead watchdog (runs when JS runs)
  if (watchId !== null && tracking && !paused &&
      lastLiveT > 0 && (Date.now() - lastLiveT) > GPS_DEAD_MS) recycleGps('watchdog');
}, 10000);
function resetSession() {
  distM = 0; gainM = 0; anchorElev = null;
  lastLat = null; lastLon = null; lastT = 0; rawLat = null; rawLon = null; haveFix = false;
  tLat = []; tLon = []; tEle = []; tT = [];
  wLat = []; wLon = []; wEle = []; wT = []; wKind = [];
  lastLogLat = null; lastLogLon = null;
  startLat = null; startLon = null; gradeRing = [];
  backLat = null; backLon = null; anchorAcc = 1e9; anchorUntil = 0;
  pLat = null; pLon = null; probing = false;
  eleRejects = 0; distRejects = 0; lastEleT = 0; speedEma = -1;
  eleBuf = []; eleSm = null; lastGoodEle = null;
  lastGainLat = null; lastGainLon = null;
  msgCount = 0; lastCkptPts = 0; lastSaePts = 0;
  sid = Date.now().toString(16);
}

// ---------- GPX export ----------
function pad2(n) { return (n < 10 ? "0" : "") + n; }
function isoTime(ms) {
  var d = new Date(ms);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) +
         "T" + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds()) + "Z";
}
function buildGpx() {
  var s = '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<gpx version="1.1" creator="Hike Pebble 3 v' + JS_VERSION + '" xmlns="http://www.topografix.com/GPX/1/1">\n';
  var mc = 0, pc = 0;
  for (var i = 0; i < wLat.length; i++) {
    var nm, sym;
    if (wKind[i] === 1) { pc++; nm = "Pause " + pc;  sym = "Parking Area"; }
    else                { mc++; nm = "Marker " + mc; sym = "Flag, Blue"; }
    s += '<wpt lat="' + wLat[i].toFixed(6) + '" lon="' + wLon[i].toFixed(6) + '">' +
         '<ele>' + wEle[i].toFixed(1) + '</ele><time>' + isoTime(wT[i]) + '</time>' +
         '<name>' + nm + '</name><sym>' + sym + '</sym></wpt>\n';
  }
  s += '<trk><name>Pebble Track</name><trkseg>\n';
  for (var j = 0; j < tLat.length; j++) {
    s += '<trkpt lat="' + tLat[j].toFixed(6) + '" lon="' + tLon[j].toFixed(6) + '">' +
         '<ele>' + tEle[j].toFixed(1) + '</ele><time>' + isoTime(tT[j]) + '</time></trkpt>\n';
  }
  s += '</trkseg></trk>\n</gpx>\n';
  return s;
}
// 1 uploading · 2 ok · 3 failed (network) · 4 no backend configured · 5 rejected by server ·
// 6 this install's storage on the server is full · 7 no network, kept here and retried
function uploadStatus(s) { Pebble.sendAppMessage({ "UPLOAD_STATUS": s }); }

function loadHostIdx() {
  try {
    var v = parseInt(localStorage.getItem("pgt_host"), 10);
    if (!isNaN(v) && v >= 0 && v < UPLOAD_HOSTS.length) hostIdx = v;
  } catch (e) {}
  try {
    var sp = localStorage.getItem("pgt_space");
    if (sp && /^[A-Z2-7]{10}$/.test(sp)) SPACE = sp;
  } catch (e) {}
  if (SPACE) lastUrl = UPLOAD_HOSTS[hostIdx] + "/u/" + SPACE;
}
function saveHostIdx(i) { try { localStorage.setItem("pgt_host", String(i)); } catch (e) {} }
function saveSpace(sp) {
  SPACE = sp;
  try { localStorage.setItem("pgt_space", sp); } catch (e) {}
}

// ---------- sending a GPX ----------
// One at a time: two uploads racing before the first space exists would mint two spaces.
// Every host in UPLOAD_HOSTS is tried before giving up. done(status) gets 2 ok, 3 no network,
// 5 refused or 6 storage full.
var postQ = [], posting = false, postT = 0;
var POST_DEAD_MS = 90000;                 // each try times out in 20 s; silence past this is iOS
function postBusy() { return posting && Date.now() - postT < POST_DEAD_MS; }
function post(gpx, id, done) {
  if (posting && !postBusy()) { postQ.shift(); posting = false; }
  postQ.push({ gpx: gpx, id: id, done: done });
  if (!posting) postNext();
}
function postNext() {
  var job = postQ[0], tried = 0;
  if (!job) return;
  posting = true;
  function finish(status) {
    if (postQ[0] !== job) return;         // written off while iOS had us suspended
    postQ.shift(); posting = false;
    job.done(status);
    if (!posting) postNext();
  }
  // fresh: send no space, so the server mints a new one
  function attempt(i, fresh) {
    var host = UPLOAD_HOSTS[i];
    postT = Date.now();
    if (!/^https?:\/\//i.test(host)) {        // skip placeholder entries in the list
      if (++tried < UPLOAD_HOSTS.length) return attempt((i + 1) % UPLOAD_HOSTS.length);
      return finish(3);
    }
    var xhr = new XMLHttpRequest();
    xhr.open("POST", host + "/upload" + (job.id ? "?sid=" + job.id : ""), true);
    xhr.setRequestHeader("Content-Type", "application/gpx+xml");
    if (UPLOAD_TOKEN) xhr.setRequestHeader("X-Token", UPLOAD_TOKEN);
    if (SPACE && !fresh) xhr.setRequestHeader("X-Space", SPACE);   // header, not a query string
    xhr.timeout = 20000;
    function next(why) {
      console.log("upload via " + host + " failed: " + why);
      if (++tried < UPLOAD_HOSTS.length) attempt((i + 1) % UPLOAD_HOSTS.length);
      else finish(3);
    }
    xhr.onload = function () {
      if (xhr.status >= 200 && xhr.status < 300) {
        if (i !== hostIdx) { hostIdx = i; saveHostIdx(i); }   // remember what works
        var url = "", r = null;
        try { r = JSON.parse(xhr.responseText || "{}"); } catch (e) {}
        if (r && r.url) {
          url = r.url;
          if (r.space && r.space !== SPACE) { saveSpace(r.space); sendQr(); }
          if (r.tier) spaceTier = r.tier;
          if (typeof r.keepDays === 'number') spaceKeepDays = r.keepDays;
          if (r.spaceUrl) lastUrl = r.spaceUrl;     // the gear opens YOUR list, not one track
        } else {
          url = (xhr.responseText || "").trim();   // tolerate a plain-text server
          if (url.indexOf("http") === 0) lastUrl = url;
        }
        finish(2);
      } else if (xhr.status === 404 && SPACE && !fresh) {
        // The server does not know our space: it was wiped, the space was dropped, or this
        // build points at a different server than the last one. Insisting would mean every
        // export is refused until the app is reinstalled, so ask for a new space instead.
        console.log("space " + SPACE + " is unknown to " + host + ", asking for a new one");
        attempt(i, true);
      } else if (xhr.status === 507) {
        console.log("upload rejected by " + host + ": storage full");
        finish(6);
      } else if (xhr.status >= 400 && xhr.status < 500 && xhr.status !== 408 && xhr.status !== 429) {
        // The server looked at this track and said no. Every host would say the same,
        // so failing over is pointless, and the watch must not blame the network.
        console.log("upload rejected by " + host + ": HTTP " + xhr.status + " " +
                    (xhr.responseText || "").slice(0, 80));
        finish(5);
      } else next("HTTP " + xhr.status);           // 408, 429 and 5xx are worth another try
    };
    xhr.onerror   = function () { next("network/CORS/DNS"); };
    xhr.ontimeout = function () { next("timeout"); };
    xhr.send(job.gpx);
  }
  attempt(hostIdx);
}

// The track so far, in the middle of a hike. quiet: an automatic copy, the watch is not told.
function exportSoFar(quiet) {
  saveSession();
  if (!backendConfigured()) {                 // never configured -> say so, don't retry
    console.log("no backend configured: set UPLOAD_HOSTS at the top of index.js");
    if (!quiet) uploadStatus(4);
    return;
  }
  var id = sid, n = tLat.length;
  console.log("export " + (quiet ? "(checkpoint) " : "") + n + " pts, sid=" + id);
  if (!quiet) uploadStatus(1);
  post(buildGpx(), id, function (status) {
    if (status === 2 && id === sid) lastCkptPts = n;
    if (!quiet) uploadStatus(status);
  });
}

// ---------- finished hikes ----------
// A finished hike goes to storage before anything is sent and stays there until the server
// has it. Without this it lived in memory only: no network at the trailhead, or iOS killing
// this script between STOP and the export, and it was gone.
// "pgt_done" lists them, oldest first: [{ id: session id, go: export asked for, not done }].
// The last one is the hike on the watch's summary. The GPX is under "pgt_done_<id>".
var finished = [];
var MAX_FINISHED = 10;                    // hikes waiting for a network
var RETRY_MS = 120000;
function finishedKey(id) { return "pgt_done_" + id; }
function loadFinished() {
  try { finished = JSON.parse(localStorage.getItem("pgt_done") || "[]") || []; }
  catch (e) { finished = []; }
}
// Keep whatever still has to go, and the latest one for a second Select on the summary.
function saveFinished() {
  var keep = [], list = [], n = finished.length, i;
  for (i = 0; i < n; i++) {
    if (i === n - 1 || (finished[i].go && i >= n - MAX_FINISHED)) keep.push(finished[i]);
    else try { localStorage.removeItem(finishedKey(finished[i].id)); } catch (e) {}
  }
  finished = keep;
  for (i = 0; i < keep.length; i++) list.push({ id: keep[i].id, go: keep[i].go });
  try { localStorage.setItem("pgt_done", JSON.stringify(list)); }
  catch (e) { console.log("save failed: " + e); }
}
function finishHike() {
  if (!tracking) return;                  // a repeated STOP must not add an empty hike
  var hike = { id: sid, go: 0 }, gpx = buildGpx(), i;
  console.log("finished: " + tLat.length + " points, " + wLat.length + " waypoints");
  try { localStorage.setItem(finishedKey(sid), gpx); }
  catch (e) { hike.gpx = gpx; console.log("save failed: " + e); }    // then memory has to do
  for (i = finished.length - 1; i >= 0; i--) if (finished[i].id === sid) finished.splice(i, 1);
  finished.push(hike);
  saveFinished();
  tracking = false; paused = false; probing = false;
  saveSession();                          // tracking is off: this removes the live session,
}                                         // or a restart would resurrect a finished hike
function sendFinished(hike, asked) {
  var gpx = hike.gpx || null;
  if (!gpx) try { gpx = localStorage.getItem(finishedKey(hike.id)); } catch (e) {}
  if (!gpx) { hike.go = 0; saveFinished(); if (asked) uploadStatus(3); return; }
  post(gpx, hike.id, function (status) {
    // no network, or a full space (it empties as old hikes expire): try again later
    if (status === 2 || status === 5) { hike.go = 0; saveFinished(); }
    if (status === 3) status = 7;
    if (asked || status === 2 || status === 5) uploadStatus(status);
    // opens the track page on Android; iOS ignores openURL from the background
    if (asked && status === 2 && lastUrl) Pebble.openURL(lastUrl);
    if (!asked && status === 2) retryFinished();        // the network is back: send the next one
  });
}
// Select on the summary, or a finish with auto-upload on.
function exportFinished() {
  finishHike();                           // in case STOP was lost on the way here
  var hike = finished[finished.length - 1];
  if (!hike) { uploadStatus(3); return; }
  if (!backendConfigured()) { uploadStatus(4); return; }
  hike.go = 1; saveFinished();
  uploadStatus(1);
  sendFinished(hike, true);
}
function retryFinished() {
  if (postBusy() || !backendConfigured()) return;
  for (var i = 0; i < finished.length; i++)
    if (finished[i].go) { sendFinished(finished[i], false); return; }
}
setInterval(retryFinished, RETRY_MS);

// ---- the watch's "My link" screen ----
// The watch has no idea what a URL is: it gets the 10-character space to print and a
// ready-made QR bitmap to blit. The server draws the QR, so there is no QR code on
// the phone either. First byte of QR_BITS is the module count, so one key describes
// the whole thing and the watch can size it without a second message.
// What the watch prints verbatim: host without the scheme, then the code. Short
// enough to type on a laptop, and the same address the QR encodes.
function displayLink() {
  if (!SPACE || !backendConfigured()) return "";
  return UPLOAD_HOSTS[hostIdx].replace(/^https?:\/\//i, "") + "/u/" + SPACE;
}
function sendSpace() {
  var d = displayLink();
  if (d) Pebble.sendAppMessage({ "SPACE_ID": d });
}
function sendQr() {
  if (!SPACE || !backendConfigured()) { Pebble.sendAppMessage({ "SPACE_ID": "" }); return; }
  var host = UPLOAD_HOSTS[hostIdx];
  if (!/^https?:\/\//i.test(host)) return;
  var xhr = new XMLHttpRequest();
  xhr.open("GET", host + "/qr/" + SPACE, true);
  xhr.timeout = 15000;
  xhr.onload = function () {
    if (xhr.status < 200 || xhr.status >= 300) { sendSpace(); return; }
    var r;
    try { r = JSON.parse(xhr.responseText); } catch (e) { sendSpace(); return; }
    var raw = b64bytes(r.bits || "");
    if (!raw.length) { sendSpace(); return; }
    var out = [r.size & 0xff];                    // self-describing: size, then bitmap
    for (var i = 0; i < raw.length; i++) out.push(raw[i]);
    Pebble.sendAppMessage({ "SPACE_ID": displayLink(), "QR_BITS": out });
  };
  xhr.onerror   = function () { sendSpace(); };
  xhr.ontimeout = function () { sendSpace(); };
  xhr.send();
}
// no atob() in this sandbox
var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function b64bytes(str) {
  var out = [], acc = 0, bits = 0;
  for (var i = 0; i < str.length; i++) {
    var c = B64.indexOf(str.charAt(i));
    if (c < 0) continue;
    acc = (acc << 6) | c; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  return out;
}

// auto-upload: silent insurance copy of the track so far, if the user enabled it
setInterval(function () {
  if (!ckptMin || !tracking || paused) return;
  var now = Date.now();
  if (now - lastCkptT < ckptMin * 60000) return;
  if (tLat.length <= lastCkptPts + 5) return;      // nothing meaningful to add
  lastCkptT = now;
  exportSoFar(true);
}, CKPT_TICK_MS);

Pebble.addEventListener("ready", function () {
  loadHostIdx(); loadFinished();
  console.log("PKJS v" + JS_VERSION + " ready, endpoint " +
              (backendConfigured() ? UPLOAD_HOSTS[hostIdx] : "NOT CONFIGURED") +
              (SPACE ? ", space " + SPACE : ""));
  restoreSession();   // if the app restarted mid-hike, the track is back in memory
  // iOS kills and restarts this script whenever it likes. The watch does not notice, so
  // without a word from us it would keep "tracking" against a phone that is not. It
  // answers with CMD 12 or CMD 5 if a hike is on, and ignores this otherwise.
  var hello = { "FIX": 3 }, link = displayLink();
  if (link) hello["SPACE_ID"] = link;
  Pebble.sendAppMessage(hello);
  retryFinished();    // a hike finished without a network last time
});
// gear icon: open this install's own list (that is where the QR and the notices are)
Pebble.addEventListener("showConfiguration", function () {
  var u = lastUrl;
  if (!u && SPACE && backendConfigured()) u = UPLOAD_HOSTS[hostIdx] + "/u/" + SPACE;
  if (!u && backendConfigured()) u = UPLOAD_HOSTS[hostIdx];
  if (u) Pebble.openURL(u);
});

// The watch's totals are the freshest ones: they are what the hiker has been looking at.
function takeTotals(p) {
  if (p.BASE_DIST != null) distM = p.BASE_DIST;
  if (p.BASE_GAIN != null) gainM = p.BASE_GAIN;
  anchorElev = null; lastLat = null; lastLon = null; lastT = 0;
  eleBuf = [];
}
function takeSettings(p) {
  if (p.SET_DEADBAND != null && p.SET_DEADBAND >= 1) DEADBAND_M = p.SET_DEADBAND;
  if (p.PROF_WIN != null) profWinMin = p.PROF_WIN;
  if (p.CKPT_MIN != null) ckptMin = p.CKPT_MIN;
}
// The watch is on a hike and we are not: iOS restarted this script, or START never got
// here. Carry on from the watch's totals, with whatever track survived in storage.
function joinHike(p) {
  if (!tracking) resetSession();
  takeSettings(p); takeTotals(p);
  tracking = true; paused = false; probing = false;
  lastLiveT = Date.now(); lastCkptT = Date.now();
  console.log("joined a hike in progress: " + tLat.length + " pts, " + Math.round(distM) + " m");
  startGps(); saveSession();
}

Pebble.addEventListener("appmessage", function (e) {
  var cmd = e.payload.CMD;
  if (cmd === 1) {            // START
    // keep the pre-warmed position across the reset — it IS the trailhead
    var pwLat = (warmOk && backLat !== null) ? backLat : null, pwLon = backLon, pwAcc = curAcc;
    resetSession();
    takeSettings(e.payload);
    lastCkptT = Date.now();          // the first auto-upload is one interval away, not instant
    tracking = true; paused = false;
    lastLiveT = Date.now();   // watchdog clock starts NOW (idle silence must not count)
    startGps(); saveSession();
    if (warmOk) {
      haveFix = true;
      if (pwLat !== null) {     // pre-warmed: anchor the trailhead HERE, not up the trail
        startLat = pwLat; startLon = pwLon;
        backLat = pwLat; backLon = pwLon;
        anchorAcc = (pwAcc == null) ? 30 : pwAcc;
      }
      sendToWatch(1);           // confirm fix instantly
    }
    startAnchorPoll();          // keep improving the anchor for the first 20 s
  } else if (cmd === 2) {     // MANUAL/confirmed PAUSE — drop a "Pause" waypoint, then GPS off
    if (rawLat !== null) {
      wLat.push(rawLat); wLon.push(rawLon);
      wEle.push(curElev != null ? curElev : 0); wT.push(Date.now()); wKind.push(1);
    }
    if (backLat !== null) { pLat = backLat; pLon = backLon; }   // probe reference point
    else if (rawLat !== null) { pLat = rawLat; pLon = rawLon; }
    paused = true; probing = false; stopGps(); saveSession();
  } else if (cmd === 3 && !tracking) {     // RESUME of a hike we never heard about
    joinHike(e.payload);
  } else if (cmd === 3) {     // RESUME
    paused = false; probing = false;   // a probe in flight becomes a normal session
    lastLat = null; lastLon = null; lastT = 0;
    eleBuf = [];                       // refill the median before trusting gain again
                                       // (eleSm and anchorElev carry over — the hill did
                                       //  not move while you sat on it)
    lastLiveT = Date.now();
    startGps();
  } else if (cmd === 4) {     // STOP
    finishHike();
    stopGps(); startGps();    // self-prewarm: watch is heading back to the start screen
  } else if (cmd === 5) {     // RESTORE — watch totals are freshest; keep restored arrays
    if (!tracking) resetSession();       // nothing survived here: do not glue the hike to
    takeSettings(e.payload);             // whatever finished one is still in memory
    takeTotals(e.payload);
    tracking = true; paused = true; haveFix = false;
    stopGps();                // restored session starts PAUSED — pause means GPS off
  } else if (cmd === 7) {     // DROP MARKER waypoint at current position
    if (rawLat !== null) {
      wLat.push(rawLat); wLon.push(rawLon);
      wEle.push(curElev != null ? curElev : 0); wT.push(Date.now()); wKind.push(0);
      saveSession();
    }
  } else if (cmd === 8) {     // EXPORT (final) — POST + open the track page
    exportFinished();
  } else if (cmd === 9) {     // EXPORT (mid-hike, manual) — POST silently, keep tracking
    exportSoFar(false);
  } else if (cmd === 10) {    // mid-session settings change: deadband + profile window
    if (e.payload.SET_DEADBAND != null && e.payload.SET_DEADBAND !== DEADBAND_M)
      anchorElev = null;      // re-anchor gain at the new deadband
    takeSettings(e.payload);
    if (tracking) saveSession();
  } else if (cmd === 11) {    // PRE-WARM — watch is on the start screen: run GPS +
    // The start screen means there is no hike. If we still hold one (RESUME? was declined,
    // or STOP got lost), it is over: keeping it would leave the watch on SEARCHING for good.
    finishHike();
    startGps();                     // warm up now so START is instant
    if (warmOk) sendToWatch(2);     // already warm: re-confirm READY (idle heartbeat)
  } else if (cmd === 12) {    // KICK — watch sees prolonged GPS silence while moving
    if (tracking && !paused) recycleGps('watch kick');
    else joinHike(e.payload);
  } else if (cmd === 14) {    // the watch opened "My link" and wants space + QR
    sendQr();
  } else if (cmd === 13) {    // PROBE — watch detected sustained gait while PAUSED:
    if (tracking && paused && !probing) {   // measure displacement from the pause point
      probing = true; probeStop = Date.now() + PROBE_MAX_MS;
      startGps();               // brief burst; stops as soon as it can answer
    }
  }
});
