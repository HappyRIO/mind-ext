/**
 * Two-turn Visual Excellence evaluation against an adapter.
 * This module never submits an annotation answer.
 */

import { buildTaskFingerprint, fingerprintsMatch } from "./visual-fingerprint.js";
import { verifyCandidateMapping } from "./visual-capture.js";
import {
  turn1LeaksBrief,
  planTurn1Attachments,
  planTurn2Attachments,
} from "./visual-messages.js";
import { parseStep1Reply, parseFinalReply } from "./visual-parse.js";
import {
  TASK_STATES,
  createTaskRecord,
  transition,
  markReconciliation,
  alreadySent,
  recordSend,
} from "./visual-state.js";
import { renamedCopy, extensionForMime, bytesEqual, base64ToBytes, bytesToBase64 } from "./visual-bytes.js";
import { TWO_TURN_MIN_REMAINING_MS } from "./constants.js";
import { buildZipStore } from "./zip.js";
import { composeTurn1Message, composeTurn2Message, zipFilenameForTask } from "./visual-messages.js";

function bytesOf(image) {
  if (image?.bytes instanceof Uint8Array) return image.bytes;
  if (image?.base64) return base64ToBytes(image.base64);
  return null;
}

export function shouldFallbackToLegacy({
  remainingMs,
  remainingKnown,
  attachmentSupported,
  imageInput,
  allowLegacyFallback,
} = {}) {
  if (!allowLegacyFallback) {
    if (attachmentSupported === false) {
      return { fallback: false, blocked: true, reason: "direct file attachment unsupported" };
    }
    return { fallback: false };
  }
  if (attachmentSupported === false) {
    return {
      fallback: true,
      reason: "direct file attachment unsupported by the current transport",
      promptBlind: false,
    };
  }
  void imageInput;
  if (remainingKnown && Number.isFinite(remainingMs) && remainingMs < TWO_TURN_MIN_REMAINING_MS) {
    return {
      fallback: true,
      reason: `remaining time ${Math.round(remainingMs / 1000)}s is too short for two turns`,
      promptBlind: false,
    };
  }
  return { fallback: false };
}

export function packImagesZip(images, filename) {
  const entries = (images || []).map((img) => ({
    name: img.filename,
    data: img.bytes instanceof Uint8Array ? img.bytes : base64ToBytes(img.base64),
  }));
  if (!entries.length || entries.some((entry) => !entry.data?.length)) {
    return { ok: false, reason: `cannot pack ${filename}: missing image bytes` };
  }
  const bytes = buildZipStore(entries);
  return {
    ok: true,
    filename,
    mime: "application/zip",
    bytes,
    base64: bytesToBase64(bytes),
    members: entries.map((entry) => entry.name),
    role: "zip",
  };
}

export function prepareCandidateCopies(capture) {
  const mapping = verifyCandidateMapping(capture.imageA, capture.imageB);
  if (!mapping.ok) return mapping;
  const aBytes = bytesOf(capture.imageA);
  const bBytes = bytesOf(capture.imageB);
  if (!aBytes?.length || !bBytes?.length) {
    return { ok: false, reason: "missing original candidate bytes" };
  }
  if (capture.imageA.converted || capture.imageB.converted) {
    return { ok: false, reason: "candidate bytes were converted; original bytes required" };
  }
  const imageA = renamedCopy(
    { ...capture.imageA, bytes: aBytes },
    `image-A.${extensionForMime(capture.imageA.mime, aBytes)}`
  );
  const imageB = renamedCopy(
    { ...capture.imageB, bytes: bBytes },
    `image-B.${extensionForMime(capture.imageB.mime, bBytes)}`
  );
  if (!bytesEqual(imageA.bytes, aBytes) || !bytesEqual(imageB.bytes, bBytes)) {
    return { ok: false, reason: "renamed candidate copy changed original bytes" };
  }
  return { ok: true, imageA, imageB };
}

async function persist(adapter, record) {
  if (adapter.persist) await adapter.persist(record);
  return record;
}

