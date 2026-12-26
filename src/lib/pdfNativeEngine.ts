import { invoke } from '@tauri-apps/api/core';
import type {
  OpticalPaintOptions,
  PdfEngine,
  PdfOutlineEntry,
  PdfPageMeta,
  TextLayerSpan,
} from '@/lib/pdfEngine';
import type { PdfTileRect } from '@/lib/pdfVirtualLayout';

const MAX_PDF_DPR = 1.5;
const FULL_PAGE_MAX_PIXELS = 4_000_000;
const EXPORT_MAX_PIXELS = 16_000_000;
const TILE_MAX_SIDE_PX = 2048;
const TILE_MAX_PIXELS = 2_500_000;
const MAX_META_CACHE = 300;
const MAX_THUMB_CACHE = 20;
const MAX_TEXT_CACHE = 12;
const MAX_INDEX_PAGES = 500;

interface NativeDocInfo {
  numPages: number;
  pageAspects?: number[];
  firstPageWidthPt?: number;
  firstPageHeightPt?: number;
}

interface NativeClipRect {
  leftPx: number;
  topPx: number;
  widthPx: number;
  heightPx: number;
}

interface NativeOpticalPaint {
  filter?: string;
  tintOverlay?: string | null;
  tintBlend?: 'multiply' | 'normal';
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

function normalizeOptical(opticalPaint?: OpticalPaintOptions): NativeOpticalPaint | null {
  if (!opticalPaint) return null;
  const hasFilter = Boolean(opticalPaint.filter && opticalPaint.filter !== 'none');
  const hasTint = Boolean(opticalPaint.tintOverlay);
  if (!hasFilter && !hasTint) return null;
  return {
    filter: hasFilter ? opticalPaint.filter : undefined,
    tintOverlay: hasTint ? opticalPaint.tintOverlay : null,
    tintBlend: opticalPaint.tintBlend,
  };
}

function drawRgbaFrameToCanvas(
  canvas: HTMLCanvasElement,
  raw: ArrayBuffer | Uint8Array | number[]
): { width: number; height: number } | null {
  let buf: ArrayBuffer;
  let byteOffset = 0;
  let byteLength = 0;
  if (raw instanceof ArrayBuffer) {
    buf = raw;
    byteLength = raw.byteLength;
  } else if (raw instanceof Uint8Array) {
    buf = raw.buffer as ArrayBuffer;
    byteOffset = raw.byteOffset;
    byteLength = raw.byteLength;
  } else {
    const arr = new Uint8Array(raw);
    buf = arr.buffer;
    byteLength = arr.byteLength;
  }
  if (byteLength < 8) return null;
  const header = new DataView(buf, byteOffset, 8);
  const width = header.getUint32(0, true);
  const height = header.getUint32(4, true);
  const expectedBytes = width * height * 4;
  if (width === 0 || height === 0 || byteLength < 8 + expectedBytes) return null;

  const pixels = new Uint8ClampedArray(buf, byteOffset + 8, expectedBytes);
  const imageData = new ImageData(pixels, width, height);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;
  ctx.putImageData(imageData, 0, 0);
  return { width, height };
}

/**
 * Native PDFium engine backed by Rust's single-threaded streaming worker and
 * zero-`ImageBitmap` raw RGBA IPC frames written straight via `ctx.putImageData`.
 * Optical theme filters/tints execute in-place inside the Rust worker so
 * Chromium allocates zero extra GPU `ImageBitmap` or `ctx.filter` surfaces.
 */
export class NativePdfiumEngine implements PdfEngine {
  private loadedDocs = new Map<string, NativeDocInfo>();
  private pageAspectsCache = new Map<string, Float32Array>();
  private metaCache = new Map<string, PdfPageMeta>();
  private thumbCache = new Map<string, string>();
  private textCache = new Map<string, TextLayerSpan[]>();
  private renderTokens = new WeakMap<HTMLCanvasElement, number>();

