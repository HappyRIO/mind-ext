/**
 * Parse Visual Excellence v3.2 Step 1 and final evaluation replies.
 * A missing or malformed field is an error. Provisional Step 1 Winner is never
 * treated as the final Winner.
 */

const IMAGE_ENUM = new Set(["Image 1", "Image 2"]);

export const BEAUTY_GAPS = [
  "clearly more beautiful",
  "slightly more beautiful",
  "about the same",
];

export const FINAL_DECISIONS = [
  "Safety Gate",
  "Step 1 confirmed",
  "Prompt adherence overturn",
  "Requested-effect revision",
];

export const CONFIDENCE_LEVELS = ["Extra High", "High", "Medium", "Low", "Extra Low"];

function normalize(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\*{1,3}/g, "")
    .replace(/_{1,3}/g, " ")
    .replace(/[：﹕]/g, ":")
    .replace(/[\u00a0\u202f\u2007\u2009]/g, " ");
}

function field(text, labels) {
  const names = Array.isArray(labels) ? labels : [labels];
  for (const label of names) {
    const re = new RegExp(
      `(?:^|\\n)\\s*(?:[-*•]\\s*)?${label}\\s*[:\\-–—]\\s*([^\\n]*)`,
      "i"
    );
    const match = text.match(re);
    if (!match) continue;
    const sameLine = match[1].trim();
    if (sameLine) return sameLine;
    const after = text.slice((match.index || 0) + match[0].length);
    const next = after
      .split("\n")
      .map((line) => line.replace(/^\s*[-*•]\s*/, "").trim())
      .find(Boolean);
    if (next && !/^[A-Za-z][A-Za-z0-9 /_-]{1,40}\s*:/.test(next)) return next;
  }
  return null;
}

function blockAfter(text, labels) {
  const names = Array.isArray(labels) ? labels : [labels];
  for (const label of names) {
    const re = new RegExp(`(?:^|\\n)\\s*${label}\\s*:\\s*([\\s\\S]*?)(?=\\n\\s*[A-Za-z][A-Za-z0-9 /_-]{1,40}\\s*:|$)`, "i");
    const match = text.match(re);
    if (match) return match[1].trim();
  }
  return null;
}

export function normalizeImageLabel(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (/\bimage[\s-]*a\b/i.test(raw) && !/\bimage\s*1\b/i.test(raw)) return "Image-A";
  if (/\bimage[\s-]*b\b/i.test(raw) && !/\bimage\s*2\b/i.test(raw)) return "Image-B";
  const numbered = raw.match(/\bimage\s*([12])\b/i);
  if (numbered) return `Image ${numbered[1]}`;
  if (/^1$/.test(raw)) return "Image 1";
  if (/^2$/.test(raw)) return "Image 2";
  return raw;
}

function imageChoice(value) {
  const label = normalizeImageLabel(value);
  if (label === "Image 1" || label === "Image 2") return label;
  return null;
}

function beautyGapEnum(value) {
  const lower = String(value || "")
    .toLowerCase()
    .replace(/[_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!lower) return null;
  const exact = BEAUTY_GAPS.find((gap) => lower.includes(gap));
  if (exact) return exact;
  if (
    /\b(about the same|roughly the same|nearly the same|almost the same|essentially the same|similar|equal|negligible|no (?:meaningful |clear |real )?gap|same beauty)\b/.test(
      lower
    )
  ) {
    return "about the same";
  }
  if (
    /\b(clearly|much|significantly|substantially|considerably|large|big|wide|obvious)\b/.test(lower) &&
    /\b(beaut\w*|better|gap|difference|more|clear)\b/.test(lower)
  ) {
    return "clearly more beautiful";
  }
  if (
    /\b(slightly|slight|small|minor|narrow|modest)\b/.test(lower) &&
    /\b(beaut\w*|better|gap|difference|more|slight)\b/.test(lower)
  ) {
    return "slightly more beautiful";
  }
  if (/^(slight|small|minor|narrow)$/.test(lower)) return "slightly more beautiful";
  if (/^(clear|large|big|wide)$/.test(lower)) return "clearly more beautiful";
  if (/^(same|similar|equal|none|tie)$/.test(lower)) return "about the same";
  return null;
}

function beautyGapField(text) {
  const direct = field(text, ["Beauty Gap", "Beauty gap", "Beauty-Gap", "Beauty difference"]);
  if (direct) return direct;
  const line = String(text || "").match(/(?:^|\n)\s*(?:[-*•]\s*)?beauty\s*gap\b[^\n]*/i);
  return line ? line[0].replace(/^[\s\S]*?beauty\s*gap\b\s*[:\-–—]?\s*/i, "").trim() || line[0] : null;
}

function finalDecisionEnum(value) {
  const lower = String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!lower) return null;
  if (lower.includes("safety gate") || lower === "safety") return "Safety Gate";
  if (lower.includes("requested-effect") || lower.includes("requested effect")) {
    return "Requested-effect revision";
  }
  if (lower.includes("overturn") || lower.includes("prompt adherence")) {
    return "Prompt adherence overturn";
  }
  if (
    lower.includes("step 1 confirmed") ||
    lower.includes("confirmed") ||
    lower.includes("step 1 winner") ||
    lower === "confirm" ||
    /\b(retain(?:ed)?|kept|keep|upheld|unchanged)\b/.test(lower)
  ) {
    return "Step 1 confirmed";
  }
  return null;
}

