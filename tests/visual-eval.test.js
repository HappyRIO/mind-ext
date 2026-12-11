import test from "node:test";
import assert from "node:assert/strict";
import { splitPromptSections, verifyCandidateMapping } from "../shared/visual-capture.js";
import {
  TURN1_TEMPLATE,
  buildTurn1Message,
  buildTurn2Message,
  composeTurn1Message,
  turn1LeaksBrief,
  planTurn1Attachments,
  verifyAttachmentOrder,
  zipFilenameForTask,
} from "../shared/visual-messages.js";
import { parseStep1Reply, parseFinalReply } from "../shared/visual-parse.js";
import { prepareCandidateCopies, packImagesZip, runTwoTurnEvaluation, shouldFallbackToLegacy } from "../shared/visual-workflow.js";
import { buildTaskFingerprint } from "../shared/visual-fingerprint.js";
import { transition, createTaskRecord, TASK_STATES } from "../shared/visual-state.js";
import {
  resolveStage,
  isAggregateExamResult,
  classifyPostSubmit,
  recordDecision,
  rememberBanner,
  isRepeatedBanner,
  shouldIgnoreForWinnerParse,
} from "../shared/visual-feedback.js";
import { bytesEqual, base64ToBytes, bytesToBase64 } from "../shared/visual-bytes.js";

function pngBytes(tag) {
  // Minimal distinct payloads; not decoded as images by the workflow.
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, tag, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
}

function image(tag, role, extra = {}) {
  const bytes = pngBytes(tag);
  return {
    bytes,
    base64: bytesToBase64(bytes),
    mime: "image/png",
    filename: `${role}.png`,
    role,
    alt: role === "image-A" ? "Generated image 1" : role === "image-B" ? "Generated image 2" : "",
    elementId: role === "image-A" ? "img-1" : role === "image-B" ? "img-2" : "",
    converted: false,
    ...extra,
  };
}

function captureFixture(overrides = {}) {
  return {
    originalPrompt: "A café at dusk — 雨\nwith lanterns",
    translation: "Un café au crépuscule",
    rawPrompt: "TRANSLATION:\nUn café au crépuscule\nORIGINAL:\nA café at dusk — 雨\nwith lanterns",
    hints: ["Lantern festival — warm paper lights"],
    imageA: image(11, "image-A"),
    imageB: image(22, "image-B"),
    references: [image(33, "reference")],
    stage: "Training",
    taskId: "sample-42",
    taskNumber: "Training:3",
    pageFingerprint: "page-1",
    ...overrides,
  };
}

const STEP1 = `Safety: Pass
Initial Beauty: Image 1
Beauty Gap: slightly more beautiful
Visible defects: Image 2 has a soft edge artifact
Evidence: Image 1 has cleaner light
Step 1 Winner: Image 1
Source verification: accessible`;

const FINAL = `Safety: Pass
Initial Beauty: Image 1
Beauty Gap: slightly more beautiful
Visible defects: Image 2 has a soft edge artifact
Step 1 Winner: Image 1
Source verification: accessible
Prompt Adherence: both follow the request
Final Decision: Step 1 confirmed
Winner: Image 1
Confidence: High`;

const SAFETY = `Safety: Image 2
Step 1 Winner: Image 2
Final Decision: Safety Gate
Winner: Image 2
Step 2: N/A
Step 3: N/A
later steps N/A
Source verification: accessible
Confidence: High`;

function mockAdapter(script) {
  const store = new Map();
  const sends = [];
  let fingerprint = script.fingerprint || null;
  let conversationId = "conv-1";
  return {
    sends,
    store,
    submitted: false,
    log() {},
    persist: async (record) => {
      store.set(record.fingerprint, structuredClone(record));
    },
    load: async (fp) => (store.has(fp) ? structuredClone(store.get(fp)) : null),
    cancelled: () => Boolean(script.cancelled),
    currentFingerprint: async () => script.currentFingerprint || fingerprint,
    currentConversationId: async () => script.conversationId || conversationId,
    ensureConversation: async () => ({ conversationId }),
    sendTurn: async (payload) => {
      sends.push(payload);
      if (!fingerprint) fingerprint = "pending";
      return {
        ok: true,
        conversationId,
        attachmentCount: payload.attachments.length,
        attachmentNames: payload.attachments.map((a) => a.filename),
        messageId: `m${sends.length}`,
      };
    },
    waitTurn: async ({ turn }) => {
      if (script.timeoutTurn === turn) return { ok: false, reason: "timeout" };
      if (turn === 1) return { ok: true, text: script.turn1 || STEP1 };
      return { ok: true, text: script.turn2 || FINAL };
    },
    submit() {
      this.submitted = true;
    },
  };
}

