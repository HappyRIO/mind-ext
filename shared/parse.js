/**
 * Parse ChatGPT reply for Winner + Confidence.
 *
 * Examples:
 * Winner: Image A (6th uploaded image)
 * Confidence: Low
 *
 * Winner: Tie — neither image is better.
 * Confidence: Extra High (verified pixel equality)
 *
 * ChatGPT often wraps labels in markdown bold, e.g.
 *   **Winner:** Image 1 (1st candidate)
 *   **Confidence:** High
 * so we strip light markdown before matching.
 */
export function parseEvaluationReply(text) {
  if (!text || typeof text !== "string") {
    return { ok: false, reason: "empty reply" };
  }

  const normalized = text
    .replace(/\r\n/g, "\n")
    // Soften markdown emphasis around labels/values without deleting content.
    .replace(/\*{1,3}/g, "")
    .replace(/_{1,3}/g, " ")
    // Fullwidth / decorative colons → ASCII.
    .replace(/[：﹕]/g, ":")
    // Collapse odd unicode spaces between tokens.
    .replace(/[\u00a0\u202f\u2007\u2009]/g, " ");

  let choice = null;
  let tie = false;

  // Allow optional junk between "Winner" and the value (markdown leftovers, dashes).
  const winnerHead = /Winner\s*:\s*/i;

  const tieMatch =
    normalized.match(/Winner\s*:\s*Tie\b/i) ||
    normalized.match(/\bneither image is better\b/i) ||
    normalized.match(/Winner\s*:\s*Neither\b/i);

  if (tieMatch) {
    tie = true;
    choice = "TIE";
  } else {
    const winnerMatch =
      normalized.match(/Winner\s*:\s*Image\s*([AB12])\b/i) ||
      normalized.match(/Winner\s*:\s*([AB])\b/i) ||
      normalized.match(/\b(?:choose|select|pick)\s*Image\s*([AB12])\b/i) ||
      normalized.match(/\bImage\s*([12])\b[^\n]{0,40}\b(?:winner|better|choose)/i);

    if (winnerMatch) {
      const raw = winnerMatch[1].toUpperCase();
      // Image 1/2 (SBS) maps to internal A/B used by the orchestrator.
      if (raw === "1") choice = "A";
      else if (raw === "2") choice = "B";
      else choice = raw;
    } else if (winnerHead.test(normalized)) {
      // Keep reason specific when a Winner line exists but value is unreadable.
      return {
        ok: false,
        reason: "could not find Winner: Image A/B (or 1/2) or Tie",
        raw: normalized,
      };
    }
  }

  const confidenceMatch = normalized.match(
    /Confidence\s*:\s*(Extra\s*High|Extra\s*Low|High|Medium|Low)\b/i
  );

  let confidence = null;
  let confidenceNote = null;
  if (confidenceMatch) {
    const lower = confidenceMatch[1].replace(/\s+/g, " ").trim().toLowerCase();
    const map = {
      "extra high": "Extra High",
      high: "High",
      medium: "Medium",
      low: "Low",
      "extra low": "Extra Low",
    };
    confidence = map[lower] || confidenceMatch[1];

    const noteMatch = normalized.match(
      /Confidence\s*:\s*(?:Extra\s*High|Extra\s*Low|High|Medium|Low)\s*\(([^)]+)\)/i
    );
    if (noteMatch) confidenceNote = noteMatch[1].trim();
  }

  if (!choice) {
    return {
      ok: false,
      reason: "could not find Winner: Image A/B (or 1/2) or Tie",
      raw: normalized,
    };
  }
  if (!confidence) {
    return {
      ok: false,
      reason: "could not find Confidence level",
      choice,
      tie,
      raw: normalized,
    };
  }

  return {
    ok: true,
    choice,
    tie,
    confidence,
    confidenceNote,
    raw: normalized,
  };
}

export function isExtraLow(confidence) {
  return String(confidence || "").toLowerCase() === "extra low";
}

export function isTie(parsed) {
  return Boolean(parsed?.tie || parsed?.choice === "TIE");
}
