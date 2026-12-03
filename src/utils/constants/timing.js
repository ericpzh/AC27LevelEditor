// ─── Newtonsoft.Json DateTime ticks ──────────────────────
export const NET_EPOCH_OFFSET = 621355968000000000n;
export const TICKS_PER_SECOND = 10000000n;
export const TICKS_PER_DAY = 86400n * TICKS_PER_SECOND;
export const FALLBACK_BASE_DATE_TICKS = 630822816000000000;
export const MINUTES_PER_DAY = 1440;

// Number-form equivalents (for non-BigInt code paths)
export const TICKS_PER_SECOND_NUM = 10000000;
export const TICKS_PER_DAY_NUM = 864000000000;

// ─── CACHE_VERSION — bump when cache.json schema changes ───
// 29: added the top-level `flags` bag (dismissed UI hints, e.g.
//     flags.liveryModHintDismissed from the post-save mod-enable prompt).
// 32: GATCARC4 storage version 3 support (rebuild stale pre-v3 airport caches).
// 33: v3 audio metadata (voice_catalog / radio_clip_durations / radio_channel_config) + audioSourceSignature.
// 34: multi-schema GATCARC4 v3 registry (ecf78707 / cdbc147d / ca34c2ab / 2bd31dff; rebuild stale airport caches).
export const CACHE_VERSION = 34;

// ─── Game timing / scenario ────────────────────────────────
// Flights are allowed up to SCENARIO_END_GRACE_MIN past scenario end.
export const SCENARIO_END_GRACE_MIN = 30;
export const SCENARIO_END_GRACE_SEC = SCENARIO_END_GRACE_MIN * 60;
// Runway-change transition grace: an arrival may still land on a runway that a
// runway-timeline change deactivated within this window of the landing time
// (aircraft already on final when the active set switched). Mirrored in the
// validator's inactive-arrival-runway rule.
export const RUNWAY_TRANSITION_GRACE_MIN = 10;
export const RUNWAY_TRANSITION_GRACE_SEC = RUNWAY_TRANSITION_GRACE_MIN * 60;
export const WARMUP_SEC = 780;             // 13-minute game warmup
export const GRACE_TTL = -60;              // max seconds-past-landing filter
export const DEMO_WINDOW_SEC = 1800;       // 30-minute demo window
export const DEMO_WINDOW_MIN = 30;
export const MIDNIGHT_CROSS_THRESHOLD_MIN = 360;  // 6AM in minutes
export const MIDNIGHT_CROSS_START_HOUR = 18;      // 6PM

// ─── UI timing ─────────────────────────────────────────────
export const TOAST_DURATION_MS = 2500;
export const TOAST_ERROR_DURATION_MS = 10000;

// ─── Default flight creation time offsets (minutes) ────────
export const FALLBACK_BASE_MINUTES = 360;   // 06:00
export const DEFAULT_TIME_OFFSET_MIN = 10;
export const DEFAULT_TAXI_MINUTES = 5;

// ─── Stand occupancy window (minutes) ──────────────────────
export const STAND_DEP_BEFORE_ESTIMATE_MIN = 20;
export const STAND_ARR_AFTER_ESTIMATE_MIN = 20;
export const STAND_LANDING_BEFORE_INBLOCK_MIN = 5;
export const STAND_OCCUPANCY_START_OFFSET_MIN = 30;
export const STAND_OCCUPANCY_END_OFFSET_MIN = 60;

// ─── Departure taxi estimate (seconds) ─────────────────────
// Per-airport override for estimated OffBlockTime→takeoff duration.
// Used to populate _departureTakeoffTime in checkpoint RuntimeEntities
// when TakeoffTime is 0 (the v4 default). Keyed by ICAO code.
// Medians measured from production saves (tests/_debug/compute_taxi_constants.js);
// airports without data fall through to default.
export const DEPARTURE_TAXI_SECONDS = {
  default: 400, // KDCA + future airports (no KDCA data — clean-start saves)
  ZSJN: 464,
  KJFK: 404,
};

// ─── Arrival taxi-in estimate (seconds) ────────────────────
// Per-airport override for estimated LandingTime→InBlockTime duration.
// Used to populate _arrivalInBlockTime in RuntimeEntities flight-plan entries
// when InBlockTime is 0 (the v4 default). Keyed by ICAO code.
// Medians measured from production saves (tests/_debug/compute_taxi_constants.js);
// airports without data fall through to default.
export const ARRIVAL_TAXI_SECONDS = {
  default: 400, // KDCA + future airports (no KDCA data — clean-start saves)
  ZSJN: 372,
  KJFK: 456,
};
