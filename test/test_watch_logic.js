// Watch decision logic (src/c/main.c) — the motion estimator and the auto-finish
// scorer, ported 1:1 to JS so they can be replayed against real tracks and
// synthetic motion. C cannot be compiled here (CloudPebble only), so this port is
// the guard against logic regressions; keep the constants in sync with main.c.
// Run: node test/test_watch_logic.js
const fs = require('fs');
const path = require('path');
const { suite, haversine } = require('./sim');

// ---- constants mirrored from main.c (v2.4) ----
const MRING = 12, MBIN_S = 5;
const STILL_SPM = 30, STILL_DIST60 = 25, STILL_EMPTY = 6, STILL_DRAIN = 3;
const WALK_SPM = 60, WALK_BIN_MIN = 3, WALK_BINS = 9, WALK_NOGAP = 5;
const NUDGE_ARM_STEPS = 20, RESUME_ARM_S = 45, RESUME_MAX = 3;
const RESUME_COOL1_S = 300, RESUME_COOL2_S = 600, PROBE_WAIT_S = 90, PROBE_COOL_S = 180;
const AF_LEFT_M = 250, AF_PATH_M = 600, AF_FAR_PATH_M = 3000;
const AF_HOME_M = 80, AF_HOME_MAX = 130, AF_ACC_MAX = 50;
const AF_SCORE_FIRE = 4, AF_SCORE_CAP = 6;
const AF_STOP_M = 120, AF_STOP_STILL_S = 90, AF_BACK_STALE_S = 45;
const AF_DEPART_M = 80, AF_DEPART_S = 180, AF_DEPART_DELTA = 150;
const AF_COOL_S = 300, AF_REOFFER_M = 150;
const AF_REBUZZ_S = 30, AF_BUZZ_MAX = 20;

let S;
function reset(pauseNudgeMin, autoFinish) {
  S = {
    mbin: new Array(MRING).fill(0), mbin_i: 0, mbin_tick: 0,
    dhist: new Array(MRING).fill(0), mring_full: false,
    still_credit: 0, pause_nudged: false, session_steps: 0, dist_m: 0,
    paused_s: 0, resume_cool_s: 0, resume_nudges: 0, probe_wait_s: 0, probe_cool_s: 0,
    af_left: false, af_path: false, af_confirm: false, af_paused_prompt: false,
    af_score: 0, af_confirm_s: 0, af_cool_s: 0, af_gate: true,
    af_declined: false, af_depart_done: false,
    back_m: -1, back_min: 999999, back_min_age_s: 0, secs_since_back: 999, acc_m: 0,
    toast: '', toast_s: 0,
    state: 'TRACK', prev_state: 'TRACK',
    pause_nudge: (pauseNudgeMin === undefined) ? 1 : pauseNudgeMin,
    auto_finish: (autoFinish === undefined) ? true : autoFinish,
    events: [], t: 0,
  };
}
const mring_clear = () => { S.mbin.fill(0); S.dhist.fill(0); S.mbin_i = 0; S.mbin_tick = 0; S.mring_full = false; };
function mring_tick() {
  if (++S.mbin_tick < MBIN_S) return;
  S.mbin_tick = 0;
  S.dhist[S.mbin_i] = S.dist_m;
  S.mbin_i = (S.mbin_i + 1) % MRING;
  if (S.mbin_i === 0) S.mring_full = true;
  S.mbin[S.mbin_i] = 0;
}
const steps60 = () => S.mbin.reduce((a, b) => a + b, 0);
const dist60 = () => Math.max(0, S.dist_m - S.dhist[(S.mbin_i + 1) % MRING]);
const empty_bins = () => S.mbin.filter((v) => v === 0).length;
const still_now = () => S.mring_full && steps60() <= STILL_SPM && dist60() <= STILL_DIST60 && empty_bins() >= STILL_EMPTY;
function walking_now() {
  if (!S.mring_full || steps60() < WALK_SPM) return false;
  let good = 0;
  for (let i = 0; i < MRING; i++) if (S.mbin[i] >= WALK_BIN_MIN) good++;
  if (good < WALK_BINS) return false;
  for (let k = 1; k <= WALK_NOGAP; k++) if (S.mbin[(S.mbin_i - k + 2 * MRING) % MRING] === 0) return false;
  return true;
}
function step() { if (S.state === 'TRACK') S.session_steps++; if (S.mbin[S.mbin_i] < 255) S.mbin[S.mbin_i]++; }

