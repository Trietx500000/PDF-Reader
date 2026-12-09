import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import { isTauriRuntime, loadDocumentBinary } from '@/lib/storage';

// Configure PDF.js worker using Vite-portable module URL
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

export const PDF_MAX_IMAGE_PIXELS = 36_000_000;
export const PDF_MAX_THUMB_CACHE = 120;
export const PDF_MAX_TEXT_CACHE = 60;
export const PDF_MAX_INDEX_PAGES = 500;
export const PDF_MAX_TEXT_SPANS_PER_PAGE = 15_000;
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
  loadDocument(docHash: string, bytes?: Uint8Array): Promise<PDFDocumentProxy>;
  getPageMeta(docHash: string, pageNumber: number): Promise<PdfPageMeta>;
  renderThumbnail(docHash: string, pageNumber?: number, targetWidth?: number): Promise<string>;
  renderPageToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg?: number
  ): Promise<{ width: number; height: number }>;
  getTextItems(docHash: string, pageNumber: number): Promise<TextLayerSpan[]>;
  extractAllPagesText(docHash: string): Promise<{ pageNum: number; body: string }[]>;
  getOutline(docHash: string): Promise<PdfOutlineEntry[]>;
  getNativeBitmapUri(docHash: string, pageNumber: number): string | null;
  evictDocument(docHash: string): void;
}

class PdfJsEngine implements PdfEngine {
  private docCache = new Map<string, Promise<PDFDocumentProxy>>();
  private metaCache = new Map<string, PdfPageMeta>();
  private thumbCache = new Map<string, string>();
  private textCache = new Map<string, TextLayerSpan[]>();
  private activeRenders = new WeakMap<HTMLCanvasElement, RenderTask>();
  private renderTokens = new WeakMap<HTMLCanvasElement, number>();

  async loadDocument(docHash: string, bytes?: Uint8Array): Promise<PDFDocumentProxy> {
    const existing = this.docCache.get(docHash);
    if (existing) return existing;

    const promise = (async () => {
      const raw = bytes ?? (await loadDocumentBinary(docHash));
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
    const vp = page.getViewport({ scale: 1 });
    const meta: PdfPageMeta = {
      pageNumber,
      widthPt: vp.width,
      heightPt: vp.height,
      aspectRatio: vp.width / vp.height,
    };
    this.metaCache.set(key, meta);
    return meta;
  }

  async renderThumbnail(
    docHash: string,
    pageNumber = 1,
    targetWidth = 170
  ): Promise<string> {
    const key = `${docHash}:thumb:${pageNumber}:${targetWidth}`;
    const cached = this.thumbCache.get(key);
    if (cached) return cached;

    const doc = await this.loadDocument(docHash);
    const page = await doc.getPage(pageNumber);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = targetWidth / baseVp.width;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale: scale * dpr });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const dataUrl = canvas.toDataURL('image/png');
    setBoundedMap(this.thumbCache, key, dataUrl, PDF_MAX_THUMB_CACHE);
    return dataUrl;
  }

  async renderPageToCanvas(
    docHash: string,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    cssWidth: number,
    rotationDeg = 0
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
      try {
        await prevTask.promise;
      } catch {
        // wait for previous render to settle before touching canvas
      }
    }

    if (this.renderTokens.get(canvas) !== token) {
      return { width: cssWidth, height: cssWidth };
    }

    const doc = await this.loadDocument(docHash);
    if (this.renderTokens.get(canvas) !== token) {
      return { width: cssWidth, height: cssWidth };
    }

    const page: PDFPageProxy = await doc.getPage(pageNumber);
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
    const rawDpr = Math.min(window.devicePixelRatio || 1, 3);
    const maxCanvasSide = 8192;
    const maxCanvasPixels = 36_000_000;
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

    // Render to an offscreen buffer first so zooming or re-rendering never clears or
    // pixel-stretches an incomplete frame on the visible page canvas.
    const offscreen = document.createElement('canvas');
    offscreen.width = pixelW;
    offscreen.height = pixelH;
    const offCtx = offscreen.getContext('2d', { willReadFrequently: true });
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!offCtx || !ctx) {
      offscreen.width = 0;
      offscreen.height = 0;
      return { width: cssWidth, height: cssWidth / (baseVp.width / baseVp.height) };
    }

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
      offscreen.width = 0;
      offscreen.height = 0;
      if (this.activeRenders.get(canvas) === renderTask) {
        this.activeRenders.delete(canvas);
      }
    }

    return {
      width: baseVp.width * scale,
      height: baseVp.height * scale,
    };
  }

  async getTextItems(docHash: string, pageNumber: number): Promise<TextLayerSpan[]> {
    const key = `${docHash}:txt:${pageNumber}`;
    const cached = this.textCache.get(key);
    if (cached) return cached;

    const doc = await this.loadDocument(docHash);
    const page = await doc.getPage(pageNumber);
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
  }

  async extractAllPagesText(docHash: string): Promise<{ pageNum: number; body: string }[]> {
    const doc = await this.loadDocument(docHash);
    const results: { pageNum: number; body: string }[] = [];
    const maxPages = Math.min(doc.numPages, PDF_MAX_INDEX_PAGES);
    for (let p = 1; p <= maxPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const body = content.items
        .map((it) => ('str' in it ? it.str : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100_000);
      results.push({ pageNum: p, body });
    }
    return results;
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
  }
}

export const pdfEngine: PdfEngine = new PdfJsEngine();
