import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import {
  getDiskPdfLength,
  isTauriRuntime,
  loadDocumentBinary,
  readDiskPdfRange,
} from '@/lib/storage';
import { getOpfsPdfLength, readOpfsPdfRange } from '@/lib/opfsStore';
import { SieveCache } from '@/lib/sieveCache';
import {
  TILE_MAX_PIXELS,
  TILE_MAX_SIDE_PX,
  type PdfTileRect,
} from '@/lib/pdfVirtualLayout';

type PdfJsModule = typeof import('pdfjs-dist');
let pdfjsModulePromise: Promise<PdfJsModule> | null = null;
let cachedStandardFontDataUrl: string | null | undefined;

function resolveStandardFontDataUrl(): string | undefined {
  if (cachedStandardFontDataUrl !== undefined) {
    return cachedStandardFontDataUrl ?? undefined;
  }
  const proc = (
    globalThis as {
      process?: {
        versions?: { node?: string };
        getBuiltinModule?: <T = unknown>(id: string) => T | undefined;
        cwd?: () => string;
      };
    }
  ).process;
  const isNodeOrBun = Boolean(proc?.versions?.node);
  if (!isNodeOrBun && typeof window !== 'undefined' && typeof document !== 'undefined') {
    cachedStandardFontDataUrl = '/pdfjs-standard-fonts/';
    return cachedStandardFontDataUrl;
  }
  try {
    const pathMod = proc?.getBuiltinModule?.<{
      dirname: (p: string) => string;
      resolve: (...parts: string[]) => string;
      sep: string;
    }>('node:path');
    const fsMod = proc?.getBuiltinModule?.<{
      existsSync: (p: string) => boolean;
    }>('node:fs');
    const urlMod = proc?.getBuiltinModule?.<{
      fileURLToPath: (u: string | URL) => string;
    }>('node:url');

    if (pathMod && fsMod) {
      const candidates: string[] = [];
      if (urlMod && typeof import.meta?.url === 'string') {
        try {
          const curDir = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
          candidates.push(
            pathMod.resolve(curDir, '..', '..', 'node_modules', 'pdfjs-dist', 'standard_fonts')
          );
        } catch {
          // ignore non-file import.meta.url
        }
      }
      if (typeof proc?.cwd === 'function') {
        candidates.push(
          pathMod.resolve(proc.cwd(), 'node_modules', 'pdfjs-dist', 'standard_fonts')
        );
      }
      for (const dir of candidates) {
        if (fsMod.existsSync(dir)) {
          cachedStandardFontDataUrl = dir.endsWith(pathMod.sep) ? dir : `${dir}${pathMod.sep}`;
          return cachedStandardFontDataUrl;
        }
      }
    }
  } catch {
    // ignore in non-Node runtimes
  }
  cachedStandardFontDataUrl = null;
  return undefined;
}

/**
 * Loads pdfjs-dist lazily so neither the library nor its Web Worker initializes
 * when NativePdfiumEngine is active on desktop/Android.
 */
async function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfjsModulePromise) {
    pdfjsModulePromise = import('pdfjs-dist').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = new URL(
        'pdfjs-dist/build/pdf.worker.min.mjs',
        import.meta.url
      ).toString();
      return mod;
    });
  }
  return pdfjsModulePromise;
}

export const PDF_MAX_IMAGE_PIXELS = 9_000_000;
export const PDF_MAX_META_CACHE = 300;
export const PDF_MAX_THUMB_CACHE = 20;
export const PDF_MAX_TEXT_CACHE = 12;
export const PDF_MAX_INDEX_PAGES = 500;
export const PDF_MAX_WEB_INDEX_PAGES = 500;
export const PDF_MAX_TEXT_SPANS_PER_PAGE = 5_000;
export const PDF_RANGE_CHUNK_BYTES = 256 * 1024;
export const PDF_MAX_OUTLINE_ITEMS = 1_000;
export const PDF_MAX_DPR = 1.5;
export const PDF_FULL_PAGE_MAX_PIXELS = 4_000_000;
const PDF_CLEANUP_PAGE_INTERVAL = 12;

export interface OpticalPaintOptions {
  filter: string;
  tintOverlay: string | null;
  tintBlend: 'multiply' | 'normal';
}

let cachedCanvasFilterSupport: boolean | null = null;
export function supportsCanvasFilter(): boolean {
  if (cachedCanvasFilterSupport !== null) return cachedCanvasFilterSupport;
  cachedCanvasFilterSupport =
    typeof CanvasRenderingContext2D !== 'undefined' &&
    'filter' in CanvasRenderingContext2D.prototype;
  return cachedCanvasFilterSupport;
}

function hasActiveOpticalPaint(opticalPaint?: OpticalPaintOptions): boolean {
  if (!opticalPaint) return false;
  return Boolean(
    (opticalPaint.filter && opticalPaint.filter !== 'none') || opticalPaint.tintOverlay
  );
}

function blitWithOpticalPaint(
  ctx: CanvasRenderingContext2D,
  src: HTMLCanvasElement,
  pixelW: number,
  pixelH: number,
  opticalPaint?: OpticalPaintOptions
): void {
  const useFilter = Boolean(
    opticalPaint?.filter && opticalPaint.filter !== 'none' && supportsCanvasFilter()
  );
  try {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (useFilter && opticalPaint) {
      ctx.filter = opticalPaint.filter;
    } else {
      ctx.filter = 'none';
    }
    ctx.clearRect(0, 0, pixelW, pixelH);
    ctx.drawImage(src, 0, 0);
    ctx.filter = 'none';
    if (opticalPaint?.tintOverlay) {
      ctx.globalCompositeOperation =
        opticalPaint.tintBlend === 'multiply' ? 'multiply' : 'source-over';
      ctx.fillStyle = opticalPaint.tintOverlay;
      ctx.fillRect(0, 0, pixelW, pixelH);
    }
  } finally {
    if ('filter' in ctx) ctx.filter = 'none';
    ctx.globalCompositeOperation = 'source-over';
  }
}

