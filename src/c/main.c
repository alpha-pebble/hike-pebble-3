#include <pebble.h>

// ============================================================================
// Hike Pebble 3 — GPS track logger — Pebble Time 2 + iPhone.
//   3 big numbers: GAIN / DISTANCE / WALKING(active) time
//   corners: time (TL) · battery % (TR) · two selectable bottom corners (BL, BR),
//            each = Pace / Altitude / Steps / Pulse / H-Steps / Sunset / Speed /
//                   Calories / Start(back-to-trailhead) / Grade / Profile(sparkline).
//   Steps: accel pedometer (M_STEPS) or firmware Health (M_HSTEPS). Pulse = HR.
//   The phone does the GPS work (src/pkjs/index.js); this side shows it, counts time and
//   steps, and survives a crash by snapshotting the hike every 5 s.
// ============================================================================

// ONE release number for the whole project: this define, index.js JS_VERSION, and
// server.js VERSION must all match, and CloudPebble project settings -> App Version
// must be set to the same string by hand (there is no SDK API to read versionLabel
// from C, which is exactly how 2.4 here drifted from 2.6 in CloudPebble once).
#define APP_VERSION "3.1"

#define SIGNAL_WARN_S    30
#define ALARM_REPEAT_S   30
#define MOTION_IDLE_S    30
#define MAX_SPLITS       60

// accelerometer pedometer thresholds (milli-g^2; tune if over/under-counting)
#define STEP_HI        1300000L
#define STEP_LO        1100000L
#define STEP_REFRACT   7         // min samples between steps @25Hz (~280 ms)

#define PERSIST_ACTIVE 1
#define PERSIST_SNAP   2
#define PERSIST_DSPL   3      // distance-split times array
#define PERSIST_GSPL   4      // gain-split times array
#define PS_METRIC      10
#define PS_ELEVBUZZ    11
#define PS_DISTBUZZ    12
#define PS_ALARM       13
#define PS_DEADBAND    14
#define PS_BL          15
#define PS_BR          16
#define PS_SUNSET      17
#define PS_PAUSENUDGE  18
#define PS_AUTOFIN     19
#define PS_PROFWIN     20
#define PS_LINK        21   // the typeable address of this install's own list
#define PS_QR          22   // its QR, exactly as the server packed it
#define PS_LINKSHOWN   23   // the one-time reveal after the first export
#define PS_CKPT        24   // auto-upload interval, minutes (0 = off)

// ---- motion estimator (v2.4): RATE over a rolling 60 s ring, not a cumulative
// budget. The old cumulative windows made "still" mean "fewer than 5 wrist peaks
// in a whole minute" (~3 % chance of surviving 60 s) — it practically never fired.
#define MRING            12    // ring slots
#define MBIN_S           5     // seconds per slot -> 60 s window
#define STILL_SPM        30    // <= steps per 60 s counts as still (walking ~100)
#define STILL_DIST60     25    // ...and <= this much GPS growth per 60 s
#define STILL_EMPTY      6     // ...and at least this many of 12 slots empty
#define STILL_DRAIN      3     // leaky credit: -3 per moving tick, +1 per still tick
// Stage 1 may be generous: a false stage-1 only costs a GPS burst, never a buzz —
// the displacement probe is the real judge. So catch slow uphill gait too, and lean
// on DISTRIBUTION (not raw count) to reject fidgeting, which comes in bursts.
#define WALK_SPM         60    // sustained gait: steps per 60 s
#define WALK_BIN_MIN     3     // a slot "has gait" at >= 3 steps (>= 36/min)
#define WALK_BINS        9     // ...need this many of 12 slots
#define WALK_NOGAP       5     // ...and no empty slot among the most recent 5

#define NUDGE_ARM_STEPS  20    // don't nudge until the hike has really started
#define RESUME_ARM_S     45    // grace after pressing PAUSE (was 3 s — nagged instantly)
#define RESUME_COOL1_S   300   // 1st declined nudge -> 5 min
#define RESUME_COOL2_S   600   // 2nd -> 10 min
#define RESUME_MAX        3    // 3 strikes -> silent for the rest of this pause
// GPS displacement probe: accel alone cannot tell "walking the route" from
// "walking round a shop"; only displacement from the pause point can.
#define PROBE_MIN_M      120   // displacement that means "you are travelling again"
#define PROBE_WAIT_S     90    // wait this long for the phone's answer
#define PROBE_COOL_S     180   // probe said "still near the pause spot" -> back off

// ---- auto-complete. Latches are STICKY and INDEPENDENT: the old code needed
// (BACK_M > 300 && dist > 800) in the SAME sample, and on a real field track the
// two maxima never coincided (418 m at 434 m walked; 121 m at 800 m walked), so it
// armed 23 s before the hike ended and missed a 3 m pass through the start.
#define AF_LEFT_M        250   // once this far away (crow-flies) -> "really left"
#define AF_PATH_M        600   // once this much walked -> "real outing"
#define AF_FAR_PATH_M    3000  // ...or this much walked even if never 250 m away
#define AF_HOME_M        80    // "back at start" radius (nominal)
#define AF_HOME_MAX      130   // ...widened by poor accuracy, capped here
#define AF_ACC_MAX       50    // ignore BACK_M from fixes worse than this
#define AF_SCORE_FIRE    4     // leaky score: +2 in radius, -1 out, cap 6
#define AF_SCORE_CAP     6
#define AF_STOP_M        120   // "arrived and stopped" path: closest approach
#define AF_STOP_STILL_S  90    // ...plus this long stationary
#define AF_BACK_STALE_S  45    // ...and no fresh BACK_M (iOS stops fixes when still)
#define AF_DEPART_M      80    // "came home then left" path: closest approach
#define AF_DEPART_S      180   // ...and this long since that minimum
#define AF_DEPART_DELTA  150   // ...and now this much further than that minimum
#define AF_COOL_S        300   // DECLINED -> don't re-offer for this long
#define AF_REOFFER_M     150   // ...and only after getting this far away again
// At the trailhead everything is within a few steps, so the prompt does not time out
// and there is no interval to tune: it stays on screen and buzzes every 30 s until it
// is answered or the trailhead is left behind. The old 45 s timeout was the bug - it
// fired on approach, expired before the car was reached, and then treated its own
// timeout as a refusal.
#define AF_REBUZZ_S       30
// Safety valve, for a real failure mode rather than taste: if the fix stream dies while
// parked here, BACK_M can never grow, so nothing would ever close the prompt. After this
// many buzzes it goes quiet and just keeps the message up.
#define AF_BUZZ_MAX       20

#define M_PACE  0
#define M_ALT   1
#define M_STEPS 2
#define M_PULSE 3
#define M_HSTEPS 4    // native Health/firmware steps; more accurate than accel, small display lag
#define M_SUNSET 5    // time to sunset (phone-computed from GPS lat/lon)
#define M_SPEED  6    // current GPS speed (phone coords.speed)
#define M_CALORIES 7  // Pebble Health active calories burned this session
#define M_BACK   8    // crow-flies distance + bearing back to the trailhead
#define M_GRADE  9    // current grade % (phone, over last ~30 m)
#define M_PROF   10   // mini elevation-profile sparkline (phone-downsampled)
#define N_CORNER 11

typedef enum { APP_IDLE, APP_TRACKING, APP_PAUSED, APP_CONFIRM_STOP, APP_RECOVER } AppState;

typedef struct {          // v2 snapshot — size change invalidates older snaps (by design)
  int state, dist_m, gain_m, elev_m, active_s, elapsed_s, max_elev_m, miles, gain100, have_elev;
  int markers, split_n, gsplit_n, session_steps, steps_base, cal_base, sunset_warned;
  int af_left, af_path, af_score, af_gate, back_min;   // v2.4: auto-finish survives a relaunch
} SessionSnap;

static Window *s_window, *s_sum_window, *s_set_window, *s_link_window;
static Layer  *s_link_layer;
static TextLayer *s_time, *s_val_gain, *s_val_dist, *s_val_walk, *s_msg;
static bool s_gps_ready = false;   // phone pre-warmed GPS while idle (FIX == 2)
static int s_ready_age_s = 0;      // seconds since the last FIX==2 (idle READY decays)
static int s_idle_s = 0;           // seconds on the start screen (idle prewarm heartbeat)
static int s_secs_since_msg = 999; // seconds since ANY phone message (kick = true silence)
static Layer *s_scene, *s_sat, *s_batt, *s_bl, *s_br, *s_popup;
static ScrollLayer *s_sum_scroll;
static TextLayer *s_sum_text, *s_sum_status;
static MenuLayer *s_set_menu;
static uint16_t s_set_pos = 0;    // the row to come back to when Settings opens again
static bool s_sum_loaded = false;
static int s_upload_status = 0;   // 0 idle · 1 uploading · 2 ok · 3 network failure ·
                                  // 4 no backend configured · 5 server refused the track ·
                                  // 6 storage on the server is full ·
                                  // 7 no network, the phone keeps the hike and retries
static int s_upload_s = 0;        // how long it has said "Uploading..."
#define UPLOAD_WAIT_S 75          // the phone gives each host 20 s; after this, no answer is coming

// ---- "My link": how a person reaches their own hikes from any browser ----
// There are no accounts, so the private list lives behind an unguessable 10-character
// space id. The watch is the only place it is ever displayed. It shows two things: a
// QR to scan with any phone or tablet, and the same address as text, short enough to
// type on a laptop. Both come from the phone; the QR is drawn by the SERVER and
// arrives as a ready-made bitmap, so there is no QR code on the watch or the phone.
// Both are persisted, because the screen is most useful exactly when the phone is not
// at hand.
static char    s_link[48] = "";     // e.g. "hike.example.com/u/K7M4QP2X9T"
static uint8_t s_qr[160];           // first byte from the phone was the module count
static int     s_qr_size = 0;       // modules per side (25 or 29); 0 = nothing yet
static int     s_qr_len  = 0;

static AppState s_state = APP_IDLE, s_prev_state = APP_IDLE;

static int s_dist_m = 0, s_gain_m = 0, s_elev_m = 0, s_active_s = 0, s_elapsed_s = 0;
static int s_max_elev_m = -1000000, s_markers = 0, s_batt_pct = 0;
static bool s_have_fix = false, s_have_elev = false;
static char s_toast[24];
static int s_toast_s = 0;
static GColor s_toast_bg, s_toast_fg;      // toast accent (set with the text)
static char s_popup_text[24];
static GColor s_popup_bg, s_popup_fg;      // resolved popup colors (update_ui)
static char s_sum_buf[2000];

static bool s_sat_flash = false;
static AppTimer *s_flash_timer = NULL;
static int s_secs_since_fix = 0;
static int s_miles_buzzed = 0, s_gain100_buzzed = 0;
static int s_split_s[MAX_SPLITS], s_split_n = 0;
static int s_gsplit_s[MAX_SPLITS], s_gsplit_n = 0;   // gain splits (time at each elev-buzz crossing)
static int s_secs_since_step = 999, s_session_steps = 0;
static int s_steps_base = 0;   // Health step count at session start (for the H-Steps A/B)
static int s_cal_base = 0;     // Health active-kcal at session start (for the Calories corner/summary)
static int s_accel_state = 0, s_accel_refract = 0;
static bool s_accel_on = false;
static int s_save_tick = 0;
static int s_sunset_min = -2;       // minutes to sunset from phone (-1 the sun is down, -2 unknown)
static int s_sunset_s = 0;          // seconds since that number was last right
static int s_speed_cms = -1;        // current speed cm/s from phone (-1 unknown)
static bool s_sunset_warned = false;
static int s_back_m = -1, s_back_brg = -1;   // crow-flies to trailhead (m, deg); -1 unknown
static int s_grade = -128;                   // current grade %, -128 unknown
static uint8_t s_prof[24];                   // elevation sparkline, 0..200 normalized
static int s_prof_n = 0;

// Commands to the phone wait in line until each one is acknowledged. There used to be a
// single slot, and a second press inside the retry window silently replaced the first:
// Pause then Resume could leave the phone paused for the rest of the hike.
#define OUT_QUEUE 6
#define OUT_TRIES 4
static int  s_outq[OUT_QUEUE], s_outq_n = 0, s_out_tries = 0;
static bool s_out_busy = false;      // the first in line is on the air
static bool s_out_fast = false;      // a fire-and-forget message (CMD 11/13/14) is on the air
static AppTimer *s_out_timer = NULL;

