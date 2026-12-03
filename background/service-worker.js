import {
  MODES,
  DEFAULT_MODE,
  MAX_TASKS_PER_HIT,
  IMAGE_LOAD_MIN_MS,
  IMAGE_LOAD_MAX_MS,
  PASTE_GAP_MS,
  MSG,
} from "../shared/constants.js";
import { parseEvaluationReply, isExtraLow } from "../shared/parse.js";

const state = {
  mode: DEFAULT_MODE,
  running: false,
  phase: "idle",
  status: "Idle",
  taskIndex: 0,
  logs: [],
  lastExtract: null,
  lastReply: null,
  lastParse: null,
  pendingConfirm: null,
  annotationTabId: null,
  chatgptTabId: null,
  stopRequested: false,
  parseAttempts: 0,
};

let confirmWaiters = [];

function emit() {
  chrome.runtime.sendMessage({ type: MSG.STATE_CHANGED, state: publicState() }).catch(() => {});
}

function publicState() {
  return {
    mode: state.mode,
    running: state.running,
    phase: state.phase,
    status: state.status,
    taskIndex: state.taskIndex,
    maxTasks: MAX_TASKS_PER_HIT,
    logs: state.logs.slice(-40),
    lastParse: state.lastParse,
    lastReplyPreview: state.lastReply ? state.lastReply.slice(0, 500) : null,
    pendingConfirm: state.pendingConfirm,
    annotationTabId: state.annotationTabId,
    chatgptTabId: state.chatgptTabId,
  };
}

function log(message, level = "info") {
  const entry = { t: Date.now(), level, message };
  state.logs.push(entry);
  if (state.logs.length > 200) state.logs.shift();
  chrome.runtime.sendMessage({ type: MSG.LOG, entry }).catch(() => {});
  emit();
}

function setPhase(phase, status) {
  state.phase = phase;
  if (status) state.status = status;
  emit();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadPersisted() {
  const data = await chrome.storage.local.get(["mode"]);
  if (data.mode && Object.values(MODES).includes(data.mode)) {
    state.mode = data.mode;
  }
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

function waitForConfirm(kind, detail) {
  state.pendingConfirm = { kind, detail, at: Date.now() };
  emit();
  return new Promise((resolve) => {
    confirmWaiters.push({ kind, resolve });
  });
}

function resolveConfirm(action) {
  const waiters = confirmWaiters;
  confirmWaiters = [];
  state.pendingConfirm = null;
  emit();
  for (const w of waiters) w.resolve(action);
}

async function sendToTab(tabId, type, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type, payload });
  } catch (err) {
    // Page may be mid-reload after Task Expired OK — retry inject briefly
    const files =
      type.startsWith("CHATGPT_")
        ? ["content/chatgpt.js"]
        : ["content/annotation.js"];
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files });
        return await chrome.tabs.sendMessage(tabId, { type, payload });
      } catch {
        await sleep(750);
      }
    }
    throw err;
  }
}

/**
 * Poll for next annotation task from the background so a page reload
 * after #expirationModalOkBtn does not kill a long content-script await.
 */
async function waitForNextAnnotationTask(tabId, previousFingerprint, timeoutMs) {
  const start = Date.now();
  let clickedOk = false;

  while (Date.now() - start < timeoutMs) {
    assertRunning();
    try {
      const fpRes = await sendToTab(tabId, "ANNOTATION_FINGERPRINT");
      if (fpRes?.ok && fpRes.isAnnotationPage && fpRes.fingerprint) {
        if (fpRes.fingerprint !== previousFingerprint) {
          return {
            ok: true,
            fingerprint: fpRes.fingerprint,
            waitedMs: Date.now() - start,
            clickedOk,
          };
        }
      }

      const dismissed = await sendToTab(tabId, "ANNOTATION_DISMISS_EXPIRE");
      if (dismissed?.dismissed) {
        clickedOk = true;
        log('Clicked Task Expired "OK" (#expirationModalOkBtn) — waiting for reload…');
        await sleep(2000);
        continue;
      }
    } catch (err) {
      // Expected during reload after OK
      if (clickedOk) {
        await sleep(1500);
        continue;
      }
      log(`Wait-next probe: ${err?.message || err}`, "warn");
    }
    await sleep(2000);
  }

  return { ok: false, reason: "timeout waiting for next task" };
}

async function findAnnotationTab() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!tab.id || !tab.url || tab.url.startsWith("chrome://")) continue;
    try {
      const res = await sendToTab(tab.id, "ANNOTATION_PING");
      if (res?.ok && res.isAnnotationPage) return tab;
    } catch {
      // ignore
    }
  }
  return null;
}