  async loadDocument(docHash: string): Promise<never> {
    const existing = this.loadedDocs.get(docHash);
    if (existing) {
      this.loadedDocs.delete(docHash);
      this.loadedDocs.set(docHash, existing);
      return existing as unknown as never;
    }
    const info = await invoke<NativeDocInfo>('pdf_native_doc_info', { docHash });
    this.loadedDocs.set(docHash, info);
    if (Array.isArray(info.pageAspects) && info.pageAspects.length > 0) {
      this.pageAspectsCache.set(docHash, new Float32Array(info.pageAspects));
    }
    if (
      typeof info.firstPageWidthPt === 'number' &&
      info.firstPageWidthPt > 0 &&
      typeof info.firstPageHeightPt === 'number' &&
      info.firstPageHeightPt > 0
    ) {
      setBounded(
        this.metaCache,
        `${docHash}:1`,
        {
          pageNumber: 1,
          widthPt: info.firstPageWidthPt,
          heightPt: info.firstPageHeightPt,
          aspectRatio: info.firstPageWidthPt / Math.max(1, info.firstPageHeightPt),
        },
        MAX_META_CACHE
      );
    }
    return info as unknown as never;
  }

  getPreloadedPageAspects(docHash: string): Float32Array | null {
    return this.pageAspectsCache.get(docHash) ?? null;
  }

  async indexDocumentSearchNative(
    docHash: string,
    searchableTitle: string,
    maxPages = 20_000
  ): Promise<boolean> {
    if (!this.loadedDocs.has(docHash)) return false;
    await invoke<number>('pdf_native_index_search', {
      docHash,
      searchableTitle,
      maxPages,
    });
    return true;
  }

  hasLoadedDocument(docHash: string): boolean {
    return this.loadedDocs.has(docHash);
  }

  setPriorityFocusPage(_docHash: string, _pageNumber: number): void {
    // Worker already prioritizes foreground render slots over background work
  }

  async waitForIdleForeground(): Promise<void> {
    // Stage 0 keeps background FTS off PDFium until Stage 1
  }

  private async getPageMetaForRender(docHash: string, pageNumber: number): Promise<PdfPageMeta> {
    const cached = this.metaCache.get(`${docHash}:${pageNumber}`);
    if (cached) return cached;
    const preloaded = this.pageAspectsCache.get(docHash);
    const ratio = preloaded?.[pageNumber - 1];
    if (typeof ratio === 'number' && ratio > 0) {
      // renderPageToCanvas only needs aspect ratio; avoid an extra IPC round-trip per scrolled page
      return {
        pageNumber,
        widthPt: 612,
        heightPt: 612 / ratio,
        aspectRatio: ratio,
      };
    }
    return this.getPageMeta(docHash, pageNumber);
  }