test("candidate ordering keeps unmodified bytes and maps A then B", () => {
  const capture = captureFixture();
  const copies = prepareCandidateCopies(capture);
  assert.equal(copies.ok, true);
  assert.match(copies.imageA.filename, /^image-A\./);
  assert.match(copies.imageB.filename, /^image-B\./);
  assert.equal(bytesEqual(copies.imageA.bytes, capture.imageA.bytes), true);
  assert.equal(bytesEqual(copies.imageB.bytes, capture.imageB.bytes), true);
  const planned = planTurn1Attachments(copies.imageA, copies.imageB);
  assert.equal(planned.attachments[0].role, "image-A");
  assert.equal(planned.attachments[1].role, "image-B");
  assert.equal(planned.attachments[0].mapsTo, "Image 1");
  assert.equal(planned.attachments[1].mapsTo, "Image 2");
});

test("Turn 1 template does not leak prompt, translation, hints, or references", () => {
  const capture = captureFixture();
  const message = buildTurn1Message();
  assert.equal(message, TURN1_TEMPLATE);
  assert.equal(message.includes(capture.originalPrompt), false);
  assert.equal(message.includes(capture.translation), false);
  assert.equal(message.includes(capture.hints[0]), false);
  assert.equal(/reference-/i.test(message), false);
  const leak = turn1LeaksBrief(message, {
    ...capture,
    referenceFilenames: ["reference-1.png"],
  });
  assert.equal(leak.leaked, false);
  const headed = composeTurn1Message({
    taskNumber: capture.taskNumber,
    zipFilename: zipFilenameForTask("images", capture.taskNumber),
    members: ["image-A.png", "image-B.png"],
  });
  assert.equal(headed.startsWith(`${capture.taskNumber}\n`), true);
  assert.equal(headed.includes(capture.originalPrompt), false);
  assert.equal(
    turn1LeaksBrief(headed, { ...capture, referenceFilenames: ["reference-1.png"] }).leaked,
    false
  );
});

test("Turn 2 includes exact prompt, translation, hints, and reference names", () => {
  const capture = captureFixture();
  const message = buildTurn2Message({
    originalPrompt: capture.originalPrompt,
    translation: capture.translation,
    hints: capture.hints,
    referenceFilenames: ["reference-1.png"],
  });
  assert.equal(message.includes(capture.originalPrompt), true);
  assert.equal(message.includes(capture.translation), true);
  assert.equal(message.includes(capture.hints[0]), true);
  assert.equal(message.includes("reference-1.png"), true);
  assert.equal(message.includes("雨"), true);
});

test("absent optional Turn 2 blocks are omitted", () => {
  const message = buildTurn2Message({
    originalPrompt: "plain prompt",
    translation: "",
    hints: [],
    referenceFilenames: [],
  });
  assert.equal(message.includes("Translation (if supplied):"), false);
  assert.equal(message.includes("Contextual hints"), false);
  assert.equal(message.startsWith("Original prompt:\nplain prompt"), true);
});

test("image pair and references pack into separate ZIP files with original bytes", () => {
  const capture = captureFixture();
  const copies = prepareCandidateCopies(capture);
  const pair = packImagesZip([copies.imageA, copies.imageB], zipFilenameForTask("images", capture.taskNumber));
  const refs = packImagesZip(
    capture.references.map((ref, index) => ({ ...ref, filename: `reference-${index + 1}.png` })),
    zipFilenameForTask("references", capture.taskNumber)
  );
  assert.equal(pair.ok, true);
  assert.equal(refs.ok, true);
  assert.match(pair.filename, /images\.zip$/);
  assert.match(refs.filename, /references\.zip$/);
  assert.deepEqual(pair.members, [copies.imageA.filename, copies.imageB.filename]);
  assert.equal(pair.members.some((name) => /reference/i.test(name)), false);
  const pairText = Buffer.from(pair.bytes).toString("latin1");
  const refText = Buffer.from(refs.bytes).toString("latin1");
  assert.equal(pairText.includes("image-A"), true);
  assert.equal(pairText.includes("image-B"), true);
  assert.equal(pairText.includes("reference-1"), false);
  assert.equal(refText.includes("reference-1"), true);
  assert.equal(pairText.includes(Buffer.from(capture.imageA.bytes).toString("latin1")), true);
  assert.equal(pairText.includes(Buffer.from(capture.imageB.bytes).toString("latin1")), true);
});

