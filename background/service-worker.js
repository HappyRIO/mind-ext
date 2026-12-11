import {
  MODES,
  DEFAULT_MODE,
  TASK_TYPES,
  DEFAULT_TASK_TYPE,
  TASK_TYPE_LABELS,
  usesNumberedImages,
  IMAGE_INPUT,
  DEFAULT_IMAGE_INPUT,
  IMAGE_INPUT_LABELS,
  WORKFLOW,
  DEFAULT_WORKFLOW,
  WORKFLOW_LABELS,
  STORAGE_VISUAL_TASKS,
  STORAGE_VISUAL_ACTIVE,
  TWO_TURN_MIN_REMAINING_MS,
  GITHUB_OWNER,
  GITHUB_REPO,
  GITHUB_BRANCH,
  GITHUB_API_BASE,
  GITHUB_RAW_BASE,
  GITHUB_TOKEN,
  STORAGE_GITHUB_TOKEN,
  ZIP_TASK_FILENAME,
  MAX_TASKS_PER_HIT,
  IMAGE_LOAD_MIN_MS,
  IMAGE_LOAD_MAX_MS,
  IMAGE_LOAD_POLL_MS,
  PASTE_GAP_MS,
  ATTACH_MAX_ATTEMPTS,
  CHATGPT_EVAL_SUFFIX,
  CHATGPT_TASK_SUFFIX,
  IMAGE_COMPRESS_MAX_EDGE,
  IMAGE_COMPRESS_JPEG_QUALITY,
  IMAGE_MAX_BASE64_CHARS,
  CHAT_REPLY_TIMEOUT_MS,
  CHAT_REPLY_HARD_TIMEOUT_MS,
  EXPIRE_POLL_MS,
  TASK_MIN_REMAINING_MS,
  SUBMIT_PACE_MIN_MS,
  SUBMIT_PACE_MAX_MS,
  SUBMIT_PACE_SAFETY_MS,
  SUBMIT_PACE_UNKNOWN_MIN_MS,
  SUBMIT_PACE_UNKNOWN_MAX_MS,
  MSG,
} from "../shared/constants.js";
import { parseEvaluationReply, isExtraLow, isTie } from "../shared/parse.js";
import { base64ToBytes, bytesToBase64, buildZipStore } from "../shared/zip.js";
import {
  STORAGE_HISTORY,
  HISTORY_MAX_ENTRIES,
  makeHistoryEntry,
  upsertHistoryEntry,
  updateHistoryEntryById,
  groupHistoryByStage,
  buildStageCsv,
  stageCsvFilename,
  formatTaskLabel,
  normalizePrompt,
} from "../shared/history.js";
import { runTwoTurnEvaluation, shouldFallbackToLegacy } from "../shared/visual-workflow.js";
import { withTaskNumber } from "../shared/visual-messages.js";
import { buildTaskFingerprint } from "../shared/visual-fingerprint.js";
import { base64ToBytes as visualBase64ToBytes } from "../shared/visual-bytes.js";
import { TASK_STATES } from "../shared/visual-state.js";
import {
  resolveStage,
  isAggregateExamResult,
  isRepeatedBanner,
  rememberBanner,
  recordDecision,
  classifyPostSubmit,
} from "../shared/visual-feedback.js";
import { sha256Hex } from "../shared/visual-bytes.js";

const state = {
  mode: DEFAULT_MODE,
  taskType: DEFAULT_TASK_TYPE,
  imageInput: DEFAULT_IMAGE_INPUT,
  workflow: DEFAULT_WORKFLOW,
  allowLegacyFallback: true,
  lastVisualTaskNumber: "",
  githubToken: "",
  running: false,
  phase: "idle",
  status: "Idle",
  taskIndex: 0,
  maxTasks: MAX_TASKS_PER_HIT,
  logs: [],
  lastExtract: null,
  activeVisualTask: null,
  lastReply: null,
  lastParse: null,
  pendingConfirm: null,
  annotationTabId: null,
  chatgptTabId: null,
  stopRequested: false,
  parseAttempts: 0,
  pageStatus: null,
  /** Last known annotation batch stage for history: Training | Exam | Live */
  batchStage: "Live",
};

try {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
} catch {
  // sidePanel API unavailable
}

let confirmWaiters = [];

function emit() {
  chrome.runtime.sendMessage({ type: MSG.STATE_CHANGED, state: publicState() }).catch(() => {});
}

function publicState() {
  return {
    mode: state.mode,
    taskType: state.taskType,
    taskTypeLabel: TASK_TYPE_LABELS[state.taskType] || state.taskType,
    imageInput: state.imageInput,
    imageInputLabel: IMAGE_INPUT_LABELS[state.imageInput] || state.imageInput,
    workflow: state.workflow,
    workflowLabel: WORKFLOW_LABELS[state.workflow] || state.workflow,
    allowLegacyFallback: state.allowLegacyFallback !== false,
    running: state.running,
    phase: state.phase,
    status: state.status,
    taskIndex: state.taskIndex,
    maxTasks: state.maxTasks || MAX_TASKS_PER_HIT,
    // Full buffer for Copy; UI still renders the latest slice
    logs: state.logs.slice(),
    lastParse: state.lastParse,
    lastReplyPreview: state.lastReply ? state.lastReply.slice(0, 500) : null,
    pendingConfirm: state.pendingConfirm,
    annotationTabId: state.annotationTabId,
    chatgptTabId: state.chatgptTabId,
    pageStatus: state.pageStatus,
  };
}

/** Display label for Image A/B vs Image 1/2 depending on task type. */
function choiceLabel(choice) {
  if (choice === "TIE" || choice === "Tie") return "Tie";
  const numbered = usesNumberedImages(state.taskType);
  if (choice === "A") return numbered ? "Image 1" : "Image A";
  if (choice === "B") return numbered ? "Image 2" : "Image B";
  return `Image ${choice}`;
}

function maxTasksCap() {
  return state.maxTasks || MAX_TASKS_PER_HIT;
}

/**
 * Task-specific instructions pasted with the site prompt.
 * ChatGPT project chat holds the evaluation rules.
 * SBS response keeps the short evaluation-only suffix.
 * Every paste ends with a short reminder to evaluate this pair only.
 */
function withEvalSuffix(prompt) {
  let base = String(prompt || "").trim();
  if (state.taskType === TASK_TYPES.SBS_EDITING) {
    if (!base) base = CHATGPT_EVAL_SUFFIX;
    else if (!/EVALUATION ONLY:/i.test(base)) base = `${base}\n\n${CHATGPT_EVAL_SUFFIX}`;
  }
  if (/Reopen and review both mandatory source files for this evaluation first/i.test(base)) return base;
  if (!base) return CHATGPT_TASK_SUFFIX;
  return `${base}\n\n${CHATGPT_TASK_SUFFIX}`;
}

function syncMaxTasksFromProgress(progress) {
  // Only adopt overall batch totals from the website
  // (HIT 20 / training 40 / exam 30). Ignore stage-local "task X of Y".
  if (!progress?.useAsMaxTasks) return;
  if (!Number.isFinite(progress.total) || progress.total <= 0) return;
  const next = Math.max(1, Math.floor(progress.total));
  if (next !== state.maxTasks) {
    state.maxTasks = next;
    const phase = progress.phase || progress.source || "page";
    log(`Batch size set to ${state.maxTasks} from website (${phase})`);
  }
}

function log(message, level = "info") {
  const entry = { t: Date.now(), level, message };
  state.logs.push(entry);
  if (state.logs.length > 200) state.logs.shift();
  chrome.runtime.sendMessage({ type: MSG.LOG, entry }).catch(() => {});
  emit();
}

/**
 * Which tab to show for each phase while running:
 * website for waiting / reading the task / selecting / submitting,
 * ChatGPT for pasting / sending / waiting for and reviewing the reply.
 * Showing the working tab also stops Chrome throttling it in the background.
 */
const ANNOTATION_PHASES = new Set([
  "prepare",
  "prepare_expire",
  "prepare_reload",
  "task",
  "wait_images",
  "extract",
  "fetch_images",
  "skip_expire",
  "skip_short_timer",
  "stale_recover",
  "pace",
  "select",
  "confirm_select",
  "confirm_submit",
  "submit",
  "next",
]);
const CHATGPT_PHASES = new Set([
  "paste",
  "confirm_paste",
  "send",
  "wait_reply",
  "confirm_retry_parse",
  "confirm_answer",
]);

let lastShownTabId = null;
let showTabChain = Promise.resolve();

function tabIdForPhase(phase) {
  if (ANNOTATION_PHASES.has(phase)) return state.annotationTabId;
  if (CHATGPT_PHASES.has(phase)) return state.chatgptTabId;
  return null;
}

async function showTab(tabId) {
  if (!tabId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) await chrome.tabs.update(tabId, { active: true });
    const win = await chrome.windows.get(tab.windowId);
    if (win?.state === "minimized") {
      await chrome.windows.update(tab.windowId, { state: "normal" });
    }
    if (lastShownTabId !== tabId) {
      lastShownTabId = tabId;
      // Let the page become visible and un-throttled before we drive it.
      await sleep(300);
    }
  } catch {
    // Tab closed / window gone — the next step will report it.
  }
}

/** Switch to the tab for this phase; awaitable, switches never overlap. */
function showTabForPhase(phase = state.phase) {
  const tabId = state.running ? tabIdForPhase(phase) : null;
  if (!tabId) return showTabChain;
  showTabChain = showTabChain.then(() => showTab(tabId));
  return showTabChain;
}

function setPhase(phase, status) {
  state.phase = phase;
  if (status) state.status = status;
  emit();
  showTabForPhase(phase);
}

function sleep(ms) {
  // Abortable: Stop must interrupt long waits (paste gaps, expire polls, etc.).
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (state.stopRequested) {
        reject(new Error("Stopped by user"));
        return;
      }
      const left = ms - (Date.now() - start);
      if (left <= 0) {
        resolve();
        return;
      }
      setTimeout(tick, Math.min(250, left));
    };
    tick();
  });
}

/** Race a promise against Stop so we don't sit on a 90s tab message after Stop. */
function withStop(promise, label = "Stopped by user") {
  return new Promise((resolve, reject) => {
    let settled = false;
    const iv = setInterval(() => {
      if (!state.stopRequested || settled) return;
      settled = true;
      clearInterval(iv);
      reject(new Error(label));
    }, 200);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearInterval(iv);
        if (state.stopRequested) reject(new Error(label));
        else resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearInterval(iv);
        reject(err);
      }
    );
  });
}

async function loadPersisted() {
  const data = await chrome.storage.local.get([
    "mode",
    "taskType",
    "imageInput",
    "workflow",
    "allowLegacyFallback",
    STORAGE_GITHUB_TOKEN,
  ]);
  if (data.mode && Object.values(MODES).includes(data.mode)) {
    state.mode = data.mode;
  }
  if (data.taskType && Object.values(TASK_TYPES).includes(data.taskType)) {
    state.taskType = data.taskType;
  }
  if (data.imageInput && Object.values(IMAGE_INPUT).includes(data.imageInput)) {
    state.imageInput = data.imageInput;
  }
  if (data.workflow && Object.values(WORKFLOW).includes(data.workflow)) {
    state.workflow = data.workflow;
  }
  if (typeof data.allowLegacyFallback === "boolean") {
    state.allowLegacyFallback = data.allowLegacyFallback;
  }
  state.githubToken = String(
    data[STORAGE_GITHUB_TOKEN] || GITHUB_TOKEN || ""
  ).trim();
}

async function ensureOffscreen() {
  try {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
    });
    if (existing?.length) return;
  } catch {
    // getContexts may be unavailable on older Chrome — try create anyway
  }

  try {
    await chrome.offscreen.createDocument({
      url: "background/offscreen.html",
      reasons: ["DOM_SCRAPING"],
      justification: "Keep annotation workflow alive across long ChatGPT waits",
    });
  } catch (err) {
    // Already exists or unsupported
    if (!String(err?.message || err).includes("Only a single offscreen")) {
      log(`Offscreen note: ${err?.message || err}`, "warn");
    }
  }
}

/**
 * Half/Step confirm with expire awareness: if the site task dies while the
 * user is confirming, resolve as "stale" so we never submit a discarded answer.
 */
function waitForConfirm(kind, detail, { annId = null, expectedFingerprint = null } = {}) {
  state.pendingConfirm = { kind, detail, at: Date.now() };
  emit();
  return new Promise((resolve) => {
    const waiter = { kind, resolve, done: false };
    confirmWaiters.push(waiter);

    if (!annId) return;

    const poll = async () => {
      while (!waiter.done && state.pendingConfirm) {
        try {
          const page = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
            retries: 1,
            timeoutMs: 4000,
            injectTimeoutMs: 4000,
          });
          if (page?.expired || page?.modalVisible) {
            log(`Task expired during ${kind} confirm — cancelling confirm`, "warn");
            resolveConfirm("stale");
            return;
          }
          if (
            expectedFingerprint &&
            page?.fingerprint &&
            page.fingerprint !== expectedFingerprint
          ) {
            log(`Task changed during ${kind} confirm — cancelling confirm`, "warn");
            resolveConfirm("stale");
            return;
          }
        } catch {
          // ignore probe errors while confirming
        }
        await sleep(2000);
      }
    };
    poll().catch(() => {});
  });
}

function resolveConfirm(action) {
  const waiters = confirmWaiters;
  confirmWaiters = [];
  state.pendingConfirm = null;
  emit();
  for (const w of waiters) {
    w.done = true;
    w.resolve(action);
  }
}

function withTimeout(promise, ms, label = "timeout") {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function waitTabComplete(tabId, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.status === "complete" && tab?.url && !tab.discarded) return tab;
    await sleep(300);
  }
  return chrome.tabs.get(tabId);
}

/** Keep tab eligible for scripting without stealing focus or reloading. */
async function wakeTab(tabId) {
  let tab = await chrome.tabs.get(tabId);
  // Only reload when Chrome already discarded the tab (page is gone from memory).
  if (tab.discarded) {
    log(`Tab ${tabId} was discarded by Chrome — reloading…`, "warn");
    await chrome.tabs.reload(tabId);
    tab = await waitTabComplete(tabId, 45000);
    await sleep(1200);
    return tab;
  }
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    // ignore
  }
  if (tab.status !== "complete") {
    tab = await waitTabComplete(tabId, 30000);
  }
  return tab;
}

async function injectContentScript(tabId, files, injectTimeoutMs) {
  await withTimeout(
    chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files,
      injectImmediately: true,
    }),
    injectTimeoutMs,
    `script inject timeout (${files[0]})`
  );
}

/**
 * Make sure ChatGPT content script can receive messages.
 * Never auto-refresh a live chatgpt tab — user keeps it open.
 * After an extension reload, Chrome drops old content-script listeners; we try
 * reinject once, then ask for a manual refresh if that fails.
 */
async function ensureChatgptReady(tabId) {
  const ping = async (ms, label) =>
    withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "CHATGPT_PING" }),
      ms,
      label
    );

  try {
    const res = await ping(2500, "chatgpt ping timeout");
    if (res?.ok) return res;
  } catch {
    // need inject
  }

  setPhase(state.phase || "paste", "Connecting to ChatGPT…");
  const tab = await wakeTab(tabId);

  try {
    await injectContentScript(tabId, ["content/chatgpt.js"], 12000);
    return await ping(5000, "chatgpt ping after inject timeout");
  } catch (err) {
    log(
      `ChatGPT inject in background failed (${err?.message || err}; frozen=${Boolean(tab?.frozen)} status=${tab?.status}) — bringing tab to front once…`,
      "warn"
    );
  }

  // Chrome freezes hidden tabs; executeScript then hangs until the page runs
  // again. Showing the tab unfreezes it. No reload — chat state is kept.
  let previousTabId = null;
  try {
    const [prev] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    if (prev && prev.id !== tabId) previousTabId = prev.id;
    await chrome.tabs.update(tabId, { active: true });
    await sleep(800);
    await injectContentScript(tabId, ["content/chatgpt.js"], 15000);
    const res = await ping(5000, "chatgpt ping after foreground inject timeout");
    log("ChatGPT content script connected after bringing tab to front");
    return res;
  } catch (err) {
    throw new Error(
      `ChatGPT content script not reachable (${err?.message || err}). ` +
        "Manually refresh the chatgpt.com tab once, then Start again."
    );
  } finally {
    // During ChatGPT phases the ChatGPT tab should stay in front.
    if (previousTabId != null && !CHATGPT_PHASES.has(state.phase)) {
      chrome.tabs.update(previousTabId, { active: true }).catch(() => {});
    }
  }
}

/** After install/reload, old content scripts are orphaned: re-attach to open ChatGPT tabs. */
async function reinjectChatgptTabs() {
  const tabs = await chrome.tabs.query({
    url: ["https://chatgpt.com/*", "https://chat.openai.com/*"],
  });
  await Promise.all(
    tabs
      .filter((t) => !t.discarded)
      .map((t) =>
        injectContentScript(t.id, ["content/chatgpt.js"], 8000).catch((err) =>
          log(`Re-inject into ChatGPT tab ${t.id} skipped: ${err?.message || err}`, "warn")
        )
      )
  );
}

chrome.runtime.onInstalled.addListener(() => {
  reinjectChatgptTabs().catch(() => {});
});

async function sendToTab(tabId, type, payload, options = {}) {
  const isChatgpt = type.startsWith("CHATGPT_");
  const {
    retries = isChatgpt ? 4 : 8,
    retryDelayMs = isChatgpt ? 1200 : 750,
    timeoutMs = isChatgpt ? 20000 : 8000,
    injectTimeoutMs = isChatgpt ? 20000 : 4000,
    inject = true,
    ignoreStop = false,
  } = options;

  if (!ignoreStop) assertRunning();

  const files = isChatgpt ? ["content/chatgpt.js"] : ["content/annotation.js"];

  const attemptOnce = async (doInject) => {
    if (!ignoreStop) assertRunning();
    if (doInject) {
      if (isChatgpt) await wakeTab(tabId);
      // executeScript can hang forever on some ChatGPT tabs — always bound it
      await injectContentScript(tabId, files, injectTimeoutMs);
    }
    const msg = withTimeout(
      chrome.tabs.sendMessage(tabId, { type, payload }),
      timeoutMs,
      `tab message timeout (${type})`
    );
    return ignoreStop ? msg : withStop(msg);
  };

  try {
    return await attemptOnce(false);
  } catch (err) {
    if (state.stopRequested && !ignoreStop) throw new Error("Stopped by user");
    if (!inject) throw err;
    if (isChatgpt) {
      // One structured recovery instead of 8×4s inject storms
      try {
        if (!ignoreStop) assertRunning();
        await ensureChatgptReady(tabId);
        return await attemptOnce(false);
      } catch (readyErr) {
        if (state.stopRequested && !ignoreStop) throw new Error("Stopped by user");
        log(`ChatGPT ready failed: ${readyErr?.message || readyErr}`, "warn");
      }
    }
    let lastErr = err;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        if (!ignoreStop) assertRunning();
        return await attemptOnce(true);
      } catch (e) {
        lastErr = e;
        if (state.stopRequested && !ignoreStop) throw new Error("Stopped by user");
        await sleep(retryDelayMs);
      }
    }
    throw lastErr;
  }
}

/** Fast ping used while discovering tabs — no long retry storms. */
async function pingTab(tabId, type, timeoutMs = 2000) {
  const isChatgpt = type.startsWith("CHATGPT_");
  return sendToTab(tabId, type, undefined, {
    retries: 1,
    retryDelayMs: 150,
    timeoutMs,
    injectTimeoutMs: isChatgpt ? 8000 : 2500,
    inject: true,
  });
}

function isLiveTaskTimer(timer = {}) {
  const text = timer.text || "";
  // Strongest live signal from the site
  if (/expires in/i.test(text)) return true;
  if (timer.liveCountdown) return true;
  if (timer.modalVisible || timer.timeIsUp || timer.expired) return false;
  if (/time is up/i.test(text)) return false;
  return Boolean(text) && !/expired|time is up/i.test(text);
}

/**
 * Training/exam "stage update" modal:
 * 1) paste modal text into ChatGPT (so the model learns the stage change)
 * 2) click OK/Continue to clear the blocker
 */
