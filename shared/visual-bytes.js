/**
 * Byte helpers for Visual Excellence capture.
 * Transmission copies may be renamed; bytes stay identical.
 */

export function base64ToBytes(base64) {
  let b64 = String(base64 || "");
  if (b64.includes(",")) b64 = b64.split(",").pop();
  b64 = b64.replace(/\s+/g, "");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let binary = "";
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function sha256Hex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const digest = await crypto.subtle.digest("SHA-256", view);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function extensionForMime(mime, bytes) {
  const type = String(mime || "").toLowerCase();
  if (type.includes("jpeg") || type.includes("jpg")) return "jpg";
  if (type.includes("webp")) return "webp";
  if (type.includes("gif")) return "gif";
  if (type.includes("bmp")) return "bmp";
  if (bytes && bytes.length >= 3) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
    if (bytes[0] === 0x47 && bytes[1] === 0x49) return "gif";
    if (bytes[0] === 0x52 && bytes[1] === 0x49) return "webp";
  }
  return "png";
}

/** Read native dimensions from PNG IHDR or JPEG SOF without decoding pixels. */
export function readNativeDimensions(bytes) {
  if (!bytes || bytes.length < 24) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const width = (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];
    const height = (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23];
    return { width, height, source: "png-ihdr" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i < bytes.length - 8) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1];
      const len = (bytes[i + 2] << 8) | bytes[i + 3];
      if (marker >= 0xc0 && marker <= 0xc3) {
        const height = (bytes[i + 5] << 8) | bytes[i + 6];
        const width = (bytes[i + 7] << 8) | bytes[i + 8];
        return { width, height, source: "jpeg-sof" };
      }
      i += 2 + len;
    }
  }
  return null;
}

/**
 * Build a renamed copy for attachment. Bytes are the original buffer.
 */
export function renamedCopy(image, filename) {
  const bytes = image.bytes instanceof Uint8Array ? image.bytes : base64ToBytes(image.base64);
  return {
    bytes,
    base64: image.base64 || bytesToBase64(bytes),
    mime: image.mime || "image/png",
    filename,
    width: image.width ?? image.naturalWidth ?? null,
    height: image.height ?? image.naturalHeight ?? null,
    renamed: filename !== image.filename,
  };
}