// --- UI model: only what is needed to guard the "stale prompt" bug -----------
// update_ui() picks the popup with the toast outranking every state banner, so a
// 12 s nudge prompt used to hide the PAUSED confirmation after the press.
function set_toast(text, secs) { S.toast = text; S.toast_s = secs; }
function set_state(st) { S.toast_s = 0; S.state = st; }          // mirrors main.c
function banner() {
  if (S.toast_s > 0) return S.toast;
  if (S.state === 'PAUSED') return 'PAUSED';
  return '';
}
// the Select button, for TRACKING <-> PAUSED only
function press_select() {
  if (S.state === 'TRACK') { set_state('PAUSED'); set_toast('PAUSED', 2); }
  else if (S.state === 'PAUSED') { set_state('TRACK'); set_toast('RESUMED', 2); }
}
function af_prompt(pausedVariant) {
  S.af_confirm = true; S.af_paused_prompt = pausedVariant; S.af_confirm_s = 0;
  S.prev_state = S.state; S.state = 'CONFIRM';
  S.events.push({ t: S.t, ev: 'FINISH?', paused: pausedVariant });
}
function af_latch() {
  const was = S.af_left && S.af_path;
  if (S.back_m >= AF_LEFT_M || S.dist_m >= AF_FAR_PATH_M) S.af_left = true;
  if (S.dist_m >= AF_PATH_M) S.af_path = true;
  if (!was && S.af_left && S.af_path) {
    S.back_min = 999999; S.back_min_age_s = 0; S.af_score = 0;
    S.events.push({ t: S.t, ev: 'ARMED' });
  }
}
function af_on_fix() {
  if (!S.auto_finish || S.af_confirm || S.af_cool_s > 0 || S.back_m < 0) return;
  af_latch();
  if (!S.af_left || !S.af_path || !S.af_gate || S.state !== 'TRACK') return;
  let radius = AF_HOME_M + (S.acc_m > 25 ? S.acc_m - 25 : 0);
  if (radius > AF_HOME_MAX) radius = AF_HOME_MAX;
  S.af_score += (S.back_m < radius) ? 2 : -1;
  if (S.af_score > AF_SCORE_CAP) S.af_score = AF_SCORE_CAP;
  if (S.af_score < 0) S.af_score = 0;
  if (S.af_score >= AF_SCORE_FIRE) { af_prompt(false); return; }
  if (!S.af_depart_done && !S.af_declined && S.back_min <= AF_DEPART_M &&
      S.back_min_age_s >= AF_DEPART_S && S.back_m > S.back_min + AF_DEPART_DELTA) {
    S.af_depart_done = true; af_prompt(false);
  }
}
function af_tick() {
  if (S.secs_since_back < 99999) S.secs_since_back++;
  if (S.back_min < 999999 && S.back_min_age_s < 99999) S.back_min_age_s++;
  if (S.af_cool_s > 0) S.af_cool_s--;
  if (!S.auto_finish || S.af_confirm || S.af_cool_s > 0) return;
  if (S.state !== 'TRACK' && S.state !== 'PAUSED') return;
  af_latch();
  if (!S.af_left || !S.af_path || !S.af_gate) return;
  const stationary = (S.state === 'PAUSED') ? (S.paused_s >= AF_STOP_STILL_S)
                                            : (S.still_credit >= AF_STOP_STILL_S);
  if (S.back_min <= AF_STOP_M && stationary && S.secs_since_back >= AF_BACK_STALE_S)
    af_prompt(S.state === 'PAUSED');
}
function tick() {
  S.t++;
  if (S.toast_s > 0) S.toast_s--;
  mring_tick();
  if (S.state === 'TRACK') {
    if (still_now()) { if (S.still_credit < 600) S.still_credit++; }
    else { S.still_credit -= STILL_DRAIN; if (S.still_credit <= 0) { S.still_credit = 0; S.pause_nudged = false; } }
    if (S.pause_nudge > 0 && !S.pause_nudged && !S.af_confirm &&
        S.still_credit >= S.pause_nudge * 60 && S.session_steps >= NUDGE_ARM_STEPS) {
      S.pause_nudged = true; S.events.push({ t: S.t, ev: 'PAUSE?' });
    }
  } else if (S.state === 'PAUSED') {
    S.paused_s++;
    if (S.resume_cool_s > 0) S.resume_cool_s--;
    if (S.probe_cool_s > 0) S.probe_cool_s--;
    if (S.probe_wait_s > 0 && --S.probe_wait_s === 0) {
      S.resume_nudges++; S.resume_cool_s = RESUME_COOL2_S; mring_clear();
      S.events.push({ t: S.t, ev: 'RESUME?(degraded)' });
    } else if (S.pause_nudge > 0 && S.resume_cool_s === 0 && S.probe_cool_s === 0 &&
               S.probe_wait_s === 0 && S.paused_s >= RESUME_ARM_S &&
               S.resume_nudges < RESUME_MAX && walking_now()) {
      S.probe_wait_s = PROBE_WAIT_S; S.events.push({ t: S.t, ev: 'PROBE' });
    }
  }
  af_tick();
  // no timeout: the prompt stays up and buzzes every 30 s while at the finish
  if (S.af_confirm && S.state === 'CONFIRM') {
    S.af_confirm_s++;
    if (S.af_confirm_s % AF_REBUZZ_S === 0 && S.af_confirm_s / AF_REBUZZ_S <= AF_BUZZ_MAX)
      S.events.push({ t: S.t, ev: 'BUZZ' });
  }
}
function on_fix(back_m, acc_m, dist_m) {
  S.back_m = back_m; S.acc_m = acc_m; S.dist_m = dist_m;
  if (acc_m <= AF_ACC_MAX) {
    S.secs_since_back = 0;
    if (back_m >= 0 && back_m < S.back_min) { S.back_min = back_m; S.back_min_age_s = 0; }
    if (back_m > AF_REOFFER_M) {
      S.af_gate = true;
      if (S.af_confirm) { S.af_confirm = false; S.af_score = 0; S.state = S.prev_state; }
    }
    af_on_fix();
  }
}
// the BACK button on a FINISH? prompt: the only thing that counts as a refusal
function press_back() {
  if (!S.af_confirm) return;
  S.af_confirm = false; S.af_declined = true;
  S.af_cool_s = AF_COOL_S; S.af_gate = false; S.af_score = 0;
  S.state = S.prev_state; mring_clear();
}

