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

export function hasFeedback(feedback) {
  const s = feedbackSymbol(feedback);
  return s === "✅" || s === "❌";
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

/** Collapse whitespace so the same site prompt matches reliably. */
export function normalizePrompt(prompt) {
  return String(prompt || "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Stable key for matching tasks by prompt content. */
export function promptKey(prompt) {
  const n = normalizePrompt(prompt);
  if (!n) return "";
  // Keep enough of the prompt to distinguish tasks; full string when short.
  return n.length <= 800 ? n : `${n.slice(0, 400)}…${n.slice(-400)}`;
}

/** Build a stable display label from page progress + optional batch counters. */
export function formatTaskLabel(progress, { taskIndex = null, maxTasks = null } = {}) {
  const p = progress || {};
  const parts = [];

  if (Number.isFinite(p.current) && Number.isFinite(p.total) && p.total > 0) {
    parts.push(`${p.current}/${p.total}`);
  } else if (Number.isFinite(taskIndex) && Number.isFinite(maxTasks) && maxTasks > 0) {
    parts.push(`${Math.min(maxTasks, Math.max(1, taskIndex + 1))}/${maxTasks}`);
  } else if (Number.isFinite(p.completed) && Number.isFinite(p.total) && p.total > 0) {
    parts.push(`${Math.min(p.total, Math.max(1, p.completed))}/${p.total}`);
  } else if (Number.isFinite(p.completed)) {
    parts.push(String(Math.max(1, Math.floor(p.completed))));
  } else if (Number.isFinite(taskIndex)) {
    parts.push(String(taskIndex + 1));
  }

  if (Number.isFinite(p.trainingStage) && Number.isFinite(p.trainingStages)) {
    parts.push(`stage ${p.trainingStage}/${p.trainingStages}`);
  } else if (Number.isFinite(p.examStage) && Number.isFinite(p.examStages)) {
    parts.push(`stage ${p.examStage}/${p.examStages}`);
  }

  if (Number.isFinite(p.stageTask) && Number.isFinite(p.stageTotal)) {
    parts.push(`in ${p.stageTask}/${p.stageTotal}`);
  }

  return parts.join(" · ") || "—";
}

export function makeHistoryEntry({
  date,
  stage,
  taskLabel,
  winner,
  confidence,
  feedback,
  fingerprint,
  prompt,
  ts,
} = {}) {
  const at = Number(ts) || Date.now();
  const promptText = normalizePrompt(prompt);
  return {
    id: `${at}-${Math.random().toString(36).slice(2, 8)}`,
    ts: at,
    date: date || formatHistoryDate(at),
    stage: normalizeStage(stage),
    taskLabel: String(taskLabel || "—"),
    winner: String(winner || "—"),
    confidence: String(confidence || "—"),
    feedback: feedbackSymbol(feedback),
    fingerprint: String(fingerprint || "").slice(0, 200),
    prompt: promptText.slice(0, 4000),
    promptKey: promptKey(promptText),
  };
}

function sameBucket(a, b) {
  return a?.date === b?.date && a?.stage === b?.stage;
}

/**
 * One row per task. Prefer prompt match, then fingerprint.
 * Never merge different prompts into one row.
 */
export function findHistoryDuplicateIndex(entries, entry) {
  const list = entries || [];
  const date = entry?.date;
  const stage = entry?.stage;
  const key = String(entry?.promptKey || promptKey(entry?.prompt) || "").trim();
  const fp = String(entry?.fingerprint || "").trim();

  if (key) {
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!sameBucket(e, { date, stage })) continue;
      const ek = String(e.promptKey || promptKey(e.prompt) || "").trim();
      if (ek && ek === key) return i;
    }
  }

  if (fp) {
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (!sameBucket(e, { date, stage })) continue;
      // Do not merge when both sides have prompts that disagree.
      const ek = String(e.promptKey || promptKey(e.prompt) || "").trim();
      if (key && ek && key !== ek) continue;
      if (e.fingerprint && e.fingerprint === fp) return i;
    }
  }

  return -1;
}

