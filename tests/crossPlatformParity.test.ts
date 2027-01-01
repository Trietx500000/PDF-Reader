import { describe, expect, test } from 'bun:test';
import zlib from 'node:zlib';
import {
  clearSearchStorage,
  getSearchIndexVersion,
  loadAllDocumentMetas,
  loadPreferences,
  loadSidecar,
  saveSearchPages,
} from '@/lib/storage';
import { searchLibrary } from '@/lib/searchEngine';
import {
  deleteOpfsPdf,
  getOpfsPdfLength,
  loadOpfsPdfBytes,
  readOpfsPdfRange,
  writeBlobToOpfs,
} from '@/lib/opfsStore';
import {
  buildZipArchive,
  crc32,
  parseZipArchive,
  parseZipDirectory,
  readZipEntry,
} from '@/lib/zipBuilder';
import { epubEngine } from '@/lib/epubEngine';
import {
  restoreWorkspaceBackupBytes,
  sanitizeRestoredDocMeta,
  sanitizeRestoredPreferences,
} from '@/lib/workspaceBackup';
import {
  PDF_MAX_IMAGE_PIXELS,
  PDF_RANGE_CHUNK_BYTES,
  buildPdfDocumentInitParams,
  buildPdfRangeInitParams,
  pdfEngine,
} from '@/lib/pdfEngine';
import { renderLatexOnly, renderMarkdownWithKatex } from '@/lib/mathRender';
import { DEFAULT_PREFERENCES } from '@/lib/themes';
import {
  flushPendingSaves,
  useFolioStore,
  type ScreenshotDraft,
} from '@/store/useFolioStore';

// ---------------------------------------------------------------------------
// Scoped Test Helpers (restored cleanly in finally blocks)
// ---------------------------------------------------------------------------

function createScopedIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();
  const makeReq = <T>(executor: () => T) => {
    const req: {
      result: T | undefined;
      error: unknown;
      onsuccess: ((ev: unknown) => void) | null;
      onerror: ((ev: unknown) => void) | null;
    } = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return {};
    },
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    close: () => {},
    transaction: (storeName: string) => {
      if (!stores.has(storeName)) stores.set(storeName, new Map());
      const map = stores.get(storeName)!;
      const tx: {
        error: unknown;
        oncomplete: (() => void) | null;
        onerror: (() => void) | null;
        objectStore: (name: string) => unknown;
      } = {
        error: null,
        oncomplete: null,
        onerror: null,
        objectStore: (name: string) => {
          const target = stores.get(name) ?? map;
          return {
            get: (key: string) => makeReq(() => target.get(key)),
            getAll: () => makeReq(() => Array.from(target.values())),
            put: (val: unknown, key: string) => {
              target.set(key, val);
              queueMicrotask(() => tx.oncomplete?.());
              return makeReq(() => key);
            },
            delete: (key: string) => {
              target.delete(key);
              queueMicrotask(() => tx.oncomplete?.());
              return makeReq(() => undefined);
            },
            clear: () => {
              target.clear();
              queueMicrotask(() => tx.oncomplete?.());
              return makeReq(() => undefined);
            },
          };
        },
      };
      return tx;
    },
  };
  return {
    open: () => {
      const req: {
        result: typeof db;
        error: unknown;
        onupgradeneeded: (() => void) | null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
      } = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function createScopedOpfsStorage() {
  const dirs = new Map<string, Map<string, Uint8Array>>();

  const makeFileHandle = (files: Map<string, Uint8Array>, name: string) => ({
    getFile: async () => {
      const data = files.get(name) ?? new Uint8Array(0);
      return new Blob([
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
      ]);
    },
    createWritable: async () => {
      const chunks: Uint8Array[] = [];
      return {
        write: async (chunk: ArrayBuffer | Uint8Array) => {
          chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
        },
        close: async () => {
          const total = chunks.reduce((s, c) => s + c.byteLength, 0);
          const out = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            out.set(c, off);
            off += c.byteLength;
          }
          files.set(name, out);
        },
        abort: async () => {},
      };
    },
  });

  const makeDirHandle = (name: string) => {
    if (!dirs.has(name)) dirs.set(name, new Map());
    const files = dirs.get(name)!;
    return {
      getFileHandle: async (fileName: string, opts?: { create?: boolean }) => {
        if (!files.has(fileName) && !opts?.create) {
          throw new Error(`NotFoundError: ${fileName}`);
        }
        if (!files.has(fileName)) files.set(fileName, new Uint8Array(0));
        return makeFileHandle(files, fileName);
      },
      removeEntry: async (fileName: string) => {
        if (!files.delete(fileName)) {
          throw new Error(`NotFoundError: ${fileName}`);
        }
      },
    };
  };

  return {
    dirs,
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async (dirName: string, opts?: { create?: boolean }) => {
          if (!dirs.has(dirName) && !opts?.create) {
            throw new Error(`NotFoundError: ${dirName}`);
          }
          return makeDirHandle(dirName);
        },
      }),
    },
  };
}