// probe answer from the phone
function on_probe(d) {
  if (S.state === 'PAUSED' && S.probe_wait_s > 0) {
    if (d >= 120) {
      S.probe_wait_s = 0; S.resume_nudges++;
      S.resume_cool_s = (S.resume_nudges >= 2) ? RESUME_COOL2_S : RESUME_COOL1_S;
      mring_clear(); S.events.push({ t: S.t, ev: 'RESUME?' });
    } else if (d >= 0) { S.probe_wait_s = 0; S.probe_cool_s = PROBE_COOL_S; mring_clear(); }
  }
}

// ======================= tests =======================
const T = suite('watch logic');
const hhmm = (t) => new Date(t).toISOString().slice(11, 19);

// ---- 1. replay the real hike where auto-finish failed ----
{
  const gpx = fs.readFileSync(path.join(__dirname, 'fixtures', 'autofinish-miss.gpx'), 'utf8');
  const pts = [];
  let m, re = /<trkpt lat="([-\d.]+)" lon="([-\d.]+)">[\s\S]*?<time>([^<]+)<\/time>/g;
  while ((m = re.exec(gpx))) pts.push({ lat: +m[1], lon: +m[2], t: Date.parse(m[3]) });
  const pauseT = [];
  re = /<wpt lat="[-\d.]+" lon="[-\d.]+">([\s\S]*?)<\/wpt>/g;
  while ((m = re.exec(gpx))) if (/Pause/.test(m[1])) pauseT.push(Date.parse((m[1].match(/<time>([^<]*)<\/time>/) || ['', ''])[1]));

  reset(1, true);
  const A = pts[0];
  let cum = 0, fired = null;
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) {
      const gapS = (pts[i].t - pts[i - 1].t) / 1000;
      const pausedBetween = pauseT.some((p) => p >= pts[i - 1].t - 5000 && p <= pts[i].t + 5000);
      const d = haversine(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
      if (!pausedBetween && d >= 5) cum += d;
      for (let s = 0; s < Math.min(gapS, 300); s++) {
        if (!pausedBetween && gapS < 60) { step(); step(); }   // walking cadence
        tick();
        if (!fired && S.events.some((e) => e.ev === 'FINISH?')) fired = pts[i].t;
      }
    }
    on_fix(Math.round(haversine(A.lat, A.lon, pts[i].lat, pts[i].lon)), 15, Math.round(cum));
    if (!fired && S.events.some((e) => e.ev === 'FINISH?')) fired = pts[i].t;
  }
  T.check('the recorded track: FINISH? fires at all', !!fired, fired ? hhmm(fired) : 'never');
  T.check('...during the pass through the start (26-28 min in)',
          !!fired && fired >= Date.parse('2026-01-01T12:26:00Z') && fired <= Date.parse('2026-01-01T12:28:00Z'),
          fired ? hhmm(fired) : '-');
}

