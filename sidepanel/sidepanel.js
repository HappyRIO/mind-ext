import { MSG, DEFAULT_MODE } from "../shared/constants.js";

const $ = (id) => document.getElementById(id);

const els = {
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
  pageState: $("pageState"),
  expiredState: $("expiredState"),
  timerState: $("timerState"),
  detectedTask: $("detectedTask"),
};

function send(type, payload) {
  return chrome.runtime.sendMessage({ type, payload });
}

function renderLog(logs = []) {
  els.log.innerHTML = "";
  for (const entry of logs.slice(-40)) {
    const div = document.createElement("div");
    div.className = entry.level || "info";
    const time = new Date(entry.t).toLocaleTimeString();
    div.textContent = `[${time}] ${entry.message}`;
    els.log.appendChild(div);
  }
  els.log.scrollTop = els.log.scrollHeight;
}

function renderPageStatus(pageStatus) {
  if (!pageStatus) {
    els.pageState.textContent = "—";
    els.expiredState.textContent = "—";
    els.timerState.textContent = "—";
    els.detectedTask.textContent = "—";
    return;
  }

  if (!pageStatus.ok || pageStatus.reason) {
    els.pageState.textContent = pageStatus.reason || "not found";
    els.pageState.className = "badge-bad";
    els.expiredState.textContent = "—";
    els.timerState.textContent = "—";
    els.detectedTask.textContent = "—";
    return;
  }

  els.pageState.textContent = pageStatus.isAnnotationPage ? "annotation ready" : "not annotation";
  els.pageState.className = pageStatus.isAnnotationPage ? "badge-ok" : "badge-bad";

  const live = /expires in/i.test(pageStatus.timerText || "");
  const expired =
    !live && (pageStatus.expired || pageStatus.modalVisible || /time is up/i.test(pageStatus.timerText || ""));
  els.expiredState.textContent = expired ? "YES — will click OK on Start" : "no";
  els.expiredState.className = expired ? "badge-warn" : "badge-ok";

  els.timerState.textContent = pageStatus.timerText || "—";

  const p = pageStatus.progress;
  if (p?.current != null) {
    els.detectedTask.textContent = `Task ${p.current} / ${p.total} (done ${p.completed})`;
  } else {
    els.detectedTask.textContent = "not shown on page";
  }
}

function render(state) {
  if (!state) return;

  document.querySelectorAll('input[name="mode"]').forEach((input) => {
    input.checked = input.value === state.mode;
    input.disabled = Boolean(state.running);
  });

  els.phase.textContent = state.phase || "idle";
  els.tasks.textContent = `${state.taskIndex || 0} / ${state.maxTasks || 20}`;
  els.status.textContent = state.status || "";

  renderPageStatus(state.pageStatus);

  if (state.lastParse?.ok) {
    els.parse.classList.remove("hidden");
    const winner = state.lastParse.tie
      ? "Winner: Tie (neither better)"
      : `Winner: Image ${state.lastParse.choice}`;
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
    const labels = {
      paste: "Paste ready in ChatGPT. Confirm to send (or Retry).",
      answer: detail.tie
        ? `Tie / ${conf}. Confirm skip & wait expire?`
        : `Answer: Image ${detail.choice} / ${conf}. Confirm?`,
      select: `Selected Image ${detail.choice} on site. Confirm?`,
      submit: `Submit Image ${detail.choice} (${conf})?`,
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

document.querySelectorAll('input[name="mode"]').forEach((input) => {
  input.addEventListener("change", async () => {
    if (!input.checked) return;
    await send(MSG.SET_MODE, { mode: input.value });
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
    render(state);
    const probed = await send(MSG.PROBE_STATUS);
    render(probed?.state || (await send(MSG.GET_STATE)));
  })
  .catch((err) => {
    els.status.textContent = String(err);
  });
