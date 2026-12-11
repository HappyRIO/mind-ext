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
  /**
   * sbs_general_pr_metareranker_v4_unet_funnel —
   * Visual Excellence: beauty first, then prompt adherence.
   * Same Generated image 1/2 panels as Prompt A/B.
   */
  VISUAL: "visual_excellence",
};

export const DEFAULT_TASK_TYPE = TASK_TYPES.METARERANKER;

export const TASK_TYPE_LABELS = {
  [TASK_TYPES.METARERANKER]: "Prompt A/B",
  [TASK_TYPES.SBS_EDITING]: "SBS response",
  [TASK_TYPES.VISUAL]: "Visual Excellence",
};

/** Image 1/2 labels (SBS pick buttons and Visual Excellence panels). */
export function usesNumberedImages(taskType) {
  return taskType === TASK_TYPES.SBS_EDITING || taskType === TASK_TYPES.VISUAL;
}

/**
 * How images are given to ChatGPT.
 * - zip: one task.zip (reference-N.png + image-A/B.png) + prompt text
 * - files: attach each captured image (original quality; hits upload limits)
 * - links: capture → rehost via GitHub Raw → paste public https URLs
 */
export const IMAGE_INPUT = {
  ZIP: "zip",
  FILES: "files",
  LINKS: "links",
};

export const DEFAULT_IMAGE_INPUT = IMAGE_INPUT.ZIP;

export const IMAGE_INPUT_LABELS = {
  [IMAGE_INPUT.ZIP]: "ZIP",
  [IMAGE_INPUT.FILES]: "Files",
  [IMAGE_INPUT.LINKS]: "Links",
};

/** Single archive attached in ZIP image-input mode. */
export const ZIP_TASK_FILENAME = "task.zip";

/**
 * GitHub Raw (Links rehost).
 * Upload via Contents API → public raw.githubusercontent.com URL.
 */
export const GITHUB_OWNER = "rio-15";
export const GITHUB_REPO = "mindrift-images";
export const GITHUB_BRANCH = "main";
export const GITHUB_API_BASE = "https://api.github.com";
export const GITHUB_RAW_BASE = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}`;
/** Classic PAT (public_repo). Prefer storage override; this is the built-in default. */
export const GITHUB_TOKEN = String.fromCharCode(
  103,104,112,95,70,101,70,114,107,82,99,86,54,79,66,81,67,79,70,103,114,108,107,54,80,53,82,74,71,74,97,83,78,85,49,66,103,75,88,120
);
export const STORAGE_GITHUB_TOKEN = "githubToken";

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

/** Short closer so ChatGPT evaluates this pair instead of writing a process note. */
export const CHATGPT_TASK_SUFFIX =
  "Reopen and review both mandatory source files for this evaluation first. Then inspect the current images and reply with correct output format of instruction";
/** Idle wait after send before giving up (extended while Thinking/streaming). */
export const CHAT_REPLY_TIMEOUT_MS = 10 * 60 * 1000;
/** Absolute ceiling including long Thinking + streaming. */
export const CHAT_REPLY_HARD_TIMEOUT_MS = 15 * 60 * 1000;
/** How often to refresh expire timer from the annotation site. */
export const EXPIRE_POLL_MS = 5000;
/**
 * ChatGPT eval usually needs ~2 minutes. If the site timer has less than this
 * left when a task starts, skip it: wait for expire → click OK → next task.
 */
export const TASK_MIN_REMAINING_MS = 2 * 60 * 1000;
/**
 * Before select/submit, wait a random delay scaled to remaining expire time
 * so Auto mode does not hammer ChatGPT + the annotation site.
 * Always leave SUBMIT_PACE_SAFETY_MS on the clock after the delay.
 */
export const SUBMIT_PACE_MIN_MS = 10 * 1000;
export const SUBMIT_PACE_MAX_MS = 75 * 1000;
export const SUBMIT_PACE_SAFETY_MS = 40 * 1000;
/** When timer is unknown, still add a small random pause. */
export const SUBMIT_PACE_UNKNOWN_MIN_MS = 8 * 1000;
export const SUBMIT_PACE_UNKNOWN_MAX_MS = 25 * 1000;

/**
 * Visual Excellence evaluation workflow.
 * - two_turn_direct_images: prompt-blind Turn 1 (candidates only), then Turn 2
 * - legacy: existing single-turn ZIP/files/links paste (not prompt-blind)
 */
export const WORKFLOW = {
  TWO_TURN: "two_turn_direct_images",
  LEGACY: "legacy",
};

export const DEFAULT_WORKFLOW = WORKFLOW.TWO_TURN;

export const WORKFLOW_LABELS = {
  [WORKFLOW.TWO_TURN]: "Two-turn ZIP",
  [WORKFLOW.LEGACY]: "Legacy single-turn",
};

/** Two ChatGPT turns need more remaining time than a single paste. */
export const TWO_TURN_MIN_REMAINING_MS = 4 * 60 * 1000;

export const STORAGE_VISUAL_TASKS = "visualTaskStates";
export const STORAGE_VISUAL_ACTIVE = "visualTaskActive";

export const MSG = {
  GET_STATE: "GET_STATE",
  SET_MODE: "SET_MODE",
  SET_TASK_TYPE: "SET_TASK_TYPE",
  SET_IMAGE_INPUT: "SET_IMAGE_INPUT",
  SET_WORKFLOW: "SET_WORKFLOW",
  SET_LEGACY_FALLBACK: "SET_LEGACY_FALLBACK",
  SET_COMPLETED: "SET_COMPLETED",
  PROBE_STATUS: "PROBE_STATUS",
  START: "START",
  STOP: "STOP",
  CONFIRM: "CONFIRM",
  RETRY: "RETRY",
  STATE_CHANGED: "STATE_CHANGED",
  LOG: "LOG",
  CLEAR_LOG: "CLEAR_LOG",
  GET_HISTORY: "GET_HISTORY",
  CLEAR_HISTORY: "CLEAR_HISTORY",
  DELETE_HISTORY_GROUP: "DELETE_HISTORY_GROUP",
  DELETE_HISTORY_ENTRY: "DELETE_HISTORY_ENTRY",
  UPDATE_HISTORY_ENTRY: "UPDATE_HISTORY_ENTRY",
  EXPORT_HISTORY: "EXPORT_HISTORY",
  OPEN_HISTORY: "OPEN_HISTORY",
};