async function handleStageModalIfPresent(annId, gptId = state.chatgptTabId) {
  try {
    const page = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
      retries: 1,
      timeoutMs: 4000,
      injectTimeoutMs: 4000,
    });
    if (!page?.stageModal) return { dismissed: false, pasted: false };

    const modalText = String(page.stageModalText || "").trim();
    const modalTitle = String(page.stageModalTitle || "").trim();
    const modalId = page.stageModalId || page.stageModalKind || "stage";
    log(
      `Stage modal detected (${modalId}` +
        (modalTitle ? `: ${modalTitle}` : "") +
        `, ${modalText.length} chars) — paste to ChatGPT then OK`
    );
    let pasted = false;
    if (modalText && gptId) {
      assertRunning();
      setPhase("paste", "Pasting stage-update modal into ChatGPT…");
      await showTabForPhase("paste");
      // Do not append EVALUATION ONLY — this is stage guidance, not an image pair.
      const body = withTaskNumber(
        page.taskNumber || state.lastVisualTaskNumber,
        `[Training stage update from annotation site]\n\n${modalText}\n\n` +
          `(Acknowledge this stage change briefly. Use it as context for the next tasks; ` +
          `do not invent Winner/Confidence until the next image pair is provided.)`
      );
      try {
        await ensureChatgptReady(gptId);
        const idle = await ensureChatgptIdleForPaste(gptId, {
          timeoutMs: 180000,
          label: "stage-modal paste",
          // Prefer dismiss even if ChatGPT is stuck — never leave the modal up.
          hardFail: false,
        });
        if (!idle?.ok) {
          log(
            `Stage modal ChatGPT paste deferred (${idle?.reason || "busy"}) — dismissing modal anyway`,
            "warn"
          );
        } else {
          const paste = await sendToTab(
            gptId,
            "CHATGPT_PASTE_ONLY",
            { prompt: body, images: [], pasteGapMs: 400 },
            { retries: 2, timeoutMs: 60000, injectTimeoutMs: 15000 }
          );
          if (paste?.ok) {
            const sent = await sendToTab(gptId, "CHATGPT_SEND", undefined, {
              timeoutMs: 30000,
              injectTimeoutMs: 15000,
            });
            if (sent?.ok) {
              pasted = true;
              log(`Stage modal pasted to ChatGPT (${modalText.length} chars)`);
              await ensureChatgptIdleForPaste(gptId, {
                timeoutMs: 180000,
                label: "after stage-modal send",
                hardFail: false,
              });
            } else {
              log(`Stage modal send failed: ${sent?.reason || "send failed"}`, "warn");
            }
          } else {
            log(`Stage modal paste failed: ${paste?.reason || "paste failed"}`, "warn");
          }
        }
      } catch (err) {
        log(`Stage modal ChatGPT paste error: ${err?.message || err}`, "warn");
      }
    } else if (modalText && !gptId) {
      log("Stage modal present but no ChatGPT tab — dismiss only", "warn");
    }

    await showTabForPhase("next");
    const res = await sendToTab(annId, "ANNOTATION_DISMISS_STAGE_MODAL", undefined, {
      retries: 1,
      timeoutMs: 5000,
      injectTimeoutMs: 5000,
    });
    if (res?.dismissed) {
      log(
        `Dismissed ${res.kind || "stage"} modal` +
          (res.button ? ` via "${res.button}"` : "") +
          (pasted ? " (after ChatGPT paste)" : "")
      );
      await sleep(800);
    }
    return { ...(res || { dismissed: false }), pasted, text: modalText };
  } catch (err) {
    log(`Stage modal handle: ${err?.message || err}`, "warn");
    return { dismissed: false, pasted: false, reason: String(err?.message || err) };
  }
}

/** @deprecated use handleStageModalIfPresent */
async function dismissStageModalIfPresent(tabId) {
  return handleStageModalIfPresent(tabId, state.chatgptTabId);
}

/**
 * Poll for next annotation task from the background so a page reload
 * after #expirationModalOkBtn does not kill a long content-script await.
 */
/**
 * requireChange: success ONLY when the task fingerprint differs from
 * previousFingerprint. Use it after Submit and while waiting out a skipped
 * task: right after Submit the OLD task is still on screen with a live timer,
 * so "live/content ready" alone re-detected the same task and re-ran it.
 * Without requireChange (expire-OK flows), a live task after OK is enough.
 */
async function waitForNextAnnotationTask(
  tabId,
  previousFingerprint,
  timeoutMs,
  { requireChange = false } = {}
) {
  const start = Date.now();
  let clickedOk = false;
  let lastLogAt = 0;
  let lastClickAt = 0;

  while (Date.now() - start < timeoutMs) {
    assertRunning();
    try {
      const timer = await sendToTab(tabId, "ANNOTATION_TIMER", undefined, {
        retries: 1,
        timeoutMs: 2500,
        injectTimeoutMs: 2500,
      });
      const page = await sendToTab(tabId, "ANNOTATION_PAGE_STATUS", undefined, {
        retries: 1,
        timeoutMs: 2500,
        injectTimeoutMs: 2500,
      });
      const fp = page?.fingerprint || "";
      const fpChanged = Boolean(fp && fp !== previousFingerprint);
      const liveTimer = isLiveTaskTimer(timer) || isLiveTaskTimer({ text: page?.timerText });
      const contentLive = Boolean(page?.promptPreview) && Boolean(page?.imagesPresent);

      // Training stage-update modal: paste text to ChatGPT, then dismiss.
      if (page?.stageModal) {
        const handled = await handleStageModalIfPresent(tabId, state.chatgptTabId);
        if (handled?.dismissed || handled?.pasted) {
          clickedOk = true;
          lastClickAt = Date.now();
        }
        await sleep(1500);
        continue;
      }

      if (Date.now() - lastLogAt > 8000) {
        lastLogAt = Date.now();
        log(
          `Wait-next: timer="${timer?.text || page?.timerText || ""}" modal=${Boolean(timer?.modalVisible)} live=${liveTimer} content=${contentLive} fpChanged=${fpChanged}`
        );
        if (
          state.phase !== "skip_expire" &&
          state.phase !== "skip_short_timer" &&
          state.phase !== "next" &&
          state.phase !== "stale_recover"
        ) {
          setPhase(
            "prepare_reload",
            `Waiting for new task after OK… ${timer?.text || page?.timerText || ""}`
          );
        }
      }

      // Live countdown, or ready task UI without a visible expire modal.
      // Sticky "Time is up!" text alone must not block when the page already
      // shows prompt + images (common false-stuck prepare_reload case).
      // Never advance while Stage Update / engineMsgModal is still open.
      const detected =
        !page?.stageModal &&
        (requireChange
          ? fpChanged && contentLive && !timer?.modalVisible
          : liveTimer ||
            (contentLive && !timer?.modalVisible) ||
            (fpChanged && contentLive));
      if (detected) {
        log(
          `New/live task detected (timer="${timer?.text || page?.timerText || ""}" content=${contentLive} modal=${Boolean(timer?.modalVisible)})`
        );
        return {
          ok: true,
          fingerprint: fp || previousFingerprint,
          waitedMs: Date.now() - start,
          clickedOk,
        };
      }

      // Modal up and no live countdown → always click OK, even if prompt/images
      // linger under the dialog (contentLive used to block the click forever).
      const needsExpireOk =
        Boolean(timer?.modalVisible || page?.modalVisible) && !liveTimer;

      if (needsExpireOk) {
        if (Date.now() - lastClickAt > 5000) {
          const dismissed = await sendToTab(
            tabId,
            "ANNOTATION_DISMISS_EXPIRE",
            undefined,
            { retries: 1, timeoutMs: 2500, injectTimeoutMs: 2500 }
          );
          if (dismissed?.dismissed) {
            clickedOk = true;
            lastClickAt = Date.now();
            log(
              'Clicked Task Expired "OK" — waiting for site to update (no forced reload)'
            );
          } else if (dismissed?.reason) {
            log(`Expire OK not clicked: ${dismissed.reason}`, "warn");
          }
        }
        await sleep(2000);
        continue;
      }
    } catch (err) {
      // Site may be navigating on its own after OK
      if (clickedOk) {
        await sleep(1500);
        continue;
      }
      log(`Wait-next probe: ${err?.message || err}`, "warn");
    }
    await sleep(2000);
  }

  return { ok: false, reason: "timeout waiting for next task after OK click" };
}

function looksLikeAnnotationUrl(url = "") {
  return (
    /azurewebsites\.net/i.test(url) ||
    /projectId=sr_metareranker/i.test(url) ||
    /projectId=sbs_editing/i.test(url) ||
    /projectId=sbs_general_pr_metareranker/i.test(url) ||
    /label-exhed/i.test(url)
  );
}

function urlMatchesTaskType(url = "", taskType = state.taskType) {
  if (taskType === TASK_TYPES.SBS_EDITING) {
    return /projectId=sbs_editing/i.test(url);
  }
  if (taskType === TASK_TYPES.METARERANKER) {
    return /projectId=sr_metareranker/i.test(url);
  }
  if (taskType === TASK_TYPES.VISUAL) {
    return /projectId=sbs_general_pr_metareranker/i.test(url);
  }
  return false;
}

function isHttpTab(tab) {
  return Boolean(tab?.id && tab?.url && /^https?:/i.test(tab.url));
}

async function findAnnotationTab({ quiet = false } = {}) {
  const tabs = (await chrome.tabs.query({})).filter(isHttpTab);
  const candidates = tabs.filter((t) => looksLikeAnnotationUrl(t.url));
  // Prefer tabs whose projectId matches the selected task type.
  const preferred = candidates.filter((t) => urlMatchesTaskType(t.url));
  const rest = candidates.filter((t) => !urlMatchesTaskType(t.url));
  const orderedCandidates = preferred.length ? [...preferred, ...rest] : candidates;
  const searchOrder = orderedCandidates.length ? orderedCandidates : tabs;

  if (!quiet) {
    setPhase(
      "starting",
      orderedCandidates.length
        ? `Checking ${orderedCandidates.length} annotation candidate tab(s) (${TASK_TYPE_LABELS[state.taskType]})…`
        : `No azure URL match — scanning ${searchOrder.length} tab(s)…`
    );
    log(
      orderedCandidates.length
        ? `Annotation candidates (${state.taskType}): ${orderedCandidates.map((t) => t.url).join(" | ")}`
        : "No azure/projectId tab found by URL; falling back to DOM scan"
    );
  }

  for (const tab of searchOrder) {
    if (!quiet) {
      setPhase("starting", `Probing annotation tab: ${tab.url?.slice(0, 80) || tab.id}`);
    }
    try {
      const res = await pingTab(tab.id, "ANNOTATION_PING");
      if (res?.ok && res.isAnnotationPage) {
        if (res.taskKind && Object.values(TASK_TYPES).includes(res.taskKind)) {
          if (res.taskKind !== state.taskType) {
            log(
              `Detected page task type ${res.taskKind} (switch was ${state.taskType}) — using page type`,
              "warn"
            );
            state.taskType = res.taskKind;
            await chrome.storage.local.set({ taskType: state.taskType });
            emit();
          }
        }
        return tab;
      }
      if (looksLikeAnnotationUrl(tab.url)) {
        // Trust known host even if DOM ping is soft-failing (e.g. expired modal)
        return tab;
      }
    } catch (err) {
      if (!quiet) {
        log(`Annotation probe failed for tab ${tab.id}: ${err?.message || err}`, "warn");
      }
      if (looksLikeAnnotationUrl(tab.url)) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["content/annotation.js"],
          });
          return tab;
        } catch (injectErr) {
          if (!quiet) log(`Inject failed: ${injectErr?.message || injectErr}`, "warn");
        }
      }
    }
  }
  return null;
}

async function findChatgptTab() {
  const preferred = (await chrome.tabs.query({})).filter(
    (t) =>
      isHttpTab(t) &&
      (t.url.includes("chatgpt.com") || t.url.includes("chat.openai.com"))
  );
  // Prefer active / non-discarded tabs — discarded ones hang executeScript
  preferred.sort((a, b) => {
    const score = (t) => (t.active ? 4 : 0) + (t.discarded ? -8 : 0) + (t.status === "complete" ? 1 : 0);
    return score(b) - score(a);
  });

  setPhase(
    "starting",
    preferred.length
      ? `Checking ${preferred.length} ChatGPT tab(s)…`
      : "No chatgpt.com tab found"
  );
  log(
    preferred.length
      ? `ChatGPT candidates: ${preferred.map((t) => t.url).join(" | ")}`
      : "No chatgpt.com / chat.openai.com tab open"
  );

  const tab = preferred[0] || null;
  if (tab) {
    setPhase("starting", `Using ChatGPT tab: ${tab.url?.slice(0, 80) || tab.id}`);
    log(`Using ChatGPT tab id=${tab.id}${tab.discarded ? " (discarded)" : ""}`);
  }
  return tab;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Keep original bytes unless this single image would blow the 64MiB message cap.
 * When needed, compress gently first (2048px / q0.92), then step down.
 */
async function maybeCompressImageForMessage({ base64, mime, filename }) {
  if (!base64) return { base64, mime, filename, compressed: false };
  if (base64.length <= IMAGE_MAX_BASE64_CHARS) {
    return { base64, mime, filename, compressed: false };
  }

  log(
    `Image ${filename || "?"} is ~${Math.round(base64.length / 1024 / 1024)}MiB base64 — compressing for message limit`,
    "warn"
  );

  try {
    const bytes = base64ToUint8Array(base64);
    const blob = new Blob([bytes], { type: mime || "image/png" });
    const bitmap = await createImageBitmap(blob);
    const srcW = bitmap.width;
    const srcH = bitmap.height;

    const attempts = [
      { maxEdge: IMAGE_COMPRESS_MAX_EDGE, quality: IMAGE_COMPRESS_JPEG_QUALITY },
      { maxEdge: 1536, quality: 0.88 },
      { maxEdge: 1280, quality: 0.82 },
      { maxEdge: 1024, quality: 0.75 },
    ];

    let last = null;
    for (const { maxEdge, quality } of attempts) {
      const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
      const tw = Math.max(1, Math.round(srcW * scale));
      const th = Math.max(1, Math.round(srcH * scale));
      const canvas = new OffscreenCanvas(tw, th);
      canvas.getContext("2d").drawImage(bitmap, 0, 0, tw, th);
      const outBlob = await canvas.convertToBlob({
        type: "image/jpeg",
        quality,
      });
      const outBuf = await outBlob.arrayBuffer();
      const outB64 = arrayBufferToBase64(outBuf);
      last = {
        base64: outB64,
        mime: "image/jpeg",
        filename: String(filename || "image.jpg").replace(/\.\w+$/i, ".jpg"),
        compressed: true,
        width: tw,
        height: th,
        quality,
      };
      if (outB64.length <= IMAGE_MAX_BASE64_CHARS) {
        bitmap.close?.();
        log(
          `Compressed ${filename}: ${srcW}x${srcH} → ${tw}x${th} q=${quality} (~${Math.round(outB64.length / 1024)}KB)`
        );
        return last;
      }
    }
    bitmap.close?.();
    return last || { base64, mime, filename, compressed: false };
  } catch (err) {
    log(`Image compress failed (${filename}): ${err?.message || err}`, "warn");
    return { base64, mime, filename, compressed: false };
  }
}

function imageLinkLabel(filename, index, total, refsLen) {
  const numbered = usesNumberedImages(state.taskType);
  if (/^reference-/i.test(filename || "")) {
    const n = Number(String(filename).match(/(\d+)/)?.[1] || index + 1);
    return `Reference ${n}`;
  }
  if (/image-A/i.test(filename || "") || index === refsLen) {
    return numbered ? "Image 1" : "Image A";
  }
  if (/image-B/i.test(filename || "") || index === refsLen + 1) {
    return numbered ? "Image 2" : "Image B";
  }
  if (index < refsLen) return `Reference ${index + 1}`;
  if (index === total - 2) return numbered ? "Image 1" : "Image A";
  if (index === total - 1) return numbered ? "Image 2" : "Image B";
  return `Image ${index + 1}`;
}

/** Keep host error logs readable (hosts sometimes return HTML error pages). */
function shortHostError(text, fallback = "upload failed") {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw) return fallback;
  if (/<!doctype html|<html|internal server error/i.test(raw)) {
    const code = raw.match(/\b([45]\d\d)\b/)?.[1];
    return code ? `HTTP ${code} from host` : "host returned an HTML error page";
  }
  return raw.slice(0, 160);
}

/**
 * Upload image to public GitHub repo via Contents API; return raw URL.
 */
