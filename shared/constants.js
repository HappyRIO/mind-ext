export const MODES = {
  AUTO: "auto",
  HALF: "half-auto",
  STEP: "step",
};

export const DEFAULT_MODE = MODES.STEP;

export const MAX_TASKS_PER_HIT = 20;

export const CONFIDENCE_LEVELS = [
  "Extra High",
  "High",
  "Medium",
  "Low",
  "Extra Low",
];

/** Initial wait before first readiness check (generated images load slowly). */
export const IMAGE_LOAD_MIN_MS = 30000;
/** Keep polling after the initial wait until loaded (or this hard cap). */
export const IMAGE_LOAD_MAX_MS = 10 * 60 * 1000;
/** Poll interval while waiting for full image load (1–10s). */
export const IMAGE_LOAD_POLL_MIN_MS = 1000;
export const IMAGE_LOAD_POLL_MAX_MS = 10000;
export const PASTE_GAP_MS = 1200;
/** Idle wait after send before giving up (extended while Thinking/streaming). */
export const CHAT_REPLY_TIMEOUT_MS = 10 * 60 * 1000;
/** Absolute ceiling including long Thinking + streaming. */
export const CHAT_REPLY_HARD_TIMEOUT_MS = 15 * 60 * 1000;
export const EXPIRE_POLL_MS = 5000;

export const MSG = {
  GET_STATE: "GET_STATE",
  SET_MODE: "SET_MODE",
  SET_COMPLETED: "SET_COMPLETED",
  PROBE_STATUS: "PROBE_STATUS",
  START: "START",
  STOP: "STOP",
  CONFIRM: "CONFIRM",
  RETRY: "RETRY",
  STATE_CHANGED: "STATE_CHANGED",
  LOG: "LOG",
};