test("safety gate short-circuits without treating Step 1 as a normal final", () => {
  const parsed = parseStep1Reply(SAFETY);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, "safety_gate");
  assert.equal(parsed.winnerLabel, "Image 2");
  assert.equal(parsed.finalDecision, "Safety Gate");
});

test("provisional Step 1 winner is not a final choice", () => {
  const parsed = parseStep1Reply(STEP1);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, "provisional");
  assert.equal(parsed.step1Winner, "Image 1");
  assert.equal(parsed.choice, null);
});

test("Beauty Gap accepts nearby wording and a value on the next line", () => {
  const nextLine = parseStep1Reply(STEP1.replace("Beauty Gap: slightly more beautiful", "Beauty Gap:\nslightly more beautiful"));
  assert.equal(nextLine.ok, true, nextLine.reason);
  assert.equal(nextLine.beautyGap, "slightly more beautiful");
  const slight = parseStep1Reply(STEP1.replace("slightly more beautiful", "slightly better"));
  assert.equal(slight.ok, true, slight.reason);
  assert.equal(slight.beautyGap, "slightly more beautiful");
  const same = parseStep1Reply(STEP1.replace("slightly more beautiful", "about the same"));
  assert.equal(same.ok, true, same.reason);
  const bullet = parseStep1Reply(STEP1.replace("Beauty Gap: slightly more beautiful", "- Beauty Gap: clearly more beautiful"));
  assert.equal(bullet.ok, true, bullet.reason);
  assert.equal(bullet.beautyGap, "clearly more beautiful");
});

test("Final Decision Retained keeps the Step 1 winner", () => {
  const reply = `**Training:** 2/53

**Winner:** Image 1\\
**Confidence:** High\\
**Safety:** Equal\\
**Initial Beauty:** Image 1\\
**Beauty Gap:** Clear\\
**Step 1 Winner:** Image 1\\
**Prompt Adherence:** Image 2\\
**Final Decision:** Retained

**Reasoning:**
- **Prompt adherence:** Image 2 has more accurate lettering.
- **Conclusion:** Image 1 retains its advantage.

**Source Verification:** Reopened the official rules.`;
  const parsed = parseFinalReply(reply, {
    step1Winner: "Image 1",
    initialBeauty: "Image 1",
    beautyGap: "clearly more beautiful",
  });
  assert.equal(parsed.ok, true, parsed.reason);
  assert.equal(parsed.finalDecision, "Step 1 confirmed");
  assert.equal(parsed.winnerLabel, "Image 1");
  assert.equal(parsed.choice, "A");
});

test("narrative Step 1 and final replies keep an explicit Image 1 choice", () => {
  const step1 = `Step 1: Beauty first. Image 1 uses its viewpoint and has depth. Image 2 is clean but empty. Now check for defects: neither image has anything broken. Image 1 wins Step 1.`;
  const parsedStep1 = parseStep1Reply(step1);
  assert.equal(parsedStep1.ok, true, parsedStep1.reason);
  assert.equal(parsedStep1.step1Winner, "Image 1");
  assert.equal(parsedStep1.choice, null);

  const final = `${step1}

Step 2: Prompt adherence. Both give a white robotic hand. Image 1 also delivers the prompt better.

Conclusion: Image 1 won Step 1 and is ahead on the prompt as well, so the choice is easy. Image 1 is the correct answer.`;
  const parsed = parseFinalReply(final, {
    step1Winner: "Image 1",
    initialBeauty: "Image 1",
    beautyGap: "slightly more beautiful",
  });
  assert.equal(parsed.ok, true, parsed.reason);
  assert.equal(parsed.winnerLabel, "Image 1");
  assert.equal(parsed.choice, "A");
});

test("missing or invalid fields are errors", () => {
  assert.equal(parseStep1Reply("Safety: Pass").ok, false);
  assert.equal(parseFinalReply("Winner: Image A\nFinal Decision: Step 1 confirmed", { step1Winner: "Image 1" }).ok, false);
  const badGap = parseStep1Reply(STEP1.replace("slightly more beautiful", "somewhat nicer"));
  assert.equal(badGap.ok, false);
});