export async function runTwoTurnEvaluation(adapter, capture, options = {}) {
  const events = [];
  const log = (message, level = "info") => {
    events.push({ message, level });
    adapter.log?.(message, level);
  };

  if (!capture?.imageA || !capture?.imageB) {
    return { ok: false, reason: "missing candidate images", submitted: false, events };
  }

  const copies = prepareCandidateCopies(capture);
  if (!copies.ok) return { ok: false, reason: copies.reason, submitted: false, events };

  const references = [];
  for (let i = 0; i < (capture.references || []).length; i++) {
    const ref = capture.references[i];
    const bytes = bytesOf(ref);
    if (!bytes?.length) {
      return { ok: false, reason: `missing reference bytes at index ${i}`, submitted: false, events };
    }
    references.push(
      renamedCopy(
        { ...ref, bytes },
        `reference-${i + 1}.${extensionForMime(ref.mime, bytes)}`
      )
    );
  }

  const identity = await buildTaskFingerprint({
    taskId: [capture.taskNumber || "", capture.taskId || ""].filter(Boolean).join("|"),
    imageA: copies.imageA,
    imageB: copies.imageB,
    prompt: capture.originalPrompt || "",
    references,
  });

  let record = (adapter.load && (await adapter.load(identity.fingerprint))) || null;
  if (record?.state === TASK_STATES.NEEDS_RECONCILIATION) {
    return {
      ok: false,
      reason: record.reconcileReason || "task requires reconciliation",
      needsReconciliation: true,
      record,
      submitted: false,
      events,
    };
  }

  if (!record) {
    record = createTaskRecord({
      fingerprint: identity.fingerprint,
      stage: capture.stage || null,
      taskNumber: capture.taskNumber || "",
      pageFingerprint: capture.pageFingerprint || "",
      attachmentHashes: {
        turn1: [identity.hashA, identity.hashB],
        turn2: identity.refHashes,
      },
    });
    record = await persist(adapter, record);
  }

  if (record.state === TASK_STATES.FINAL_VALIDATED || record.state === TASK_STATES.AWAITING_EXISTING_SUBMISSION) {
    return {
      ok: true,
      resumed: true,
      choice: record.parsed?.final?.choice,
      confidence: record.parsed?.final?.confidence || null,
      parsed: record.parsed?.final,
      record,
      fingerprint: identity.fingerprint,
      submitted: false,
      events,
    };
  }

  const conversation = adapter.ensureConversation
    ? await adapter.ensureConversation(record)
    : { conversationId: record.conversationId || (await adapter.currentConversationId?.()) || null };
  if (conversation?.conversationId) {
    record.conversationId = conversation.conversationId;
  }

  const assertSameTask = async (when) => {
    if (adapter.cancelled?.()) {
      record = markReconciliation(record, `cancelled during ${when}`);
      await persist(adapter, record);
      return { ok: false, reason: record.reconcileReason, needsReconciliation: true };
    }
    if (adapter.currentTaskNumber && capture.taskNumber) {
      const currentNumber = await adapter.currentTaskNumber();
      if (currentNumber && String(currentNumber) !== String(capture.taskNumber)) {
        record = markReconciliation(record, `task number changed during ${when}`);
        await persist(adapter, record);
        return { ok: false, reason: record.reconcileReason, needsReconciliation: true };
      }
    }
    const current = adapter.currentFingerprint ? await adapter.currentFingerprint() : identity.fingerprint;
    if (current && !fingerprintsMatch(current, identity.fingerprint)) {
      record = markReconciliation(record, `fingerprint changed during ${when}`);
      await persist(adapter, record);
      return { ok: false, reason: record.reconcileReason, needsReconciliation: true };
    }
    if (record.conversationId && adapter.currentConversationId) {
      const nowId = await adapter.currentConversationId();
      if (nowId && nowId !== record.conversationId) {
        record = markReconciliation(record, `conversation changed during ${when}`);
        await persist(adapter, record);
        return { ok: false, reason: record.reconcileReason, needsReconciliation: true };
      }
    }
    return { ok: true };
  };

  // Turn 1
  if (record.state === TASK_STATES.CAPTURED || (record.state === TASK_STATES.TURN1_SENT && !record.rawResponses?.turn1)) {
    const planned = planTurn1Attachments(copies.imageA, copies.imageB);
    if (!planned.ok) return { ok: false, reason: planned.reason, submitted: false, events };
    const pairZip = packImagesZip(
      planned.attachments,
      zipFilenameForTask("images", capture.taskNumber)
    );
    if (!pairZip.ok) return { ok: false, reason: pairZip.reason, submitted: false, events };
    if (pairZip.members.some((name) => /reference/i.test(name))) {
      return { ok: false, reason: "image-pair ZIP must not include reference images", submitted: false, events };
    }
    const message = composeTurn1Message({
      taskNumber: capture.taskNumber,
      zipFilename: pairZip.filename,
      members: pairZip.members,
    });
    const leak = turn1LeaksBrief(message, {
      ...capture,
      referenceFilenames: references.map((r) => r.filename),
    });
    if (leak.leaked) return { ok: false, reason: leak.reason, submitted: false, events };
    if (capture.taskNumber && !message.startsWith(String(capture.taskNumber))) {
      return { ok: false, reason: "Turn 1 message must start with the task number", submitted: false, events };
    }

    if (!alreadySent(record, "turn1")) {
      const sent = await adapter.sendTurn({
        turn: 1,
        text: message,
        attachments: [pairZip],
        conversationId: record.conversationId,
        expectedCount: 1,
      });
      if (!sent?.ok) {
        return { ok: false, reason: sent?.reason || "Turn 1 send failed", submitted: false, events };
      }
      if ((sent.attachmentNames || []).some((name) => /reference/i.test(name))) {
        return { ok: false, reason: "Turn 1 attached reference images", submitted: false, events };
      }
      if (sent.attachmentCount != null && sent.attachmentCount < 1) {
        return { ok: false, reason: "Turn 1 must attach the image-pair ZIP", submitted: false, events };
      }
      record = recordSend(record, "turn1", { messageId: sent.messageId || null });
      record.conversationId = sent.conversationId || record.conversationId;
      record = transition(record, TASK_STATES.TURN1_SENT, {
        rawResponses: { ...record.rawResponses },
      });
      await persist(adapter, record);
      log("Turn 1 sent with image-A then image-B");
    } else {
      log("Turn 1 already sent — skipping duplicate send");
    }

    const reply = record.rawResponses?.turn1
      ? { ok: true, text: record.rawResponses.turn1 }
      : await adapter.waitTurn({ turn: 1, conversationId: record.conversationId });
    if (!reply?.ok) {
      record = markReconciliation(record, reply?.reason || "Turn 1 timeout");
      await persist(adapter, record);
      return { ok: false, reason: record.reconcileReason, needsReconciliation: true, record, submitted: false, events };
    }
    const still = await assertSameTask("Turn 1 reply");
    if (!still.ok) return { ...still, record, submitted: false, events };

    const parsed = parseStep1Reply(reply.text);
    record.rawResponses = { ...record.rawResponses, turn1: reply.text };
    if (!parsed.ok) {
      const excerpt = String(reply.text || "").replace(/\s+/g, " ").trim().slice(0, 220);
      const reason = excerpt ? `${parsed.reason} — reply: ${excerpt}` : parsed.reason;
      record = markReconciliation(record, reason);
      await persist(adapter, record);
      return { ok: false, reason, record, submitted: false, events, sourceAccess: parsed.sourceAccess };
    }
    record.parsed = { ...record.parsed, step1: parsed };
    record = transition(record, TASK_STATES.STEP1_RECORDED);
    await persist(adapter, record);

    if (parsed.kind === "safety_gate") {
      record.parsed.final = parsed;
      record = transition(record, TASK_STATES.FINAL_VALIDATED);
      record = transition(record, TASK_STATES.AWAITING_EXISTING_SUBMISSION);
      await persist(adapter, record);
      return {
        ok: true,
        safetyGate: true,
        choice: parsed.choice,
        confidence: parsed.confidence,
        parsed,
        record,
        fingerprint: identity.fingerprint,
        pageFingerprint: capture.pageFingerprint,
        submitted: false,
        events,
      };
    }
  }

  if (record.state === TASK_STATES.STEP1_RECORDED || (record.state === TASK_STATES.TURN2_SENT && !record.rawResponses?.turn2)) {
    const match = await assertSameTask("Turn 2");
    if (!match.ok) return { ...match, record, submitted: false, events };

    const planned = planTurn2Attachments(references);
    const referenceZip = planned.attachments.length
      ? packImagesZip(planned.attachments, zipFilenameForTask("references", capture.taskNumber))
      : null;
    if (referenceZip && !referenceZip.ok) {
      return { ok: false, reason: referenceZip.reason, submitted: false, events };
    }
    const message = composeTurn2Message({
      originalPrompt: capture.originalPrompt,
      translation: capture.translation,
      hints: capture.hints,
      referenceFilenames: references.map((r) => r.filename),
      taskNumber: capture.taskNumber,
      zipFilename: referenceZip?.filename,
    });
    if (capture.taskNumber && !message.startsWith(String(capture.taskNumber))) {
      return { ok: false, reason: "Turn 2 message must start with the task number", submitted: false, events };
    }
    const turn2Attachments = referenceZip ? [referenceZip] : [];

    if (!alreadySent(record, "turn2")) {
      const sent = await adapter.sendTurn({
        turn: 2,
        text: message,
        attachments: turn2Attachments,
        conversationId: record.conversationId,
        expectedCount: turn2Attachments.length,
      });
      if (!sent?.ok) {
        return { ok: false, reason: sent?.reason || "Turn 2 send failed", submitted: false, events };
      }
      if (record.conversationId && sent.conversationId && sent.conversationId !== record.conversationId) {
        record = markReconciliation(record, "conversation changed between turns");
        await persist(adapter, record);
        return { ok: false, reason: record.reconcileReason, needsReconciliation: true, record, submitted: false, events };
      }
      record = recordSend(record, "turn2", { messageId: sent.messageId || null });
      record = transition(record, TASK_STATES.TURN2_SENT);
      await persist(adapter, record);
      log("Turn 2 sent with original prompt and references");
    } else {
      log("Turn 2 already sent — skipping duplicate send");
    }

    const reply = record.rawResponses?.turn2
      ? { ok: true, text: record.rawResponses.turn2 }
      : await adapter.waitTurn({ turn: 2, conversationId: record.conversationId });
    if (!reply?.ok) {
      record = markReconciliation(record, reply?.reason || "Turn 2 timeout");
      await persist(adapter, record);
      return { ok: false, reason: record.reconcileReason, needsReconciliation: true, record, submitted: false, events };
    }
    const still = await assertSameTask("Turn 2 reply");
    if (!still.ok) return { ...still, record, submitted: false, events };

    record.rawResponses = { ...record.rawResponses, turn2: reply.text };
    const parsed = parseFinalReply(reply.text, record.parsed?.step1 || {});
    if (!parsed.ok) {
      const excerpt = String(reply.text || "").replace(/\s+/g, " ").trim().slice(0, 220);
      const reason = excerpt ? `${parsed.reason} — reply: ${excerpt}` : parsed.reason;
      record = markReconciliation(record, reason);
      await persist(adapter, record);
      return { ok: false, reason, record, submitted: false, events };
    }
    if (record.fingerprint !== identity.fingerprint) {
      record = markReconciliation(record, "final decision fingerprint mismatch");
      await persist(adapter, record);
      return { ok: false, reason: record.reconcileReason, needsReconciliation: true, record, submitted: false, events };
    }
    record.parsed = { ...record.parsed, final: parsed };
    record = transition(record, TASK_STATES.FINAL_VALIDATED);
    record = transition(record, TASK_STATES.AWAITING_EXISTING_SUBMISSION);
    await persist(adapter, record);
    return {
      ok: true,
      safetyGate: false,
      choice: parsed.choice,
      confidence: parsed.confidence,
      parsed,
      record,
      fingerprint: identity.fingerprint,
      pageFingerprint: capture.pageFingerprint,
      submitted: false,
      events,
      turn2Message: message,
    };
  }

  if (record.state === TASK_STATES.TURN1_SENT && record.rawResponses?.turn1 && !record.parsed?.step1) {
    const parsed = parseStep1Reply(record.rawResponses.turn1);
    if (!parsed.ok) {
      record = markReconciliation(record, parsed.reason);
      await persist(adapter, record);
      return { ok: false, reason: parsed.reason, record, submitted: false, events };
    }
    record.parsed = { ...record.parsed, step1: parsed };
    record = transition(record, TASK_STATES.STEP1_RECORDED);
    await persist(adapter, record);
    return runTwoTurnEvaluation(adapter, capture, options);
  }

  return {
    ok: false,
    reason: `cannot resume from state ${record.state}`,
    needsReconciliation: true,
    record,
    submitted: false,
    events,
  };
}