// motion estimator: rolling 60 s ring of step counts + distance snapshots
static uint8_t s_mbin[MRING];
static int  s_mbin_i = 0, s_mbin_tick = 0;
static int  s_dhist[MRING];
static bool s_mring_full = false;

// stillness / movement nudges
static int  s_still_credit = 0;
static bool s_pause_nudged = false;
static int  s_paused_s = 0, s_resume_cool_s = 0, s_resume_nudges = 0;
static int  s_probe_wait_s = 0, s_probe_cool_s = 0;

// auto-finish
static bool s_af_left = false, s_af_path = false;   // sticky, independent latches
static bool s_af_confirm = false, s_af_paused_prompt = false;
static int  s_af_score = 0, s_af_cool_s = 0;
static int  s_confirm_s = 0;       // how long STOP? or FINISH? has been on screen
#define STOP_WAIT_S 30             // STOP? without an answer: carry on with the hike
static int  s_back_min = 999999, s_back_min_age_s = 0, s_secs_since_back = 999;
static bool s_af_gate = true;      // cleared on dismissal until AF_REOFFER_M again
static bool s_af_declined = false, s_af_depart_done = false;
static int  s_acc_m = 0;           // last reported fix accuracy (m)

// settings
static bool s_metric    = false;
static int  s_elev_buzz = 100, s_dist_buzz = 1, s_alarm_s = 60, s_deadband = 10;
static int  s_corner_bl = M_PACE, s_corner_br = M_ALT;
static int  s_sunset_alert = 60;   // minutes before sunset to buzz; 0 = off
static int  s_pause_nudge = 1;     // minutes still before suggesting pause; 0 = off (both directions)
static bool s_auto_finish = true;  // suggest finishing when back at the trailhead
static int  s_prof_win = 5;        // Profile corner sparkline window, minutes (0 = all time)
// Auto-upload: a silent insurance copy of the track while the hike is still running, so a
// dead phone or a killed app does not lose it. Every copy re-sends the WHOLE track and
// overwrites the same server entry, which is why it is OFF by default: a 4-hour hike at a
// 10-minute interval is ~24 uploads and ~2 MB of mobile data for insurance most walks
// never need. Off / 5 / 10 / 30 minutes.
static int  s_ckpt_min = 0;

static const int ELEV_IMP[] = { 0, 50, 100, 200 }, ELEV_MET[] = { 0, 25, 50, 100 };
static const int DIST_IMP[] = { 0, 1, 2 },         DIST_MET[] = { 0, 1, 2, 5 };
static const int ALARM_OPT[] = { 0, 30, 60, 90 };
static const int PN_OPT[]    = { 0, 1, 2, 5 };       // pause-nudge minutes
static const int CKPT_OPT[] = { 0, 5, 10, 30 };
static const int PW_OPT[]    = { 0, 1, 5, 15 };      // profile sparkline window minutes (0=all)
static const int DB_IMP[]   = { 5, 10, 15, 25 },   DB_MET[]   = { 2, 3, 5, 8 };
static const char *CORNER_NAMES[] = { "Pace", "Altitude", "Steps", "Pulse", "H-Steps",
                                      "Sunset", "Speed", "Calories", "Start", "Grade", "Profile" };

static int next_opt(const int *a, int n, int cur) {
  for (int i = 0; i < n; i++) if (a[i] == cur) return a[(i + 1) % n];
  return a[0];
}
static int deadband_to_m(void) {
  int m = s_metric ? s_deadband : (int)(((long)s_deadband * 3048) / 10000);
  return m < 1 ? 1 : m;
}
static void hr_set(bool on) {
#ifdef PBL_HEALTH
  health_service_set_heart_rate_sample_period(on ? 1 : 0);
#endif
}
static bool pulse_used(void) { return s_corner_bl == M_PULSE || s_corner_br == M_PULSE; }
static int health_steps_now(void) {
#ifdef PBL_HEALTH
  return (int)health_service_sum_today(HealthMetricStepCount);
#else
  return 0;
#endif
}
static int health_active_cal_now(void) {
#ifdef PBL_HEALTH
  return (int)health_service_sum_today(HealthMetricActiveKCalories);
#else
  return 0;
#endif
}
// Session deltas, midnight-safe: sum_today resets at 00:00 → rebase instead of sticking at 0.
static int hsteps_session(void) {
  int now = health_steps_now();
  if (now < s_steps_base) s_steps_base = 0;
  return now - s_steps_base;
}
static int cal_session(void) {
  int now = health_active_cal_now();
  if (now < s_cal_base) s_cal_base = 0;
  return now - s_cal_base;
}

// ---------- accelerometer pedometer ----------
static void accel_handler(AccelData *data, uint32_t num) {
  if (s_state != APP_TRACKING && s_state != APP_PAUSED) return;
  for (uint32_t i = 0; i < num; i++) {
    if (data[i].did_vibrate) continue;
    long mag2 = (long)data[i].x * data[i].x + (long)data[i].y * data[i].y + (long)data[i].z * data[i].z;
    if (s_accel_refract > 0) s_accel_refract--;
    if (s_accel_state == 0 && mag2 > STEP_HI) {
      s_accel_state = 1;
      if (s_accel_refract == 0) {
        if (s_state == APP_TRACKING) { s_session_steps++; s_secs_since_step = 0; }
        if (s_mbin[s_mbin_i] < 255) s_mbin[s_mbin_i]++;   // motion ring (both states)
        s_accel_refract = STEP_REFRACT;
      }
    } else if (s_accel_state == 1 && mag2 < STEP_LO) {
      s_accel_state = 0;
    }
  }
}
static void accel_on(bool on) {
  if (on && !s_accel_on) {
    accel_data_service_subscribe(25, accel_handler);
    accel_service_set_sampling_rate(ACCEL_SAMPLING_25HZ);
    s_accel_on = true;
  } else if (!on && s_accel_on) {
    accel_data_service_unsubscribe();
    s_accel_on = false;
  }
}

// ---------- motion estimator (rolling 60 s) ----------
static void mring_clear(void) {
  for (int i = 0; i < MRING; i++) { s_mbin[i] = 0; s_dhist[i] = 0; }
  s_mbin_i = 0; s_mbin_tick = 0; s_mring_full = false;
}
// advance one slot every MBIN_S seconds; snapshot distance so dist60 is rolling too
static void mring_tick(void) {
  if (++s_mbin_tick < MBIN_S) return;
  s_mbin_tick = 0;
  s_dhist[s_mbin_i] = s_dist_m;
  s_mbin_i = (s_mbin_i + 1) % MRING;
  if (s_mbin_i == 0) s_mring_full = true;
  s_mbin[s_mbin_i] = 0;                     // the slot we are about to fill
}
static int steps60(void) {
  int n = 0; for (int i = 0; i < MRING; i++) n += s_mbin[i]; return n;
}
static int dist60(void) {                    // GPS growth over the ring
  int oldest = s_dhist[(s_mbin_i + 1) % MRING];
  int d = s_dist_m - oldest;
  return d < 0 ? 0 : d;
}
static int empty_bins(void) {
  int n = 0; for (int i = 0; i < MRING; i++) if (s_mbin[i] == 0) n++; return n;
}
static bool still_now(void) {
  if (!s_mring_full) return false;           // need a full window before judging
  return steps60() <= STILL_SPM && dist60() <= STILL_DIST60 && empty_bins() >= STILL_EMPTY;
}
// sustained gait: enough steps, spread across most slots, and no recent dead slot —
// a single 4 s burst of arm motion lands in one slot and fails all three tests
static bool walking_now(void) {
  if (!s_mring_full) return false;
  if (steps60() < WALK_SPM) return false;
  int good = 0;
  for (int i = 0; i < MRING; i++) if (s_mbin[i] >= WALK_BIN_MIN) good++;
  if (good < WALK_BINS) return false;
  for (int k = 1; k <= WALK_NOGAP; k++) {    // most recent WALK_NOGAP slots
    int i = (s_mbin_i - k + 2 * MRING) % MRING;
    if (s_mbin[i] == 0) return false;
  }
  return true;
}

// ---------- formatting ----------
static void int_with_commas(long v, char *buf, size_t n) {
  bool neg = v < 0; if (neg) v = -v;
  char tmp[16]; int len = snprintf(tmp, sizeof(tmp), "%ld", v), j = 0;
  if (neg && j < (int)n - 1) buf[j++] = '-';
  for (int i = 0; i < len && j < (int)n - 1; i++) {
    if (i > 0 && ((len - i) % 3) == 0 && j < (int)n - 1) buf[j++] = ',';
    buf[j++] = tmp[i];
  }
  buf[j] = '\0';
}
static void fmt_dist(int m, char *b, size_t n) {
  if (s_metric) { long km100 = ((long)m) / 10;           snprintf(b, n, "%ld.%02ld km", km100 / 100, km100 % 100); }
  else          { long mi100 = ((long)m * 1000) / 16093; snprintf(b, n, "%ld.%02ld mi", mi100 / 100, mi100 % 100); }
}
static void fmt_vert(int m, char *b, size_t n) {
  char num[16];
  if (s_metric) { int_with_commas(m, num, sizeof(num)); snprintf(b, n, "%s m", num); }
  else { int_with_commas(((long)m * 3281) / 1000, num, sizeof(num)); snprintf(b, n, "%s ft", num); }
}
static void fmt_dur(int s, char *b, size_t n) {
  int h = s / 3600, mn = (s % 3600) / 60, sc = s % 60;
  if (h) snprintf(b, n, "%d:%02d:%02d", h, mn, sc); else snprintf(b, n, "%d:%02d", mn, sc);
}
static void show(TextLayer *l, bool v) { layer_set_hidden(text_layer_get_layer(l), !v); }
static void lshow(Layer *l, bool v)    { layer_set_hidden(l, !v); }

