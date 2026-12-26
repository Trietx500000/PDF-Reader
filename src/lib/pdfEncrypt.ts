import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';

export type PdfEncryptionAlgorithm = 'rc4-128' | 'aes-128' | 'aes-256';
export type PdfPrintPermission = 'none' | 'low' | 'high';

export interface PdfPermissionsConfig {
  printing: PdfPrintPermission;
  copying: boolean;
  modifying: boolean;
  annotating: boolean;
  fillingForms: boolean;
  documentAssembly: boolean;
}

export interface PdfSecurityOptions {
  enabled: boolean;
  userPassword: string;
  ownerPassword: string;
  algorithm: PdfEncryptionAlgorithm;
  permissions: PdfPermissionsConfig;
}

export const DEFAULT_PDF_PERMISSIONS: PdfPermissionsConfig = {
  printing: 'high',
  copying: true,
  modifying: false,
  annotating: true,
  fillingForms: true,
  documentAssembly: false,
};

export const DEFAULT_PDF_SECURITY: PdfSecurityOptions = {
  enabled: false,
  userPassword: '',
  ownerPassword: '',
  algorithm: 'aes-256',
  permissions: { ...DEFAULT_PDF_PERMISSIONS },
};

// Standard 32-byte PDF padding string (ISO 32000-1 Section 7.6.3.3)
const PDF_PADDING = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41,
  0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
  0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(out);
    return out;
  }
  throw new Error('Cryptographically secure random generator unavailable; refusing to encrypt PDF.');
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out.toUpperCase();
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function encodePdfDocPassword(password: string): Uint8Array {
  const padded = new Uint8Array(32);
  padded.set(PDF_PADDING);
  const srcLen = Math.min(password.length, 32);
  if (srcLen > 0) {
    const raw = new Uint8Array(32);
    for (let i = 0; i < srcLen; i++) {
      raw[i] = password.charCodeAt(i) & 0xff;
    }
    padded.set(raw.subarray(0, srcLen), 0);
    if (srcLen < 32) {
      padded.set(PDF_PADDING.subarray(0, 32 - srcLen), srcLen);
    }
  }
  return padded;
}

function encodeUtf8Password(password: string): Uint8Array {
  const norm = password.normalize('NFKC');
  const encoded = new TextEncoder().encode(norm);
  return encoded.length > 127 ? encoded.subarray(0, 127) : encoded;
}

/**
 * Computes the signed 32-bit PDF `/P` permission bitmask per ISO 32000-1 Table 22.
 */
export function computePermissionsMask(perms: PdfPermissionsConfig): number {
  // Bits 7-8 (0xC0) and bits 13-32 (0xFFFFF000) must be 1; bits 1-2 must be 0.
  let p = 0xfffff0c0;
  if (perms.printing === 'low') {
    p |= 1 << 2; // bit 3
  } else if (perms.printing === 'high') {
    p |= (1 << 2) | (1 << 11); // bits 3 & 12
  }
  if (perms.modifying) {
    p |= 1 << 3; // bit 4
  }
  if (perms.copying) {
    p |= (1 << 4) | (1 << 9); // bits 5 & 10
  }
  if (perms.annotating) {
    p |= (1 << 5) | (1 << 8); // bits 6 & 9
  }
  if (perms.fillingForms) {
    p |= 1 << 8; // bit 9
  }
  if (perms.documentAssembly) {
    p |= 1 << 10; // bit 11
  }
  return p | 0;
}

// ---------------------------------------------------------------------------
// Pure TS Cryptography Primitives: MD5, RC4, SHA-256, SHA-384/512, AES-CBC/ECB
// ---------------------------------------------------------------------------

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

function md5(input: Uint8Array): Uint8Array {
  const bitLen = input.length * 8;
  const padLen = ((56 - ((input.length + 1) % 64)) + 64) % 64;
  const padded = new Uint8Array(input.length + 1 + padLen + 8);
  padded.set(input);
  padded[input.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, bitLen >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const M = new Uint32Array(16);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = dv.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (A + F + MD5_K[i] + M[g]) >>> 0;
      const s = MD5_S[i];
      const rot = ((sum << s) | (sum >>> (32 - s))) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return out;
}

function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) & 0xff;
    const tmp = S[i];
    S[i] = S[j];
    S[j] = tmp;
  }
  const out = new Uint8Array(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + S[i]) & 0xff;
    const tmp = S[i];
    S[i] = S[j];
    S[j] = tmp;
    out[k] = data[k] ^ S[(S[i] + S[j]) & 0xff];
  }
  return out;
}