function makeMiniXmlDoc(xml: string) {
  interface NodeLike {
    nodeType: number;
    nodeValue: string | null;
    tagName: string;
    localName: string;
    childNodes: NodeLike[];
    children: NodeLike[];
    attributes: { name: string; value: string }[];
    attrMap: Map<string, string>;
    getAttribute(n: string): string | null;
    textContent: string;
    getElementsByTagName(n: string): NodeLike[];
    querySelector(s: string): NodeLike | null;
  }

  const mkNode = (
    nodeType: number,
    tagOrText: string,
    attrs: { name: string; value: string }[] = []
  ): NodeLike => {
    const attrMap = new Map<string, string>();
    for (const a of attrs) attrMap.set(a.name.toLowerCase(), a.value);
    const colon = tagOrText.indexOf(':');
    const node: NodeLike = {
      nodeType,
      nodeValue: nodeType === 3 ? tagOrText : null,
      tagName: nodeType === 3 ? '' : tagOrText,
      localName: nodeType === 3 ? '' : colon >= 0 ? tagOrText.slice(colon + 1) : tagOrText,
      childNodes: [],
      children: [],
      attributes: attrs,
      attrMap,
      getAttribute: (n: string) => attrMap.get(n.toLowerCase()) ?? null,
      get textContent() {
        if (node.nodeType === 3) return node.nodeValue ?? '';
        return node.childNodes.map((c) => c.textContent).join('');
      },
      getElementsByTagName(name: string) {
        const out: NodeLike[] = [];
        const wantAll = name === '*';
        const lower = name.toLowerCase();
        const walk = (cur: NodeLike) => {
          for (const c of cur.children) {
            if (
              wantAll ||
              c.tagName.toLowerCase() === lower ||
              c.localName.toLowerCase() === lower
            ) {
              out.push(c);
            }
            walk(c);
          }
        };
        walk(node);
        return out;
      },
      querySelector(selector: string) {
        if (selector === 'parsererror') return null;
        const targets = selector.split(',').map((s) => s.trim().toLowerCase());
        const q = [...node.children];
        while (q.length > 0) {
          const cur = q.shift()!;
          if (targets.includes(cur.localName.toLowerCase())) return cur;
          q.push(...cur.children);
        }
        return null;
      },
    };
    return node;
  };

  const root = mkNode(9, '#document');
  const stack: NodeLike[] = [root];
  const voidTags = new Set(['br', 'hr', 'img', 'meta', 'link', 'input']);
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      const tail = xml.slice(i);
      if (tail) {
        const t = mkNode(3, tail);
        stack[stack.length - 1].childNodes.push(t);
      }
      break;
    }
    if (lt > i) {
      const t = mkNode(3, xml.slice(i, lt));
      stack[stack.length - 1].childNodes.push(t);
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const gt = xml.indexOf('>', lt + 2);
      i = gt >= 0 ? gt + 1 : xml.length;
      continue;
    }
    const gt = xml.indexOf('>', lt + 1);
    if (gt < 0) break;
    const rawTag = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;
    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().toLowerCase();
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tagName.toLowerCase() === closeName) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const selfClose = rawTag.endsWith('/');
    const body = selfClose ? rawTag.slice(0, -1).trim() : rawTag;
    const sp = body.search(/\s/);
    const tagName = sp >= 0 ? body.slice(0, sp) : body;
    const attrStr = sp >= 0 ? body.slice(sp + 1) : '';
    const attrs: { name: string; value: string }[] = [];
    const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(attrStr)) !== null) {
      attrs.push({ name: m[1], value: m[2] ?? m[3] ?? '' });
    }
    const el = mkNode(1, tagName, attrs);
    const parent = stack[stack.length - 1];
    parent.childNodes.push(el);
    parent.children.push(el);
    if (!selfClose && !voidTags.has(tagName.toLowerCase())) {
      stack.push(el);
    }
  }
  const docEl = root.children[0] ?? root;
  return {
    documentElement: docEl,
    body: docEl.querySelector('body'),
    title: docEl.querySelector('title')?.textContent ?? '',
    querySelector: (s: string) => docEl.querySelector(s),
    getElementsByTagName: (s: string) => root.getElementsByTagName(s),
  };
}

