import type { DocumentSidecar, FolioDocumentMeta, IndexedPageText } from '@/types/folio';
import {
  bytesEqual,
  computeDocumentFingerprint,
  computeLegacyDocumentFingerprint,
} from '@/lib/fingerprint';
import {
  isForcedPdfJsForDocument,
  isNativeEngineAvailable,
  PDF_MAX_INDEX_PAGES,
  PDF_MAX_WEB_INDEX_PAGES,
  pdfEngine,
  switchDocumentToPdfJs,
} from '@/lib/pdfEngine';
const loadEpubEngine = () => import('@/lib/epubEngine');
import type { ImportedPdfPayload } from '@/lib/fileBridge';
import { hasOpfsSupport, writeBlobToOpfs } from '@/lib/opfsStore';
import {
  scanDocumentSecurity,
  scanPdfBytesSecurityAsync,
  setCachedSecurityReport,
} from '@/lib/pdfSecurityScan';
import {
  createEmptySidecar,
  deleteDocumentCompletely,
  hasSidecar,
  isTauriRuntime,
  loadAllDocumentMetas,
  loadDocumentBinary,
  loadDocumentMeta,
  loadSidecar,
  saveDocumentBinary,
  saveDocumentMeta,
  saveSearchPages,
  saveSidecar,
} from '@/lib/storage';

export const MAX_IMPORT_PDF_BYTES = 250 * 1024 * 1024;

/**
 * Checks for a `%PDF-` signature within the first 1024 bytes per PDF spec.
 */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 1024) - 5;
  for (let i = 0; i <= limit; i++) {
    if (
      bytes[i] === 0x25 && // '%'
      bytes[i + 1] === 0x50 && // 'P'
      bytes[i + 2] === 0x44 && // 'D'
      bytes[i + 3] === 0x46 && // 'F'
      bytes[i + 4] === 0x2d // '-'
    ) {
      return true;
    }
  }
  return false;
}

export interface LegacyMigrationStorage {
  loadDocumentMeta: (docHash: string) => Promise<FolioDocumentMeta | null>;
  loadDocumentBinary: (docHash: string) => Promise<Uint8Array | null>;
  hasSidecar: (docHash: string) => Promise<boolean>;
  loadSidecar: (docHash: string) => Promise<DocumentSidecar>;
  saveDocumentBinary: (docHash: string, bytes: Uint8Array) => Promise<void>;
  saveSidecar: (sidecar: DocumentSidecar) => Promise<void>;
  saveDocumentMeta: (meta: FolioDocumentMeta) => Promise<void>;
  deleteDocumentCompletely: (docHash: string) => Promise<void>;
}

/**
 * Migrates an existing document/sidecar stored under a legacy 64 KB prefix hash
 * to a full-file SHA-256 fingerprint ONLY when stored bytes match byte-for-byte.
 */
export async function tryMigrateLegacyDocumentRecords(
  fullHash: string,
  legacyHash: string,
  bytes: Uint8Array,
  deferBinaryWrite: boolean,
  storage: LegacyMigrationStorage
): Promise<FolioDocumentMeta | null> {
  if (!legacyHash || legacyHash === fullHash) return null;
  const [legacyMeta, legacyBinary] = await Promise.all([
    storage.loadDocumentMeta(legacyHash),
    storage.loadDocumentBinary(legacyHash),
  ]);
  if (!legacyMeta || !legacyBinary || !bytesEqual(legacyBinary, bytes)) {
    return null;
  }

  const migratedMeta: FolioDocumentMeta = {
    ...legacyMeta,
    docHash: fullHash,
    lastOpenedAt: Date.now(),
  };

  const legacyHasSidecar = await storage.hasSidecar(legacyHash);
  if (legacyHasSidecar) {
    const legacySidecar = await storage.loadSidecar(legacyHash);
    await storage.saveSidecar({
      ...legacySidecar,
      docHash: fullHash,
      updatedAt: Date.now(),
    });
  }

  if (deferBinaryWrite) {
    void storage.saveDocumentBinary(fullHash, bytes).catch(() => {});
  } else {
    await storage.saveDocumentBinary(fullHash, bytes);
  }
  await storage.saveDocumentMeta(migratedMeta);
  await storage.deleteDocumentCompletely(legacyHash).catch(() => {});
  return migratedMeta;
}