// SHA-256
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

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function sha256(input: Uint8Array): Uint8Array {
  const bitLen = input.length * 8;
  const padLen = ((56 - ((input.length + 1) % 64)) + 64) % 64;
  const padded = new Uint8Array(input.length + 1 + padLen + 8);
  padded.set(input);
  padded[input.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000) >>> 0, false);
  dv.setUint32(padded.length - 4, bitLen >>> 0, false);

  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const W = new Uint32Array(64);

  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(W[i - 15], 7) ^ rotr32(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr32(W[i - 2], 17) ^ rotr32(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outDv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outDv.setUint32(i * 4, H[i], false);
  return out;
}

// SHA-384 / SHA-512 using BigInt64/Uint64 words (clean, portable across JS engines)
const SHA512_K = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

const MASK64 = 0xffffffffffffffffn;

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

function sha512Family(input: Uint8Array, variant: 384 | 512): Uint8Array {
  const bitLen = BigInt(input.length) * 8n;
  const padLen = ((112 - ((input.length + 1) % 128)) + 128) % 128;
  const padded = new Uint8Array(input.length + 1 + padLen + 16);
  padded.set(input);
  padded[input.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setBigUint64(padded.length - 16, 0n, false);
  dv.setBigUint64(padded.length - 8, bitLen, false);

  const H =
    variant === 384
      ? [
          0xcbbb9d5dc1059ed8n, 0x629a292a367cd507n, 0x9159015a3070dd17n, 0x152fecd8f70e5939n,
          0x67332667ffc00b31n, 0x8eb44a8768581511n, 0xdb0c2e0d64f98fa7n, 0x47b5481dbefa4fa4n,
        ]
      : [
          0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
          0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
        ];

  const W = new Array<bigint>(80);
  for (let off = 0; off < padded.length; off += 128) {
    for (let i = 0; i < 16; i++) {
      W[i] = dv.getBigUint64(off + i * 8, false);
    }
    for (let i = 16; i < 80; i++) {
      const s0 = rotr64(W[i - 15], 1n) ^ rotr64(W[i - 15], 8n) ^ (W[i - 15] >> 7n);
      const s1 = rotr64(W[i - 2], 19n) ^ rotr64(W[i - 2], 61n) ^ (W[i - 2] >> 6n);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) & MASK64;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ ((~e & MASK64) & g);
      const temp1 = (h + S1 + ch + SHA512_K[i] + W[i]) & MASK64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & MASK64;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }
    H[0] = (H[0] + a) & MASK64;
    H[1] = (H[1] + b) & MASK64;
    H[2] = (H[2] + c) & MASK64;
    H[3] = (H[3] + d) & MASK64;
    H[4] = (H[4] + e) & MASK64;
    H[5] = (H[5] + f) & MASK64;
    H[6] = (H[6] + g) & MASK64;
    H[7] = (H[7] + h) & MASK64;
  }

  const wordCount = variant === 384 ? 6 : 8;
  const out = new Uint8Array(wordCount * 8);
  const outDv = new DataView(out.buffer);
  for (let i = 0; i < wordCount; i++) {
    outDv.setBigUint64(i * 8, H[i], false);
  }
  return out;
}

// AES-128 & AES-256 Block Cipher (NIST FIPS 197)
const AES_SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const AES_RCON = [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

function aesExpandKey(key: Uint8Array): { w: Uint8Array; nr: number } {
  const nk = key.length / 4; // 4 for AES-128, 8 for AES-256
  const nr = nk + 6; // 10 or 14
  const w = new Uint8Array(4 * (nr + 1) * 4);
  w.set(key);

  const tmp = new Uint8Array(4);
  for (let i = nk; i < 4 * (nr + 1); i++) {
    const prev = (i - 1) * 4;
    tmp[0] = w[prev];
    tmp[1] = w[prev + 1];
    tmp[2] = w[prev + 2];
    tmp[3] = w[prev + 3];
    if (i % nk === 0) {
      const t0 = tmp[0];
      tmp[0] = AES_SBOX[tmp[1]] ^ AES_RCON[i / nk];
      tmp[1] = AES_SBOX[tmp[2]];
      tmp[2] = AES_SBOX[tmp[3]];
      tmp[3] = AES_SBOX[t0];
    } else if (nk > 6 && i % nk === 4) {
      tmp[0] = AES_SBOX[tmp[0]];
      tmp[1] = AES_SBOX[tmp[1]];
      tmp[2] = AES_SBOX[tmp[2]];
      tmp[3] = AES_SBOX[tmp[3]];
    }
    const base = (i - nk) * 4;
    const dst = i * 4;
    w[dst] = w[base] ^ tmp[0];
    w[dst + 1] = w[base + 1] ^ tmp[1];
    w[dst + 2] = w[base + 2] ^ tmp[2];
    w[dst + 3] = w[base + 3] ^ tmp[3];
  }
  return { w, nr };
}

function xtime(b: number): number {
  return ((b << 1) ^ ((b & 0x80) !== 0 ? 0x1b : 0)) & 0xff;
}

function aesEncryptBlock(
  input: Uint8Array,
  inOffset: number,
  out: Uint8Array,
  outOffset: number,
  w: Uint8Array,
  nr: number
) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = input[inOffset + i] ^ w[i];

  for (let round = 1; round <= nr; round++) {
    // SubBytes + ShiftRows
    const b0 = AES_SBOX[s[0]];
    const b1 = AES_SBOX[s[5]];
    const b2 = AES_SBOX[s[10]];
    const b3 = AES_SBOX[s[15]];
    const b4 = AES_SBOX[s[4]];
    const b5 = AES_SBOX[s[9]];
    const b6 = AES_SBOX[s[14]];
    const b7 = AES_SBOX[s[3]];
    const b8 = AES_SBOX[s[8]];
    const b9 = AES_SBOX[s[13]];
    const b10 = AES_SBOX[s[2]];
    const b11 = AES_SBOX[s[7]];
    const b12 = AES_SBOX[s[12]];
    const b13 = AES_SBOX[s[1]];
    const b14 = AES_SBOX[s[6]];
    const b15 = AES_SBOX[s[11]];

    const kOff = round * 16;
    if (round < nr) {
      // MixColumns + AddRoundKey
      const cols = [
        [b0, b1, b2, b3],
        [b4, b5, b6, b7],
        [b8, b9, b10, b11],
        [b12, b13, b14, b15],
      ];
      for (let c = 0; c < 4; c++) {
        const [a0, a1, a2, a3] = cols[c];
        const t = a0 ^ a1 ^ a2 ^ a3;
        const idx = c * 4;
        s[idx] = a0 ^ t ^ xtime(a0 ^ a1) ^ w[kOff + idx];
        s[idx + 1] = a1 ^ t ^ xtime(a1 ^ a2) ^ w[kOff + idx + 1];
        s[idx + 2] = a2 ^ t ^ xtime(a2 ^ a3) ^ w[kOff + idx + 2];
        s[idx + 3] = a3 ^ t ^ xtime(a3 ^ a0) ^ w[kOff + idx + 3];
      }
    } else {
      const finals = [b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11, b12, b13, b14, b15];
      for (let i = 0; i < 16; i++) {
        out[outOffset + i] = finals[i] ^ w[kOff + i];
      }
    }
  }
}

function aesCbcEncryptNoPad(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const { w, nr } = aesExpandKey(key);
  const out = new Uint8Array(data.length);
  const block = new Uint8Array(16);
  let prev = iv;
  for (let off = 0; off < data.length; off += 16) {
    for (let i = 0; i < 16; i++) block[i] = data[off + i] ^ prev[i];
    aesEncryptBlock(block, 0, out, off, w, nr);
    prev = out.subarray(off, off + 16);
  }
  return out;
}

function aesCbcEncryptPkcs7(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const padLen = 16 - (data.length % 16);
  const padded = new Uint8Array(data.length + padLen);
  padded.set(data);
  padded.fill(padLen, data.length);
  return concatBytes(iv, aesCbcEncryptNoPad(key, iv, padded));
}

function aesEcbEncryptNoPad(key: Uint8Array, data: Uint8Array): Uint8Array {
  const { w, nr } = aesExpandKey(key);
  const out = new Uint8Array(data.length);
  for (let off = 0; off < data.length; off += 16) {
    aesEncryptBlock(data, off, out, off, w, nr);
  }
  return out;
}

// ---------------------------------------------------------------------------
// ISO 32000-2 R=6 Algorithm 2.B Key Derivation
// ---------------------------------------------------------------------------

function computeHash2B(
  passwordBytes: Uint8Array,
  salt8: Uint8Array,
  userKey48: Uint8Array | null
): Uint8Array {
  const initialInput = userKey48
    ? concatBytes(passwordBytes, salt8, userKey48)
    : concatBytes(passwordBytes, salt8);
  let k = sha256(initialInput);

  let round = 1;
  while (true) {
    const unit = userKey48
      ? concatBytes(passwordBytes, k, userKey48)
      : concatBytes(passwordBytes, k);
    const k1 = new Uint8Array(unit.length * 64);
    for (let i = 0; i < 64; i++) {
      k1.set(unit, i * unit.length);
    }
    const e = aesCbcEncryptNoPad(k.subarray(0, 16), k.subarray(16, 32), k1);
    let mod3 = 0;
    for (let i = 0; i < 16; i++) mod3 += e[i];
    mod3 %= 3;

    if (mod3 === 0) k = sha256(e);
    else if (mod3 === 1) k = sha512Family(e, 384);
    else k = sha512Family(e, 512);

    if (round >= 64 && e[e.length - 1] <= round - 32) {
      break;
    }
    round++;
  }
  return k.subarray(0, 32);
}

// ---------------------------------------------------------------------------
// PDF Context Encryption Mutator
// ---------------------------------------------------------------------------

type ObjectCipher = (objNum: number, genNum: number, data: Uint8Array) => Uint8Array;

function encryptPdfStringsInValue(
  value: unknown,
  objNum: number,
  genNum: number,
  encryptBytes: ObjectCipher
): unknown {
  if (value instanceof PDFString || value instanceof PDFHexString) {
    const cipher = encryptBytes(objNum, genNum, value.asBytes());
    return PDFHexString.of(bytesToHex(cipher));
  }
  if (value instanceof PDFArray) {
    for (let i = 0; i < value.size(); i++) {
      const item = value.get(i);
      const updated = encryptPdfStringsInValue(item, objNum, genNum, encryptBytes);
      if (updated !== item) {
        value.set(i, updated as never);
      }
    }
    return value;
  }
  if (value instanceof PDFDict) {
    for (const [k, v] of value.entries()) {
      const updated = encryptPdfStringsInValue(v, objNum, genNum, encryptBytes);
      if (updated !== v) {
        value.set(k, updated as never);
      }
    }
    return value;
  }
  return value;
}

/**
 * Encrypts all strings and streams inside a `pdf-lib` PDFDocument and attaches
 * a compliant `/Encrypt` dictionary + trailer `/ID`.
 *
 * Caller must save with `pdfDoc.save({ useObjectStreams: false })` afterwards so
 * classic cross-reference tables are written cleanly without unencrypted ObjStm/XRef streams.
 */
export function applyPdfEncryption(
  pdfDoc: PDFDocument,
  security: PdfSecurityOptions
): void {
  if (!security.enabled) return;

  const effectiveUser = security.userPassword ?? '';
  const effectiveOwner =
    security.ownerPassword && security.ownerPassword.length > 0
      ? security.ownerPassword
      : effectiveUser.length > 0
      ? `${effectiveUser}-folio-owner-${bytesToHex(randomBytes(4))}`
      : `folio-owner-${bytesToHex(randomBytes(6))}`;

  const pInt = computePermissionsMask(security.permissions);
  const fileId = randomBytes(16);
  const fileIdHex = bytesToHex(fileId);
  const context = pdfDoc.context;
  context.trailerInfo.ID = context.obj([
    PDFHexString.of(fileIdHex),
    PDFHexString.of(fileIdHex),
  ]);

  let encryptDict: PDFDict;
  let objectCipher: ObjectCipher;

  if (security.algorithm === 'aes-256') {
    const fileKey = randomBytes(32);
    const userUtf8 = encodeUtf8Password(effectiveUser);
    const ownerUtf8 = encodeUtf8Password(effectiveOwner);

    const uValSalt = randomBytes(8);
    const uKeySalt = randomBytes(8);
    const uHash = computeHash2B(userUtf8, uValSalt, null);
    const U = concatBytes(uHash, uValSalt, uKeySalt);
    const uKeyHash = computeHash2B(userUtf8, uKeySalt, null);
    const zeroIv = new Uint8Array(16);
    const UE = aesCbcEncryptNoPad(uKeyHash, zeroIv, fileKey);

    const oValSalt = randomBytes(8);
    const oKeySalt = randomBytes(8);
    const oHash = computeHash2B(ownerUtf8, oValSalt, U);
    const O = concatBytes(oHash, oValSalt, oKeySalt);
    const oKeyHash = computeHash2B(ownerUtf8, oKeySalt, U);
    const OE = aesCbcEncryptNoPad(oKeyHash, zeroIv, fileKey);

    const permsPlain = new Uint8Array(16);
    const permsDv = new DataView(permsPlain.buffer);
    permsDv.setInt32(0, pInt, true);
    permsPlain[4] = 0xff;
    permsPlain[5] = 0xff;
    permsPlain[6] = 0xff;
    permsPlain[7] = 0xff;
    permsPlain[8] = 0x54; // 'T' (EncryptMetadata = true)
    permsPlain[9] = 0x61; // 'a'
    permsPlain[10] = 0x64; // 'd'
    permsPlain[11] = 0x62; // 'b'
    permsPlain.set(randomBytes(4), 12);
    const Perms = aesEcbEncryptNoPad(fileKey, permsPlain);

    encryptDict = PDFDict.withContext(context);
    encryptDict.set(PDFName.of('Filter'), PDFName.of('Standard'));
    encryptDict.set(PDFName.of('V'), PDFNumber.of(5));
    encryptDict.set(PDFName.of('R'), PDFNumber.of(6));
    encryptDict.set(PDFName.of('Length'), PDFNumber.of(256));
    encryptDict.set(PDFName.of('P'), PDFNumber.of(pInt));
    encryptDict.set(PDFName.of('O'), PDFHexString.of(bytesToHex(O)));
    encryptDict.set(PDFName.of('U'), PDFHexString.of(bytesToHex(U)));
    encryptDict.set(PDFName.of('OE'), PDFHexString.of(bytesToHex(OE)));
    encryptDict.set(PDFName.of('UE'), PDFHexString.of(bytesToHex(UE)));
    encryptDict.set(PDFName.of('Perms'), PDFHexString.of(bytesToHex(Perms)));
    encryptDict.set(PDFName.of('EncryptMetadata'), PDFBool.True);

    const stdCf = context.obj({
      Type: 'CryptFilter',
      CFM: 'AESV3',
      AuthEvent: 'DocOpen',
      Length: 32,
    });
    const cf = PDFDict.withContext(context);
    cf.set(PDFName.of('StdCF'), stdCf);
    encryptDict.set(PDFName.of('CF'), cf);
    encryptDict.set(PDFName.of('StmF'), PDFName.of('StdCF'));
    encryptDict.set(PDFName.of('StrF'), PDFName.of('StdCF'));

    objectCipher = (_objNum, _genNum, data) =>
      aesCbcEncryptPkcs7(fileKey, randomBytes(16), data);
  } else {
    const paddedUser = encodePdfDocPassword(effectiveUser);
    const paddedOwner = encodePdfDocPassword(effectiveOwner || effectiveUser);

    // Algorithm 3: compute /O (R >= 3)
    let oDigest = md5(paddedOwner);
    for (let i = 0; i < 50; i++) oDigest = md5(oDigest);
    let O = rc4(oDigest, paddedUser);
    const tempKey = new Uint8Array(16);
    for (let i = 1; i <= 19; i++) {
      for (let k = 0; k < 16; k++) tempKey[k] = oDigest[k] ^ i;
      O = rc4(tempKey, O);
    }

    // Algorithm 2: compute file encryption key (16 bytes)
    const pLe = new Uint8Array(4);
    new DataView(pLe.buffer).setInt32(0, pInt, true);
    let fileKey = md5(concatBytes(paddedUser, O, pLe, fileId));
    for (let i = 0; i < 50; i++) {
      fileKey = md5(fileKey);
    }

    // Algorithm 5: compute /U (R >= 3)
    const uDigest = md5(concatBytes(PDF_PADDING, fileId));
    let uEnc = rc4(fileKey, uDigest);
    for (let i = 1; i <= 19; i++) {
      for (let k = 0; k < 16; k++) tempKey[k] = fileKey[k] ^ i;
      uEnc = rc4(tempKey, uEnc);
    }
    const U = concatBytes(uEnc, randomBytes(16));

    const isAes128 = security.algorithm === 'aes-128';
    encryptDict = PDFDict.withContext(context);
    encryptDict.set(PDFName.of('Filter'), PDFName.of('Standard'));
    encryptDict.set(PDFName.of('V'), PDFNumber.of(isAes128 ? 4 : 2));
    encryptDict.set(PDFName.of('R'), PDFNumber.of(isAes128 ? 4 : 3));
    encryptDict.set(PDFName.of('Length'), PDFNumber.of(128));
    encryptDict.set(PDFName.of('P'), PDFNumber.of(pInt));
    encryptDict.set(PDFName.of('O'), PDFHexString.of(bytesToHex(O)));
    encryptDict.set(PDFName.of('U'), PDFHexString.of(bytesToHex(U)));

    if (isAes128) {
      encryptDict.set(PDFName.of('EncryptMetadata'), PDFBool.True);
      const stdCf = context.obj({
        Type: 'CryptFilter',
        CFM: 'AESV2',
        AuthEvent: 'DocOpen',
        Length: 16,
      });
      const cf = PDFDict.withContext(context);
      cf.set(PDFName.of('StdCF'), stdCf);
      encryptDict.set(PDFName.of('CF'), cf);
      encryptDict.set(PDFName.of('StmF'), PDFName.of('StdCF'));
      encryptDict.set(PDFName.of('StrF'), PDFName.of('StdCF'));
    }

    objectCipher = (objNum, genNum, data) => {
      const saltSuffix = isAes128
        ? new Uint8Array([0x73, 0x41, 0x6c, 0x54]) // "sAlT"
        : new Uint8Array(0);
      const keyInput = concatBytes(
        fileKey,
        new Uint8Array([
          objNum & 0xff,
          (objNum >> 8) & 0xff,
          (objNum >> 16) & 0xff,
          genNum & 0xff,
          (genNum >> 8) & 0xff,
        ]),
        saltSuffix
      );
      const objKey = md5(keyInput);
      return isAes128
        ? aesCbcEncryptPkcs7(objKey, randomBytes(16), data)
        : rc4(objKey, data);
    };
  }

  const encryptRef = context.register(encryptDict);
  context.trailerInfo.Encrypt = encryptRef;

  const entries = context.enumerateIndirectObjects();
  for (const [ref, obj] of entries) {
    if (ref === encryptRef) continue;
    const objNum = ref.objectNumber;
    const genNum = ref.generationNumber;

    if (obj instanceof PDFStream) {
      encryptPdfStringsInValue(obj.dict, objNum, genNum, objectCipher);
      const rawContents = obj.getContents();
      const encryptedStreamBytes = objectCipher(objNum, genNum, rawContents);
      context.assign(ref, PDFRawStream.of(obj.dict, encryptedStreamBytes));
    } else if (obj instanceof PDFDict || obj instanceof PDFArray) {
      encryptPdfStringsInValue(obj, objNum, genNum, objectCipher);
    } else if (obj instanceof PDFString || obj instanceof PDFHexString) {
      const cipher = objectCipher(objNum, genNum, obj.asBytes());
      context.assign(ref, PDFHexString.of(bytesToHex(cipher)));
    }
  }
}

export function clearUnusedInfoForStrip(pdfDoc: PDFDocument): void {
  const catalog = pdfDoc.catalog;
  if (catalog.has(PDFName.of('Metadata'))) {
    const metaRef = catalog.get(PDFName.of('Metadata'));
    catalog.delete(PDFName.of('Metadata'));
    if (metaRef instanceof PDFRef) {
      pdfDoc.context.delete(metaRef);
    }
  }
  const infoRef = pdfDoc.context.trailerInfo.Info;
  if (infoRef instanceof PDFRef) {
    const infoDict = pdfDoc.context.lookupMaybe(infoRef, PDFDict);
    if (infoDict) {
      for (const [k] of [...infoDict.entries()]) {
        infoDict.delete(k);
      }
    }
  }
}