// ---------- corner metric rendering ----------
static void corner_strings(int metric, char *main, size_t mn, char *sub, size_t sn) {
  switch (metric) {
    case M_PACE: {
      long per = s_metric ? 1000 : 1609;
      if (s_dist_m > 50) { long spm = ((long)s_active_s * per) / s_dist_m;
        if (spm > 99 * 60) snprintf(main, mn, "--"); else snprintf(main, mn, "%ld:%02ld", spm / 60, spm % 60); }
      else snprintf(main, mn, "--");
      snprintf(sub, sn, s_metric ? "min/km" : "min/mi");
      return; }
    case M_ALT: {
      if (!s_have_elev) snprintf(main, mn, "--");
      else { char num[14]; int_with_commas(s_metric ? s_elev_m : ((long)s_elev_m * 3281) / 1000, num, sizeof(num));
             snprintf(main, mn, "%s", num); }
      snprintf(sub, sn, s_metric ? "m alt" : "ft alt");
      return; }
    case M_STEPS: {
      char num[14]; int_with_commas(s_session_steps, num, sizeof(num)); snprintf(main, mn, "%s", num);
      snprintf(sub, sn, "steps");
      return; }
    case M_PULSE: {
#ifdef PBL_HEALTH
      HealthValue hr = health_service_peek_current_value(HealthMetricHeartRateRawBPM);
      if (hr <= 0) hr = health_service_peek_current_value(HealthMetricHeartRateBPM);
      if (hr > 0) snprintf(main, mn, "%d", (int)hr); else snprintf(main, mn, "--");
#else
      snprintf(main, mn, "--");
#endif
      snprintf(sub, sn, "bpm");
      return; }
    case M_HSTEPS: {
#ifdef PBL_HEALTH
      int hs = hsteps_session(); if (hs < 0) hs = 0;
      char num[14]; int_with_commas(hs, num, sizeof(num)); snprintf(main, mn, "%s", num);
#else
      snprintf(main, mn, "--");
#endif
      snprintf(sub, sn, "h-steps");
      return; }
    case M_SUNSET: {
      if (s_sunset_min == -1) { snprintf(main, mn, "DARK"); snprintf(sub, sn, "sun is gone"); return; }
      if (s_sunset_min < 0) snprintf(main, mn, "--");
      else snprintf(main, mn, "%d:%02d", s_sunset_min / 60, s_sunset_min % 60);
      snprintf(sub, sn, "to sunset");
      return; }
    case M_SPEED: {
      if (s_speed_cms < 0) snprintf(main, mn, "--");
      else { int x10 = s_metric ? (s_speed_cms * 36 + 50) / 100 : (s_speed_cms * 22369 + 50000) / 100000;
             snprintf(main, mn, "%d.%d", x10 / 10, x10 % 10); }
      snprintf(sub, sn, s_metric ? "km/h" : "mph");
      return; }
    case M_CALORIES: {
      int cal = cal_session(); if (cal < 0) cal = 0;
      char num[14]; int_with_commas(cal, num, sizeof(num)); snprintf(main, mn, "%s", num);
      snprintf(sub, sn, "kcal");
      return; }
    case M_BACK: {
      if (s_back_m < 0) { snprintf(main, mn, "--"); snprintf(sub, sn, "to start"); return; }
      long t10 = s_metric ? ((long)s_back_m + 50) / 100          // tenths of km
                          : ((long)s_back_m * 10 + 804) / 1609;  // tenths of mi
      static const char *DIRS[] = { "N", "NE", "E", "SE", "S", "SW", "W", "NW" };
      const char *dir = (s_back_brg >= 0) ? DIRS[((s_back_brg + 22) / 45) & 7] : "";
      snprintf(main, mn, "%ld.%ld %s", t10 / 10, t10 % 10, dir);
      snprintf(sub, sn, s_metric ? "km start" : "mi start");
      return; }
    case M_GRADE: {
      if (s_grade == -128) snprintf(main, mn, "--");
      else snprintf(main, mn, "%d%%", s_grade);
      snprintf(sub, sn, "grade");
      return; }
  }
  snprintf(main, mn, "--"); sub[0] = '\0';
}
static void draw_corner(GContext *ctx, GRect b, int metric, bool right) {
  if (metric == M_PROF) {   // mini elevation profile of the session so far
    graphics_context_set_stroke_color(ctx, GColorBlack);
    if (s_prof_n < 2) {
      graphics_draw_text(ctx, "--", fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD),
                         GRect(0, -2, b.size.w, 30), GTextOverflowModeFill,
                         right ? GTextAlignmentRight : GTextAlignmentLeft, NULL);
      return;
    }
    int h = b.size.h - 4, w = b.size.w - 2;
    GPoint prev = GPoint(1, 2 + h - ((int)s_prof[0] * h) / 200);
    for (int i = 1; i < s_prof_n; i++) {
      GPoint p = GPoint(1 + (i * w) / (s_prof_n - 1), 2 + h - ((int)s_prof[i] * h) / 200);
      graphics_draw_line(ctx, prev, p);
      graphics_draw_line(ctx, GPoint(prev.x, prev.y + 1), GPoint(p.x, p.y + 1));  // 2px thick
      prev = p;
    }
    return;
  }
  char main[16], sub[12];
  corner_strings(metric, main, sizeof(main), sub, sizeof(sub));
  GTextAlignment al = right ? GTextAlignmentRight : GTextAlignmentLeft;
  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_draw_text(ctx, main, fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD),
                     GRect(0, -2, b.size.w, 30), GTextOverflowModeFill, al, NULL);
  graphics_draw_text(ctx, sub, fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(0, 28, b.size.w, 16), GTextOverflowModeFill, al, NULL);
}
static void bl_proc(Layer *l, GContext *ctx) { draw_corner(ctx, layer_get_bounds(l), s_corner_bl, false); }
static void br_proc(Layer *l, GContext *ctx) { draw_corner(ctx, layer_get_bounds(l), s_corner_br, true); }

// ---------- other custom-drawn pieces ----------
static void fill_poly(GContext *ctx, const GPoint *pts, int n, int x, int y, GColor c) {
  GPath path = { .num_points = n, .points = (GPoint *)pts, .rotation = 0, .offset = GPoint(x, y) };
  graphics_context_set_fill_color(ctx, c);
  gpath_draw_filled(ctx, &path);
}
// The satellite says two things: whether there is a position right now (colours), and
// that a message has just arrived from the phone (the outer wave blinks).
static bool gps_is_live(void) {
  if (s_state == APP_IDLE) return s_gps_ready;
  if (s_state == APP_PAUSED) return false;                       // GPS is off while paused
  return s_have_fix && s_secs_since_fix < SIGNAL_WARN_S;
}
static void sat_proc(Layer *l, GContext *ctx) {
  static const GPoint BODY[]  = { {0, -5}, {5, 0}, {0, 5}, {-5, 0} };
  static const GPoint PANEL[] = { {6, 1}, {12, 7}, {7, 12}, {1, 6} };
  static const GPoint WING[]  = { {-6, -1}, {-12, -7}, {-7, -12}, {-1, -6} };
  const int cx = 17, cy = 14;
  const bool live = gps_is_live();
  const GColor body = live ? GColorBlack : GColorDarkGray, panel = live ? GColorCobaltBlue : GColorLightGray;
  graphics_context_set_stroke_width(ctx, 2);
  graphics_context_set_stroke_color(ctx, body);
  graphics_draw_line(ctx, GPoint(cx - 4, cy - 4), GPoint(cx + 4, cy + 4));
  fill_poly(ctx, PANEL, 4, cx, cy, panel);
  fill_poly(ctx, WING, 4, cx, cy, panel);
  graphics_context_set_stroke_width(ctx, 1);
  graphics_context_set_stroke_color(ctx, GColorWhite);
  graphics_draw_line(ctx, GPoint(cx + 9, cy + 4), GPoint(cx + 4, cy + 9));
  graphics_draw_line(ctx, GPoint(cx - 9, cy - 4), GPoint(cx - 4, cy - 9));
  fill_poly(ctx, BODY, 4, cx, cy, body);
  graphics_fill_circle(ctx, GPoint(cx - 3, cy + 3), 2);
  graphics_context_set_stroke_width(ctx, 2);
  graphics_context_set_stroke_color(ctx, live ? GColorIslamicGreen : GColorOrange);
  for (int r = 5; r <= 9; r += 4) {
    if (r == 5 ? !(live || s_sat_flash) : !(live && s_sat_flash)) continue;
    graphics_draw_arc(ctx, GRect(cx - 3 - r, cy + 3 - r, 2 * r, 2 * r), GOvalScaleModeFitCircle,
                      DEG_TO_TRIGANGLE(185), DEG_TO_TRIGANGLE(265));
  }
  graphics_context_set_stroke_width(ctx, 1);
}

// ---------- start screen ----------
// One picture instead of six text layers. The sky and the pill carry the GPS state, so it
// reads at arm's length; the button names sit next to the buttons they belong to.
static void scene_text(GContext *ctx, const char *t, const char *font, GRect r, GTextAlignment al, GColor c) {
  graphics_context_set_text_color(ctx, c);
  graphics_draw_text(ctx, t, fonts_get_system_font(font), r, GTextOverflowModeFill, al, NULL);
}
static void scene_proc(Layer *l, GContext *ctx) {
  static const GPoint FAR[]   = { {0, 150}, {24, 128}, {44, 146}, {84, 96}, {104, 120}, {122, 104},
                                  {166, 150}, {200, 126}, {200, 228}, {0, 228} };
  static const GPoint SNOW1[] = { {84, 96}, {96, 110}, {88, 112}, {82, 107}, {76, 113}, {71, 112} };
  static const GPoint SNOW2[] = { {122, 104}, {132, 114}, {126, 117}, {120, 112}, {113, 111} };
  static const GPoint MID[]   = { {0, 176}, {34, 154}, {70, 178}, {112, 148}, {150, 176}, {200, 152},
                                  {200, 228}, {0, 228} };
  static const GPoint NEAR[]  = { {0, 200}, {50, 184}, {104, 204}, {156, 186}, {200, 198}, {200, 228}, {0, 228} };
  static const GPoint MARK[]  = { {200, 108}, {200, 120}, {194, 114} };
  const int w = layer_get_bounds(l).size.w;
  graphics_context_set_fill_color(ctx, s_gps_ready ? GColorCeleste : GColorPastelYellow);
  graphics_fill_rect(ctx, GRect(0, 32, w, 196), 0, GCornerNone);
  graphics_context_set_fill_color(ctx, GColorChromeYellow);
  graphics_fill_circle(ctx, GPoint(46, 112), 15);
  fill_poly(ctx, FAR, ARRAY_LENGTH(FAR), 0, 0, GColorMayGreen);
  fill_poly(ctx, SNOW1, ARRAY_LENGTH(SNOW1), 0, 0, GColorWhite);
  fill_poly(ctx, SNOW2, ARRAY_LENGTH(SNOW2), 0, 0, GColorWhite);
  fill_poly(ctx, MID, ARRAY_LENGTH(MID), 0, 0, GColorIslamicGreen);
  fill_poly(ctx, NEAR, ARRAY_LENGTH(NEAR), 0, 0, GColorDarkGreen);

  scene_text(ctx, "Hike Pebble 3", FONT_KEY_GOTHIC_28_BOLD, GRect(0, 34, w, 32), GTextAlignmentCenter, GColorBlack);
  scene_text(ctx, "Start", FONT_KEY_GOTHIC_18_BOLD, GRect(0, 101, w - 10, 24), GTextAlignmentRight, GColorBlack);
  fill_poly(ctx, MARK, ARRAY_LENGTH(MARK), 0, 0, GColorBlack);

  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_rect(ctx, GRect(20, 148, w - 40, 34), 17, GCornersAll);
  graphics_context_set_fill_color(ctx, s_gps_ready ? GColorIslamicGreen : GColorOrange);
  graphics_fill_rect(ctx, GRect(22, 150, w - 44, 30), 15, GCornersAll);
  scene_text(ctx, s_gps_ready ? "READY" : "WAITING GPS", FONT_KEY_GOTHIC_24_BOLD, GRect(22, 149, w - 44, 30),
             GTextAlignmentCenter, GColorWhite);

  scene_text(ctx, "Settings", FONT_KEY_GOTHIC_18, GRect(0, 202, w - 8, 24), GTextAlignmentRight, GColorWhite);
  scene_text(ctx, "v" APP_VERSION, FONT_KEY_GOTHIC_14, GRect(6, 206, 90, 20), GTextAlignmentLeft, GColorWhite);
}
static void batt_proc(Layer *l, GContext *ctx) {
  GRect b = layer_get_bounds(l);
  char buf[8]; snprintf(buf, sizeof(buf), "%d%%", s_batt_pct);
  graphics_context_set_text_color(ctx, s_batt_pct <= 20 ? GColorRed : GColorBlack);
  graphics_draw_text(ctx, buf, fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD),
                     GRect(0, -1, b.size.w, 30), GTextOverflowModeFill, GTextAlignmentRight, NULL);
}
static void popup_proc(Layer *l, GContext *ctx) {
  GRect b = layer_get_bounds(l);
  graphics_context_set_fill_color(ctx, s_popup_bg);
  graphics_fill_rect(ctx, b, 6, GCornersAll);
  graphics_context_set_stroke_color(ctx, GColorBlack);
  graphics_draw_round_rect(ctx, b, 6);
  graphics_draw_round_rect(ctx, GRect(1, 1, b.size.w - 2, b.size.h - 2), 5);
  graphics_context_set_text_color(ctx, s_popup_fg);
  graphics_draw_text(ctx, s_popup_text, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                     GRect(3, (b.size.h - 28) / 2 - 1, b.size.w - 6, 30),
                     GTextOverflowModeFill, GTextAlignmentCenter, NULL);
}

// ---------- main UI ----------
static char b_time[8], b_gain[16], b_dist[16], b_walk[16], b_recover[48];

