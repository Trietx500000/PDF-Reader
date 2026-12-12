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

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/**
 * Incremental FIPS 180-4 SHA-256 hasher so multi-hundred-MB Blobs can be hashed
 * in small chunks without allocating the entire PDF into a single RAM buffer.
 */
export class Sha256StreamHasher {
  private h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private w = new Uint32Array(64);
  private block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): this {
    this.totalBytes += chunk.byteLength;
    let offset = 0;

    if (this.blockLen > 0) {
      const need = 64 - this.blockLen;
      const take = Math.min(need, chunk.byteLength);
      this.block.set(chunk.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.compress(this.block, 0);
        this.blockLen = 0;
      }
    }

    while (offset + 64 <= chunk.byteLength) {
      this.compress(chunk, offset);
      offset += 64;
    }

    if (offset < chunk.byteLength) {
      this.block.set(chunk.subarray(offset), 0);
      this.blockLen = chunk.byteLength - offset;
    }
    return this;
  }

  private compress(buf: Uint8Array, off: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const idx = off + i * 4;
      w[i] =
        ((buf[idx] << 24) |
          (buf[idx + 1] << 16) |
          (buf[idx + 2] << 8) |
          buf[idx + 3]) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h[0];
    let b = this.h[1];
    let c = this.h[2];
    let d = this.h[3];
    let e = this.h[4];
    let f = this.h[5];
    let g = this.h[6];
    let hh = this.h[7];

    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + hh) >>> 0;
  }

  digestHex(): string {
    const bitLen = this.totalBytes * 8;
    const padZero = ((55 - this.blockLen) + 64) % 64;
    const tail = new Uint8Array(1 + padZero + 8);
    tail[0] = 0x80;
    const view = new DataView(tail.buffer);
    view.setUint32(tail.length - 8, Math.floor(bitLen / 0x100000000) >>> 0, false);
    view.setUint32(tail.length - 4, bitLen >>> 0, false);

    // Compress final padding without mutating totalBytes
    let off = 0;
    const endPad = this.blockLen + tail.length;
    const combined = new Uint8Array(endPad);
    combined.set(this.block.subarray(0, this.blockLen), 0);
    combined.set(tail, this.blockLen);
    while (off + 64 <= combined.length) {
      this.compress(combined, off);
      off += 64;
    }

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += this.h[i].toString(16).padStart(8, '0');
    }
    return hex;
  }
}

export async function computeStreamFingerprint(
  blob: Blob,
  chunkBytes = 4 * 1024 * 1024
): Promise<string> {
  const hasher = new Sha256StreamHasher();
  for (let off = 0; off < blob.size; off += chunkBytes) {
    const slice = blob.slice(off, Math.min(blob.size, off + chunkBytes));
    const buf = new Uint8Array(await slice.arrayBuffer());
    hasher.update(buf);
  }
  return hasher.digestHex();
}
