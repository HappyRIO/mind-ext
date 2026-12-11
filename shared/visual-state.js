/**
 * Per-task Visual Excellence state machine.
 * Transitions are idempotent: repeating the current state does not create a new record.
 */

export const TASK_STATES = {
  CAPTURED: "CAPTURED",
  TURN1_SENT: "TURN1_SENT",
  STEP1_RECORDED: "STEP1_RECORDED",
  TURN2_SENT: "TURN2_SENT",
  FINAL_VALIDATED: "FINAL_VALIDATED",
  AWAITING_EXISTING_SUBMISSION: "AWAITING_EXISTING_SUBMISSION",
  COMPLETE: "COMPLETE",
  NEEDS_RECONCILIATION: "NEEDS_RECONCILIATION",
  LEGACY_FALLBACK: "LEGACY_FALLBACK",
};

const ALLOWED = {
  CAPTURED: ["TURN1_SENT", "NEEDS_RECONCILIATION", "LEGACY_FALLBACK"],
  TURN1_SENT: ["STEP1_RECORDED", "NEEDS_RECONCILIATION"],
  STEP1_RECORDED: ["TURN2_SENT", "FINAL_VALIDATED", "NEEDS_RECONCILIATION"],
  TURN2_SENT: ["FINAL_VALIDATED", "NEEDS_RECONCILIATION"],
  FINAL_VALIDATED: ["AWAITING_EXISTING_SUBMISSION", "NEEDS_RECONCILIATION"],
  AWAITING_EXISTING_SUBMISSION: ["COMPLETE", "NEEDS_RECONCILIATION"],
  COMPLETE: ["COMPLETE"],
  NEEDS_RECONCILIATION: ["NEEDS_RECONCILIATION"],
  LEGACY_FALLBACK: ["AWAITING_EXISTING_SUBMISSION", "NEEDS_RECONCILIATION", "COMPLETE"],
};

export function createTaskRecord({
  fingerprint,
  stage,
  taskNumber = "",
  pageFingerprint = "",
  attachmentHashes = {},
  conversationId = null,
} = {}) {
  const now = Date.now();
  return {
    fingerprint,
    taskNumber,
    pageFingerprint,
    stage: stage || null,
    state: TASK_STATES.CAPTURED,
    attachmentHashes,
    conversationId,
    messageIds: {},
    rawResponses: {},
    parsed: {},
    timestamps: { CAPTURED: now, created: now },
    sentTurns: {},
    originalDecision: null,
    officialVerdict: null,
    retryAttempts: [],
    feedbackSeen: [],
    workflow: "two_turn_direct_images",
    fallbackReason: null,
    promptBlind: true,
  };
}

export function transition(record, next, patch = {}) {
  if (!record) throw new Error("missing task record");
  if (record.state === next) {
    return {
      ...record,
      ...patch,
      state: next,
      timestamps: { ...record.timestamps, ...(patch.timestamps || {}) },
      duplicate: true,
    };
  }
  const allowed = ALLOWED[record.state] || [];
  if (!allowed.includes(next)) {
    return {
      ...record,
      state: TASK_STATES.NEEDS_RECONCILIATION,
      reconcileReason: `invalid transition ${record.state} → ${next}`,
      timestamps: { ...record.timestamps, NEEDS_RECONCILIATION: Date.now() },
      invalidTransition: true,
    };
  }
  return {
    ...record,
    ...patch,
    state: next,
    timestamps: {
      ...record.timestamps,
      ...(patch.timestamps || {}),
      [next]: record.timestamps?.[next] || Date.now(),
    },
    duplicate: false,
  };
}

export function markReconciliation(record, reason) {
  return transition(record, TASK_STATES.NEEDS_RECONCILIATION, {
    reconcileReason: reason,
  });
}

export function alreadySent(record, turn) {
  return Boolean(record?.sentTurns?.[turn]);
}

export function recordSend(record, turn, info = {}) {
  if (alreadySent(record, turn)) {
    return { ...record, duplicateSend: true };
  }
  return {
    ...record,
    duplicateSend: false,
    sentTurns: { ...record.sentTurns, [turn]: { at: Date.now(), ...info } },
    messageIds: { ...record.messageIds, [turn]: info.messageId || record.messageIds?.[turn] || null },
  };
}