static void update_ui(void) {
  clock_copy_time_string(b_time, sizeof(b_time)); text_layer_set_text(s_time, b_time);
  fmt_vert(s_gain_m, b_gain, sizeof(b_gain));  text_layer_set_text(s_val_gain, b_gain);
  fmt_dist(s_dist_m, b_dist, sizeof(b_dist));  text_layer_set_text(s_val_dist, b_dist);
  fmt_dur(s_active_s, b_walk, sizeof(b_walk)); text_layer_set_text(s_val_walk, b_walk);

  bool metrics = (s_state == APP_TRACKING || s_state == APP_PAUSED);
  bool gps_live = (s_state == APP_TRACKING || s_state == APP_PAUSED || s_state == APP_CONFIRM_STOP);
  bool idle = (s_state == APP_IDLE);
  show(s_val_gain, metrics); show(s_val_dist, metrics); show(s_val_walk, metrics);
  show(s_time, true);
  lshow(s_sat, gps_live || idle); lshow(s_batt, true); lshow(s_bl, metrics); lshow(s_br, metrics);
  layer_mark_dirty(s_batt); layer_mark_dirty(s_bl); layer_mark_dirty(s_br);

  lshow(s_scene, idle);
  if (idle) layer_mark_dirty(s_scene);

  const char *p = "";
  GColor pbg = GColorWhite, pfg = GColorBlack;
  if (s_toast_s > 0)                    { p = s_toast; pbg = s_toast_bg; pfg = s_toast_fg; }
  else if (s_state == APP_PAUSED)       { p = "PAUSED"; pbg = GColorChromeYellow; pfg = GColorBlack; }
  else if (s_state == APP_TRACKING && !s_have_fix)                       p = "GPS...";
  else if (s_state == APP_TRACKING && s_secs_since_fix >= SIGNAL_WARN_S) { p = "NO GPS"; pbg = GColorRed; pfg = GColorWhite; }
  s_popup_bg = pbg; s_popup_fg = pfg;
  bool popup_on = (p[0] != '\0') && (metrics || idle);
  strncpy(s_popup_text, p, sizeof(s_popup_text) - 1); s_popup_text[sizeof(s_popup_text) - 1] = '\0';
  lshow(s_popup, popup_on); layer_mark_dirty(s_popup);

  bool msg = (s_state == APP_CONFIRM_STOP || s_state == APP_RECOVER);
  show(s_msg, msg);
  if (s_state == APP_CONFIRM_STOP) {
    if (s_af_confirm) {
      text_layer_set_text_color(s_msg, GColorIslamicGreen);
      text_layer_set_text(s_msg, s_af_paused_prompt
        ? "FINISH?\npaused at start\nSEL = yes\nBACK = keep going"
        : "FINISH?\nback at start\nSEL = yes\nBACK = keep going");
    } else {
      text_layer_set_text_color(s_msg, GColorDarkCandyAppleRed);
      text_layer_set_text(s_msg, "STOP?\n\nSELECT = yes\nBACK = no");
    }
  } else if (s_state == APP_RECOVER) {
    text_layer_set_text_color(s_msg, GColorCobaltBlue);
    snprintf(b_recover, sizeof(b_recover), "RESUME?\n%s\nSEL=yes  BACK=no", b_dist);
    text_layer_set_text(s_msg, b_recover);
  }
}

static void send_cmd(int cmd);   // forward decl
static void set_state(AppState st);             // forward decl (defined below)
static void finish_countdown(void);             // forward decl (defined below)
static void save_snap(void);                    // forward decl (defined below)
static void set_toast_c(const char *t, int s, GColor bg, GColor fg);   // forward decl
static void af_on_fix(void);                    // forward decl (defined below)
static void send_cmd_fast(int cmd);             // forward decl (defined below)
static void show_link_window(void);             // forward decl (defined below)
static void show_link_soon(void);               // forward decl (defined below)

// ---------- summary screen ----------
static void build_summary(void) {
  char dist[16], gain[16], mov[16], ela[16], pace[20], maxe[16];
  fmt_dist(s_dist_m, dist, sizeof(dist));
  fmt_vert(s_gain_m, gain, sizeof(gain));
  fmt_dur(s_active_s, mov, sizeof(mov));
  fmt_dur(s_elapsed_s, ela, sizeof(ela));
  long per = s_metric ? 1000 : 1609;
  if (s_dist_m > 50) { long spm = ((long)s_active_s * per) / s_dist_m;
    snprintf(pace, sizeof(pace), "%ld:%02ld %s", spm / 60, spm % 60, s_metric ? "/km" : "/mi"); }
  else snprintf(pace, sizeof(pace), "-- %s", s_metric ? "/km" : "/mi");
  if (s_max_elev_m > -1000000) fmt_vert(s_max_elev_m, maxe, sizeof(maxe));
  else snprintf(maxe, sizeof(maxe), "--");
  int cal = cal_session(); if (cal < 0) cal = 0;
  int hst = hsteps_session(); if (hst < 0) hst = 0;

  int n = snprintf(s_sum_buf, sizeof(s_sum_buf),
    "SUMMARY\n\nDISTANCE\n%s\n\nGAIN\n%s\n\nMOVING\n%s\nELAPSED\n%s\n\nAVG PACE\n%s\n\nMAX ELEV\n%s\n\nSTEPS  %d\nH-STEPS  %d\nCALORIES  %d\nMARKERS  %d\n",
    dist, gain, mov, ela, pace, maxe, s_session_steps, hst, cal, s_markers);
  if (n >= (int)sizeof(s_sum_buf)) n = (int)sizeof(s_sum_buf) - 1;
  if (s_split_n > 0) {
    n += snprintf(s_sum_buf + n, sizeof(s_sum_buf) - n, "\nSPLITS (%d %s)\n",
                  s_dist_buzz, s_metric ? "km" : "mi");
    int prev = 0;
    for (int i = 0; i < s_split_n && n < (int)sizeof(s_sum_buf) - 24; i++) {
      int sp = s_split_s[i] - prev; prev = s_split_s[i];
      n += snprintf(s_sum_buf + n, sizeof(s_sum_buf) - n, "%d.  %d:%02d\n", i + 1, sp / 60, sp % 60);
      if (n >= (int)sizeof(s_sum_buf)) { n = (int)sizeof(s_sum_buf) - 1; break; }
    }
  }
  if (n >= (int)sizeof(s_sum_buf)) n = (int)sizeof(s_sum_buf) - 1;
  if (s_gsplit_n > 0) {
    n += snprintf(s_sum_buf + n, sizeof(s_sum_buf) - n, "\nGAIN SPLITS (%d %s)\n",
                  s_elev_buzz, s_metric ? "m" : "ft");
    int gprev = 0;
    for (int i = 0; i < s_gsplit_n && n < (int)sizeof(s_sum_buf) - 24; i++) {
      int sp = s_gsplit_s[i] - gprev; gprev = s_gsplit_s[i];
      n += snprintf(s_sum_buf + n, sizeof(s_sum_buf) - n, "%d.  %d:%02d\n", i + 1, sp / 60, sp % 60);
      if (n >= (int)sizeof(s_sum_buf)) { n = (int)sizeof(s_sum_buf) - 1; break; }
    }
  }
  if (n >= (int)sizeof(s_sum_buf)) n = (int)sizeof(s_sum_buf) - 1;
  snprintf(s_sum_buf + n, sizeof(s_sum_buf) - n, "\nSELECT = export\nBACK = done");
}
static void update_sum_status(void) {
  if (!s_sum_loaded) return;
  const char *t = ""; GColor bg = GColorBlack;
  if (s_upload_status == 1)      { t = "Uploading..."; bg = GColorBlack; }
  else if (s_upload_status == 2) { t = "Uploaded OK";  bg = GColorGreen; }
  else if (s_upload_status == 3) { t = "Upload FAILED"; bg = GColorRed; }
  else if (s_upload_status == 4) { t = "No backend set"; bg = GColorRed; }
  else if (s_upload_status == 5) { t = "Server refused it"; bg = GColorRed; }
  else if (s_upload_status == 6) { t = "Storage is full"; bg = GColorRed; }
  else if (s_upload_status == 7) { t = "Saved, will retry"; bg = GColorOrange; }
  text_layer_set_text(s_sum_status, t);
  text_layer_set_background_color(s_sum_status, bg);
  text_layer_set_text_color(s_sum_status, GColorWhite);
  layer_set_hidden(text_layer_get_layer(s_sum_status), s_upload_status == 0);
}
static void export_final(void) {
  if (s_upload_status == 1) return;   // upload already in flight — no duplicates
  s_upload_status = 1; s_upload_s = 0; update_sum_status(); send_cmd(8);
}
static void sum_select(ClickRecognizerRef r, void *ctx) { export_final(); vibes_short_pulse(); }
static void sum_click_config(void *ctx) { window_single_click_subscribe(BUTTON_ID_SELECT, sum_select); }
static void sum_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  GRect b = layer_get_bounds(root);
  s_sum_scroll = scroll_layer_create(b);
  s_sum_text = text_layer_create(GRect(4, 2, b.size.w - 8, 2000));
  text_layer_set_font(s_sum_text, fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD));
  text_layer_set_text(s_sum_text, s_sum_buf);
  GSize used = graphics_text_layout_get_content_size(s_sum_buf,
                 fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD),
                 GRect(0, 0, b.size.w - 8, 4000), GTextOverflowModeWordWrap, GTextAlignmentLeft);
  text_layer_set_size(s_sum_text, GSize(b.size.w - 8, used.h + 8));
  scroll_layer_add_child(s_sum_scroll, text_layer_get_layer(s_sum_text));
  scroll_layer_set_content_size(s_sum_scroll, GSize(b.size.w, used.h + 16));
  scroll_layer_set_callbacks(s_sum_scroll, (ScrollLayerCallbacks){ .click_config_provider = sum_click_config });
  scroll_layer_set_click_config_onto_window(s_sum_scroll, w);
  layer_add_child(root, scroll_layer_get_layer(s_sum_scroll));
  s_sum_status = text_layer_create(GRect(0, 0, b.size.w, 26));
  text_layer_set_font(s_sum_status, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD));
  text_layer_set_text_alignment(s_sum_status, GTextAlignmentCenter);
  layer_add_child(root, text_layer_get_layer(s_sum_status));   // fixed bar on top of the scroll
  s_sum_loaded = true;
  update_sum_status();
}
static void sum_unload(Window *w) {
  s_sum_loaded = false;
  text_layer_destroy(s_sum_status); text_layer_destroy(s_sum_text); scroll_layer_destroy(s_sum_scroll);
}

