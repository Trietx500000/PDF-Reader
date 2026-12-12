import { describe, expect, test } from 'bun:test';
import {
  Sha256StreamHasher,
  computeDocumentFingerprint,
  computeStreamFingerprint,
} from '@/lib/fingerprint';

async function webCryptoSha256(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

describe('incremental SHA-256 streaming fingerprint', () => {
  test('matches WebCrypto SHA-256 across boundary sizes and odd chunk splits', async () => {
    const encoder = new TextEncoder();
    const cases = [
      new Uint8Array(0),
      encoder.encode('abc'),
      new Uint8Array(55).fill(0x41),
      new Uint8Array(56).fill(0x42),
      new Uint8Array(64).fill(0x43),
      new Uint8Array(129).fill(0x44),
    ];

    for (const payload of cases) {
      const expected = await webCryptoSha256(payload);
      const streamed = new Sha256StreamHasher().update(payload).digestHex();
      expect(streamed).toBe(expected);
    }

    // 200 KiB arbitrary payload fed in irregular chunks (1, 7, 63, 1024, 33333)
    const large = new Uint8Array(200 * 1024);
    for (let i = 0; i < large.length; i++) {
      large[i] = (i * 131 + 17) & 0xff;
    }
    const hasher = new Sha256StreamHasher();
    const steps = [1, 7, 63, 1024, 33333];
    let pos = 0;
    let stepIdx = 0;
    while (pos < large.length) {
      const len = Math.min(large.length - pos, steps[stepIdx % steps.length]);
      hasher.update(large.subarray(pos, pos + len));
      pos += len;
      stepIdx += 1;
    }
    expect(hasher.digestHex()).toBe(await computeDocumentFingerprint(large));
  });

  test('computeStreamFingerprint hashes Blob slices cleanly without extra RAM buffer', async () => {
    const payload = new Uint8Array(96 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 73) & 0xff;
    const blob = new Blob([payload]);
    const viaBlob = await computeStreamFingerprint(blob, 16 * 1024);
    const viaBuffer = await computeDocumentFingerprint(payload);
    expect(viaBlob).toBe(viaBuffer);
  });
});
