import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import {
  getDiskPdfLength,
  isTauriRuntime,
  loadDocumentBinary,
  readDiskPdfRange,
} from '@/lib/storage';
import { getOpfsPdfLength, readOpfsPdfRange } from '@/lib/opfsStore';
import {
  TILE_MAX_PIXELS,
  TILE_MAX_SIDE_PX,
  type PdfTileRect,
} from '@/lib/pdfVirtualLayout';

// Configure PDF.js worker using Vite-portable module URL
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

export const PDF_MAX_IMAGE_PIXELS = 16_000_000;
export const PDF_MAX_META_CACHE = 300;
export const PDF_MAX_THUMB_CACHE = 48;
export const PDF_MAX_TEXT_CACHE = 24;
export const PDF_MAX_INDEX_PAGES = 500;
export const PDF_MAX_WEB_INDEX_PAGES = 500;
export const PDF_MAX_TEXT_SPANS_PER_PAGE = 5_000;
export const PDF_RANGE_CHUNK_BYTES = 256 * 1024;
export const PDF_MAX_OUTLINE_ITEMS = 1_000;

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
  range: pdfjsLib.PDFDataRangeTransport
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

class ChunkedPdfRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  private readonly fileLength: number;
  private readonly readRange: (begin: number, end: number) => Promise<Uint8Array>;
  private isAborted = false;

  constructor(
    length: number,
    readRange: (begin: number, end: number) => Promise<Uint8Array>
  ) {
    super(length, null);
    this.fileLength = length;
    this.readRange = readRange;
  }

  override requestDataRange(begin: number, end: number): void {
    if (this.isAborted) return;
    const safeBegin = Math.max(0, begin);
    const safeEnd = Math.min(this.fileLength, end);
    if (safeEnd <= safeBegin) return;

    void (async () => {
      // Split large requests cleanly into <= 2 MiB slices
      const maxSlice = 2 * 1024 * 1024;
      for (let off = safeBegin; off < safeEnd; off += maxSlice) {
        if (this.isAborted) return;
        const sliceEnd = Math.min(safeEnd, off + maxSlice);
        const chunk = await this.readRange(off, sliceEnd);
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

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next();
    if (!oldest.done) {
      map.delete(oldest.value);
    }
  }
  map.set(key, value);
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
    diskByteLength?: number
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
    maxPixelsOverride?: number
  ): Promise<{ width: number; height: number }>;
  renderPageTileToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg: number,
    tile: PdfTileRect,
    onCommitRect?: (tile: PdfTileRect) => void
  ): Promise<void>;
  getTextItems(docHash: string, pageNumber: number): Promise<TextLayerSpan[]>;
  extractPagesTextRange(
    docHash: string,
    startPage: number,
    endPage: number
  ): Promise<{ pageNum: number; body: string }[]>;
  extractAllPagesText(docHash: string): Promise<{ pageNum: number; body: string }[]>;
  getOutline(docHash: string): Promise<PdfOutlineEntry[]>;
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
  private metaCache = new Map<string, PdfPageMeta>();
  private thumbCache = new Map<string, string>();
  private textCache = new Map<string, TextLayerSpan[]>();
  private focusPageByDoc = new Map<string, number>();
  private activeRenders = new WeakMap<HTMLCanvasElement, RenderTask>();
  private renderTokens = new WeakMap<HTMLCanvasElement, number>();
  private scheduler = new PdfPriorityScheduler(1, 1);
  private scratchCanvas: HTMLCanvasElement | null = null;
  private scratchInUse = false;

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
      if (bytes) {
        const task = pdfjsLib.getDocument(buildPdfDocumentInitParams(bytes));
        return await task.promise;
      }

      const resolvedDiskLen =
        typeof diskByteLength === 'number' && diskByteLength > 0
          ? diskByteLength
          : await getDiskPdfLength(docHash);
      if (resolvedDiskLen && resolvedDiskLen > 0) {
        const transport = isTauriRuntime()
          ? new ChunkedPdfRangeTransport(resolvedDiskLen, (b, e) =>
              readDiskPdfRange(docHash, b, e)
            )
          : new ChunkedPdfRangeTransport(resolvedDiskLen, (b, e) =>
              readOpfsPdfRange(docHash, b, e)
            );
        const task = pdfjsLib.getDocument(buildPdfRangeInitParams(resolvedDiskLen, transport));
        return await task.promise;
      }

      const opfsLen = await getOpfsPdfLength(docHash);
      if (opfsLen && opfsLen > 0) {
        const transport = new ChunkedPdfRangeTransport(opfsLen, (b, e) =>
          readOpfsPdfRange(docHash, b, e)
        );
        const task = pdfjsLib.getDocument(buildPdfRangeInitParams(opfsLen, transport));
        return await task.promise;
      }

      const raw = await loadDocumentBinary(docHash);
      if (!raw) {
        throw new Error(`Document binary not found for ${docHash}`);
      }
      const task = pdfjsLib.getDocument(buildPdfDocumentInitParams(raw));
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
      setBoundedMap(this.metaCache, key, meta, PDF_MAX_META_CACHE);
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
          setBoundedMap(this.thumbCache, key, dataUrl, PDF_MAX_THUMB_CACHE);
          return dataUrl;
        } finally {
          canvas.width = 0;
          canvas.height = 0;
          safeCleanupPage(page);
        }
      }
    );
  }

  async renderPageToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg = 0,
    maxPixelsOverride?: number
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
        const { canvas: offscreen, shared } = this.acquireScratchCanvas();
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
          const rawDpr = Math.min(window.devicePixelRatio || 1, 2);
          const maxCanvasSide = 4096;
          const maxCanvasPixels =
            typeof maxPixelsOverride === 'number' && maxPixelsOverride > 0
              ? Math.min(8_500_000, maxPixelsOverride)
              : 8_500_000;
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

          // Render offscreen so re-renders never flash or clear an existing canvas mid-draw
          offscreen.width = pixelW;
          offscreen.height = pixelH;
          const offCtx = offscreen.getContext('2d', { alpha: false });
          const ctx = canvas.getContext('2d', { alpha: false });
          if (!offCtx || !ctx) {
            return { width: cssWidth, height: cssWidth / (baseVp.width / baseVp.height) };
          }

          offCtx.fillStyle = '#ffffff';
          offCtx.fillRect(0, 0, pixelW, pixelH);
          offCtx.imageSmoothingEnabled = true;
          offCtx.imageSmoothingQuality = 'high';
          const renderTask = page.render({ canvasContext: offCtx, viewport: renderVp });
          this.activeRenders.set(canvas, renderTask);

          try {
            await renderTask.promise;
            if (this.renderTokens.get(canvas) === token) {
              if (canvas.width !== pixelW || canvas.height !== pixelH) {
                canvas.width = pixelW;
                canvas.height = pixelH;
              }
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'high';
              ctx.clearRect(0, 0, pixelW, pixelH);
              ctx.drawImage(offscreen, 0, 0);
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

          return {
            width: baseVp.width * scale,
            height: baseVp.height * scale,
          };
        } finally {
          this.releaseScratchCanvas(offscreen, shared);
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
    onCommitRect?: (tile: PdfTileRect) => void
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

          const rawDpr = Math.min(window.devicePixelRatio || 1, 2);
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
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'high';
              ctx.clearRect(0, 0, pixelW, pixelH);
              ctx.drawImage(offscreen, 0, 0);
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

  async getTextItems(docHash: string, pageNumber: number): Promise<TextLayerSpan[]> {
    const key = `${docHash}:txt:${pageNumber}`;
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
          const vp = page.getViewport({ scale: 1 });
          const textContent = await page.getTextContent();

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

          setBoundedMap(this.textCache, key, spans, PDF_MAX_TEXT_CACHE);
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
    for (const k of this.metaCache.keys()) {
      if (k.startsWith(`${docHash}:`)) this.metaCache.delete(k);
    }
    for (const k of this.thumbCache.keys()) {
      if (k.startsWith(`${docHash}:`)) this.thumbCache.delete(k);
    }
    for (const k of this.textCache.keys()) {
      if (k.startsWith(`${docHash}:`)) this.textCache.delete(k);
    }
    this.focusPageByDoc.delete(docHash);
  }

  pruneInactiveDocuments(keepDocHashes: Iterable<string>, maxKeep = 2): string[] {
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

export const pdfEngine: PdfEngine = new PdfJsEngine();