export function buildPdfDocumentInitParams(bytes: Uint8Array) {
  // Clone slice so pdf.js worker transfer doesn't detach caller's Uint8Array
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return {
    data: copy,
    isEvalSupported: false,
    enableXfa: false,
    maxImageSize: PDF_MAX_IMAGE_PIXELS,
  };
}

export function buildPdfRangeInitParams(
  length: number,
  range: InstanceType<PdfJsModule['PDFDataRangeTransport']>
) {
  return {
    length,
    range,
    rangeChunkSize: PDF_RANGE_CHUNK_BYTES,
    disableAutoFetch: true,
    // pdf.js requires disableStream alongside disableAutoFetch so range prefetching stays bounded
    disableStream: true,
    isEvalSupported: false,
    enableXfa: false,
    maxImageSize: PDF_MAX_IMAGE_PIXELS,
  };
}

async function createChunkedRangeTransport(
  pdfjsLib: PdfJsModule,
  length: number,
  readRange: (begin: number, end: number) => Promise<Uint8Array>
) {
  class ChunkedPdfRangeTransport extends pdfjsLib.PDFDataRangeTransport {
    private readonly fileLength: number;
    private readonly readRangeFn: (begin: number, end: number) => Promise<Uint8Array>;
    private isAborted = false;

    constructor(
      len: number,
      reader: (begin: number, end: number) => Promise<Uint8Array>
    ) {
      super(len, null);
      this.fileLength = len;
      this.readRangeFn = reader;
    }

    override requestDataRange(begin: number, end: number): void {
      if (this.isAborted) return;
      const safeBegin = Math.max(0, begin);
      const safeEnd = Math.min(this.fileLength, end);
      if (safeEnd <= safeBegin) return;

      void (async () => {
        const maxSlice = 2 * 1024 * 1024;
        for (let off = safeBegin; off < safeEnd; off += maxSlice) {
          if (this.isAborted) return;
          const sliceEnd = Math.min(safeEnd, off + maxSlice);
          const chunk = await this.readRangeFn(off, sliceEnd);
          if (this.isAborted) return;
          this.onDataRange(off, chunk);
        }
      })().catch(() => {
        // PDF.js rejects pending page requests if range transport fails
      });
    }

    override abort(): void {
      this.isAborted = true;
      super.abort();
    }
  }
  return new ChunkedPdfRangeTransport(length, readRange);
}

interface QueuedTask<T> {
  priority: () => number;
  cancelled?: () => boolean;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

/**
 * Coordinates PDF page renders with bounded concurrency and focus-page priority,
 * pausing low-priority background work (thumbnails, text, search) whenever the
 * foreground viewport is actively rendering visible pages.
 */
export class PdfPriorityScheduler {
  private readonly maxForeground: number;
  private readonly maxBackground: number;
  private foregroundQueue: QueuedTask<unknown>[] = [];
  private backgroundQueue: QueuedTask<unknown>[] = [];
  private activeForeground = 0;
  private activeBackground = 0;
  private idleWaiters: (() => void)[] = [];

  constructor(maxForeground = 2, maxBackground = 1) {
    this.maxForeground = Math.max(1, maxForeground);
    this.maxBackground = Math.max(1, maxBackground);
  }

  get activeForegroundCount(): number {
    return this.activeForeground;
  }