// ---------- settings menu ----------
static void save_settings(void) {
  persist_write_bool(PS_METRIC, s_metric);
  persist_write_int(PS_ELEVBUZZ, s_elev_buzz); persist_write_int(PS_DISTBUZZ, s_dist_buzz);
  persist_write_int(PS_ALARM, s_alarm_s); persist_write_int(PS_DEADBAND, s_deadband);
  persist_write_int(PS_BL, s_corner_bl); persist_write_int(PS_BR, s_corner_br);
  persist_write_int(PS_SUNSET, s_sunset_alert);
  persist_write_int(PS_PAUSENUDGE, s_pause_nudge); persist_write_bool(PS_AUTOFIN, s_auto_finish);
  persist_write_int(PS_PROFWIN, s_prof_win);
  persist_write_int(PS_CKPT, s_ckpt_min);
}
static void load_settings(void) {
  if (persist_exists(PS_METRIC))   s_metric    = persist_read_bool(PS_METRIC);
  if (persist_exists(PS_ELEVBUZZ)) s_elev_buzz = persist_read_int(PS_ELEVBUZZ);
  if (persist_exists(PS_DISTBUZZ)) s_dist_buzz = persist_read_int(PS_DISTBUZZ);
  if (persist_exists(PS_ALARM))    s_alarm_s   = persist_read_int(PS_ALARM);
  if (persist_exists(PS_DEADBAND)) s_deadband  = persist_read_int(PS_DEADBAND);
  if (persist_exists(PS_BL))       s_corner_bl = persist_read_int(PS_BL);
  if (persist_exists(PS_BR))       s_corner_br = persist_read_int(PS_BR);
  if (persist_exists(PS_SUNSET))   s_sunset_alert = persist_read_int(PS_SUNSET);
  if (persist_exists(PS_PAUSENUDGE)) s_pause_nudge = persist_read_int(PS_PAUSENUDGE);
  if (persist_exists(PS_AUTOFIN))    s_auto_finish = persist_read_bool(PS_AUTOFIN);
  if (persist_exists(PS_PROFWIN))    s_prof_win = persist_read_int(PS_PROFWIN);
  if (persist_exists(PS_CKPT))       s_ckpt_min = persist_read_int(PS_CKPT);
  // The link screen has to work with no phone nearby, which is exactly when it is
  // most useful, so both the address and the QR bitmap live in persistent storage.
  if (persist_exists(PS_LINK)) persist_read_string(PS_LINK, s_link, sizeof(s_link));
  if (persist_exists(PS_QR)) {
    uint8_t buf[sizeof(s_qr) + 1];
    int n = persist_read_data(PS_QR, buf, sizeof(buf));
    if (n > 1 && (buf[0] == 25 || buf[0] == 29) &&
        (n - 1) >= (buf[0] * buf[0] + 7) / 8) {
      s_qr_size = buf[0];
      s_qr_len = n - 1;
      if (s_qr_len > (int)sizeof(s_qr)) s_qr_len = (int)sizeof(s_qr);
      memcpy(s_qr, buf + 1, s_qr_len);
    }
  }
}
// The QR arrives as a plain row-major bitmap, so drawing it is a nested loop and
// nothing else. Geometry is tight: 25 modules plus the mandatory 4-module quiet zone
// on each side is 33 across, and 200 / 33 = 6 px per module, giving 198 px of a 200 px
// screen and leaving ~30 px for the address underneath. Version 3 (29 modules) drops
// to 5 px and still fits. So this is a dedicated full screen with nothing else on it.
static void link_update(Layer *l, GContext *ctx) {
  GRect b = layer_get_bounds(l);
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_rect(ctx, b, 0, GCornerNone);
  graphics_context_set_text_color(ctx, GColorBlack);

  if (!s_qr_size) {
    const char *msg = s_link[0]
      ? "Open this address in any browser:"
      : "No link yet.\nExport a hike first, then look here again.";
    graphics_draw_text(ctx, msg, fonts_get_system_font(FONT_KEY_GOTHIC_18),
                       GRect(6, 30, b.size.w - 12, 90),
                       GTextOverflowModeWordWrap, GTextAlignmentCenter, NULL);
    if (s_link[0])
      graphics_draw_text(ctx, s_link, fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                         GRect(4, 110, b.size.w - 8, 100),
                         GTextOverflowModeWordWrap, GTextAlignmentCenter, NULL);
    return;
  }

  const int n = s_qr_size, quiet = 4;
  int px = b.size.w / (n + 2 * quiet);
  if (px < 1) px = 1;
  const int side = (n + 2 * quiet) * px;
  const int ox = (b.size.w - side) / 2;
  graphics_context_set_fill_color(ctx, GColorBlack);
  for (int i = 0; i < n; i++) {
    for (int j = 0; j < n; j++) {
      const int k = i * n + j;
      if ((k >> 3) >= s_qr_len) continue;
      if (s_qr[k >> 3] & (0x80 >> (k & 7)))
        graphics_fill_rect(ctx, GRect(ox + (j + quiet) * px, (i + quiet) * px, px, px),
                           0, GCornerNone);
    }
  }
  // the same address as text, because a laptop has no camera pointed at your wrist
  graphics_draw_text(ctx, s_link, fonts_get_system_font(FONT_KEY_GOTHIC_18),
                     GRect(2, side - 3, b.size.w - 4, b.size.h - side + 3),
                     GTextOverflowModeFill, GTextAlignmentCenter, NULL);
}
static void show_link_window(void) {
  if (!s_link_window) {
    s_link_window = window_create();
    if (!s_link_window) return;                 // out of memory: skip the screen, do not crash
    window_set_background_color(s_link_window, GColorWhite);
    Layer *root = window_get_root_layer(s_link_window);
    s_link_layer = layer_create(layer_get_bounds(root));
    if (!s_link_layer) { window_destroy(s_link_window); s_link_window = NULL; return; }
    layer_set_update_proc(s_link_layer, link_update);
    layer_add_child(root, s_link_layer);
  }
  send_cmd_fast(14);            // ask the phone for the address and the QR bitmap
  window_stack_push(s_link_window, true);
}
// Creating and pushing a window from inside the AppMessage inbox callback is what
// crashed the app on the first successful export (field report 2026-09-04). Allocating
// and changing the window stack while the system is still inside its own callback is
// not safe; a zero-delay timer runs the same work from the normal event loop instead.
static void show_link_cb(void *ctx) { show_link_window(); }
static void show_link_soon(void) { app_timer_register(1, show_link_cb, NULL); }

// PebbleOS draws menu_cell_basic_draw() for third-party apps at a fixed size and ignores
// the watch's Text Size setting, so the rows are drawn here, in the size the user chose.
static const char *s_row_title_font, *s_row_value_font;
static int16_t s_row_title_h, s_row_value_h;
static void set_row_fonts(void) {
  switch (preferred_content_size()) {
    case PreferredContentSizeSmall:
    case PreferredContentSizeMedium:          // Text Size: Small
      s_row_title_font = FONT_KEY_GOTHIC_24_BOLD; s_row_title_h = 24;
      s_row_value_font = FONT_KEY_GOTHIC_18;      s_row_value_h = 18; break;
    case PreferredContentSizeExtraLarge:      // Text Size: Large
      s_row_title_font = FONT_KEY_GOTHIC_28_BOLD; s_row_title_h = 28;
      s_row_value_font = FONT_KEY_GOTHIC_28;      s_row_value_h = 28; break;
    default:                                  // Text Size: Medium, the default on this watch
      s_row_title_font = FONT_KEY_GOTHIC_28_BOLD; s_row_title_h = 28;
      s_row_value_font = FONT_KEY_GOTHIC_24;      s_row_value_h = 24; break;
  }
}
static int16_t set_row_height(MenuLayer *ml, MenuIndex *idx, void *c) { return s_row_title_h + s_row_value_h + 4; }
static void set_row(GContext *ctx, const Layer *cell, const char *title, const char *value) {
  const int w = layer_get_bounds(cell).size.w - 12;
  graphics_context_set_text_color(ctx, menu_cell_layer_is_highlighted(cell) ? GColorWhite : GColorBlack);
  graphics_draw_text(ctx, title, fonts_get_system_font(s_row_title_font), GRect(6, 1, w, s_row_title_h + 4),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  graphics_draw_text(ctx, value, fonts_get_system_font(s_row_value_font),
                     GRect(6, s_row_title_h, w, s_row_value_h + 4),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}
static uint16_t set_num_rows(MenuLayer *ml, uint16_t s, void *c) { return 13; }
static void set_draw_row(GContext *ctx, const Layer *cell, MenuIndex *idx, void *c) {
  char sub[24];
  switch (idx->row) {
    case 0: set_row(ctx, cell, "Units", s_metric ? "Metric (km/m)" : "Imperial (mi/ft)"); return;
    case 1: if (s_elev_buzz == 0) snprintf(sub, sizeof(sub), "Off"); else snprintf(sub, sizeof(sub), "%d %s", s_elev_buzz, s_metric ? "m" : "ft");
            set_row(ctx, cell, "Elev buzz", sub); return;
    case 2: if (s_dist_buzz == 0) snprintf(sub, sizeof(sub), "Off"); else snprintf(sub, sizeof(sub), "%d %s", s_dist_buzz, s_metric ? "km" : "mi");
            set_row(ctx, cell, "Dist buzz", sub); return;
    case 3: if (s_alarm_s == 0) snprintf(sub, sizeof(sub), "Off"); else snprintf(sub, sizeof(sub), "%d s", s_alarm_s);
            set_row(ctx, cell, "Lost-GPS alarm", sub); return;
    case 4: snprintf(sub, sizeof(sub), "%d %s", s_deadband, s_metric ? "m" : "ft");
            set_row(ctx, cell, "Elev deadband", sub); return;
    case 5: set_row(ctx, cell, "Left corner",  CORNER_NAMES[s_corner_bl]); return;
    case 6: set_row(ctx, cell, "Right corner", CORNER_NAMES[s_corner_br]); return;
    case 7: if (s_sunset_alert == 0) snprintf(sub, sizeof(sub), "Off"); else snprintf(sub, sizeof(sub), "%d min", s_sunset_alert);
            set_row(ctx, cell, "Sunset alert", sub); return;
    case 8: if (s_pause_nudge == 0) snprintf(sub, sizeof(sub), "Off"); else snprintf(sub, sizeof(sub), "%d min still", s_pause_nudge);
            set_row(ctx, cell, "Pause nudge", sub); return;
    case 9: set_row(ctx, cell, "Auto finish", s_auto_finish ? "On (back at start)" : "Off"); return;
    case 10: if (s_prof_win == 0) snprintf(sub, sizeof(sub), "All time");
             else snprintf(sub, sizeof(sub), "Last %d min", s_prof_win);
             set_row(ctx, cell, "Profile window", sub); return;
    case 11: if (s_ckpt_min == 0) snprintf(sub, sizeof(sub), "Off");
             else snprintf(sub, sizeof(sub), "Every %d min", s_ckpt_min);
             set_row(ctx, cell, "Auto upload", sub); return;
    case 12: set_row(ctx, cell, "My link",
                                  s_link[0] ? "Open my hikes" : "Not set up yet"); return;
  }
}
static void set_select(MenuLayer *ml, MenuIndex *idx, void *c) {
  switch (idx->row) {
    case 0: s_metric = !s_metric; s_elev_buzz = s_metric ? 50 : 100; s_dist_buzz = 1; s_deadband = s_metric ? 3 : 10; break;
    case 1: s_elev_buzz = next_opt(s_metric ? ELEV_MET : ELEV_IMP, 4, s_elev_buzz); break;
    case 2: s_dist_buzz = s_metric ? next_opt(DIST_MET, 4, s_dist_buzz) : next_opt(DIST_IMP, 3, s_dist_buzz); break;
    case 3: s_alarm_s = next_opt(ALARM_OPT, 4, s_alarm_s); break;
    case 4: s_deadband = next_opt(s_metric ? DB_MET : DB_IMP, 4, s_deadband); break;
    case 5: s_corner_bl = (s_corner_bl + 1) % N_CORNER; break;
    case 6: s_corner_br = (s_corner_br + 1) % N_CORNER; break;
    case 7: s_sunset_alert = next_opt(ALARM_OPT, 4, s_sunset_alert); break;
    case 8: s_pause_nudge = next_opt(PN_OPT, 4, s_pause_nudge); break;
    case 9: s_auto_finish = !s_auto_finish; break;
    case 10: s_prof_win = next_opt(PW_OPT, 4, s_prof_win); break;
    case 11: s_ckpt_min = next_opt(CKPT_OPT, 4, s_ckpt_min); break;
    case 12: show_link_window(); return;      // not a setting: a screen
  }
  menu_layer_reload_data(s_set_menu);
}
static void set_load(Window *w) {
  Layer *root = window_get_root_layer(w);
  set_row_fonts();
  s_set_menu = menu_layer_create(layer_get_bounds(root));
  menu_layer_set_callbacks(s_set_menu, NULL, (MenuLayerCallbacks){
    .get_num_rows = set_num_rows, .get_cell_height = set_row_height, .draw_row = set_draw_row, .select_click = set_select });
  menu_layer_set_highlight_colors(s_set_menu, GColorCobaltBlue, GColorWhite);
  menu_layer_set_click_config_onto_window(s_set_menu, w);
  menu_layer_set_selected_index(s_set_menu, (MenuIndex){ .section = 0, .row = s_set_pos }, MenuRowAlignCenter, false);
  layer_add_child(root, menu_layer_get_layer(s_set_menu));
}
// Buzz counters are unit/interval-relative: after mid-session settings changes,
// re-baseline them to the current totals so closing the menu never fires a
// burst of "catch-up" buzzes (splits already recorded are kept as-is).
static void sync_buzz_counters(void) {
  if (s_dist_buzz > 0) {
    long iv = s_metric ? (long)s_dist_buzz * 1000 : (long)s_dist_buzz * 1609;
    s_miles_buzzed = (int)(s_dist_m / iv);
  }
  if (s_elev_buzz > 0) {
    int units = s_metric ? s_gain_m : (int)(((long)s_gain_m * 3281) / 1000);
    s_gain100_buzzed = units / s_elev_buzz;
  }
}
static void set_unload(Window *w) {
  s_set_pos = menu_layer_get_selected_index(s_set_menu).row;
  menu_layer_destroy(s_set_menu); save_settings();
  // mid-session, including when a FINISH? prompt came up underneath the menu
  if (s_state == APP_TRACKING || s_state == APP_PAUSED || s_state == APP_CONFIRM_STOP) {
    sync_buzz_counters();
    hr_set(pulse_used());          // Pulse corner picked/removed mid-hike
    send_cmd(10);                  // the phone applies its share immediately
    save_snap();
    update_ui();
  }
}

// ---------- heartbeat + alarm ----------
static void flash_off(void *ctx) { s_sat_flash = false; layer_mark_dirty(s_sat); s_flash_timer = NULL; }
static void lost_alarm(void) {
  static const uint32_t seg[] = { 600, 200, 600, 200, 600 };
  VibePattern pat = { .durations = seg, .num_segments = ARRAY_LENGTH(seg) };
  vibes_enqueue_custom_pattern(pat);
}
static void sunset_alarm(void) {
  static const uint32_t seg[] = { 400, 150, 400, 150, 900 };
  VibePattern pat = { .durations = seg, .num_segments = ARRAY_LENGTH(seg) };
  vibes_enqueue_custom_pattern(pat);
}
static void finish_countdown(void) {   // 5 short pulses, rising
  static const uint32_t seg[] = { 90, 140, 140, 140, 200, 140, 280, 140, 400 };
  VibePattern pat = { .durations = seg, .num_segments = ARRAY_LENGTH(seg) };
  vibes_enqueue_custom_pattern(pat);
}
static bool is_moving(void) { return s_secs_since_step < MOTION_IDLE_S; }

// ---------- persistence ----------
static void save_snap(void) {
  SessionSnap s = { s_state, s_dist_m, s_gain_m, s_elev_m, s_active_s, s_elapsed_s,
                    s_max_elev_m, s_miles_buzzed, s_gain100_buzzed, s_have_elev,
                    s_markers, s_split_n, s_gsplit_n, s_session_steps,
                    s_steps_base, s_cal_base, s_sunset_warned ? 1 : 0,
                    s_af_left ? 1 : 0, s_af_path ? 1 : 0, s_af_score,
                    s_af_gate ? 1 : 0, s_back_min };
  persist_write_data(PERSIST_SNAP, &s, sizeof(s));
  persist_write_bool(PERSIST_ACTIVE, true);
}
// splits are written only when they change (in inbox), not every 5 s — spares flash
static void save_splits(void) {
  if (s_split_n > 0)  persist_write_data(PERSIST_DSPL, s_split_s,  s_split_n  * sizeof(int));
  if (s_gsplit_n > 0) persist_write_data(PERSIST_GSPL, s_gsplit_s, s_gsplit_n * sizeof(int));
}
static void clear_snap(void) { persist_write_bool(PERSIST_ACTIVE, false); }

// ---------- phone messaging ----------
static void out_int(DictionaryIterator *it, uint32_t key, int v) { dict_write_int(it, key, &v, sizeof(int), true); }
static void out_write(DictionaryIterator *it, int cmd) {
  out_int(it, MESSAGE_KEY_CMD, cmd);
  if (cmd == 1 || cmd == 3 || cmd == 5 || cmd == 10 || cmd == 12) {
    out_int(it, MESSAGE_KEY_SET_DEADBAND, deadband_to_m());
    out_int(it, MESSAGE_KEY_PROF_WIN, s_prof_win);
    out_int(it, MESSAGE_KEY_CKPT_MIN, s_ckpt_min);
  }
  // The watch's totals, so a phone that has forgotten the hike can carry on from them.
  if (cmd == 3 || cmd == 5 || cmd == 12) {
    out_int(it, MESSAGE_KEY_BASE_DIST, s_dist_m);
    out_int(it, MESSAGE_KEY_BASE_GAIN, s_gain_m);
  }
}
static void out_pump(void);
static void out_timer_cb(void *ctx) { s_out_timer = NULL; out_pump(); }
static void out_later(int ms) { if (!s_out_timer) s_out_timer = app_timer_register(ms, out_timer_cb, NULL); }
static void out_pop(void) {
  for (int i = 1; i < s_outq_n; i++) s_outq[i - 1] = s_outq[i];
  s_outq_n--; s_out_tries = 0;
}
static void out_retry(void) {
  if (s_out_tries < OUT_TRIES) { s_out_tries++; out_later(500); return; }
  if (s_outq[0] == 8 && s_upload_status == 1) { s_upload_status = 3; update_sum_status(); }
  out_pop();                                          // gave up — and say so, never silently
  set_toast_c("PHONE?", 4, GColorRed, GColorWhite);
  if (s_outq_n) out_later(500);
}
static void out_pump(void) {
  if (!s_outq_n || s_out_busy || s_out_fast) return;   // the sent/failed callback calls back
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) { out_retry(); return; }
  out_write(it, s_outq[0]);
  s_out_busy = true;
  if (app_message_outbox_send() != APP_MSG_OK) { s_out_busy = false; out_retry(); }
}
static void outbox_sent(DictionaryIterator *it, void *ctx) {
  if (s_out_fast) s_out_fast = false;
  else if (s_out_busy) { s_out_busy = false; out_pop(); }
  if (s_outq_n) out_later(20);
}
static void outbox_failed(DictionaryIterator *it, AppMessageResult r, void *ctx) {
  if (s_out_fast) { s_out_fast = false; if (s_outq_n) out_later(20); }   // those repeat by themselves
  else if (s_out_busy) { s_out_busy = false; out_retry(); }
}
static void send_cmd(int cmd) {
  if (s_outq_n == OUT_QUEUE) { set_toast_c("PHONE?", 4, GColorRed, GColorWhite); return; }
  s_outq[s_outq_n++] = cmd;
  out_pump();
}
static bool out_has(int cmd) {
  for (int i = 0; i < s_outq_n; i++) if (s_outq[i] == cmd) return true;
  return false;
}
// Fire-and-forget for periodic/advisory commands (prewarm CMD 11, probe 13, link 14):
// they repeat or can be repeated, so they never hold up a command that must arrive.
static void send_cmd_fast(int cmd) {
  if (s_out_busy || s_out_fast || s_outq_n) return;
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) return;
  out_write(it, cmd);
  s_out_fast = true;
  if (app_message_outbox_send() != APP_MSG_OK) s_out_fast = false;
}
// FIX == 3: the phone script has just started and knows nothing. iOS restarts it whenever
// it likes, and until 3.1 a restart mid-hike left GPS off until the app was relaunched.
static void phone_restarted(void) {
  AppState st = (s_state == APP_CONFIRM_STOP) ? s_prev_state : s_state;
  if (st == APP_IDLE) send_cmd_fast(11);
  else if (st == APP_PAUSED) { if (!out_has(5)) send_cmd(5); }
  else if (st == APP_TRACKING) { if (!out_has(1) && !out_has(3) && !out_has(12)) send_cmd(12); }
}
// Defined further down with the state helpers; needed here because a BACK_M update can
// drop a FINISH? prompt that is still on screen.
static void restore_prev_state(void);

