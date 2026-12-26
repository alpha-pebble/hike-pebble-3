// Phone side (src/pkjs/index.js) — invariants that field bugs taught us.
// Run: node test/test_phone.js   (or node test/run.js for everything)
const { boot, suite } = require('./sim');
const T = suite('phone');
const TH = [45.0000, -30.0000];           // "trailhead", in the middle of the Atlantic
const HOME = [44.9540, -29.7400];         // the stale cached location, ~21.7 km away
const dN = 0.00009;                       // ~10 m north

// ============ 1. warm-up rejects the iOS cached first fix ============
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });
    S.fix(HOME[0], HOME[1], { age: 3600000, acc: 10 });   // cached, 1 h old
    S.advance(4000);
    S.fix(TH[0], TH[1], { acc: 8 });                      // real
    S.advance(4000);
    S.fix(TH[0] + dN, TH[1], { acc: 8 });                 // real, consistent -> warm
    S.advance(4000);
    S.fix(TH[0] + 2 * dN, TH[1], { acc: 8 });
    S.cmd({ CMD: 8 });
    const gpx = S.uploads[S.uploads.length - 1].body;
    T.check('cached first fix never reaches the GPX', gpx.indexOf('44.954') === -1);
    T.check('distance is sane (no 21 km teleport)', S.last('DIST_M') < 100, S.last('DIST_M') + ' m');
  });
}

// ============ 2. pre-warm while idle -> READY, then instant START ============
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 11 });
    T.check('CMD 11 starts GPS while idle', S.gpsOn);
    S.fix(HOME[0], HOME[1], { age: 3600000 });
    S.advance(3000);
    T.check('warming: FIX=0 while only a stale fix is known', S.last('FIX') === 0);
    S.fix(TH[0], TH[1], { acc: 20 });
    S.advance(3000);
    S.fix(TH[0] + 0.00001, TH[1], { acc: 12 });
    T.check('idle READY: FIX=2 once warm', S.last('FIX') === 2);
    S.clear();
    S.cmd({ CMD: 1, SET_DEADBAND: 3, PROF_WIN: 5 });
    T.check('START confirms FIX=1 immediately (no new fix needed)', S.last('FIX') === 1);
    T.check('START anchors the trailhead here (BACK_M ~0)', S.last('BACK_M') !== null && S.last('BACK_M') <= 5,
            'BACK_M=' + S.last('BACK_M'));
    // walk 300 m away — the anchor must not follow
    for (let i = 1; i <= 30; i++) { S.advance(6000); S.fix(TH[0] + i * dN, TH[1], { acc: 10 }); }
    const away = S.last('BACK_M');
    T.check('BACK_M measured from the anchor after 300 m', away >= 260 && away <= 310, away + ' m');
    // a wild inaccurate fix must not publish a bogus BACK_M
    S.clear(); S.advance(6000);
    S.fix(45.10, -30.20, { acc: 200 });
    const m = S.sent.filter((x) => 'BACK_M' in x).pop();
    T.check('inaccurate fix does not move BACK_M', m && m.BACK_M >= 260 && m.BACK_M <= 310,
            m ? m.BACK_M + ' m' : 'omitted');
  });
}