async function uploadViaGithub(base64, safeName) {
  if (!state.githubToken) {
    const data = await chrome.storage.local.get(STORAGE_GITHUB_TOKEN);
    state.githubToken = String(
      data[STORAGE_GITHUB_TOKEN] || GITHUB_TOKEN || ""
    ).trim();
  }
  const token = String(state.githubToken || GITHUB_TOKEN || "").trim();
  const owner = String(GITHUB_OWNER || "").trim();
  const repo = String(GITHUB_REPO || "").trim();
  const branch = String(GITHUB_BRANCH || "main").trim();
  if (!token || !owner || !repo) {
    throw new Error("GitHub token / repo missing");
  }

  let b64 = String(base64 || "");
  if (b64.includes(",")) b64 = b64.split(",").pop();
  // GitHub Contents API expects standard base64 without whitespace
  b64 = b64.replace(/\s+/g, "");

  const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const path = `hits/${dateStamp}/${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}-${safeName}`;
  const apiUrl = `${GITHUB_API_BASE}/repos/${owner}/${repo}/contents/${path
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;

  const res = await fetch(apiUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "mindrift-extension",
    },
    body: JSON.stringify({
      message: `rehost ${safeName}`,
      content: b64,
      branch,
    }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      shortHostError(
        json?.message || JSON.stringify(json || {}).slice(0, 200),
        `HTTP ${res.status}`
      )
    );
  }

  const url =
    json?.content?.download_url ||
    `${String(GITHUB_RAW_BASE || "").replace(/\/$/, "")}/${path}`;
  if (!/^https?:\/\//i.test(url)) {
    throw new Error("GitHub missing public raw URL");
  }
  return { url, host: "github" };
}

async function ensureRehostUploadRules() {
  // Strip extension Origin/Referer on GitHub API uploads.
  const hosts = [{ id: 9100, filter: "||api.github.com^" }];
  const rules = hosts.map(({ id, filter }) => ({
    id,
    priority: 2,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        { header: "Origin", operation: "remove" },
        { header: "Referer", operation: "remove" },
      ],
    },
    condition: {
      urlFilter: filter,
      resourceTypes: ["xmlhttprequest", "other"],
    },
  }));
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [9100, 9101, 9102, 9103],
      addRules: rules,
    });
  } catch (err) {
    log(`Rehost header rules failed: ${err?.message || err}`, "warn");
  }
}

/** Upload to GitHub and return a public raw https URL. */
async function uploadImageForLinks({ base64, mime, filename }) {
  let b64 = String(base64 || "");
  if (b64.includes(",")) b64 = b64.split(",").pop();
  if (!b64) throw new Error(`empty image data for ${filename || "image"}`);

  const safeName = String(filename || "image.png").replace(/[^\w.-]+/g, "_");
  assertRunning();
  try {
    return await uploadViaGithub(b64, safeName);
  } catch (err) {
    const msg = shortHostError(err?.message || err, "GitHub upload failed");
    log(`Rehost via GitHub failed (${safeName}): ${msg}`, "warn");
    throw new Error(`GitHub rehost failed for ${safeName} — ${msg}`);
  }
}

/**
 * Capture page images, rehost each publicly, return labeled URLs.
 */
async function buildRehostedLinkPayload(extract, annotationTabId) {
  await ensureRehostUploadRules();
  const images = await buildImagePayload(extract, annotationTabId);
  if (!images.length) throw new Error("no images captured to rehost");

  const refsLen = Array.isArray(extract?.references) ? extract.references.length : 0;
  const items = [];
  for (let i = 0; i < images.length; i++) {
    assertRunning();
    const img = images[i];
    setPhase(
      "fetch_images",
      `Rehosting image ${i + 1}/${images.length} (GitHub Raw)…`
    );
    log(`Rehosting ${i + 1}/${images.length} (${img.filename})…`);
    const uploaded = await uploadImageForLinks(img);
    log(`Rehosted ${img.filename} via ${uploaded.host}: ${uploaded.url.slice(0, 80)}`);
    items.push({
      label: imageLinkLabel(img.filename, i, images.length, refsLen),
      url: uploaded.url,
      filename: img.filename,
      host: uploaded.host,
    });
    if (i < images.length - 1) await sleep(350);
  }
  const hosts = [...new Set(items.map((i) => i.host))].join(", ");
  log(`Prepared ${items.length} public links for ChatGPT via ${hosts}`);
  return items;
}

function formatImageLinksPrompt(linkItems, prompt) {
  const lines = linkItems.map((item) => `${item.label}: ${item.url}`);
  return `${lines.join("\n")}\n\n${prompt || ""}`.trim();
}

/**
 * Clear composer and paste image URLs + prompt as text (no attachments).
 */
async function pastePromptAndImageLinks(gptId, prompt, linkItems) {
  await ensureChatgptIdleForPaste(gptId, { label: "links paste" });
  const clear = await sendToTab(
    gptId,
    "CHATGPT_CLEAR_COMPOSER",
    undefined,
    { retries: 2, timeoutMs: 30000, injectTimeoutMs: 15000 }
  );
  if (!clear?.ok) {
    return { ok: false, reason: clear?.reason || "failed to clear ChatGPT composer" };
  }
  if ((clear.attachmentCount || 0) > 0) {
    return {
      ok: false,
      reason: `ChatGPT composer still has ${clear.attachmentCount} leftover attachment(s) after clear`,
      attachmentCount: clear.attachmentCount,
    };
  }

  setPhase("paste", `Pasting ${linkItems.length} image links + prompt into ChatGPT…`);
  const body = formatImageLinksPrompt(linkItems, prompt);
  const textResult = await sendToTab(
    gptId,
    "CHATGPT_INSERT_TEXT",
    { prompt: body },
    { retries: 2, timeoutMs: 60000, injectTimeoutMs: 15000 }
  );
  if (!textResult?.ok) {
    return {
      ok: false,
      reason: textResult?.reason || "failed to insert image links + prompt",
      linkCount: 0,
      expected: linkItems.length,
      textLength: textResult?.textLength,
    };
  }
  return {
    ok: true,
    method: "links",
    linkCount: linkItems.length,
    expected: linkItems.length,
    attachmentCount: textResult.attachmentCount ?? 0,
    textLength: textResult.textLength,
    hasComposer: true,
  };
}

async function prepareImagesForPaste(images) {
  const out = [];
  let compressedCount = 0;
  for (const img of images || []) {
    const prepared = await maybeCompressImageForMessage(img);
    if (prepared.compressed) compressedCount += 1;
    out.push({
      base64: prepared.base64,
      mime: prepared.mime,
      filename: prepared.filename,
    });
  }
  const totalChars = out.reduce((n, i) => n + (i.base64?.length || 0), 0);
  log(
    `Images ready for paste: ${out.length}, ~${Math.round(totalChars / 1024)}KB base64` +
      (compressedCount
        ? ` (${compressedCount} compressed for size limit)`
        : " (original quality)")
  );
  return out;
}

/**
 * Pack captured images into task.zip with stable names:
 * reference-1.png … reference-N.png, image-A.png, image-B.png
 */
async function buildTaskZipFromImages(images) {
  const entries = [];
  for (const img of images || []) {
    const name = String(img.filename || "image.png").replace(/[^\w.-]+/g, "_");
    entries.push({ name, data: base64ToBytes(img.base64) });
  }
  if (!entries.length) {
    throw new Error("no images to pack into task.zip");
  }
  const zipBytes = buildZipStore(entries);
  const zipBase64 = bytesToBase64(zipBytes);
  log(
    `Built ${ZIP_TASK_FILENAME}: ${entries.length} files, ~${Math.round(zipBytes.length / 1024)}KB (${entries
      .map((e) => e.name)
      .join(", ")})`
  );
  return {
    base64: zipBase64,
    mime: "application/zip",
    filename: ZIP_TASK_FILENAME,
    members: entries.map((e) => e.name),
  };
}

function formatZipPrompt(members, prompt) {
  const list = (members || []).map((name) => `- ${name}`).join("\n");
  return (
    `The attached ${ZIP_TASK_FILENAME} contains these images (use by filename):\n` +
    `${list}\n\n` +
    `${prompt || ""}`.trim()
  );
}

/**
 * Never paste/clear/send while ChatGPT is thinking/streaming.
 * Wait for idle first; fail (or throw) if it stays busy.
 */
async function ensureChatgptIdleForPaste(
  gptId,
  { timeoutMs = 180000, label = "paste", hardFail = true } = {}
) {
  assertRunning();
  setPhase("paste", `Waiting for ChatGPT to finish before ${label}…`);
  const idle = await sendToTab(
    gptId,
    "CHATGPT_WAIT_IDLE",
    { timeoutMs },
    {
      retries: 1,
      timeoutMs: Math.max(timeoutMs + 15000, 60000),
      injectTimeoutMs: 12000,
    }
  ).catch((err) => ({
    ok: false,
    reason: String(err?.message || err),
  }));

  if (idle?.ok) {
    if ((idle.waitedMs || 0) > 500) {
      log(`ChatGPT idle after ${Math.round((idle.waitedMs || 0) / 1000)}s — starting ${label}`);
    }
    return { ok: true, waitedMs: idle.waitedMs || 0 };
  }

  const reason =
    idle?.reason ||
    `ChatGPT stayed busy — cannot ${label} until the current reply finishes`;
  log(reason, "warn");
  if (hardFail) throw new Error(reason);
  return { ok: false, reason };
}

async function pastePromptAndZip(gptId, prompt, zipFile) {
  await ensureChatgptIdleForPaste(gptId, { label: "zip attach" });
  const clear = await sendToTab(
    gptId,
    "CHATGPT_CLEAR_COMPOSER",
    undefined,
    { retries: 2, timeoutMs: 30000, injectTimeoutMs: 15000 }
  );
  if (!clear?.ok) {
    return { ok: false, reason: clear?.reason || "failed to clear ChatGPT composer" };
  }
  if ((clear.attachmentCount || 0) > 0) {
    return {
      ok: false,
      reason: `ChatGPT composer still has ${clear.attachmentCount} leftover attachment(s) after clear`,
      attachmentCount: clear.attachmentCount,
    };
  }

  setPhase("paste", `Attaching ${ZIP_TASK_FILENAME} to ChatGPT…`);
  let result = null;
  let attachmentCount = 0;

  for (let attempt = 1; attempt <= ATTACH_MAX_ATTEMPTS; attempt++) {
    assertRunning();
    const beforeSnap = await sendToTab(
      gptId,
      "CHATGPT_COMPOSER_SNAPSHOT",
      { filename: zipFile.filename || ZIP_TASK_FILENAME },
      {
        retries: 1,
        timeoutMs: 10000,
        injectTimeoutMs: 8000,
      }
    ).catch(() => null);
    const beforeCount = beforeSnap?.attachmentCount ?? 0;
    // ZIP chips were often invisible to the old image-only counter → retries stacked
    // duplicate task.zip tiles. Also treat filename mention as already attached.
    const beforeNamed = Boolean(beforeSnap?.mentionsFilename || beforeSnap?.named);
    if (beforeCount >= 1 || beforeNamed) {
      result = {
        ok: true,
        method: "already-present",
        attachmentCount: Math.max(beforeCount, beforeNamed ? 1 : 0),
        named: beforeNamed,
      };
      attachmentCount = result.attachmentCount;
      break;
    }

    result = await sendToTab(
      gptId,
      "CHATGPT_ATTACH_IMAGE",
      {
        base64: zipFile.base64,
        mime: zipFile.mime || "application/zip",
        filename: zipFile.filename || ZIP_TASK_FILENAME,
      },
      { retries: 1, retryDelayMs: 1000, timeoutMs: 90000, injectTimeoutMs: 15000 }
    );

    if (!result?.ok) {
      log(
        `Zip attach failed (try ${attempt}/${ATTACH_MAX_ATTEMPTS}) — MAIN-world inject…`,
        "warn"
      );
      try {
        result = await attachImageViaMainWorld(gptId, zipFile, beforeCount);
      } catch (err) {
        result = {
          ok: false,
          reason: `MAIN-world zip attach error: ${err?.message || err}`,
        };
      }
    }

    const afterSnap = await sendToTab(
      gptId,
      "CHATGPT_COMPOSER_SNAPSHOT",
      { filename: zipFile.filename || ZIP_TASK_FILENAME },
      {
        retries: 1,
        timeoutMs: 10000,
        injectTimeoutMs: 8000,
      }
    ).catch(() => null);
    const named =
      Boolean(result?.named) ||
      Boolean(afterSnap?.mentionsFilename) ||
      Boolean(afterSnap?.named);
    attachmentCount = Math.max(
      afterSnap?.attachmentCount ?? 0,
      result?.after ?? 0,
      result?.attachmentCount ?? 0,
      named ? 1 : 0
    );
    if (result?.ok && attachmentCount >= 1) break;
    if (attempt < ATTACH_MAX_ATTEMPTS) await sleep(800);
  }

  if (!result?.ok || attachmentCount < 1) {
    return {
      ok: false,
      reason: result?.reason || "failed to attach task.zip",
      attachmentCount,
      expected: 1,
      method: "zip",
    };
  }

  const body = formatZipPrompt(zipFile.members, prompt);
  setPhase("paste", "Pasting prompt into ChatGPT…");
  const textResult = await sendToTab(
    gptId,
    "CHATGPT_INSERT_TEXT",
    { prompt: body },
    { retries: 2, timeoutMs: 60000, injectTimeoutMs: 15000 }
  );
  if (!textResult?.ok) {
    // The zip is already in the composer. Clear it so the next Start is not
    // blocked by a leftover task.zip.
    await sendToTab(gptId, "CHATGPT_CLEAR_COMPOSER", undefined, {
      retries: 1,
      timeoutMs: 20000,
      injectTimeoutMs: 10000,
    }).catch(() => null);
    return {
      ok: false,
      reason: textResult?.reason || "failed to insert zip prompt text",
      attachmentCount,
      textLength: textResult?.textLength,
      promptChars: body.length,
      expected: 1,
      method: "zip",
    };
  }

  return {
    ok: true,
    method: "zip",
    attachmentCount,
    expected: 1,
    textLength: textResult.textLength,
    members: zipFile.members,
    attached: [{ index: 0, filename: zipFile.filename, ...result }],
  };
}

/**
 * Assign a file onto ChatGPT's hidden input from the page MAIN world so React
 * sees the same handlers as a real picker. Used when the isolated content
 * script attach path fails.
 */
async function attachImageViaMainWorld(tabId, img, beforeCount) {
  const filename = img.filename || "image.png";
  const mime = img.mime || "image/png";
  const [exec] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [img.base64, mime, filename],
    func: (base64, mimeType, fileName) => {
      try {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const file = new File([bytes], fileName, {
          type: mimeType,
          lastModified: Date.now(),
        });

        const preferGeneral =
          /\.zip$/i.test(fileName || "") || /zip|octet-stream/i.test(mimeType || "");
        const score = (el) => {
          if (!(el instanceof HTMLInputElement) || el.type !== "file") return -1;
          const id = (el.id || "").toLowerCase();
          const testid = (el.getAttribute("data-testid") || "").toLowerCase();
          const aria = (el.getAttribute("aria-label") || "").toLowerCase();
          const accept = (el.getAttribute("accept") || "").toLowerCase();
          let s = 1;
          if (/upload-files|upload_files/.test(id)) s += 45;
          else if (/upload-photos|upload_photos/.test(id)) s += preferGeneral ? 5 : 40;
          if (/upload|file|photo|attach/.test(testid)) s += 30;
          if (/attach (photos|files)|add photos|upload|add files/.test(aria)) s += 25;
          if (preferGeneral) {
            if (!accept || accept.includes("*") || /zip|octet-stream|application/.test(accept)) {
              s += 30;
            }
            if (accept.includes("image") && !/zip|\*/.test(accept)) s -= 35;
            if (/photo|camera/.test(`${id} ${testid} ${aria}`)) s -= 20;
          } else if (accept.includes("image")) {
            s += 20;
          }
          if (el.multiple) s += 10;
          if (!accept) s += 8;
          if (/^_r_|^r:|^:r/.test(id)) s -= 25;
          if (/camera|avatar|profile|crop/.test(`${id} ${testid} ${aria}`)) s -= 50;
          return s;
        };

        const form =
          document.querySelector("form[data-chatgpt-composer]") ||
          document.querySelector('form[data-thread-find-composer="true"]') ||
          document.querySelector("form[data-composer-placement]");
        const pool = [
          document.querySelector("#upload-files"),
          document.querySelector("#upload-photos"),
          document.querySelector('input[data-testid="upload-files-input"]'),
          document.querySelector('input[data-testid="upload-photos-input"]'),
          ...(form ? [...form.querySelectorAll('input[type="file"]')] : []),
          ...document.querySelectorAll('input[type="file"]'),
        ].filter(Boolean);

        const ranked = [...new Set(pool)]
          .map((el) => ({ el, score: score(el) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);
        const input = ranked[0]?.el;
        if (!input) return { ok: false, reason: "no file input in MAIN world" };

        try {
          input.value = "";
        } catch {
          // ignore
        }
        const dt = new DataTransfer();
        dt.items.add(file);
        let assigned = false;
        const desc = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(input),
          "files"
        );
        if (desc?.set) {
          try {
            desc.set.call(input, dt.files);
            assigned = true;
          } catch {
            assigned = false;
          }
        }
        if (!assigned) {
          try {
            Object.defineProperty(input, "files", {
              configurable: true,
              get() {
                return dt.files;
              },
            });
            assigned = true;
          } catch {
            assigned = false;
          }
        }
        if (!assigned) return { ok: false, reason: "MAIN world could not assign files" };

        try {
          input._valueTracker?.setValue?.("");
        } catch {
          // ignore
        }
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));

        let handler = null;
        for (let n = input, hops = 0; n && hops < 8; n = n.parentElement, hops++) {
          const key = Object.keys(n).find((k) => k.startsWith("__reactProps$"));
          const props = key ? n[key] : null;
          if (props?.onChange) {
            handler = props.onChange;
            break;
          }
          if (props?.onInput) {
            handler = props.onInput;
            break;
          }
        }
        if (!handler) {
          const fiberKey = Object.keys(input).find((k) => k.startsWith("__reactFiber$"));
          let fiber = fiberKey ? input[fiberKey] : null;
          for (let hops = 0; fiber && hops < 12; fiber = fiber.return, hops++) {
            const props = fiber.memoizedProps || fiber.pendingProps;
            if (props?.onChange) {
              handler = props.onChange;
              break;
            }
            if (props?.onInput) {
              handler = props.onInput;
              break;
            }
          }
        }
        if (handler) {
          try {
            handler({
              target: input,
              currentTarget: input,
              bubbles: true,
              preventDefault() {},
              stopPropagation() {},
            });
          } catch {
            // ignore
          }
        }

        return {
          ok: true,
          method: "main-world",
          inputId: input.id || null,
          score: ranked[0]?.score,
          hadHandler: Boolean(handler),
        };
      } catch (err) {
        return { ok: false, reason: String(err?.message || err) };
      }
    },
  });

  const injected = exec?.result;
  if (!injected?.ok) {
    return {
      ok: false,
      reason: injected?.reason || "MAIN-world attach inject failed",
      method: "main-world",
    };
  }

  const waited = await sendToTab(
    tabId,
    "CHATGPT_WAIT_ATTACHMENT",
    { before: beforeCount, filename, timeoutMs: 30000 },
    { retries: 1, timeoutMs: 35000, injectTimeoutMs: 10000 }
  );
  if (!waited?.ok) {
    return {
      ok: false,
      reason: "MAIN-world assign did not show a new attachment",
      method: "main-world",
      injected,
      before: beforeCount,
      after: waited?.attachmentCount ?? waited?.after,
    };
  }
  return {
    ok: true,
    method: "main-world",
    injected,
    before: beforeCount,
    after: waited.attachmentCount ?? waited.after,
    attachmentCount: waited.attachmentCount,
  };
}

/**
 * Paste images one-at-a-time so no single tabs.sendMessage carries the full set.
 */
async function pastePromptAndImages(gptId, prompt, images) {
  await ensureChatgptIdleForPaste(gptId, { label: "files paste" });
  const clear = await sendToTab(
    gptId,
    "CHATGPT_CLEAR_COMPOSER",
    undefined,
    { retries: 2, timeoutMs: 30000, injectTimeoutMs: 15000 }
  );
  if (!clear?.ok) {
    return { ok: false, reason: clear?.reason || "failed to clear ChatGPT composer" };
  }
  if ((clear.attachmentCount || 0) > 0) {
    return {
      ok: false,
      reason: `ChatGPT composer still has ${clear.attachmentCount} leftover attachment(s) after clear`,
      attachmentCount: clear.attachmentCount,
    };
  }

  const attached = [];
  for (let i = 0; i < images.length; i++) {
    assertRunning();
    setPhase("paste", `Pasting image ${i + 1}/${images.length} into ChatGPT…`);
    // Final gate: compress this one image only if it alone exceeds the message budget.
    const img = await maybeCompressImageForMessage(images[i]);
    const expectedAfter = i + 1;
    let result = null;

    for (let attempt = 1; attempt <= ATTACH_MAX_ATTEMPTS; attempt++) {
      assertRunning();
      const beforeSnap = await sendToTab(gptId, "CHATGPT_COMPOSER_SNAPSHOT", undefined, {
        retries: 1,
        timeoutMs: 10000,
        injectTimeoutMs: 8000,
      }).catch(() => null);
      const beforeCount = beforeSnap?.attachmentCount ?? i;

      // Already have enough chips (prior attempt landed late).
      if (beforeCount >= expectedAfter) {
        result = {
          ok: true,
          method: "already-present",
          before: beforeCount - 1,
          after: beforeCount,
          attachmentCount: beforeCount,
          ms: 0,
        };
        break;
      }

      result = await sendToTab(
        gptId,
        "CHATGPT_ATTACH_IMAGE",
        {
          base64: img.base64,
          mime: img.mime || "image/png",
          filename: img.filename || `img-${i + 1}.png`,
        },
        { retries: 1, retryDelayMs: 1000, timeoutMs: 90000, injectTimeoutMs: 15000 }
      );

      if (!result?.ok) {
        log(
          `Content-script attach failed for image ${i + 1}/${images.length} (try ${attempt}/${ATTACH_MAX_ATTEMPTS}) — MAIN-world inject…`,
          "warn"
        );
        try {
          const midSnap = await sendToTab(gptId, "CHATGPT_COMPOSER_SNAPSHOT", undefined, {
            retries: 1,
            timeoutMs: 8000,
            injectTimeoutMs: 6000,
          }).catch(() => null);
          result = await attachImageViaMainWorld(
            gptId,
            img,
            midSnap?.attachmentCount ?? result?.after ?? beforeCount
          );
        } catch (err) {
          result = {
            ok: false,
            reason: `MAIN-world attach error: ${err?.message || err}`,
            viaInput: result?.viaInput,
            before: result?.before,
            after: result?.after,
            attempts: result?.attempts,
          };
        }
      }

      // Confirm the chip count actually advanced (avoid false OK / stuck at N).
      const afterSnap = await sendToTab(gptId, "CHATGPT_COMPOSER_SNAPSHOT", undefined, {
        retries: 1,
        timeoutMs: 10000,
        injectTimeoutMs: 8000,
      }).catch(() => null);
      const afterCount = afterSnap?.attachmentCount ?? result?.after ?? beforeCount;
      if (result?.ok && afterCount >= expectedAfter) {
        result = { ...result, after: afterCount, attachmentCount: afterCount };
        break;
      }

      result = {
        ok: false,
        reason:
          result?.reason ||
          `attachment count stayed ${afterCount}/${expectedAfter} after attach`,
        before: beforeCount,
        after: afterCount,
        method: result?.method,
        viaInput: result?.viaInput,
        attempts: result?.attempts,
      };

      if (attempt < ATTACH_MAX_ATTEMPTS) {
        const waitMs = 1800 * attempt;
        log(
          `Attach image ${i + 1}/${images.length} not visible yet (have ${afterCount}) — retry in ${Math.round(waitMs / 1000)}s…`,
          "warn"
        );
        await sleep(waitMs);
      }
    }

    attached.push({ index: i, ...(result || {}) });
    if (!result?.ok) {
      const detail = [
        result?.reason || `failed attaching image ${i + 1}`,
        result?.viaInput?.reason ? `viaInput=${result.viaInput.reason}` : null,
        result?.viaInput?.inputId || result?.inputId
          ? `input=#${result?.viaInput?.inputId || result?.inputId}`
          : null,
        typeof result?.before === "number" ? `before=${result.before}` : null,
        typeof result?.after === "number" ? `after=${result.after}` : null,
        result?.attempts?.length
          ? `attempts=${result.attempts.map((a) => a.method).join("|")}`
          : null,
        result?.method ? `method=${result.method}` : null,
      ]
        .filter(Boolean)
        .join("; ");
      log(`Attach image ${i + 1}/${images.length} failed: ${detail}`, "warn");
      return {
        ok: false,
        reason: result?.reason || `failed attaching image ${i + 1}`,
        detail,
        attached,
        attachmentCount: result?.attachmentCount ?? result?.after,
        expected: images.length,
      };
    }
    // Extra settle so ChatGPT finishes processing before the next file.
    if (i < images.length - 1) await sleep(PASTE_GAP_MS);
  }

  if (prompt) {
    setPhase("paste", "Pasting prompt text into ChatGPT…");
    const textResult = await sendToTab(
      gptId,
      "CHATGPT_INSERT_TEXT",
      { prompt },
      { retries: 2, timeoutMs: 60000, injectTimeoutMs: 15000 }
    );
    if (!textResult?.ok) {
      return {
        ok: false,
        reason: textResult?.reason || "failed to insert prompt text",
        attached,
        attachmentCount: textResult?.attachmentCount,
        textLength: textResult?.textLength,
        expected: images.length,
      };
    }
    return {
      ok: true,
      attached,
      attachmentCount: textResult.attachmentCount,
      textLength: textResult.textLength,
      expected: images.length,
      hasComposer: true,
    };
  }

  const snap = await sendToTab(gptId, "CHATGPT_COMPOSER_SNAPSHOT", undefined, {
    timeoutMs: 15000,
    injectTimeoutMs: 15000,
  }).catch(() => null);

  return {
    ok: true,
    attached,
    attachmentCount: snap?.attachmentCount ?? images.length,
    textLength: snap?.textLength ?? 0,
    expected: images.length,
    hasComposer: true,
  };
}

async function ensureImageCorsUnlock() {
  // Let the annotation page fetch/canvas-export cross-origin proxy images.
  const rules = [
    {
      id: 9001,
      priority: 1,
      action: {
        type: "modifyHeaders",
        responseHeaders: [
          { header: "Access-Control-Allow-Origin", operation: "set", value: "*" },
          { header: "Access-Control-Allow-Methods", operation: "set", value: "GET, OPTIONS" },
          { header: "Access-Control-Allow-Headers", operation: "set", value: "*" },
          { header: "Cross-Origin-Resource-Policy", operation: "set", value: "cross-origin" },
        ],
      },
      condition: {
        urlFilter: "||pulsar-eec.workers.dev^",
        resourceTypes: ["image", "xmlhttprequest", "media", "other"],
      },
    },
    {
      id: 9002,
      priority: 1,
      action: {
        type: "modifyHeaders",
        responseHeaders: [
          { header: "Access-Control-Allow-Origin", operation: "set", value: "*" },
          { header: "Cross-Origin-Resource-Policy", operation: "set", value: "cross-origin" },
        ],
      },
      condition: {
        urlFilter: "||azurewebsites.net^",
        resourceTypes: ["image", "xmlhttprequest", "media", "other"],
      },
    },
  ];

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: rules.map((r) => r.id),
      addRules: rules,
    });
    log("Image CORS unlock rules installed");
  } catch (err) {
    log(`Image CORS unlock failed: ${err?.message || err}`, "warn");
  }
}