  scheduleForeground<T>(
    priority: () => number,
    run: () => Promise<T>,
    cancelled?: () => boolean
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.foregroundQueue.push({
        priority,
        cancelled,
        run,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  scheduleBackground<T>(
    priority: () => number,
    run: () => Promise<T>,
    cancelled?: () => boolean
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.backgroundQueue.push({
        priority,
        cancelled,
        run,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  waitForIdleForeground(): Promise<void> {
    if (this.activeForeground === 0 && this.foregroundQueue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private pickNextIndex(queue: QueuedTask<unknown>[]): number {
    let bestIdx = 0;
    let bestPrio = queue[0].priority();
    for (let i = 1; i < queue.length; i++) {
      const p = queue[i].priority();
      if (p < bestPrio) {
        bestPrio = p;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private pump(): void {
    // Prune cancelled foreground items without blocking slots
    while (this.activeForeground < this.maxForeground && this.foregroundQueue.length > 0) {
      const idx = this.pickNextIndex(this.foregroundQueue);
      const [task] = this.foregroundQueue.splice(idx, 1);
      if (task.cancelled?.()) {
        task.reject(new Error('RenderingCancelledException'));
        continue;
      }
      this.activeForeground += 1;
      void task
        .run()
        .then(task.resolve, task.reject)
        .finally(() => {
          this.activeForeground = Math.max(0, this.activeForeground - 1);
          this.pump();
        });
    }

    if (this.activeForeground === 0 && this.foregroundQueue.length === 0) {
      if (this.idleWaiters.length > 0) {
        const waiters = this.idleWaiters.splice(0);
        for (const w of waiters) w();
      }
      while (this.activeBackground < this.maxBackground && this.backgroundQueue.length > 0) {
        const idx = this.pickNextIndex(this.backgroundQueue);
        const [task] = this.backgroundQueue.splice(idx, 1);
        if (task.cancelled?.()) {
          task.reject(new Error('Cancelled'));
          continue;
        }
        this.activeBackground += 1;
        void task
          .run()
          .then(task.resolve, task.reject)
          .finally(() => {
            this.activeBackground = Math.max(0, this.activeBackground - 1);
            this.pump();
          });
      }
    }
  }
}

export interface PdfPageMeta {
  pageNumber: number; // 1-indexed
  widthPt: number;
  heightPt: number;
  aspectRatio: number;
}

export interface TextLayerSpan {
  str: string;
  xPct: number; // 0..100
  yPct: number; // 0..100
  widthPct: number;
  heightPct: number;
  fontSizePct: number;
  angleDeg: number;
}

export interface PdfOutlineEntry {
  title: string;
  pageNumber: number;
}

export interface PdfEngine {
  loadDocument(
    docHash: string,
    bytes?: Uint8Array,
    diskByteLength?: number,
    options?: { safeMode?: boolean }
  ): Promise<PDFDocumentProxy>;
  hasLoadedDocument(docHash: string): boolean;
  setPriorityFocusPage(docHash: string, pageNumber: number): void;
  waitForIdleForeground(): Promise<void>;
  getPageMeta(docHash: string, pageNumber: number): Promise<PdfPageMeta>;
  renderThumbnail(docHash: string, pageNumber?: number, targetWidth?: number): Promise<string>;
  renderPageToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg?: number,
    maxPixelsOverride?: number,
    options?: {
      isBackgroundNeighbor?: boolean;
      opticalPaint?: OpticalPaintOptions;
      safeMode?: boolean;
    }
  ): Promise<{ width: number; height: number }>;
  renderPageTileToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg: number,
    tile: PdfTileRect,
    onCommitRect?: (tile: PdfTileRect) => void,
    opticalPaint?: OpticalPaintOptions
  ): Promise<void>;
  getTextItems(docHash: string, pageNumber: number, rotationDeg?: number): Promise<TextLayerSpan[]>;
  extractPagesTextRange(
    docHash: string,
    startPage: number,
    endPage: number
  ): Promise<{ pageNum: number; body: string }[]>;
  extractAllPagesText(docHash: string): Promise<{ pageNum: number; body: string }[]>;
  getOutline(docHash: string): Promise<PdfOutlineEntry[]>;
  getPreloadedPageAspects?(docHash: string): Float32Array | null;
  indexDocumentSearchNative?(
    docHash: string,
    searchableTitle: string,
    maxPages?: number
  ): Promise<boolean>;
  getNativeBitmapUri(docHash: string, pageNumber: number): string | null;
  cleanupDocument(docHash?: string, keepLoadedFonts?: boolean): void;
  evictDocument(docHash: string): void;
  pruneInactiveDocuments(keepDocHashes: Iterable<string>, maxKeep?: number): string[];
}

function safeCleanupPage(page: PDFPageProxy | null | undefined): void {
  if (!page) return;
  try {
    page.cleanup();
  } catch {
    // Ignore cleanup errors when document is already destroyed
  }
}

class PdfJsEngine implements PdfEngine {
  private docCache = new Map<string, Promise<PDFDocumentProxy>>();
  private metaCache = new SieveCache<string, PdfPageMeta>(PDF_MAX_META_CACHE);
  private thumbCache = new SieveCache<string, string>(PDF_MAX_THUMB_CACHE);
  private textCache = new SieveCache<string, TextLayerSpan[]>(PDF_MAX_TEXT_CACHE);
  private focusPageByDoc = new Map<string, number>();
  private renderedPagesSinceCleanup = new Map<string, Set<number>>();
  private activeRenders = new WeakMap<HTMLCanvasElement, RenderTask>();
  private renderTokens = new WeakMap<HTMLCanvasElement, number>();
  private scheduler = new PdfPriorityScheduler(1, 1);
  private scratchCanvas: HTMLCanvasElement | null = null;
  private scratchInUse = false;

  getInternalDocCache(): Map<string, Promise<PDFDocumentProxy>> {
    return this.docCache;
  }

  getInternalMetaCache(): SieveCache<string, PdfPageMeta> {
    return this.metaCache;
  }

  getInternalThumbCache(): SieveCache<string, string> {
    return this.thumbCache;
  }

  getInternalTextCache(): SieveCache<string, TextLayerSpan[]> {
    return this.textCache;
  }

  getInternalFocusPageByDoc(): Map<string, number> {
    return this.focusPageByDoc;
  }

  private acquireScratchCanvas(): { canvas: HTMLCanvasElement; shared: boolean } {
    if (!this.scratchInUse) {
      if (!this.scratchCanvas) {
        this.scratchCanvas = document.createElement('canvas');
      }
      this.scratchInUse = true;
      return { canvas: this.scratchCanvas, shared: true };
    }
    return { canvas: document.createElement('canvas'), shared: false };
  }

  private releaseScratchCanvas(canvas: HTMLCanvasElement, shared: boolean): void {
    canvas.width = 0;
    canvas.height = 0;
    if (shared) {
      this.scratchInUse = false;
    }
  }

  hasLoadedDocument(docHash: string): boolean {
    return this.docCache.has(docHash);
  }

  setPriorityFocusPage(docHash: string, pageNumber: number): void {
    this.focusPageByDoc.set(docHash, Math.max(1, pageNumber));
  }

  waitForIdleForeground(): Promise<void> {
    return this.scheduler.waitForIdleForeground();
  }

  private getPriorityDistance(docHash: string, pageNumber: number): number {
    const focus = this.focusPageByDoc.get(docHash) ?? 1;
    return Math.abs(pageNumber - focus);
  }

  async loadDocument(
    docHash: string,
    bytes?: Uint8Array,
    diskByteLength?: number
  ): Promise<PDFDocumentProxy> {
    const existing = this.docCache.get(docHash);
    if (existing) {
      // Refresh LRU insertion order
      this.docCache.delete(docHash);
      this.docCache.set(docHash, existing);
      return existing;
    }

    const promise = (async () => {
      const pdfjsLib = await loadPdfJs();
      const standardFontDataUrl = resolveStandardFontDataUrl();
      const fontOpts = standardFontDataUrl ? { standardFontDataUrl } : {};
      if (bytes) {
        const task = pdfjsLib.getDocument({
          ...buildPdfDocumentInitParams(bytes),
          ...fontOpts,
        });
        return await task.promise;
      }

      const resolvedDiskLen =
        typeof diskByteLength === 'number' && diskByteLength > 0
          ? diskByteLength
          : await getDiskPdfLength(docHash);
      if (resolvedDiskLen && resolvedDiskLen > 0) {
        const transport = isTauriRuntime()
          ? await createChunkedRangeTransport(pdfjsLib, resolvedDiskLen, (b, e) =>
              readDiskPdfRange(docHash, b, e)
            )
          : await createChunkedRangeTransport(pdfjsLib, resolvedDiskLen, (b, e) =>
              readOpfsPdfRange(docHash, b, e)
            );
        const task = pdfjsLib.getDocument({
          ...buildPdfRangeInitParams(resolvedDiskLen, transport),
          ...fontOpts,
        });
        return await task.promise;
      }

      const opfsLen = await getOpfsPdfLength(docHash);
      if (opfsLen && opfsLen > 0) {
        const transport = await createChunkedRangeTransport(pdfjsLib, opfsLen, (b, e) =>
          readOpfsPdfRange(docHash, b, e)
        );
        const task = pdfjsLib.getDocument({
          ...buildPdfRangeInitParams(opfsLen, transport),
          ...fontOpts,
        });
        return await task.promise;
      }

      const raw = await loadDocumentBinary(docHash);
      if (!raw) {
        throw new Error(`Document binary not found for ${docHash}`);
      }
      const task = pdfjsLib.getDocument({
        ...buildPdfDocumentInitParams(raw),
        ...fontOpts,
      });
      return await task.promise;
    })();

    this.docCache.set(docHash, promise);
    try {
      return await promise;
    } catch (err) {
      this.docCache.delete(docHash);
      throw err;
    }
  }

  async getPageMeta(docHash: string, pageNumber: number): Promise<PdfPageMeta> {
    const key = `${docHash}:${pageNumber}`;
    const cached = this.metaCache.get(key);
    if (cached) return cached;

    const doc = await this.loadDocument(docHash);
    const page = await doc.getPage(pageNumber);
    try {
      const vp = page.getViewport({ scale: 1 });
      const meta: PdfPageMeta = {
        pageNumber,
        widthPt: vp.width,
        heightPt: vp.height,
        aspectRatio: vp.width / vp.height,
      };
      this.metaCache.set(key, meta);
      return meta;
    } finally {
      safeCleanupPage(page);
    }
  }

  async renderThumbnail(
    docHash: string,
    pageNumber = 1,
    targetWidth = 170
  ): Promise<string> {
    const key = `${docHash}:thumb:${pageNumber}:${targetWidth}`;
    const cached = this.thumbCache.get(key);
    if (cached) return cached;

    return await this.scheduler.scheduleBackground(
      () => this.getPriorityDistance(docHash, pageNumber),
      async () => {
        const again = this.thumbCache.get(key);
        if (again) return again;

        const doc = await this.loadDocument(docHash);
        const page = await doc.getPage(pageNumber);
        const canvas = document.createElement('canvas');
        try {
          const baseVp = page.getViewport({ scale: 1 });
          const scale = targetWidth / baseVp.width;
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const vp = page.getViewport({ scale: scale * dpr });

          canvas.width = Math.max(1, Math.round(vp.width));
          canvas.height = Math.max(1, Math.round(vp.height));
          const ctx = canvas.getContext('2d', { alpha: false });
          if (!ctx) return '';

          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport: vp }).promise;
          let dataUrl = canvas.toDataURL('image/webp', 0.78);
          if (!dataUrl.startsWith('data:image/webp')) {
            dataUrl = canvas.toDataURL('image/png');
          }
          this.thumbCache.set(key, dataUrl);
          return dataUrl;
        } finally {
          canvas.width = 0;
          canvas.height = 0;
          safeCleanupPage(page);
        }
      }
    );
  }

  private recordRenderedPageForCleanup(docHash: string, pageNumber: number): void {
    let seen = this.renderedPagesSinceCleanup.get(docHash);
    if (!seen) {
      seen = new Set<number>();
      this.renderedPagesSinceCleanup.set(docHash, seen);
    }
    seen.add(pageNumber);
    if (seen.size < PDF_CLEANUP_PAGE_INTERVAL) return;
    seen.clear();
    void this.scheduler
      .scheduleBackground(
        () => 1_000,
        async () => {
          const docPromise = this.docCache.get(docHash);
          if (!docPromise) return;
          const doc = await docPromise;
          doc.cleanup(true);
        }
      )
      .catch(() => {});
  }

  async renderPageToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg = 0,
    maxPixelsOverride?: number,
    options?: {
      isBackgroundNeighbor?: boolean;
      opticalPaint?: OpticalPaintOptions;
      safeMode?: boolean;
    }
  ): Promise<{ width: number; height: number }> {
    const token = (this.renderTokens.get(canvas) ?? 0) + 1;
    this.renderTokens.set(canvas, token);

    const prevTask = this.activeRenders.get(canvas);
    if (prevTask) {
      try {
        prevTask.cancel();
      } catch {
        // ignore cancel errors
      }
      this.activeRenders.delete(canvas);
    }

    if (this.renderTokens.get(canvas) !== token) {
      return { width: cssWidth, height: cssWidth };
    }

    return await this.scheduler.scheduleForeground(
      () => this.getPriorityDistance(docHash, pageNumber),
      async () => {
        if (this.renderTokens.get(canvas) !== token) {
          return { width: cssWidth, height: cssWidth };
        }

        const doc = await this.loadDocument(docHash);
        if (this.renderTokens.get(canvas) !== token) {
          return { width: cssWidth, height: cssWidth };
        }

        const page: PDFPageProxy = await doc.getPage(pageNumber);
        const opticalPaint = options?.opticalPaint;
        const needsOpticalPass = hasActiveOpticalPaint(opticalPaint) && supportsCanvasFilter();
        const isEmptyCanvas = canvas.width === 0 || canvas.height === 0;
        const directPaint = isEmptyCanvas && !needsOpticalPass;
        const scratch = directPaint ? null : this.acquireScratchCanvas();
        try {
          if (this.renderTokens.get(canvas) !== token) {
            return { width: cssWidth, height: cssWidth };
          }
          if (!Number.isFinite(cssWidth) || cssWidth <= 0) {
            return { width: 1, height: 1 };
          }

          const baseVp = page.getViewport({ scale: 1, rotation: rotationDeg });
          if (!Number.isFinite(baseVp.width) || baseVp.width <= 0 || baseVp.height <= 0) {
            return { width: cssWidth, height: cssWidth };
          }
          const scale = cssWidth / baseVp.width;
          const rawDpr = options?.isBackgroundNeighbor
            ? 1
            : Math.min(window.devicePixelRatio || 1, PDF_MAX_DPR);
          const maxCanvasSide =
            typeof maxPixelsOverride === 'number' && maxPixelsOverride > PDF_FULL_PAGE_MAX_PIXELS
              ? 8192
              : 4096;
          const maxCanvasPixels =
            typeof maxPixelsOverride === 'number' && maxPixelsOverride > 0
              ? Math.min(16_000_000, maxPixelsOverride)
              : PDF_FULL_PAGE_MAX_PIXELS;
          const areaScale = Math.sqrt(
            maxCanvasPixels / Math.max(1, baseVp.width * baseVp.height)
          );
          const maxScaleByCanvas = Math.min(
            maxCanvasSide / baseVp.width,
            maxCanvasSide / baseVp.height,
            areaScale
          );
          const effectiveScale = Math.min(scale * rawDpr, maxScaleByCanvas);
          const renderVp = page.getViewport({ scale: effectiveScale, rotation: rotationDeg });

          const pixelW = Math.max(1, Math.min(maxCanvasSide, Math.round(renderVp.width)));
          const pixelH = Math.max(1, Math.min(maxCanvasSide, Math.round(renderVp.height)));

          const ctx = canvas.getContext('2d', { alpha: false });
          if (!ctx) {
            return { width: cssWidth, height: cssWidth / (baseVp.width / baseVp.height) };
          }

          if (directPaint) {
            canvas.width = pixelW;
            canvas.height = pixelH;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, pixelW, pixelH);
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            const renderTask = page.render({
              canvasContext: ctx,
              viewport: renderVp,
              ...(options?.safeMode ? { annotationMode: 0 } : {}),
            });
            this.activeRenders.set(canvas, renderTask);
            try {
              await renderTask.promise;
              if (this.renderTokens.get(canvas) !== token) {
                canvas.width = 0;
                canvas.height = 0;
              } else {
                this.recordRenderedPageForCleanup(docHash, pageNumber);
              }
            } catch (err) {
              const msg = String(err);
              if (!msg.includes('RenderingCancelledException')) {
                throw err;
              }
            } finally {
              if (this.activeRenders.get(canvas) === renderTask) {
                this.activeRenders.delete(canvas);
              }
            }
          } else if (scratch) {
            const offscreen = scratch.canvas;
            offscreen.width = pixelW;
            offscreen.height = pixelH;
            const offCtx = offscreen.getContext('2d', { alpha: false });
            if (!offCtx) {
              return { width: cssWidth, height: cssWidth / (baseVp.width / baseVp.height) };
            }

            offCtx.fillStyle = '#ffffff';
            offCtx.fillRect(0, 0, pixelW, pixelH);
            offCtx.imageSmoothingEnabled = true;
            offCtx.imageSmoothingQuality = 'high';
            const renderTask = page.render({
              canvasContext: offCtx,
              viewport: renderVp,
              ...(options?.safeMode ? { annotationMode: 0 } : {}),
            });
            this.activeRenders.set(canvas, renderTask);

            try {
              await renderTask.promise;
              if (this.renderTokens.get(canvas) === token) {
                if (canvas.width !== pixelW || canvas.height !== pixelH) {
                  canvas.width = pixelW;
                  canvas.height = pixelH;
                }
                blitWithOpticalPaint(ctx, offscreen, pixelW, pixelH, opticalPaint);
                this.recordRenderedPageForCleanup(docHash, pageNumber);
              }
            } catch (err) {
              const msg = String(err);
              if (!msg.includes('RenderingCancelledException')) {
                throw err;
              }
            } finally {
              if (this.activeRenders.get(canvas) === renderTask) {
                this.activeRenders.delete(canvas);
              }
            }
          }

          return {
            width: baseVp.width * scale,
            height: baseVp.height * scale,
          };
        } finally {
          if (scratch) {
            this.releaseScratchCanvas(scratch.canvas, scratch.shared);
          }
          safeCleanupPage(page);
        }
      },
      () => this.renderTokens.get(canvas) !== token
    );
  }

  async renderPageTileToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg: number,
    tile: PdfTileRect,
    onCommitRect?: (tile: PdfTileRect) => void,
    opticalPaint?: OpticalPaintOptions
  ): Promise<void> {
    const token = (this.renderTokens.get(canvas) ?? 0) + 1;
    this.renderTokens.set(canvas, token);

    const prev = this.activeRenders.get(canvas);
    if (prev) {
      try {
        prev.cancel();
      } catch {
        // ignore cancellation errors
      }
      this.activeRenders.delete(canvas);
    }

    await this.scheduler.scheduleForeground(
      () => this.getPriorityDistance(docHash, pageNumber),
      async () => {
        if (this.renderTokens.get(canvas) !== token) return;
        if (
          !Number.isFinite(cssWidth) ||
          cssWidth <= 0 ||
          tile.widthCss <= 1 ||
          tile.heightCss <= 1
        ) {
          return;
        }

        const doc = await this.loadDocument(docHash);
        if (this.renderTokens.get(canvas) !== token) return;

        const page: PDFPageProxy = await doc.getPage(pageNumber);
        const { canvas: offscreen, shared } = this.acquireScratchCanvas();
        try {
          if (this.renderTokens.get(canvas) !== token) return;
          const baseVp = page.getViewport({ scale: 1, rotation: rotationDeg });
          if (!Number.isFinite(baseVp.width) || baseVp.width <= 0 || baseVp.height <= 0) {
            return;
          }

          const rawDpr = Math.min(window.devicePixelRatio || 1, PDF_MAX_DPR);
          const desiredW = tile.widthCss * rawDpr;
          const desiredH = tile.heightCss * rawDpr;
          const sideCap = Math.min(
            TILE_MAX_SIDE_PX / Math.max(1, desiredW),
            TILE_MAX_SIDE_PX / Math.max(1, desiredH)
          );
          const areaCap = Math.sqrt(TILE_MAX_PIXELS / Math.max(1, desiredW * desiredH));
          const effectiveDpr = rawDpr * Math.min(1, sideCap, areaCap);
          const pixelW = Math.max(1, Math.min(TILE_MAX_SIDE_PX, Math.round(tile.widthCss * effectiveDpr)));
          const pixelH = Math.max(1, Math.min(TILE_MAX_SIDE_PX, Math.round(tile.heightCss * effectiveDpr)));

          const effectiveScale = (cssWidth / baseVp.width) * effectiveDpr;
          const renderVp = page.getViewport({ scale: effectiveScale, rotation: rotationDeg });
          const originPxX = tile.xCss * effectiveDpr;
          const originPxY = tile.yCss * effectiveDpr;

          offscreen.width = pixelW;
          offscreen.height = pixelH;
          const offCtx = offscreen.getContext('2d', { alpha: false });
          const ctx = canvas.getContext('2d', { alpha: false });
          if (!offCtx || !ctx) return;

          offCtx.fillStyle = '#ffffff';
          offCtx.fillRect(0, 0, pixelW, pixelH);
          offCtx.imageSmoothingEnabled = true;
          offCtx.imageSmoothingQuality = 'high';

          const renderTask = page.render({
            canvasContext: offCtx,
            viewport: renderVp,
            transform: [1, 0, 0, 1, -originPxX, -originPxY],
          });
          this.activeRenders.set(canvas, renderTask);

          try {
            await renderTask.promise;
            if (this.renderTokens.get(canvas) === token) {
              if (canvas.width !== pixelW || canvas.height !== pixelH) {
                canvas.width = pixelW;
                canvas.height = pixelH;
              }
              onCommitRect?.(tile);
              blitWithOpticalPaint(ctx, offscreen, pixelW, pixelH, opticalPaint);
            }
          } catch (err) {
            const msg = String(err);
            if (!msg.includes('RenderingCancelledException')) {
              throw err;
            }
          } finally {
            if (this.activeRenders.get(canvas) === renderTask) {
              this.activeRenders.delete(canvas);
            }
          }
        } finally {
          this.releaseScratchCanvas(offscreen, shared);
          safeCleanupPage(page);
        }
      },
      () => this.renderTokens.get(canvas) !== token
    );
  }

  async getTextItems(
    docHash: string,
    pageNumber: number,
    rotationDeg = 0
  ): Promise<TextLayerSpan[]> {
    const key = `${docHash}:txt:${pageNumber}:${rotationDeg}`;
    const cached = this.textCache.get(key);
    if (cached) return cached;

    return await this.scheduler.scheduleBackground(
      () => this.getPriorityDistance(docHash, pageNumber),
      async () => {
        const again = this.textCache.get(key);
        if (again) return again;

        const doc = await this.loadDocument(docHash);
        const page = await doc.getPage(pageNumber);
        try {
          const vp = page.getViewport({ scale: 1, rotation: rotationDeg });
          const textContent = await page.getTextContent();

          const pdfjsLib = await loadPdfJs();
          const spans: TextLayerSpan[] = [];
          for (const item of textContent.items) {
            if (spans.length >= PDF_MAX_TEXT_SPANS_PER_PAGE) break;
            if (!('str' in item) || !item.str) continue;
            const tx = pdfjsLib.Util.transform(vp.transform, item.transform);
            const fontHeight = Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 10;
            const angle = Math.atan2(tx[1], tx[0]) * (180 / Math.PI);
            const x = tx[4];
            // tx[5] is baseline in viewport coords
            const y = tx[5] - fontHeight * 0.85;
            const width = item.width * (vp.scale || 1);

            spans.push({
              str: item.str,
              xPct: (x / vp.width) * 100,
              yPct: (y / vp.height) * 100,
              widthPct: Math.max(0.5, (width / vp.width) * 100),
              heightPct: Math.max(0.8, (fontHeight / vp.height) * 100),
              fontSizePct: (fontHeight / vp.height) * 100,
              angleDeg: angle,
            });
          }

          this.textCache.set(key, spans);
          return spans;
        } finally {
          safeCleanupPage(page);
        }
      }
    );
  }

  async extractPagesTextRange(
    docHash: string,
    startPage: number,
    endPage: number
  ): Promise<{ pageNum: number; body: string }[]> {
    const doc = await this.loadDocument(docHash);
    const safeStart = Math.max(1, startPage);
    const safeEnd = Math.min(doc.numPages, endPage);
    const results: { pageNum: number; body: string }[] = [];

    for (let p = safeStart; p <= safeEnd; p++) {
      if (!this.docCache.has(docHash)) break;
      await this.scheduler.waitForIdleForeground();
      const page = await doc.getPage(p);
      try {
        const content = await page.getTextContent();
        const body = content.items
          .map((it) => ('str' in it ? it.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 100_000);
        results.push({ pageNum: p, body });
      } finally {
        safeCleanupPage(page);
      }
    }
    return results;
  }

  async extractAllPagesText(docHash: string): Promise<{ pageNum: number; body: string }[]> {
    const doc = await this.loadDocument(docHash);
    const maxPages = Math.min(doc.numPages, PDF_MAX_INDEX_PAGES);
    return await this.extractPagesTextRange(docHash, 1, maxPages);
  }

  async getOutline(docHash: string): Promise<PdfOutlineEntry[]> {
    const doc = await this.loadDocument(docHash);
    const outline = await doc.getOutline();
    if (!outline || outline.length === 0) return [];
    const entries: PdfOutlineEntry[] = [];
    for (const item of outline.slice(0, PDF_MAX_OUTLINE_ITEMS)) {
      let pageNumber = 1;
      try {
        if (typeof item.dest === 'string') {
          const dest = await doc.getDestination(item.dest);
          if (dest && dest[0]) {
            pageNumber = (await doc.getPageIndex(dest[0])) + 1;
          }
        } else if (Array.isArray(item.dest) && item.dest[0]) {
          pageNumber = (await doc.getPageIndex(item.dest[0])) + 1;
        }
      } catch {
        pageNumber = 1;
      }
      entries.push({ title: item.title || 'Untitled Section', pageNumber });
    }
    return entries;
  }

  getNativeBitmapUri(docHash: string, pageNumber: number): string | null {
    if (!isTauriRuntime()) return null;
    return `pdfpage://localhost/doc/${docHash}/page/${pageNumber}`;
  }

  cleanupDocument(docHash?: string, keepLoadedFonts = true): void {
    if (docHash) {
      this.renderedPagesSinceCleanup.delete(docHash);
    } else {
      this.renderedPagesSinceCleanup.clear();
    }
    const targets = docHash
      ? (() => {
          const entry = this.docCache.get(docHash);
          return entry ? [entry] : [];
        })()
      : Array.from(this.docCache.values());

    for (const docPromise of targets) {
      void docPromise
        .then((doc) => doc.cleanup(keepLoadedFonts))
        .catch(() => {
          // ignore cleanup errors on failed/already-destroyed docs
        });
    }
  }

  evictDocument(docHash: string): void {
    const docPromise = this.docCache.get(docHash);
    if (docPromise) {
      this.docCache.delete(docHash);
      void docPromise
        .then((doc) => doc.destroy())
        .catch(() => {
          // ignore cleanup errors on failed/already-destroyed docs
        });
    }
    const prefix = `${docHash}:`;
    this.metaCache.deleteWhere((k) => k.startsWith(prefix));
    this.thumbCache.deleteWhere((k) => k.startsWith(prefix));
    this.textCache.deleteWhere((k) => k.startsWith(prefix));
    this.focusPageByDoc.delete(docHash);
    this.renderedPagesSinceCleanup.delete(docHash);
  }

  pruneInactiveDocuments(keepDocHashes: Iterable<string>, maxKeep = 1): string[] {
    const keepList: string[] = [];
    for (const hash of keepDocHashes) {
      if (!hash || keepList.includes(hash)) continue;
      keepList.push(hash);
      if (keepList.length >= Math.max(0, maxKeep)) break;
    }
    const keepSet = new Set(keepList);
    const evicted: string[] = [];
    for (const hash of Array.from(this.docCache.keys())) {
      if (!keepSet.has(hash)) {
        this.evictDocument(hash);
        evicted.push(hash);
      }
    }
    return evicted;
  }
}

const fallbackPdfJsEngine = new PdfJsEngine();
let resolvedNativeEngine: PdfEngine | null = null;
let nativeProbePromise: Promise<PdfEngine> | null = null;

async function resolveActiveEngine(): Promise<PdfEngine> {
  if (resolvedNativeEngine) return resolvedNativeEngine;
  if (!isTauriRuntime()) return fallbackPdfJsEngine;
  if (!nativeProbePromise) {
    nativeProbePromise = (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const available = await invoke<boolean>('pdf_native_status');
        if (available) {
          const { NativePdfiumEngine } = await import('@/lib/pdfNativeEngine');
          resolvedNativeEngine = new NativePdfiumEngine();
          return resolvedNativeEngine;
        }
      } catch {
        // Native PDFium unavailable; fall back cleanly to lazy PDF.js
      }
      return fallbackPdfJsEngine;
    })();
  }
  return nativeProbePromise;
}

export async function isNativeEngineAvailable(): Promise<boolean> {
  const eng = await resolveActiveEngine();
  return eng !== fallbackPdfJsEngine;
}

const forcedPdfJsDocs = new Set<string>();

/**
 * Forces a specific document (for example, a Safe View high-risk PDF when the
 * native OS PDFium sandbox is unavailable) to render via the memory-safe PDF.js
 * Web Worker inside WebView2/Chromium instead of in-process C++ PDFium.
 */
export function setForcePdfJsForDocument(docHash: string, force: boolean): void {
  if (force) forcedPdfJsDocs.add(docHash);
  else forcedPdfJsDocs.delete(docHash);
}

export function isForcedPdfJsForDocument(docHash: string): boolean {
  return forcedPdfJsDocs.has(docHash);
}

/**
 * Switches a document to the PDF.js compatibility engine while evicting native PDFium
 * first so both engines are never resident in RAM simultaneously.
 */
export function switchDocumentToPdfJs(docHash: string): void {
  resolvedNativeEngine?.evictDocument(docHash);
  forcedPdfJsDocs.add(docHash);
}

async function resolveEngineForDoc(docHash: string): Promise<PdfEngine> {
  if (forcedPdfJsDocs.has(docHash)) return fallbackPdfJsEngine;
  return resolveActiveEngine();
}

class DelegatingPdfEngine implements PdfEngine {
  get docCache() {
    return fallbackPdfJsEngine.getInternalDocCache();
  }
  get metaCache() {
    return fallbackPdfJsEngine.getInternalMetaCache();
  }
  get thumbCache() {
    return fallbackPdfJsEngine.getInternalThumbCache();
  }
  get textCache() {
    return fallbackPdfJsEngine.getInternalTextCache();
  }
  get focusPageByDoc() {
    return fallbackPdfJsEngine.getInternalFocusPageByDoc();
  }
  async loadDocument(docHash: string, bytes?: Uint8Array, diskByteLength?: number, options?: { safeMode?: boolean }) {
    // If raw unpersisted bytes were provided (initial import), let PDF.js parse or persist first
    if (bytes) {
      return fallbackPdfJsEngine.loadDocument(docHash, bytes, diskByteLength);
    }
    if (
      !forcedPdfJsDocs.has(docHash) &&
      resolvedNativeEngine &&
      resolvedNativeEngine.hasLoadedDocument(docHash) &&
      resolvedNativeEngine.getPreloadedPageAspects?.(docHash)
    ) {
      return resolvedNativeEngine.loadDocument(docHash, undefined, diskByteLength, options);
    }
    const eng = await resolveEngineForDoc(docHash);
    return eng.loadDocument(docHash, undefined, diskByteLength, options);
  }
  hasLoadedDocument(docHash: string): boolean {
    return Boolean(
      resolvedNativeEngine?.hasLoadedDocument(docHash) ||
        fallbackPdfJsEngine.hasLoadedDocument(docHash)
    );
  }
  setPriorityFocusPage(docHash: string, pageNumber: number): void {
    resolvedNativeEngine?.setPriorityFocusPage(docHash, pageNumber);
    fallbackPdfJsEngine.setPriorityFocusPage(docHash, pageNumber);
  }
  async waitForIdleForeground(): Promise<void> {
    const eng = await resolveActiveEngine();
    return eng.waitForIdleForeground();
  }
  async getPageMeta(docHash: string, pageNumber: number): Promise<PdfPageMeta> {
    const eng = await resolveEngineForDoc(docHash);
    return eng.getPageMeta(docHash, pageNumber);
  }
  async renderThumbnail(docHash: string, pageNumber?: number, targetWidth?: number): Promise<string> {
    const eng = await resolveEngineForDoc(docHash);
    return eng.renderThumbnail(docHash, pageNumber, targetWidth);
  }
  async renderPageToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg?: number,
    maxPixelsOverride?: number,
    options?: { isBackgroundNeighbor?: boolean; opticalPaint?: OpticalPaintOptions; safeMode?: boolean }
  ): Promise<{ width: number; height: number }> {
    const eng = await resolveEngineForDoc(docHash);
    return eng.renderPageToCanvas(
      docHash,
      pageNumber,
      canvas,
      cssWidth,
      rotationDeg,
      maxPixelsOverride,
      options
    );
  }
  async renderPageTileToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg: number,
    tile: PdfTileRect,
    onCommitRect?: (tile: PdfTileRect) => void,
    opticalPaint?: OpticalPaintOptions
  ): Promise<void> {
    const eng = await resolveEngineForDoc(docHash);
    return eng.renderPageTileToCanvas(
      docHash,
      pageNumber,
      canvas,
      cssWidth,
      rotationDeg,
      tile,
      onCommitRect,
      opticalPaint
    );
  }
  async getTextItems(
    docHash: string,
    pageNumber: number,
    rotationDeg?: number
  ): Promise<TextLayerSpan[]> {
    const eng = await resolveEngineForDoc(docHash);
    return eng.getTextItems(docHash, pageNumber, rotationDeg);
  }
  async extractPagesTextRange(docHash: string, startPage: number, endPage: number) {
    const eng = await resolveEngineForDoc(docHash);
    return eng.extractPagesTextRange(docHash, startPage, endPage);
  }
  async extractAllPagesText(docHash: string) {
    const eng = await resolveEngineForDoc(docHash);
    return eng.extractAllPagesText(docHash);
  }
  async getOutline(docHash: string): Promise<PdfOutlineEntry[]> {
    const eng = await resolveEngineForDoc(docHash);
    return eng.getOutline(docHash);
  }
  getPreloadedPageAspects(docHash: string): Float32Array | null {
    if (forcedPdfJsDocs.has(docHash)) return null;
    return resolvedNativeEngine?.getPreloadedPageAspects?.(docHash) ?? null;
  }
  async indexDocumentSearchNative(
    docHash: string,
    searchableTitle: string,
    maxPages?: number
  ): Promise<boolean> {
    const eng = await resolveEngineForDoc(docHash);
    if (!eng.indexDocumentSearchNative) return false;
    return eng.indexDocumentSearchNative(docHash, searchableTitle, maxPages);
  }
  getNativeBitmapUri(docHash: string, pageNumber: number): string | null {
    if (forcedPdfJsDocs.has(docHash)) return null;
    return resolvedNativeEngine?.getNativeBitmapUri(docHash, pageNumber) ?? null;
  }
  cleanupDocument(docHash?: string, keepLoadedFonts?: boolean): void {
    resolvedNativeEngine?.cleanupDocument(docHash, keepLoadedFonts);
    fallbackPdfJsEngine.cleanupDocument(docHash, keepLoadedFonts);
  }
  evictDocument(docHash: string): void {
    forcedPdfJsDocs.delete(docHash);
    resolvedNativeEngine?.evictDocument(docHash);
    fallbackPdfJsEngine.evictDocument(docHash);
  }
  pruneInactiveDocuments(keepDocHashes: Iterable<string>, maxKeep?: number): string[] {
    const a = resolvedNativeEngine?.pruneInactiveDocuments(keepDocHashes, maxKeep) ?? [];
    const b = fallbackPdfJsEngine.pruneInactiveDocuments(keepDocHashes, maxKeep);
    return Array.from(new Set([...a, ...b]));
  }
}

export const pdfEngine: PdfEngine = new DelegatingPdfEngine();
