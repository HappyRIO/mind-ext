import {
  MSG,
  DEFAULT_MODE,
  DEFAULT_TASK_TYPE,
  DEFAULT_IMAGE_INPUT,
  TASK_TYPE_LABELS,
  usesNumberedImages,
  IMAGE_INPUT_LABELS,
} from "../shared/constants.js";

const $ = (id) => document.getElementById(id);

const els = {
  liveLine: $("liveLine"),
  phase: $("phase"),
  tasks: $("tasks"),
  status: $("status"),
  parse: $("parse"),
  log: $("log"),
  confirmBar: $("confirmBar"),
  confirmText: $("confirmText"),
  btnStart: $("btnStart"),
  btnStop: $("btnStop"),
  btnConfirm: $("btnConfirm"),
  btnRetry: $("btnRetry"),
  btnProbe: $("btnProbe"),
  btnHistory: $("btnHistory"),
  btnCopyLog: $("btnCopyLog"),
  btnClearLog: $("btnClearLog"),
  allowLegacyFallback: $("allowLegacyFallback"),
  pageState: $("pageState"),
  expiredState: $("expiredState"),
  timerState: $("timerState"),
  detectedTask: $("detectedTask"),
};

function formatChoice(choice, taskType) {
  if (choice === "TIE" || choice === "Tie") return "Tie";
  const numbered = usesNumberedImages(taskType);
  if (choice === "A") return numbered ? "Image 1" : "Image A";
  if (choice === "B") return numbered ? "Image 2" : "Image B";
  return `Image ${choice}`;
}

let lastLogs = [];

function send(type, payload) {
  return chrome.runtime.sendMessage({ type, payload });
}

function formatLogLine(entry) {
  const time = new Date(entry.t).toLocaleTimeString();
  const level = entry.level && entry.level !== "info" ? ` ${entry.level.toUpperCase()}` : "";
  return `[${time}]${level} ${entry.message}`;
}

function renderLog(logs = []) {
  lastLogs = Array.isArray(logs) ? logs : [];
  els.log.innerHTML = "";
  for (const entry of lastLogs.slice(-40)) {
    const div = document.createElement("div");
    div.className = entry.level || "info";
    div.textContent = formatLogLine(entry);
    els.log.appendChild(div);
  }
  els.log.scrollTop = els.log.scrollHeight;
}

async function copyFullLog() {
  const text = lastLogs.length
    ? lastLogs.map(formatLogLine).join("\n")
    : "(log empty)";
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  els.btnCopyLog.classList.add("copied");
  els.btnCopyLog.textContent = "Copied";
  setTimeout(() => {
    els.btnCopyLog.classList.remove("copied");
    els.btnCopyLog.textContent = "Copy";
  }, 1200);
}

function setChip(el, text, tone) {
  el.textContent = text;
  el.className = `chip${tone ? ` ${tone}` : ""}`;
}

function renderPageStatus(pageStatus) {
  if (!pageStatus) {
    setChip(els.pageState, "Page —");
    setChip(els.expiredState, "Expire —");
    els.timerState.textContent = "—";
    els.detectedTask.textContent = "—";
    return;
  }

  if (!pageStatus.ok || pageStatus.reason) {
    setChip(els.pageState, pageStatus.reason || "not found", "badge-bad");
    setChip(els.expiredState, "Expire —");
    els.timerState.textContent = "—";
    els.detectedTask.textContent = "—";
    return;
  }

  setChip(
    els.pageState,
    pageStatus.isAnnotationPage ? "Page ready" : "Not annotation",
    pageStatus.isAnnotationPage ? "badge-ok" : "badge-bad"
  );

  const live =
    /expires in/i.test(pageStatus.timerText || "") ||
    (Boolean(pageStatus.promptPreview) &&
      Boolean(pageStatus.imagesPresent) &&
      !pageStatus.modalVisible);
  const expired = !live && Boolean(pageStatus.modalVisible);
  setChip(
    els.expiredState,
    expired ? "Expired — OK on Start" : "Live",
    expired ? "badge-warn" : "badge-ok"
  );

  els.timerState.textContent = pageStatus.timerText || "—";

  const p = pageStatus.progress;
  if (p?.current != null || p?.completed != null) {
    const phase =
      p.phase === "exam" || p.exam
        ? "exam"
        : p.phase === "training" || p.training
          ? "training"
          : p.phase === "hit"
            ? "HIT"
            : "";
    const total = p.total != null ? p.total : "?";
    const done = p.completed != null ? p.completed : "?";
    const cur = p.current != null ? p.current : "?";
    const stageNum =
      p.trainingStage != null
        ? p.trainingStage
        : p.examStage != null
          ? p.examStage
          : null;
    const stageMax =
      p.trainingStages != null
        ? p.trainingStages
        : p.examStages != null
          ? p.examStages
          : null;
    const stage =
      stageNum != null && stageMax != null ? ` · stage ${stageNum}/${stageMax}` : "";
    const stageTask =
      p.stageTask != null && p.stageTotal != null
        ? ` · in-stage ${p.stageTask}/${p.stageTotal}`
        : "";
    els.detectedTask.textContent = `${phase ? phase + " " : ""}${cur} / ${total} (done ${done})${stage}${stageTask}`;
  } else {
    els.detectedTask.textContent = "not shown on page";
  }

  if (pageStatus.feedback?.kind && pageStatus.feedback.kind !== "none") {
    els.detectedTask.title = pageStatus.feedback.text?.slice(0, 240) || "";
  }
}