async function buildCs204SamplePdf(): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const pdfDoc = await PDFDocument.create();
  const sans = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const sansBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const mono = await pdfDoc.embedFont(StandardFonts.Courier);
  const serif = await pdfDoc.embedFont(StandardFonts.TimesRoman);

  const ink = rgb(0.12, 0.11, 0.1);
  const muted = rgb(0.43, 0.41, 0.38);
  const accent = rgb(0.17, 0.36, 0.31);
  const ruleColor = rgb(0.82, 0.8, 0.76);
  const boxFill = rgb(0.97, 0.96, 0.93);

  // Page 1 — Landscape Lecture 05 Slide
  const p1 = pdfDoc.addPage([792, 612]);
  p1.drawRectangle({ x: 0, y: 556, width: 792, height: 56, color: accent });
  p1.drawText('CS204 · ALGORITHMS & LINEAR SYSTEMS', {
    x: 48,
    y: 580,
    size: 11,
    font: sansBold,
    color: rgb(0.92, 0.95, 0.93),
  });
  p1.drawText('Lecture 05: Dynamic Programming &', {
    x: 48,
    y: 504,
    size: 24,
    font: sansBold,
    color: ink,
  });
  p1.drawText('Eigenvalue Decompositions', {
    x: 48,
    y: 474,
    size: 24,
    font: sansBold,
    color: ink,
  });
  p1.drawText(
    'Optimal substructure decomposes a multi-stage decision into overlapping subproblems.',
    { x: 48, y: 444, size: 13, font: sans, color: muted }
  );

  p1.drawRectangle({
    x: 48,
    y: 342,
    width: 696,
    height: 84,
    color: boxFill,
    borderColor: ruleColor,
    borderWidth: 1,
  });
  p1.drawText('BELLMAN OPTIMALITY RECURRENCE (0/1 KNAPSACK)', {
    x: 64,
    y: 402,
    size: 10,
    font: sansBold,
    color: accent,
  });
  p1.drawText('OPT(i, w) = max( OPT(i - 1, w),  OPT(i - 1, w - weight) + value )', {
    x: 64,
    y: 370,
    size: 16,
    font: serif,
    color: ink,
  });

  const bullets = [
    '1. Identify state variables (i items considered, w remaining capacity).',
    '2. Define base cases: OPT(0, w) = 0 for all w >= 0.',
    '3. Memoize top-down or tabulate bottom-up in O(nW) time.',
    '4. Backtrack parent pointers to recover the optimal subset.',
  ];
  bullets.forEach((b, idx) => {
    p1.drawText(b, { x: 52, y: 298 - idx * 34, size: 13, font: sans, color: ink });
  });
  p1.drawText('Slide 1 / 4  ·  Spring Term Study Deck', {
    x: 48,
    y: 36,
    size: 10,
    font: sans,
    color: muted,
  });

  // Page 2 — Homework 03 Worksheet (with printed answer lines for baseline snapping & MCQ)
  const p2 = pdfDoc.addPage([792, 612]);
  p2.drawText('CS204 · HOMEWORK 03 WORKSHEET', {
    x: 48,
    y: 562,
    size: 11,
    font: sansBold,
    color: accent,
  });
  p2.drawLine({
    start: { x: 48, y: 548 },
    end: { x: 744, y: 548 },
    thickness: 1,
    color: ruleColor,
  });

  p2.drawText('Problem 1. Find the eigenvalues of matrix A = [ [2, 1], [2, 1] ]:', {
    x: 48,
    y: 504,
    size: 15,
    font: serif,
    color: ink,
  });
  p2.drawText('Characteristic polynomial:', { x: 48, y: 454, size: 13, font: sans, color: muted });
  p2.drawLine({
    start: { x: 215, y: 448 },
    end: { x: 710, y: 448 },
    thickness: 0.9,
    color: ink,
  });
  p2.drawText('Eigenvalues:', { x: 48, y: 400, size: 13, font: sans, color: muted });
  p2.drawLine({
    start: { x: 140, y: 394 },
    end: { x: 710, y: 394 },
    thickness: 0.9,
    color: ink,
  });
  p2.drawLine({
    start: { x: 48, y: 344 },
    end: { x: 710, y: 344 },
    thickness: 0.9,
    color: ruleColor,
  });

  p2.drawText('Problem 2. Multiple Choice — Select the largest eigenvalue of A:', {
    x: 48,
    y: 278,
    size: 15,
    font: serif,
    color: ink,
  });
  p2.drawText('(a)  lambda = 2', { x: 64, y: 234, size: 14, font: serif, color: ink });
  p2.drawText('(b)  lambda = 3', { x: 64, y: 198, size: 14, font: serif, color: ink });
  p2.drawText('(c)  lambda = 4', { x: 340, y: 234, size: 14, font: serif, color: ink });
  p2.drawText('(d)  None of the above', { x: 340, y: 198, size: 14, font: serif, color: ink });
  p2.drawText('Note: Show work on a solution page or in the right-hand scratchpad.', {
    x: 48,
    y: 96,
    size: 11,
    font: sans,
    color: muted,
  });

  // Page 3 — Theorem Sheet (for Formula Peek)
  const p3 = pdfDoc.addPage([792, 612]);
  p3.drawText('REFERENCE THEOREMS & MATRIX IDENTITIES', {
    x: 48,
    y: 558,
    size: 12,
    font: sansBold,
    color: accent,
  });
  p3.drawRectangle({
    x: 48,
    y: 380,
    width: 696,
    height: 150,
    color: boxFill,
    borderColor: ruleColor,
    borderWidth: 1,
  });
  p3.drawText('Theorem 1 (Spectral Decomposition).', {
    x: 68,
    y: 500,
    size: 14,
    font: sansBold,
    color: ink,
  });
  p3.drawText('Every real symmetric matrix A = A^T is orthogonally diagonalizable:', {
    x: 68,
    y: 472,
    size: 13,
    font: sans,
    color: ink,
  });
  p3.drawText('A = Q * Lambda * Q^T,   trace(A) = sum(lambda_i),   det(A) = prod(lambda_i)', {
    x: 68,
    y: 432,
    size: 14,
    font: mono,
    color: accent,
  });
  p3.drawText('Theorem 2 (Master Recurrence).', {
    x: 48,
    y: 326,
    size: 14,
    font: sansBold,
    color: ink,
  });
  p3.drawText(
    'For T(n) = a T(n/b) + f(n) with a >= 1, b > 1, compare f(n) against n^(log_b a).',
    { x: 48, y: 296, size: 13, font: sans, color: ink }
  );

  // Page 4 — Practice Set
  const p4 = pdfDoc.addPage([792, 612]);
  p4.drawText('PRACTICE SET · SHORTEST PATHS & MEMOIZATION', {
    x: 48,
    y: 558,
    size: 12,
    font: sansBold,
    color: accent,
  });
  p4.drawText(
    'Exercise 3: Given a weighted DAG G = (V, E), write the topological DP relaxation step:',
    { x: 48, y: 506, size: 14, font: sans, color: ink }
  );
  for (let i = 0; i < 6; i++) {
    p4.drawLine({
      start: { x: 48, y: 446 - i * 48 },
      end: { x: 744, y: 446 - i * 48 },
      thickness: 0.7,
      color: ruleColor,
    });
  }

  return await pdfDoc.save();
}