function buildDeflateZip(entries: { name: string; bytes: Uint8Array; compress?: boolean }[]): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const sum = crc32(e.bytes);
    const useDeflate = e.compress !== false;
    const payload = useDeflate ? new Uint8Array(zlib.deflateRawSync(e.bytes)) : e.bytes;
    const method = useDeflate ? 8 : 0;

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, e.bytes.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, e.bytes.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    localParts.push(lh, payload);
    centralParts.push(ch);
    offset += lh.length + payload.length;
  }

  let centralSize = 0;
  for (const c of centralParts) centralSize += c.length;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + 22);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

// ---------------------------------------------------------------------------
// Acceptance & Parity Rubric Tests
// ---------------------------------------------------------------------------

describe('SPEC §3.2 Cross-Platform Parity & Performance Contracts', () => {
  test('1. Tauri single-doc search (onlyDocHash) routes to search_library_fts with docHash & Web index invalidates via getSearchIndexVersion()', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const prevWindow = g.window;
    const prevIdb = g.indexedDB;

    const invokedCalls: { cmd: string; args: Record<string, unknown> }[] = [];
    g.window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          invokedCalls.push({ cmd, args });
          if (cmd === 'search_library_fts') {
            return [
              {
                doc_hash: 'doc_target_1',
                title: 'Quantum Mechanics',
                page_num: 12,
                snippet: '[[Hamiltonian]] operator on Hilbert space',
              },
              {
                doc_hash: 'doc_other_2',
                title: 'Unrelated Book',
                page_num: 4,
                snippet: 'Should be filtered out when onlyDocHash is set',
              },
            ];
          }
          return null;
        },
      },
    };

    try {
      const tauriHits = await searchLibrary('hamiltonian', {
        onlyDocHash: 'doc_target_1',
        limit: 10,
      });
      expect(invokedCalls.length).toBe(1);
      expect(invokedCalls[0].cmd).toBe('search_library_fts');
      expect(invokedCalls[0].args).toEqual({
        query: 'hamiltonian',
        limit: 10,
        docHash: 'doc_target_1',
      });
      expect(tauriHits.length).toBe(1);
      expect(tauriHits[0].docHash).toBe('doc_target_1');
      expect(tauriHits[0].snippet).toBe('Hamiltonian operator on Hilbert space');

      // Switch to Web runtime and verify getSearchIndexVersion invalidates cached trigram index
      delete g.window;
      g.indexedDB = createScopedIndexedDb();
      await clearSearchStorage();

      const v0 = getSearchIndexVersion();
      await saveSearchPages('web_doc_a', 'Linear Algebra', [
        {
          docHash: 'web_doc_a',
          title: 'Linear Algebra',
          collection: 'Math',
          pageNum: 1,
          body: 'Singular value decomposition and orthogonal matrices.',
        },
      ]);
      await saveSearchPages('web_doc_b', 'Analysis', [
        {
          docHash: 'web_doc_b',
          title: 'Analysis',
          collection: 'Math',
          pageNum: 2,
          body: 'Singular integral operators on Lebesgue spaces.',
        },
      ]);
      const v1 = getSearchIndexVersion();
      expect(v1).toBeGreaterThan(v0);

      const docAHits = await searchLibrary('singular', { onlyDocHash: 'web_doc_a' });
      expect(docAHits.map((h) => h.docHash)).toEqual(['web_doc_a']);

      expect(await searchLibrary('banach_uniquely_added_term')).toEqual([]);

      await saveSearchPages('web_doc_b', 'Analysis', [
        {
          docHash: 'web_doc_b',
          title: 'Analysis',
          collection: 'Math',
          pageNum: 3,
          body: 'banach_uniquely_added_term fixed point theorem.',
        },
      ], { replaceExisting: false });
      const v2 = getSearchIndexVersion();
      expect(v2).toBeGreaterThan(v1);

      const refreshedHits = await searchLibrary('banach_uniquely_added_term');
      expect(refreshedHits.length).toBe(1);
      expect(refreshedHits[0].pageNum).toBe(3);
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
      if (prevIdb === undefined) delete g.indexedDB;
      else g.indexedDB = prevIdb;
    }
  });

  test('2. opfsStore format-aware write (pdf & epub) + backward-compatible docHash-only probing', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const prevNav = g.navigator;
    const mockOpfs = createScopedOpfsStorage();
    g.navigator = { storage: mockOpfs.storage };

    try {
      const pdfBytes = new TextEncoder().encode('%PDF-1.7\nHello OPFS PDF');
      const epubBytes = new TextEncoder().encode('PK\x03\x04Hello OPFS EPUB');
      const legacyBytes = new TextEncoder().encode('%PDF-1.4\nLegacy extensionless');

      await writeBlobToOpfs('hash_pdf_1', new Blob([pdfBytes]), 'pdf');
      await writeBlobToOpfs('hash_epub_1', new Blob([epubBytes]), 'epub');

      const dirMap = mockOpfs.dirs.get('folio-pdfs')!;
      expect(dirMap.has('hash_pdf_1.pdf')).toBe(true);
      expect(dirMap.has('hash_epub_1.epub')).toBe(true);
      // Seed extensionless legacy entry directly
      dirMap.set('hash_legacy_1', legacyBytes);

      expect(await getOpfsPdfLength('hash_pdf_1')).toBe(pdfBytes.byteLength);
      expect(await getOpfsPdfLength('hash_epub_1')).toBe(epubBytes.byteLength);
      expect(await getOpfsPdfLength('hash_legacy_1')).toBe(legacyBytes.byteLength);

      expect(await readOpfsPdfRange('hash_epub_1', 4, 14)).toEqual(epubBytes.subarray(4, 14));
      expect(await loadOpfsPdfBytes('hash_epub_1')).toEqual(epubBytes);
      expect(await loadOpfsPdfBytes('hash_legacy_1')).toEqual(legacyBytes);

      await deleteOpfsPdf('hash_pdf_1');
      await deleteOpfsPdf('hash_epub_1');
      await deleteOpfsPdf('hash_legacy_1');
      expect(await getOpfsPdfLength('hash_pdf_1')).toBeNull();
      expect(await getOpfsPdfLength('hash_epub_1')).toBeNull();
      expect(await getOpfsPdfLength('hash_legacy_1')).toBeNull();
    } finally {
      if (prevNav === undefined) delete g.navigator;
      else g.navigator = prevNav;
    }
  });

  test('3. zipBuilder slice-by-8 crc32, parseZipDirectory/readZipEntry parity, and epubEngine lazy on-demand load', async () => {
    // IEEE 802.3 CRC-32 standard test vector ("123456789" -> 0xcbf43926) + edge lengths 0..64
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    for (let len = 0; len <= 33; len++) {
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) buf[i] = (i * 31 + 7) & 0xff;
      expect(crc32(buf)).toBe(zlib.crc32(buf) >>> 0);
    }

    const enc = new TextEncoder();
    const rawEntries = [
      { name: 'alpha.txt', bytes: enc.encode('Alpha payload '.repeat(20)), compress: false },
      { name: 'sub/beta.txt', bytes: enc.encode('Beta deflated payload '.repeat(30)), compress: true },
    ];
    const mixedZip = buildDeflateZip(rawEntries);
    const fullParsed = await parseZipArchive(mixedZip);
    const dir = parseZipDirectory(mixedZip);
    expect(dir.length).toBe(2);
    for (let i = 0; i < dir.length; i++) {
      const extracted = await readZipEntry(mixedZip, dir[i]);
      expect(dir[i].name).toBe(fullParsed[i].name);
      expect(extracted).toEqual(fullParsed[i].bytes);
    }

    // Build an EPUB where chapter 2 + unused image have corrupt local headers:
    // lazy loading chapter 1 via loadPackage + loadChapterContent(0) must NOT fail by eagerly reading them.
    const g = globalThis as unknown as Record<string, unknown>;
    const prevDomParser = g.DOMParser;
    g.DOMParser = class {
      parseFromString(str: string) {
        return makeMiniXmlDoc(str);
      }
    };
    try {
      const epubBytes = buildDeflateZip([
        { name: 'mimetype', bytes: enc.encode('application/epub+zip'), compress: false },
        {
          name: 'META-INF/container.xml',
          bytes: enc.encode(
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
          ),
        },
        {
          name: 'OEBPS/content.opf',
          bytes: enc.encode(
            '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Lazy Book</dc:title><dc:creator>Tester</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/><item id="img1" href="unused.png" media-type="image/png"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>'
          ),
        },
        {
          name: 'OEBPS/nav.xhtml',
          bytes: enc.encode(
            '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><nav type="toc"><ol><li><a href="ch1.xhtml">One</a></li><li><a href="ch2.xhtml">Two</a></li></ol></nav></body></html>'
          ),
        },
        {
          name: 'OEBPS/ch1.xhtml',
          bytes: enc.encode(
            '<html><body><h1>One</h1><p>On demand chapter content.</p></body></html>'
          ),
        },
        {
          name: 'OEBPS/ch2.xhtml',
          bytes: enc.encode('CORRUPT_UNUSED_CHAPTER'),
        },
        {
          name: 'OEBPS/unused.png',
          bytes: new Uint8Array(64).fill(0xaa),
        },
      ]);

      // Corrupt local header signature of OEBPS/ch2.xhtml & OEBPS/unused.png in the ZIP buffer
      const corruptDir = parseZipDirectory(epubBytes);
      for (const entry of corruptDir) {
        if (entry.name === 'OEBPS/ch2.xhtml' || entry.name === 'OEBPS/unused.png') {
          epubBytes[entry.localHeaderOffset] = 0x00;
        }
      }

      const docHash = 'lazy_epub_parity_test';
      const pkg = await epubEngine.loadPackage(docHash, epubBytes);
      expect(pkg.title).toBe('Lazy Book');
      expect(pkg.spine.length).toBe(2);

      const ch1 = await epubEngine.loadChapterContent(docHash, 0);
      expect(ch1.plainText).toContain('On demand chapter content.');
      await expect(epubEngine.loadChapterContent(docHash, 1)).rejects.toThrow();
      epubEngine.evictDocument(docHash);
    } finally {
      if (prevDomParser === undefined) delete g.DOMParser;
      else g.DOMParser = prevDomParser;
    }
  });

  test('4. workspaceBackup compact JSON sidecar round-trip & host-local OCR sanitization parity', async () => {
    const existing = {
      ...DEFAULT_PREFERENCES,
      ocrCustomRuntimePath: '/opt/local/onnxruntime.so',
      ocrCustomModelPath: '/opt/local/models/mixtex',
      ocrLocalEndpointUrl: 'http://127.0.0.1:8080/ocr',
    };
    const restoredPrefs = sanitizeRestoredPreferences(
      {
        themeId: 'tokyo-midnight',
        zoom: 1.5,
        ocrCustomRuntimePath: 'evil_override',
        ocrCustomModelPath: 'evil_override',
        ocrLocalEndpointUrl: 'https://evil.example/exfil',
      },
      existing
    );
    expect(restoredPrefs.themeId).toBe('tokyo-midnight');
    expect(restoredPrefs.ocrCustomRuntimePath).toBe('/opt/local/onnxruntime.so');
    expect(restoredPrefs.ocrCustomModelPath).toBe('/opt/local/models/mixtex');
    expect(restoredPrefs.ocrLocalEndpointUrl).toBe('http://127.0.0.1:8080/ocr');

    const sanitizedDoc = sanitizeRestoredDocMeta({
      docHash: 'valid_doc_1',
      title: 'Clean Title',
      fileName: '../../escape.pdf',
      pageCount: 10,
      currentPage: 999,
      aspectRatio: 0.77,
      fileSize: 1024,
      lastOpenedAt: 1700000000000,
      addedAt: 1700000000000,
      progress: 2.5,
      thumbnailDataUrl: 'javascript:alert(1)',
    });
    expect(sanitizedDoc).toMatchObject({
      docHash: 'valid_doc_1',
      fileName: '....escape.pdf',
      currentPage: 10,
      progress: 1,
    });
    expect(sanitizedDoc?.thumbnailDataUrl).toBeUndefined();

    const g = globalThis as unknown as Record<string, unknown>;
    const prevIdb = g.indexedDB;
    g.indexedDB = createScopedIndexedDb();
    try {
      const enc = new TextEncoder();
      const backupZip = buildZipArchive([
        {
          name: 'manifest.json',
          bytes: enc.encode(
            JSON.stringify({
              format: 'folio-workspace-backup',
              version: 1,
              exportedAt: 1700000000000,
              docCount: 1,
              assetCount: 0,
            })
          ),
        },
        {
          name: 'preferences.json',
          bytes: enc.encode(
            JSON.stringify({
              themeId: 'nordic-fjord',
              ocrCustomRuntimePath: 'untrusted',
            })
          ),
        },
        {
          name: 'library.json',
          bytes: enc.encode(
            JSON.stringify([
              {
                docHash: 'backup_doc_1',
                title: 'Compact Sidecar Test',
                fileName: 'compact.pdf',
                collection: 'Physics',
                pageCount: 5,
                aspectRatio: 0.75,
                fileSize: 5000,
                lastOpenedAt: 1700000000100,
                addedAt: 1700000000000,
                currentPage: 3,
                progress: 0.6,
              },
            ])
          ),
        },
        {
          name: 'sidecars/backup_doc_1.notes.json',
          // Compact JSON (single line, no pretty indentation)
          bytes: enc.encode(
            JSON.stringify({
              version: 1,
              docHash: 'backup_doc_1',
              currentPage: 3,
              scrollPageOffset: 0.25,
              zoom: 1.25,
              bookmarks: [2],
              pageOrder: null,
              insertedPages: [],
              highlights: [],
              strokes: [
                {
                  id: 'st_1',
                  pageId: 'pdf:2',
                  tool: 'fine',
                  color: '#1b1d21',
                  size: 2,
                  opacity: 1,
                  multiply: false,
                  points: [
                    [0.1, 0.1, 0.5],
                    [0.2, 0.2, 0.5],
                  ],
                  createdAt: 1700000000000,
                },
              ],
              textBoxes: [],
              mathNodes: [],
              noteBoxes: [],
              stamps: [],
              whiteouts: [],
              images: [],
              formulaPeeks: [],
              scratchpadTemplate: 'dot',
              updatedAt: 1700000000100,
            })
          ),
        },
      ]);

      const res = await restoreWorkspaceBackupBytes(backupZip);
      expect(res.importedDocs).toBe(1);
      expect(res.importedSidecars).toBe(1);
      expect(res.preferencesUpdated).toBe(true);

      const metas = await loadAllDocumentMetas();
      expect(metas.some((m) => m.docHash === 'backup_doc_1')).toBe(true);
      const sidecar = await loadSidecar('backup_doc_1');
      expect(sidecar.strokes.length).toBe(1);
      expect(sidecar.currentPage).toBe(3);
      const prefs = await loadPreferences();
      expect(prefs.themeId).toBe('nordic-fjord');
      expect(prefs.ocrCustomRuntimePath).toBeNull();
    } finally {
      if (prevIdb === undefined) delete g.indexedDB;
      else g.indexedDB = prevIdb;
    }
  });

  test('5. pdfEngine DelegatingPdfEngine 5 cache getters & init param builders preserve contract', () => {
    expect(pdfEngine.docCache).toBeDefined();
    expect(pdfEngine.metaCache).toBeDefined();
    expect(pdfEngine.thumbCache).toBeDefined();
    expect(pdfEngine.textCache).toBeDefined();
    expect(pdfEngine.focusPageByDoc).toBeInstanceOf(Map);

    const srcBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const docInit = buildPdfDocumentInitParams(srcBytes);
    expect(docInit.data).not.toBe(srcBytes);
    expect(docInit.data).toEqual(srcBytes);
    expect(docInit.isEvalSupported).toBe(false);
    expect(docInit.enableXfa).toBe(false);
    expect(docInit.maxImageSize).toBe(PDF_MAX_IMAGE_PIXELS);

    const fakeTransport = {} as Parameters<typeof buildPdfRangeInitParams>[1];
    const rangeInit = buildPdfRangeInitParams(4096, fakeTransport);
    expect(rangeInit.length).toBe(4096);
    expect(rangeInit.range).toBe(fakeTransport);
    expect(rangeInit.rangeChunkSize).toBe(PDF_RANGE_CHUNK_BYTES);
    expect(rangeInit.disableAutoFetch).toBe(true);
    expect(rangeInit.disableStream).toBe(true);
    expect(rangeInit.isEvalSupported).toBe(false);
    expect(rangeInit.enableXfa).toBe(false);
    expect(rangeInit.maxImageSize).toBe(PDF_MAX_IMAGE_PIXELS);
  });

  test('6. mathRender remains synchronous & useFolioStore preserves exports', () => {
    const mdHtml = renderMarkdownWithKatex('Energy: $E = mc^2$ and <script>alert(1)</script>');
    expect(typeof mdHtml).toBe('string');
    expect(mdHtml).toContain('katex');
    expect(mdHtml).not.toContain('<script>');

    const texHtml = renderLatexOnly('\\int_0^1 x^2 \\, dx', true);
    expect(typeof texHtml).toBe('string');
    expect(texHtml).toContain('katex');

    expect(typeof useFolioStore).toBe('function');
    expect(typeof useFolioStore.getState).toBe('function');
    expect(typeof flushPendingSaves).toBe('function');
    const draftTypeCheck: ScreenshotDraft = {
      dataUrl: 'data:image/png;base64,AAAA',
      sourcePageIndex: 0,
      widthPx: 100,
      heightPx: 100,
    };
    expect(draftTypeCheck.widthPx).toBe(100);
  });
});