static void inbox(DictionaryIterator *it, void *ctx) {
  Tuple *t;
  bool got_fix = false, phone_new = false;
  if ((t = dict_find(it, MESSAGE_KEY_DIST_M))) s_dist_m = (int)t->value->int32;
  if ((t = dict_find(it, MESSAGE_KEY_GAIN_M))) s_gain_m = (int)t->value->int32;
  if ((t = dict_find(it, MESSAGE_KEY_ELEV_M))) {
    s_elev_m = (int)t->value->int32; s_have_elev = true;
    if (s_elev_m > s_max_elev_m) s_max_elev_m = s_elev_m;
  }
  s_secs_since_msg = 0;                          // the phone is alive and delivering
  if ((t = dict_find(it, MESSAGE_KEY_FIX))) {
    int fv = (int)t->value->int32;   // 0 none/warming · 1 tracking fix · 2 idle-ready · 3 phone restarted
    if (fv == 1) got_fix = true;
    if (fv == 3) phone_new = true;
    s_gps_ready = (fv == 2);
    if (fv == 2) s_ready_age_s = 0;
  }
  // Both of these arrive from the phone, so the type is checked rather than assumed:
  // reading a cstring out of a tuple that is not one walks off into memory.
  if ((t = dict_find(it, MESSAGE_KEY_SPACE_ID)) && t->type == TUPLE_CSTRING && t->length > 1) {
    const char *v = t->value->cstring;
    if (v && v[0]) {
      strncpy(s_link, v, sizeof(s_link) - 1); s_link[sizeof(s_link) - 1] = '\0';
      persist_write_string(PS_LINK, s_link);
    }
  }
  if ((t = dict_find(it, MESSAGE_KEY_QR_BITS)) && t->type == TUPLE_BYTE_ARRAY) {
    int n = (int)t->length;
    // self-describing: byte 0 is the module count, the rest is a row-major bitmap
    if (n > 1 && n <= (int)sizeof(s_qr) + 1) {
      int size = t->value->data[0];
      // the bitmap must actually hold size*size bits, or drawing it would read past it
      if ((size == 25 || size == 29) && (n - 1) >= (size * size + 7) / 8) {
        s_qr_size = size; s_qr_len = n - 1;
        memcpy(s_qr, t->value->data + 1, s_qr_len);
        persist_write_data(PS_QR, t->value->data, n);
        if (s_link_layer) layer_mark_dirty(s_link_layer);
      }
    }
  }
  if ((t = dict_find(it, MESSAGE_KEY_UPLOAD_STATUS))) {
    s_upload_status = (int)t->value->int32; update_sum_status();
    if (s_upload_status == 4)
      set_toast_c("NO BACKEND", 6, GColorRed, GColorWhite);   // build was never configured
    if (s_upload_status == 2) {
      set_toast_c("Exported OK", 4, GColorIslamicGreen, GColorWhite);
      // Show the link once, at the only moment it is obviously wanted: the first time a
      // finished hike has landed somewhere. Not mid-hike, where a full-screen QR would
      // cover the numbers. After that it lives in the menu.
      if (s_sum_loaded && !persist_read_bool(PS_LINKSHOWN)) {
        persist_write_bool(PS_LINKSHOWN, true);
        show_link_soon();          // deferred: never touch the window stack from here
      }
    }
    else if (s_upload_status == 3) set_toast_c("Export FAILED", 5, GColorRed, GColorWhite);
    // a refusal is not a network problem, and saying so saves a pointless retry
    else if (s_upload_status == 5) set_toast_c("REFUSED", 5, GColorRed, GColorWhite);
    else if (s_upload_status == 6) set_toast_c("STORAGE FULL", 5, GColorRed, GColorWhite);
    // no network at the finish: the phone keeps the hike and sends it when it can, even
    // days later. The "Exported OK" for it then comes out of the blue, on any screen.
    else if (s_upload_status == 7) set_toast_c("WILL RETRY", 5, GColorOrange, GColorWhite);
  }
  if ((t = dict_find(it, MESSAGE_KEY_SUNSET_MIN))) { s_sunset_min = (int)t->value->int32; s_sunset_s = 0; }
  if ((t = dict_find(it, MESSAGE_KEY_SPEED_CMS)))  s_speed_cms  = (int)t->value->int32;
  if ((t = dict_find(it, MESSAGE_KEY_ACC_M)))      s_acc_m      = (int)t->value->int32;
  if ((t = dict_find(it, MESSAGE_KEY_BACK_M))) {
    s_back_m = (int)t->value->int32;
    // Only trust proximity from a decent fix: the phone omits BACK_M for un-warmed
    // or inaccurate positions, but belt-and-braces here too.
    if (s_acc_m <= AF_ACC_MAX) {
      s_secs_since_back = 0;
      if (s_back_m >= 0 && s_back_m < s_back_min) { s_back_min = s_back_m; s_back_min_age_s = 0; }
      if (s_back_m > AF_REOFFER_M) {                   // went away again -> may re-offer
        s_af_gate = true;
        if (s_af_confirm) {          // walked off with the prompt still up: just drop it
          s_af_confirm = false; s_af_score = 0; restore_prev_state();
        }
      }
      af_on_fix();
    }
  }
  if ((t = dict_find(it, MESSAGE_KEY_BACK_BRG)))   s_back_brg   = (int)t->value->int32;
  if ((t = dict_find(it, MESSAGE_KEY_PAUSE_D_M))) {   // answer to a resume GPS probe
    int d = (int)t->value->int32;
    if (s_state == APP_PAUSED && s_probe_wait_s > 0) {
      if (d >= PROBE_MIN_M) {
        s_probe_wait_s = 0; s_resume_nudges++;
        s_resume_cool_s = (s_resume_nudges >= 2) ? RESUME_COOL2_S : RESUME_COOL1_S;
        mring_clear();
        set_toast_c("RESUME?", 12, GColorIslamicGreen, GColorWhite); vibes_double_pulse();
      } else if (d >= 0) {
        s_probe_wait_s = 0; s_probe_cool_s = PROBE_COOL_S; mring_clear();
      }
    }
  }
  if ((t = dict_find(it, MESSAGE_KEY_GRADE_PCT)))  s_grade      = (int)t->value->int32;
  if ((t = dict_find(it, MESSAGE_KEY_ELEV_PROF))) {
    int len = t->length; if (len > (int)sizeof(s_prof)) len = sizeof(s_prof);
    memcpy(s_prof, t->value->data, len); s_prof_n = len;
  }

  s_sat_flash = true; layer_mark_dirty(s_sat);
  if (s_flash_timer) app_timer_cancel(s_flash_timer);
  s_flash_timer = app_timer_register(180, flash_off, NULL);

  if (got_fix) {
    if (s_have_fix && s_secs_since_fix >= SIGNAL_WARN_S) vibes_short_pulse();
    s_have_fix = true; s_secs_since_fix = 0;
  }

  if (s_state == APP_TRACKING) {
    bool splits_changed = false;
    if (s_dist_buzz > 0) {
      long iv = s_metric ? (long)s_dist_buzz * 1000 : (long)s_dist_buzz * 1609;
      int n = (int)(s_dist_m / iv);
      while (s_miles_buzzed < n) {
        vibes_long_pulse();
        if (s_split_n < MAX_SPLITS) { s_split_s[s_split_n++] = s_active_s; splits_changed = true; }
        s_miles_buzzed++;
      }
    }
    if (s_elev_buzz > 0) {
      int units = s_metric ? s_gain_m : (int)(((long)s_gain_m * 3281) / 1000);
      int n = units / s_elev_buzz;
      while (s_gain100_buzzed < n) {
        vibes_short_pulse();
        if (s_gsplit_n < MAX_SPLITS) { s_gsplit_s[s_gsplit_n++] = s_active_s; splits_changed = true; }
        s_gain100_buzzed++;
      }
    }
    if (splits_changed) save_splits();
  }
  if (phone_new) phone_restarted();
  update_ui();
}

