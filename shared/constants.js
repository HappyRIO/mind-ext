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

/**
 * How images are given to ChatGPT.
 * - files: attach captured image bytes (original quality; hits upload limits)
 * - links: capture → rehost on ImgBB → paste public https URLs (avoids ChatGPT upload caps)
 */
export const IMAGE_INPUT = {
  FILES: "files",
  LINKS: "links",
};

export const DEFAULT_IMAGE_INPUT = IMAGE_INPUT.FILES;

export const IMAGE_INPUT_LABELS = {
  [IMAGE_INPUT.FILES]: "Files",
  [IMAGE_INPUT.LINKS]: "Links (ImgBB)",
};

/** Free ImgBB upload API — https://api.imgbb.com/ */
export const IMGBB_UPLOAD_URL = "https://api.imgbb.com/1/upload";
/** Hardcoded ImgBB API key for Links rehost. */
export const IMGBB_API_KEY = "7cd57ba4c7bd120850dc0d745a7d612b";
/** Default public link lifetime (6 hours). */
export const DEFAULT_IMGBB_EXPIRATION_SEC = 6 * 60 * 60;
export const IMGBB_EXPIRATION_OPTIONS = [
  { value: 3600, label: "1 hour" },
  { value: 21600, label: "6 hours" },
  { value: 86400, label: "24 hours" },
  { value: 604800, label: "7 days" },
];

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
/** Pause between sequential ChatGPT image attaches (upload settle). */
export const PASTE_GAP_MS = 2200;
/** Retries per image when ChatGPT does not show a new attachment chip. */
export const ATTACH_MAX_ATTEMPTS = 3;

/**
 * Compress only when a single tabs.sendMessage would risk Chrome's 64MiB cap.
 * Prefer original pixels for evaluation quality.
 */
export const IMAGE_COMPRESS_MAX_EDGE = 2048;
export const IMAGE_COMPRESS_JPEG_QUALITY = 0.92;
/** Base64 char budget per message (~40MiB leaves headroom under 64MiB). */
export const IMAGE_MAX_BASE64_CHARS = 40 * 1024 * 1024;

/** Appended at the end of ChatGPT pastes in SBS response mode only. */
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
  SET_IMAGE_INPUT: "SET_IMAGE_INPUT",
  SET_IMGBB_SETTINGS: "SET_IMGBB_SETTINGS",
  SET_COMPLETED: "SET_COMPLETED",
  PROBE_STATUS: "PROBE_STATUS",
  START: "START",
  STOP: "STOP",
  CONFIRM: "CONFIRM",
  RETRY: "RETRY",
  STATE_CHANGED: "STATE_CHANGED",
  LOG: "LOG",
};
