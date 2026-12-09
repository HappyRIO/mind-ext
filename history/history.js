import { MSG } from "../shared/constants.js";

const $ = (id) => document.getElementById(id);

const els = {
  groups: $("groups"),
  empty: $("empty"),
  subtitle: $("subtitle"),
  filterStage: $("filterStage"),
  filterDate: $("filterDate"),
  btnRefresh: $("btnRefresh"),
  btnExport: $("btnExport"),
  btnClear: $("btnClear"),
  btnClearFiltered: $("btnClearFiltered"),
  editDialog: $("editDialog"),
  editForm: $("editForm"),
  editId: $("editId"),
  editTaskLabel: $("editTaskLabel"),
  editWinner: $("editWinner"),
  editConfidence: $("editConfidence"),
  editFeedback: $("editFeedback"),
  editStage: $("editStage"),
  editPrompt: $("editPrompt"),
};

let allGroups = [];
let entryById = new Map();

function send(type, payload) {
  return chrome.runtime.sendMessage({ type, payload });
}

function rebuildIndex(groups) {
  entryById = new Map();
  for (const g of groups || []) {
    for (const e of g.entries || []) {
      entryById.set(e.id, e);
    }
  }
}

function fillDateFilter(groups) {
  const dates = [...new Set(groups.map((g) => g.date))].sort().reverse();
  const current = els.filterDate.value;
  els.filterDate.innerHTML = `<option value="">All</option>${dates
    .map((d) => `<option value="${d}">${d}</option>`)
    .join("")}`;
  if (dates.includes(current)) els.filterDate.value = current;
}

function applyGroups(res) {
  if (Array.isArray(res?.groups)) {
    allGroups = res.groups;
  }
  rebuildIndex(allGroups);
  fillDateFilter(allGroups);
  render();
}

function promptPreview(prompt) {
  const s = String(prompt || "").replace(/\s+/g, " ").trim();
  if (!s) return "—";
  return s.length > 72 ? `${s.slice(0, 72)}…` : s;
}