// ---- 2. stillness nudge ----
reset(1, false);
{
  for (let i = 0; i < 40; i++) step();                 // arm
  for (let s = 0; s < 60; s++) tick();                 // fill the ring
  let at = null;
  for (let s = 0; s < 180 && !at; s++) {
    if (s % 20 === 0) for (let k = 0; k < 6; k++) step();   // a gesture burst every 20 s
    tick();
    const e = S.events.find((x) => x.ev === 'PAUSE?'); if (e) at = e.t;
  }
  T.check('standing + gestures (18/min): PAUSE? fires', !!at, at ? at + ' s' : 'never');
  T.check('...within ~2 min of standing still', !!at && at <= 200, at + ' s');
}
reset(1, false);
{
  for (let s = 0; s < 600; s++) { step(); step(); S.dist_m += 1; tick(); }
  T.check('walking 10 min: never suggests PAUSE', !S.events.some((e) => e.ev === 'PAUSE?'));
}

// ---- 3. resume: burst vs sustained gait, and the probe verdicts ----
reset(1, false); S.state = 'PAUSED';
{
  for (let s = 0; s < 120; s++) { if (s === 60) for (let k = 0; k < 15; k++) step(); tick(); }
  T.check('4 s arm burst while paused: no probe', !S.events.some((e) => e.ev === 'PROBE'));
}
reset(1, false); S.state = 'PAUSED';
{
  let at = null;
  for (let s = 0; s < 200 && !at; s++) {
    if (s >= 50) { step(); if (s % 2 === 0) step(); }
    tick();
    const e = S.events.find((x) => x.ev === 'PROBE'); if (e) at = e.t;
  }
  T.check('sustained gait while paused: probe requested', !!at, at + ' s');
  T.check('...never before the 45 s pause grace', !at || at >= RESUME_ARM_S, at + ' s');
  T.check('...and no buzz until the probe answers', !S.events.some((e) => e.ev.indexOf('RESUME?') === 0));
  on_probe(35);                                        // still near the pause spot
  T.check('probe says "still nearby": no buzz, backs off',
          !S.events.some((e) => e.ev.indexOf('RESUME?') === 0) && S.probe_cool_s === PROBE_COOL_S);
  for (let s = 0; s < PROBE_COOL_S + 70; s++) { if (s > 10) { step(); if (s % 2 === 0) step(); } tick(); }
  const at2 = (S.events.filter((e) => e.ev === 'PROBE')[1] || {}).t;
  T.check('probe retried after the cooldown', !!at2, at2 ? at2 + ' s' : 'never');
  on_probe(160);                                       // really travelling now
  T.check('probe says ">=120 m": RESUME? buzz', S.events.some((e) => e.ev === 'RESUME?'));
  T.check('...then a 5 min cooldown before the next one', S.resume_cool_s === RESUME_COOL1_S);
}

// ---- 4. auto-finish guards ----
reset(1, true);
{
  for (let i = 0; i < 60; i++) { on_fix(30 + i, 15, i * 5); for (let s = 0; s < 5; s++) { step(); tick(); } }
  T.check('short walk near the start: no FINISH?', !S.events.some((e) => e.ev === 'FINISH?'));
}
reset(1, true);
{
  on_fix(300, 15, 700);                                // arms (both latches)
  for (let s = 0; s < 5; s++) { step(); tick(); }
  on_fix(40, 15, 1400);                                // one good fix at home, then silence
  for (let s = 0; s < 30; s++) tick();
  let at = null;
  for (let s = 0; s < 300 && !at; s++) { tick(); const e = S.events.find((x) => x.ev === 'FINISH?'); if (e) at = e.t; }
  T.check('arrived + stopped (fix stream dead): FINISH? via path B', !!at, at ? at + ' s' : 'never');
}
reset(1, true);
{
  // the old start-of-hike false positive: standing ON the anchor must not look like "came home"
  on_fix(0, 15, 0);
  for (let s = 0; s < 200; s++) tick();
  on_fix(260, 15, 650);                                // now it arms, 260 m out
  for (let s = 0; s < 200; s++) tick();
  T.check('standing at the start then leaving: no false FINISH?', !S.events.some((e) => e.ev === 'FINISH?'));
}

