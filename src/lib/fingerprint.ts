const LEGACY_PREFIX_BYTES = 65536;

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function encodeSizeBE8(byteLength: number): Uint8Array {
  const sizeBuf = new Uint8Array(8);
  const view = new DataView(sizeBuf.buffer);
  view.setUint32(0, Math.floor(byteLength / 0x100000000), false);
  view.setUint32(4, byteLength >>> 0, false);
  return sizeBuf;
}

function fnvFullBuffer(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x811c9dc5);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}-${bytes.byteLength}`;
}

/**
 * Legacy v1 fingerprint (SHA-256 of first 64 KB + exact byte size).
 * Retained exclusively for byte-verified migration of sidecars created prior to full-file hashing.
 */
export async function computeLegacyDocumentFingerprint(bytes: Uint8Array): Promise<string> {
  const slice = bytes.subarray(0, Math.min(bytes.byteLength, LEGACY_PREFIX_BYTES));
  const sizeBuf = encodeSizeBE8(bytes.byteLength);

  const combined = new Uint8Array(slice.byteLength + sizeBuf.byteLength);
  combined.set(slice, 0);
  combined.set(sizeBuf, slice.byteLength);

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', combined);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 32);
  }

  return fnvFullBuffer(combined);
}

/**
 * Collision-resistant full-file SHA-256 document fingerprinting (64 hex chars)
 * so annotations never mix between distinct PDFs sharing a common prefix.
 */
export async function computeDocumentFingerprint(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    // Copy into standalone ArrayBuffer view to satisfy strict BufferSource typing across TS targets
    const input =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
        ? (bytes as Uint8Array<ArrayBuffer>)
        : new Uint8Array(bytes);
    const hashBuffer = await crypto.subtle.digest('SHA-256', input);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  return fnvFullBuffer(bytes);
}
