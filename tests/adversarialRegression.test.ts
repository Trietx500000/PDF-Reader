import { afterEach, describe, expect, it } from 'bun:test';
import zlib from 'node:zlib';

import {
  buildZipArchive,
  crc32,
  parseZipArchive,
  parseZipDirectory,
  readZipEntry,
} from '@/lib/zipBuilder';
import {
  scanPdfBytesSecurity,
  scanPdfBytesSecurityAsync,
} from '@/lib/pdfSecurityScan';
import {
  deleteOpfsPdf,
  getOpfsPdfLength,
  loadOpfsPdfBytes,
  readOpfsPdfRange,
  writeBlobToOpfs,
} from '@/lib/opfsStore';
import { searchLibrary } from '@/lib/searchEngine';
import {
  clearSearchStorage,
  createEmptySidecar,
  deleteDocumentCompletely,
  getSearchIndexVersion,
  loadDocumentMeta,
  loadSidecar,
  saveCollections,
  saveDocumentMeta,
  savePreferences,
  saveSearchPages,
  saveSidecar,
} from '@/lib/storage';
import { DEFAULT_PREFERENCES } from '@/lib/themes';
import {
  exportWorkspaceBackupBytes,
  restoreWorkspaceBackupBytes,
} from '@/lib/workspaceBackup';
import { flushPendingSaves, useFolioStore } from '@/store/useFolioStore';

function refCrc32(data: Uint8Array): number {
  return zlib.crc32(data) >>> 0;
}

function buildCustomZip(
  entries: Array<{
    name: string;
    uncompressed: Uint8Array;
    method: 0 | 8 | number;
    compressed?: Uint8Array;
    crcOverride?: number;
    uncompressedSizeOverride?: number;
  }>
): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const payload =
      e.compressed ??
      (e.method === 8 ? new Uint8Array(zlib.deflateRawSync(e.uncompressed)) : e.uncompressed);
    const sum = e.crcOverride ?? refCrc32(e.uncompressed);
    const uSize = e.uncompressedSizeOverride ?? e.uncompressed.length;
    const cSize = payload.length;

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, e.method, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, cSize, true);
    lv.setUint32(22, uSize, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, e.method, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, cSize, true);
    cv.setUint32(24, uSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    localParts.push(lh, payload);
    centralParts.push(ch);
    offset += lh.length + payload.length;
  }

  let cdSize = 0;
  for (const c of centralParts) cdSize += c.length;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const c of centralParts) {
    out.set(c, pos);
    pos += c.length;
  }
  out.set(eocd, pos);
  return out;
}

function createInMemoryIdb() {
  const stores = new Map<string, Map<string, unknown>>([
    ['documents', new Map()],
    ['library', new Map()],
    ['sidecars', new Map()],
    ['search_pages', new Map()],
    ['preferences', new Map()],
  ]);

  const makeReq = <T>(run: () => T) => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        (req.onsuccess as (() => void) | null)?.();
      } catch (err) {
        req.error = err;
        (req.onerror as (() => void) | null)?.();
      }
    });
    return req;
  };

  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
    },
    transaction: (_names: string | string[], _mode: string) => {
      const tx: Record<string, unknown> = {
        oncomplete: null,
        onerror: null,
        error: null,
        objectStore: (storeName: string) => {
          const map = stores.get(storeName)!;
          return {
            get: (key: string) => makeReq(() => map.get(key)),
            getAll: () => makeReq(() => Array.from(map.values())),
            put: (val: unknown, key: string) =>
              makeReq(() => {
                map.set(key, val);
                queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.());
              }),
            delete: (key: string) =>
              makeReq(() => {
                map.delete(key);
                queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.());
              }),
            clear: () =>
              makeReq(() => {
                map.clear();
                queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.());
              }),
          };
        },
      };
      return tx;
    },
  };

  return {
    stores,
    indexedDB: {
      open: () => makeReq(() => db),
    },
  };
}

const origIndexedDb = (globalThis as Record<string, unknown>).indexedDB;
const origNavigator = (globalThis as Record<string, unknown>).navigator;

afterEach(() => {
  if (origIndexedDb === undefined) {
    delete (globalThis as Record<string, unknown>).indexedDB;
  } else {
    (globalThis as Record<string, unknown>).indexedDB = origIndexedDb;
  }
  if (origNavigator === undefined) {
    delete (globalThis as Record<string, unknown>).navigator;
  } else {
    (globalThis as Record<string, unknown>).navigator = origNavigator;
  }
});