// ============ 3. pause markers + the displacement probe (CMD 13) ============
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(4000);
    S.fix(TH[0] + 2 * dN, TH[1]); S.advance(2000);
    S.cmd({ CMD: 7 });                               // manual marker
    S.advance(2000);
    S.cmd({ CMD: 2 });                               // pause here
    T.check('PAUSE turns GPS off', !S.gpsOn);
    const w = JSON.parse(global.localStorage.getItem('pgt')).w;
    T.check('PAUSE drops a Pause waypoint (kind 1)', w.some((x) => x[4] === 1));
    T.check('marker waypoint kept as kind 0', w.some((x) => x[4] === 0));

    S.clear();
    S.cmd({ CMD: 13 });                              // watch saw sustained gait
    T.check('CMD 13 turns GPS on for a probe', S.gpsOn);
    S.advance(4000); S.fix(TH[0] + 2 * dN, TH[1]);
    S.advance(3000); S.fix(TH[0] + 2.4 * dN, TH[1]);
    S.advance(3000); S.fix(TH[0] + 3 * dN, TH[1]);    // ~9 m from the pause point
    T.check('probe reports a small displacement', S.last('PAUSE_D_M') !== null && S.last('PAUSE_D_M') < 120,
            S.last('PAUSE_D_M') + ' m');
    T.check('probe never touches elevation stats', !S.sent.some((x) => 'ELEV_M' in x));
    T.check('probe keeps GPS on while the answer is small', S.gpsOn);
    S.advance(20000); S.fix(TH[0] + 16 * dN, TH[1]);  // ~140 m away
    T.check('probe reports >=120 m once travelling', S.last('PAUSE_D_M') >= 120, S.last('PAUSE_D_M') + ' m');
    T.check('probe stops GPS after answering', !S.gpsOn);

    S.cmd({ CMD: 8 });
    const gpx = S.uploads[S.uploads.length - 1].body;
    T.check('GPX names Marker 1 and Pause 1 distinctly',
            /<name>Marker 1<\/name>/.test(gpx) && /<name>Pause 1<\/name>/.test(gpx));
    T.check('Pause waypoint carries its own <sym>', /<name>Pause 1<\/name><sym>Parking Area<\/sym>/.test(gpx));
  });
}

// ============ 4. zombie-GPS watchdog + kick throttle ============
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(2000);
    const before = S.watchRegs;
    S.advance(50000); S.timers();
    T.check('no recycle during a normal rest stop (<2 min)', S.watchRegs === before);
    S.advance(80000); S.timers();
    T.check('watchdog re-registers watchPosition after ~2 min dark',
            S.watchRegs === before + 1, before + '->' + S.watchRegs);
    S.advance(40000);
    const r2 = S.watchRegs;
    S.cmd({ CMD: 12 });
    T.check('watch kick recycles the subscription', S.watchRegs === r2 + 1);
    S.cmd({ CMD: 12 });
    T.check('kick is throttled (no thrash)', S.watchRegs === r2 + 1);
  });
}

// ============ 5. Profile sparkline window (all-time vs last 5 min) ============
{
  const S = boot();
  setImmediateSync(() => {
    const profs = [];
    S.cmd({ CMD: 1, SET_DEADBAND: 3, PROF_WIN: 0 });
    S.fix(TH[0], TH[1], { ele: 0 }); S.advance(4000);
    S.fix(TH[0] + dN, TH[1], { ele: 0 }); S.advance(4000);
    for (let i = 0; i <= 45; i++) {                       // climb, then descend
      const ele = (i <= 34) ? i * 10 : 340 - (i - 34) * 4;
      S.advance(30000); S.fix(TH[0] + (i + 2) * 0.000135, TH[1], { ele: ele });
      const p = S.last('ELEV_PROF'); if (p) profs.push(p.slice());
    }
    const all = profs[profs.length - 1];
    T.check('all-time sparkline rises on a long climb', all && all[0] < all[23], all ? all[0] + '->' + all[23] : 'none');
    S.cmd({ CMD: 10, PROF_WIN: 5 });
    for (let k = 0; k < 16; k++) { S.advance(1000); S.fix(TH[0] + 47 * 0.000135 + (k % 2) * 0.00001, TH[1], { ele: 300 }); }
    const win = S.last('ELEV_PROF');
    T.check('last-5-min sparkline falls on the closing descent', win && win[0] > win[23],
            win ? win[0] + '->' + win[23] : 'none');
  });
}

