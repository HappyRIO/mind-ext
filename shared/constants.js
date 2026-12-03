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

export const IMAGE_LOAD_MIN_MS = 10000;
export const IMAGE_LOAD_MAX_MS = 30000;
export const PASTE_GAP_MS = 900;
export const CHAT_REPLY_TIMEOUT_MS = 180000;
export const EXPIRE_POLL_MS = 5000;

export const MSG = {
  GET_STATE: "GET_STATE",
  SET_MODE: "SET_MODE",
  START: "START",
  STOP: "STOP",
  CONFIRM: "CONFIRM",
  RETRY: "RETRY",
  STATE_CHANGED: "STATE_CHANGED",
  LOG: "LOG",
};
