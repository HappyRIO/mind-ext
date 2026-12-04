export const MODES = {
  AUTO: "auto",
  HALF: "half-auto",
  STEP: "step",
};

export const DEFAULT_MODE = MODES.STEP;

/** Annotation site workflows the extension can drive. */
export const TASK_TYPES = {
  /** sr_metareranker — Image A/B panels + selected_image radios */
  METARERANKER: "metareranker",
  /** sbs_editing_v3 — reference pane + Image 1/2 pick buttons */
  SBS_EDITING: "sbs_editing",
};

export const DEFAULT_TASK_TYPE = TASK_TYPES.METARERANKER;

export const TASK_TYPE_LABELS = {
  [TASK_TYPES.METARERANKER]: "Prompt A/B",
  [TASK_TYPES.SBS_EDITING]: "SBS response",
};

export const MAX_TASKS_PER_HIT = 20;

export const CONFIDENCE_LEVELS = [
  "Extra High",
  "High",
  "Medium",
  "Low",
  "Extra Low",
];

/** No fixed warmup — poll until prompt + images are ready. */
export const IMAGE_LOAD_MIN_MS = 0;
/** Hard cap while waiting for full load. */
export const IMAGE_LOAD_MAX_MS = 10 * 60 * 1000;
/** Check page/image load status every 10s. */
export const IMAGE_LOAD_POLL_MS = 10000;
export const PASTE_GAP_MS = 1200;

/** Appended at the end of every ChatGPT paste (task prompt + training feedback). */
export const CHATGPT_EVAL_SUFFIX =
  "(EVALUATION ONLY: Do NOT generate or edit any image. Read the official source instructions, compare Image 1 and Image 2 against the above prompt and references, and select the better candidate using the required evaluation format.)";
/** Idle wait after send before giving up (extended while Thinking/streaming). */
export const CHAT_REPLY_TIMEOUT_MS = 10 * 60 * 1000;
/** Absolute ceiling including long Thinking + streaming. */
export const CHAT_REPLY_HARD_TIMEOUT_MS = 15 * 60 * 1000;
/** How often to refresh expire timer from the annotation site. */
export const EXPIRE_POLL_MS = 5000;

export const MSG = {
  GET_STATE: "GET_STATE",
  SET_MODE: "SET_MODE",
  SET_TASK_TYPE: "SET_TASK_TYPE",
  SET_COMPLETED: "SET_COMPLETED",
  PROBE_STATUS: "PROBE_STATUS",
  START: "START",
  STOP: "STOP",
  CONFIRM: "CONFIRM",
  RETRY: "RETRY",
  STATE_CHANGED: "STATE_CHANGED",
  LOG: "LOG",
};