async function buildBookSamplePdf(): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const pdfDoc = await PDFDocument.create();
  const serif = await pdfDoc.embedFont(StandardFonts.TimesRoman);
  const serifBold = await pdfDoc.embedFont(StandardFonts.TimesRomanBold);
  const serifItalic = await pdfDoc.embedFont(StandardFonts.TimesRomanItalic);
  const sans = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const ink = rgb(0.12, 0.11, 0.1);
  const muted = rgb(0.45, 0.42, 0.39);
  const accent = rgb(0.17, 0.36, 0.31);

  // Page 1 — Portrait Title Page (504 x 720)
  const p1 = pdfDoc.addPage([504, 720]);
  p1.drawText('CHAPTER IV', { x: 64, y: 540, size: 11, font: sans, color: accent });
  p1.drawText('On Warm Paper &', { x: 64, y: 492, size: 30, font: serifBold, color: ink });
  p1.drawText('Quiet Typographic Space', {
    x: 64,
    y: 454,
    size: 30,
    font: serifBold,
    color: ink,
  });
  p1.drawLine({
    start: { x: 64, y: 430 },
    end: { x: 180, y: 430 },
    thickness: 1.5,
    color: accent,
  });
  p1.drawText(
    'Notes on legibility, unhurried margins, and tactile stationery for deep reading.',
    { x: 64, y: 396, size: 13, font: serifItalic, color: muted, maxWidth: 360 }
  );
  p1.drawText('FOLIO ARCHIVAL EDITION', { x: 64, y: 84, size: 9, font: sans, color: muted });

  const chapters: { heading: string; paragraphs: string[] }[] = [
    {
      heading: 'I. The Geometry of Calm Reading',
      paragraphs: [
        'Good typography invites the eye without announcing itself. When line lengths rest between fifty-five and seventy characters and outer margins remain generous, the reader settles into a steady cadence across long chapters.',
        'Harsh digital interfaces interrupt that cadence with neon accents, dense icon bars, and stark white glare. By softening the paper surface toward warm archival cream and letting chrome recede on scroll, attention stays anchored to the argument on the page.',
        'Even technical monographs benefit from quiet spacing. When equations and prose breathe inside balanced proportions, working through a proof feels less like parsing a spreadsheet and more like reading at a timber desk.',
      ],
    },
    {
      heading: 'II. Paper Grain & Low-Glare Contrast',
      paragraphs: [
        'Traditional Japanese washi and cotton book paper diffuse ambient light gently instead of firing pure blue-white luminance at the retina. Subtle warmth reduces eye fatigue during late-evening study sessions.',
        'At night, inverting luminance while preserving natural color relationships keeps diagrams intelligible without blinding contrast. Meanwhile, e-ink grayscale strips distraction down to crisp letterforms and ink weight.',
        'The goal of an optical filter is never novelty; it is sustained comfort across three hours of uninterrupted seminar reading.',
      ],
    },
    {
      heading: 'III. Marginalia as Dialogue',
      paragraphs: [
        'A textbook is rarely finished on the first pass. Underlining a key theorem in warm amber or flagging an open question in vermilion coral leaves breadcrumbs for future review.',
        'Unlike destructive edits, non-destructive marginalia preserve the integrity of the underlying edition while building a personal index of insights, counterexamples, and cross-references.',
        'When paired with an engineering dot-grid scratchpad just an arm-reach away, reading shifts effortlessly from passive absorption into active synthesis.',
      ],
    },
    {
      heading: 'IV. Rhythm Across Facing Pages',
      paragraphs: [
        'Double-page spreads restore the physical symmetry of an open codex. Seeing the conclusion of a proof on the verso while inspecting its corollary on the recto strengthens spatial memory.',
        'Readers remember where a claim lived on the page—upper left, beside a pencil sketch—long after the exact wording fades. Spatial continuity is one of print craft’s quietest superpowers.',
      ],
    },
    {
      heading: 'V. Closing Reflections',
      paragraphs: [
        'Tools should feel transparent in the hand: a reliable fountain pen, clean ruled stationery, and a desk free of visual noise. Everything else stays politely out of the way until called.',
      ],
    },
  ];

  chapters.forEach((sec, idx) => {
    const page = pdfDoc.addPage([504, 720]);
    page.drawText(`ON WARM PAPER · CHAPTER IV`, {
      x: 64,
      y: 668,
      size: 8.5,
      font: sans,
      color: muted,
    });
    page.drawText(sec.heading, {
      x: 64,
      y: 616,
      size: 18,
      font: serifBold,
      color: ink,
    });

    let y = 574;
    for (const para of sec.paragraphs) {
      // Simple word wrap for 504pt page width (max ~372pt line)
      const words = para.split(' ');
      let line = '';
      for (const w of words) {
        const test = line ? `${line} ${w}` : w;
        const width = serif.widthOfTextAtSize(test, 12.5);
        if (width > 372) {
          page.drawText(line, { x: 64, y, size: 12.5, font: serif, color: ink });
          y -= 20;
          line = w;
        } else {
          line = test;
        }
      }
      if (line) {
        page.drawText(line, { x: 64, y, size: 12.5, font: serif, color: ink });
        y -= 20;
      }
      y -= 14;
    }

    page.drawText(`${idx + 2}`, { x: 248, y: 42, size: 10, font: sans, color: muted });
  });

  return await pdfDoc.save();
}