// ---------- session ----------
// Any state change drops the current toast. A nudge prompt lives 12 s and outranks
// every state banner in update_ui(), so without this the screen kept showing "PAUSE?"
// for seconds AFTER the press, hiding the "PAUSED" confirmation — you could not tell
// whether the button had registered (field report 2026-09-03). Toasts that must
// survive (Marker N, Exporting..., PHONE?) are all set without a state change.
static void set_state(AppState st) {
  if (st == APP_CONFIRM_STOP) s_confirm_s = 0;
  s_toast_s = 0; s_state = st; update_ui();
}
static void set_toast_c(const char *t, int s, GColor bg, GColor fg) {
  strncpy(s_toast, t, sizeof(s_toast) - 1); s_toast[sizeof(s_toast) - 1] = '\0';
  s_toast_s = s; s_toast_bg = bg; s_toast_fg = fg;
}
// Clear the motion window on every state transition so neither nudge can fire on
// the transition itself (the old code gave PAUSE only a 3 s grace and nagged
// "RESUME?" while the user was still walking the last metres to the bench).
static void nudge_reset_still(void) {   // entering TRACKING
  mring_clear(); s_still_credit = 0; s_pause_nudged = false;
}
static void nudge_reset_resume(void) {  // entering PAUSED
  mring_clear();
  s_paused_s = 0; s_resume_cool_s = 0; s_resume_nudges = 0;
  s_probe_wait_s = 0; s_probe_cool_s = 0;
}
// leaving the STOP?/FINISH? screen: the motion window was frozen while it was up, so
// clear it (but keep the nudge escalation counters — a decline still counts).
static void restore_prev_state(void) {
  mring_clear(); s_probe_wait_s = 0;
  if (s_prev_state == APP_TRACKING) {
    s_still_credit = 0; s_pause_nudged = false;
    s_active_s += s_confirm_s;     // the hike went on behind the prompt, and so does its clock
  }
  set_state(s_prev_state);
}
static void reset_session_vars(void) {
  s_dist_m = 0; s_gain_m = 0; s_elev_m = 0; s_active_s = 0; s_elapsed_s = 0;
  s_max_elev_m = -1000000; s_markers = 0; s_split_n = 0; s_gsplit_n = 0;
  s_have_fix = false; s_have_elev = false;
  s_secs_since_fix = 0; s_miles_buzzed = 0; s_gain100_buzzed = 0;
  s_secs_since_step = 999; s_session_steps = 0; s_accel_state = 0; s_accel_refract = 0;
  s_sunset_warned = false;
  s_back_m = -1; s_back_brg = -1; s_grade = -128; s_prof_n = 0;
  mring_clear();
  s_still_credit = 0; s_pause_nudged = false;
  s_paused_s = 0; s_resume_cool_s = 0; s_resume_nudges = 0;
  s_probe_wait_s = 0; s_probe_cool_s = 0;
  s_af_left = false; s_af_path = false; s_af_confirm = false; s_af_paused_prompt = false;
  s_af_score = 0; s_confirm_s = 0; s_af_cool_s = 0; s_af_gate = true;
  s_af_declined = false; s_af_depart_done = false;
  s_back_min = 999999; s_back_min_age_s = 0; s_secs_since_back = 999; s_acc_m = 0;
}
static void start_session(void) {
  reset_session_vars(); s_toast_s = 0;
  // Standing still, iOS sends no new fix after start — carry the pre-warm
  // readiness into the session so "GPS..." doesn't pop while GPS is fine.
  if (s_gps_ready) s_have_fix = true;
  s_steps_base = health_steps_now();
  s_cal_base = health_active_cal_now();
  accel_on(true);
  if (pulse_used()) hr_set(true);
  send_cmd(1); vibes_short_pulse(); set_state(APP_TRACKING); save_snap();
}
// pre-warm: while the start screen is up, the phone runs GPS + warm-up so START
// is instant. Fire-and-forget — the idle heartbeat in tick() repeats it anyway.
static void prewarm_cb(void *ctx) { if (s_state == APP_IDLE) send_cmd_fast(11); }
static void reset_to_idle(void) {
  accel_on(false); hr_set(false); clear_snap(); reset_session_vars();
  s_gps_ready = false; set_state(APP_IDLE);
  app_timer_register(3000, prewarm_cb, NULL);
}
static void finish_session(void) {
  s_upload_status = 0;
  send_cmd(4); build_summary(); vibes_double_pulse();
  window_stack_push(s_sum_window, true);
  // If the hike was already uploading itself along the way, finishing it should not need
  // one more button press. The export waits in line behind STOP.
  if (s_ckpt_min > 0) export_final();
  reset_to_idle();
}
static void resume_recovered(void) {
  send_cmd(5);
  s_have_fix = false; s_secs_since_fix = 0;
  s_secs_since_step = 999; s_accel_state = 0; s_accel_refract = 0;
  // steps/markers/splits/bases/sunset/auto-finish state came back from the snapshot
  nudge_reset_resume();   // recovery lands in PAUSED — give the resume nudge a grace
  accel_on(true);
  if (pulse_used()) hr_set(true);
  set_state(APP_PAUSED); save_snap();
}
static void try_recover(void) {
  if (persist_exists(PERSIST_ACTIVE) && persist_read_bool(PERSIST_ACTIVE)) {
    SessionSnap s;
    if (persist_read_data(PERSIST_SNAP, &s, sizeof(s)) == (int)sizeof(s)) {
      s_dist_m = s.dist_m; s_gain_m = s.gain_m; s_elev_m = s.elev_m;
      s_active_s = s.active_s; s_elapsed_s = s.elapsed_s; s_max_elev_m = s.max_elev_m;
      s_miles_buzzed = s.miles; s_gain100_buzzed = s.gain100; s_have_elev = s.have_elev;
      s_markers = s.markers; s_session_steps = s.session_steps;
      s_steps_base = s.steps_base; s_cal_base = s.cal_base;
      s_sunset_warned = (s.sunset_warned != 0);
      s_af_left = (s.af_left != 0); s_af_path = (s.af_path != 0);
      s_af_score = s.af_score; s_af_gate = (s.af_gate != 0); s_back_min = s.back_min;
      s_split_n = s.split_n; s_gsplit_n = s.gsplit_n;
      if (s_split_n  > MAX_SPLITS) s_split_n  = MAX_SPLITS;
      if (s_gsplit_n > MAX_SPLITS) s_gsplit_n = MAX_SPLITS;
      if (s_split_n > 0 &&
          persist_read_data(PERSIST_DSPL, s_split_s, s_split_n * sizeof(int)) != s_split_n * (int)sizeof(int))
        s_split_n = 0;
      if (s_gsplit_n > 0 &&
          persist_read_data(PERSIST_GSPL, s_gsplit_s, s_gsplit_n * sizeof(int)) != s_gsplit_n * (int)sizeof(int))
        s_gsplit_n = 0;
      set_state(APP_RECOVER);
    }
  }
}

// ---------- input ----------
static void sel(ClickRecognizerRef r, void *c) {
  switch (s_state) {
    case APP_IDLE:         start_session(); break;
    case APP_TRACKING:
      send_cmd(2); nudge_reset_resume(); set_state(APP_PAUSED);
      // green flash = "your press registered"; the yellow PAUSED banner takes over after
      set_toast_c("PAUSED", 2, GColorIslamicGreen, GColorWhite); update_ui();
      save_snap(); break;
    case APP_PAUSED:
      send_cmd(3); s_secs_since_fix = 0; nudge_reset_still(); set_state(APP_TRACKING);
      // TRACKING shows no banner of its own, so without this the screen would just go
      // blank and a resume would look like nothing happened
      set_toast_c("RESUMED", 2, GColorIslamicGreen, GColorWhite); update_ui();
      save_snap(); break;
    case APP_CONFIRM_STOP: s_af_confirm = false; finish_session(); break;
    case APP_RECOVER:      resume_recovered(); break;
  }
}
static void sel_long(ClickRecognizerRef r, void *c) {
  if (s_state == APP_TRACKING || s_state == APP_PAUSED) { s_prev_state = s_state; set_state(APP_CONFIRM_STOP); }
}
static void up(ClickRecognizerRef r, void *c) {
  if (s_state == APP_TRACKING || s_state == APP_PAUSED) {
    s_markers++; send_cmd(7);
    char b[24]; snprintf(b, sizeof(b), "Marker %d", s_markers);
    set_toast_c(b, 2, GColorIslamicGreen, GColorWhite); vibes_short_pulse(); update_ui();
  }
}
static void up_long(ClickRecognizerRef r, void *c) {   // save: checkpoint export mid-hike
  if (s_state == APP_TRACKING || s_state == APP_PAUSED) {
    send_cmd(9);                     // upload track-so-far; no browser, tracking continues
    set_toast_c("Exporting...", 4, GColorCobaltBlue, GColorWhite);
    vibes_short_pulse(); update_ui();
  }
}
static void down(ClickRecognizerRef r, void *c) {      // settings — also mid-session
  if (s_state == APP_IDLE || s_state == APP_TRACKING || s_state == APP_PAUSED)
    window_stack_push(s_set_window, true);
}
static void back(ClickRecognizerRef r, void *c) {
  switch (s_state) {
    case APP_IDLE:         window_stack_pop(true); break;
    case APP_TRACKING:
    case APP_PAUSED:       s_prev_state = s_state; set_state(APP_CONFIRM_STOP); break;
    case APP_CONFIRM_STOP:
      if (s_af_confirm) {   // declined a finish offer -> back off, don't re-ask at once
        s_af_confirm = false; s_af_declined = true;
        s_af_cool_s = AF_COOL_S; s_af_gate = false; s_af_score = 0;
      }
      restore_prev_state(); break;
    case APP_RECOVER:      reset_to_idle(); break;
  }
}
static void ccp(void *c) {
  window_single_click_subscribe(BUTTON_ID_SELECT, sel);
  window_long_click_subscribe(BUTTON_ID_SELECT, 0, sel_long, NULL);
  window_single_click_subscribe(BUTTON_ID_UP, up);
  window_long_click_subscribe(BUTTON_ID_UP, 0, up_long, NULL);
  window_single_click_subscribe(BUTTON_ID_DOWN, down);
  window_single_click_subscribe(BUTTON_ID_BACK, back);
}