async function findChatgptTab() {
  const tabs = await chrome.tabs.query({});
  const preferred = tabs.filter(
    (t) =>
      t.id &&
      t.url &&
      (t.url.includes("chatgpt.com") || t.url.includes("chat.openai.com"))
  );
  for (const tab of preferred) {
    try {
      const res = await sendToTab(tab.id, "CHATGPT_PING");
      if (res?.ok && res.hasComposer) return tab;
    } catch {
      // ignore
    }
  }
  return preferred[0] || null;
}

async function fetchImageAsBase64(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`image fetch failed ${res.status}`);
  const mime = res.headers.get("content-type") || "image/png";
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return { base64: btoa(binary), mime: mime.split(";")[0] };
}

async function buildImagePayload(extract) {
  const urls = [...(extract.references || []), extract.imageA, extract.imageB];
  const images = [];
  for (let i = 0; i < urls.length; i++) {
    const label =
      i < (extract.references || []).length
        ? `reference-${i + 1}.png`
        : i === urls.length - 2
          ? "image-A.png"
          : "image-B.png";
    log(`Fetching image ${i + 1}/${urls.length}: ${label}`);
    const { base64, mime } = await fetchImageAsBase64(urls[i]);
    images.push({ base64, mime, filename: label });
  }
  return images;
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
  const annotation = await findAnnotationTab();
  if (!annotation) {
    throw new Error("Annotation page not found. Open the task page first.");
  }
  state.annotationTabId = annotation.id;

  const chatgpt = await findChatgptTab();
  if (!chatgpt) {
    throw new Error("chatgpt.com tab not found. Open ChatGPT in a tab first.");
  }
  state.chatgptTabId = chatgpt.id;

  const ping = await sendToTab(chatgpt.id, "CHATGPT_PING");
  if (!ping?.hasComposer) {
    throw new Error("ChatGPT composer not ready. Open an existing chat and click the input.");
  }
}

function assertRunning() {
  if (state.stopRequested) throw new Error("Stopped by user");
}