function formatSearchableTitle(meta: FolioDocumentMeta): string {
  return meta.fileName && meta.fileName.toLowerCase() !== `${meta.title.toLowerCase()}.pdf`
    ? `${meta.title} (${meta.fileName})`
    : `${meta.title} ${meta.fileName}`;
}

function cleanPdfTitle(fileName: string, overrideTitle?: string): string {
  return (
    (overrideTitle ??
      fileName
        .replace(/\.(pdf|epub)$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim()) ||
    'Untitled Document'
  );
}

async function indexEpubChaptersBackground(
  docHash: string,
  meta: FolioDocumentMeta,
  spineCount: number
): Promise<void> {
  const { epubEngine } = await loadEpubEngine();
  const searchableTitle = formatSearchableTitle(meta);
  if (isTauriRuntime()) {
    const handled = await epubEngine.indexSearchNative(docHash, searchableTitle);
    if (handled !== null) return;
  }
  const indexed: IndexedPageText[] = [];
  for (let i = 0; i < Math.min(spineCount, 500); i++) {
    try {
      const body = await epubEngine.extractChapterPlainText(docHash, i);
      if (body) {
        indexed.push({
          docHash,
          title: meta.title,
          collection: meta.collection,
          pageNum: i + 1,
          body,
        });
      }
    } catch {
      // Skip unreadable chapter during background indexing
    }
  }
  if (indexed.length > 0) {
    await saveSearchPages(docHash, searchableTitle, indexed, { replaceExisting: true });
  }
}

async function indexDocumentSearchPages(
  docHash: string,
  meta: FolioDocumentMeta
): Promise<void> {
  const searchableTitle = formatSearchableTitle(meta);
  if (pdfEngine.indexDocumentSearchNative) {
    const handled = await pdfEngine.indexDocumentSearchNative(
      docHash,
      searchableTitle,
      isTauriRuntime() ? Math.max(1, meta.pageCount) : PDF_MAX_INDEX_PAGES
    );
    if (handled) return;
  }
  const extracted = await pdfEngine.extractAllPagesText(docHash);
  const indexed: IndexedPageText[] = extracted.map((p) => ({
    docHash,
    title: meta.title,
    collection: meta.collection,
    pageNum: p.pageNum,
    body: p.body,
  }));
  await saveSearchPages(docHash, searchableTitle, indexed, { replaceExisting: true });
}

async function indexDocumentSearchPagesCooperative(
  docHash: string,
  meta: FolioDocumentMeta,
  totalPages: number
): Promise<void> {
  const searchableTitle = formatSearchableTitle(meta);
  const maxPages = isTauriRuntime()
    ? totalPages
    : Math.min(totalPages, PDF_MAX_WEB_INDEX_PAGES);
  if (pdfEngine.indexDocumentSearchNative) {
    const handled = await pdfEngine.indexDocumentSearchNative(
      docHash,
      searchableTitle,
      maxPages
    );
    if (handled) return;
  }
  const phase1End = Math.min(250, maxPages);

  const runBatch = async (start: number, end: number, delayMs: number): Promise<boolean> => {
    if (!pdfEngine.hasLoadedDocument(docHash)) return false;
    const extracted = await pdfEngine.extractPagesTextRange(docHash, start, end);
    if (!pdfEngine.hasLoadedDocument(docHash)) return false;
    if (extracted.length > 0) {
      const indexed: IndexedPageText[] = extracted.map((p) => ({
        docHash,
        title: meta.title,
        collection: meta.collection,
        pageNum: p.pageNum,
        body: p.body,
      }));
      await saveSearchPages(docHash, searchableTitle, indexed, {
        replaceExisting: start === 1,
      });
    }
    if (end < maxPages) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    return true;
  };

  for (let p = 1; p <= phase1End; p += 15) {
    if (!(await runBatch(p, Math.min(phase1End, p + 14), 40))) return;
  }

  for (let p = phase1End + 1; p <= maxPages; p += 20) {
    if (!(await runBatch(p, Math.min(maxPages, p + 19), 120))) return;
  }
}

export async function importPdfBytes(
  bytes: Uint8Array,
  opts: {
    fileName: string;
    title?: string;
    collection?: string;
    isSample?: boolean;
    initialPage?: number;
    deferIndexing?: boolean;
    onMetaUpdated?: (meta: FolioDocumentMeta) => void;
    onMigrated?: (oldDocHash: string, migratedMeta: FolioDocumentMeta) => void;
  }
): Promise<FolioDocumentMeta> {
  if (!bytes || bytes.byteLength === 0) {
    throw new Error('Cannot import an empty PDF file (0 bytes).');
  }
  if (bytes.byteLength > MAX_IMPORT_PDF_BYTES) {
    throw new Error(
      `PDF exceeds the maximum supported size (${Math.round(MAX_IMPORT_PDF_BYTES / (1024 * 1024))} MB).`
    );
  }
  const { isZipEpubBytes, scanEpubBytesSecurityAsync } = await loadEpubEngine();
  const isEpub = /\.epub$/i.test(opts.fileName) || isZipEpubBytes(bytes);

  if (!isEpub && !hasPdfHeader(bytes)) {
    throw new Error('Invalid document file (missing %PDF- or EPUB signature).');
  }

  const docHash = await computeDocumentFingerprint(bytes);

  // Fast path: if this exact document is already stored locally, skip re-writing,
  // re-thumbnailing, and re-indexing so opening from File Explorer is instant.
  const [existingMeta, existingBinary] = await Promise.all([
    loadDocumentMeta(docHash),
    loadDocumentBinary(docHash),
  ]);
  if (existingMeta && existingBinary && existingBinary.byteLength > 0) {
    if (isTauriRuntime()) {
      await saveDocumentBinary(docHash, existingBinary);
    }
    const touched: FolioDocumentMeta = {
      ...existingMeta,
      lastOpenedAt: Date.now(),
    };
    void saveDocumentMeta(touched);
    return touched;
  }

  if (isEpub) {
    const persistEpub = () => {
      if (!isTauriRuntime() && hasOpfsSupport() && bytes.byteLength > 16 * 1024 * 1024) {
        const copy = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        ) as ArrayBuffer;
        return writeBlobToOpfs(docHash, new Blob([copy]), 'epub').then(() => undefined);
      }
      return saveDocumentBinary(docHash, bytes);
    };

    const epubReport = await scanEpubBytesSecurityAsync(bytes);
    setCachedSecurityReport(docHash, epubReport);
    await persistEpub();

    if (epubReport.riskLevel === 'high') {
      const quarantinedMeta: FolioDocumentMeta = {
        docHash,
        format: 'epub',
        title: cleanPdfTitle(opts.fileName, opts.title),
        fileName: opts.fileName || 'Book.epub',
        collection: opts.collection ?? 'Books',
        pageCount: 0,
        aspectRatio: 0.67,
        fileSize: bytes.byteLength,
        lastOpenedAt: Date.now(),
        addedAt: Date.now(),
        currentPage: 1,
        progress: 0,
      };
      await saveDocumentMeta(quarantinedMeta);
      if (!(await hasSidecar(docHash))) {
        await saveSidecar(createEmptySidecar(docHash));
      }
      return quarantinedMeta;
    }

    const { epubEngine } = await loadEpubEngine();
    const pkg = await epubEngine.loadPackage(docHash, bytes);
    const meta: FolioDocumentMeta = {
      docHash,
      format: 'epub',
      title: opts.title?.trim() || pkg.title || cleanPdfTitle(opts.fileName),
      author: pkg.author || undefined,
      fileName: opts.fileName || 'Book.epub',
      collection: opts.collection ?? 'Books',
      pageCount: Math.max(1, pkg.spine.length),
      aspectRatio: 0.67,
      fileSize: bytes.byteLength,
      lastOpenedAt: Date.now(),
      addedAt: Date.now(),
      currentPage: 1,
      progress: Number((1 / Math.max(1, pkg.spine.length)).toFixed(2)),
    };
    await saveDocumentMeta(meta);
    if (!(await hasSidecar(docHash))) {
      await saveSidecar(createEmptySidecar(docHash));
    }

    void (async () => {
      try {
        const thumb = await epubEngine.renderCoverThumbnail(docHash, 220);
        if (thumb) {
          const updated: FolioDocumentMeta = { ...meta, thumbnailDataUrl: thumb };
          await saveDocumentMeta(updated);
          opts.onMetaUpdated?.(updated);
        }
      } catch {
        // Non-fatal cover extraction error
      }
      try {
        await indexEpubChaptersBackground(docHash, meta, pkg.spine.length);
      } catch {
        // Non-fatal chapter indexing error
      }
    })();

    return meta;
  }

  // Upgrade path: if previously opened under a 64 KB prefix hash with identical bytes,
  // preserve its annotations/sidecar under the collision-resistant full SHA-256 hash.
  const legacyHash = await computeLegacyDocumentFingerprint(bytes);
  const migratedMeta = await tryMigrateLegacyDocumentRecords(
    docHash,
    legacyHash,
    bytes,
    Boolean(opts.deferIndexing),
    {
      loadDocumentMeta,
      loadDocumentBinary,
      hasSidecar,
      loadSidecar,
      saveDocumentBinary,
      saveSidecar,
      saveDocumentMeta,
      deleteDocumentCompletely,
    }
  );
  if (migratedMeta) {
    opts.onMigrated?.(legacyHash, migratedMeta);
    void (async () => {
      try {
        const useNative = await isNativeEngineAvailable();
        await pdfEngine.loadDocument(docHash, useNative ? undefined : bytes);
        await indexDocumentSearchPages(docHash, migratedMeta);
      } catch {
        // Non-fatal background re-index
      }
    })();
    return migratedMeta;
  }

  const persistBinary = () => {
    if (!isTauriRuntime() && hasOpfsSupport() && bytes.byteLength > 16 * 1024 * 1024) {
      const copy = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      ) as ArrayBuffer;
      return writeBlobToOpfs(docHash, new Blob([copy]), 'pdf').then(() => undefined);
    }
    return saveDocumentBinary(docHash, bytes);
  };

  // Pre-parse security gate: scan untrusted bytes BEFORE handing them to PDFium / PDF.js
  if (!opts.isSample) {
    const securityReport = await scanPdfBytesSecurityAsync(bytes);
    setCachedSecurityReport(docHash, securityReport);
    if (securityReport.riskLevel === 'high') {
      await persistBinary();
      const cleanTitle = cleanPdfTitle(opts.fileName, opts.title);
      const quarantinedMeta: FolioDocumentMeta = {
        docHash,
        title: cleanTitle,
        fileName: opts.fileName || 'Untitled.pdf',
        collection: opts.collection ?? 'Books',
        pageCount: 0,
        aspectRatio: 0.77,
        fileSize: bytes.byteLength,
        lastOpenedAt: Date.now(),
        addedAt: Date.now(),
        currentPage: opts.initialPage ?? 1,
        progress: 0,
        thumbnailDataUrl: undefined,
        isSample: false,
      };
      await saveDocumentMeta(quarantinedMeta);
      if (!(await hasSidecar(docHash))) {
        const emptySidecar = createEmptySidecar(docHash);
        if (opts.initialPage) emptySidecar.currentPage = opts.initialPage;
        await saveSidecar(emptySidecar);
      }
      return quarantinedMeta;
    }
  }

  const useNative = isTauriRuntime() && (await isNativeEngineAvailable());
  let doc: { numPages: number } | null = null;
  let alreadyPersisted = false;

  if (useNative) {
    // Persist first so PDFium opens straight from disk without booting PDF.js
    await persistBinary();
    alreadyPersisted = true;
    try {
      doc = await pdfEngine.loadDocument(docHash);
      if (!doc || doc.numPages < 1) {
        throw new Error('PDF contains zero readable pages.');
      }
    } catch (nativeErr) {
      // Fall back transparently to PDF.js if native PDFium fails on this device or PDF
      pdfEngine.evictDocument(docHash);
      switchDocumentToPdfJs(docHash);
      try {
        doc = await pdfEngine.loadDocument(docHash, bytes);
        if (!doc || doc.numPages < 1) {
          throw new Error('PDF contains zero readable pages.');
        }
      } catch {
        pdfEngine.evictDocument(docHash);
        await deleteDocumentCompletely(docHash).catch(() => {});
        throw nativeErr;
      }
    }
  } else {
    // Validate PDF structure BEFORE writing to persistent storage so corrupt files don't pollute IndexedDB
    doc = await pdfEngine.loadDocument(docHash, bytes);
    if (!doc || doc.numPages < 1) {
      pdfEngine.evictDocument(docHash);
      throw new Error('PDF contains zero readable pages.');
    }
  }

  if (!alreadyPersisted) {
    if (opts.deferIndexing) {
      // Persist in background while page 1 paints immediately from pdfEngine's in-memory cache.
      void persistBinary().catch(() => {});
    } else {
      await persistBinary();
    }
  }
  const firstPage = await pdfEngine.getPageMeta(docHash, 1);

  const cleanTitle = cleanPdfTitle(opts.fileName, opts.title);

  const meta: FolioDocumentMeta = {
    docHash,
    title: cleanTitle,
    fileName: opts.fileName || 'Untitled.pdf',
    collection: opts.collection ?? (firstPage.aspectRatio > 1.15 ? 'Lectures' : 'Books'),
    pageCount: doc.numPages,
    aspectRatio: firstPage.aspectRatio,
    fileSize: bytes.byteLength,
    lastOpenedAt: Date.now(),
    addedAt: Date.now(),
    currentPage: opts.initialPage ?? 1,
    progress: Number(((opts.initialPage ?? 1) / Math.max(1, doc.numPages)).toFixed(2)),
    thumbnailDataUrl: undefined,
    isSample: opts.isSample,
  };

  if (!opts.deferIndexing) {
    meta.thumbnailDataUrl = await pdfEngine.renderThumbnail(docHash, 1, 180);
  }

  await saveDocumentMeta(meta);

  // Never overwrite existing annotations if the user re-imports the same PDF
  if (!(await hasSidecar(docHash))) {
    const emptySidecar = createEmptySidecar(docHash);
    if (opts.initialPage) emptySidecar.currentPage = opts.initialPage;
    await saveSidecar(emptySidecar);
  }

  if (opts.deferIndexing) {
    // Generate thumbnail & cooperative chunked FTS index in background
    void (async () => {
      try {
        const thumb = await pdfEngine.renderThumbnail(docHash, 1, 180);
        if (thumb) {
          const updated: FolioDocumentMeta = { ...meta, thumbnailDataUrl: thumb };
          await saveDocumentMeta(updated);
          opts.onMetaUpdated?.(updated);
        }
      } catch {
        // Non-fatal background thumbnail error
      }
      try {
        await indexDocumentSearchPagesCooperative(docHash, meta, doc.numPages);
      } catch {
        // Non-fatal background search indexing error
      }
    })();
  } else {
    await indexDocumentSearchPages(docHash, meta);
  }

  return meta;
}

