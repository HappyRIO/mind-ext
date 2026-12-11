/**
 * Capture shaping for Visual Excellence v3.2.
 * Prompt sections stay exact. Candidate mapping is image-A → Image 1, image-B → Image 2.
 */

export function splitPromptSections(raw) {
  const text = String(raw ?? "");
  const transMatch = text.match(/TRANSLATION\s*:\s*/i);
  const origMatch = text.match(/ORIGINAL\s*:\s*/i);

  if (!transMatch && !origMatch) {
    return { originalPrompt: text, translation: "", raw: text, labeled: false };
  }

  const sliceAfter = (match, otherMatch) => {
    const start = match.index + match[0].length;
    let end = text.length;
    if (otherMatch && otherMatch.index > match.index) end = otherMatch.index;
    let section = text.slice(start, end);
    if (section.startsWith("\r\n")) section = section.slice(2);
    else if (section.startsWith("\n")) section = section.slice(1);
    if (otherMatch && otherMatch.index > match.index) {
      section = section.replace(/\r?\n$/, "");
    }
    return section;
  };

  return {
    originalPrompt: origMatch ? sliceAfter(origMatch, transMatch) : text,
    translation: transMatch ? sliceAfter(transMatch, origMatch) : "",
    raw: text,
    labeled: true,
  };
}

export function candidateFilename(which, mime, bytes, extensionForMime) {
  const ext = extensionForMime(mime, bytes);
  return which === "B" ? `image-B.${ext}` : `image-A.${ext}`;
}

export function referenceFilename(index, mime, bytes, extensionForMime) {
  const ext = extensionForMime(mime, bytes);
  return `reference-${index + 1}.${ext}`;
}

/**
 * image-A is Generated image 1 / Image 1. image-B is Generated image 2 / Image 2.
 * Ambiguous or swapped labels are rejected.
 */
export function verifyCandidateMapping(imageA, imageB) {
  if (!imageA || !imageB) {
    return { ok: false, reason: "missing candidate image" };
  }
  if (imageA.sameNodeAsB || (imageA.nodeId && imageA.nodeId === imageB.nodeId)) {
    return { ok: false, reason: "ambiguous candidate mapping: both labels point at one image" };
  }
  const altA = String(imageA.alt || "");
  const altB = String(imageB.alt || "");
  const idA = String(imageA.elementId || "");
  const idB = String(imageB.elementId || "");

  if (/generated image 2/i.test(altA) || /(^|-)img-2$/i.test(idA) || idA === "img-2") {
    return { ok: false, reason: "swapped labels: image-A is not Image 1" };
  }
  if (/generated image 1/i.test(altB) || /(^|-)img-1$/i.test(idB) || idB === "img-1") {
    return { ok: false, reason: "swapped labels: image-B is not Image 2" };
  }
  if (imageA.role && imageA.role !== "image-A") {
    return { ok: false, reason: "swapped labels: first candidate is not image-A" };
  }
  if (imageB.role && imageB.role !== "image-B") {
    return { ok: false, reason: "swapped labels: second candidate is not image-B" };
  }
  return { ok: true, image1: "image-A", image2: "image-B" };
}

export function collectHintBlock(hints, referenceFilenames) {
  const notes = (hints || []).map((h) => String(h ?? "")).filter((h) => h.length > 0);
  const names = (referenceFilenames || []).filter(Boolean);
  if (!notes.length && !names.length) return "";
  if (!notes.length) return "";
  const lines = [...notes];
  if (names.length) lines.push(`Reference filenames: ${names.join(", ")}`);
  return lines.join("\n");
}