async function fetchImageAsBase64(url, referer) {
  if (!url || url.startsWith("blob:")) {
    throw new Error(`cannot fetch ${String(url).slice(0, 32)} from worker (use page capture)`);
  }

  let cookieHeader = "";
  try {
    const cookies = await chrome.cookies.getAll({ url });
    cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  } catch {
    // cookies permission / host may be unavailable
  }

  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Avoid custom headers that force preflights; cookies only when present.
      const headers = {};
      if (cookieHeader) headers.Cookie = cookieHeader;

      const res = await fetch(url, {
        method: "GET",
        credentials: cookieHeader ? "include" : "omit",
        redirect: "follow",
        cache: "no-store",
        headers,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const mime = (res.headers.get("content-type") || "image/png").split(";")[0];
      const buf = await res.arrayBuffer();
      if (!buf.byteLength) throw new Error("empty body");
      return { base64: arrayBufferToBase64(buf), mime };
    } catch (err) {
      lastErr = err;
      await sleep(350 * attempt);
    }
  }
  throw new Error(`${lastErr?.message || lastErr} | url=${String(url).slice(0, 160)}`);
}

async function buildImagePayload(extract, annotationTabId) {
  await ensureImageCorsUnlock();

  // 1) One-by-one page export (keeps each tabs message under 64MiB; original quality)
  if (annotationTabId) {
    try {
      const listed = await sendToTab(annotationTabId, "ANNOTATION_LIST_IMAGES", undefined, {
        retries: 2,
        timeoutMs: 15000,
        injectTimeoutMs: 4000,
      });
      if (listed?.ok && Array.isArray(listed.items) && listed.items.length) {
        const images = [];
        for (let i = 0; i < listed.items.length; i++) {
          const meta = listed.items[i];
          log(`Exporting page image ${i + 1}/${listed.items.length}: ${meta.filename}`);
          const one = await sendToTab(
            annotationTabId,
            "ANNOTATION_EXPORT_IMAGE",
            { index: i },
            { retries: 2, timeoutMs: 90000, injectTimeoutMs: 4000 }
          );
          if (one?.ok && one.base64) {
            images.push({
              base64: one.base64,
              mime: one.mime || "image/png",
              filename: one.filename || meta.filename,
            });
          } else if (one?.needsRemoteFetch && one?.src) {
            const remote = await fetchImageAsBase64(one.src, listed.pageUrl || extract.url);
            images.push({
              base64: remote.base64,
              mime: remote.mime,
              filename: one.filename || meta.filename,
            });
          } else {
            throw new Error(one?.reason || `export failed for ${meta.filename}`);
          }
        }
        log(`Captured ${images.length} images one-by-one from page`);
        return prepareImagesForPaste(images);
      }
    } catch (err) {
      log(`One-by-one page export failed: ${err?.message || err}`, "warn");
    }
  }

  // 2) Bulk page export (legacy path; may hit 64MiB on huge sets)
  if (annotationTabId) {
    try {
      const exported = await sendToTab(annotationTabId, "ANNOTATION_EXPORT_IMAGES", undefined, {
        retries: 1,
        timeoutMs: 90000,
        injectTimeoutMs: 4000,
      });
      if (exported?.ok && Array.isArray(exported.images)) {
        const images = [...exported.images];
        for (const pending of exported.pendingRemote || []) {
          log(
            `Page capture missed ${pending.filename} (${pending.reason}) — remote fetch…`,
            "warn"
          );
          const remote = await fetchImageAsBase64(pending.src, exported.pageUrl || extract.url);
          images[pending.index] = {
            base64: remote.base64,
            mime: remote.mime,
            filename: pending.filename,
            method: "remote",
            src: pending.src,
          };
        }
        if (images.some((img) => !img?.base64)) {
          throw new Error("some images still missing after page capture + remote fetch");
        }
        log(
          `Captured ${images.length} images from page bulk export (${images.map((i) => i.method).join(", ")})`
        );
        return prepareImagesForPaste(
          images.map(({ base64, mime, filename }) => ({ base64, mime, filename }))
        );
      }
      log(`Page image export unavailable: ${exported?.reason || "unknown"}`, "warn");
    } catch (err) {
      log(`Page image export failed: ${err?.message || err}`, "warn");
    }
  }

  // 3) Fallback: fetch by URL from the extension worker
  const urls = [...(extract.references || []), extract.imageA, extract.imageB];
  const images = [];
  for (let i = 0; i < urls.length; i++) {
    const label =
      i < (extract.references || []).length
        ? `reference-${i + 1}.png`
        : i === urls.length - 2
          ? "image-A.png"
          : "image-B.png";
    const url = urls[i];
    log(`Fetching image ${i + 1}/${urls.length}: ${label} (${String(url).slice(0, 80)}…)`);
    const { base64, mime } = await fetchImageAsBase64(url, extract.url);
    images.push({ base64, mime, filename: label });
  }
  return prepareImagesForPaste(images);
}

async function notify(title, message) {
  try {
    await chrome.notifications.create({
      type: "basic",
      iconUrl: "icons/icon128.png",
      title,
      message,
    });
  } catch {
    // notifications may be blocked
  }
}

async function ensureTabs() {
  setPhase("starting", "Looking for annotation page…");
  const annotation = await findAnnotationTab();
  if (!annotation) {
    throw new Error(
      "Annotation page not found. Open the azurewebsites task tab first, then Start again."
    );
  }
  state.annotationTabId = annotation.id;
  log(`Annotation tab id=${annotation.id}`);

  // Handle Task Expired ASAP so the page can reload while we wire ChatGPT
  try {
    const status = await sendToTab(annotation.id, "ANNOTATION_PAGE_STATUS", undefined, {
      retries: 1,
      timeoutMs: 2500,
      injectTimeoutMs: 2500,
    });
    state.pageStatus = status;
    if (status?.progress) syncMaxTasksFromProgress(status.progress);
    if (status?.progress?.useAsMaxTasks && status?.progress?.completed != null) {
      state.taskIndex = Math.min(
        maxTasksCap(),
        Math.max(0, status.progress.completed)
      );
      emit();
    }
    const timerText = status?.timerText || "";
    const contentReady =
      Boolean(status?.promptPreview) && Boolean(status?.imagesPresent);
    const alreadyLive =
      /expires in/i.test(timerText) ||
      (contentReady && !status?.modalVisible);
    const reallyExpired =
      !alreadyLive && Boolean(status?.modalVisible);

    if (alreadyLive) {
      log(
        `Task already live ("${timerText || "content ready"}") — skip expire flow`
      );
    } else if (reallyExpired) {
      setPhase("prepare_expire", 'Task expired / Time is up — clicking "OK"…');
      log('Expired before ChatGPT probe — clicking #expirationModalOkBtn now');
      const beforeFp = status.fingerprint || `expired-${Date.now()}`;
      await sendToTab(annotation.id, "ANNOTATION_DISMISS_EXPIRE", undefined, {
        retries: 2,
        timeoutMs: 2500,
        injectTimeoutMs: 2500,
      });
      setPhase("prepare_reload", "Waiting for new task after OK…");
      const next = await waitForNextAnnotationTask(annotation.id, beforeFp, 120000);
      if (!next?.ok) {
        throw new Error(next?.reason || "New task did not appear after OK");
      }
      log("New task loaded after expired OK");
      await probeAnnotationStatus();
    }
  } catch (err) {
    // If dismiss path fails, continue — prepareSession will retry
    log(`Pre-expire handling: ${err?.message || err}`, "warn");
  }

  setPhase("starting", "Looking for chatgpt.com tab…");
  const chatgpt = await findChatgptTab();
  if (!chatgpt) {
    throw new Error(
      "chatgpt.com tab not found. Open an existing ChatGPT chat tab, then Start again."
    );
  }
  state.chatgptTabId = chatgpt.id;
  log(`ChatGPT tab id=${chatgpt.id}`);

  setPhase("starting", "Verifying ChatGPT composer…");
  const ping = await ensureChatgptReady(chatgpt.id);
  if (!ping?.hasComposer) {
    throw new Error(
      "ChatGPT composer not found. Open a normal chat on chatgpt.com (composer visible), refresh that tab once after reloading the extension, then Start again."
    );
  }
  if (ping?.busy) {
    log(`ChatGPT is busy (${ping.busyReason || "generating"}) — will wait for idle before paste`, "warn");
  } else {
    log("ChatGPT composer verified");
  }
}

async function probeAnnotationStatus() {
  try {
    let tabId = state.annotationTabId;
    if (tabId) {
      try {
        const ping = await sendToTab(tabId, "ANNOTATION_PING");
        if (!ping?.isAnnotationPage && !ping?.ok) tabId = null;
      } catch {
        tabId = null;
      }
    }
    if (!tabId) {
      const annotation = await findAnnotationTab();
      if (!annotation) throw new Error("Annotation page not found");
      tabId = annotation.id;
      state.annotationTabId = tabId;
    }

    const status = await sendToTab(tabId, "ANNOTATION_PAGE_STATUS");
    state.pageStatus = status;
    rememberBatchStage(status);
    if (
      status?.taskKind &&
      Object.values(TASK_TYPES).includes(status.taskKind) &&
      status.taskKind !== state.taskType
    ) {
      state.taskType = status.taskKind;
      await chrome.storage.local.set({ taskType: state.taskType });
      log(
        `Task type synced from page: ${TASK_TYPE_LABELS[state.taskType] || state.taskType}`
      );
    }
    emit();
    return status;
  } catch (err) {
    state.pageStatus = { ok: false, reason: String(err?.message || err) };
    emit();
    return state.pageStatus;
  }
}

/**
 * Before the first task: read page status, dismiss Task Expired if needed,
 * sync completed count when the page exposes it.
 */
async function prepareSession() {
  setPhase("prepare", "Checking annotation page status…");
  await ensureTabs();
  let status = await probeAnnotationStatus();
  if (!status?.isAnnotationPage && !status?.modalVisible && !status?.expired) {
    throw new Error(status?.reason || "Annotation page not ready");
  }

  if (status?.instructionGate) {
    setPhase("prepare", "Accepting instructions…");
    log('Instruction gate — clicking "I have read the instructions, proceed to training"');
    const accepted = await sendToTab(
      state.annotationTabId,
      "ANNOTATION_ACCEPT_INSTRUCTIONS"
    );
    if (!accepted?.ok) {
      throw new Error(accepted?.reason || "Could not accept instructions");
    }
    setPhase("prepare_reload", "Waiting for the first task after instructions…");
    const next = await waitForNextAnnotationTask(
      state.annotationTabId,
      status.fingerprint || "instruction-gate",
      120000
    );
    if (!next?.ok) {
      throw new Error(next?.reason || "Task did not appear after accepting instructions");
    }
    status = await probeAnnotationStatus();
    log("Instructions accepted — task page is ready");
  }

  log(
    `Status: expired=${Boolean(status.expired || status.modalVisible)}, timer="${status.timerText || ""}"`
  );

  if (status.progress) syncMaxTasksFromProgress(status.progress);

  // Only sync completed from overall HIT/training/exam counters — never from
  // stage-local "task 2 of 5" (useAsMaxTasks:false), which would rewind the index.
  if (
    status.progress?.useAsMaxTasks &&
    status.progress?.completed != null &&
    Number.isFinite(status.progress.completed)
  ) {
    state.taskIndex = Math.min(maxTasksCap(), Math.max(0, status.progress.completed));
    log(
      `Detected page progress: Task ${status.progress.current}/${status.progress.total} → completed ${state.taskIndex}`
    );
    emit();
  } else if (status.progress && !status.progress.useAsMaxTasks) {
    log(
      `Stage-local progress ignored for completed count (${status.progress.source || "stage"}); using ${state.taskIndex}`
    );
  } else {
    log(`Using completed count from side panel: ${state.taskIndex}`);
  }

  if (status.expired || status.modalVisible) {
    const beforeFp = status.fingerprint || `expired-${Date.now()}`;
    setPhase("prepare_expire", 'Task expired — clicking "OK"…');
    log('Task Expired modal detected — clicking #expirationModalOkBtn');
    const dismissed = await sendToTab(state.annotationTabId, "ANNOTATION_DISMISS_EXPIRE");
    if (!dismissed?.ok && dismissed?.reason === "expiration OK button missing") {
      throw new Error("Task Expired modal OK button not found");
    }
    setPhase("prepare_reload", "Waiting for new task after OK…");
    const next = await waitForNextAnnotationTask(
      state.annotationTabId,
      beforeFp,
      120000
    );
    if (!next?.ok) {
      throw new Error(next?.reason || "New task did not appear after OK");
    }
    log("New task loaded after expired OK");
    status = await probeAnnotationStatus();
  }

  if (state.taskIndex >= maxTasksCap()) {
    throw new Error(
      `Already at ${state.taskIndex}/${maxTasksCap()} completed — nothing to run`
    );
  }

  setPhase(
    "prepare_done",
    `Ready — starting from completed ${state.taskIndex}/${maxTasksCap()}`
  );
  return status;
}

function assertRunning() {
  if (state.stopRequested) throw new Error("Stopped by user");
}

function formatRemaining(ms) {
  const sec = Math.max(0, Math.round(Number(ms) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

async function loadHistoryEntries() {
  const data = await chrome.storage.local.get(STORAGE_HISTORY);
  return Array.isArray(data[STORAGE_HISTORY]) ? data[STORAGE_HISTORY] : [];
}

async function saveHistoryEntries(entries) {
  const trimmed =
    entries.length > HISTORY_MAX_ENTRIES
      ? entries.slice(entries.length - HISTORY_MAX_ENTRIES)
      : entries;
  await chrome.storage.local.set({ [STORAGE_HISTORY]: trimmed });
  return trimmed;
}

async function writeStageCsvFile(group) {
  const csv = buildStageCsv(group);
  const filename = stageCsvFilename(group.date, group.stage);
  const url = `data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`;
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      conflictAction: "overwrite",
      saveAs: false,
    });
    return { ok: true, filename, downloadId };
  } catch (err) {
    return { ok: false, filename, reason: String(err?.message || err) };
  }
}

async function exportHistoryGroups(entries, { onlyDate = null, onlyStage = null } = {}) {
  const groups = groupHistoryByStage(entries).filter((g) => {
    if (onlyDate && g.date !== onlyDate) return false;
    if (onlyStage && g.stage !== onlyStage) return false;
    return true;
  });
  const results = [];
  for (const g of groups) {
    results.push(await writeStageCsvFile(g));
  }
  return results;
}

/**
 * Upsert one graded/advanced task row (retries update the same task) and
 * rewrite that day's stage CSV under Downloads/mindrift-history/.
 */
async function recordTaskHistory({
  stage,
  taskLabel,
  winner,
  confidence,
  feedback,
  fingerprint,
  prompt,
} = {}) {
  try {
    const entry = makeHistoryEntry({
      stage,
      taskLabel,
      winner,
      confidence,
      feedback,
      fingerprint,
      prompt,
    });
    const existing = await loadHistoryEntries();
    const { entries, entry: saved, updated } = upsertHistoryEntry(existing, entry);
    await saveHistoryEntries(entries);
    const group = groupHistoryByStage(entries).find(
      (g) => g.date === saved.date && g.stage === saved.stage
    );
    if (group) {
      const written = await writeStageCsvFile(group);
      if (written.ok) {
        log(
          `History ${updated ? "updated" : "added"} → ${written.filename} (${saved.feedback} ${saved.winner} · ${saved.taskLabel})`
        );
      } else {
        log(`History file write failed: ${written.reason}`, "warn");
      }
    }
    chrome.runtime
      .sendMessage({ type: MSG.STATE_CHANGED, state: publicState() })
      .catch(() => {});
    return { ok: true, entry: saved, updated };
  } catch (err) {
    log(`History record failed: ${err?.message || err}`, "warn");
    return { ok: false, reason: String(err?.message || err) };
  }
}

async function rewriteHistoryGroupCsv(entries, date, stage) {
  const group = groupHistoryByStage(entries).find(
    (g) => g.date === date && g.stage === stage
  );
  if (!group) return null;
  return writeStageCsvFile(group);
}

async function clearHistoryEntries({ date = null, stage = null } = {}) {
  const entries = await loadHistoryEntries();
  if (!date && !stage) {
    await saveHistoryEntries([]);
    return { ok: true, removed: entries.length, entries: [] };
  }
  const kept = entries.filter((e) => {
    if (date && e.date === date && (!stage || e.stage === stage)) return false;
    if (!date && stage && e.stage === stage) return false;
    return true;
  });
  await saveHistoryEntries(kept);
  return {
    ok: true,
    removed: entries.length - kept.length,
    entries: kept,
    groups: groupHistoryByStage(kept),
  };
}

function stageFromPageStatus(page) {
  const phase = String(page?.phase || page?.progress?.phase || "").toLowerCase();
  const header = String(page?.progress?.headerText || page?.title || "").toLowerCase();
  const blob = `${phase} ${header}`;
  if (page?.training || blob.includes("train")) return "Training";
  if (page?.exam || blob.includes("exam")) return "Exam";
  if (page?.progress?.useAsMaxTasks && page?.progress?.phase === "hit") return "Live";
  return null;
}

function rememberBatchStage(page) {
  const resolved = resolveStage({
    previousStage: state.batchStage,
    page,
    fingerprintChanged: false,
    feedbackPresent: Boolean(page?.feedback && page.feedback.kind && page.feedback.kind !== "none"),
  });
  if (resolved.unresolved && resolved.reason) {
    log(resolved.reason, "warn");
    return state.batchStage;
  }
  const detected = resolved.stage || stageFromPageStatus(page);
  if (detected) {
    if (detected !== state.batchStage) {
      log(`Batch stage: ${state.batchStage} → ${detected}`);
    }
    state.batchStage = detected;
  }
  return state.batchStage || detected || null;
}

async function historyContextFromPage(annId, { preferStage = null } = {}) {
  const page = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
    retries: 1,
    timeoutMs: 5000,
    injectTimeoutMs: 5000,
  }).catch(() => null);
  // Prefer an explicit stage from the submit path (training feedback), then the
  // live page, then the last known batch stage. Never invent "Live" while we
  // already know this session is Training/Exam — that created false Live rows.
  const fromPage = stageFromPageStatus(page);
  if (fromPage) state.batchStage = fromPage;
  const stage =
    preferStage ||
    fromPage ||
    state.batchStage ||
    "Live";

  const p = page?.progress || state.pageStatus?.progress;
  const taskLabel = formatTaskLabel(p, {
    taskIndex: state.taskIndex,
    maxTasks: state.maxTasks,
  });
  const prompt = normalizePrompt(
    state.lastExtract?.prompt || page?.prompt || page?.promptPreview || ""
  );

  return {
    stage,
    taskLabel,
    fingerprint: page?.fingerprint || "",
    prompt,
    progress: p || null,
    page,
  };
}

function historyWinnerConfidence(choice, parse = state.lastParse) {
  const winner = choiceLabel(choice ?? parse?.choice);
  const confidence = parse?.confidenceNote
    ? `${parse.confidence} (${parse.confidenceNote})`
    : parse?.confidence || "—";
  return { winner, confidence };
}