export async function importDiskPdfRecord(opts: {
  docHash: string;
  byteLength: number;
  fileName: string;
  title?: string;
  collection?: string;
  deferIndexing?: boolean;
  onMetaUpdated?: (meta: FolioDocumentMeta) => void;
}): Promise<FolioDocumentMeta> {
  const existingMeta = await loadDocumentMeta(opts.docHash);
  if (existingMeta) {
    const touched: FolioDocumentMeta = {
      ...existingMeta,
      lastOpenedAt: Date.now(),
    };
    void saveDocumentMeta(touched);
    return touched;
  }

  // Pre-parse security gate: scan on-disk document BEFORE PDFium / PDF.js / EPUB parser runs
  const securityReport = await scanDocumentSecurity(opts.docHash);
  const isEpub =
    /\.epub$/i.test(opts.fileName) || securityReport?.pdfVersion === 'EPUB';
  if (securityReport && securityReport.riskLevel === 'high') {
    const cleanTitle = cleanPdfTitle(opts.fileName, opts.title);
    const quarantinedMeta: FolioDocumentMeta = {
      docHash: opts.docHash,
      format: isEpub ? 'epub' : 'pdf',
      title: cleanTitle,
      fileName: opts.fileName || (isEpub ? 'Book.epub' : 'Untitled.pdf'),
      collection: opts.collection ?? 'Books',
      pageCount: 0,
      aspectRatio: isEpub ? 0.67 : 0.77,
      fileSize: opts.byteLength,
      lastOpenedAt: Date.now(),
      addedAt: Date.now(),
      currentPage: 1,
      progress: 0,
      thumbnailDataUrl: undefined,
    };
    await saveDocumentMeta(quarantinedMeta);
    if (!(await hasSidecar(opts.docHash))) {
      await saveSidecar(createEmptySidecar(opts.docHash));
    }
    return quarantinedMeta;
  }

  if (isEpub) {
    const { epubEngine } = await loadEpubEngine();
    const pkg = await epubEngine.loadPackage(opts.docHash);
    const meta: FolioDocumentMeta = {
      docHash: opts.docHash,
      format: 'epub',
      title: opts.title?.trim() || pkg.title || cleanPdfTitle(opts.fileName),
      author: pkg.author || undefined,
      fileName: opts.fileName || 'Book.epub',
      collection: opts.collection ?? 'Books',
      pageCount: Math.max(1, pkg.spine.length),
      aspectRatio: 0.67,
      fileSize: opts.byteLength,
      lastOpenedAt: Date.now(),
      addedAt: Date.now(),
      currentPage: 1,
      progress: Number((1 / Math.max(1, pkg.spine.length)).toFixed(2)),
    };
    await saveDocumentMeta(meta);
    if (!(await hasSidecar(opts.docHash))) {
      await saveSidecar(createEmptySidecar(opts.docHash));
    }

    void (async () => {
      try {
        const thumb = await epubEngine.renderCoverThumbnail(opts.docHash, 220);
        if (thumb) {
          const updated: FolioDocumentMeta = { ...meta, thumbnailDataUrl: thumb };
          await saveDocumentMeta(updated);
          opts.onMetaUpdated?.(updated);
        }
      } catch {
        // Non-fatal cover extraction error
      }
      try {
        await indexEpubChaptersBackground(opts.docHash, meta, pkg.spine.length);
      } catch {
        // Non-fatal chapter indexing error
      }
    })();

    return meta;
  }

  const doc = await pdfEngine
    .loadDocument(opts.docHash, undefined, opts.byteLength)
    .catch(async (err) => {
      if (isTauriRuntime() && !isForcedPdfJsForDocument(opts.docHash)) {
        switchDocumentToPdfJs(opts.docHash);
        return await pdfEngine.loadDocument(opts.docHash, undefined, opts.byteLength);
      }
      throw err;
    });
  if (!doc || doc.numPages < 1) {
    pdfEngine.evictDocument(opts.docHash);
    throw new Error('PDF contains zero readable pages.');
  }

  const firstPage = await pdfEngine.getPageMeta(opts.docHash, 1);
  const cleanTitle = cleanPdfTitle(opts.fileName, opts.title);
  const meta: FolioDocumentMeta = {
    docHash: opts.docHash,
    title: cleanTitle,
    fileName: opts.fileName || 'Untitled.pdf',
    collection: opts.collection ?? (firstPage.aspectRatio > 1.15 ? 'Lectures' : 'Books'),
    pageCount: doc.numPages,
    aspectRatio: firstPage.aspectRatio,
    fileSize: opts.byteLength,
    lastOpenedAt: Date.now(),
    addedAt: Date.now(),
    currentPage: 1,
    progress: Number((1 / Math.max(1, doc.numPages)).toFixed(2)),
    thumbnailDataUrl: undefined,
  };

  await saveDocumentMeta(meta);
  if (!(await hasSidecar(opts.docHash))) {
    await saveSidecar(createEmptySidecar(opts.docHash));
  }

  if (opts.deferIndexing ?? true) {
    void (async () => {
      try {
        const thumb = await pdfEngine.renderThumbnail(opts.docHash, 1, 180);
        if (thumb) {
          const updated: FolioDocumentMeta = { ...meta, thumbnailDataUrl: thumb };
          await saveDocumentMeta(updated);
          opts.onMetaUpdated?.(updated);
        }
      } catch {
        // Non-fatal background thumbnail error
      }
      try {
        await indexDocumentSearchPagesCooperative(opts.docHash, meta, doc.numPages);
      } catch {
        // Non-fatal background search indexing error
      }
    })();
  } else {
    meta.thumbnailDataUrl = await pdfEngine.renderThumbnail(opts.docHash, 1, 180);
    await saveDocumentMeta(meta);
    await indexDocumentSearchPagesCooperative(opts.docHash, meta, doc.numPages);
  }

  return meta;
}