  async getPageMeta(docHash: string, pageNumber: number): Promise<PdfPageMeta> {
    const key = `${docHash}:${pageNumber}`;
    const cached = this.metaCache.get(key);
    if (cached) return cached;
    const meta = await invoke<PdfPageMeta>('pdf_native_page_meta', { docHash, pageNumber });
    setBounded(this.metaCache, key, meta, MAX_META_CACHE);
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

    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const widthPx = Math.max(64, Math.round(targetWidth * dpr));
    const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('pdf_native_render_rgba', {
      docHash,
      pageNumber,
      widthPx,
      rotationDeg: 0,
      clip: null,
      optical: null,
    });
    const canvas = document.createElement('canvas');
    try {
      const drawn = drawRgbaFrameToCanvas(canvas, raw);
      if (!drawn) return '';
      let dataUrl = canvas.toDataURL('image/webp', 0.78);
      if (!dataUrl.startsWith('data:image/webp')) {
        dataUrl = canvas.toDataURL('image/png');
      }
      setBounded(this.thumbCache, key, dataUrl, MAX_THUMB_CACHE);
      return dataUrl;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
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

    const meta = await this.getPageMetaForRender(docHash, pageNumber);
    if (this.renderTokens.get(canvas) !== token) {
      return { width: cssWidth, height: cssWidth };
    }
    const rotated = Math.abs(rotationDeg % 180) === 90;
    const baseW = rotated ? meta.heightPt : meta.widthPt;
    const baseH = rotated ? meta.widthPt : meta.heightPt;
    const aspect = baseW / Math.max(1, baseH);
    const cssHeight = cssWidth / Math.max(0.35, aspect);

    const rawDpr = options?.isBackgroundNeighbor
      ? 1
      : Math.min(window.devicePixelRatio || 1, MAX_PDF_DPR);
    const maxPixels =
      typeof maxPixelsOverride === 'number' && maxPixelsOverride > 0
        ? Math.min(EXPORT_MAX_PIXELS, Math.max(16_384, Math.round(maxPixelsOverride)))
        : FULL_PAGE_MAX_PIXELS;
    let widthPx = Math.max(16, Math.round(cssWidth * rawDpr));
    let heightPx = Math.max(16, Math.round(cssHeight * rawDpr));
    if (widthPx * heightPx > maxPixels) {
      const s = Math.sqrt(maxPixels / (widthPx * heightPx));
      widthPx = Math.max(16, Math.round(widthPx * s));
      heightPx = Math.max(16, Math.round(heightPx * s));
    }

    let raw: ArrayBuffer | Uint8Array | number[];
    try {
      raw = await invoke<ArrayBuffer | Uint8Array | number[]>('pdf_native_render_rgba', {
        docHash,
        pageNumber,
        widthPx,
        rotationDeg,
        clip: null,
        optical: normalizeOptical(options?.opticalPaint),
        maxPixels: maxPixelsOverride ? maxPixels : null,
        safeMode: Boolean(options?.safeMode),
      });
    } catch (err) {
      if (String(err).includes('Render superseded')) {
        return { width: cssWidth, height: cssHeight };
      }
      throw err;
    }
    if (this.renderTokens.get(canvas) !== token) {
      return { width: cssWidth, height: cssHeight };
    }

    drawRgbaFrameToCanvas(canvas, raw);
    return { width: cssWidth, height: cssHeight };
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

    const rawDpr = Math.min(window.devicePixelRatio || 1, MAX_PDF_DPR);
    const desiredW = tile.widthCss * rawDpr;
    const desiredH = tile.heightCss * rawDpr;
    const sideCap = Math.min(
      TILE_MAX_SIDE_PX / Math.max(1, desiredW),
      TILE_MAX_SIDE_PX / Math.max(1, desiredH)
    );
    const areaCap = Math.sqrt(TILE_MAX_PIXELS / Math.max(1, desiredW * desiredH));
    const effectiveDpr = rawDpr * Math.min(1, sideCap, areaCap);

    const fullWidthPx = Math.max(16, Math.round(cssWidth * effectiveDpr));
    const clip: NativeClipRect = {
      leftPx: Math.max(0, Math.round(tile.xCss * effectiveDpr)),
      topPx: Math.max(0, Math.round(tile.yCss * effectiveDpr)),
      widthPx: Math.max(1, Math.min(TILE_MAX_SIDE_PX, Math.round(tile.widthCss * effectiveDpr))),
      heightPx: Math.max(1, Math.min(TILE_MAX_SIDE_PX, Math.round(tile.heightCss * effectiveDpr))),
    };

    let raw: ArrayBuffer | Uint8Array | number[];
    try {
      raw = await invoke<ArrayBuffer | Uint8Array | number[]>('pdf_native_render_rgba', {
        docHash,
        pageNumber,
        widthPx: fullWidthPx,
        rotationDeg,
        clip,
        optical: normalizeOptical(opticalPaint),
      });
    } catch (err) {
      if (String(err).includes('Render superseded')) return;
      throw err;
    }
    if (this.renderTokens.get(canvas) !== token) return;

    const drawn = drawRgbaFrameToCanvas(canvas, raw);
    if (drawn) onCommitRect?.(tile);
  }

  async getTextItems(
    docHash: string,
    pageNumber: number,
    rotationDeg = 0
  ): Promise<TextLayerSpan[]> {
    const key = `${docHash}:txt:${pageNumber}:${rotationDeg}`;
    const cached = this.textCache.get(key);
    if (cached) return cached;
    const spans = await invoke<TextLayerSpan[]>('pdf_native_text_spans', {
      docHash,
      pageNumber,
      rotationDeg,
    });
    setBounded(this.textCache, key, spans, MAX_TEXT_CACHE);
    return spans;
  }

  async extractPagesTextRange(
    docHash: string,
    startPage: number,
    endPage: number
  ): Promise<{ pageNum: number; body: string }[]> {
    if (!this.loadedDocs.has(docHash)) return [];
    const safeStart = Math.max(1, Math.round(startPage));
    const safeEnd = Math.round(endPage);
    if (safeEnd < safeStart) return [];
    return await invoke<{ pageNum: number; body: string }[]>(
      'pdf_native_extract_pages_range',
      { docHash, startPage: safeStart, endPage: safeEnd }
    );
  }

  async extractAllPagesText(
    docHash: string
  ): Promise<{ pageNum: number; body: string }[]> {
    const info = await this.loadDocument(docHash) as unknown as NativeDocInfo;
    const maxPages = Math.min(info.numPages || 0, MAX_INDEX_PAGES);
    if (maxPages < 1) return [];
    return await this.extractPagesTextRange(docHash, 1, maxPages);
  }

  async getOutline(docHash: string): Promise<PdfOutlineEntry[]> {
    return await invoke<PdfOutlineEntry[]>('pdf_native_outline', { docHash });
  }

  getNativeBitmapUri(_docHash: string, _pageNumber: number): string | null {
    return null;
  }

  cleanupDocument(_docHash?: string, _keepLoadedFonts?: boolean): void {
    // PDFium keeps minimal per-page cache and drops on evict/prune
  }

  evictDocument(docHash: string): void {
    this.loadedDocs.delete(docHash);
    this.pageAspectsCache.delete(docHash);
    for (const k of this.metaCache.keys()) {
      if (k.startsWith(`${docHash}:`)) this.metaCache.delete(k);
    }
    for (const k of this.thumbCache.keys()) {
      if (k.startsWith(`${docHash}:`)) this.thumbCache.delete(k);
    }
    for (const k of this.textCache.keys()) {
      if (k.startsWith(`${docHash}:`)) this.textCache.delete(k);
    }
    void invoke('pdf_native_evict', { docHash }).catch(() => {});
  }

  pruneInactiveDocuments(keepDocHashes: Iterable<string>, maxKeep = 1): string[] {
    const keepList: string[] = [];
    for (const h of keepDocHashes) {
      if (!h || keepList.includes(h)) continue;
      keepList.push(h);
      if (keepList.length >= Math.max(0, maxKeep)) break;
    }
    const keepSet = new Set(keepList);
    const evicted: string[] = [];
    for (const hash of Array.from(this.loadedDocs.keys())) {
      if (!keepSet.has(hash)) {
        this.loadedDocs.delete(hash);
        this.pageAspectsCache.delete(hash);
        for (const k of this.metaCache.keys()) {
          if (k.startsWith(`${hash}:`)) this.metaCache.delete(k);
        }
        for (const k of this.thumbCache.keys()) {
          if (k.startsWith(`${hash}:`)) this.thumbCache.delete(k);
        }
        for (const k of this.textCache.keys()) {
          if (k.startsWith(`${hash}:`)) this.textCache.delete(k);
        }
        evicted.push(hash);
      }
    }
    void invoke('pdf_native_prune', { keepHashes: keepList, maxKeep }).catch(() => {});
    return evicted;
  }
}