function pickPreferredField(incoming, previous, { preferIncomingFeedback = false } = {}) {
  const inFb = hasFeedback(incoming);
  const prevFb = hasFeedback(previous);
  if (preferIncomingFeedback && inFb && !prevFb) return true;
  if (!preferIncomingFeedback && prevFb && !inFb) return false;
  return inFb || !prevFb ? true : false;
}

/**
 * Merge two records for the same task into one row.
 * Prefer the side that has real feedback (✅/❌); otherwise prefer incoming.
 */
export function mergeHistoryEntries(previous, incoming) {
  const preferIncoming = pickPreferredField(incoming?.feedback, previous?.feedback, {
    preferIncomingFeedback: true,
  });
  const base = preferIncoming ? previous : incoming;
  const top = preferIncoming ? incoming : previous;
  const promptText =
    normalizePrompt(top.prompt) ||
    normalizePrompt(base.prompt) ||
    "";
  return {
    ...base,
    ...top,
    id: previous.id,
    ts: previous.ts || incoming.ts,
    date: previous.date || incoming.date,
    stage: top.stage || base.stage,
    taskLabel:
      top.taskLabel && top.taskLabel !== "—"
        ? top.taskLabel
        : base.taskLabel || "—",
    winner:
      top.winner && top.winner !== "—"
        ? top.winner
        : base.winner || "—",
    confidence:
      top.confidence && top.confidence !== "—"
        ? top.confidence
        : base.confidence || "—",
    feedback: hasFeedback(top.feedback)
      ? feedbackSymbol(top.feedback)
      : hasFeedback(base.feedback)
        ? feedbackSymbol(base.feedback)
        : feedbackSymbol(top.feedback || base.feedback),
    fingerprint: top.fingerprint || base.fingerprint || "",
    prompt: promptText.slice(0, 4000),
    promptKey: promptKey(promptText) || top.promptKey || base.promptKey || "",
  };
}

export function upsertHistoryEntry(entries, entry) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  const idx = findHistoryDuplicateIndex(list, entry);
  if (idx < 0) {
    list.push(entry);
    return { entries: list, entry, updated: false };
  }
  const merged = mergeHistoryEntries(list[idx], entry);
  list[idx] = merged;
  return { entries: list, entry: merged, updated: true };
}

export function updateHistoryEntryById(entries, id, patch = {}) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  const idx = list.findIndex((e) => e.id === id);
  if (idx < 0) return { entries: list, entry: null, updated: false };

  const prev = list[idx];
  const nextPrompt =
    patch.prompt !== undefined ? normalizePrompt(patch.prompt) : prev.prompt;
  const next = {
    ...prev,
    taskLabel:
      patch.taskLabel !== undefined
        ? String(patch.taskLabel || "—")
        : prev.taskLabel,
    winner:
      patch.winner !== undefined ? String(patch.winner || "—") : prev.winner,
    confidence:
      patch.confidence !== undefined
        ? String(patch.confidence || "—")
        : prev.confidence,
    feedback:
      patch.feedback !== undefined
        ? feedbackSymbol(patch.feedback)
        : prev.feedback,
    stage:
      patch.stage !== undefined ? normalizeStage(patch.stage) : prev.stage,
    date: patch.date !== undefined ? String(patch.date || prev.date) : prev.date,
    prompt: String(nextPrompt || "").slice(0, 4000),
    promptKey: promptKey(nextPrompt),
    fingerprint:
      patch.fingerprint !== undefined
        ? String(patch.fingerprint || "").slice(0, 200)
        : prev.fingerprint,
  };
  list[idx] = next;
  return { entries: list, entry: next, updated: true };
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
    `Date,Stage,Task,Winner,Confidence,Feedback,Prompt\n`;
  const rows = (group.entries || []).map((e) =>
    [
      e.date,
      e.stage,
      e.taskLabel,
      e.winner,
      e.confidence,
      e.feedback,
      normalizePrompt(e.prompt).slice(0, 500),
    ]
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