async function runOneTask() {
  assertRunning();
  const annId = state.annotationTabId;
  const gptId = state.chatgptTabId;

  setPhase("wait_images", `Task ${state.taskIndex + 1}: waiting for images…`);
  const load = await sendToTab(annId, "ANNOTATION_WAIT_IMAGES", {
    minMs: IMAGE_LOAD_MIN_MS,
    maxMs: IMAGE_LOAD_MAX_MS,
  });
  if (!load?.ok) {
    log(`Image wait issue: ${load?.reason || "unknown"} (continuing)`, "warn");
  } else {
    log(`Images ready after ${load.waitedMs}ms (refs=${load.refCount})`);
  }

  assertRunning();
  setPhase("extract", `Task ${state.taskIndex + 1}: extracting prompt & images…`);
  const extract = await sendToTab(annId, "ANNOTATION_EXTRACT");
  if (!extract?.ok) throw new Error(extract?.reason || "extract failed");
  state.lastExtract = extract;
  log(
    `Extracted prompt (${extract.prompt.length} chars), refs=${extract.references.length}`
  );

  assertRunning();
  setPhase("fetch_images", "Downloading images for ChatGPT paste…");
  const images = await buildImagePayload(extract);

  // Step 1: paste into ChatGPT
  assertRunning();
  setPhase("paste", "Pasting prompt + images into ChatGPT…");
  const paste = await sendToTab(gptId, "CHATGPT_PASTE_ONLY", {
    prompt: extract.prompt,
    images,
    pasteGapMs: PASTE_GAP_MS,
  });
  if (!paste?.ok) throw new Error(paste?.reason || "paste failed");
  log("Pasted into ChatGPT composer");

  if (state.mode === MODES.STEP) {
    setPhase("confirm_paste", "Confirm paste looks correct, then Continue (or Retry).");
    const action = await waitForConfirm("paste", {
      promptPreview: extract.prompt.slice(0, 240),
      imageCount: images.length,
    });
    if (action === "retry") {
      log("Retry paste requested");
      return runOneTask();
    }
    if (action === "stop") throw new Error("Stopped by user");
  }

  assertRunning();
  setPhase("send", "Sending ChatGPT message…");
  const before = await sendToTab(gptId, "CHATGPT_MESSAGE_COUNT");
  const sent = await sendToTab(gptId, "CHATGPT_SEND");
  if (!sent?.ok) throw new Error(sent?.reason || "send failed");

  setPhase("wait_reply", "Waiting for ChatGPT reply…");
  const reply = await sendToTab(gptId, "CHATGPT_WAIT_REPLY", {
    previousCount: before?.messageCount ?? 0,
  });
  if (!reply?.ok) throw new Error(reply?.reason || "no reply");
  state.lastReply = reply.text;
  log(`Got reply (${reply.text.length} chars)`);

  let parsed = parseEvaluationReply(reply.text);
  state.parseAttempts = parsed.ok ? 0 : 1;
  state.lastParse = parsed;

  if (!parsed.ok) {
    log(`Parse failed: ${parsed.reason}`, "warn");
    setPhase("confirm_retry_parse", "Could not parse reply. Retry chat or Stop.");
    const action = await waitForConfirm("parse_fail", { reason: parsed.reason, reply: reply.text });
    if (action === "retry") {
      // Re-paste and resend once more automatically after confirm retry
      return runOneTask();
    }
    throw new Error("Stopped after unreadable ChatGPT reply");
  }

  log(`Parsed → Image ${parsed.choice}, Confidence: ${parsed.confidence}`);

  if (state.mode === MODES.STEP) {
    setPhase("confirm_answer", `Confirm: Image ${parsed.choice} / ${parsed.confidence}`);
    const action = await waitForConfirm("answer", parsed);
    if (action === "retry") return runOneTask();
    if (action === "stop") throw new Error("Stopped by user");
  }

  if (isExtraLow(parsed.confidence)) {
    log("Confidence Extra Low → skip selection, wait for task expiry", "warn");
    setPhase("skip_expire", "Extra Low: waiting for task to expire / next pair…");
    const wait = await waitForNextAnnotationTask(
      annId,
      extract.fingerprint,
      16 * 60 * 1000
    );
    if (!wait?.ok) throw new Error(wait?.reason || "expire wait failed");
    log("New task appeared after Extra Low skip");
    return { skipped: true };
  }

  assertRunning();
  setPhase("select", `Selecting Image ${parsed.choice} on annotation page…`);
  const sel = await sendToTab(annId, "ANNOTATION_SELECT", { choice: parsed.choice });
  if (!sel?.ok) throw new Error(sel?.reason || "select failed");
  log(`Selected Image ${parsed.choice}`);

  if (state.mode === MODES.STEP) {
    setPhase("confirm_select", `Confirm selection Image ${parsed.choice}`);
    const action = await waitForConfirm("select", { choice: parsed.choice });
    if (action === "retry") return runOneTask();
    if (action === "stop") throw new Error("Stopped by user");
  }

  if (state.mode === MODES.STEP || state.mode === MODES.HALF) {
    setPhase("confirm_submit", "Confirm to Submit and continue.");
    const action = await waitForConfirm("submit", { choice: parsed.choice, confidence: parsed.confidence });
    if (action === "stop") throw new Error("Stopped by user");
    if (action === "retry") return runOneTask();
  }

  assertRunning();
  setPhase("submit", "Submitting…");
  const fpBefore = extract.fingerprint;
  const sub = await sendToTab(annId, "ANNOTATION_SUBMIT");
  if (!sub?.ok) throw new Error(sub?.reason || "submit failed");
  log("Submitted");

  // Wait for next task or hit end (background poll survives expire-modal reload)
  setPhase("next", "Waiting for next task…");
  const next = await waitForNextAnnotationTask(annId, fpBefore, 120000);

  if (!next?.ok) {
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
  state.running = true;
  state.stopRequested = false;
  state.taskIndex = 0;
  emit();

  try {
    await ensureOffscreen();
    await ensureTabs();
    log(`Started in ${state.mode} mode`);

    while (!state.stopRequested && state.taskIndex < MAX_TASKS_PER_HIT) {
      setPhase("task", `Starting task ${state.taskIndex + 1}/${MAX_TASKS_PER_HIT}`);
      const result = await runOneTask();

      if (result?.hitComplete) {
        break;
      }

      // Skipped Extra Low does not count as completed labeled task? User said skip pair and wait for new — that new pair is still within HIT. Count only successful submits.
      if (!result?.skipped) {
        state.taskIndex += 1;
        emit();
      }

      if (state.taskIndex >= MAX_TASKS_PER_HIT) break;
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
      case MSG.START: {
        if (state.running) return { ok: false, reason: "already running" };
        runLoop();
        return { ok: true };
      }
      case MSG.STOP: {
        state.stopRequested = true;
        resolveConfirm("stop");
        state.running = false;
        setPhase("idle", "Stopped");
        log("Stop requested");
        return { ok: true };
      }
      case MSG.CONFIRM: {
        resolveConfirm(payload?.action || "confirm");
        return { ok: true };
      }
      case MSG.RETRY: {
        resolveConfirm("retry");
        return { ok: true };
      }
      case "OFFSCREEN_PING":
        return { ok: true, running: state.running, phase: state.phase };
      default:
        return { ok: false };
    }
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, reason: String(e) }));

  return true;
});

loadPersisted().then(() => emit());