// ============ 6. backend failover: a dead hostname must not lose the hike ============
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(4000);
    S.fix(TH[0] + 2 * dN, TH[1]);
    // primary host is dead
    S.httpFail = ['primary.test'];
    S.clear();
    S.cmd({ CMD: 8 });
    T.check('tried the primary host first',
            S.uploads.length >= 1 && S.uploads[0].url.indexOf('primary.test') > 0,
            S.uploads.length ? S.uploads[0].url : 'none');
    T.check('fell over to the spare host', S.uploads.some((u) => u.url.indexOf('spare.test') > 0));
    T.check('reported success, not failure', S.last('UPLOAD_STATUS') === 2, 'status=' + S.last('UPLOAD_STATUS'));
    // next upload starts with the host that worked
    S.clear();
    S.cmd({ CMD: 9 });
    T.check('remembers the working host for the next upload',
            S.uploads.length >= 1 && S.uploads[0].url.indexOf('spare.test') > 0,
            S.uploads.length ? S.uploads[0].url : 'none');
    // both dead -> honest failure
    S.httpFail = ['.test'];
    S.clear();
    S.cmd({ CMD: 8 });
    T.check('all hosts dead -> kept for later, reported once', S.last('UPLOAD_STATUS') === 7 &&
            S.sent.filter((m) => 'UPLOAD_STATUS' in m).length === 2, 'status=' + S.last('UPLOAD_STATUS'));
    T.check('...after trying every host', S.uploads.length === 2, S.uploads.length + ' attempts');
    S.clear(); S.cmd({ CMD: 9 });
    T.check('a manual copy in mid-hike just fails: the finish will send it all', S.last('UPLOAD_STATUS') === 3);
  });
}

// ============ 7. elevation gain: real tracks must not over-report ============
// Locks in the v2.7 median+EMA+movement-gate pipeline. Before it, these same two
// tracks reported 104 ft and 220 ft of gain against DEM references of 39 ft and 0 ft.
{
  const fs = require('fs');
  const path = require('path');
  const FIX = (n) => path.join(__dirname, 'fixtures', n);
  // tol = how close to the DEM reference we demand. The 07-01 track was recorded
  // before ANY gates existed and contains a 4-sample run of phone-reported 0.0 m
  // altitudes, which a 5-wide median cannot outvote — today's code would never log
  // those fixes at all, so it gets a looser bound and stands as a worst-case guard.
  const cases = [
    ['flat urban 2026-08-03', 'autofinish-miss', 39, 104, 40],
    ['glitchy walk 2026-07-01', 'jitter-speed', 0, 220, 80],
  ];
  for (const [label, base, demRef, oldValue, tol] of cases) {
    const gpx = fs.readFileSync(FIX(base + '.gpx'), 'utf8');
    const pts = [];
    let m, re = /<trkpt lat="([-\d.]+)" lon="([-\d.]+)"><ele>([-\d.]+)<\/ele><time>([^<]+)<\/time>/g;
    while ((m = re.exec(gpx))) pts.push({ lat: +m[1], lon: +m[2], ele: +m[3], t: Date.parse(m[4]) });
    const S = boot({ startMs: pts[0].t - 20000 });
    setImmediateSync(() => {
      S.cmd({ CMD: 1, SET_DEADBAND: 3 });
      S.fix(pts[0].lat, pts[0].lon, { ele: pts[0].ele, acc: 8 }); S.advance(4000);
      S.fix(pts[0].lat + 0.00001, pts[0].lon, { ele: pts[0].ele, acc: 8 }); S.advance(2000);
      for (let i = 0; i < pts.length; i++) {
        if (i > 0) S.advance(Math.max(1000, Math.min(pts[i].t - pts[i - 1].t, 60000)));
        S.fix(pts[i].lat, pts[i].lon, { ele: pts[i].ele, acc: 10 });
      }
      const ft = S.last('GAIN_M') * 3.28084;
      T.check(label + ': gain cut by >=60% vs pre-2.7', ft < oldValue * 0.4,
              Math.round(ft) + ' ft (was ' + oldValue + ', DEM ' + demRef + ')');
      T.check(label + ': within ' + tol + ' ft of the DEM reference', Math.abs(ft - demRef) <= tol,
              'delta ' + Math.round(ft - demRef) + ' ft');
    });
  }
}