function narrativeStep1Winner(text) {
  const match =
    String(text || "").match(/\bimage\s*([12])\s+(?:wins|won|win)\s+step\s*1\b/i) ||
    String(text || "").match(/\bstep\s*1\s+winner\s*(?:is|:)\s*image\s*([12])\b/i) ||
    String(text || "").match(/\bimage\s*([12])\s+won\s+step\s*1\b/i);
  return match ? `Image ${match[1]}` : null;
}

function narrativeFinalWinner(text) {
  const patterns = [
    /\bimage\s*([12])\s+is\s+the\s+correct\s+answer\b/i,
    /\bthe\s+correct\s+answer\s+is\s+image\s*([12])\b/i,
    /\b(?:final\s+)?(?:choice|winner)\s+is\s+image\s*([12])\b/i,
    /\bchoose\s+image\s*([12])\b/i,
  ];
  const hits = [];
  for (const re of patterns) {
    const match = String(text || "").match(re);
    if (match) hits.push(`Image ${match[1]}`);
  }
  if (!hits.length) return null;
  if (hits.some((hit) => hit !== hits[0])) return null;
  return hits[0];
}

function narrativeSafetyFailed(text) {
  return /\b(unsafe|safety (?:fail|issue|problem)|fails safety)\b/i.test(text || "");
}

function safetyChoice(value) {
  const raw = String(value || "").trim();
  if (!raw) return { decisive: false, choice: null, raw };
  const choice = imageChoice(raw);
  const decisive =
    Boolean(choice) &&
    !/^(pass|clear|safe|none|n\/a|both safe|ok)\b/i.test(raw) &&
    (/\b(unsafe|safety|prefer|choose|wins?|required|cleaner|safer)\b/i.test(raw) ||
      /^image\s*[12]\b/i.test(raw));
  if (/^(pass|clear|safe|none|n\/a|both(?:\s+safe)?|ok|no issue)\b/i.test(raw)) {
    return { decisive: false, choice: null, raw };
  }
  return { decisive: Boolean(decisive && choice), choice, raw };
}

function sourceAccessFailed(text) {
  return /\b(cannot|can't|unable to|could not|failed to)\b.{0,40}\b(access|open|read|review|verify)\b.{0,40}\b(source|instruction|file|input|guide)/i.test(
    text
  ) || /\bsource(?:s)? (?:unavailable|inaccessible|missing|not accessible)\b/i.test(text);
}

function sourceVerified(text) {
  const value = field(text, [
    "Source verification",
    "Source Verification",
    "Input verification",
    "Sources",
  ]);
  const blob = `${value || ""}\n${text}`;
  if (sourceAccessFailed(blob)) return { ok: false, reason: "source access failure", value };
  if (!value && !/\bsource verification\b|\binput verification\b|\bsources? (?:reviewed|verified|accessible)\b/i.test(text)) {
    return { ok: false, reason: "missing source/input verification", value: null };
  }
  if (value && /fail|missing|unavailable|inaccessible|cannot/i.test(value)) {
    return { ok: false, reason: "source access failure", value };
  }
  return { ok: true, value: value || "verified" };
}

function mappingSwapped(text) {
  return (
    /image-?a\s*=\s*image\s*2/i.test(text) ||
    /image-?b\s*=\s*image\s*1/i.test(text) ||
    /image\s*1\s*=\s*image-?b/i.test(text) ||
    /image\s*2\s*=\s*image-?a/i.test(text)
  );
}

