/**
 * Parse ChatGPT reply for Winner + Confidence.
 * Expected block example:
 * ---
 * Winner: Image A (6th uploaded image)
 * ...
 * Confidence: Low
 * ---
 */
export function parseEvaluationReply(text) {
  if (!text || typeof text !== "string") {
    return { ok: false, reason: "empty reply" };
  }

  const normalized = text.replace(/\r\n/g, "\n");

  const winnerMatch =
    normalized.match(/Winner:\s*Image\s*([AB])/i) ||
    normalized.match(/Winner:\s*([AB])\b/i) ||
    normalized.match(/\b(?:choose|select|pick)\s*Image\s*([AB])\b/i) ||
    normalized.match(/\bImage\s*([12])\b[^\n]{0,40}\b(?:winner|better|choose)/i);

  let choice = null;
  if (winnerMatch) {
    const raw = winnerMatch[1].toUpperCase();
    if (raw === "1") choice = "A";
    else if (raw === "2") choice = "B";
    else choice = raw;
  }

  const confidenceMatch = normalized.match(
    /Confidence:\s*(Extra\s*High|Extra\s*Low|High|Medium|Low)/i
  );

  let confidence = null;
  if (confidenceMatch) {
    confidence = confidenceMatch[1]
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .replace(/\bExtra High\b/i, "Extra High")
      .replace(/\bExtra Low\b/i, "Extra Low");

    // Normalize casing for multi-word
    const lower = confidence.toLowerCase();
    const map = {
      "extra high": "Extra High",
      high: "High",
      medium: "Medium",
      low: "Low",
      "extra low": "Extra Low",
    };
    confidence = map[lower] || confidence;
  }

  if (!choice) {
    return { ok: false, reason: "could not find Winner: Image A/B", raw: normalized };
  }
  if (!confidence) {
    return { ok: false, reason: "could not find Confidence level", choice, raw: normalized };
  }

  return { ok: true, choice, confidence, raw: normalized };
}

export function isExtraLow(confidence) {
  return String(confidence || "").toLowerCase() === "extra low";
}
