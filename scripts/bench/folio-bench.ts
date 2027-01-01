import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ---------------------------------------------------------------------------
// Minimal Browser Global Shims for Headless Bun Benchmarking
// (Zero hardcoded OS paths; clean in-memory IDB + DOMParser for EPUB/Search)
// ---------------------------------------------------------------------------

function installIndexedDbShim(): void {
  if (typeof globalThis.indexedDB !== 'undefined') return;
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
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return {};
    },
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    close: () => {},
    transaction: (storeName: string, _mode?: string) => {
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

  (globalThis as unknown as Record<string, unknown>).indexedDB = {
    open: (_name: string, _version?: number) => {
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

interface MiniAttr {
  name: string;
  value: string;
}

class MiniNode {
  nodeType: number;
  nodeValue: string | null;
  tagName: string;
  localName: string;
  childNodes: MiniNode[] = [];
  children: MiniNode[] = [];
  attributes: MiniAttr[] = [];
  private attrMap = new Map<string, string>();

  constructor(nodeType: number, tagOrText: string, attrs: MiniAttr[] = []) {
    this.nodeType = nodeType;
    if (nodeType === 3) {
      this.nodeValue = tagOrText;
      this.tagName = '';
      this.localName = '';
    } else {
      this.nodeValue = null;
      this.tagName = tagOrText;
      const colon = tagOrText.indexOf(':');
      this.localName = colon >= 0 ? tagOrText.slice(colon + 1) : tagOrText;
      this.attributes = attrs;
      for (const a of attrs) {
        this.attrMap.set(a.name.toLowerCase(), a.value);
      }
    }
  }

  getAttribute(name: string): string | null {
    return this.attrMap.get(name.toLowerCase()) ?? null;
  }

  appendChild(node: MiniNode): void {
    this.childNodes.push(node);
    if (node.nodeType === 1) this.children.push(node);
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? '';
    let out = '';
    for (const c of this.childNodes) out += c.textContent;
    return out;
  }

  getElementsByTagName(name: string): MiniNode[] {
    const out: MiniNode[] = [];
    const wantAll = name === '*';
    const lower = name.toLowerCase();
    const walk = (n: MiniNode) => {
      for (const c of n.children) {
        if (wantAll || c.tagName.toLowerCase() === lower || c.localName.toLowerCase() === lower) {
          out.push(c);
        }
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MiniNode | null {
    if (selector === 'parsererror') return null;
    const parts = selector.split(',').map((s) => s.trim().toLowerCase());
    const queue: MiniNode[] = [...this.children];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const t = cur.localName.toLowerCase();
      if (parts.includes(t)) return cur;
      queue.push(...cur.children);
    }
    return null;
  }
}

function parseMiniXml(xml: string): {
  documentElement: MiniNode;
  body: MiniNode | null;
  title: string;
  querySelector: (s: string) => MiniNode | null;
  getElementsByTagName: (s: string) => MiniNode[];
} {
  const root = new MiniNode(9, '#document');
  const stack: MiniNode[] = [root];
  const voidTags = new Set(['br', 'hr', 'img', 'meta', 'link', 'input']);
  const decodeEntities = (s: string) =>
    s
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;|&#39;/g, "'")
      .replace(/&amp;/g, '&');

  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      const tail = xml.slice(i);
      if (tail) stack[stack.length - 1].appendChild(new MiniNode(3, decodeEntities(tail)));
      break;
    }
    if (lt > i) {
      const txt = xml.slice(i, lt);
      stack[stack.length - 1].appendChild(new MiniNode(3, decodeEntities(txt)));
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end >= 0 ? end + 3 : n;
      continue;
    }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      i = end >= 0 ? end + 1 : n;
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

    const selfClosing = rawTag.endsWith('/');
    const bodyTag = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spIdx = bodyTag.search(/\s/);
    const tagName = spIdx >= 0 ? bodyTag.slice(0, spIdx) : bodyTag;
    const attrStr = spIdx >= 0 ? bodyTag.slice(spIdx + 1) : '';
    const attrs: MiniAttr[] = [];
    const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(attrStr)) !== null) {
      attrs.push({ name: m[1], value: decodeEntities(m[2] ?? m[3] ?? '') });
    }
    const el = new MiniNode(1, tagName, attrs);
    stack[stack.length - 1].appendChild(el);
    if (!selfClosing && !voidTags.has(tagName.toLowerCase())) {
      stack.push(el);
    }
  }

  const docEl = root.children[0] ?? root;
  const body = docEl.querySelector('body');
  const titleNode = docEl.querySelector('title');
  return {
    documentElement: docEl,
    body,
    title: titleNode?.textContent ?? '',
    querySelector: (s: string) => docEl.querySelector(s),
    getElementsByTagName: (s: string) => root.getElementsByTagName(s),
  };
}

function installDomParserShim(): void {
  if (typeof globalThis.DOMParser !== 'undefined') return;
  (globalThis as unknown as Record<string, unknown>).DOMParser = class {
    parseFromString(str: string, _mime: string) {
      return parseMiniXml(str);
    }
  };
}

installIndexedDbShim();
installDomParserShim();

// ---------------------------------------------------------------------------
// Imports from Folio Application Modules (post-shim)
// ---------------------------------------------------------------------------

import { saveSearchPages, clearSearchStorage, partitionSidecarByPage, computeSidecarDelta, createEmptySidecar } from '../../src/lib/storage';
import { searchLibrary } from '../../src/lib/searchEngine';
import { epubEngine } from '../../src/lib/epubEngine';
import {
  simplifyStrokePointsRdp,
  renderStrokeSvgPath,
  hitTestStrokeNormalized,
} from '../../src/components/InkCanvas';
import {
  buildVirtualStackLayout,
  findVisibleWindow,
} from '../../src/lib/pdfVirtualLayout';
import { buildZipArchive, crc32 } from '../../src/lib/zipBuilder';
import { scanPdfBytesSecurityAsync } from '../../src/lib/pdfSecurityScan';
import type { DocumentSidecar, IndexedPageText, InkStroke } from '../../src/types/folio';

// ---------------------------------------------------------------------------
// Helpers & Statistics
// ---------------------------------------------------------------------------

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeMs(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = samples.reduce((a, b) => a + b, 0);
  return {
    count: samples.length,
    minMs: Number(sorted[0].toFixed(3)),
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    meanMs: Number((total / samples.length).toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
  };
}

function makeDeflateZipArchive(entries: { name: string; bytes: Uint8Array; compress?: boolean }[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const sum = crc32(entry.bytes);
    const rawSize = entry.bytes.byteLength;
    const useDeflate = entry.compress !== false;
    const payload = useDeflate ? new Uint8Array(zlib.deflateRawSync(entry.bytes)) : entry.bytes;
    const compSize = payload.byteLength;
    const method = useDeflate ? 8 : 0;

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, compSize, true);
    lv.setUint32(22, rawSize, true);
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
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, rawSize, true);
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
// B1: Search Index Query Latency (1,000 pages across 20 docs, ~2.5 MB)
// ---------------------------------------------------------------------------

async function benchB1Search() {
  await clearSearchStorage();
  const vocab = [
    'eigenvalue', 'decomposition', 'hamiltonian', 'laplacian', 'manifold', 'orthogonal',
    'spectral', 'gradient', 'convergence', 'theorem', 'lemma', 'corollary', 'stochastic',
    'martingale', 'entropy', 'hilbert', 'banach', 'fourier', 'transform', 'convolution',
    'bayesian', 'posterior', 'likelihood', 'asymptotic', 'topology', 'homotopy',
    'cohomology', 'differential', 'variational', 'lagrangian', 'symplectic', 'jacobian',
  ];

  // Build ~2.5 KB per page * 1,000 pages = ~2.5 MB.
  // Common academic words fill the bulk; rare domain terms appear on only 1-2 pages
  // so realistic queries scan the full corpus rather than hitting limit=40 on page 40.
  const docCount = 20;
  const pagesPerDoc = 50;
  const rareTerms = [
    'frobenius_norm',
    'kronecker_product',
    'runge_kutta',
    'poisson_bracket',
    'christoffel_symbol',
    'radon_nikodym',
    'sturm_liouville',
    'cholesky_factor',
    'riesz_representation',
    'lebesgue_integral',
    'noether_symmetry',
    'galois_extension',
    'hausdorff_measure',
    'weierstrass_approx',
    'darboux_frame',
    'bessel_function',
    'cayley_hamilton',
    'plancherel_theorem',
    'hankel_transform',
    'liouville_measure',
  ];
  let totalBytes = 0;
  const tIndexStart = performance.now();
  for (let d = 0; d < docCount; d++) {
    const docHash = `bench_doc_${String(d).padStart(2, '0')}`;
    const title = `Academic Monograph Volume ${d + 1}`;
    const pages: IndexedPageText[] = [];
    for (let p = 1; p <= pagesPerDoc; p++) {
      const chunks: string[] = [];
      for (let w = 0; w < 240; w++) {
        chunks.push(vocab[(d * 13 + p * 7 + w * 3) % vocab.length]);
      }
      // Plant one rare term on the last page of each doc (plus doc 7 page 48-50)
      if (p === pagesPerDoc) {
        chunks.push(rareTerms[d % rareTerms.length]);
      }
      if (d === 7 && p >= 35) {
        chunks.push(rareTerms[(p - 35) % rareTerms.length]);
      }
      const body = `Section ${d}.${p}: ${chunks.join(' ')}.`;
      totalBytes += body.length;
      pages.push({ docHash, title, collection: 'Bench', pageNum: p, body });
    }
    await saveSearchPages(docHash, title, pages);
  }
  const indexMs = performance.now() - tIndexStart;

  const queries = [
    ...rareTerms.slice(0, 16),
    'no_such_nonexistent_token_xyz',
    'frobenius_norm eigenvalue',
    'riesz_representation hilbert',
    'eigenvalue decomposition',
  ];

  const tColdGlobal = performance.now();
  const coldHits = await searchLibrary('cayley_hamilton', { limit: 40 });
  const coldGlobalMs = performance.now() - tColdGlobal;

  const warmGlobalTimes: number[] = [];
  let warmGlobalTotalHits = 0;
  for (const q of queries) {
    const t0 = performance.now();
    const hits = await searchLibrary(q, { limit: 40 });
    warmGlobalTimes.push(performance.now() - t0);
    warmGlobalTotalHits += hits.length;
  }

  const targetDoc = 'bench_doc_07';
  const tColdDoc = performance.now();
  const coldDocHits = await searchLibrary('cayley_hamilton', {
    onlyDocHash: targetDoc,
    limit: 40,
  });
  const coldDocMs = performance.now() - tColdDoc;

  const warmDocTimes: number[] = [];
  let warmDocTotalHits = 0;
  for (const q of queries) {
    const t0 = performance.now();
    const hits = await searchLibrary(q, { onlyDocHash: targetDoc, limit: 40 });
    warmDocTimes.push(performance.now() - t0);
    warmDocTotalHits += hits.length;
  }

  return {
    docs: docCount,
    pages: docCount * pagesPerDoc,
    totalTextBytes: totalBytes,
    indexMs: Number(indexMs.toFixed(2)),
    coldGlobalMs: Number(coldGlobalMs.toFixed(3)),
    coldGlobalHits: coldHits.length,
    warmGlobal: summarizeMs(warmGlobalTimes),
    warmGlobalTotalHits,
    coldDocMs: Number(coldDocMs.toFixed(3)),
    coldDocHits: coldDocHits.length,
    warmDoc: summarizeMs(warmDocTimes),
    warmDocTotalHits,
  };
}

// ---------------------------------------------------------------------------
// B2: EPUB On-Demand vs Full-Zip Load (5 MB synthetic EPUB)
// ---------------------------------------------------------------------------

async function benchB2Epub() {
  const entries: { name: string; bytes: Uint8Array; compress?: boolean }[] = [];
  const enc = new TextEncoder();

  entries.push({
    name: 'mimetype',
    bytes: enc.encode('application/epub+zip'),
    compress: false,
  });
  entries.push({
    name: 'META-INF/container.xml',
    bytes: enc.encode(
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
    ),
  });

  const manifestItems: string[] = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
  ];
  const spineRefs: string[] = [];
  const navLis: string[] = [];

  // 20 chapters (~50 KB each = ~1 MB raw text)
  const para =
    '<p>This synthetic academic chapter examines spectral geometry, numerical linear algebra, and cross-platform document rendering pipelines under constrained memory budgets.</p>\n';
  const chapterBody = para.repeat(300);

  for (let c = 0; c < 20; c++) {
    const fname = `ch${String(c + 1).padStart(2, '0')}.xhtml`;
    manifestItems.push(`<item id="ch${c}" href="${fname}" media-type="application/xhtml+xml"/>`);
    spineRefs.push(`<itemref idref="ch${c}"/>`);
    navLis.push(`<li><a href="${fname}">Chapter ${c + 1}</a></li>`);
    const imgTag = c === 0 ? '<img src="images/fig00.png" alt="Figure 0"/>' : '';
    const xhtml = `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${c + 1}</title></head><body><h1>Chapter ${c + 1}</h1>${imgTag}${chapterBody}</body></html>`;
    entries.push({ name: `OEBPS/${fname}`, bytes: enc.encode(xhtml) });
  }

  // 10 incompressible pseudo-random binary images (~480 KB each -> ~4.8 MB compressed)
  let seed = 0x12345678;
  for (let im = 0; im < 10; im++) {
    const fname = `images/fig${String(im).padStart(2, '0')}.png`;
    manifestItems.push(`<item id="img${im}" href="${fname}" media-type="image/png"/>`);
    const buf = new Uint8Array(480 * 1024);
    for (let k = 0; k < buf.length; k++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      buf[k] = (seed >>> 24) & 0xff;
    }
    entries.push({ name: `OEBPS/${fname}`, bytes: buf, compress: false });
  }

  entries.push({
    name: 'OEBPS/nav.xhtml',
    bytes: enc.encode(
      `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>${navLis.join('')}</ol></nav></body></html>`
    ),
  });
  entries.push({
    name: 'OEBPS/content.opf',
    bytes: enc.encode(
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Synthetic 5MB Book</dc:title><dc:creator>Folio Bench</dc:creator><dc:language>en</dc:language></metadata><manifest>${manifestItems.join('')}</manifest><spine>${spineRefs.join('')}</spine></package>`
    ),
  });

  const epubBytes = makeDeflateZipArchive(entries);

  const createdUrls: string[] = [];
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = ((_blob: Blob) => {
    const u = `blob:bench-${createdUrls.length}`;
    createdUrls.push(u);
    return u;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;

  try {
    const loadRuns: number[] = [];
    const ch0Runs: number[] = [];
    let ch1WarmMs = 0;
    let decodedTextLen = 0;

    for (let r = 0; r < 3; r++) {
      const docHash = `bench_epub_${r}`;
      const t0 = performance.now();
      const pkg = await epubEngine.loadPackage(docHash, epubBytes);
      const t1 = performance.now();
      const ch0 = await epubEngine.loadChapterContent(docHash, 0);
      const t2 = performance.now();
      if (r === 0) {
        const t3 = performance.now();
        await epubEngine.loadChapterContent(docHash, 1);
        ch1WarmMs = performance.now() - t3;
        decodedTextLen = ch0.plainText.length;
      }
      if (pkg.spine.length !== 20) throw new Error('Unexpected EPUB spine count');
      loadRuns.push(t1 - t0);
      ch0Runs.push(t2 - t1);
      epubEngine.evictDocument(docHash);
    }

    return {
      epubArchiveBytes: epubBytes.byteLength,
      chapterCount: 20,
      imageCount: 10,
      ch0PlainTextChars: decodedTextLen,
      loadPackage: summarizeMs(loadRuns),
      loadChapter0: summarizeMs(ch0Runs),
      loadChapter1WarmMs: Number(ch1WarmMs.toFixed(3)),
    };
  } finally {
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
}

// ---------------------------------------------------------------------------
// B3: InkCanvas Geometry & Hit-Testing (500 strokes x 60 points)
// ---------------------------------------------------------------------------

function benchB3Ink() {
  const strokes: InkStroke[] = [];
  for (let s = 0; s < 500; s++) {
    const pts: [number, number, number][] = [];
    const bx = ((s % 25) + 0.5) / 26;
    const by = (Math.floor(s / 25) + 0.5) / 21;
    for (let p = 0; p < 60; p++) {
      const t = p / 59;
      pts.push([
        bx + t * 0.032,
        by + Math.sin(t * Math.PI * 3 + s) * 0.012,
        0.4 + 0.4 * Math.sin(t * Math.PI),
      ]);
    }
    strokes.push({
      id: `st_${s}`,
      pageId: 'pdf:0',
      tool: s % 5 === 0 ? 'highlighter' : 'fine',
      color: '#1b1d21',
      size: 2.2,
      opacity: 1,
      multiply: false,
      points: pts,
      createdAt: 1700000000000 + s,
    });
  }

  const tRdp0 = performance.now();
  let simplifiedCount = 0;
  for (const s of strokes) {
    simplifiedCount += simplifyStrokePointsRdp(s.points, 0.0005).length;
  }
  const rdpMs = performance.now() - tRdp0;

  const tSvg0 = performance.now();
  let svgBytes = 0;
  for (const s of strokes) {
    svgBytes += renderStrokeSvgPath(s, 1000, 1294, 65).length;
  }
  const svgBatchMs = performance.now() - tSvg0;

  const tHit0 = performance.now();
  let hits = 0;
  for (let k = 0; k < 1000; k++) {
    const target = strokes[k % strokes.length];
    const pt = target.points[k % 60];
    const nx = k % 2 === 0 ? pt[0] : (k * 0.137) % 1;
    const ny = k % 2 === 0 ? pt[1] : (k * 0.293) % 1;
    for (let i = strokes.length - 1; i >= 0; i--) {
      if (hitTestStrokeNormalized(strokes[i], nx, ny, 0.01)) {
        hits++;
        break;
      }
    }
  }
  const hitTestMs = performance.now() - tHit0;

  // Incremental append simulation: full 501-stroke geometry rebuild vs single new stroke
  const extraStroke: InkStroke = { ...strokes[0], id: 'st_500' };
  const allPlusOne = [...strokes, extraStroke];
  const tFull0 = performance.now();
  for (const s of allPlusOne) {
    renderStrokeSvgPath(s, 1000, 1294, 65);
  }
  const full501RepaintSimMs = performance.now() - tFull0;

  const tInc0 = performance.now();
  renderStrokeSvgPath(extraStroke, 1000, 1294, 65);
  const singleStrokeIncMs = performance.now() - tInc0;

  return {
    strokes: 500,
    pointsPerStroke: 60,
    simplifiedPointsTotal: simplifiedCount,
    rdp500Ms: Number(rdpMs.toFixed(3)),
    svgBatch500Ms: Number(svgBatchMs.toFixed(3)),
    svgPathChars: svgBytes,
    hitTest1000ProbesMs: Number(hitTestMs.toFixed(3)),
    hitMatches: hits,
    full501GeometryMs: Number(full501RepaintSimMs.toFixed(3)),
    singleStrokeGeometryMs: Number(singleStrokeIncMs.toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// B4: Virtual Layout (10,000 pages), Sidecar Delta (500 strokes), ZIP (16 MB)
// ---------------------------------------------------------------------------

function benchB4LayoutDeltaZip() {
  // 10,000-page virtual stack layout + 500 findVisibleWindow calls
  const keys = Array.from({ length: 10_000 }, (_, i) => `pdf:${i}`);
  const tLay0 = performance.now();
  const layout = buildVirtualStackLayout({
    keys,
    defaultAspectRatio: 0.7727,
    pageWidthPx: 820,
    gapPx: 24,
  });
  const layoutBuildMs = performance.now() - tLay0;

  const tWin0 = performance.now();
  let visibleSum = 0;
  for (let i = 0; i < 500; i++) {
    const scrollTop = (layout.trackHeight / 500) * i;
    const win = findVisibleWindow(layout, scrollTop, 900, 24, 2);
    visibleSum += win.endIdx - win.startIdx + 1;
  }
  const visibleWin500Ms = performance.now() - tWin0;

  // Sidecar delta on 500 strokes across 100 pages
  const sidecar: DocumentSidecar = createEmptySidecar('bench_sidecar_hash');
  for (let i = 0; i < 500; i++) {
    sidecar.strokes.push({
      id: `s_${i}`,
      pageId: `pdf:${i % 100}`,
      tool: 'fine',
      color: '#1b1d21',
      size: 2,
      opacity: 1,
      multiply: false,
      points: [
        [0.1, 0.1, 0.5],
        [0.2, 0.2, 0.5],
        [0.3, 0.25, 0.5],
        [0.4, 0.3, 0.5],
      ],
      createdAt: 1700000000000 + i,
    });
  }

  const tPart0 = performance.now();
  const firstPart = partitionSidecarByPage(sidecar);
  const firstDelta = computeSidecarDelta(undefined, firstPart.pages);
  const fullPartitionMs = performance.now() - tPart0;

  // Mutate 1 page (add 1 stroke) and compute incremental delta
  const sidecar2: DocumentSidecar = {
    ...sidecar,
    strokes: [
      ...sidecar.strokes,
      { ...sidecar.strokes[0], id: 's_500', pageId: 'pdf:42' },
    ],
  };
  const tIncPart0 = performance.now();
  const secondPart = partitionSidecarByPage(sidecar2);
  const incDelta = computeSidecarDelta(firstPart.pages, secondPart.pages);
  const incPartitionMs = performance.now() - tIncPart0;

  // 16 MB ZIP build + CRC32 throughput
  const zipEntries = Array.from({ length: 8 }, (_, idx) => {
    const buf = new Uint8Array(2 * 1024 * 1024);
    buf.fill((idx * 37 + 11) & 0xff);
    return { name: `page_${idx + 1}.png`, bytes: buf };
  });
  const tZip0 = performance.now();
  const zipBytes = buildZipArchive(zipEntries);
  const zipMs = performance.now() - tZip0;
  const payloadMb = 16;

  return {
    layoutPages: layout.count,
    layoutBuildMs: Number(layoutBuildMs.toFixed(3)),
    findVisibleWindow500Ms: Number(visibleWin500Ms.toFixed(3)),
    avgMountedPerWindow: Number((visibleSum / 500).toFixed(2)),
    sidecarFullPartitionDeltaMs: Number(fullPartitionMs.toFixed(3)),
    sidecarFullUpserted: firstDelta.upsertedPages.length,
    sidecarIncPartitionDeltaMs: Number(incPartitionMs.toFixed(3)),
    sidecarIncUpserted: incDelta.upsertedPages.length,
    zip16MbMs: Number(zipMs.toFixed(3)),
    zip16MbThroughputMBps: Number(((payloadMb * 1000) / Math.max(0.001, zipMs)).toFixed(1)),
    zipOutBytes: zipBytes.byteLength,
  };
}

// ---------------------------------------------------------------------------
// B5: PDF Security Scanner (4 MB PDF with 20 /FlateDecode /ObjStm streams)
// ---------------------------------------------------------------------------

async function benchB5SecurityScan() {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  parts.push(enc.encode('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));
  parts.push(enc.encode('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
  parts.push(enc.encode('2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n'));
  parts.push(enc.encode('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n'));

  // 20 /FlateDecode /ObjStm streams
  const innerObjText = '100 0 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> ';
  const innerPayload = enc.encode(innerObjText.repeat(24));
  const compressedObjStm = new Uint8Array(zlib.deflateSync(innerPayload));

  let objId = 10;
  for (let s = 0; s < 20; s++) {
    const hdr = enc.encode(
      `${objId} 0 obj\n<< /Type /ObjStm /N 24 /First 120 /Filter /FlateDecode /Length ${compressedObjStm.byteLength} >>\nstream\n`
    );
    const ftr = enc.encode('\nendstream\nendobj\n');
    parts.push(hdr, compressedObjStm, ftr);
    objId++;
  }

  // Pad with clean PDF content streams up to ~4 MB
  const line = enc.encode('BT /F1 12 Tf 72 720 Td (Academic spectral analysis and linear algebra notes.) Tj ET\n');
  const contentBlock = new Uint8Array(line.byteLength * 200);
  for (let k = 0; k < 200; k++) contentBlock.set(line, k * line.byteLength);

  let currentSize = parts.reduce((acc, p) => acc + p.byteLength, 0);
  while (currentSize < 4 * 1024 * 1024 - 256) {
    const hdr = enc.encode(`${objId} 0 obj\n<< /Length ${contentBlock.byteLength} >>\nstream\n`);
    const ftr = enc.encode('\nendstream\nendobj\n');
    parts.push(hdr, contentBlock, ftr);
    currentSize += hdr.byteLength + contentBlock.byteLength + ftr.byteLength;
    objId++;
  }
  parts.push(enc.encode('xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n'));

  const totalLen = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const pdfBytes = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of parts) {
    pdfBytes.set(p, pos);
    pos += p.byteLength;
  }

  const runs: number[] = [];
  let lastReport = null as Awaited<ReturnType<typeof scanPdfBytesSecurityAsync>> | null;
  for (let r = 0; r < 3; r++) {
    const t0 = performance.now();
    lastReport = await scanPdfBytesSecurityAsync(pdfBytes);
    runs.push(performance.now() - t0);
  }

  return {
    pdfBytes: pdfBytes.byteLength,
    objstmCount: 20,
    riskLevel: lastReport?.riskLevel,
    findings: lastReport?.findings.map((f) => f.code) ?? [],
    scanRuns: summarizeMs(runs),
  };
}

// ---------------------------------------------------------------------------
// B6: Build & Bundle Metrics from dist/
// ---------------------------------------------------------------------------

function benchB6BundleMetrics() {
  const repoRoot = path.resolve(import.meta.dir, '../..');
  const assetsDir = path.join(repoRoot, 'dist', 'assets');
  const swPath = path.join(repoRoot, 'dist', 'sw.js');

  if (!fs.existsSync(assetsDir)) {
    return { error: 'dist/assets not found — run `bun run build` first' };
  }

  const files = fs.readdirSync(assetsDir);
  const findAsset = (prefix: string, ext: string) => {
    const match = files.find((f) => f.startsWith(prefix) && f.endsWith(ext));
    if (!match) return null;
    const sizeBytes = fs.statSync(path.join(assetsDir, match)).size;
    return { file: match, bytes: sizeBytes, kb: Number((sizeBytes / 1024).toFixed(2)) };
  };

  let swPrecacheCount = 0;
  let swPrecacheBytes = 0;
  if (fs.existsSync(swPath)) {
    const swText = fs.readFileSync(swPath, 'utf8');
    const urlMatches = swText.match(/url:"([^"]+)"/g) ?? [];
    swPrecacheCount = urlMatches.length;
    for (const um of urlMatches) {
      const rel = um.slice(5, -1);
      const p = path.join(repoRoot, 'dist', rel);
      if (fs.existsSync(p)) swPrecacheBytes += fs.statSync(p).size;
    }
  }

  return {
    indexJs: findAsset('index-', '.js'),
    indexCss: findAsset('index-', '.css'),
    readerWorkspaceJs: findAsset('ReaderWorkspace-', '.js'),
    vendorKatexJs: findAsset('vendor-katex-', '.js'),
    vendorPdfjsJs: findAsset('vendor-pdfjs-', '.js'),
    vendorPdfLibJs: findAsset('vendor-pdf-lib-', '.js'),
    vendorFontkitJs: findAsset('vendor-fontkit-', '.js'),
    swPrecacheEntries: swPrecacheCount,
    swPrecacheKiB: Number((swPrecacheBytes / 1024).toFixed(2)),
  };
}

// ---------------------------------------------------------------------------
// Main Runner
// ---------------------------------------------------------------------------

async function main() {
  const b1 = await benchB1Search();
  const b2 = await benchB2Epub();
  const b3 = benchB3Ink();
  const b4 = benchB4LayoutDeltaZip();
  const b5 = await benchB5SecurityScan();
  const b6 = benchB6BundleMetrics();

  const report = {
    timestampUtc: new Date().toISOString(),
    runtime: `bun ${typeof Bun !== 'undefined' ? Bun.version : 'unknown'}`,
    B1_search: b1,
    B2_epub: b2,
    B3_ink: b3,
    B4_layout_delta_zip: b4,
    B5_security_scan: b5,
    B6_bundle: b6,
  };

  console.log(JSON.stringify(report, null, 2));
}

await main();