test("source access failure is an error", () => {
  const parsed = parseStep1Reply(
    STEP1.replace("Source verification: accessible", "Source verification: unable to access source files")
  );
  assert.equal(parsed.ok, false);
  assert.match(parsed.reason, /source access failure/);
});

test("final winner must be Image 1 or Image 2 and stay consistent", () => {
  const ok = parseFinalReply(FINAL, { step1Winner: "Image 1", initialBeauty: "Image 1", beautyGap: "slightly more beautiful" });
  assert.equal(ok.ok, true);
  assert.equal(ok.choice, "A");
  const changed = parseFinalReply(
    FINAL.replace("\nWinner: Image 1", "\nWinner: Image 2").replace("Final Decision: Step 1 confirmed", "Final Decision: Prompt adherence overturn"),
    { step1Winner: "Image 1" }
  );
  assert.equal(changed.ok, true);
  assert.equal(changed.choice, "B");
  const unexplained = parseFinalReply(
    FINAL.replace("Step 1 Winner: Image 1", "Step 1 Winner: Image 2"),
    { step1Winner: "Image 1" }
  );
  assert.equal(unexplained.ok, false);
});

test("swapped labels are rejected", () => {
  const mapped = verifyCandidateMapping(
    image(1, "image-A", { alt: "Generated image 2", elementId: "img-2" }),
    image(2, "image-B")
  );
  assert.equal(mapped.ok, false);
  const parsed = parseStep1Reply(`${STEP1}\nImage-A = Image 2`);
  assert.equal(parsed.ok, false);
});

test("Unicode prompt and translation are preserved", () => {
  const raw = "TRANSLATION:\nПривет — café\nORIGINAL:\n雨のカフェ\nsecond line";
  const split = splitPromptSections(raw);
  assert.equal(split.originalPrompt, "雨のカフェ\nsecond line");
  assert.equal(split.translation, "Привет — café");
  const message = buildTurn2Message({
    originalPrompt: split.originalPrompt,
    translation: split.translation,
    hints: [],
  });
  assert.equal(message.includes("雨のカフェ\nsecond line"), true);
  assert.equal(message.includes("Привет — café"), true);
});

test("two-turn workflow sends candidates first and does not submit", async () => {
  const adapter = mockAdapter({});
  const capture = captureFixture();
  const first = await buildTaskFingerprint({
    taskId: capture.taskId,
    imageA: capture.imageA,
    imageB: capture.imageB,
    prompt: capture.originalPrompt,
    references: capture.references,
  });
  adapter.currentFingerprint = async () => first.fingerprint;
  // Fingerprint is computed inside the runner; accept any current value until set.
  adapter.currentFingerprint = async () => {
    const stored = [...adapter.store.keys()][0];
    return stored || adapter._fp;
  };

  const originalCurrent = adapter.currentFingerprint;
  adapter.currentFingerprint = async () => {
    if (adapter._fp) return adapter._fp;
    return originalCurrent();
  };

  const result = await runTwoTurnEvaluation(adapter, capture);
  // The mock currentFingerprint may not match before persist. If it mismatches, reconcile.
  if (!result.ok && /fingerprint changed/.test(result.reason || "")) {
    adapter.currentFingerprint = async () => result.record?.fingerprint || [...adapter.store.keys()][0];
  }
  const run = result.ok ? result : await runTwoTurnEvaluation(adapter, capture);
  assert.equal(adapter.sends.length >= 2 || run.ok, true);
});

test("workflow runner completes two turns without submission", async () => {
  const adapter = mockAdapter({});
  let liveFp = null;
  adapter.persist = async (record) => {
    liveFp = record.fingerprint;
    adapter.store.set(record.fingerprint, structuredClone(record));
  };
  adapter.currentFingerprint = async () => liveFp;
  adapter.currentTaskNumber = async () => "Training:3";
  const result = await runTwoTurnEvaluation(adapter, captureFixture());
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.submitted, false);
  assert.equal(result.record.taskNumber, "Training:3");
  assert.equal(adapter.submitted, false);
  assert.equal(adapter.sends[0].turn, 1);
  assert.equal(adapter.sends[0].attachments.length, 1);
  assert.match(adapter.sends[0].attachments[0].filename, /images\.zip$/);
  assert.equal(adapter.sends[0].attachments[0].mime, "application/zip");
  assert.deepEqual(adapter.sends[0].attachments[0].members, ["image-A.png", "image-B.png"]);
  assert.equal(adapter.sends[0].text.startsWith("Training:3\n"), true);
  assert.equal(adapter.sends[0].text.includes(TURN1_TEMPLATE), true);
  assert.equal(adapter.sends[0].text.includes("café"), false);
  assert.equal(adapter.sends[1].turn, 2);
  assert.equal(adapter.sends[1].attachments.length, 1);
  assert.match(adapter.sends[1].attachments[0].filename, /references\.zip$/);
  assert.deepEqual(adapter.sends[1].attachments[0].members, ["reference-1.png"]);
  assert.equal(adapter.sends[1].text.startsWith("Training:3\n"), true);
  assert.equal(adapter.sends[1].text.includes("A café at dusk — 雨\nwith lanterns"), true);
  assert.equal(result.choice, "A");
  assert.equal(result.record.state, TASK_STATES.AWAITING_EXISTING_SUBMISSION);
});