// ============ 8. v3.0: spaces, the QR relay, and an unconfigured backend ============
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(4000);
    S.fix(TH[0] + 2 * dN, TH[1]);
    S.clear();
    S.cmd({ CMD: 8 });
    T.check('first upload carries no space (the server mints one)',
            S.uploads.length === 1 && !S.uploads[0].headers['X-Space']);
    T.check('the watch is sent a typeable address, not the bare code',
            S.last('SPACE_ID') === 'primary.test/u/TESTSPACE7', S.last('SPACE_ID'));
    T.check('upload reported success', S.last('UPLOAD_STATUS') === 2);

    S.clear(); S.advance(2000);
    S.cmd({ CMD: 9 });
    T.check('later uploads send the space in a header, never a query string',
            S.uploads[0].headers['X-Space'] === 'TESTSPACE7' &&
            S.uploads[0].url.indexOf('space=') === -1, S.uploads[0].url);

    // the watch opened "My link"
    S.clear();
    S.cmd({ CMD: 14 });
    const qr = S.last('QR_BITS');
    T.check('CMD 14 answers with the address and a QR bitmap',
            S.last('SPACE_ID') === 'primary.test/u/TESTSPACE7' && !!qr, S.last('SPACE_ID'));
    T.check('QR_BITS is self-describing: first byte is the module count',
            qr && qr[0] === 25 && qr.length === 80, qr ? qr[0] + ' / ' + qr.length + ' bytes' : 'none');
    T.check('...and fits an AppMessage', qr && qr.length < 256);
  });
}

// the space must survive a restart of the phone-side JS
{
  const S = boot({ storage: { pgt_space: 'KEPTSPACE2' } });
  setImmediateSync(() => {
    S.ready();                                   // run the boot path now
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(2000);
    S.clear();
    S.cmd({ CMD: 8 });
    T.check('a stored space is reused after a JS restart',
            S.uploads[0].headers['X-Space'] === 'KEPTSPACE2',
            S.uploads[0].headers['X-Space']);
    S.gear();
    T.check('the gear opens the install own list, not a single track',
            /\/u\/KEPTSPACE2$/.test(S.opened || ''), S.opened);
  });
}

// a build where the backend address was never set must say so, not look like a network fault
{
  const S = boot({ hosts: ['SET BACKEND URL - see README'] });
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(2000);
    S.clear();
    S.cmd({ CMD: 8 });
    T.check('unconfigured backend reports its own status, not a failure',
            S.last('UPLOAD_STATUS') === 4, 'status=' + S.last('UPLOAD_STATUS'));
    T.check('...and does not attempt any HTTP request', S.uploads.length === 0,
            S.uploads.length + ' requests');
  });
}

// ============ 9. auto-upload is opt-in and honours its interval ============
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });          // no CKPT_MIN -> stays off
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(4000);
    for (let i = 2; i < 20; i++) { S.advance(6000); S.fix(TH[0] + i * dN, TH[1]); }
    S.clear();
    for (let m = 0; m < 40; m++) { S.advance(60000); S.timers(); }   // 40 minutes
    T.check('auto-upload is off by default: no uploads in 40 min', S.uploads.length === 0,
            S.uploads.length + ' uploads');
  });
}
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3, CKPT_MIN: 10 });
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(4000);
    S.clear();
    // keep walking so each window has new points to send
    for (let m = 0; m < 40; m++) {
      for (let k = 0; k < 6; k++) { S.advance(10000); S.fix(TH[0] + (m * 6 + k + 2) * dN, TH[1]); }
      S.timers();
    }
    T.check('at 10 min it uploads about every 10 minutes over 40 min',
            S.uploads.length >= 3 && S.uploads.length <= 5, S.uploads.length + ' uploads');
    T.check('...silently, without touching the watch status',
            !S.sent.some((x) => 'UPLOAD_STATUS' in x));
    S.clear();
    S.cmd({ CMD: 10, SET_DEADBAND: 3, CKPT_MIN: 0 });        // switched off mid-hike
    for (let m = 0; m < 40; m++) {
      for (let k = 0; k < 6; k++) { S.advance(10000); S.fix(TH[0] + (300 + m * 6 + k) * dN, TH[1]); }
      S.timers();
    }
    T.check('turning it off mid-hike takes effect at once', S.uploads.length === 0,
            S.uploads.length + ' uploads');
  });
}

// ============ 10. a server refusal is not a network failure ============
{
  const S = boot();
  setImmediateSync(() => {
    S.cmd({ CMD: 1, SET_DEADBAND: 3 });
    S.fix(TH[0], TH[1]); S.advance(4000);
    S.fix(TH[0] + dN, TH[1]); S.advance(2000);
    S.httpStatus = 400;                       // the server looked and said no
    S.clear();
    S.cmd({ CMD: 8 });
    T.check('a 4xx reports "refused", not "failed"', S.last('UPLOAD_STATUS') === 5,
            'status=' + S.last('UPLOAD_STATUS'));
    T.check('...and does not retry the other hosts (they would refuse it too)',
            S.uploads.length === 1, S.uploads.length + ' attempts');
  });
}