function randomBetween(minMs, maxMs) {
  const lo = Math.max(0, Math.floor(Number(minMs) || 0));
  const hi = Math.max(lo, Math.floor(Number(maxMs) || lo));
  if (hi <= lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/**
 * Random pause before select/submit, scaled to expire time left.
 * More time left → longer possible wait; low time → skip or short wait.
 */
async function paceBeforeAnnotationSubmit(annId) {
  assertRunning();
  const timer = await sendToTab(annId, "ANNOTATION_TIMER", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);
  const page = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);

  if (timer?.expired || timer?.modalVisible || page?.expired || page?.modalVisible) {
    return { delayedMs: 0, skipped: true, reason: "expired" };
  }

  const known = timer?.remainingKnown !== false && timer?.remainingMs != null;
  const remainingMs = known ? Number(timer.remainingMs) : null;
  let delayMs = 0;

  if (!Number.isFinite(remainingMs)) {
    delayMs = randomBetween(SUBMIT_PACE_UNKNOWN_MIN_MS, SUBMIT_PACE_UNKNOWN_MAX_MS);
    log(`Pace before submit: timer unknown — waiting ${formatRemaining(delayMs)}`);
  } else {
    const budget = remainingMs - SUBMIT_PACE_SAFETY_MS;
    if (budget < SUBMIT_PACE_MIN_MS) {
      log(
        `Pace skip: only ${formatRemaining(remainingMs)} left (keep ≥ ${formatRemaining(SUBMIT_PACE_SAFETY_MS)} safety)`
      );
      return { delayedMs: 0, skipped: true, remainingMs, reason: "low-timer" };
    }
    // Use ~20–55% of the spare budget, clamped to min/max pace.
    const lo = Math.max(SUBMIT_PACE_MIN_MS, Math.floor(budget * 0.2));
    const hi = Math.min(SUBMIT_PACE_MAX_MS, Math.floor(budget * 0.55));
    delayMs = randomBetween(lo, hi);
    log(
      `Pace before submit: waiting ${formatRemaining(delayMs)} ` +
        `(${formatRemaining(remainingMs)} left on timer)`
    );
  }

  setPhase(
    "pace",
    `Pacing ${formatRemaining(delayMs)} before submit` +
      (Number.isFinite(remainingMs) ? ` (${formatRemaining(remainingMs)} left)…` : "…")
  );
  await showTabForPhase("pace");

  const deadline = Date.now() + delayMs;
  while (Date.now() < deadline) {
    assertRunning();
    const left = deadline - Date.now();
    await sleep(Math.min(2000, left));
    if (Date.now() >= deadline) break;
    // Bail early if the task expired during the wait.
    const mid = await sendToTab(annId, "ANNOTATION_TIMER", undefined, {
      retries: 1,
      timeoutMs: 4000,
      injectTimeoutMs: 4000,
    }).catch(() => null);
    if (mid?.expired || mid?.modalVisible) {
      log("Pace aborted — task expired during wait", "warn");
      return { delayedMs: delayMs - Math.max(0, deadline - Date.now()), skipped: true, reason: "expired-mid" };
    }
    if (mid?.remainingKnown !== false && Number(mid?.remainingMs) < SUBMIT_PACE_SAFETY_MS) {
      log(
        `Pace cut short — ${formatRemaining(mid.remainingMs)} left (safety ${formatRemaining(SUBMIT_PACE_SAFETY_MS)})`
      );
      break;
    }
  }

  return {
    delayedMs: delayMs,
    skipped: false,
    remainingMs: Number.isFinite(remainingMs) ? remainingMs : null,
  };
}

/**
 * ChatGPT needs ~2 minutes. If this task's expire timer is shorter, do not
 * start extract/paste — wait for expire, click the modal OK, then the next pair.
 */
async function skipTaskIfTimerTooShort(annId) {
  const timer = await sendToTab(annId, "ANNOTATION_TIMER", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);
  const page = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);

  if (timer?.expired || timer?.modalVisible || page?.expired || page?.modalVisible) {
    log("Task already expired at start — click OK and wait for next pair", "warn");
    setPhase("skip_short_timer", "Expired task — clicking OK, waiting for next…");
    await showTabForPhase("skip_short_timer");
    const beforeFp =
      page?.fingerprint ||
      (await sendToTab(annId, "ANNOTATION_FINGERPRINT").catch(() => null))?.fingerprint ||
      `expired-${Date.now()}`;
    try {
      await sendToTab(annId, "ANNOTATION_DISMISS_EXPIRE", undefined, {
        retries: 2,
        timeoutMs: 8000,
        injectTimeoutMs: 8000,
      });
      log('Clicked Task Expired "OK"');
    } catch (err) {
      log(`Expire OK click: ${err?.message || err}`, "warn");
    }
    const wait = await waitForNextAnnotationTask(annId, beforeFp, 16 * 60 * 1000, {
      requireChange: true,
    });
    if (!wait?.ok) {
      throw new Error(wait?.reason || "New task did not appear after expire OK");
    }
    log("New task loaded after expire OK (short/expired skip)");
    return { skipped: true, remainingMs: 0 };
  }

  // Unknown timer text → do not invent "0s left" (that caused endless skip loops).
  if (timer?.remainingKnown === false || timer?.remainingMs == null) {
    log("Timer remaining unknown — continuing (will re-check before select/submit)");
    return { skipped: false, remainingMs: null };
  }
  const remainingMs = Number(timer.remainingMs);
  if (!Number.isFinite(remainingMs)) {
    return { skipped: false, remainingMs: null };
  }
  if (remainingMs >= TASK_MIN_REMAINING_MS) {
    log(
      `Timer OK: ${formatRemaining(remainingMs)} left (≥ ${formatRemaining(TASK_MIN_REMAINING_MS)})`
    );
    return { skipped: false, remainingMs };
  }

  log(
    `Only ${formatRemaining(remainingMs)} left (< ${formatRemaining(TASK_MIN_REMAINING_MS)}) — skip this task; wait expire → OK → next`,
    "warn"
  );
  setPhase(
    "skip_short_timer",
    `Timer ${formatRemaining(remainingMs)} < 2m — waiting to expire, then OK…`
  );
  await showTabForPhase("skip_short_timer");

  const beforeFp =
    page?.fingerprint ||
    (await sendToTab(annId, "ANNOTATION_FINGERPRINT").catch(() => null))?.fingerprint ||
    `short-${Date.now()}`;

  // Wait until this short task expires; waitForNextAnnotationTask clicks OK
  // when the modal appears, then waits for the next live pair.
  const wait = await waitForNextAnnotationTask(annId, beforeFp, 16 * 60 * 1000, {
    requireChange: true,
  });
  if (!wait?.ok) {
    throw new Error(
      wait?.reason || "New task did not appear after skipping short-timer task"
    );
  }
  if (wait.clickedOk) {
    log('Confirmed Task Expired "OK" was clicked during short-timer skip');
  }
  log(
    `Skipped short-timer task — new pair ready after ${Math.round((wait.waitedMs || 0) / 1000)}s`
  );
  return { skipped: true, remainingMs };
}

/**
 * Mid-flow / post-answer: annotation task gone or replaced.
 * Never submit the ChatGPT answer — dismiss expire OK if needed, wait next.
 */
async function discardAndAdvanceToNextTask(annId, reason, detail = {}) {
  const staleFp =
    detail.fingerprint ||
    detail.page?.fingerprint ||
    detail.expectedFingerprint ||
    `stale-${Date.now()}`;
  log(`Stale/expired task (${reason}): not submitting — advance to next live pair`, "warn");
  await clearSavedVisualTask("task change");
  setPhase("stale_recover", "Task expired/changed — clicking OK if needed, waiting…");
  await showTabForPhase("stale_recover");

  if (detail.expired || detail.page?.expired || detail.page?.modalVisible) {
    try {
      const dismissed = await sendToTab(annId, "ANNOTATION_DISMISS_EXPIRE", undefined, {
        retries: 2,
        timeoutMs: 8000,
        injectTimeoutMs: 8000,
      });
      if (dismissed?.dismissed) log('Clicked Task Expired "OK" (stale recover)');
    } catch (err) {
      log(`Expire OK during recover: ${err?.message || err}`, "warn");
    }
  }

  const wait = await waitForNextAnnotationTask(annId, staleFp, 16 * 60 * 1000, {
    requireChange: true,
  });
  if (!wait?.ok) {
    throw new Error(
      wait?.reason || "Could not reach a new live task after discarding stale work"
    );
  }
  if (wait.clickedOk) log('Confirmed expire "OK" during stale recover');
  log("New live task ready after discard");
  state.lastReply = null;
  state.lastParse = null;
  state.parseAttempts = 0;
  emit();
}

async function probeAnnotationStillCurrent(annId, expectedFingerprint) {
  const page = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);
  if (page?.expired || page?.modalVisible) {
    return { ok: false, expired: true, page, fingerprint: page?.fingerprint };
  }
  if (
    expectedFingerprint &&
    page?.fingerprint &&
    page.fingerprint !== expectedFingerprint
  ) {
    return {
      ok: false,
      changed: true,
      page,
      fingerprint: page.fingerprint,
      expectedFingerprint,
    };
  }
  return { ok: true, page, fingerprint: page?.fingerprint };
}

async function loadVisualTaskStates() {
  const data = await chrome.storage.local.get(STORAGE_VISUAL_TASKS);
  return data[STORAGE_VISUAL_TASKS] && typeof data[STORAGE_VISUAL_TASKS] === "object"
    ? data[STORAGE_VISUAL_TASKS]
    : {};
}

async function saveVisualTaskRecord(record) {
  if (!record?.fingerprint) return;
  const all = await loadVisualTaskStates();
  all[record.fingerprint] = record;
  const keys = Object.keys(all);
  if (keys.length > 80) {
    keys
      .sort((a, b) => (all[a]?.timestamps?.created || 0) - (all[b]?.timestamps?.created || 0))
      .slice(0, keys.length - 80)
      .forEach((key) => delete all[key]);
  }
  await chrome.storage.local.set({ [STORAGE_VISUAL_TASKS]: all });
}

async function loadVisualTaskRecord(fingerprint) {
  const all = await loadVisualTaskStates();
  return all[fingerprint] || null;
}

async function clearSavedVisualTask(reason = "task finished") {
  const active = state.activeVisualTask;
  state.activeVisualTask = null;
  state.lastExtract = null;
  if (active?.fingerprint) {
    const all = await loadVisualTaskStates();
    delete all[active.fingerprint];
    await chrome.storage.local.set({ [STORAGE_VISUAL_TASKS]: all });
  }
  await chrome.storage.local.remove(STORAGE_VISUAL_ACTIVE);
  if (active) {
    log(`Cleared saved images and prompt after ${reason}${active.taskNumber ? ` (task ${active.taskNumber})` : ""}`);
  }
}

async function rememberActiveVisualTask(capture, fingerprint = "") {
  if (
    state.activeVisualTask?.taskNumber &&
    capture.taskNumber &&
    state.activeVisualTask.taskNumber !== capture.taskNumber
  ) {
    await clearSavedVisualTask("a different task number appeared");
  }
  state.lastVisualTaskNumber = capture.taskNumber || state.lastVisualTaskNumber || "";
  state.activeVisualTask = {
    taskNumber: capture.taskNumber || "",
    fingerprint,
    originalPrompt: capture.originalPrompt || "",
    translation: capture.translation || "",
    hints: capture.hints || [],
    imageA: capture.imageA,
    imageB: capture.imageB,
    references: capture.references || [],
  };
  await chrome.storage.local.set({
    [STORAGE_VISUAL_ACTIVE]: {
      taskNumber: state.activeVisualTask.taskNumber,
      fingerprint,
      savedAt: Date.now(),
    },
  });
  log(`Saved image pair and prompt for task ${capture.taskNumber || "unnumbered"}`);
}

async function materializeCapturedImage(part, filenameFallback) {
  if (part?.ok && part.base64) {
    return {
      ok: true,
      base64: part.base64,
      mime: part.mime || "image/png",
      filename: part.filename || filenameFallback,
      bytes: visualBase64ToBytes(part.base64),
      width: part.width ?? part.naturalWidth ?? null,
      height: part.height ?? part.naturalHeight ?? null,
      converted: Boolean(part.converted),
      alt: part.alt || "",
      elementId: part.elementId || "",
      role: part.role || "",
      naturalWidth: part.naturalWidth ?? part.width ?? null,
      naturalHeight: part.naturalHeight ?? part.height ?? null,
    };
  }
  if (part?.needsRemoteFetch && part.src) {
    const remote = await fetchImageAsBase64(part.src, part.pageUrl);
    return {
      ok: true,
      base64: remote.base64,
      mime: remote.mime || "image/png",
      filename: filenameFallback,
      bytes: visualBase64ToBytes(remote.base64),
      width: part.width ?? null,
      height: part.height ?? null,
      converted: false,
      alt: part.alt || "",
      elementId: part.elementId || "",
      role: part.role || "",
    };
  }
  return { ok: false, reason: part?.reason || `original bytes unavailable for ${filenameFallback}` };
}

async function captureVisualForTwoTurn(annId) {
  const captured = await sendToTab(annId, "ANNOTATION_CAPTURE_VISUAL", undefined, {
    retries: 2,
    timeoutMs: 90000,
    injectTimeoutMs: 4000,
  });
  if (!captured?.ok) throw new Error(captured?.reason || "visual capture failed");

  const imageA = await materializeCapturedImage(captured.imageA, "image-A.png");
  const imageB = await materializeCapturedImage(captured.imageB, "image-B.png");
  if (!imageA.ok || !imageB.ok) {
    throw new Error(imageA.reason || imageB.reason || "missing original candidate bytes");
  }
  if (imageA.converted || imageB.converted) {
    throw new Error("candidate capture converted original bytes — blocked");
  }

  const references = [];
  for (let i = 0; i < (captured.references || []).length; i++) {
    const ref = await materializeCapturedImage(captured.references[i], `reference-${i + 1}.png`);
    if (!ref.ok) throw new Error(ref.reason || `missing reference ${i + 1}`);
    references.push(ref);
  }

  return {
    ...captured,
    imageA,
    imageB,
    references,
    stage: captured.stage || state.batchStage || null,
  };
}

async function sendVisualTurn(gptId, { turn, text, attachments, expectedCount }) {
  await ensureChatgptIdleForPaste(gptId, { label: `turn ${turn} attach` });
  const clear = await sendToTab(gptId, "CHATGPT_CLEAR_COMPOSER", undefined, {
    retries: 2,
    timeoutMs: 30000,
    injectTimeoutMs: 15000,
  });
  if (!clear?.ok) return { ok: false, reason: clear?.reason || "failed to clear ChatGPT composer" };

  for (let i = 0; i < attachments.length; i++) {
    assertRunning();
    const img = attachments[i];
    if ((img.base64 || "").length > IMAGE_MAX_BASE64_CHARS) {
      return {
        ok: false,
        reason: `${img.filename} exceeds the message size limit and cannot be compressed for two-turn transmission`,
      };
    }
    setPhase("paste", `Attaching ${img.filename} (${i + 1}/${attachments.length})…`);
    let result = await sendToTab(
      gptId,
      "CHATGPT_ATTACH_IMAGE",
      {
        base64: img.base64,
        mime: img.mime || "image/png",
        filename: img.filename,
      },
      { retries: 1, retryDelayMs: 1000, timeoutMs: 90000, injectTimeoutMs: 15000 }
    );
    if (!result?.ok) {
      try {
        const snap = await sendToTab(gptId, "CHATGPT_COMPOSER_SNAPSHOT", undefined, {
          retries: 1,
          timeoutMs: 8000,
          injectTimeoutMs: 6000,
        }).catch(() => null);
        result = await attachImageViaMainWorld(gptId, img, snap?.attachmentCount ?? i);
      } catch (err) {
        result = { ok: false, reason: String(err?.message || err) };
      }
    }
    if (!result?.ok) {
      return { ok: false, reason: result?.reason || `failed attaching ${img.filename}` };
    }
    if (i < attachments.length - 1) await sleep(PASTE_GAP_MS);
  }

  if (attachments.length) {
    const settled = await sendToTab(
      gptId,
      "CHATGPT_WAIT_UPLOADS",
      { expectedCount: expectedCount ?? attachments.length, timeoutMs: 45000 },
      { retries: 1, timeoutMs: 60000, injectTimeoutMs: 10000 }
    );
    if (!settled?.ok) {
      return { ok: false, reason: settled?.reason || "upload did not finish" };
    }
    const zipAttach = attachments.every(
      (item) => item?.mime === "application/zip" || /\.zip$/i.test(item?.filename || "")
    );
    if (zipAttach) {
      if ((settled.attachmentCount ?? 0) < 1) {
        return { ok: false, reason: "ZIP attachment did not finish" };
      }
    } else if ((settled.attachmentCount ?? 0) !== attachments.length) {
      return {
        ok: false,
        reason: `attachment count ${settled.attachmentCount} does not match expected ${attachments.length}`,
      };
    }
  }

  const inserted = await sendToTab(
    gptId,
    "CHATGPT_INSERT_TEXT",
    { prompt: text },
    { retries: 2, timeoutMs: 60000, injectTimeoutMs: 15000 }
  );
  if (!inserted?.ok) return { ok: false, reason: inserted?.reason || "failed to insert turn text" };

  if (state.mode === MODES.STEP) {
    setPhase("confirm_paste", `Confirm Turn ${turn} paste, then Continue (or Retry).`);
    const action = await waitForConfirm("paste", {
      promptPreview: text.slice(0, 240),
      imageCount: attachments.length,
      workflow: state.workflow,
      turn,
    });
    if (action === "retry") return { ok: false, reason: "retry requested", retry: true };
    if (action === "stop") throw new Error("Stopped by user");
  }

  const names = await sendToTab(gptId, "CHATGPT_ATTACHMENT_LIST", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);
  const attachedNames = names?.attachmentNames || [];

  const before = await sendToTab(gptId, "CHATGPT_MESSAGE_COUNT", undefined, {
    timeoutMs: 15000,
    injectTimeoutMs: 20000,
  });
  setPhase("send", `Sending Turn ${turn}…`);
  const sent = await sendToTab(gptId, "CHATGPT_SEND", undefined, {
    timeoutMs: 30000,
    injectTimeoutMs: 20000,
  });
  if (!sent?.ok) return { ok: false, reason: sent?.reason || "send failed" };

  const conv = await sendToTab(gptId, "CHATGPT_CONVERSATION", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);
  return {
    ok: true,
    previousCount: before?.messageCount ?? 0,
    conversationId: conv?.conversationId || null,
    attachmentCount: expectedCount ?? attachments.length,
    attachmentNames: attachedNames,
    messageId: `${turn}-${Date.now()}`,
  };
}

async function waitVisualTurn(gptId, turn, previousCount) {
  setPhase("wait_reply", `Waiting for Turn ${turn} evaluation…`);
  const expect =
    turn === 1
      ? ["Step\\s*1\\s*Winner|Safety\\s*:"]
      : ["Final\\s*Decision|Winner\\s*:"];
  const reply = await sendToTab(
    gptId,
    "CHATGPT_WAIT_REPLY",
    {
      previousCount: previousCount ?? 0,
      timeoutMs: CHAT_REPLY_TIMEOUT_MS,
      hardTimeoutMs: CHAT_REPLY_HARD_TIMEOUT_MS,
      expect,
      waitForComplete: true,
    },
    {
      retries: 1,
      timeoutMs: Math.max(CHAT_REPLY_HARD_TIMEOUT_MS + 15000, 120000),
      injectTimeoutMs: 20000,
    }
  );
  return reply;
}

let lastVisualPreviousCount = 0;

async function evaluateVisualTwoTurn(annId, gptId, extract) {
  const captured = await captureVisualForTwoTurn(annId);
  await rememberActiveVisualTask(captured);
  const capture = {
    ...captured,
    originalPrompt: state.activeVisualTask.originalPrompt,
    translation: state.activeVisualTask.translation,
    hints: state.activeVisualTask.hints,
    imageA: state.activeVisualTask.imageA,
    imageB: state.activeVisualTask.imageB,
    references: state.activeVisualTask.references,
    taskNumber: state.activeVisualTask.taskNumber,
  };
  state.lastExtract = {
    ...extract,
    prompt: capture.rawPrompt || extract.prompt,
    visualCapture: {
      originalPrompt: capture.originalPrompt,
      translation: capture.translation,
      stage: capture.stage,
      taskId: capture.taskId,
      taskNumber: capture.taskNumber,
    },
  };

  const ping = await sendToTab(gptId, "CHATGPT_PING", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);
  const timer = await sendToTab(annId, "ANNOTATION_TIMER", undefined, {
    retries: 1,
    timeoutMs: 8000,
    injectTimeoutMs: 8000,
  }).catch(() => null);

  const fallback = shouldFallbackToLegacy({
    remainingMs: timer?.remainingMs,
    remainingKnown: timer?.remainingKnown !== false && timer?.remainingMs != null,
    attachmentSupported: ping?.hasFileInput !== false,
    imageInput: state.imageInput,
    allowLegacyFallback: state.allowLegacyFallback !== false,
  });
  if (fallback.blocked) {
    throw new Error(`${fallback.reason} — enable logged legacy fallback or switch workflow`);
  }
  if (fallback.fallback) {
    log(
      `Legacy single-turn fallback: ${fallback.reason}. This path is not prompt-blind.`,
      "warn"
    );
    return { fallback: true, reason: fallback.reason, promptBlind: false };
  }

  const adapter = {
    log,
    persist: saveVisualTaskRecord,
    load: loadVisualTaskRecord,
    cancelled: () => state.stopRequested,
    currentTaskNumber: async () => {
      const page = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
        retries: 1,
        timeoutMs: 8000,
        injectTimeoutMs: 8000,
      }).catch(() => null);
      return page?.taskNumber || "";
    },
    currentFingerprint: async () => {
      const again = await captureVisualForTwoTurn(annId);
      const id = await buildTaskFingerprint({
        taskId: [again.taskNumber || "", again.taskId || ""].filter(Boolean).join("|"),
        imageA: again.imageA,
        imageB: again.imageB,
        prompt: again.originalPrompt || "",
        references: again.references || [],
      });
      return id.fingerprint;
    },
    currentConversationId: async () => {
      const conv = await sendToTab(gptId, "CHATGPT_CONVERSATION", undefined, {
        retries: 1,
        timeoutMs: 8000,
        injectTimeoutMs: 8000,
      }).catch(() => null);
      return conv?.conversationId || null;
    },
    ensureConversation: async (record) => {
      if (record?.conversationId) return { conversationId: record.conversationId };
      const conversationId = await adapter.currentConversationId();
      log("Using the existing ChatGPT conversation for this task");
      return { conversationId };
    },
    sendTurn: async (payload) => {
      const sent = await sendVisualTurn(gptId, payload);
      lastVisualPreviousCount = sent?.previousCount ?? 0;
      return sent;
    },
    waitTurn: async ({ turn }) => waitVisualTurn(gptId, turn, lastVisualPreviousCount),
  };

  const result = await runTwoTurnEvaluation(adapter, capture);
  if (result?.fingerprint && state.activeVisualTask) {
    state.activeVisualTask.fingerprint = result.fingerprint;
  }
  if (result?.retry) return evaluateVisualTwoTurn(annId, gptId, extract);
  if (!result?.ok) await clearSavedVisualTask("evaluation stopped");
  return result;
}