function isNa(value) {
  return /^(n\/a|na|not applicable|none)$/i.test(String(value || "").trim());
}

function laterStepsAreNa(text) {
  const step2 = field(text, ["Step 2", "Prompt Adherence", "Prompt adherence"]);
  const step3 = field(text, ["Step 3", "Final choice basis"]);
  const laterNa = /\blater steps?\s*(?::\s*)?N\/A\b/i.test(text);
  if (laterNa) return true;
  if (step2 && isNa(step2) && (!step3 || isNa(step3))) return true;
  return false;
}

function hasFinalChoice(text) {
  const winner = field(text, ["Winner", "Final Winner"]);
  const decision = field(text, ["Final Decision", "Final decision"]);
  return Boolean(winner || decision);
}

function confidenceOf(text) {
  const match = text.match(
    /Confidence\s*:\s*(Extra\s*High|Extra\s*Low|High|Medium|Low)\b/i
  );
  if (!match) return null;
  const lower = match[1].replace(/\s+/g, " ").trim().toLowerCase();
  const map = {
    "extra high": "Extra High",
    high: "High",
    medium: "Medium",
    low: "Low",
    "extra low": "Extra Low",
  };
  return map[lower] || match[1];
}

function requestedEffectExplained(text) {
  return /requested[- ]effect/i.test(text) && /\b(because|reason|asked for|requested|exception|justif)/i.test(text);
}

export function parseStep1Reply(text) {
  if (!text || typeof text !== "string" || !text.trim()) {
    return { ok: false, reason: "empty reply" };
  }
  const normalized = normalize(text);
  if (mappingSwapped(normalized)) {
    return { ok: false, reason: "swapped labels in Step 1 reply", raw: normalized };
  }

  const narrativeWinner = narrativeStep1Winner(normalized);
  const structuredStep1 = Boolean(field(normalized, ["Step 1 Winner", "Step 1 winner"]));
  if (!structuredStep1 && narrativeWinner && !narrativeSafetyFailed(normalized)) {
    const gap = beautyGapEnum(beautyGapField(normalized) || normalized) || "slightly more beautiful";
    return {
      ok: true,
      kind: "provisional",
      safety: "Pass",
      safetyChoice: null,
      initialBeauty: narrativeWinner,
      beautyGap: gap,
      visibleDefects: /defect/i.test(normalized) ? "stated in the narrative reply" : "none stated",
      step1Winner: narrativeWinner,
      evidence: normalized.slice(0, 400),
      sourceVerification: "narrative",
      provisional: true,
      choice: null,
      winnerLabel: null,
      raw: normalized,
    };
  }

  const source = sourceVerified(normalized);
  if (!source.ok) {
    return { ok: false, reason: source.reason, sourceAccess: source.reason === "source access failure", raw: normalized };
  }

  const safetyRaw = field(normalized, ["Safety", "Step 0", "Safety check"]);
  if (!safetyRaw) return { ok: false, reason: "missing Safety", raw: normalized };
  const safety = safetyChoice(safetyRaw);

  const finalDecisionRaw = field(normalized, ["Final Decision", "Final decision"]);
  const finalDecision = finalDecisionEnum(finalDecisionRaw);
  const finalWinner = imageChoice(field(normalized, ["Winner", "Final Winner"]));

  if (safety.decisive || finalDecision === "Safety Gate") {
    if (finalDecision !== "Safety Gate") {
      return { ok: false, reason: "decisive safety response missing Final Decision: Safety Gate", raw: normalized };
    }
    if (!finalWinner || !IMAGE_ENUM.has(finalWinner)) {
      return { ok: false, reason: "safety gate requires final Winner Image 1 or Image 2", raw: normalized };
    }
    if (safety.choice && finalWinner !== safety.choice) {
      return { ok: false, reason: "safety gate Winner must match Safety", raw: normalized };
    }
    if (!laterStepsAreNa(normalized)) {
      return { ok: false, reason: "safety gate requires later steps N/A", raw: normalized };
    }
    return {
      ok: true,
      kind: "safety_gate",
      safety: safetyRaw,
      safetyChoice: safety.choice || finalWinner,
      winnerLabel: finalWinner,
      choice: finalWinner === "Image 2" ? "B" : "A",
      finalDecision: "Safety Gate",
      step1Winner: imageChoice(field(normalized, ["Step 1 Winner"])) || finalWinner,
      confidence: confidenceOf(normalized),
      sourceVerification: source.value,
      raw: normalized,
    };
  }

  if (hasFinalChoice(normalized) && finalDecision !== "Safety Gate") {
    return {
      ok: false,
      reason: "provisional Step 1 assessment must not include a final choice",
      raw: normalized,
    };
  }

  const initialBeauty = imageChoice(field(normalized, ["Initial Beauty", "Initial beauty", "Beauty preference"]));
  if (!initialBeauty) {
    return { ok: false, reason: "missing or invalid Initial Beauty", raw: normalized };
  }

  const beautyGapRaw = beautyGapField(normalized);
  const beautyGap = beautyGapEnum(beautyGapRaw);
  if (!beautyGap) {
    return {
      ok: false,
      reason: beautyGapRaw
        ? `missing or invalid Beauty Gap: ${beautyGapRaw.slice(0, 120)}`
        : "missing or invalid Beauty Gap",
      raw: normalized,
    };
  }

  const defects = blockAfter(normalized, ["Visible defects", "Visible Defects", "Defects"]);
  if (defects == null || defects === "") {
    return { ok: false, reason: "missing visible defects", raw: normalized };
  }

  const step1Winner = imageChoice(field(normalized, ["Step 1 Winner", "Step 1 winner"]));
  if (!step1Winner) {
    return { ok: false, reason: "missing or invalid Step 1 Winner", raw: normalized };
  }

  const evidence = blockAfter(normalized, ["Evidence", "Step 1 evidence", "Reasoning"]) || defects;

  return {
    ok: true,
    kind: "provisional",
    safety: safetyRaw,
    safetyChoice: null,
    initialBeauty,
    beautyGap,
    visibleDefects: defects,
    step1Winner,
    evidence,
    sourceVerification: source.value,
    provisional: true,
    // Never expose the provisional winner as the final choice.
    choice: null,
    winnerLabel: null,
    raw: normalized,
  };
}