// ============ 11. iOS restarts the phone script in the middle of a hike ============
// Field report 2026-09-20: "lost GPS, had to relaunch". The watch keeps tracking and only
// ever sends CMD 12 when it hears nothing, and the restarted script used to ignore that.
{
  const S = boot();
  S.ready();
  S.cmd({ CMD: 1, SET_DEADBAND: 3, PROF_WIN: 5, CKPT_MIN: 10 });
  S.fix(TH[0], TH[1]); S.advance(4000);
  for (let i = 1; i <= 40; i++) { S.fix(TH[0] + i * dN, TH[1]); S.advance(8000); }
  const before = S.last('DIST_M'), saved = Object.assign({}, global.localStorage._s);

  const R = boot({ storage: saved, startMs: S.now + 60000 });
  R.ready();
  T.check('a restarted script announces itself (FIX=3)', R.last('FIX') === 3);
  T.check('...and does not start GPS by itself: the watch may be on its start screen', !R.gpsOn);
  R.cmd({ CMD: 12, BASE_DIST: before + 7, BASE_GAIN: 12, SET_DEADBAND: 3, PROF_WIN: 5, CKPT_MIN: 10 });
  T.check('CMD 12 then picks the hike up again', R.gpsOn);
  R.clear();
  R.advance(4000);
  for (let i = 50; i <= 90; i++) { R.fix(TH[0] + i * dN, TH[1]); R.advance(8000); }
  T.check('distance goes on from the total on the watch', R.last('DIST_M') > before + 7 + 300,
          before + ' -> ' + R.last('DIST_M'));
  R.cmd({ CMD: 4 }); R.clear(); R.cmd({ CMD: 8 });
  const pts = (R.uploads[0].body.match(/<trkpt /g) || []).length;
  T.check('the GPX holds both halves of the hike', pts > 60, pts + ' points');

  // the settings the watch pushed at START must survive too
  const Q = boot({ storage: saved, startMs: S.now + 60000 });
  Q.ready(); Q.cmd({ CMD: 3 }); Q.clear();
  Q.advance(4000);
  for (let i = 50; i <= 150; i++) { Q.fix(TH[0] + i * dN, TH[1]); Q.advance(8000); }
  Q.timers();
  T.check('auto-upload is still on after a restart', Q.uploads.length === 1, Q.uploads.length + ' uploads');

  // RESUME? declined: the watch is on the start screen, so the old hike is over
  const D = boot({ storage: saved, startMs: S.now + 60000 });
  D.ready(); D.cmd({ CMD: 11 });
  T.check('the start screen ends a leftover hike and warms GPS up', D.gpsOn && !global.localStorage._s.pgt);

  // START itself got lost on the way
  const L = boot(); L.ready();
  L.cmd({ CMD: 3, BASE_DIST: 100, BASE_GAIN: 0, SET_DEADBAND: 3 });
  T.check('RESUME of a hike the phone never heard about starts tracking', L.gpsOn);
}

// ============ 12. the server no longer knows our space ============
{
  const S = boot({ storage: { pgt_space: 'ABCDEFGHJK' } });
  S.ready();
  S.cmd({ CMD: 1, SET_DEADBAND: 3 });
  S.fix(TH[0], TH[1]); S.advance(4000); S.fix(TH[0] + dN, TH[1]); S.advance(2000);
  S.cmd({ CMD: 4 }); S.clear();
  S.forgotten = 'ABCDEFGHJK'; S.space = 'NEWSPACE22';
  S.cmd({ CMD: 8 });
  T.check('404 for our space: one retry, without it', S.uploads.length === 2 &&
          !('X-Space' in S.uploads[1].headers), S.uploads.length + ' attempts');
  T.check('...the export succeeds', S.last('UPLOAD_STATUS') === 2);
  T.check('...and the watch gets the new address', /NEWSPACE22$/.test(S.last('SPACE_ID') || ''), S.last('SPACE_ID'));
  S.forgotten = null; S.httpStatus = 507; S.clear(); S.cmd({ CMD: 8 });
  T.check('507 says "storage full", not "network failure"', S.last('UPLOAD_STATUS') === 6 && S.uploads.length === 1,
          'status=' + S.last('UPLOAD_STATUS'));
}