describe('Adversarial regression suite', () => {
  it('zipBuilder: rejects deflate entries whose Central Directory declares uncompressedSize=0 but expands to >0 bytes', async () => {
    const enc = new TextEncoder();
    const spoofZeroZip = buildCustomZip([
      {
        name: 'spoof.txt',
        uncompressed: enc.encode('SURPRISE'),
        method: 8,
        uncompressedSizeOverride: 0,
      },
    ]);
    const dir = parseZipDirectory(spoofZeroZip);
    expect(dir.length).toBe(1);
    expect(dir[0].uncompressedSize).toBe(0);

    await expect(readZipEntry(spoofZeroZip, dir[0])).rejects.toThrow();
    await expect(parseZipArchive(spoofZeroZip)).rejects.toThrow();
  });

  it('zipBuilder: slice-by-8 crc32 and directory/entry parity across stored, deflated, UTF-8, and empty entries', async () => {
    const enc = new TextEncoder();
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32(enc.encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(enc.encode('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);

    const buf = new Uint8Array(256);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 73 + 19) & 0xff;
    for (let len = 0; len <= 64; len++) {
      for (const off of [0, 1, 3, 7, 8]) {
        const sub = buf.subarray(off, off + len);
        expect(crc32(sub)).toBe(refCrc32(sub));
      }
    }

    const raw = buildCustomZip([
      { name: 'dir/', uncompressed: new Uint8Array(0), method: 0 },
      { name: 'empty-stored.txt', uncompressed: new Uint8Array(0), method: 0 },
      { name: 'empty-deflated.txt', uncompressed: new Uint8Array(0), method: 8 },
      { name: 'notes/résumé-日本語-📘.txt', uncompressed: enc.encode('Hello UTF-8 '.repeat(30)), method: 8 },
      { name: 'bin.dat', uncompressed: buf.subarray(5, 190), method: 0 },
    ]);
    const padded = new Uint8Array(raw.length + 11);
    padded.set(raw, 5);
    const sliced = padded.subarray(5, 5 + raw.length);

    const dir = parseZipDirectory(sliced);
    const full = await parseZipArchive(sliced);
    expect(dir.length).toBe(full.length);
    for (let i = 0; i < dir.length; i++) {
      expect(await readZipEntry(sliced, dir[i])).toEqual(full[i].bytes);
    }

    await expect(parseZipArchive(raw.slice(0, raw.length - 5))).rejects.toThrow();
    const badCrc = buildCustomZip([
      { name: 'bad.txt', uncompressed: enc.encode('hello'), method: 8, crcOverride: 0xdeadbeef },
    ]);
    await expect(parseZipArchive(badCrc)).rejects.toThrow(/CRC-32/);
  });

  it('pdfSecurityScan: sync vs async parity across uncompressed ObjStm, 2 MiB chunk boundaries, and malformed Flate streams', async () => {
    const enc = new TextEncoder();
    const makePdf = (body: string) => enc.encode(`%PDF-1.7\n${body}\n%%EOF\n`);

    const BOUNDARY = 2 * 1024 * 1024;
    for (const delta of [-5, -1, 0, 1, 5]) {
      const pad = ' '.repeat(BOUNDARY - '%PDF-1.7\n'.length + delta);
      const pdf = makePdf(
        `${pad}1 0 obj\n<< /OpenAction << /S /JavaScript /JS (x) >> /A << /S /Launch >> >>\nendobj`
      );
      const syncRep = scanPdfBytesSecurity(pdf);
      const asyncRep = await scanPdfBytesSecurityAsync(pdf);
      expect(syncRep.findings.map((f) => [f.code, f.severity, f.count])).toEqual(
        asyncRep.findings.map((f) => [f.code, f.severity, f.count])
      );
    }

    const inner = enc.encode('1 0 << /S /JavaScript /JS (1) >> 2 0 << /S /Launch /F (a.exe) >>');
    const defl = zlib.deflateSync(inner);
    const pref = enc.encode(`%PDF-1.7\n10 0 obj\n<< /Type /ObjStm /Filter /FlateDecode >>\nstream\r\n`);
    const tail = enc.encode('\r\nendstream\nendobj\n%%EOF\n');
    const flatePdf = new Uint8Array(pref.length + defl.length + tail.length);
    flatePdf.set(pref, 0);
    flatePdf.set(defl, pref.length);
    flatePdf.set(tail, pref.length + defl.length);

    const flateAsync = await scanPdfBytesSecurityAsync(flatePdf);
    expect(flateAsync.findings.some((f) => f.code === 'javascript')).toBe(true);
    expect(flateAsync.findings.some((f) => f.code === 'launch')).toBe(true);
  });

  it('searchEngine + opfsStore + workspaceBackup + useFolioStore regression parity', async () => {
    const idbMock = createInMemoryIdb();
    (globalThis as Record<string, unknown>).indexedDB = idbMock.indexedDB;

    const opfsFiles = new Map<string, Uint8Array>();
    const makeOpfsDir = () => ({
      getDirectoryHandle: async () => makeOpfsDir(),
      getFileHandle: async (name: string, opts?: { create?: boolean }) => {
        if (!opts?.create && !opfsFiles.has(name)) {
          throw new DOMException('Not found', 'NotFoundError');
        }
        return {
          getFile: async () => {
            const bytes = opfsFiles.get(name) ?? new Uint8Array(0);
            return {
              size: bytes.byteLength,
              slice: (b: number, e: number) => ({
                arrayBuffer: async () => bytes.slice(b, e).buffer,
              }),
              arrayBuffer: async () => bytes.slice().buffer,
            };
          },
          createWritable: async () => {
            const chunks: Uint8Array[] = [];
            return {
              write: async (buf: ArrayBuffer) => {
                chunks.push(new Uint8Array(buf));
              },
              close: async () => {
                const total = chunks.reduce((s, c) => s + c.byteLength, 0);
                const out = new Uint8Array(total);
                let off = 0;
                for (const c of chunks) {
                  out.set(c, off);
                  off += c.byteLength;
                }
                opfsFiles.set(name, out);
              },
              abort: async () => {},
            };
          },
        };
      },
      removeEntry: async (name: string) => {
        opfsFiles.delete(name);
      },
    });
    (globalThis as Record<string, unknown>).navigator = {
      userAgent: 'Mozilla/5.0',
      storage: { getDirectory: async () => makeOpfsDir() },
    };

    // OPFS format-aware write & probing
    const epubBytes = new TextEncoder().encode('PK-epub-data');
    await writeBlobToOpfs('opfs-epub-1', new Blob([epubBytes]), 'epub');
    expect(opfsFiles.has('opfs-epub-1.epub')).toBe(true);
    expect(await getOpfsPdfLength('opfs-epub-1')).toBe(epubBytes.byteLength);
    expect(await readOpfsPdfRange('opfs-epub-1', 0, 2)).toEqual(epubBytes.slice(0, 2));
    expect(await loadOpfsPdfBytes('opfs-epub-1')).toEqual(epubBytes);
    await deleteOpfsPdf('opfs-epub-1');
    expect(opfsFiles.has('opfs-epub-1.epub')).toBe(false);

    // Search index version invalidation on deleteDocumentCompletely
    const v0 = getSearchIndexVersion();
    await saveSearchPages('doc-search-1', 'Alpha', [
      { docHash: 'doc-search-1', title: 'Alpha', collection: '', pageNum: 1, body: 'hamiltonian matrix' },
    ]);
    expect(getSearchIndexVersion()).toBeGreaterThan(v0);
    expect((await searchLibrary('hamiltonian')).length).toBe(1);
    const v1 = getSearchIndexVersion();
    await deleteDocumentCompletely('doc-search-1');
    expect(getSearchIndexVersion()).toBeGreaterThan(v1);
    expect(await searchLibrary('hamiltonian')).toEqual([]);
    await clearSearchStorage();

    // Workspace backup compact JSON round-trip
    await savePreferences(DEFAULT_PREFERENCES);
    await saveCollections(['Physics']);
    await saveDocumentMeta({
      docHash: 'doc-bak-reg',
      title: 'Backup',
      fileName: 'b.pdf',
      collection: 'Physics',
      pageCount: 4,
      aspectRatio: 0.75,
      fileSize: 512,
      lastOpenedAt: 100,
      addedAt: 50,
      currentPage: 1,
      progress: 0.25,
    });
    const sc = createEmptySidecar('doc-bak-reg');
    sc.bookmarks = [3];
    await saveSidecar(sc);
    const { bytes: zipBytes } = await exportWorkspaceBackupBytes();
    const zipEntries = await parseZipArchive(zipBytes);
    const scEntry = zipEntries.find((e) => e.name === 'sidecars/doc-bak-reg.notes.json')!;
    expect(new TextDecoder().decode(scEntry.bytes).includes('\n  ')).toBe(false);
    idbMock.stores.get('library')!.clear();
    idbMock.stores.get('sidecars')!.clear();
    const restored = await restoreWorkspaceBackupBytes(zipBytes);
    expect(restored.importedDocs).toBe(1);
    expect((await loadSidecar('doc-bak-reg')).bookmarks).toEqual([3]);

    // useFolioStore flushPendingSaves
    const docHash = 'doc-flush-reg';
    useFolioStore.setState({
      library: [
        {
          docHash,
          title: 'Flush',
          fileName: 'flush.pdf',
          collection: '',
          pageCount: 10,
          aspectRatio: 0.75,
          fileSize: 100,
          lastOpenedAt: 1,
          addedAt: 1,
          currentPage: 1,
          progress: 0.1,
        },
      ],
      sidecars: { [docHash]: createEmptySidecar(docHash) },
      history: {},
      activeDocHash: docHash,
    });
    useFolioStore.getState().setCurrentPage(docHash, 8, 10, 0.25);
    await flushPendingSaves();
    expect((await loadSidecar(docHash)).currentPage).toBe(8);
    expect((await loadDocumentMeta(docHash))?.currentPage).toBe(8);
  });
});
