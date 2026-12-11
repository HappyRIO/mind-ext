/**
 * Stable Visual Excellence task identity.
 * Uses task id when present plus content hashes of original candidates,
 * prompt, and the reference sequence. DOM ids and feedback banners are excluded.
 */

import { sha256Hex, base64ToBytes } from "./visual-bytes.js";

function asBytes(image) {
  if (!image) return new Uint8Array(0);
  if (image.bytes instanceof Uint8Array) return image.bytes;
  if (image.base64) return base64ToBytes(image.base64);
  return new Uint8Array(0);
}

export async function hashImage(image) {
  return sha256Hex(asBytes(image));
}

export async function buildTaskFingerprint({
  taskId = "",
  imageA,
  imageB,
  prompt = "",
  references = [],
} = {}) {
  const hashA = await hashImage(imageA);
  const hashB = await hashImage(imageB);
  const refHashes = [];
  for (const ref of references || []) {
    refHashes.push(await hashImage(ref));
  }
  const material = JSON.stringify({
    taskId: String(taskId || ""),
    imageA: hashA,
    imageB: hashB,
    prompt: String(prompt ?? ""),
    references: refHashes,
  });
  const fingerprint = await sha256Hex(new TextEncoder().encode(material));
  return { fingerprint, hashA, hashB, refHashes, taskId: String(taskId || "") };
}

export function fingerprintsMatch(a, b) {
  return Boolean(a) && Boolean(b) && String(a) === String(b);
}