// ---- 5. acting on a nudge must visibly confirm (field report 2026-09-03) ----
reset(1, false);
{
  for (let i = 0; i < 40; i++) step();
  for (let s = 0; s < 60; s++) tick();
  let fired = false;
  for (let s = 0; s < 200 && !fired; s++) {
    if (s % 20 === 0) for (let k = 0; k < 6; k++) step();
    tick();
    if (S.events.some((e) => e.ev === 'PAUSE?')) { set_toast('PAUSE?', 12); fired = true; }
  }
  T.check('PAUSE? prompt is on screen', banner() === 'PAUSE?', banner());
  press_select();
  T.check('after the press the prompt is GONE', banner() !== 'PAUSE?', banner());
  T.check('...replaced by a confirmation', banner() === 'PAUSED', banner());
  T.check('...and the state really changed', S.state === 'PAUSED', S.state);
  for (let s = 0; s < 3; s++) tick();
  T.check('confirmation gives way to the PAUSED banner', banner() === 'PAUSED', banner());

  set_toast('RESUME?', 12);
  T.check('RESUME? prompt is on screen', banner() === 'RESUME?', banner());
  press_select();
  T.check('after the press the prompt is GONE', banner() !== 'RESUME?', banner());
  T.check('...replaced by a confirmation', banner() === 'RESUMED', banner());
  T.check('...and tracking resumed', S.state === 'TRACK', S.state);
  for (let s = 0; s < 3; s++) tick();
  T.check('confirmation clears, no stale banner while tracking', banner() === '', '"' + banner() + '"');
}

// ---- 6b. at the finish the prompt stays up and nags every 30 s ----
// Field report: it fired on approach, timed out after 45 s before the car was reached,
// and then treated its own timeout as a refusal. At a trailhead everything is within a
// few steps, so there is no interval worth tuning - it just keeps asking.
reset(1, true);
{
  const prompts = () => S.events.filter((e) => e.ev === 'FINISH?').length;
  const buzzes = () => S.events.filter((e) => e.ev === 'BUZZ').length;
  on_fix(300, 10, 700);                       // arm both latches
  for (let s = 0; s < 5; s++) { step(); tick(); }
  on_fix(20, 10, 1400);                       // walked back in
  on_fix(15, 10, 1410);
  T.check('arriving at the finish offers to stop', prompts() === 1, prompts() + ' prompts');

  for (let s = 0; s < 300; s++) tick();       // stand there for five minutes
  T.check('the prompt does not time out', S.af_confirm === true);
  T.check('...and it buzzes every 30 s', buzzes() === 10, buzzes() + ' buzzes in 300 s');
  const at = S.events.filter((e) => e.ev === 'BUZZ').map((e) => e.t);
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  T.check('...at a steady interval, not a growing one',
          gaps.every((g) => g === AF_REBUZZ_S), gaps.slice(0, 4).join(',') + ' s');
  T.check('it never re-offers on top of itself', prompts() === 1);

  // safety valve: a dead fix stream means BACK_M can never grow, so buzzing must stop
  for (let s = 0; s < 400; s++) tick();
  T.check('buzzing stops after the cap, message stays',
          buzzes() === AF_BUZZ_MAX && S.af_confirm === true, buzzes() + ' buzzes');
}

// walking away takes it down silently and leaves it armed for the next return
reset(1, true);
{
  on_fix(300, 10, 700);
  for (let s = 0; s < 5; s++) { step(); tick(); }
  on_fix(20, 10, 1400); on_fix(15, 10, 1410);
  T.check('prompt is up', S.af_confirm === true);
  for (let s = 0; s < 60; s++) tick();
  on_fix(400, 10, 1800);                      // off on another lap
  T.check('leaving drops the prompt without a refusal',
          !S.af_confirm && !S.af_declined && S.state === 'TRACK');
  T.check('...and it stays armed for the next return', S.af_gate === true);
}

