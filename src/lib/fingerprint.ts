/**
 * Fast, deterministic document fingerprinting using SHA-256 of the first 64 KB
 * combined with exact file byte size so annotations stay bound even if moved or renamed.
 */
export async function computeDocumentFingerprint(bytes: Uint8Array): Promise<string> {
  const slice = bytes.subarray(0, Math.min(bytes.byteLength, 65536));
  const sizeBuf = new Uint8Array(8);
  const view = new DataView(sizeBuf.buffer);
  view.setUint32(0, Math.floor(bytes.byteLength / 0x100000000), false);
  view.setUint32(4, bytes.byteLength >>> 0, false);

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

  // Fallback FNV-1a 64-bit hex if WebCrypto subtle is unavailable
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < combined.length; i++) {
    h1 ^= combined[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= combined[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x811c9dc5);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}-${bytes.byteLength}`;
}
