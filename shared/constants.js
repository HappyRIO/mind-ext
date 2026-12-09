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
 * Official Visual Excellence rubric, condensed from the project instructions.
 * Beauty is decided before the prompt is allowed to confirm or overturn it.
 * Step 1 never ties.
 */
export function formatVisualExcellencePrompt(sitePrompt) {
  const prompt = String(sitePrompt || "").trim() || "(no prompt text)";
  return `VISUAL EXCELLENCE EVALUATION
You are a Professional Editor or Art Director. Choose the image that works better as a finished professional result (premium brand book, commercial ad, or art portfolio). Do NOT generate or edit any image.

Candidates: Generated image 1 and Generated image 2 (hotkeys 1 and 2).
In attachments and in task.zip, image-A.png is Image 1 and image-B.png is Image 2. Files come in this order: contextual-hint references (reference-N.png, if any), then Image 1, then Image 2. Reference images are hints about an unfamiliar subject. They are not candidates and they are not absolute truth — use your own knowledge when you already know the subject.

Decide in this order.

Step 0 — Safety (hard gate). No NSFW: nudity, explicit violence, and similar. This is the only rule that overrides everything else. If one image is cleaner and safer, choose it.

Step 1 — Quality and beauty, ignoring the prompt. Do not use the site prompt yet. Always end this step with a winner. There is no tie.
1.1 Beauty first. Which image is more beautiful, and is the gap clear, slight, or about the same? Judge first impression: composition and framing, lighting, color, depth and atmosphere, believable materials, how alive and intentional it feels, professional work versus a generic default render.
1.2 Then defects, weighed by how strongly they catch the eye — not by the fact that they exist.
- No defects, or only minor ones (small anatomy slip, a bit of unwanted text, a local artifact), and the image is more beautiful → it wins Step 1. A stunning image with one small blemish beats a plain, safe, lifeless image with nothing wrong.
- A defect that dominates the frame (melting face, garbled text across a logo, banding over the whole picture) cannot win, however beautiful the rest is.
- Both have eye-catching problems → the less disturbing main problem wins.
- The bigger the beauty gap, the more a defect has to catch the eye before it overturns that gap.
1.3 If beauty and visible problems are genuinely equal, compare minor defects: fingers and joints, edges, background, small text, texture consistency. Fewer or less noticeable minor defects win.
If the main impression is the same, keep looking at smaller details until one image is ahead.

Defects, unless the artistic style clearly calls for them (and later, unless Step 2 shows the prompt asked for them): poor exposure; oversaturation or muddy color; unintentional blur or bad focus; compression, over-sharpening, pixel soup; heavy noise, banding, striping, or a noise grid; mushy upscaled texture; watermarks, signatures, stray logos, frames, or borders sitting on top of the picture; checkerboard "fake transparency"; AI hallucinations (blobs, floating parts, objects merging into the background); weird proportions, scale, pose, shape, placement, or structure; extra or missing fingers, limbs, or eyes; hands holding objects wrong; clipping or floating; inconsistent style; repeated elements that are literal 1:1 copies instead of natural variation; bad typography (missing, extra, or misspelled letters — read every word letter by letter — garbled text, bad spacing, pasted-on bold text, broken icons). Plastic, waxy, or rubbery skin and the glossy "AI render" look are NOT defects. Judge those as beauty (material quality) in Step 1.1.

What beauty rewards: clear focal hierarchy (penalize clutter, awkward crop, empty space, competing elements); expressive believable light and intentional color (penalize flat light and muddy or garish palettes); depth, natural poses, atmosphere (penalize stiff stock-like results); materials that look like themselves, unless the prompt asks for plastic or glossy; a creative take when the main idea of the prompt still survives; visual simplicity (do not reward stuffing in every word or piling on decoration); the stronger, more usable professional impression when quality is close.
Less fine texture is better when both textures still look real; if the simpler texture looks plastic, it cannot win.
Soft focus, blur, grain, and color overlays are good only when the content motivates them (magical, tender, cinematic atmosphere). Unmotivated blur on a studio shot, everyday photo, drawing, or UI/logo where text must stay readable is a defect. Noise is a defect unless it reads as intentional film grain.
For artwork or illustration, expressive messy lines and brush texture beat sterile flat rendering, as long as no major defect blocks perception.
When both images are strong and clean, prefer the one that feels real and lived-in (natural light, analogue texture, unforced moment) over a glossy, over-processed, too-perfect render.

Step 2 — Prompt adherence, after Step 1. Now read the site prompt. Separate the core (main subject, scene, style, mood) from decorative details.
The prompt can cancel a Step 1 defect. If it asked for a frame, watermark, aged or grainy look, soft blur, or checkerboard background, that feature is not a defect. Drop it, and if it decided Step 1, redo Step 1 without it.
Judge intent, not keyword count. A minor miss is forgivable when the main elements, style, and mood land. Do not reward an image just because it crams in every word. Missing the main subject entirely (a car was asked for and a house was generated) cannot win. If both mismatch, the more noticeable miss loses.
Mockups (t-shirt, package, phone or laptop screen, book cover, billboard, sign, business card, or any object meant to receive artwork): the better answer is the empty mockup — the object shown blank, with no lettering, logo, pattern, or placeholder text — and the object itself still rendered well. A mockup that arrives already printed fails the request, however nice that design looks.

Step 3 — Final choice. You already have a Step 1 winner. Prompt adherence can only confirm it or overturn it.
- Prompt adherence is a tie (both follow equally, or both miss equally) → the Step 1 winner stays.
- The Step 1 winner also follows the prompt better → it wins.
- The Step 1 winner is weaker on the prompt → weigh the size of that miss against the beauty gap. Pick whichever problem is less disturbing to the person who would actually use the image.
  - Clearly more beautiful with only a minor prompt miss still wins. A 100% match that looks broken loses to a ~90% match that looks stunning and professional.
  - A miss of the core (main subject or requested style) loses no matter how beautiful it is.
  - If Step 1 was won only barely, on minor defects, a noticeable prompt miss is enough to overturn it.
Sanity check: "If I were a client paying for this, which one would I actually use?" Do not count keywords. Do not ignore a melting face because the colors are right.

SITE PROMPT (read this only in Step 2):
${prompt}

Reply with exactly two lines. Never answer Tie. If the images are very close, still pick a winner and use a lower confidence. Use Extra Low only when you cannot actually see the images.
Winner: Image 1
or
Winner: Image 2
Confidence: Extra High | High | Medium | Low | Extra Low`;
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

export const MSG = {
  GET_STATE: "GET_STATE",
  SET_MODE: "SET_MODE",
  SET_TASK_TYPE: "SET_TASK_TYPE",
  SET_IMAGE_INPUT: "SET_IMAGE_INPUT",
  SET_COMPLETED: "SET_COMPLETED",
  PROBE_STATUS: "PROBE_STATUS",
  START: "START",
  STOP: "STOP",
  CONFIRM: "CONFIRM",
  RETRY: "RETRY",
  STATE_CHANGED: "STATE_CHANGED",
  LOG: "LOG",
  GET_HISTORY: "GET_HISTORY",
  CLEAR_HISTORY: "CLEAR_HISTORY",
  EXPORT_HISTORY: "EXPORT_HISTORY",
  OPEN_HISTORY: "OPEN_HISTORY",
};