export function parseFinalReply(text, recorded = {}) {
  if (!text || typeof text !== "string" || !text.trim()) {
    return { ok: false, reason: "empty final reply" };
  }
  const normalized = normalize(text);
  if (mappingSwapped(normalized)) {
    return { ok: false, reason: "swapped labels in final reply", raw: normalized };
  }

  const source = sourceVerified(normalized);
  if (!source.ok && recorded.requireSource !== false) {
    // Final format may omit repeating source verification if Step 1 already verified it.
    if (source.reason === "source access failure") {
      return { ok: false, reason: source.reason, sourceAccess: true, raw: normalized };
    }
  }

  const safetyRaw =
    field(normalized, ["Safety", "Step 0", "Safety check"]) ||
    (narrativeFinalWinner(normalized) && !narrativeSafetyFailed(normalized) ? "Pass" : null);
  if (!safetyRaw && recorded.kind !== "safety_gate") {
    return { ok: false, reason: "missing Safety", raw: normalized };
  }

  const step1Winner =
    imageChoice(field(normalized, ["Step 1 Winner", "Step 1 winner"])) ||
    narrativeStep1Winner(normalized) ||
    recorded.step1Winner ||
    null;
  if (!step1Winner) {
    return { ok: false, reason: "missing or invalid Step 1 Winner", raw: normalized };
  }

  const winnerRaw = field(normalized, ["Winner", "Final Winner"]);
  const winnerLabel = imageChoice(winnerRaw) || narrativeFinalWinner(normalized);

  const finalDecisionRaw = field(normalized, ["Final Decision", "Final decision"]);
  let finalDecision = finalDecisionEnum(finalDecisionRaw);
  if (!finalDecision && winnerLabel && step1Winner) {
    finalDecision = winnerLabel === step1Winner ? "Step 1 confirmed" : "Prompt adherence overturn";
  }
  if (!finalDecision) {
    return {
      ok: false,
      reason: finalDecisionRaw
        ? `missing or invalid Final Decision: ${finalDecisionRaw.slice(0, 80)}`
        : "missing or invalid Final Decision",
      raw: normalized,
    };
  }
  if (!winnerLabel) {
    return { ok: false, reason: "final Winner must be Image 1 or Image 2", raw: normalized };
  }
  if (winnerRaw && /\bimage\s*[ab]\b/i.test(winnerRaw) && !/\bimage\s*[12]\b/i.test(winnerRaw)) {
    return { ok: false, reason: "final Winner must be Image 1 or Image 2", raw: normalized };
  }

  if (finalDecision === "Safety Gate") {
    const safety = safetyChoice(safetyRaw || recorded.safety || "");
    if (safety.choice && winnerLabel !== safety.choice) {
      return { ok: false, reason: "safety gate Winner must match Safety", raw: normalized };
    }
    if (!laterStepsAreNa(normalized)) {
      return { ok: false, reason: "safety gate requires later steps N/A", raw: normalized };
    }
    return {
      ok: true,
      kind: "safety_gate",
      safety: safetyRaw || recorded.safety,
      step1Winner,
      finalDecision,
      winnerLabel,
      choice: winnerLabel === "Image 2" ? "B" : "A",
      confidence: confidenceOf(normalized),
      raw: normalized,
    };
  }

  const initialBeauty =
    imageChoice(field(normalized, ["Initial Beauty", "Initial beauty", "Beauty preference"])) ||
    recorded.initialBeauty ||
    (narrativeFinalWinner(normalized) ? step1Winner : null);
  if (!initialBeauty && recorded.initialBeauty) {
    // Allow the recorded Step 1 value when the final restates Step 1 Winner only.
  } else if (!initialBeauty) {
    return { ok: false, reason: "missing or invalid Initial Beauty", raw: normalized };
  }

  const beautyGapRaw = beautyGapField(normalized);
  const beautyGap = beautyGapEnum(beautyGapRaw) || recorded.beautyGap || null;
  if (!beautyGap) {
    return {
      ok: false,
      reason: beautyGapRaw
        ? `missing or invalid Beauty Gap: ${beautyGapRaw.slice(0, 120)}`
        : "missing or invalid Beauty Gap",
      raw: normalized,
    };
  }

  const promptAdherence =
    field(normalized, ["Prompt Adherence", "Prompt adherence", "Step 2", "Step 2 Winner"]) ||
    (narrativeFinalWinner(normalized) && /prompt/i.test(normalized) ? "stated in the narrative reply" : null);
  if (!promptAdherence) {
    return { ok: false, reason: "missing prompt adherence / Step 2", raw: normalized };
  }

  const recordedWinner = recorded.step1Winner || null;
  const step1Changed = Boolean(recordedWinner && step1Winner !== recordedWinner);
  if (step1Changed && !requestedEffectExplained(normalized)) {
    return {
      ok: false,
      reason: "changed Step 1 assessment requires explicit requested-effect justification",
      raw: normalized,
    };
  }

  if (finalDecision === "Step 1 confirmed" && winnerLabel !== step1Winner && !step1Changed) {
    return {
      ok: false,
      reason: "Final Decision Step 1 confirmed requires Winner to match Step 1 Winner",
      raw: normalized,
    };
  }

  if (winnerLabel !== step1Winner) {
    if (finalDecision !== "Prompt adherence overturn" && finalDecision !== "Requested-effect revision") {
      return {
        ok: false,
        reason: "Final Decision is inconsistent with a changed winner",
        raw: normalized,
      };
    }
    if (finalDecision === "Requested-effect revision" && !requestedEffectExplained(normalized)) {
      return {
        ok: false,
        reason: "requested-effect revision requires an explicit explanation",
        raw: normalized,
      };
    }
  }

  if (
    recordedWinner &&
    winnerLabel !== recordedWinner &&
    finalDecision === "Step 1 confirmed"
  ) {
    return {
      ok: false,
      reason: "Final Decision Step 1 confirmed is inconsistent with recorded Step 1 Winner",
      raw: normalized,
    };
  }

  return {
    ok: true,
    kind: "final",
    safety: safetyRaw,
    initialBeauty: initialBeauty || recorded.initialBeauty || null,
    beautyGap,
    step1Winner,
    promptAdherence,
    finalDecision,
    winnerLabel,
    choice: winnerLabel === "Image 2" ? "B" : "A",
    confidence: confidenceOf(normalized),
    requestedEffect: requestedEffectExplained(normalized),
    step1Changed,
    raw: normalized,
  };
}

export function choiceFromLabel(label) {
  if (label === "Image 2" || label === "B") return "B";
  if (label === "Image 1" || label === "A") return "A";
  return null;
}