function render(state) {
  if (!state) return;

  document.querySelectorAll('input[name="mode"]').forEach((input) => {
    input.checked = input.value === state.mode;
    input.disabled = Boolean(state.running);
  });

  document.querySelectorAll('input[name="taskType"]').forEach((input) => {
    input.checked = input.value === state.taskType;
    input.disabled = Boolean(state.running);
  });

  document.querySelectorAll('input[name="imageInput"]').forEach((input) => {
    input.checked = input.value === state.imageInput;
    input.disabled = Boolean(state.running);
  });

  document.querySelectorAll('input[name="workflow"]').forEach((input) => {
    input.checked = input.value === (state.workflow || "two_turn_direct_images");
    input.disabled = Boolean(state.running);
  });
  if (els.allowLegacyFallback) {
    els.allowLegacyFallback.checked = state.allowLegacyFallback !== false;
    els.allowLegacyFallback.disabled = Boolean(state.running);
  }

  const phase = state.phase || "idle";
  const status = state.status || "";
  els.phase.textContent = phase;
  els.tasks.textContent = `${state.taskIndex || 0} / ${state.maxTasks || 20}`;
  els.status.textContent = status;

  const taskLabel =
    state.taskTypeLabel ||
    TASK_TYPE_LABELS[state.taskType] ||
    state.taskType ||
    "";
  const imageLabel =
    state.imageInputLabel ||
    IMAGE_INPUT_LABELS[state.imageInput] ||
    state.imageInput ||
    "";
  const liveBits = [
    state.running ? phase : "Idle",
    status && status !== phase ? status : null,
    !state.running && taskLabel ? taskLabel : null,
    !state.running && imageLabel ? imageLabel : null,
    !state.running && state.workflowLabel ? state.workflowLabel : null,
  ].filter(Boolean);
  els.liveLine.textContent = liveBits.join(" · ");
  els.liveLine.classList.toggle("running", Boolean(state.running));
  els.liveLine.title = liveBits.join(" · ");

  renderPageStatus(state.pageStatus);

  const taskType = state.taskType || DEFAULT_TASK_TYPE;

  if (state.lastParse?.ok) {
    els.parse.classList.remove("hidden");
    const winner = state.lastParse.tie
      ? "Winner: Tie (neither better)"
      : `Winner: ${formatChoice(state.lastParse.choice, taskType)}`;
    const conf = state.lastParse.confidenceNote
      ? `Confidence: ${state.lastParse.confidence} (${state.lastParse.confidenceNote})`
      : `Confidence: ${state.lastParse.confidence}`;
    els.parse.textContent = `${winner}\n${conf}`;
  } else if (state.lastParse && !state.lastParse.ok) {
    els.parse.classList.remove("hidden");
    els.parse.textContent = `Parse error: ${state.lastParse.reason}`;
  } else {
    els.parse.classList.add("hidden");
  }

  els.btnStart.disabled = Boolean(state.running);
  els.btnStop.disabled = !state.running && !state.pendingConfirm;
  els.btnProbe.disabled = Boolean(state.running);

  if (state.pendingConfirm) {
    els.confirmBar.classList.remove("hidden");
    const kind = state.pendingConfirm.kind;
    const detail = state.pendingConfirm.detail || {};
    const conf = detail.confidenceNote
      ? `${detail.confidence} (${detail.confidenceNote})`
      : detail.confidence;
    const choiceText =
      detail.choiceLabel || formatChoice(detail.choice, taskType);
    const labels = {
      paste:
        detail.turn
          ? `Turn ${detail.turn} ready in ChatGPT. Confirm to send (or Retry).`
          : state.imageInput === "links"
          ? "Image links + prompt ready in ChatGPT. Confirm to send (or Retry)."
          : state.imageInput === "zip"
            ? "task.zip + prompt ready in ChatGPT. Confirm to send (or Retry)."
            : "Paste ready in ChatGPT. Confirm to send (or Retry).",
      answer: detail.tie
        ? `Tie / ${conf}. Confirm skip & wait expire?`
        : `Answer: ${choiceText} / ${conf}. Confirm?`,
      select: `Selected ${choiceText} on site. Confirm?`,
      submit: `Submit ${choiceText} (${conf})?`,
      parse_fail: `Could not parse reply: ${detail.reason || "unknown"}`,
    };
    els.confirmText.textContent = labels[kind] || "Confirm to continue";
  } else {
    els.confirmBar.classList.add("hidden");
  }

  renderLog(state.logs || []);
}