// ---------- auto-complete evaluator ----------
static void af_prompt(bool paused_variant) {
  s_af_confirm = true; s_af_paused_prompt = paused_variant;
  s_prev_state = s_state;
  finish_countdown(); set_state(APP_CONFIRM_STOP);
}
// Sticky, INDEPENDENT latches. On the transition to armed, forget the proximity
// memory: at the start of every hike you are standing ON the trailhead, so a
// back_min of 0 from that moment would make "came home" true before you ever left.
static void af_latch(void) {
  bool was = s_af_left && s_af_path;
  if (s_back_m >= AF_LEFT_M || s_dist_m >= AF_FAR_PATH_M) s_af_left = true;
  if (s_dist_m >= AF_PATH_M) s_af_path = true;
  if (!was && s_af_left && s_af_path) {
    s_back_min = 999999; s_back_min_age_s = 0; s_af_score = 0;
  }
}
// Per-fix half: proximity scoring needs fresh data, so it runs on each trusted BACK_M.
static void af_on_fix(void) {
  if (!s_auto_finish || s_af_confirm || s_af_cool_s > 0 || s_back_m < 0) return;
  af_latch();
  if (!s_af_left || !s_af_path || !s_af_gate || s_state != APP_TRACKING) return;
  int radius = AF_HOME_M + (s_acc_m > 25 ? s_acc_m - 25 : 0);
  if (radius > AF_HOME_MAX) radius = AF_HOME_MAX;
  s_af_score += (s_back_m < radius) ? 2 : -1;          // leaky: tolerates 1 bad fix in 3
  if (s_af_score > AF_SCORE_CAP) s_af_score = AF_SCORE_CAP;
  if (s_af_score < 0) s_af_score = 0;
  if (s_af_score >= AF_SCORE_FIRE) { af_prompt(false); return; }   // (A) walked through
  // (C) came home, then clearly departed (e.g. drove off) — once per session, and
  // never after an explicit decline. Backstop for a pass too fast to score.
  if (!s_af_depart_done && !s_af_declined && s_back_min <= AF_DEPART_M &&
      s_back_min_age_s >= AF_DEPART_S && s_back_m > s_back_min + AF_DEPART_DELTA) {
    s_af_depart_done = true; af_prompt(false);
  }
}
// Per-second half: judges on LAST KNOWN values, so it still works after iOS stops
// sending fixes — which is exactly what happens when you arrive and stand still.
static void af_tick(void) {
  if (s_secs_since_back < 99999) s_secs_since_back++;
  if (s_back_min < 999999 && s_back_min_age_s < 99999) s_back_min_age_s++;
  if (s_af_cool_s > 0) s_af_cool_s--;
  if (!s_auto_finish || s_af_confirm || s_af_cool_s > 0) return;
  if (s_state != APP_TRACKING && s_state != APP_PAUSED) return;
  af_latch();
  if (!s_af_left || !s_af_path || !s_af_gate) return;
  bool stationary = (s_state == APP_PAUSED) ? (s_paused_s >= AF_STOP_STILL_S)
                                            : (s_still_credit >= AF_STOP_STILL_S);
  if (s_back_min <= AF_STOP_M && stationary && s_secs_since_back >= AF_BACK_STALE_S)
    af_prompt(s_state == APP_PAUSED);                  // (B) arrived and stopped
}

// The phone is silent during a pause and while GPS is lost, and the sun does not wait: count
// down here in between. Warn from here too, because a long break is when dusk creeps up.
static void sunset_tick(void) {
  if (s_sunset_min < 0) s_sunset_s = 0;
  else if (++s_sunset_s >= 60) { s_sunset_s = 0; s_sunset_min--; }       // 0 -> -1: it has set
  if (s_state != APP_TRACKING && s_state != APP_PAUSED) return;
  if (s_sunset_alert > 0 && !s_sunset_warned && s_sunset_min > 0 && s_sunset_min <= s_sunset_alert) {
    s_sunset_warned = true;
    char sb[24]; snprintf(sb, sizeof(sb), "SUNSET ~%dm", s_sunset_min);
    set_toast_c(sb, 6, GColorOrange, GColorWhite); sunset_alarm();
  }
}

// ---------- services ----------
static void tick(struct tm *t, TimeUnits u) {
  if (s_state == APP_TRACKING || s_state == APP_PAUSED || s_state == APP_CONFIRM_STOP) s_elapsed_s++;
  if (s_accel_on) mring_tick();          // rolling motion window (TRACKING + PAUSED)
  if (s_state == APP_TRACKING) {
    if (s_secs_since_step < 99999) s_secs_since_step++;   // reset by the pedometer on each step
    s_active_s++;
    s_secs_since_fix++;
    if (s_secs_since_msg < 99999) s_secs_since_msg++;
    if (s_alarm_s > 0 && s_have_fix && s_secs_since_fix >= s_alarm_s && is_moving()
        && ((s_secs_since_fix - s_alarm_s) % ALARM_REPEAT_S) == 0) lost_alarm();
    // TRUE silence while moving (no messages at all — not even FIX=0 warming
    // traffic): kick the phone to recycle its zombie subscription. An incoming
    // AppMessage can wake the Pebble app over Bluetooth.
    if (is_moving() && s_secs_since_msg >= 45 && s_secs_since_msg < 99999
        && (s_secs_since_msg % 45) == 0 && !out_has(12)) send_cmd(12);
    // stillness nudge: leaky credit over the rolling window. A fidget costs 3 s of
    // credit instead of destroying the whole minute (the old cumulative bug).
    if (still_now()) { if (s_still_credit < 600) s_still_credit++; }
    else {
      s_still_credit -= STILL_DRAIN;
      if (s_still_credit <= 0) { s_still_credit = 0; s_pause_nudged = false; }
    }
    if (s_pause_nudge > 0 && !s_pause_nudged && !s_af_confirm
        && s_still_credit >= s_pause_nudge * 60 && s_session_steps >= NUDGE_ARM_STEPS) {
      s_pause_nudged = true;
      set_toast_c("PAUSE?", 12, GColorChromeYellow, GColorBlack); vibes_double_pulse();
    }
  } else if (s_state == APP_PAUSED) {
    s_paused_s++;
    if (s_resume_cool_s > 0) s_resume_cool_s--;
    if (s_probe_cool_s > 0) s_probe_cool_s--;
    // resume nudge, stage 1: sustained gait (not a burst of arm motion), well after
    // the pause itself. Stage 2 is the phone's GPS displacement probe (CMD 13).
    if (s_probe_wait_s > 0 && --s_probe_wait_s == 0) {   // no answer (GPS dark) ->
      s_resume_nudges++;                                 // degrade: trust the gait
      s_resume_cool_s = RESUME_COOL2_S; mring_clear();
      set_toast_c("RESUME?", 12, GColorIslamicGreen, GColorWhite); vibes_double_pulse();
    } else if (s_pause_nudge > 0 && s_resume_cool_s == 0 && s_probe_cool_s == 0
               && s_probe_wait_s == 0 && s_paused_s >= RESUME_ARM_S
               && s_resume_nudges < RESUME_MAX && walking_now()) {
      s_probe_wait_s = PROBE_WAIT_S; send_cmd_fast(13);
    }
  }
  af_tick();
  if (s_state == APP_CONFIRM_STOP) {
    s_confirm_s++;
    if (s_af_confirm) {
      // Nag properly: no timeout, a buzz every 30 s. Only Select (stop), Back (refuse) or
      // actually leaving the trailhead takes this screen down.
      if (s_confirm_s % AF_REBUZZ_S == 0 && s_confirm_s / AF_REBUZZ_S <= AF_BUZZ_MAX)
        finish_countdown();
    } else if (s_confirm_s >= STOP_WAIT_S) {      // pressed by accident, or forgotten
      restore_prev_state(); vibes_short_pulse();
      set_toast_c("NOT STOPPED", 5, GColorChromeYellow, GColorBlack);
    }
  }
  if (s_toast_s > 0) s_toast_s--;
  sunset_tick();
  if (s_upload_status == 1 && ++s_upload_s >= UPLOAD_WAIT_S) {   // no answer is coming: allow a retry
    s_upload_status = 3; update_sum_status();
  }
  if (s_state == APP_IDLE) {
    s_idle_s++;
    if (s_gps_ready && ++s_ready_age_s > 60) s_gps_ready = false;   // READY decays if unconfirmed
    // heartbeat: (re)prewarm while waiting / re-confirm before READY can decay —
    // also revives everything if iOS silently restarted the phone-side JS
    if (s_idle_s >= 5 && (s_idle_s % (s_gps_ready ? 30 : 15)) == 0) send_cmd_fast(11);
  } else s_idle_s = 0;
  if ((s_state == APP_TRACKING || s_state == APP_PAUSED) && ++s_save_tick >= 5) { s_save_tick = 0; save_snap(); }
  update_ui();
}
static void batt(BatteryChargeState c) { s_batt_pct = c.charge_percent; layer_mark_dirty(s_batt); }

// ---------- window ----------
static TextLayer* mk(Layer *root, GRect f, const char *font, GTextAlignment al) {
  TextLayer *t = text_layer_create(f);
  text_layer_set_font(t, fonts_get_system_font(font));
  text_layer_set_text_alignment(t, al);
  text_layer_set_background_color(t, GColorClear);
  layer_add_child(root, text_layer_get_layer(t));
  return t;
}
static void window_load(Window *win) {
  Layer *root = window_get_root_layer(win);
  int w = layer_get_bounds(root).size.w;

  s_scene = layer_create(layer_get_bounds(root));      // start screen, visible on IDLE only
  layer_set_update_proc(s_scene, scene_proc); layer_add_child(root, s_scene);

  s_time = mk(root, GRect(2, 1, 62, 30), FONT_KEY_GOTHIC_28_BOLD, GTextAlignmentLeft);
  s_sat = layer_create(GRect(82, 1, 32, 30));
  layer_set_update_proc(s_sat, sat_proc); layer_add_child(root, s_sat);
  s_batt = layer_create(GRect(116, 1, w - 118, 30));
  layer_set_update_proc(s_batt, batt_proc); layer_add_child(root, s_batt);

  s_val_gain = mk(root, GRect(0, 34, w, 44), FONT_KEY_BITHAM_42_BOLD, GTextAlignmentCenter);
  s_val_dist = mk(root, GRect(0, 86, w, 44), FONT_KEY_BITHAM_42_BOLD, GTextAlignmentCenter);
  s_val_walk = mk(root, GRect(0, 138, w, 44), FONT_KEY_BITHAM_42_BOLD, GTextAlignmentCenter);

  s_bl = layer_create(GRect(2, 184, w / 2 - 4, 44));
  layer_set_update_proc(s_bl, bl_proc); layer_add_child(root, s_bl);
  s_br = layer_create(GRect(w / 2 + 2, 184, w / 2 - 4, 44));
  layer_set_update_proc(s_br, br_proc); layer_add_child(root, s_br);

  s_popup = layer_create(GRect(16, 82, w - 32, 50));
  layer_set_update_proc(s_popup, popup_proc); layer_add_child(root, s_popup);

  s_msg = mk(root, GRect(0, 56, w, 116), FONT_KEY_GOTHIC_24_BOLD, GTextAlignmentCenter);

  s_batt_pct = battery_state_service_peek().charge_percent;
  update_ui();
}
static void window_unload(Window *win) {
  text_layer_destroy(s_time);     text_layer_destroy(s_msg);
  text_layer_destroy(s_val_gain); text_layer_destroy(s_val_dist); text_layer_destroy(s_val_walk);
  layer_destroy(s_scene);
  layer_destroy(s_sat); layer_destroy(s_batt); layer_destroy(s_bl); layer_destroy(s_br); layer_destroy(s_popup);
}
static void init(void) {
  load_settings();
  s_window = window_create();
  window_set_window_handlers(s_window, (WindowHandlers){ .load = window_load, .unload = window_unload });
  window_set_click_config_provider(s_window, ccp);
  window_stack_push(s_window, true);

  s_sum_window = window_create();
  window_set_window_handlers(s_sum_window, (WindowHandlers){ .load = sum_load, .unload = sum_unload });
  s_set_window = window_create();
  window_set_window_handlers(s_set_window, (WindowHandlers){ .load = set_load, .unload = set_unload });

  tick_timer_service_subscribe(SECOND_UNIT, tick);
  battery_state_service_subscribe(batt);
  app_message_register_inbox_received(inbox);
  app_message_register_outbox_sent(outbox_sent);
  app_message_register_outbox_failed(outbox_failed);
  app_message_open(256, 128);   // out: up to six ints; in: the QR bitmap is the largest
  try_recover();
  if (s_state == APP_IDLE) app_timer_register(1500, prewarm_cb, NULL);   // JS boots ~<1 s
}
static void deinit(void) {
  if (s_link_layer)  { layer_destroy(s_link_layer);   s_link_layer = NULL; }
  if (s_link_window) { window_destroy(s_link_window); s_link_window = NULL; }
  accel_on(false);
  hr_set(false);
  if (s_flash_timer) app_timer_cancel(s_flash_timer);
  if (s_out_timer) app_timer_cancel(s_out_timer);
  tick_timer_service_unsubscribe();
  battery_state_service_unsubscribe();
  window_destroy(s_set_window);
  window_destroy(s_sum_window);
  window_destroy(s_window);
}
int main(void) { init(); app_event_loop(); deinit(); }
