import { describe, expect, test } from 'bun:test';
import { buildZipArchive, parseZipArchive } from '@/lib/zipBuilder';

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
});