async function runOneTask({ preserveParseAttempts = false } = {}) {
  assertRunning();
  const annId = state.annotationTabId;
  const gptId = state.chatgptTabId;

  // New task: drop the previous task's reply/parse so the panel doesn't show
  // a stale "Winner: …" while this task is still pasting / thinking.
  // Auto-retry of the same task keeps parseAttempts so we only resend once.
  state.lastReply = null;
  state.lastParse = null;
  if (!preserveParseAttempts) {
    state.parseAttempts = 0;
    state.tieNudges = 0;
  }
  emit();

  // Training guard: never extract/paste while a feedback banner or
  // "To the next task!" is still on screen — that was re-loading the same
  // (or preloaded next) sample into ChatGPT before the site advanced.
  const pendingFb = await sendToTab(annId, "ANNOTATION_FEEDBACK").catch(() => null);
  if (
    pendingFb &&
    (pendingFb.kind === "correct" ||
      pendingFb.kind === "wrong" ||
      pendingFb.hasNextTask)
  ) {
    log(
      `Training feedback still on page (${pendingFb.kind}) — resolving before a new ChatGPT paste`,
      "warn"
    );
    const fpNow =
      pendingFb.fingerprint ||
      (await sendToTab(annId, "ANNOTATION_FINGERPRINT").catch(() => null))?.fingerprint ||
      `feedback-${Date.now()}`;
    const historySnap = await historyContextFromPage(annId, {
      preferStage:
        state.batchStage === "Exam"
          ? "Exam"
          : state.batchStage === "Training"
            ? "Training"
            : null,
    });
    historySnap.fingerprint = fpNow || historySnap.fingerprint;
    historySnap.prompt = normalizePrompt(
      state.lastExtract?.prompt || historySnap.prompt || ""
    );
    return handleAfterSubmit({
      annId,
      gptId,
      fpBefore: fpNow,
      submittedChoice: state.lastParse?.choice || "A",
      retryDepth: 0,
      previousFeedbackText: null,
      historySnap,
    });
  }

  // Training/exam stage-update modal blocks extract/select until dismissed.
  // Loop: next sample is often already under #engineMsgModal; one pass can miss it.
  {
    for (let i = 0; i < 3; i++) {
      const stage = await handleStageModalIfPresent(annId, gptId);
      if (stage?.dismissed || stage?.pasted) {
        // Modal may swap the underlying sample — restart cleanly on the new stage.
        return runOneTask();
      }
      const still = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
        retries: 1,
        timeoutMs: 4000,
        injectTimeoutMs: 4000,
      }).catch(() => null);
      if (!still?.stageModal) break;
      log("Stage modal still open after handle — retrying…", "warn");
      await sleep(800);
    }
    const blocked = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
      retries: 1,
      timeoutMs: 4000,
      injectTimeoutMs: 4000,
    }).catch(() => null);
    if (blocked?.stageModal) {
      throw new Error(
        `Stage update modal still open (${blocked.stageModalId || "modal"}) — could not paste/dismiss`
      );
    }
  }

  // Too little expire time left for a ~2min ChatGPT run → skip this pair.
  const timerGate = await skipTaskIfTimerTooShort(annId);
  if (timerGate.skipped) {
    return runOneTask();
  }

  setPhase(
    "wait_images",
    `Task ${state.taskIndex + 1}: checking image/prompt load every ${IMAGE_LOAD_POLL_MS / 1000}s…`
  );
  log(`Polling page/image load every ${IMAGE_LOAD_POLL_MS / 1000}s…`);
  const load = await sendToTab(annId, "ANNOTATION_WAIT_IMAGES", {
    minMs: IMAGE_LOAD_MIN_MS,
    maxMs: IMAGE_LOAD_MAX_MS,
    pollMs: IMAGE_LOAD_POLL_MS,
  });
  if (!load?.ok) {
    throw new Error(
      load?.reason ||
        `images/prompt not ready (img1=${load?.img1} img2=${load?.img2} prompt=${load?.promptReady})`
    );
  }
  log(
    `Content ready after ${Math.round((load.waitedMs || 0) / 1000)}s (refs=${load.refCount})`
  );

  assertRunning();
  setPhase("extract", `Task ${state.taskIndex + 1}: extracting prompt & images…`);
  await showTabForPhase("extract");
  const extract = await sendToTab(annId, "ANNOTATION_EXTRACT");
  if (!extract?.ok) throw new Error(extract?.reason || "extract failed");
  state.lastExtract = extract;
  if (extract.taskKind && Object.values(TASK_TYPES).includes(extract.taskKind)) {
    if (extract.taskKind !== state.taskType) {
      state.taskType = extract.taskKind;
      await chrome.storage.local.set({ taskType: state.taskType });
    }
  }
  log(
    `Extracted prompt (${extract.prompt.length} chars), refs=${extract.references.length}, type=${state.taskType}, images=${IMAGE_INPUT_LABELS[state.imageInput] || state.imageInput}`
  );

  let visualEval = null;
  if (state.taskType === TASK_TYPES.VISUAL && state.workflow === WORKFLOW.TWO_TURN) {
    setPhase("fetch_images", "Capturing original candidate bytes for two-turn evaluation…");
    visualEval = await evaluateVisualTwoTurn(annId, gptId, extract);
    if (visualEval?.fallback) {
      visualEval = null;
    } else if (!visualEval?.ok) {
      const reason = visualEval?.reason || "two-turn evaluation failed";
      log(reason, "warn");
      if (state.mode === MODES.STEP || visualEval?.needsReconciliation) {
        setPhase("confirm_retry_parse", `${reason}. Retry or Stop to reconcile.`);
        const action = await waitForConfirm("parse_fail", { reason });
        if (action === "retry") return runOneTask();
      }
      throw new Error(reason);
    } else if (visualEval.choice !== "A" && visualEval.choice !== "B") {
      throw new Error("two-turn evaluation produced no final Image 1 or Image 2 winner");
    } else {
      log(
        visualEval.safetyGate
          ? `Safety gate recorded → ${visualEval.choice === "B" ? "Image 2" : "Image 1"}`
          : `Final evaluation recorded → ${visualEval.choice === "B" ? "Image 2" : "Image 1"}`
      );
    }
  }

  const useLinks = state.imageInput === IMAGE_INPUT.LINKS;
  const useZip = state.imageInput === IMAGE_INPUT.ZIP;
  let images = [];
  let linkItems = [];
  let zipFile = null;
  let reply = null;

  if (!visualEval) {

  assertRunning();
  if (useLinks) {
    setPhase("fetch_images", "Capturing + rehosting images…");
    linkItems = await buildRehostedLinkPayload(extract, annId);
  } else if (useZip) {
    setPhase("fetch_images", "Downloading images for task.zip…");
    images = await buildImagePayload(extract, annId);
    zipFile = await buildTaskZipFromImages(images);
  } else {
    setPhase("fetch_images", "Downloading images for ChatGPT paste…");
    images = await buildImagePayload(extract, annId);
  }

  // Expire during capture/zip: abort before burning a ChatGPT paste.
  {
    const mid = await probeAnnotationStillCurrent(annId, extract.fingerprint);
    if (!mid.ok) {
      await discardAndAdvanceToNextTask(
        annId,
        mid.expired ? "expired during image capture" : "changed during image capture",
        { ...mid, expectedFingerprint: extract.fingerprint }
      );
      return runOneTask();
    }
  }

  // Step 1: paste into ChatGPT
  assertRunning();
  setPhase("paste", "Connecting to ChatGPT…");
  let ready;
  try {
    ready = await ensureChatgptReady(gptId);
    log(
      `ChatGPT ready (composer=${Boolean(ready?.hasComposer)} busy=${Boolean(ready?.busy)} url=${(ready?.url || "").slice(0, 60)})`
    );
  } catch (err) {
    throw new Error(
      `Cannot reach ChatGPT tab: ${err?.message || err}. Keep a chatgpt.com chat open, refresh it once after extension reload, then Start again.`
    );
  }

  // All paste helpers wait for idle themselves; log intent here.
  if (ready?.busy) {
    log("ChatGPT still generating — will wait for idle before paste", "warn");
  }

  assertRunning();
  setPhase(
    "paste",
    useLinks
      ? "Pasting image links + prompt into ChatGPT…"
      : useZip
        ? `Attaching ${ZIP_TASK_FILENAME} + prompt into ChatGPT…`
        : "Pasting prompt + images into ChatGPT…"
  );
  await showTabForPhase("paste");

  const taskNumber = extract.taskNumber || state.lastVisualTaskNumber || "";
  if (taskNumber) state.lastVisualTaskNumber = taskNumber;
  const taskPrompt = withTaskNumber(taskNumber, withEvalSuffix(extract.prompt));
  const paste = useLinks
    ? await pastePromptAndImageLinks(
        gptId,
        taskPrompt,
        linkItems
      )
    : useZip
      ? await pastePromptAndZip(
          gptId,
          taskPrompt,
          zipFile
        )
      : await pastePromptAndImages(
          gptId,
          taskPrompt,
          images
        );
  if (!paste?.ok) {
    throw new Error(
      paste?.detail ||
        paste?.reason ||
        (useLinks
          ? `paste failed (links=${paste?.linkCount ?? "?"}/${linkItems.length})`
          : useZip
            ? `paste failed (zip attachments=${paste?.attachmentCount ?? "?"}/1)`
            : `paste failed (attachments=${paste?.attachmentCount ?? "?"}/${images.length})`)
    );
  }
  if (useLinks) {
    if ((paste.linkCount ?? 0) !== linkItems.length) {
      throw new Error(
        `paste incomplete: composer has ${paste.linkCount}/${linkItems.length} links — not sending`
      );
    }
  } else if (useZip) {
    if ((paste.attachmentCount ?? 0) < 1) {
      throw new Error("paste incomplete: task.zip not attached — not sending");
    }
  } else if ((paste.attachmentCount ?? 0) !== images.length) {
    throw new Error(
      `paste incomplete: composer has ${paste.attachmentCount}/${images.length} images — not sending`
    );
  }
  if ((paste.textLength ?? 0) < 10) {
    throw new Error("paste incomplete: prompt text missing in composer — not sending");
  }
  if (useLinks) {
    log(
      `Pasted into ChatGPT composer (links=${paste.linkCount}/${linkItems.length}, text=${paste.textLength} chars, no file uploads)`
    );
  } else if (useZip) {
    log(
      `Pasted into ChatGPT composer (zip=${ZIP_TASK_FILENAME}, members=${(paste.members || []).join(", ")}, text=${paste.textLength} chars)`
    );
  } else {
    log(
      `Pasted into ChatGPT composer (attachments=${paste.attachmentCount}/${images.length}, text=${paste.textLength} chars)`
    );
    const perImage = (paste.attached || [])
      .map((a) => `#${a.index + 1} ${a.method || "?"} ${Math.round((a.ms || 0) / 100) / 10}s`)
      .join(", ");
    if (perImage) log(`Paste timing: ${perImage}`);
  }

  if (state.mode === MODES.STEP) {
    setPhase("confirm_paste", "Confirm paste looks correct, then Continue (or Retry).");
    const action = await waitForConfirm("paste", {
      promptPreview: extract.prompt.slice(0, 240),
      imageCount: useLinks
        ? linkItems.length
        : useZip
          ? 1
          : images.length,
      imageInput: state.imageInput,
      zipMembers: useZip ? zipFile?.members : undefined,
    });
    if (action === "retry") {
      log("Retry paste requested");
      return runOneTask();
    }
    if (action === "stop") throw new Error("Stopped by user");
  }

  assertRunning();
  setPhase("send", "Sending ChatGPT message…");
  const before = await sendToTab(gptId, "CHATGPT_MESSAGE_COUNT", undefined, {
    timeoutMs: 15000,
    injectTimeoutMs: 20000,
  });
  const sent = await sendToTab(gptId, "CHATGPT_SEND", undefined, {
    timeoutMs: 30000,
    injectTimeoutMs: 20000,
  });
  if (!sent?.ok) throw new Error(sent?.reason || "send failed");

  setPhase("wait_reply", "Waiting for ChatGPT (thinking/streaming)…");
  reply = await sendToTab(
    gptId,
    "CHATGPT_WAIT_REPLY",
    {
      previousCount: before?.messageCount ?? 0,
      timeoutMs: CHAT_REPLY_TIMEOUT_MS,
      hardTimeoutMs: CHAT_REPLY_HARD_TIMEOUT_MS,
    },
    {
      retries: 2,
      timeoutMs: Math.max(CHAT_REPLY_HARD_TIMEOUT_MS + 15000, 120000),
      injectTimeoutMs: 20000,
    }
  );
  if (!reply?.ok) {
    const preview = String(reply?.text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
    if (preview) log(`Unusable reply preview: ${preview}`, "warn");

    const looksPlanning =
      /\b(i['’]ll|i will|let me)\b.{0,120}\b(compare|check|analy[sz]e|look|inspect|review|evaluate)\b/i.test(
        preview
      ) || /ChatGPT\s*(disse|said)\s*:/i.test(preview);
    const stillWorking =
      Boolean(reply?.interim) ||
      Boolean(reply?.stillGenerating) ||
      (looksPlanning && /no Winner\/Confidence/i.test(reply?.reason || ""));

    // Interim/planning only — wait more in ALL modes (including step).
    // Do not bump parseAttempts here so nudge/re-paste can still run once.
    if ((state.parseAttempts || 0) < 1 && stillWorking) {
      log(
        `ChatGPT reply unfinished (${reply?.reason || "incomplete"}) — waiting longer (no re-paste)…`,
        "warn"
      );
      setPhase("wait_reply", "Still waiting for Winner/Confidence…");
      const more = await sendToTab(
        gptId,
        "CHATGPT_WAIT_REPLY",
        {
          previousCount: before?.messageCount ?? 0,
          timeoutMs: CHAT_REPLY_TIMEOUT_MS,
          hardTimeoutMs: CHAT_REPLY_HARD_TIMEOUT_MS,
        },
        {
          retries: 1,
          timeoutMs: Math.max(CHAT_REPLY_HARD_TIMEOUT_MS + 15000, 120000),
          injectTimeoutMs: 20000,
        }
      );
      reply = more?.ok ? more : more || reply;
    }

    const finishedJunk =
      !reply?.ok &&
      (Boolean(reply?.finishedUnusable) ||
        Boolean(reply?.feedbackEcho) ||
        (/no Winner\/Confidence/i.test(reply?.reason || "") &&
          !reply?.interim &&
          !reply?.stillGenerating));

    // Finished text without Winner/Confidence (often a training-feedback echo):
    // nudge once, then full re-paste if needed.
    if (
      !reply?.ok &&
      state.mode !== MODES.STEP &&
      (state.parseAttempts || 0) < 1 &&
      finishedJunk
    ) {
      state.parseAttempts = 1;
      // Prefer waiting / safe nudge over a blind full re-paste while GPT may still be working.
      {
        const probe = await probeChatgptReply(gptId);
        if (probe?.busy || probe?.interim) {
          log(
            `ChatGPT still ${probe.busyReason || "working"} after incomplete read — waiting (no nudge paste)…`,
            "warn"
          );
          const more = await waitForExistingChatgptReply(
            gptId,
            before?.messageCount ?? 0
          );
          if (more?.ok) reply = more;
          else reply = more || reply;
        } else {
          log(
            `ChatGPT finished without Winner/Confidence` +
              (reply?.feedbackEcho ? " (training-feedback echo)" : "") +
              ` — nudging for answer format…`,
            "warn"
          );
          const nudged = await nudgeChatgptForAnswer(gptId, {
            previousCount: before?.messageCount ?? 0,
          });
          if (nudged?.ok) {
            reply = nudged;
          } else {
            log(
              `Nudge failed (${nudged?.reason || "no reply"}) — auto-retry paste+send once…`,
              "warn"
            );
            return runOneTask({ preserveParseAttempts: true });
          }
        }
      }
    } else if (!reply?.ok && state.mode !== MODES.STEP && (state.parseAttempts || 0) < 1) {
      state.parseAttempts = 1;
      // Last chance: if GPT is busy, wait instead of immediately re-pasting the whole task.
      {
        const probe = await probeChatgptReply(gptId);
        if (probe?.busy || probe?.interim || probe?.complete) {
          log(
            probe?.complete
              ? "Answer appeared before re-paste — using it"
              : `ChatGPT still ${probe.busyReason || "working"} — waiting before any re-paste…`,
            "warn"
          );
          if (probe?.complete && probe?.text) {
            reply = {
              ok: true,
              text: probe.text,
              messageCount: probe.messageCount,
              waitedMs: 0,
              early: true,
              fromProbe: true,
            };
          } else {
            const more = await waitForExistingChatgptReply(
              gptId,
              before?.messageCount ?? 0
            );
            if (more?.ok) reply = more;
            else {
              log(
                `Wait after unusable reply failed (${more?.reason || "no reply"}) — auto-retry paste+send once…`,
                "warn"
              );
              return runOneTask({ preserveParseAttempts: true });
            }
          }
        } else {
          log(
            `ChatGPT reply unusable (${reply?.reason || "no reply"}) — auto-retry paste+send once…`,
            "warn"
          );
          return runOneTask({ preserveParseAttempts: true });
        }
      }
    } else if (!reply?.ok) {
      throw new Error(
        `${reply?.reason || "no reply"}` +
          (reply?.sawThinking ? " [saw Thinking]" : "") +
          (reply?.sawStreaming ? " [saw streaming]" : "")
      );
    }
  }
  state.lastReply = reply.text;
  log(
    `Got reply (${reply.text.length} chars) in ${Math.round((reply.waitedMs || 0) / 1000)}s` +
      (reply.sawThinking ? ", after Thinking" : "") +
      (reply.sawStreaming ? ", after streaming" : "") +
      (reply.early
        ? reply.stillGenerating
          ? " — answer lines detected early, not waiting for the rest"
          : " — answer lines detected"
        : "")
  );

  }

  let parsed = visualEval
    ? {
        ok: true,
        choice: visualEval.choice,
        tie: false,
        confidence: visualEval.confidence || null,
        confidenceNote: visualEval.safetyGate ? "Safety Gate" : null,
        raw: visualEval.parsed?.raw || "",
        winnerLabel: visualEval.parsed?.winnerLabel || null,
        twoTurn: true,
      }
    : parseEvaluationReply(reply.text);
  state.lastParse = parsed;
  if (visualEval) {
    state.lastReply = visualEval.parsed?.raw || "";
  }

  if (!parsed.ok) {
    const preview = String(reply.text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
    log(`Parse failed: ${parsed.reason}`, "warn");
    if (preview) log(`Reply preview: ${preview}`, "warn");

    // Never re-paste while ChatGPT may still be expanding an interim ack.
    const looksInterim =
      reply.interim ||
      reply.stillGenerating ||
      /^(O\s+)?ChatGPT\s*(disse|said)/i.test(preview) ||
      /\b(i('ll| will)|let me).{0,80}\b(compare|check|analy)/i.test(preview);

    if (state.mode !== MODES.STEP && (state.parseAttempts || 0) < 1 && looksInterim) {
      state.parseAttempts = 1;
      log(
        "Parsed interim/status bubble — waiting for final Winner/Confidence (no re-paste)…",
        "warn"
      );
      setPhase("wait_reply", "Waiting for final ChatGPT answer…");
      const more = await sendToTab(
        gptId,
        "CHATGPT_WAIT_REPLY",
        {
          previousCount: before?.messageCount ?? 0,
          timeoutMs: CHAT_REPLY_TIMEOUT_MS,
          hardTimeoutMs: CHAT_REPLY_HARD_TIMEOUT_MS,
        },
        {
          retries: 1,
          timeoutMs: Math.max(CHAT_REPLY_HARD_TIMEOUT_MS + 15000, 120000),
          injectTimeoutMs: 20000,
        }
      );
      if (more?.ok) {
        state.lastReply = more.text;
        reply = more;
        parsed = parseEvaluationReply(more.text);
        state.lastParse = parsed;
      }
    }

    if (!parsed.ok) {
      if (state.mode !== MODES.STEP && (state.parseAttempts || 0) < 1) {
        state.parseAttempts = 1;
        log("Auto-retrying ChatGPT paste+send after unreadable reply…", "warn");
        return runOneTask({ preserveParseAttempts: true });
      }

      state.parseAttempts = (state.parseAttempts || 0) + 1;
      setPhase("confirm_retry_parse", "Could not parse reply. Retry chat or Stop.");
      const action = await waitForConfirm("parse_fail", {
        reason: parsed.reason,
        reply: reply.text,
      });
      if (action === "retry") {
        state.parseAttempts = 0;
        return runOneTask();
      }
      throw new Error("Stopped after unreadable ChatGPT reply");
    }
  }
  state.parseAttempts = 0;

  // Visual Excellence has no tie. Ask once for a real winner before confirm/skip.
  if (
    state.taskType === TASK_TYPES.VISUAL &&
    parsed.ok &&
    isTie(parsed) &&
    (state.tieNudges || 0) < 1
  ) {
    state.tieNudges = 1;
    log(
      "Tie is not allowed on Visual Excellence — asking ChatGPT to pick Image 1 or Image 2",
      "warn"
    );
    const nudged = await nudgeChatgptForAnswer(gptId, {
      previousCount: reply?.messageCount || 0,
      instruction:
        `Your previous answer was a Tie. This project does not allow a tie. ` +
        `Re-judge the SAME images already in this chat and pick Image 1 or Image 2.\n\n` +
        `Winner: Image 1\nor\nWinner: Image 2\n` +
        `Confidence: High  (or Extra High / Medium / Low / Extra Low)`,
    });
    if (nudged?.text) {
      state.lastReply = nudged.text;
      reply = nudged;
      parsed = parseEvaluationReply(nudged.text);
      state.lastParse = parsed;
    }
  }

  if (state.taskType === TASK_TYPES.VISUAL && (!parsed.ok || isTie(parsed))) {
    const reason = isTie(parsed)
      ? "Tie is not allowed on Visual Excellence — pick Image 1 or Image 2"
      : parsed.reason || "unreadable Visual Excellence reply";
    log(reason, "warn");
    if (state.mode === MODES.AUTO) {
      throw new Error(reason);
    }
    setPhase("confirm_retry_parse", `${reason}. Retry chat or Stop.`);
    const action = await waitForConfirm("parse_fail", {
      reason,
      reply: state.lastReply || reply?.text,
    });
    if (action === "retry") {
      state.parseAttempts = 0;
      state.tieNudges = 0;
      return runOneTask();
    }
    throw new Error("Stopped after Visual Excellence reply without a winner");
  }

  const confLabel = parsed.confidenceNote
    ? `${parsed.confidence} (${parsed.confidenceNote})`
    : parsed.confidence;
  log(
    parsed.tie
      ? `Parsed → Tie (neither better), Confidence: ${confLabel}`
      : `Parsed → ${choiceLabel(parsed.choice)}, Confidence: ${confLabel}`
  );

  if (state.mode === MODES.STEP) {
    setPhase(
      "confirm_answer",
      parsed.tie
        ? `Confirm Tie / ${confLabel} (will skip & wait expire)`
        : `Confirm: ${choiceLabel(parsed.choice)} / ${confLabel}`
    );
    const action = await waitForConfirm("answer", {
      ...parsed,
      choiceLabel: choiceLabel(parsed.choice),
    });
    if (action === "retry") return runOneTask();
    if (action === "stop") throw new Error("Stopped by user");
  }

  if (
    isExtraLow(parsed.confidence) ||
    (isTie(parsed) && state.taskType !== TASK_TYPES.VISUAL)
  ) {
    const why = isTie(parsed) ? "Winner is Tie" : "Confidence Extra Low";
    // SBS UI has no Tie control — still skip & wait expire (same as Extra Low).
    // Visual Excellence never reaches this on a tie: that project must pick a winner.
    log(`${why} → skip selection, wait for task expiry`, "warn");
    setPhase("skip_expire", `${why}: waiting for task to expire / next pair…`);
    const wait = await waitForNextAnnotationTask(
      annId,
      extract.fingerprint,
      16 * 60 * 1000,
      { requireChange: true }
    );
    if (!wait?.ok) throw new Error(wait?.reason || "expire wait failed");
    log(`New task appeared after skip (${why})`);
    return { skipped: true };
  }

  async function ensureAnswerMatchesCurrentTask(stage) {
    const gate = await probeAnnotationStillCurrent(annId, extract.fingerprint);
    if (!gate.ok) {
      log(
        `Task ${gate.expired ? "expired" : "changed"} before ${stage} — discarding ChatGPT answer`,
        "warn"
      );
      return gate;
    }
    const page = gate.page;
    if (
      extract.progressCompleted != null &&
      page?.progress?.useAsMaxTasks &&
      page?.progress?.completed != null &&
      Number(page.progress.completed) !== Number(extract.progressCompleted)
    ) {
      log(
        `HIT progress moved before ${stage} (${extract.progressCompleted} → ${page.progress.completed}) — restarting`,
        "warn"
      );
      return { ok: false, changed: true, page };
    }
    return { ok: true, page };
  }

  async function recoverFromStaleAnswer(reason, detail = {}) {
    await discardAndAdvanceToNextTask(annId, reason, {
      ...detail,
      fingerprint: detail.fingerprint || extract.fingerprint,
      expectedFingerprint: extract.fingerprint,
    });
    return runOneTask();
  }

  assertRunning();
  // Random delay scaled to expire time — avoid slamming site/ChatGPT when plenty of time left.
  {
    const paced = await paceBeforeAnnotationSubmit(annId);
    if (paced?.reason === "expired" || paced?.reason === "expired-mid") {
      return recoverFromStaleAnswer("expired during submit pace", paced);
    }
  }
  {
    const gate = await ensureAnswerMatchesCurrentTask("select");
    if (!gate.ok) {
      return recoverFromStaleAnswer(
        gate.expired ? "expired before select" : "task changed before select",
        gate
      );
    }
  }
  setPhase("select", `Selecting ${choiceLabel(parsed.choice)} on annotation page…`);
  await showTabForPhase("select");
  const sel = await sendToTab(annId, "ANNOTATION_SELECT", {
    choice: parsed.choice,
    expectedFingerprint: extract.fingerprint,
  });
  if (sel?.changed || sel?.expired) {
    return recoverFromStaleAnswer(
      sel.expired ? "expired at select" : "task changed at select",
      sel
    );
  }
  if (!sel?.ok || sel?.selected === false) {
    throw new Error(sel?.reason || "select failed — Image 1/2 pick button not set");
  }
  log(
    `Selected ${choiceLabel(parsed.choice)}` +
      (sel.label ? ` (${sel.label})` : "") +
      (sel.category ? ` category=${sel.category}` : "") +
      " (task fingerprint verified)"
  );

  if (state.mode === MODES.STEP) {
    setPhase("confirm_select", `Confirm selection ${choiceLabel(parsed.choice)}`);
    const action = await waitForConfirm(
      "select",
      {
        choice: parsed.choice,
        choiceLabel: choiceLabel(parsed.choice),
      },
      { annId, expectedFingerprint: extract.fingerprint }
    );
    if (action === "stale") {
      return recoverFromStaleAnswer("expired/changed during select confirm");
    }
    if (action === "retry") return runOneTask();
    if (action === "stop") throw new Error("Stopped by user");
  }

  if (state.mode === MODES.STEP || state.mode === MODES.HALF) {
    setPhase("confirm_submit", "Confirm to Submit and continue.");
    const action = await waitForConfirm(
      "submit",
      {
        choice: parsed.choice,
        choiceLabel: choiceLabel(parsed.choice),
        confidence: parsed.confidence,
      },
      { annId, expectedFingerprint: extract.fingerprint }
    );
    if (action === "stale") {
      return recoverFromStaleAnswer("expired/changed during submit confirm");
    }
    if (action === "stop") throw new Error("Stopped by user");
    if (action === "retry") return runOneTask();
  }

  assertRunning();
  {
    const gate = await ensureAnswerMatchesCurrentTask("submit");
    if (!gate.ok) {
      return recoverFromStaleAnswer(
        gate.expired ? "expired before submit" : "task changed before submit",
        gate
      );
    }
  }
  setPhase("submit", "Clicking Submit…");
  await showTabForPhase("submit");
  const fpBefore = extract.fingerprint;
  let submittedChoice = parsed.choice;
  // Snapshot identity before the page advances — otherwise history repeats the
  // next task's number / loses Training stage detail.
  const historySnap = await historyContextFromPage(annId, {
    preferStage: state.batchStage === "Exam" ? "Exam" : state.batchStage === "Training" ? "Training" : null,
  });
  historySnap.fingerprint = fpBefore || historySnap.fingerprint;
  historySnap.prompt =
    normalizePrompt(state.lastExtract?.prompt || historySnap.prompt || "");
  log(`Clicking #submitBtn for ${choiceLabel(parsed.choice)}…`);
  const sub = await sendToTab(annId, "ANNOTATION_SUBMIT", {
    expectedFingerprint: extract.fingerprint,
  });
  if (sub?.changed || sub?.expired) {
    return recoverFromStaleAnswer(
      sub.expired ? "expired at submit" : "task changed at submit",
      sub
    );
  }
  if (!sub?.ok) throw new Error(sub?.reason || "submit failed");
  log(
    `Submitted via ${sub.method || "submit-button"} (verified same task as ChatGPT answer)`
  );
  await clearSavedVisualTask("submit");

  return handleAfterSubmit({
    annId,
    gptId,
    fpBefore,
    submittedChoice,
    retryDepth: 0,
    historySnap,
  });
}

/**
 * After "To the next task!", wait until the success banner is gone and/or
 * the task fingerprint changes. Training pages often already preload the next
 * sample under the banner, so pre-submit fingerprint comparison is unreliable.
 */
async function waitForTrainingNextSettled(annId, fpAtFeedback, timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    assertRunning();
    try {
      const page = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
        retries: 1,
        timeoutMs: 4000,
        injectTimeoutMs: 4000,
      });
      // Stage Update often appears with the next sample already under it.
      // Never treat fingerprint change as settled while the modal is up.
      if (page?.stageModal) {
        await handleStageModalIfPresent(annId, state.chatgptTabId);
        await sleep(1000);
        continue;
      }

      const fb = await sendToTab(annId, "ANNOTATION_FEEDBACK", undefined, {
        retries: 1,
        timeoutMs: 4000,
        injectTimeoutMs: 4000,
      });
      const fp = fb?.fingerprint || page?.fingerprint;
      const cleared = fb?.kind === "none" && !fb?.hasNextTask;
      const changed = Boolean(fpAtFeedback && fp && fp !== fpAtFeedback);
      if (cleared || changed) {
        // Re-check: modal can appear in the same tick as the fingerprint swap.
        const again = await sendToTab(annId, "ANNOTATION_PAGE_STATUS", undefined, {
          retries: 1,
          timeoutMs: 4000,
          injectTimeoutMs: 4000,
        }).catch(() => null);
        if (again?.stageModal) {
          await handleStageModalIfPresent(annId, state.chatgptTabId);
          await sleep(1000);
          continue;
        }
        // Brief settle so images/prompt finish swapping
        await sleep(800);
        return {
          ok: true,
          via: cleared ? "feedback-cleared" : "fingerprint",
          fingerprint: fp,
          waitedMs: Date.now() - start,
        };
      }
    } catch (err) {
      // Navigation mid-poll — keep trying
      log(`Training next settle probe: ${err?.message || err}`, "warn");
    }
    await sleep(1000);
  }
  return { ok: false, reason: "timeout waiting after To the next task" };
}

async function probeChatgptReply(gptId) {
  return sendToTab(gptId, "CHATGPT_PROBE_REPLY", undefined, {
    retries: 1,
    timeoutMs: 10000,
    injectTimeoutMs: 10000,
  }).catch((err) => ({
    ok: false,
    reason: String(err?.message || err),
  }));
}

async function waitForExistingChatgptReply(gptId, previousCount) {
  setPhase("wait_reply", "ChatGPT still working — waiting for Winner/Confidence…");
  return sendToTab(
    gptId,
    "CHATGPT_WAIT_REPLY",
    {
      previousCount: previousCount ?? 0,
      timeoutMs: CHAT_REPLY_TIMEOUT_MS,
      hardTimeoutMs: CHAT_REPLY_HARD_TIMEOUT_MS,
    },
    {
      retries: 1,
      timeoutMs: Math.max(CHAT_REPLY_HARD_TIMEOUT_MS + 15000, 120000),
      injectTimeoutMs: 20000,
    }
  );
}

/**
 * Text-only reminder when ChatGPT finished a turn without Winner/Confidence.
 * Never paste/send while the current turn is still generating — that left
 * orphan nudge text in the composer and raced the real answer.
 */
async function nudgeChatgptForAnswer(gptId, { previousCount = 0, instruction = null } = {}) {
  assertRunning();
  await showTabForPhase("paste");

  // 1) If an answer already landed (or is still generating), do not paste a nudge.
  {
    const probe = await probeChatgptReply(gptId);
    if (probe?.complete && probe?.text) {
      log("Nudge skipped — Winner/Confidence already present");
      return {
        ok: true,
        text: probe.text,
        messageCount: probe.messageCount,
        waitedMs: 0,
        early: true,
        fromProbe: true,
      };
    }
    if (probe?.busy || probe?.interim) {
      log(
        `Nudge skipped — ChatGPT still ${probe.busyReason || "working"}; waiting on current reply…`,
        "warn"
      );
      return waitForExistingChatgptReply(gptId, previousCount);
    }
  }

  setPhase("paste", "Nudging ChatGPT for Winner/Confidence…");
  const idle = await ensureChatgptIdleForPaste(gptId, {
    timeoutMs: 120000,
    label: "answer nudge",
    hardFail: false,
  });

  // After idle wait, the original reply may have completed — use it.
  {
    const probe = await probeChatgptReply(gptId);
    if (probe?.complete && probe?.text) {
      log("Nudge skipped after idle — Winner/Confidence arrived");
      // Clear any half-typed draft so it cannot be sent later by accident.
      await sendToTab(gptId, "CHATGPT_CLEAR_COMPOSER", undefined, {
        retries: 1,
        timeoutMs: 10000,
        injectTimeoutMs: 8000,
      }).catch(() => null);
      return {
        ok: true,
        text: probe.text,
        messageCount: probe.messageCount,
        waitedMs: idle?.waitedMs || 0,
        early: true,
        fromProbe: true,
      };
    }
    if (!idle?.ok || probe?.busy) {
      log(
        `Nudge deferred — ChatGPT ${probe?.busyReason || idle?.reason || "busy"}; waiting…`,
        "warn"
      );
      return waitForExistingChatgptReply(gptId, previousCount);
    }
  }

  const winnerLine =
    state.taskType === TASK_TYPES.VISUAL
      ? `Winner: Image 1\nor\nWinner: Image 2\nConfidence: High  (or Extra High / Medium / Low / Extra Low)\nNever answer Tie.`
      : `Winner: Image 1  (or Image 2 / Image A / Image B / Tie)\nConfidence: High  (or Extra High / Medium / Low / Extra Low)`;
  const body = withTaskNumber(
    state.activeVisualTask?.taskNumber || state.lastVisualTaskNumber,
    instruction ||
      withEvalSuffix(
        `Please answer the LATEST attached images/task only. Ignore prior training-feedback discussion.\n\n` +
          `Start your reply with exactly these two lines:\n` +
          winnerLine
      )
  );

  const paste = await sendToTab(
    gptId,
    "CHATGPT_PASTE_ONLY",
    { prompt: body, images: [], pasteGapMs: 400 },
    { retries: 2, timeoutMs: 60000, injectTimeoutMs: 15000 }
  );
  if (!paste?.ok) {
    // Paste refused (often busy) — wait for the in-flight answer instead.
    if (/busy|still/i.test(paste?.reason || "")) {
      log(`Nudge paste blocked (${paste.reason}) — waiting for current reply…`, "warn");
      return waitForExistingChatgptReply(gptId, previousCount);
    }
    return { ok: false, reason: paste?.reason || "nudge paste failed" };
  }

  const before = await sendToTab(gptId, "CHATGPT_MESSAGE_COUNT", undefined, {
    timeoutMs: 15000,
    injectTimeoutMs: 15000,
  });
  const sent = await sendToTab(gptId, "CHATGPT_SEND", undefined, {
    timeoutMs: 30000,
    injectTimeoutMs: 15000,
  });
  if (!sent?.ok) {
    // Classic race: nudge text sitting in composer, Send disabled while GPT finishes.
    log(
      `Nudge send blocked (${sent?.reason || "busy"}) — clearing draft and waiting for current reply…`,
      "warn"
    );
    await sendToTab(gptId, "CHATGPT_CLEAR_COMPOSER", undefined, {
      retries: 1,
      timeoutMs: 10000,
      injectTimeoutMs: 8000,
    }).catch(() => null);
    const probe = await probeChatgptReply(gptId);
    if (probe?.complete && probe?.text) {
      return {
        ok: true,
        text: probe.text,
        messageCount: probe.messageCount,
        waitedMs: 0,
        early: true,
        fromProbe: true,
      };
    }
    return waitForExistingChatgptReply(gptId, previousCount);
  }

  setPhase("wait_reply", "Waiting for nudged Winner/Confidence…");
  const reply = await waitForExistingChatgptReply(
    gptId,
    before?.messageCount ?? previousCount
  );
  if (reply?.ok) {
    log(`Nudge produced answer (${reply.text?.length || 0} chars)`);
  }
  return reply || { ok: false, reason: "nudge produced no reply" };
}

/** Paste training-site feedback into ChatGPT for learning (text only). */
async function pasteFeedbackToChatgpt(gptId, feedbackText, { waitReply = true } = {}) {
  const text = String(feedbackText || "").trim();
  if (!text) return { ok: false, reason: "empty feedback" };

  const body = withTaskNumber(
    state.activeVisualTask?.taskNumber || state.lastVisualTaskNumber,
    `[Training feedback from annotation site]\n\n${text}\n\n` +
      `(Acknowledge briefly. Do NOT output Winner/Confidence here — wait for the next image pair.)`
  );

  assertRunning();
  setPhase("paste", "Pasting training feedback into ChatGPT…");
  await showTabForPhase("paste");

  try {
    await ensureChatgptReady(gptId);
  } catch (err) {
    return { ok: false, reason: `ChatGPT not ready: ${err?.message || err}` };
  }

  const idle = await ensureChatgptIdleForPaste(gptId, {
    timeoutMs: 180000,
    label: "feedback paste",
    hardFail: false,
  });
  if (!idle?.ok) {
    return { ok: false, reason: idle?.reason || "ChatGPT stayed busy before feedback paste" };
  }

  const paste = await sendToTab(
    gptId,
    "CHATGPT_PASTE_ONLY",
    { prompt: body, images: [], pasteGapMs: 400 },
    { retries: 2, timeoutMs: 60000, injectTimeoutMs: 15000 }
  );
  if (!paste?.ok) return { ok: false, reason: paste?.reason || "feedback paste failed" };

  const before = await sendToTab(gptId, "CHATGPT_MESSAGE_COUNT", undefined, {
    timeoutMs: 15000,
    injectTimeoutMs: 15000,
  });
  const sent = await sendToTab(gptId, "CHATGPT_SEND", undefined, {
    timeoutMs: 30000,
    injectTimeoutMs: 15000,
  });
  if (!sent?.ok) return { ok: false, reason: sent?.reason || "feedback send failed" };

  if (waitReply) {
    // Absorb the feedback ack so the next task send does not treat it as the answer.
    await sendToTab(
      gptId,
      "CHATGPT_WAIT_REPLY",
      {
        previousCount: before?.messageCount ?? 0,
        timeoutMs: 180000,
        hardTimeoutMs: 240000,
        // Any substantial assistant reply — not Winner/Confidence
        expect: [".{30,}"],
      },
      { retries: 1, timeoutMs: 260000, injectTimeoutMs: 15000 }
    ).catch(() => null);
    await ensureChatgptIdleForPaste(gptId, {
      timeoutMs: 60000,
      label: "after feedback reply",
      hardFail: false,
    });
  } else {
    await ensureChatgptIdleForPaste(gptId, {
      timeoutMs: 180000,
      label: "after feedback send",
      hardFail: false,
    });
  }

  log(`Training feedback pasted to ChatGPT (${text.length} chars)`);
  return { ok: true };
}

/**
 * After submit:
 * - Training correct → paste feedback, click "To the next task!"
 * - Training wrong → paste feedback, pick the other image, resubmit
 * - Otherwise → wait for next task fingerprint (production HIT)
 */
async function resolveHistoryFields(annId, historySnap, fpBefore, preferStage = null) {
  const snapPrompt = normalizePrompt(historySnap?.prompt || "");
  if (historySnap?.taskLabel && historySnap.taskLabel !== "—") {
    return {
      stage: preferStage || historySnap.stage || state.batchStage || "Live",
      taskLabel: historySnap.taskLabel,
      fingerprint: historySnap.fingerprint || fpBefore || "",
      prompt: snapPrompt || normalizePrompt(state.lastExtract?.prompt || ""),
    };
  }
  const ctx = await historyContextFromPage(annId, { preferStage });
  return {
    stage: preferStage || ctx.stage,
    taskLabel: ctx.taskLabel,
    fingerprint: historySnap?.fingerprint || fpBefore || ctx.fingerprint || "",
    prompt:
      snapPrompt ||
      normalizePrompt(ctx.prompt || state.lastExtract?.prompt || ""),
  };
}

const seenFeedbackBanners = new Set();

async function handleAfterSubmit({
  annId,
  gptId,
  fpBefore,
  submittedChoice,
  retryDepth = 0,
  previousFeedbackText = null,
  historySnap = null,
}) {
  assertRunning();
  setPhase("next", "Checking training feedback / next task…");
  await showTabForPhase("next");

  let feedback = await sendToTab(
    annId,
    "ANNOTATION_WAIT_FEEDBACK",
    {
      previousFingerprint: fpBefore,
      previousFeedbackText,
      timeoutMs: 45000,
      pollMs: 400,
    },
    { retries: 2, timeoutMs: 55000, injectTimeoutMs: 15000 }
  );

  if (feedback?.text && isAggregateExamResult(feedback.text)) {
    log("Aggregate exam result received — not recording an individual correctness label");
    return { skipped: false, hitComplete: false, aggregateExam: true };
  }

  const bannerKey = `${fpBefore}|${feedback?.kind || ""}|${String(feedback?.text || "").trim()}`;
  if (feedback?.text && seenFeedbackBanners.has(bannerKey)) {
    log("Repeated feedback banner ignored for this task");
    if (feedback?.kind === "correct" || feedback?.hasNextTask) {
      return { skipped: false, hitComplete: false, duplicateFeedback: true };
    }
  }
  if (feedback?.text) seenFeedbackBanners.add(bannerKey);

  if (feedback?.kind === "expired") {
    log("Task expired after submit — waiting for next pair", "warn");
    const wait = await waitForNextAnnotationTask(annId, fpBefore, 16 * 60 * 1000, {
      requireChange: true,
    });
    if (!wait?.ok) throw new Error(wait?.reason || "expire wait failed");
    return { skipped: true };
  }

  // Fingerprint can change under a training banner / reload. If we already know
  // this batch is Training or Exam, do not treat that as a production advance.
  const knownTrainExam =
    state.batchStage === "Training" ||
    state.batchStage === "Exam" ||
    Boolean(state.pageStatus?.training) ||
    Boolean(state.pageStatus?.exam);

  if (feedback?.kind === "advanced" && !knownTrainExam) {
    log("Task advanced without training feedback (production path)");
    {
      const fields = await resolveHistoryFields(annId, historySnap, fpBefore, "Live");
      const { winner, confidence } = historyWinnerConfidence(submittedChoice);
      await recordTaskHistory({
        ...fields,
        winner,
        confidence,
        feedback: "none",
      });
    }
    return { skipped: false, hitComplete: false };
  }

  if (feedback?.kind === "advanced" && knownTrainExam) {
    const warning = `Fingerprint changed during ${state.batchStage} without a feedback banner`;
    log(`${warning} — unresolved until site evidence or operator reconciliation`, "warn");
    if (state.batchStage === "Exam") {
      const classified = classifyPostSubmit({
        stage: "Exam",
        fingerprintChanged: true,
        feedbackKind: feedback?.kind,
        feedbackText: feedback?.text,
      });
      if (classified.action === "unresolved_exam_fingerprint") {
        throw new Error(
          `${classified.reason}. State is unresolved; do not relabel as Live or attach feedback to another task.`
        );
      }
    }
    const again = await sendToTab(
      annId,
      "ANNOTATION_WAIT_FEEDBACK",
      {
        previousFingerprint: feedback.fingerprint || fpBefore,
        previousFeedbackText,
        timeoutMs: 45000,
        pollMs: 400,
      },
      { retries: 1, timeoutMs: 55000, injectTimeoutMs: 15000 }
    ).catch(() => null);
    if (again?.kind === "correct" || again?.kind === "wrong" || again?.hasNextTask) {
      feedback = again;
    } else if (state.batchStage === "Exam") {
      throw new Error(
        "Fingerprint changed during Exam without a feedback banner. State is unresolved; do not relabel as Live or attach feedback to another task."
      );
    } else {
      throw new Error(
        `Fingerprint changed during ${state.batchStage} without a feedback banner. State is unresolved and needs site evidence or operator reconciliation.`
      );
    }
  }

  const trainingLike =
    Boolean(feedback?.training) ||
    knownTrainExam ||
    feedback?.kind === "correct" ||
    feedback?.kind === "wrong" ||
    Boolean(feedback?.hasNextTask);

  if (trainingLike && (feedback?.kind === "correct" || feedback?.hasNextTask)) {
    {
      const prefer =
        feedback?.kind === "correct" || feedback?.training || knownTrainExam
          ? state.batchStage === "Exam"
            ? "Exam"
            : "Training"
          : null;
      const fields = await resolveHistoryFields(annId, historySnap, fpBefore, prefer);
      const { winner, confidence } = historyWinnerConfidence(submittedChoice);
      await recordTaskHistory({
        ...fields,
        winner,
        confidence,
        feedback: feedback?.kind === "correct" || feedback?.training ? "pass" : "none",
      });
    }
    if (feedback.text) {
      const pasted = await pasteFeedbackToChatgpt(gptId, feedback.text);
      if (!pasted.ok) log(`Feedback paste skipped: ${pasted.reason}`, "warn");
    }
    assertRunning();
    setPhase("next", "Correct — clicking To the next task…");
    await showTabForPhase("next");
    // Page may already show the next sample under the feedback banner —
    // baseline fingerprint from the feedback screen, not pre-submit.
    const fpAtFeedback =
      feedback.fingerprint ||
      (await sendToTab(annId, "ANNOTATION_FINGERPRINT").catch(() => null))?.fingerprint ||
      fpBefore;
    const clicked = await sendToTab(annId, "ANNOTATION_NEXT_TASK");
    if (!clicked?.ok) {
      throw new Error(clicked?.reason || "To the next task button missing");
    }
    log("Clicked To the next task!");
    // Completing a stage often opens a stage-update modal before the next sample.
    await dismissStageModalIfPresent(annId);

    const settled = await waitForTrainingNextSettled(annId, fpAtFeedback, 120000);
    if (!settled?.ok) {
      try {
        const hit = await sendToTab(annId, "ANNOTATION_HIT_STATUS");
        if (hit?.hitLikelyComplete || !hit?.ok) return { hitComplete: true };
      } catch {
        return { hitComplete: true };
      }
      throw new Error(settled?.reason || "next training task not detected");
    }
    return { skipped: false, hitComplete: false, trainingCorrect: true };
  }

  if (trainingLike && feedback?.kind === "wrong") {
    if (retryDepth >= 3) {
      throw new Error("Training retry limit reached (still wrong after 3 attempts)");
    }
    log(
      `Training feedback: WRONG (attempt ${retryDepth + 1}) — paste to ChatGPT and select other image`,
      "warn"
    );
    {
      const fields = await resolveHistoryFields(
        annId,
        historySnap,
        fpBefore,
        state.batchStage === "Exam" ? "Exam" : "Training"
      );
      const { winner, confidence } = historyWinnerConfidence(submittedChoice);
      await recordTaskHistory({
        ...fields,
        winner,
        confidence,
        feedback: "fail",
      });
    }
    if (feedback.text) {
      // Don't wait for ChatGPT's ack here — annotation retry must stay ahead of expire.
      const pasted = await pasteFeedbackToChatgpt(gptId, feedback.text, {
        waitReply: false,
      });
      if (!pasted.ok) log(`Feedback paste skipped: ${pasted.reason}`, "warn");
    }

    let nextChoice =
      feedback.suggestedChoice === "A" || feedback.suggestedChoice === "B"
        ? feedback.suggestedChoice
        : submittedChoice === "A"
          ? "B"
          : "A";
    // If suggestion equals what we already submitted, flip
    if (nextChoice === submittedChoice) {
      nextChoice = submittedChoice === "A" ? "B" : "A";
    }

    assertRunning();
    const fpRetry =
      (await sendToTab(annId, "ANNOTATION_FINGERPRINT").catch(() => null))?.fingerprint ||
      fpBefore;
    setPhase("select", `Wrong answer — selecting ${choiceLabel(nextChoice)}…`);
    await showTabForPhase("select");
    const sel = await sendToTab(annId, "ANNOTATION_SELECT", {
      choice: nextChoice,
      expectedFingerprint: fpRetry,
    });
    if (sel?.changed || sel?.expired) {
      await discardAndAdvanceToNextTask(
        annId,
        sel.expired ? "expired during training retry select" : "changed during training retry",
        sel
      );
      return { skipped: true };
    }
    if (!sel?.ok || sel?.selected === false) {
      throw new Error(sel?.reason || "retry select failed");
    }
    log(`Retry selected ${choiceLabel(nextChoice)}`);

    if (state.mode === MODES.STEP || state.mode === MODES.HALF) {
      setPhase("confirm_submit", `Confirm retry submit ${choiceLabel(nextChoice)}?`);
      const action = await waitForConfirm(
        "submit",
        {
          choice: nextChoice,
          choiceLabel: choiceLabel(nextChoice),
          confidence: "Training retry",
        },
        { annId, expectedFingerprint: fpRetry }
      );
      if (action === "stale") {
        await discardAndAdvanceToNextTask(annId, "expired during training retry confirm", {
          expectedFingerprint: fpRetry,
        });
        return { skipped: true };
      }
      if (action === "stop") throw new Error("Stopped by user");
    }

    assertRunning();
    setPhase("submit", "Resubmitting corrected training answer…");
    const sub2 = await sendToTab(annId, "ANNOTATION_SUBMIT", {
      expectedFingerprint: fpRetry,
    });
    if (sub2?.changed || sub2?.expired) {
      await discardAndAdvanceToNextTask(
        annId,
        sub2.expired ? "expired during training retry submit" : "changed during training retry submit",
        sub2
      );
      return { skipped: true };
    }
    if (!sub2?.ok) throw new Error(sub2?.reason || "retry submit failed");
    log("Resubmitted after wrong training feedback");
    await clearSavedVisualTask("submit");

    return handleAfterSubmit({
      annId,
      gptId,
      fpBefore: fpRetry,
      submittedChoice: nextChoice,
      retryDepth: retryDepth + 1,
      previousFeedbackText: feedback.text || null,
      historySnap,
    });
  }

  // Default production: wait for next task fingerprint
  setPhase("next", "Waiting for next task…");
  const next = await waitForNextAnnotationTask(annId, fpBefore, 120000, {
    requireChange: true,
  });

  if (!next?.ok) {
    // Maybe training feedback arrived late
    const late = await sendToTab(annId, "ANNOTATION_FEEDBACK").catch(() => null);
    if (late?.kind === "correct" || late?.kind === "wrong" || late?.hasNextTask) {
      return handleAfterSubmit({
        annId,
        gptId,
        fpBefore,
        submittedChoice,
        retryDepth,
        historySnap,
      });
    }
    try {
      const hit = await sendToTab(annId, "ANNOTATION_HIT_STATUS");
      if (hit?.hitLikelyComplete || !hit?.ok) {
        return { hitComplete: true };
      }
    } catch {
      return { hitComplete: true };
    }
    throw new Error(next?.reason || "next task not detected");
  }

  return { skipped: false, hitComplete: false };
}

async function runLoop() {
  // running/stop flags may already be set by START handler
  state.running = true;
  state.stopRequested = false;
  emit();

  try {
    await ensureOffscreen();
    setPhase("starting", "Locating annotation page + ChatGPT tab…");
    await ensureTabs();
    log(`Tabs ready — annotation=${state.annotationTabId}, chatgpt=${state.chatgptTabId}`);
    await prepareSession();
    log(
      `Started in ${state.mode} / ${TASK_TYPE_LABELS[state.taskType] || state.taskType} / ${IMAGE_INPUT_LABELS[state.imageInput] || state.imageInput} at completed ${state.taskIndex}/${maxTasksCap()}`
    );

    while (!state.stopRequested && state.taskIndex < maxTasksCap()) {
      setPhase("task", `Working task ${state.taskIndex + 1}/${maxTasksCap()}`);
      const result = await runOneTask();

      if (result?.hitComplete) {
        break;
      }

      // Extra Low skip waits for a replacement pair — do not count as completed.
      if (!result?.skipped) {
        state.taskIndex += 1;
        emit();
      }

      // Refresh page status (Detected task / timer / progress) for the new task;
      // otherwise the panel keeps showing what was read at Start.
      const fresh = await probeAnnotationStatus();
      if (fresh?.progress) syncMaxTasksFromProgress(fresh.progress);
      const p = fresh?.progress;
      if (p?.useAsMaxTasks && Number.isFinite(p.completed)) {
        log(`Next task on page: Task ${p.current}/${p.total} (done ${p.completed})`);
        if (p.completed !== state.taskIndex) {
          log(
            `Completed count synced from page: ${state.taskIndex} → ${p.completed}`,
            "warn"
          );
          state.taskIndex = Math.min(maxTasksCap(), Math.max(0, p.completed));
          emit();
        }
      } else if (p && !p.useAsMaxTasks) {
        log(
          `Next stage-local progress ${p.current}/${p.stageTotal || "?"} ignored for completed sync`
        );
      }

      if (state.taskIndex >= maxTasksCap()) break;
    }

    state.running = false;
    state.pendingConfirm = null;
    setPhase("done", `Stopped after ${state.taskIndex} submitted task(s). Website left as-is.`);
    log("Workflow finished — extension stopped. Check the website.");
    await notify(
      "Mindrift Assistant",
      `Stopped after ${state.taskIndex} tasks. Website was not interrupted.`
    );
  } catch (err) {
    state.running = false;
    state.pendingConfirm = null;
    const msg = String(err?.message || err);
    if (/stopped by user/i.test(msg) || state.stopRequested) {
      setPhase("idle", "Stopped");
      log("Stopped — all further paste/select/submit cancelled");
      return;
    }
    setPhase("error", msg);
    log(msg, "error");
    await notify("Mindrift Assistant — needs you", msg);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const { type, payload } = message || {};

  (async () => {
    switch (type) {
      case MSG.GET_STATE:
        return publicState();
      case MSG.SET_MODE: {
        if (Object.values(MODES).includes(payload?.mode)) {
          state.mode = payload.mode;
          await chrome.storage.local.set({ mode: state.mode });
          emit();
        }
        return publicState();
      }
      case MSG.SET_TASK_TYPE: {
        if (!state.running && Object.values(TASK_TYPES).includes(payload?.taskType)) {
          state.taskType = payload.taskType;
          await chrome.storage.local.set({ taskType: state.taskType });
          log(`Task type set to ${TASK_TYPE_LABELS[state.taskType] || state.taskType}`);
          emit();
        }
        return publicState();
      }
      case MSG.SET_WORKFLOW: {
        if (!state.running && Object.values(WORKFLOW).includes(payload?.workflow)) {
          state.workflow = payload.workflow;
          await chrome.storage.local.set({ workflow: state.workflow });
          log(`Workflow set to ${WORKFLOW_LABELS[state.workflow] || state.workflow}`);
          emit();
        }
        return publicState();
      }
      case MSG.SET_LEGACY_FALLBACK: {
        if (!state.running) {
          state.allowLegacyFallback = Boolean(payload?.allowLegacyFallback);
          await chrome.storage.local.set({ allowLegacyFallback: state.allowLegacyFallback });
          log(
            state.allowLegacyFallback
              ? "Logged single-turn fallback enabled"
              : "Logged single-turn fallback disabled"
          );
          emit();
        }
        return publicState();
      }
      case MSG.SET_IMAGE_INPUT: {
        if (!state.running && Object.values(IMAGE_INPUT).includes(payload?.imageInput)) {
          state.imageInput = payload.imageInput;
          await chrome.storage.local.set({ imageInput: state.imageInput });
          log(
            `Image input set to ${IMAGE_INPUT_LABELS[state.imageInput] || state.imageInput}`
          );
          emit();
        }
        return publicState();
      }
      case MSG.CLEAR_LOG: {
        state.logs = [];
        emit();
        return publicState();
      }
      case MSG.SET_COMPLETED: {
        if (!state.running) {
          const n = Number(payload?.completed);
          if (Number.isFinite(n)) {
            state.taskIndex = Math.max(0, Math.min(maxTasksCap(), Math.floor(n)));
            emit();
          }
        }
        return publicState();
      }
      case MSG.PROBE_STATUS: {
        await probeAnnotationStatus();
        return { ok: true, state: publicState() };
      }
      case MSG.START: {
        if (state.running) return { ok: false, reason: "already running", state: publicState() };
        state.running = true;
        state.stopRequested = false;
        setPhase("starting", "Starting… finding annotation + ChatGPT tabs");
        log("Start clicked");
        runLoop();
        return { ok: true, state: publicState() };
      }
      case MSG.STOP: {
        state.stopRequested = true;
        resolveConfirm("stop");
        state.running = false;
        setPhase("idle", "Stopped — aborting in-flight work");
        log("Stop requested — aborting waits/pastes");
        // Best-effort: a paste already mid-flight in ChatGPT may still land;
        // clear the composer so a late attach does not sit ready to send.
        const gptId = state.chatgptTabId;
        if (gptId) {
          sendToTab(gptId, "CHATGPT_CLEAR_COMPOSER", undefined, {
            retries: 1,
            timeoutMs: 8000,
            injectTimeoutMs: 8000,
            ignoreStop: true,
          }).catch(() => {});
        }
        return { ok: true, state: publicState() };
      }
      case MSG.CONFIRM: {
        resolveConfirm(payload?.action || "confirm");
        return { ok: true };
      }
      case MSG.RETRY: {
        resolveConfirm("retry");
        return { ok: true };
      }
      case MSG.GET_HISTORY: {
        const entries = await loadHistoryEntries();
        return {
          ok: true,
          entries,
          groups: groupHistoryByStage(entries),
          dir: "Downloads/mindrift-history",
        };
      }
      case MSG.CLEAR_HISTORY: {
        const cleared = await clearHistoryEntries({
          date: payload?.date || null,
          stage: payload?.stage || null,
        });
        log(
          cleared.removed
            ? `History cleared (${cleared.removed} row(s))`
            : "History already empty"
        );
        return {
          ok: true,
          removed: cleared.removed,
          entries: cleared.entries || [],
          groups: groupHistoryByStage(cleared.entries || []),
        };
      }
      case MSG.DELETE_HISTORY_GROUP: {
        const date = payload?.date || null;
        const stage = payload?.stage || null;
        if (!date || !stage) {
          return { ok: false, reason: "date and stage required" };
        }
        const cleared = await clearHistoryEntries({ date, stage });
        log(`History group cleared: ${date} · ${stage} (${cleared.removed})`);
        return {
          ok: true,
          removed: cleared.removed,
          entries: cleared.entries || [],
          groups: groupHistoryByStage(cleared.entries || []),
        };
      }
      case MSG.DELETE_HISTORY_ENTRY: {
        const id = String(payload?.id || "");
        const entries = await loadHistoryEntries();
        const next = entries.filter((e) => e.id !== id);
        await saveHistoryEntries(next);
        return {
          ok: true,
          removed: entries.length - next.length,
          entries: next,
          groups: groupHistoryByStage(next),
        };
      }
      case MSG.UPDATE_HISTORY_ENTRY: {
        const id = String(payload?.id || "");
        if (!id) return { ok: false, reason: "id required" };
        const entries = await loadHistoryEntries();
        const before = entries.find((e) => e.id === id) || null;
        const { entries: next, entry, updated } = updateHistoryEntryById(
          entries,
          id,
          payload?.patch || payload || {}
        );
        if (!updated || !entry) {
          return { ok: false, reason: "entry not found", entries, groups: groupHistoryByStage(entries) };
        }
        await saveHistoryEntries(next);
        await rewriteHistoryGroupCsv(next, entry.date, entry.stage).catch(() => null);
        if (
          before &&
          (before.date !== entry.date || before.stage !== entry.stage)
        ) {
          await rewriteHistoryGroupCsv(next, before.date, before.stage).catch(
            () => null
          );
        }
        log(`History row edited: ${entry.taskLabel} · ${entry.feedback}`);
        return {
          ok: true,
          entry,
          entries: next,
          groups: groupHistoryByStage(next),
        };
      }
      case MSG.EXPORT_HISTORY: {
        const entries = await loadHistoryEntries();
        const results = await exportHistoryGroups(entries, {
          onlyDate: payload?.date || null,
          onlyStage: payload?.stage || null,
        });
        const okCount = results.filter((r) => r.ok).length;
        log(`History export: ${okCount}/${results.length} CSV file(s) → Downloads/mindrift-history`);
        return { ok: true, results, dir: "Downloads/mindrift-history" };
      }
      case MSG.OPEN_HISTORY: {
        const url = chrome.runtime.getURL("history/history.html");
        await chrome.tabs.create({ url, active: true });
        return { ok: true, url };
      }
      case "OFFSCREEN_PING": {
        // Regular expire-timer refresh from the annotation site
        refreshExpireTimer().catch(() => {});
        return { ok: true, running: state.running, phase: state.phase };
      }
      default:
        return { ok: false };
    }
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, reason: String(e) }));

  return true;
});

