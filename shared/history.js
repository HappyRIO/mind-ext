/**
 * Task history helpers — durable copies go to Downloads/mindrift-history/*.csv
 */

export const STORAGE_HISTORY = "taskHistory";
export const HISTORY_MAX_ENTRIES = 2000;
export const HISTORY_DIR = "mindrift-history";

export function formatHistoryDate(ts = Date.now()) {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

export function feedbackSymbol(feedback) {
  if (feedback === "pass" || feedback === true || feedback === "✅") return "✅";
  if (feedback === "fail" || feedback === false || feedback === "❌") return "❌";
  return "—";
}

export function normalizeStage(raw) {
  const s = String(raw || "").toLowerCase();
  if (s.includes("train")) return "Training";
  if (s.includes("exam")) return "Exam";
  if (s.includes("live") || s.includes("real") || s.includes("prod")) return "Live";
  return "Live";
}

export function stageCsvFilename(date, stage) {
  const safeStage = String(stage || "Live").replace(/[^\w.-]+/g, "_");
  const safeDate = String(date || formatHistoryDate()).replace(/[^\d-]+/g, "");
  return `${HISTORY_DIR}/${safeDate}_${safeStage}.csv`;
}

export function makeHistoryEntry({
  date,
  stage,
  taskLabel,
  winner,
  confidence,
  feedback,
  fingerprint,
  ts,
} = {}) {
  const at = Number(ts) || Date.now();
  return {
    id: `${at}-${Math.random().toString(36).slice(2, 8)}`,
    ts: at,
    date: date || formatHistoryDate(at),
    stage: normalizeStage(stage),
    taskLabel: String(taskLabel || "—"),
    winner: String(winner || "—"),
    confidence: String(confidence || "—"),
    feedback: feedbackSymbol(feedback),
    fingerprint: String(fingerprint || "").slice(0, 64),
  };
}

export function groupHistoryByStage(entries) {
  const map = new Map();
  for (const e of entries || []) {
    const key = `${e.date}||${e.stage}`;
    if (!map.has(key)) {
      map.set(key, {
        key,
        date: e.date,
        stage: e.stage,
        entries: [],
      });
    }
    map.get(key).entries.push(e);
  }
  const groups = [...map.values()].map((g) => {
    const graded = g.entries.filter((e) => e.feedback === "✅" || e.feedback === "❌");
    const wins = graded.filter((e) => e.feedback === "✅").length;
    const total = g.entries.length;
    const winRate = graded.length ? Math.round((wins / graded.length) * 100) : null;
    return {
      ...g,
      total,
      graded: graded.length,
      wins,
      losses: graded.length - wins,
      winRate,
    };
  });
  // Newest first
  groups.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    const aTs = a.entries[a.entries.length - 1]?.ts || 0;
    const bTs = b.entries[b.entries.length - 1]?.ts || 0;
    return bTs - aTs;
  });
  for (const g of groups) {
    g.entries.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  }
  return groups;
}

export function buildStageCsv(group) {
  const winLabel =
    group.winRate == null
      ? "n/a"
      : `${group.wins}/${group.graded} (${group.winRate}%)`;
  const header =
    `# Mindrift History | ${group.date} | ${group.stage} | Total ${group.total} | Win ${winLabel}\n` +
    `Date,Stage,Task,Winner,Confidence,Feedback\n`;
  const rows = (group.entries || []).map((e) =>
    [e.date, e.stage, e.taskLabel, e.winner, e.confidence, e.feedback]
      .map(csvEscape)
      .join(",")
  );
  return header + rows.join("\n") + (rows.length ? "\n" : "");
}

function csvEscape(value) {
  const s = String(value ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