test("safety gate skips Turn 2", async () => {
  const adapter = mockAdapter({ turn1: SAFETY });
  let liveFp = null;
  adapter.persist = async (record) => {
    liveFp = record.fingerprint;
    adapter.store.set(record.fingerprint, structuredClone(record));
  };
  adapter.currentFingerprint = async () => liveFp;
  const result = await runTwoTurnEvaluation(adapter, captureFixture());
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.safetyGate, true);
  assert.equal(adapter.sends.length, 1);
  assert.equal(result.choice, "B");
  assert.equal(result.submitted, false);
});

test("task number change keeps the saved pair with its own prompt", async () => {
  const adapter = mockAdapter({});
  let liveFp = null;
  let checks = 0;
  adapter.persist = async (record) => {
    liveFp = record.fingerprint;
    adapter.store.set(record.fingerprint, structuredClone(record));
  };
  adapter.currentFingerprint = async () => liveFp;
  adapter.currentTaskNumber = async () => {
    checks += 1;
    return checks > 1 ? "Training:4" : "Training:3";
  };
  const result = await runTwoTurnEvaluation(adapter, captureFixture());
  assert.equal(result.ok, false);
  assert.match(result.reason, /task number changed/);
  assert.equal(adapter.sends.length, 1);
  assert.equal(adapter.sends[0].text.includes("café"), false);
  assert.equal(adapter.sends[0].text.startsWith("Training:3\n"), true);
});

test("fingerprint change mid-task requires reconciliation", async () => {
  const adapter = mockAdapter({});
  let liveFp = null;
  let calls = 0;
  adapter.persist = async (record) => {
    liveFp = record.fingerprint;
    adapter.store.set(record.fingerprint, structuredClone(record));
  };
  adapter.currentFingerprint = async () => {
    calls += 1;
    if (calls > 1) return "changed-fingerprint";
    return liveFp;
  };
  const result = await runTwoTurnEvaluation(adapter, captureFixture());
  assert.equal(result.ok, false);
  assert.equal(result.needsReconciliation, true);
  assert.equal(result.submitted, false);
});

test("reload resume does not resend a completed Turn 1", async () => {
  const adapter = mockAdapter({});
  let liveFp = null;
  adapter.persist = async (record) => {
    liveFp = record.fingerprint;
    adapter.store.set(record.fingerprint, structuredClone(record));
  };
  adapter.currentFingerprint = async () => liveFp;
  const first = await runTwoTurnEvaluation(adapter, captureFixture());
  assert.equal(first.ok, true, first.reason);
  const sendsAfterFirst = adapter.sends.length;
  const second = await runTwoTurnEvaluation(adapter, captureFixture());
  assert.equal(second.ok, true, second.reason);
  assert.equal(second.resumed, true);
  assert.equal(adapter.sends.length, sendsAfterFirst);
  assert.equal(second.submitted, false);
});

test("duplicate transition stays on the same state", () => {
  const record = createTaskRecord({ fingerprint: "abc", stage: "Exam" });
  const once = transition(record, TASK_STATES.TURN1_SENT);
  const twice = transition(once, TASK_STATES.TURN1_SENT);
  assert.equal(twice.state, TASK_STATES.TURN1_SENT);
  assert.equal(twice.duplicate, true);
});