function render() {
  const stage = els.filterStage.value;
  const date = els.filterDate.value;
  const groups = allGroups.filter((g) => {
    if (stage && g.stage !== stage) return false;
    if (date && g.date !== date) return false;
    return true;
  });

  els.groups.innerHTML = "";
  els.empty.classList.toggle("hidden", groups.length > 0);

  for (const g of groups) {
    const win =
      g.winRate == null ? "n/a" : `${g.wins}/${g.graded} (${g.winRate}%)`;
    const section = document.createElement("section");
    section.className = "group";
    section.dataset.date = g.date;
    section.dataset.stage = g.stage;
    section.innerHTML = `
      <div class="group-head">
        <div class="group-title">${escapeHtml(g.date)} · ${escapeHtml(g.stage)}</div>
        <div class="stat">Total <strong>${g.total}</strong></div>
        <div class="stat">Win rate <strong>${win}</strong></div>
        <div class="stat">File <strong>${escapeHtml(`${g.date}_${g.stage}.csv`)}</strong></div>
        <button type="button" class="danger ghost tiny btn-clear-group" title="Clear this date · stage group">Clear group</button>
      </div>
      <table>
        <thead>
          <tr>
            <th>Task</th>
            <th>Winner</th>
            <th>Confidence</th>
            <th>Feedback</th>
            <th>Prompt</th>
            <th>Time</th>
            <th></th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
    `;
    const tbody = section.querySelector("tbody");
    for (const e of g.entries) {
      const tr = document.createElement("tr");
      tr.dataset.id = e.id;
      const fbClass =
        e.feedback === "✅" ? "fb-pass" : e.feedback === "❌" ? "fb-fail" : "fb-none";
      const time = e.ts ? new Date(e.ts).toLocaleTimeString() : "—";
      tr.innerHTML = `
        <td>${escapeHtml(e.taskLabel)}</td>
        <td>${escapeHtml(e.winner)}</td>
        <td>${escapeHtml(e.confidence)}</td>
        <td class="${fbClass}">${escapeHtml(e.feedback)}</td>
        <td class="prompt-cell" title="${escapeHtml(e.prompt || "")}">${escapeHtml(promptPreview(e.prompt))}</td>
        <td>${escapeHtml(time)}</td>
        <td class="row-actions">
          <button type="button" class="ghost tiny btn-edit-entry" title="Edit this row">Edit</button>
          <button type="button" class="danger ghost tiny btn-del-entry" title="Remove this row">✕</button>
        </td>
      `;
      tbody.appendChild(tr);
    }
    els.groups.appendChild(section);
  }
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function openEdit(entry) {
  if (!entry) return;
  els.editId.value = entry.id;
  els.editTaskLabel.value = entry.taskLabel || "";
  els.editWinner.value = entry.winner || "";
  els.editConfidence.value = entry.confidence || "";
  els.editFeedback.value = entry.feedback || "—";
  els.editStage.value = entry.stage || "Live";
  els.editPrompt.value = entry.prompt || "";
  if (typeof els.editDialog.showModal === "function") {
    els.editDialog.showModal();
  } else {
    els.editDialog.setAttribute("open", "");
  }
}

async function refresh() {
  const res = await send(MSG.GET_HISTORY);
  allGroups = res?.groups || [];
  rebuildIndex(allGroups);
  if (res?.dir) els.subtitle.textContent = `Saved to ${res.dir}/`;
  fillDateFilter(allGroups);
  render();
}

els.btnRefresh.addEventListener("click", () => refresh());
els.filterStage.addEventListener("change", () => render());
els.filterDate.addEventListener("change", () => render());

els.btnExport.addEventListener("click", async () => {
  els.btnExport.disabled = true;
  try {
    const res = await send(MSG.EXPORT_HISTORY, {
      date: els.filterDate.value || null,
      stage: els.filterStage.value || null,
    });
    const n = (res?.results || []).filter((r) => r.ok).length;
    els.subtitle.textContent = `Exported ${n} CSV file(s) → Downloads/mindrift-history/`;
  } finally {
    els.btnExport.disabled = false;
  }
});

els.btnClear.addEventListener("click", async () => {
  if (
    !confirm(
      "Clear ALL history from the extension view? CSV files already in Downloads are kept."
    )
  ) {
    return;
  }
  const res = await send(MSG.CLEAR_HISTORY, {});
  applyGroups(res);
  els.subtitle.textContent = res?.removed
    ? `Cleared ${res.removed} row(s)`
    : "History already empty";
});

els.btnClearFiltered.addEventListener("click", async () => {
  const date = els.filterDate.value || null;
  const stage = els.filterStage.value || null;
  if (!date && !stage) {
    els.subtitle.textContent = "Pick a Stage and/or Date filter first, or use Clear all.";
    return;
  }
  const label = [date, stage].filter(Boolean).join(" · ");
  if (
    !confirm(
      `Clear history matching ${label}? CSV files already in Downloads are kept.`
    )
  ) {
    return;
  }
  const res = await send(MSG.CLEAR_HISTORY, { date, stage });
  applyGroups(res);
  els.subtitle.textContent = res?.removed
    ? `Cleared ${res.removed} filtered row(s)`
    : "No matching rows";
});

els.groups.addEventListener("click", async (ev) => {
  const clearGroup = ev.target.closest(".btn-clear-group");
  if (clearGroup) {
    const section = clearGroup.closest(".group");
    const date = section?.dataset.date;
    const stage = section?.dataset.stage;
    if (!date || !stage) return;
    if (
      !confirm(
        `Clear group ${date} · ${stage}? CSV files already in Downloads are kept.`
      )
    ) {
      return;
    }
    clearGroup.disabled = true;
    try {
      const res = await send(MSG.DELETE_HISTORY_GROUP, { date, stage });
      applyGroups(res);
      els.subtitle.textContent = res?.removed
        ? `Cleared group ${date} · ${stage} (${res.removed})`
        : "Group already empty";
    } finally {
      clearGroup.disabled = false;
    }
    return;
  }

  const editEntry = ev.target.closest(".btn-edit-entry");
  if (editEntry) {
    const tr = editEntry.closest("tr");
    openEdit(entryById.get(tr?.dataset.id));
    return;
  }

  const delEntry = ev.target.closest(".btn-del-entry");
  if (delEntry) {
    const tr = delEntry.closest("tr");
    const id = tr?.dataset.id;
    if (!id) return;
    if (!confirm("Remove this history row?")) return;
    delEntry.disabled = true;
    try {
      const res = await send(MSG.DELETE_HISTORY_ENTRY, { id });
      applyGroups(res);
      els.subtitle.textContent = res?.removed ? "Row removed" : "Row not found";
    } finally {
      delEntry.disabled = false;
    }
  }
});

els.editForm.addEventListener("submit", async (ev) => {
  const submitter = ev.submitter;
  const action = submitter?.value || "cancel";
  if (action !== "save") return;

  ev.preventDefault();
  const id = els.editId.value;
  if (!id) return;

  const patch = {
    taskLabel: els.editTaskLabel.value.trim(),
    winner: els.editWinner.value.trim(),
    confidence: els.editConfidence.value.trim(),
    feedback: els.editFeedback.value,
    stage: els.editStage.value,
    prompt: els.editPrompt.value,
  };

  const btn = $("btnSaveEdit");
  if (btn) btn.disabled = true;
  try {
    const res = await send(MSG.UPDATE_HISTORY_ENTRY, { id, patch });
    if (!res?.ok) {
      els.subtitle.textContent = `Edit failed: ${res?.reason || "unknown"}`;
      return;
    }
    applyGroups(res);
    els.subtitle.textContent = "Row updated";
    els.editDialog.close();
  } finally {
    if (btn) btn.disabled = false;
  }
});

refresh().catch((err) => {
  els.empty.classList.remove("hidden");
  els.empty.textContent = `Failed to load history: ${err?.message || err}`;
});
