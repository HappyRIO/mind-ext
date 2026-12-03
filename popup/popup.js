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
};

function send(type, payload) {
  return chrome.runtime.sendMessage({ type, payload });
}

function renderLog(logs = []) {
  els.log.innerHTML = "";
  for (const entry of logs.slice(-30)) {
    const div = document.createElement("div");
    div.className = entry.level || "info";
    const time = new Date(entry.t).toLocaleTimeString();
    div.textContent = `[${time}] ${entry.message}`;
    els.log.appendChild(div);
  }
  els.log.scrollTop = els.log.scrollHeight;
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

  if (state.lastParse?.ok) {
    els.parse.classList.remove("hidden");
    els.parse.textContent = `Winner: Image ${state.lastParse.choice}\nConfidence: ${state.lastParse.confidence}`;
  } else if (state.lastParse && !state.lastParse.ok) {
    els.parse.classList.remove("hidden");
    els.parse.textContent = `Parse error: ${state.lastParse.reason}`;
  } else {
    els.parse.classList.add("hidden");
  }

  els.btnStart.disabled = Boolean(state.running);
  els.btnStop.disabled = !state.running && !state.pendingConfirm;

  if (state.pendingConfirm) {
    els.confirmBar.classList.remove("hidden");
    const kind = state.pendingConfirm.kind;
    const detail = state.pendingConfirm.detail || {};
    const labels = {
      paste: "Paste ready in ChatGPT. Confirm to send (or Retry).",
      answer: `Answer: Image ${detail.choice} / ${detail.confidence}. Confirm?`,
      select: `Selected Image ${detail.choice} on site. Confirm?`,
      submit: `Submit Image ${detail.choice} (${detail.confidence})?`,
      parse_fail: `Could not parse reply: ${detail.reason || "unknown"}`,
    };
    els.confirmText.textContent = labels[kind] || "Confirm to continue";
  } else {
    els.confirmBar.classList.add("hidden");
  }

  renderLog(state.logs || []);
}

els.btnStart.addEventListener("click", async () => {
  await send(MSG.START);
  const state = await send(MSG.GET_STATE);
  render(state);
});

els.btnStop.addEventListener("click", async () => {
  await send(MSG.STOP);
  const state = await send(MSG.GET_STATE);
  render(state);
});

els.btnConfirm.addEventListener("click", async () => {
  await send(MSG.CONFIRM, { action: "confirm" });
});

els.btnRetry.addEventListener("click", async () => {
  await send(MSG.RETRY);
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
    // soft refresh
    send(MSG.GET_STATE).then(render);
  }
});

send(MSG.GET_STATE)
  .then((state) => {
    if (!state?.mode) {
      document.querySelector(`input[name="mode"][value="${DEFAULT_MODE}"]`).checked = true;
    }
    render(state);
  })
  .catch((err) => {
    els.status.textContent = String(err);
  });