// ============ 13. a marker is never put at a cached position ============
{
  const S = boot(); S.ready();
  S.cmd({ CMD: 1, SET_DEADBAND: 3 });
  S.fix(TH[0], TH[1]); S.advance(4000);
  for (let i = 1; i <= 5; i++) { S.fix(TH[0] + i * dN, TH[1]); S.advance(8000); }
  S.cmd({ CMD: 2 }); S.advance(60000); S.cmd({ CMD: 3 });
  S.advance(500); S.fix(TH[0] + 0.2, TH[1]);           // iOS: a stale fix 22 km away comes first
  S.cmd({ CMD: 7 }); S.cmd({ CMD: 4 }); S.clear(); S.cmd({ CMD: 8 });
  const mk = S.uploads[0].body.match(/<wpt lat="([^"]+)"[^>]*>(?:(?!<\/wpt>).)*Marker 1/);
  T.check('marker dropped during warm-up stays where we are', mk && Math.abs(+mk[1] - TH[0]) < 0.01, mk && mk[1]);
}

// ============ 14. a finished hike outlives a missing network and a dead script ============
{
  const walk = (S, from, n) => {
    S.fix(TH[0] + from * dN, TH[1]); S.advance(4000);
    for (let i = 1; i <= n; i++) { S.fix(TH[0] + (from + i) * dN, TH[1]); S.advance(8000); }
  };
  const pts = (u) => (u.body.match(/<trkpt /g) || []).length;
  const stored = () => Object.keys(global.localStorage._s).filter((k) => /^pgt_done_/.test(k)).length;
  const copy = () => Object.assign({}, global.localStorage._s);

  const S = boot(); S.ready();
  S.cmd({ CMD: 1, SET_DEADBAND: 3 }); walk(S, 0, 30);
  S.httpFail = ['test']; S.cmd({ CMD: 4 }); S.clear(); S.cmd({ CMD: 8 });
  T.check('no network at the finish: the watch hears "will retry"', S.last('UPLOAD_STATUS') === 7,
          'status=' + S.last('UPLOAD_STATUS'));
  const first = S.uploads[0];
  S.clear(); S.advance(120000); S.timers();
  T.check('...it does retry, and stays quiet about failing', S.uploads.length === 2 &&
          !S.sent.some((m) => 'UPLOAD_STATUS' in m), S.uploads.length + ' attempts');

  // the next hike starts and ends, still without a network
  S.cmd({ CMD: 1, SET_DEADBAND: 3 }); walk(S, 100, 50);
  S.cmd({ CMD: 4 }); S.cmd({ CMD: 4 });                 // STOP repeated: its ACK was lost
  S.cmd({ CMD: 8 });
  T.check('two hikes wait side by side', stored() === 2, stored() + ' stored');

  // next day: iOS has long killed the script, and there is a network again
  const R = boot({ storage: copy(), startMs: S.now + 86400000 });
  R.ready();
  T.check('both go out as soon as the app is opened', R.uploads.length === 2, R.uploads.length + ' uploads');
  T.check('...whole, oldest first, under their own ids', R.uploads.length === 2 &&
          R.uploads[0].body === first.body && R.uploads[0].url === first.url &&
          pts(R.uploads[1]) > pts(R.uploads[0]) && R.uploads[1].url !== R.uploads[0].url,
          R.uploads.map(pts).join(' and ') + ' points');
  T.check('...and the watch is told', R.last('UPLOAD_STATUS') === 2);
  R.clear(); R.advance(120000); R.timers();
  T.check('...once', R.uploads.length === 0 && stored() === 1, stored() + ' kept for the summary');

  // the script dies between STOP and Select
  const A = boot(); A.ready(); A.cmd({ CMD: 1, SET_DEADBAND: 3 }); walk(A, 0, 30); A.cmd({ CMD: 4 });
  const B = boot({ storage: copy(), startMs: A.now + 60000 });
  B.ready(); B.cmd({ CMD: 11 });
  T.check('nothing is sent before it is asked for', B.uploads.length === 0);
  B.cmd({ CMD: 8 });
  T.check('Select still exports after a restart', B.last('UPLOAD_STATUS') === 2 && pts(B.uploads[0]) > 20,
          B.uploads.length && pts(B.uploads[0]) + ' points');

  // STOP never arrived, the start screen's pre-warm did
  const L = boot(); L.ready(); L.cmd({ CMD: 1, SET_DEADBAND: 3 }); walk(L, 0, 30);
  L.cmd({ CMD: 11 }); L.clear(); L.cmd({ CMD: 8 });
  T.check('a lost STOP does not lose the hike', L.uploads.length === 1 && pts(L.uploads[0]) > 20);

  // a refusal is final, a full space and a busy server are not
  const F = boot(); F.ready(); F.cmd({ CMD: 1, SET_DEADBAND: 3 }); walk(F, 0, 30); F.cmd({ CMD: 4 });
  F.httpStatus = 507; F.cmd({ CMD: 8 });
  const full = F.last('UPLOAD_STATUS');
  F.httpStatus = 429; F.timers(); F.httpStatus = 200; F.clear(); F.timers();
  T.check('storage full, then too busy: sent when there is room', full === 6 && F.last('UPLOAD_STATUS') === 2);
  F.httpStatus = 400; F.cmd({ CMD: 8 }); F.httpStatus = 200; F.clear(); F.timers();
  T.check('a refused hike is not sent again and again', F.uploads.length === 0, F.uploads.length + ' uploads');

  // storage that refuses to write must not cost the hike either
  const W = boot(); W.ready(); W.cmd({ CMD: 1, SET_DEADBAND: 3 }); walk(W, 0, 30);
  global.localStorage.setItem = () => { throw new Error('quota'); };
  W.httpFail = ['test']; W.cmd({ CMD: 4 }); W.cmd({ CMD: 8 }); W.httpFail = []; W.clear(); W.timers();
  T.check('with storage full on the phone, memory does the job', W.uploads.length === 1 && pts(W.uploads[0]) > 20);

  // one request at a time, or two "first" uploads would each mint a space
  const P = boot(); P.ready(); P.cmd({ CMD: 1, SET_DEADBAND: 3, CKPT_MIN: 5 }); walk(P, 0, 45);
  P.hold = true; P.clear(); P.timers();
  P.cmd({ CMD: 4 }); P.cmd({ CMD: 8 });
  T.check('the export waits for the automatic copy on the air', P.held.length === 1, P.held.length + ' on the air');
  P.release(); P.release();
  T.check('...then goes out into the same space', P.uploads.length === 2 &&
          P.uploads[1].headers['X-Space'] === 'TESTSPACE7' && P.last('UPLOAD_STATUS') === 2);
  P.clear(); P.cmd({ CMD: 8 }); P.held.length = 0;       // iOS froze us: this answer never comes
  P.advance(120000); P.timers(); P.release();
  T.check('an answer that never comes does not block the next try', P.last('UPLOAD_STATUS') === 2);
}

// ============ 15. the sunset corner through a day (New York, 25 December) ============
{
  const at = (h, m, lat, lon) => {                       // local time, EST
    const S = boot({ startMs: Date.UTC(2026, 11, 25, h + 5, m) }); S.ready();
    S.cmd({ CMD: 11 }); S.fix(lat || 40.71, lon || -74.0); S.advance(4000);
    S.fix((lat || 40.71) + dN, lon || -74.0);
    return S.last('SUNSET_MIN');
  };
  T.check('noon: about four and a half hours to sunset', Math.abs(at(12, 0) - 275) <= 2, at(12, 0));
  T.check('after sunset the sun is down', at(16, 40) === -1 && at(23, 50) === -1);
  T.check('...and still is after midnight, until sunrise', at(0, 30) === -1 && at(6, 0) === -1 && at(7, 10) === -1,
          [at(0, 30), at(6, 0), at(7, 10)].join(' '));
  T.check('then the countdown starts again', at(7, 30) > 500, at(7, 30));
  T.check('polar night is dark at noon', at(6, 0, 69.65, 18.96) === -1);
}

// run the immediate-scheduled blocks in order, synchronously
function setImmediateSync(fn) { fn(); }

process.exit(T.done() ? 0 : 1);