els.btnStart.addEventListener("click", async () => {
  try {
    const res = await send(MSG.START);
    if (res?.reason) {
      els.status.textContent = res.reason;
    }
    render(res?.state || (await send(MSG.GET_STATE)));
  } catch (err) {
    els.status.textContent = String(err?.message || err);
  }
});

els.btnStop.addEventListener("click", async () => {
  await send(MSG.STOP);
  render(await send(MSG.GET_STATE));
});

els.btnConfirm.addEventListener("click", async () => {
  await send(MSG.CONFIRM, { action: "confirm" });
});

els.btnRetry.addEventListener("click", async () => {
  await send(MSG.RETRY);
});

els.btnProbe.addEventListener("click", async () => {
  const res = await send(MSG.PROBE_STATUS);
  render(res?.state || (await send(MSG.GET_STATE)));
});

els.btnHistory?.addEventListener("click", async () => {
  await send(MSG.OPEN_HISTORY);
});

els.btnClearLog?.addEventListener("click", async () => {
  const cleared = await send(MSG.CLEAR_LOG);
  render(cleared || (await send(MSG.GET_STATE)));
});

els.btnCopyLog.addEventListener("click", () => {
  copyFullLog().catch(() => {
    els.btnCopyLog.textContent = "Failed";
    setTimeout(() => {
      els.btnCopyLog.textContent = "Copy";
    }, 1200);
  });
});

document.querySelectorAll('input[name="mode"]').forEach((input) => {
  input.addEventListener("change", async () => {
    if (!input.checked) return;
    await send(MSG.SET_MODE, { mode: input.value });
  });
});

document.querySelectorAll('input[name="taskType"]').forEach((input) => {
  input.addEventListener("change", async () => {
    if (!input.checked) return;
    const res = await send(MSG.SET_TASK_TYPE, { taskType: input.value });
    render(res || (await send(MSG.GET_STATE)));
  });
});

document.querySelectorAll('input[name="workflow"]').forEach((input) => {
  input.addEventListener("change", async () => {
    if (!input.checked) return;
    const res = await send(MSG.SET_WORKFLOW, { workflow: input.value });
    render(res || (await send(MSG.GET_STATE)));
  });
});

els.allowLegacyFallback?.addEventListener("change", async () => {
  const res = await send(MSG.SET_LEGACY_FALLBACK, {
    allowLegacyFallback: Boolean(els.allowLegacyFallback.checked),
  });
  render(res || (await send(MSG.GET_STATE)));
});

document.querySelectorAll('input[name="imageInput"]').forEach((input) => {
  input.addEventListener("change", async () => {
    if (!input.checked) return;
    const res = await send(MSG.SET_IMAGE_INPUT, { imageInput: input.value });
    render(res || (await send(MSG.GET_STATE)));
  });
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === MSG.STATE_CHANGED) render(message.state);
  if (message?.type === MSG.LOG) {
    send(MSG.GET_STATE).then(render);
  }
});

send(MSG.GET_STATE)
  .then(async (state) => {
    if (!state?.mode) {
      document.querySelector(`input[name="mode"][value="${DEFAULT_MODE}"]`).checked = true;
    }
    if (!state?.taskType) {
      document.querySelector(
        `input[name="taskType"][value="${DEFAULT_TASK_TYPE}"]`
      ).checked = true;
    }
    if (!state?.imageInput) {
      document.querySelector(
        `input[name="imageInput"][value="${DEFAULT_IMAGE_INPUT}"]`
      ).checked = true;
    }
    render(state);
    const probed = await send(MSG.PROBE_STATUS);
    render(probed?.state || (await send(MSG.GET_STATE)));
  })
  .catch((err) => {
    els.status.textContent = String(err);
  });