// pressing BACK is a real refusal and must be respected
reset(1, true);
{
  on_fix(300, 10, 700);
  for (let s = 0; s < 5; s++) { step(); tick(); }
  on_fix(20, 10, 1400); on_fix(15, 10, 1410);
  const before = S.events.filter((e) => e.ev === 'FINISH?').length;
  press_back();
  T.check('BACK marks it declined and shuts the gate', S.af_declined && !S.af_gate);
  for (let s = 0; s < 600; s++) { tick(); if (s % 20 === 0) on_fix(12, 10, 1410); }
  T.check('...and it stays quiet at the finish afterwards',
          S.events.filter((e) => e.ev === 'FINISH?').length === before &&
          S.events.filter((e) => e.ev === 'BUZZ').length === 0);
}

// ---- 6. the first-export link reveal must never run inside the inbox callback ----
// This crashed the watch in the field (2026-09-04): creating a window and pushing it
// while the system is still inside its AppMessage callback. The port cannot execute C,
// so this checks the source itself - a cheap guard against the pattern coming back.
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'c', 'main.c'), 'utf8');
  const has = (x) => src.indexOf(x) >= 0;
  // just the body of inbox(), which ends at the first closing brace in column 0
  const inboxStart = src.indexOf('static void inbox(');
  const NL = String.fromCharCode(10);   // no backslash escapes, they never survive editing
  const inbox = src.slice(inboxStart, src.indexOf(NL + '}' + NL, inboxStart));
  T.check('inbox() never pushes a window directly',
          inbox.indexOf('window_stack_push') === -1 && inbox.indexOf('show_link_window()') === -1);
  T.check('...it defers through a timer instead', inbox.indexOf('show_link_soon()') >= 0);
  T.check('window_create() result is null-checked', has('if (!s_link_window) return;'));
  T.check('layer_create() result is null-checked', has('if (!s_link_layer) {'));
  T.check('incoming tuples are type-checked before use',
          has('t->type == TUPLE_CSTRING') && has('t->type == TUPLE_BYTE_ARRAY'));
  T.check('the QR bitmap must be big enough for its declared size', has('(size * size + 7) / 8'));
  const bs = src.slice(src.indexOf('static void build_summary'),
                       src.indexOf('static void update_sum_status'));
  const clamps = bs.split('n >= (int)sizeof(s_sum_buf)').length - 1;
  T.check('build_summary clamps n so (sizeof - n) cannot underflow', clamps >= 3, clamps + ' clamps');
  const fs2 = src.slice(src.indexOf('static void finish_session'),
                        src.indexOf('static void resume_recovered'));
  T.check('finishing auto-exports when auto upload is on',
          fs2.indexOf('if (s_ckpt_min > 0) export_final();') >= 0);
  T.check('...behind STOP in the queue', fs2.indexOf('send_cmd(4)') < fs2.indexOf('export_final()'));
  T.check('...and never twice at once', has('if (s_upload_status == 1) return;'));

  // ---- the command queue, executed: the C functions are simple enough to run as JS ----
  // Before 3.1 there was one slot, and a second press inside the retry window replaced it.
  const grab = (name) => {
    const a = src.search(new RegExp('static (?:void|bool) ' + name + '\\([^)]*\\) \\{'));
    let i = src.indexOf('{', a), d = 0, j = i;
    do { if (src[j] === '{') d++; else if (src[j] === '}') d--; j++; } while (d);
    const args = src.slice(src.indexOf('(', a) + 1, src.indexOf(')', a)).split(',')
      .map((x) => x.trim().split(/[\s*]+/).pop()).filter((x) => x && x !== 'void');
    return 'function ' + name + '(' + args.join(',') + ')' +
      src.slice(i, j).replace(/\bint i\b/g, 'let i').replace(/DictionaryIterator \*it;/g, 'let it;').replace(/&it/g, 'it');
  };
  const q = new Function('env', `
    const OUT_QUEUE=6, OUT_TRIES=4, APP_MSG_OK=0, NULL=null, GColorRed=0, GColorWhite=0;
    let s_outq=[], s_outq_n=0, s_out_tries=0, s_out_busy=false, s_out_fast=false, s_out_timer=null, s_upload_status=0;
    const set_toast_c=(t)=>env.toasts.push(t), update_sum_status=()=>{};
    const app_timer_register=(ms,cb)=>{ env.timers.push(cb); return 1; };
    const app_message_outbox_begin=()=>env.air?1:0, app_message_outbox_send=()=>{ env.air=true; return 0; };
    const out_write=(it,cmd)=>{ env.cur=cmd; };
    ${['out_timer_cb','out_later','out_pop','out_retry','out_pump','outbox_sent','outbox_failed',
       'send_cmd','out_has','send_cmd_fast'].map(grab).join('\n')}
    return { send_cmd, send_cmd_fast, out_has,
      ack(){ env.air=false; env.got.push(env.cur); outbox_sent(); },
      nack(){ env.air=false; outbox_failed(); },
      upl(v){ if (v!==undefined) s_upload_status=v; return s_upload_status; }, n:()=>s_outq_n };`);
  const mk = () => { const env = { toasts: [], timers: [], got: [], air: false, cur: 0 };
    const o = q(env); o.env = env;
    o.run = () => { const t = env.timers.splice(0); t.forEach((f) => f()); }; return o; };
  let Q = mk();
  Q.send_cmd(2); Q.nack(); Q.send_cmd(3); Q.run(); Q.ack(); Q.run(); Q.ack();
  T.check('PAUSE lost on the air, RESUME pressed meanwhile: both arrive, in order',
          Q.env.got.join() === '2,3' && Q.n() === 0, Q.env.got.join());
  Q = mk(); Q.send_cmd_fast(11); Q.send_cmd(1); Q.ack(); Q.run(); Q.ack();
  T.check('a command waits for the pre-warm message on the air', Q.env.got.join() === '11,1', Q.env.got.join());
  Q = mk(); Q.send_cmd(4); Q.send_cmd(8); Q.send_cmd_fast(11); Q.ack(); Q.run(); Q.ack(); Q.run();
  T.check('STOP then export, and pre-warm stays out of the way', Q.env.got.join() === '4,8', Q.env.got.join());
  Q = mk(); Q.upl(1); Q.send_cmd(8); for (let i = 0; i < 5; i++) { Q.nack(); Q.run(); }
  T.check('phone out of reach: gives up out loud and the export can be retried',
          Q.env.toasts.join() === 'PHONE?' && Q.upl() === 3 && Q.n() === 0, Q.env.toasts.join() + ' / ' + Q.upl());
  Q = mk(); for (let i = 0; i < 9; i++) Q.send_cmd(7);
  T.check('the queue cannot overflow', Q.n() === 6 && Q.env.toasts.length === 3, Q.n() + ' queued');

  // ---- STOP? and FINISH? on screen, executed the same way ----
  const tk = src.slice(src.indexOf('static void tick('));
  const ca = tk.indexOf('if (s_state == APP_CONFIRM_STOP) {');
  let ci = tk.indexOf('{', ca), cd = 0, cj = ci;
  do { if (tk[cj] === '{') cd++; else if (tk[cj] === '}') cd--; cj++; } while (cd);
  const def = (n) => Number((src.match(new RegExp('#define ' + n + '\\s+(\\d+)')) || [])[1]);
  const c = new Function(`
    const APP_TRACKING=1, APP_PAUSED=2, APP_CONFIRM_STOP=3, GColorChromeYellow=0, GColorBlack=0,
          STOP_WAIT_S=${def('STOP_WAIT_S')}, AF_REBUZZ_S=${def('AF_REBUZZ_S')}, AF_BUZZ_MAX=${def('AF_BUZZ_MAX')};
    let s_state=1, s_prev_state=1, s_confirm_s=99, s_active_s=1000, s_toast_s=0, s_af_confirm=false,
        s_probe_wait_s=0, s_still_credit=0, s_pause_nudged=false, toast='', buzz=0;
    const mring_clear=()=>{}, update_ui=()=>{}, vibes_short_pulse=()=>{ buzz++; }, finish_countdown=()=>{ buzz++; };
    const set_toast_c=(t,n)=>{ toast=t; s_toast_s=n; };
    ${grab('set_state')} ${grab('restore_prev_state')}
    return { ask(st, af){ s_prev_state=st; s_af_confirm=af; set_state(APP_CONFIRM_STOP); },
      run(n){ for (let i=0;i<n;i++) { ${tk.slice(ca, cj).replace(/ == /g, ' === ').replace(/s_confirm_s \/ AF_REBUZZ_S/, 'Math.floor(s_confirm_s / AF_REBUZZ_S)')} } },
      back: restore_prev_state, get: ()=>({ st: s_state, act: s_active_s, toast, buzz }) };`);
  let K = c(); K.ask(1, false); K.run(29);
  T.check('STOP? waits 30 s for an answer', K.get().st === 3);
  K.run(1);
  T.check('...then the hike goes on, says so, and has lost no walking time',
          K.get().st === 1 && K.get().toast === 'NOT STOPPED' && K.get().buzz === 1 && K.get().act === 1030,
          'active ' + K.get().act);
  K = c(); K.ask(1, false); K.run(7); K.back();
  T.check('Back gives the seconds back too', K.get().st === 1 && K.get().act === 1007, 'active ' + K.get().act);
  K = c(); K.ask(2, false); K.run(30);
  T.check('from a pause it returns to the pause, clock untouched', K.get().st === 2 && K.get().act === 1000);
  K = c(); K.ask(1, true); K.run(600);
  T.check('FINISH? still has no timeout and buzzes every 30 s', K.get().st === 3 && K.get().buzz === 20, K.get().buzz + ' buzzes');

  // ---- the sunset countdown, executed ----
  const sun = new Function(`
    const APP_IDLE=0, APP_TRACKING=1, APP_PAUSED=2, GColorOrange=0, GColorWhite=0, sizeof=()=>0;
    let s_sunset_min=-2, s_sunset_s=0, s_state=1, s_sunset_alert=60, s_sunset_warned=false, toasts=[], said='';
    const snprintf=(b,n,f,v)=>{ said=f.replace('%d', v); }, set_toast_c=()=>{ toasts.push(said); }, sunset_alarm=()=>{};
    ${grab('sunset_tick').replace('char sb[24];', 'let sb;')}
    return { set(m, st){ s_sunset_min=m; s_sunset_s=0; s_state=st; }, run(n){ while (n--) sunset_tick(); },
      min: ()=>s_sunset_min, toasts };`);
  let U = sun(); U.set(62, 2); U.run(119);
  T.check('no sunset warning a minute early', U.toasts.length === 0 && U.min() === 61);
  U.run(1);
  T.check('paused, with a silent phone: the warning still comes, once', (U.run(600), U.toasts.join() === 'SUNSET ~60m'),
          U.toasts.join());
  U.run(51 * 60);
  T.check('...and the countdown ends in the dark instead of freezing', U.min() === -1, U.min());
  U = sun(); U.set(30, 0); U.run(60);
  T.check('no warning on the start screen', U.toasts.length === 0);
  T.check('unknown stays unknown', (U = sun(), U.run(300), U.min() === -2));
  T.check('after sunset the corner says so', has('"DARK"') && has('"sun is gone"') && !has('"set"'));

  const sl = src.slice(src.indexOf('static void set_load('), src.indexOf('static void sync_buzz_counters'));
  T.check('Settings opens on the row it was left on', sl.indexOf('.row = s_set_pos') > sl.indexOf('menu_layer_set_callbacks') &&
          src.indexOf('s_set_pos = menu_layer_get_selected_index(s_set_menu).row') < src.indexOf('menu_layer_destroy(s_set_menu)'));

  T.check('settings rows follow the Text Size of the watch', has('preferred_content_size()') &&
          has('.get_cell_height = set_row_height') && !/menu_cell_basic_draw\(ctx/.test(src));
  T.check('"will retry" has its own wording', has('"Saved, will retry"') && has('"WILL RETRY"'));
  T.check('a stuck "Uploading..." times out', has('s_upload_s >= UPLOAD_WAIT_S') || has('++s_upload_s >= UPLOAD_WAIT_S'));
  T.check('the sunset toast shows the minutes left, not the setting', has('"SUNSET ~%dm", s_sunset_min)'));
  T.check('the QR never covers the numbers mid-hike', has('if (s_sum_loaded && !persist_read_bool(PS_LINKSHOWN))'));
  T.check('six ints fit the outbox (67 bytes)', Number((src.match(/app_message_open\(\d+, (\d+)\)/) || [])[1]) >= 67);
}

process.exit(T.done() ? 0 : 1);
