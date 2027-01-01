import { describe, expect, test } from 'bun:test';
import { deflateRawSync } from 'node:zlib';
import { buildZipArchive, parseZipArchive } from '@/lib/zipBuilder';
import {
  isSafeDocHash,
  isSafeRestoredAssetUrl,
  sanitizeCollectionName,
  sanitizeRestoredDocMeta,
  sanitizeRestoredPreferences,
} from '@/lib/workspaceBackup';
import { DEFAULT_PREFERENCES } from '@/lib/themes';

describe('ZIP parser & workspace archive security', () => {
  test('round-trips buildZipArchive -> parseZipArchive with UTF-8 names and binary payloads', async () => {
    const encoder = new TextEncoder();
    const bin = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const zip = buildZipArchive([
      { name: 'manifest.json', bytes: encoder.encode('{"format":"folio-workspace-backup"}') },
      { name: 'sidecars/doc_1.notes.json', bytes: encoder.encode('{"currentPage":12}') },
      { name: 'assets/abc.png', bytes: bin },
    ]);

    const parsed = await parseZipArchive(zip);
    expect(parsed.length).toBe(3);
    expect(parsed[0].name).toBe('manifest.json');
    expect(new TextDecoder().decode(parsed[1].bytes)).toBe('{"currentPage":12}');
    expect(Array.from(parsed[2].bytes)).toEqual(Array.from(bin));
  });

  test('rejects CRC-32 corruption and zip-slip traversal paths', async () => {
    const encoder = new TextEncoder();
    const valid = buildZipArchive([{ name: 'notes.txt', bytes: encoder.encode('hello world') }]);
    const corrupted = new Uint8Array(valid);
    // Flip a byte inside the payload before central directory
    corrupted[39] ^= 0xff;
    await expect(parseZipArchive(corrupted)).rejects.toThrow(/CRC-32/);

    const traversal = buildZipArchive([
      { name: '../evil.txt', bytes: encoder.encode('hack') },
    ]);
    await expect(parseZipArchive(traversal)).rejects.toThrow(/Unsafe ZIP entry/);

    const backslash = buildZipArchive([
      { name: 'sub\\evil.txt', bytes: encoder.encode('hack') },
    ]);
    await expect(parseZipArchive(backslash)).rejects.toThrow(/Unsafe ZIP entry/);
  });

  test('rejects STORED size mismatch and streaming Deflate ZIP bomb cleanly', async () => {
    const encoder = new TextEncoder();
    const valid = buildZipArchive([{ name: 'a.txt', bytes: encoder.encode('hello world') }]);
    const storedMismatch = new Uint8Array(valid);
    const dv = new DataView(storedMismatch.buffer);
    // Find Central Directory signature 0x02014b50 and tamper uncompressedSize (offset +24)
    let cdPos = -1;
    for (let i = 0; i <= storedMismatch.length - 4; i++) {
      if (dv.getUint32(i, true) === 0x02014b50) {
        cdPos = i;
        break;
      }
    }
    expect(cdPos).toBeGreaterThan(0);
    dv.setUint32(cdPos + 24, 2, true);
    await expect(parseZipArchive(storedMismatch)).rejects.toThrow(/size mismatch/);

    // Craft a real Deflate entry (method=8) whose header lies about uncompressedSize=16
    // while inflating to 64 KiB of zeros
    const bigPayload = new Uint8Array(64 * 1024);
    const compressed = new Uint8Array(deflateRawSync(bigPayload));
    const bombZip = buildZipArchive([{ name: 'bomb.bin', bytes: compressed }]);
    const bombView = new DataView(bombZip.buffer);
    // Patch local header method to 8 and uncompressedSize to 16
    bombView.setUint16(8, 8, true);
    bombView.setUint32(22, 16, true);
    let bombCd = -1;
    for (let i = 0; i <= bombZip.length - 4; i++) {
      if (bombView.getUint32(i, true) === 0x02014b50) {
        bombCd = i;
        break;
      }
    }
    expect(bombCd).toBeGreaterThan(0);
    bombView.setUint16(bombCd + 10, 8, true);
    bombView.setUint32(bombCd + 24, 16, true);
    await expect(parseZipArchive(bombZip)).rejects.toThrow(/expanded beyond maximum/);
  });

  test('sanitizes restored backup preferences, doc hashes, and asset URLs', () => {
    const existing = {
      ...DEFAULT_PREFERENCES,
      ocrCustomRuntimePath: '/local/safe/onnxruntime.dll',
      ocrCustomModelPath: '/local/models',
      ocrLocalEndpointUrl: 'http://127.0.0.1:8765/ocr',
    };
    const malicious = {
      themeId: 'tokyo-midnight',
      readMarginsPx: 'not-a-number',
      ocrCustomRuntimePath: '/opt/untrusted/evil.dll',
      ocrCustomModelPath: '/opt/system/dir',
      ocrLocalEndpointUrl: 'https://evil.example/steal',
      __proto__: { polluted: true },
    };
    const sanitized = sanitizeRestoredPreferences(malicious, existing);
    expect(sanitized.themeId).toBe('tokyo-midnight');
    expect(sanitized.readMarginsPx).toBe(DEFAULT_PREFERENCES.readMarginsPx);
    expect(sanitized.ocrCustomRuntimePath).toBe(existing.ocrCustomRuntimePath);
    expect(sanitized.ocrCustomModelPath).toBe(existing.ocrCustomModelPath);
    expect(sanitized.ocrLocalEndpointUrl).toBe(existing.ocrLocalEndpointUrl);
    expect(sanitizeRestoredPreferences('not-an-object', existing)).toEqual(existing);

    expect(isSafeDocHash('abc_123-XYZ')).toBe(true);
    expect(isSafeDocHash('sub/evil')).toBe(false);
    expect(isSafeDocHash('../evil')).toBe(false);

    expect(isSafeRestoredAssetUrl(`folio-asset://${'a'.repeat(64)}.png`)).toBe(true);
    expect(isSafeRestoredAssetUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
    expect(isSafeRestoredAssetUrl('https://attacker.example/track.png')).toBe(false);
    expect(isSafeRestoredAssetUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);
    expect(isSafeRestoredAssetUrl('javascript:alert(1)')).toBe(false);
  });

  test('strictly allowlists and clamps restored document metadata and collections', () => {
    const rawEvil = JSON.parse(
      '{"docHash":"doc_safe_1","format":"html","author":"\\u0007Ada","title":"  \\u0000Book  ","fileName":"../../evil/\\u0001book.pdf","collection":"All","pageCount":-5,"aspectRatio":99,"fileSize":-1,"lastOpenedAt":"9999999999999","addedAt":null,"sortOrder":99999999,"currentPage":42,"progress":5,"thumbnailDataUrl":"https://evil.com/x.png","isSample":true,"quarantined":"yes","extraProp":"leak"}'
    );
    const clean = sanitizeRestoredDocMeta(rawEvil)!;
    expect(clean).not.toBeNull();
    expect(clean.format).toBeUndefined();
    expect(clean.author).toBe('Ada');
    expect(clean.title).toBe('Book');
    expect(clean.fileName).toBe('....evilbook.pdf');
    expect(clean.fileName.includes('/') || clean.fileName.includes('\\')).toBe(false);
    expect(clean.collection).toBe('');
    expect(clean.pageCount).toBe(0);
    expect(clean.aspectRatio).toBe(10);
    expect(clean.fileSize).toBe(0);
    expect(clean.lastOpenedAt).toBe(0);
    expect(clean.addedAt).toBe(0);
    expect(clean.sortOrder).toBe(1_000_000);
    expect(clean.currentPage).toBe(1);
    expect(clean.progress).toBe(1);
    expect(clean.thumbnailDataUrl).toBeUndefined();
    expect(clean.isSample).toBe(true);
    expect(clean.quarantined).toBeUndefined();
    expect((clean as unknown as Record<string, unknown>).extraProp).toBeUndefined();

    // Preserves pageCount === 0 for quarantined docs and valid epub format
    const quarantined = sanitizeRestoredDocMeta({
      docHash: 'q_doc_2',
      format: 'epub',
      title: 'Quarantined',
      fileName: 'bad.epub',
      collection: '  Lectures\x00 ',
      pageCount: 0,
      aspectRatio: 0.01,
      fileSize: 1024,
      lastOpenedAt: 1700000000,
      addedAt: 1700000000,
      currentPage: 1,
      progress: 0,
      quarantined: true,
    })!;
    expect(quarantined.pageCount).toBe(0);
    expect(quarantined.aspectRatio).toBe(0.1);
    expect(quarantined.collection).toBe('Lectures');
    expect(quarantined.format).toBe('epub');
    expect(quarantined.quarantined).toBe(true);

    expect(sanitizeRestoredDocMeta({ docHash: '../bad' })).toBeNull();
    expect(sanitizeCollectionName('all')).toBe('');
    expect(sanitizeCollectionName('  Research\x07  ')).toBe('Research');
  });
});