async function refreshExpireTimer() {
  let tabId = state.annotationTabId;
  if (!tabId) {
    const tab = await findAnnotationTab({ quiet: true }).catch(() => null);
    if (!tab?.id) return null;
    tabId = tab.id;
    state.annotationTabId = tabId;
  }

  try {
    const timer = await sendToTab(tabId, "ANNOTATION_TIMER", undefined, {
      retries: 1,
      timeoutMs: 2500,
      inject: true,
    });
    if (!timer?.ok && timer?.reason) return null;

    const prev = state.pageStatus || {};
    state.pageStatus = {
      ...prev,
      ok: true,
      timerText: timer.text || prev.timerText || "",
      remainingMs: timer.remainingMs ?? prev.remainingMs,
      expired: Boolean(timer.expired),
      modalVisible: Boolean(timer.modalVisible),
      timerUpdatedAt: Date.now(),
    };

    // Keep status line fresh while waiting/skipping
    if (state.running && (state.phase === "wait_images" || state.phase === "skip_expire" || state.phase === "prepare_expire")) {
      const t = state.pageStatus.timerText || "timer n/a";
      if (state.phase === "wait_images") {
        state.status = `Waiting for images… | ${t}`;
      } else if (state.phase === "skip_expire" || state.phase === "prepare_expire") {
        state.status = `Waiting for expire/next… | ${t}`;
      }
    }
    emit();
    return state.pageStatus;
  } catch {
    return null;
  }
}

loadPersisted()
  .then(() => ensureOffscreen())
  .then(() => ensureImageCorsUnlock())
  .then(() => emit())
  .catch(() => emit());

// Also poll expire timer on an alarm as backup (Chrome alarms min ~1 min granularity for period,
// so offscreen 5s ping is the primary path; alarm keeps SW alive).
chrome.alarms.create("mindrift-expire-poll", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "mindrift-expire-poll") {
    refreshExpireTimer().catch(() => {});
  }
});
