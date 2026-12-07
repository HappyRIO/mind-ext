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
};

let allGroups = [];

function send(type, payload) {
  return chrome.runtime.sendMessage({ type, payload });
}

function fillDateFilter(groups) {
  const dates = [...new Set(groups.map((g) => g.date))].sort().reverse();
  const current = els.filterDate.value;
  els.filterDate.innerHTML = `<option value="">All</option>${dates
    .map((d) => `<option value="${d}">${d}</option>`)
    .join("")}`;
  if (dates.includes(current)) els.filterDate.value = current;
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
    section.innerHTML = `
      <div class="group-head">
        <div class="group-title">${g.date} · ${g.stage}</div>
        <div class="stat">Total <strong>${g.total}</strong></div>
        <div class="stat">Win rate <strong>${win}</strong></div>
        <div class="stat">File <strong>${g.date}_${g.stage}.csv</strong></div>
      </div>
      <table>
        <thead>
          <tr>
            <th>Task</th>
            <th>Winner</th>
            <th>Confidence</th>
            <th>Feedback</th>
            <th>Time</th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
    `;
    const tbody = section.querySelector("tbody");
    for (const e of g.entries) {
      const tr = document.createElement("tr");
      const fbClass =
        e.feedback === "✅" ? "fb-pass" : e.feedback === "❌" ? "fb-fail" : "fb-none";
      const time = e.ts ? new Date(e.ts).toLocaleTimeString() : "—";
      tr.innerHTML = `
        <td>${escapeHtml(e.taskLabel)}</td>
        <td>${escapeHtml(e.winner)}</td>
        <td>${escapeHtml(e.confidence)}</td>
        <td class="${fbClass}">${escapeHtml(e.feedback)}</td>
        <td>${escapeHtml(time)}</td>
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

async function refresh() {
  const res = await send(MSG.GET_HISTORY);
  allGroups = res?.groups || [];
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
  if (!confirm("Clear all history from the extension view? CSV files already in Downloads are kept.")) {
    return;
  }
  await send(MSG.CLEAR_HISTORY);
  await refresh();
});

refresh().catch((err) => {
  els.empty.classList.remove("hidden");
  els.empty.textContent = `Failed to load history: ${err?.message || err}`;
});
