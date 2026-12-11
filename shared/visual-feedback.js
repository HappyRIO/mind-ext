/**
 * Training / exam feedback integrity helpers.
 * Stage labels stay Training, Exam, or Live. Feedback is linked only to the
 * task that produced it. Aggregate exam results do not become per-task grades.
 */

export function stageFromEvidence(page = {}) {
  const phase = String(page.phase || page.progress?.phase || "").toLowerCase();
  const header = String(page.progress?.headerText || page.title || page.headerText || "").toLowerCase();
  const blob = `${phase} ${header}`;
  if (page.training || phase === "training" || blob.includes("training")) return "Training";
  if (page.exam || phase === "exam" || blob.includes("exam")) return "Exam";
  if (phase === "hit" || /tasks completed in this hit/i.test(header)) return "Live";
  return null;
}

/**
 * Keep the previous stage when the only change is a fingerprint advance.
 * Exam → Training is accepted only from reliable page evidence.
 */
export function resolveStage({ previousStage, page, fingerprintChanged = false, feedbackPresent = false } = {}) {
  const evidenced = stageFromEvidence(page || {});
  if (evidenced) {
    return {
      stage: evidenced,
      changed: Boolean(previousStage && previousStage !== evidenced),
      source: "page",
      unresolved: false,
    };
  }
  if (fingerprintChanged && previousStage === "Exam" && !feedbackPresent) {
    return {
      stage: previousStage,
      changed: false,
      source: "unresolved",
      unresolved: true,
      reason: "Fingerprint changed during Exam without a feedback banner",
    };
  }
  if (previousStage === "Training" || previousStage === "Exam" || previousStage === "Live") {
    return { stage: previousStage, changed: false, source: "previous", unresolved: false };
  }
  return { stage: previousStage || null, changed: false, source: "unknown", unresolved: true };
}

export function isAggregateExamResult(text) {
  const t = String(text || "");
  if (/you are right/i.test(t) || /please take another look/i.test(t) || /correct winner/i.test(t)) {
    return false;
  }
  return (
    /\bexam\b.{0,40}\b(complete|completed|result|results|score|accuracy)\b/i.test(t) ||
    /\b(overall|aggregate)\b.{0,30}\b(accuracy|score|result)\b/i.test(t) ||
    /\byou scored\b/i.test(t) ||
    /\baccuracy\s*(exceeds|is|:)\b/i.test(t)
  );
}

export function feedbackKey(feedback = {}) {
  return `${feedback.kind || ""}|${String(feedback.text || "").trim()}|${feedback.fingerprint || ""}`;
}

export function isRepeatedBanner(record, feedback) {
  const key = feedbackKey(feedback);
  return (record?.feedbackSeen || []).includes(key);
}

export function rememberBanner(record, feedback) {
  const key = feedbackKey(feedback);
  const seen = record?.feedbackSeen || [];
  if (seen.includes(key)) return { record, duplicate: true };
  return {
    record: { ...record, feedbackSeen: [...seen, key] },
    duplicate: false,
  };
}

export function linkFeedbackToTask({ submittedFingerprint, currentFingerprint, feedbackFingerprint, submittedPromptKey, currentPromptKey }) {
  if (!submittedFingerprint) return { ok: false, reason: "missing submitted fingerprint" };
  if (feedbackFingerprint && feedbackFingerprint === submittedFingerprint) {
    return { ok: true, fingerprint: submittedFingerprint };
  }
  if (currentFingerprint && currentFingerprint === submittedFingerprint) {
    return { ok: true, fingerprint: submittedFingerprint };
  }
  if (
    submittedPromptKey &&
    currentPromptKey &&
    submittedPromptKey === currentPromptKey &&
    (!feedbackFingerprint || feedbackFingerprint === submittedFingerprint || feedbackFingerprint === currentFingerprint)
  ) {
    return { ok: true, fingerprint: submittedFingerprint };
  }
  // After submit the page may already show the next sample under the banner.
  // Link to the submitted task, never to the newly visible fingerprint.
  if (currentFingerprint && currentFingerprint !== submittedFingerprint) {
    return { ok: true, fingerprint: submittedFingerprint, linkedDespiteAdvance: true };
  }
  return { ok: true, fingerprint: submittedFingerprint };
}

export function recordDecision(record, { choice, verdict = null, retry = false } = {}) {
  const next = { ...(record || {}) };
  if (!retry && !next.originalDecision) {
    next.originalDecision = choice;
  }
  if (retry) {
    next.retryAttempts = [...(next.retryAttempts || []), { choice, at: Date.now() }];
  }
  if (verdict) next.officialVerdict = verdict;
  return next;
}

export function shouldIgnoreForWinnerParse(kind) {
  return kind === "stage_update" || kind === "feedback_only" || kind === "feedback";
}

export function classifyPostSubmit({ stage, fingerprintChanged, feedbackKind, feedbackText }) {
  if (isAggregateExamResult(feedbackText)) {
    return {
      action: "aggregate_exam",
      individualLabel: null,
      parseWinner: false,
      submit: false,
    };
  }
  if (stage === "Exam" && fingerprintChanged && (!feedbackKind || feedbackKind === "none" || feedbackKind === "advanced")) {
    return {
      action: "unresolved_exam_fingerprint",
      reason: "Fingerprint changed during Exam without a feedback banner",
      parseWinner: false,
      submit: false,
      relabelLive: false,
    };
  }
  return { action: "continue", parseWinner: false, submit: false };
}