export async function importPdfPayload(
  payload: ImportedPdfPayload,
  opts?: {
    collection?: string;
    deferIndexing?: boolean;
    onMetaUpdated?: (meta: FolioDocumentMeta) => void;
    onMigrated?: (oldDocHash: string, migratedMeta: FolioDocumentMeta) => void;
  }
): Promise<FolioDocumentMeta> {
  if (payload.kind === 'error') {
    throw new Error(payload.message);
  }
  if (payload.kind === 'disk') {
    return await importDiskPdfRecord({
      docHash: payload.docHash,
      byteLength: payload.byteLength,
      fileName: payload.fileName,
      collection: opts?.collection,
      deferIndexing: opts?.deferIndexing ?? true,
      onMetaUpdated: opts?.onMetaUpdated,
    });
  }
  return await importPdfBytes(payload.bytes, {
    fileName: payload.fileName,
    collection: opts?.collection,
    deferIndexing: opts?.deferIndexing ?? true,
    onMetaUpdated: opts?.onMetaUpdated,
    onMigrated: opts?.onMigrated,
  });
}

export async function ensureSampleLibrary(): Promise<FolioDocumentMeta[]> {
  const existing = await loadAllDocumentMetas();
  if (existing.length > 0) return existing;

  const [csBytes, bookBytes] = await Promise.all([
    buildCs204SamplePdf(),
    buildBookSamplePdf(),
  ]);

  const bookMeta = await importPdfBytes(bookBytes, {
    fileName: 'Typography-and-Comfort-Reading-Ch04.pdf',
    title: 'Typography & Comfort Reading — Ch. 04',
    collection: 'Books',
    isSample: true,
    initialPage: 1,
  });

  const csMeta = await importPdfBytes(csBytes, {
    fileName: 'CS204-Lecture05-HW03.pdf',
    title: 'CS204 · Lecture 05 & HW03 (Linear Algebra & DP)',
    collection: 'CS204 · Algorithms',
    isSample: true,
    initialPage: 1,
  });

  return [csMeta, bookMeta];
}
