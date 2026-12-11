/**
 * Exact two-turn task messages for Visual Excellence v3.2.
 * Turn 1 never includes the original prompt, translation, hints, or references.
 */

export const TURN1_TEMPLATE = `Image-A = Image 1. Image-B = Image 2.
Complete Steps 0 and 1 under the project instructions and official rules. The original prompt will follow separately. Record the initial beauty preference, beauty gap, visible defects, Step 1 winner and source verification. If safety decides the result, return the final format with later steps N/A. Otherwise return only the provisional Step 1 assessment.`;

export function buildTurn1Message() {
  return TURN1_TEMPLATE;
}

/** Put the website task number on the first line of a ChatGPT message. */
export function withTaskNumber(taskNumber, message) {
  const number = String(taskNumber || "").trim();
  const body = String(message || "");
  if (!number) return body;
  if (body === number || body.startsWith(`${number}\n`)) return body;
  return `${number}\n\n${body}`;
}

export function zipFilenameForTask(kind, taskNumber) {
  const safe =
    String(taskNumber || "task")
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "task";
  return `task-${safe}-${kind}.zip`;
}

export function composeTurn1Message({ taskNumber, zipFilename, members } = {}) {
  const names = (members || []).filter(Boolean);
  const list = names.map((name) => `- ${name}`).join("\n");
  const zipLine = zipFilename
    ? `The attached ${zipFilename} contains the image pair in this order (use by filename):\n${list}\n\n`
    : "";
  return withTaskNumber(taskNumber, `${zipLine}${TURN1_TEMPLATE}`);
}

export function composeTurn2Message(fields = {}) {
  const message = buildTurn2Message(fields);
  const names = (fields.referenceFilenames || []).filter(Boolean);
  const zipLine =
    fields.zipFilename && names.length
      ? `The attached ${fields.zipFilename} contains the reference images in this order (use by filename):\n${names
          .map((name) => `- ${name}`)
          .join("\n")}\n\n`
      : "";
  return withTaskNumber(fields.taskNumber, `${zipLine}${message}`);
}

export function turn1LeaksBrief(message, capture = {}) {
  const text = String(message || "");
  if (!text.includes(TURN1_TEMPLATE)) return { leaked: true, reason: "Turn 1 message is not the exact template" };
  const secrets = [
    capture.originalPrompt,
    capture.translation,
    capture.rawPrompt,
    ...(capture.hints || []),
    ...(capture.referenceFilenames || []),
    capture.taskId && String(capture.taskId).length > 8 ? capture.taskId : "",
  ]
    .map((s) => String(s || "").trim())
    .filter((s) => s.length >= 4);

  for (const secret of secrets) {
    if (text.includes(secret)) {
      return { leaked: true, reason: "Turn 1 contains brief text" };
    }
  }
  if (/Original prompt:/i.test(text) || /Contextual hints/i.test(text) || /Translation/i.test(text)) {
    return { leaked: true, reason: "Turn 1 contains a brief heading" };
  }
  return { leaked: false };
}

function present(value) {
  return String(value ?? "").length > 0;
}

/**
 * Build Turn 2 text. Absent optional blocks are omitted.
 * Original Unicode, punctuation, and line breaks are preserved.
 */
export function buildTurn2Message({
  originalPrompt,
  translation,
  hints,
  referenceFilenames,
} = {}) {
  const parts = [`Original prompt:\n${originalPrompt ?? ""}`];

  if (present(translation)) {
    parts.push(`Translation (if supplied):\n${translation}`);
  }

  const hintLines = [];
  if (Array.isArray(hints) && hints.some((h) => present(h))) {
    hintLines.push(...hints.map((h) => String(h)).filter((h) => h.length > 0));
  } else if (typeof hints === "string" && present(hints)) {
    hintLines.push(hints);
  }
  const names = (referenceFilenames || []).filter(Boolean);
  if (hintLines.length) {
    if (names.length) hintLines.push(`Reference filenames: ${names.join(", ")}`);
    parts.push(`Contextual hints (if supplied; guidance only):\n${hintLines.join("\n")}`);
  }

  parts.push(
    "Complete Steps 2 and 3 for the same image pair using the recorded Step 1 assessment. Apply the official requested-effect exception if necessary and explicitly explain any revision. Return the required complete final evaluation format."
  );
  return parts.join("\n\n");
}

export function planTurn1Attachments(imageA, imageB) {
  if (!imageA?.base64 && !imageA?.bytes) {
    return { ok: false, reason: "missing image-A bytes" };
  }
  if (!imageB?.base64 && !imageB?.bytes) {
    return { ok: false, reason: "missing image-B bytes" };
  }
  return {
    ok: true,
    attachments: [
      { ...imageA, role: "image-A", mapsTo: "Image 1", order: 0 },
      { ...imageB, role: "image-B", mapsTo: "Image 2", order: 1 },
    ],
  };
}

export function planTurn2Attachments(references) {
  const list = Array.isArray(references) ? references : [];
  return {
    ok: true,
    attachments: list.map((ref, index) => ({
      ...ref,
      role: "reference",
      order: index,
    })),
  };
}

export function verifyAttachmentOrder(expectedNames, observedNames) {
  const expected = (expectedNames || []).map((n) => String(n || "").toLowerCase());
  const observed = (observedNames || []).map((n) => String(n || "").toLowerCase());
  if (!expected.length) return { ok: true, skipped: true };
  if (observed.length && observed.length !== expected.length) {
    return {
      ok: false,
      reason: `attachment count ${observed.length} does not match expected ${expected.length}`,
    };
  }
  if (!observed.length) {
    return { ok: true, unverifiedNames: true };
  }
  const named = observed.filter((n) => /image-a|image-b|reference-\d+/.test(n));
  if (named.length === expected.length) {
    for (let i = 0; i < expected.length; i++) {
      const stem = expected[i].replace(/\.[^.]+$/, "");
      if (!named[i].includes(stem)) {
        return { ok: false, reason: `attachment order mismatch at position ${i + 1}` };
      }
    }
  }
  return { ok: true };
}