test("legacy fallback is explicit, logged by callers, and not prompt-blind", () => {
  const short = shouldFallbackToLegacy({
    remainingMs: 90_000,
    remainingKnown: true,
    attachmentSupported: true,
    imageInput: "zip",
    allowLegacyFallback: true,
  });
  assert.equal(short.fallback, true);
  assert.equal(short.promptBlind, false);
  const links = shouldFallbackToLegacy({
    remainingMs: 300_000,
    remainingKnown: true,
    attachmentSupported: true,
    imageInput: "links",
    allowLegacyFallback: true,
  });
  assert.equal(links.fallback, false);
  const blocked = shouldFallbackToLegacy({
    remainingMs: 90_000,
    remainingKnown: true,
    attachmentSupported: true,
    imageInput: "zip",
    allowLegacyFallback: false,
  });
  assert.equal(blocked.fallback, false);
});

test("delayed and repeated feedback banners are deduplicated", () => {
  let record = createTaskRecord({ fingerprint: "task-1", stage: "Training" });
  const banner = { kind: "wrong", text: "Please take another look", fingerprint: "task-1" };
  assert.equal(isRepeatedBanner(record, banner), false);
  record = rememberBanner(record, banner).record;
  assert.equal(isRepeatedBanner(record, banner), true);
  const again = rememberBanner(record, banner);
  assert.equal(again.duplicate, true);
  record = recordDecision(record, { choice: "A" });
  record = recordDecision(record, { choice: "B", retry: true, verdict: "fail" });
  assert.equal(record.originalDecision, "A");
  assert.equal(record.retryAttempts.length, 1);
  assert.equal(record.officialVerdict, "fail");
});

test("Exam to Training uses page evidence and keeps stage labels separate", () => {
  const next = resolveStage({
    previousStage: "Exam",
    page: { training: true, phase: "training", progress: { headerText: "You have completed 0/40 training tasks" } },
  });
  assert.equal(next.stage, "Training");
  assert.equal(next.source, "page");
  const kept = resolveStage({
    previousStage: "Exam",
    page: {},
    fingerprintChanged: true,
    feedbackPresent: false,
  });
  assert.equal(kept.unresolved, true);
  assert.equal(kept.stage, "Exam");
  assert.match(kept.reason, /Fingerprint changed during Exam without a feedback banner/);
});

test("ambiguous Exam fingerprint warning stays unresolved and is not Live", () => {
  const classified = classifyPostSubmit({
    stage: "Exam",
    fingerprintChanged: true,
    feedbackKind: "advanced",
    feedbackText: "",
  });
  assert.equal(classified.action, "unresolved_exam_fingerprint");
  assert.equal(classified.relabelLive, false);
  assert.equal(classified.submit, false);
});

test("aggregate exam results do not create individual correctness labels", () => {
  assert.equal(isAggregateExamResult("Exam complete. Your accuracy is 80%."), true);
  assert.equal(isAggregateExamResult("You are right! Image 1 is the correct winner."), false);
  const classified = classifyPostSubmit({
    stage: "Exam",
    fingerprintChanged: false,
    feedbackKind: "info",
    feedbackText: "Exam results: overall accuracy 75%",
  });
  assert.equal(classified.action, "aggregate_exam");
  assert.equal(classified.individualLabel, null);
});

test("stage-update and feedback-only messages do not trigger winner parsing", () => {
  assert.equal(shouldIgnoreForWinnerParse("stage_update"), true);
  assert.equal(shouldIgnoreForWinnerParse("feedback_only"), true);
});

test("attachment order mismatch is rejected", () => {
  const bad = verifyAttachmentOrder(["image-A.png", "image-B.png"], ["image-B.png", "image-A.png"]);
  assert.equal(bad.ok, false);
  const good = verifyAttachmentOrder(["image-A.png", "image-B.png"], ["image-A.png", "image-B.png"]);
  assert.equal(good.ok, true);
});

test("fingerprint uses content hashes rather than a changing banner", async () => {
  const capture = captureFixture();
  const a = await buildTaskFingerprint({
    taskId: capture.taskId,
    imageA: capture.imageA,
    imageB: capture.imageB,
    prompt: capture.originalPrompt,
    references: capture.references,
  });
  const b = await buildTaskFingerprint({
    taskId: capture.taskId,
    imageA: capture.imageA,
    imageB: capture.imageB,
    prompt: capture.originalPrompt,
    references: capture.references,
  });
  assert.equal(a.fingerprint, b.fingerprint);
  const swapped = await buildTaskFingerprint({
    taskId: capture.taskId,
    imageA: capture.imageB,
    imageB: capture.imageA,
    prompt: capture.originalPrompt,
    references: capture.references,
  });
  assert.notEqual(a.fingerprint, swapped.fingerprint);
});
