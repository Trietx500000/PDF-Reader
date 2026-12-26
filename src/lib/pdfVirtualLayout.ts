export const MAX_SAFE_SCROLL_HEIGHT_PX = 10_000_000;

export interface VirtualStackLayout {
  count: number;
  heights: Float64Array;
  rawTops: Float64Array;
  rawTotalHeight: number;
  trackHeight: number;
  compressionRatio: number;
  gapPx: number;
}

export interface VirtualWindowSlice {
  startIdx: number;
  endIdx: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  trackHeightPx: number;
}

/**
 * Builds cumulative Y positions for an arbitrarily large list of pages (e.g. 10,000+)
 * in < 1 ms using Float64Arrays, and engages linear track compression when zoomed stack
 * height exceeds Blink/WebKit's safe scroll container ceiling.
 */
export function buildVirtualStackLayout(params: {
  keys: readonly string[];
  defaultAspectRatio: number;
  pageWidthPx: number;
  gapPx?: number;
  aspectOverrides?: ReadonlyMap<string, number>;
  insertedAspects?: ReadonlyMap<string, number>;
  entryAspects?: Float32Array | readonly number[] | null;
}): VirtualStackLayout {
  const count = params.keys.length;
  const gapPx = params.gapPx ?? 24;
  const width = Math.max(120, params.pageWidthPx);
  const fallbackRatio = Math.max(0.35, Math.min(3.0, params.defaultAspectRatio || 0.77));

  const heights = new Float64Array(count);
  const rawTops = new Float64Array(count);

  let y = 0;
  for (let i = 0; i < count; i++) {
    const key = params.keys[i];
    const pre = params.entryAspects?.[i];
    const ratio =
      params.insertedAspects?.get(key) ??
      params.aspectOverrides?.get(key) ??
      (typeof pre === 'number' && pre > 0 ? pre : undefined) ??
      fallbackRatio;
    const h = Math.max(80, Math.round(width / Math.max(0.35, ratio)));
    heights[i] = h;
    rawTops[i] = y;
    y += h + (i + 1 < count ? gapPx : 0);
  }

  const rawTotalHeight = y;
  const compressed = rawTotalHeight > MAX_SAFE_SCROLL_HEIGHT_PX;
  const trackHeight = compressed ? MAX_SAFE_SCROLL_HEIGHT_PX : rawTotalHeight;
  const compressionRatio =
    compressed && rawTotalHeight > 0 ? MAX_SAFE_SCROLL_HEIGHT_PX / rawTotalHeight : 1;

  return {
    count,
    heights,
    rawTops,
    rawTotalHeight,
    trackHeight,
    compressionRatio,
    gapPx,
  };
}

function mapScrollToRawY(
  layout: VirtualStackLayout,
  contentScrollTop: number,
  viewportHeight: number
): number {
  if (layout.count === 0) return 0;
  if (layout.compressionRatio >= 1) return Math.max(0, contentScrollTop);
  const maxTrackScroll = Math.max(1, layout.trackHeight - Math.max(1, viewportHeight));
  const maxRawScroll = Math.max(1, layout.rawTotalHeight - Math.max(1, viewportHeight));
  const clamped = Math.max(0, Math.min(maxTrackScroll, contentScrollTop));
  return (clamped / maxTrackScroll) * maxRawScroll;
}

/**
 * Binary-searches the lowest page index whose bottom edge reaches `rawY`.
 */
export function findPageIndexAtRawY(layout: VirtualStackLayout, rawY: number): number {
  const { count, rawTops, heights } = layout;
  if (count === 0) return 0;
  if (rawY <= 0) return 0;

  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const bottom = rawTops[mid] + heights[mid] + layout.gapPx;
    if (bottom <= rawY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function findVisibleWindow(
  layout: VirtualStackLayout,
  scrollTop: number,
  viewportHeight: number,
  paddingTopPx = 24,
  overscan = 2
): VirtualWindowSlice {
  if (layout.count === 0) {
    return { startIdx: 0, endIdx: -1, topSpacerPx: 0, bottomSpacerPx: 0, trackHeightPx: 0 };
  }

  const vpH = Math.max(200, viewportHeight);
  const contentScroll = Math.max(0, scrollTop - paddingTopPx);
  const rawViewTop = mapScrollToRawY(layout, contentScroll, vpH);
  const rawViewBottom = rawViewTop + vpH;

  const firstVisible = findPageIndexAtRawY(layout, rawViewTop);
  let lastVisible = findPageIndexAtRawY(layout, rawViewBottom);
  while (
    lastVisible + 1 < layout.count &&
    layout.rawTops[lastVisible + 1] <= rawViewBottom
  ) {
    lastVisible += 1;
  }

  const startIdx = Math.max(0, firstVisible - overscan);
  const endIdx = Math.min(layout.count - 1, lastVisible + overscan);

  const sliceTopRaw = layout.rawTops[startIdx];
  const sliceBottomRaw = layout.rawTops[endIdx] + layout.heights[endIdx];
  const sliceHeight = sliceBottomRaw - sliceTopRaw;

  if (layout.compressionRatio >= 1) {
    return {
      startIdx,
      endIdx,
      topSpacerPx: sliceTopRaw,
      bottomSpacerPx: Math.max(0, layout.rawTotalHeight - sliceBottomRaw),
      trackHeightPx: layout.trackHeight,
    };
  }

  const desiredTopSpacer = Math.round(contentScroll - (rawViewTop - sliceTopRaw));
  const maxTopSpacer = Math.max(0, layout.trackHeight - sliceHeight);
  const topSpacerPx = Math.max(0, Math.min(maxTopSpacer, desiredTopSpacer));
  const bottomSpacerPx = Math.max(0, layout.trackHeight - topSpacerPx - sliceHeight);

  return {
    startIdx,
    endIdx,
    topSpacerPx,
    bottomSpacerPx,
    trackHeightPx: layout.trackHeight,
  };
}

export function findCenterPageAndOffset(
  layout: VirtualStackLayout,
  scrollTop: number,
  viewportHeight: number,
  paddingTopPx = 24
): { pageNum: number; scrollPageOffset: number } {
  if (layout.count === 0) {
    return { pageNum: 1, scrollPageOffset: 0 };
  }

  const vpH = Math.max(1, viewportHeight);
  const contentScroll = Math.max(0, scrollTop - paddingTopPx);
  const rawViewTop = mapScrollToRawY(layout, contentScroll, vpH);
  const rawMid = rawViewTop + vpH * 0.42;
  const idx = findPageIndexAtRawY(layout, rawMid);
  const pageTop = layout.rawTops[idx];
  const pageH = Math.max(1, layout.heights[idx]);
  const topAnchor = rawViewTop + 24;
  const offsetRatio = Math.max(0, Math.min(1, (topAnchor - pageTop) / pageH));

  return {
    pageNum: idx + 1,
    scrollPageOffset: offsetRatio,
  };
}

export function getScrollTopForPage(
  layout: VirtualStackLayout,
  pageNum: number,
  pageOffsetRatio = 0,
  viewportHeight = 800,
  paddingTopPx = 24
): number {
  if (layout.count === 0) return 0;
  const idx = Math.max(0, Math.min(layout.count - 1, Math.round(pageNum) - 1));
  const clampedOffset = Math.max(0, Math.min(1, pageOffsetRatio));
  const rawAnchor = Math.max(
    0,
    layout.rawTops[idx] + clampedOffset * layout.heights[idx] - 24
  );

  if (layout.compressionRatio >= 1) {
    return Math.round(Math.max(0, paddingTopPx + rawAnchor));
  }

  const maxTrackScroll = Math.max(1, layout.trackHeight - Math.max(1, viewportHeight));
  const maxRawScroll = Math.max(1, layout.rawTotalHeight - Math.max(1, viewportHeight));
  const trackPos = (Math.min(maxRawScroll, rawAnchor) / maxRawScroll) * maxTrackScroll;
  return Math.round(Math.max(0, paddingTopPx + trackPos));
}

export interface ScrollAnchor {
  pageIndex: number;
  pageFraction: number;
  viewportOffsetPx: number;
}

/**
 * Captures the exact page and vertical fraction currently aligned with the viewport focal line
 * so zooming, container resizes, or aspect-ratio updates keep the reader locked on the same content.
 */
export function captureScrollAnchor(
  layout: VirtualStackLayout,
  scrollTop: number,
  viewportHeight: number,
  paddingTopPx = 24,
  focusOffsetPx?: number
): ScrollAnchor {
  if (layout.count === 0) {
    return { pageIndex: 0, pageFraction: 0, viewportOffsetPx: 0 };
  }
  const vpH = Math.max(1, viewportHeight);
  const contentScroll = Math.max(0, scrollTop - paddingTopPx);
  if (contentScroll <= 0.5 && focusOffsetPx === undefined) {
    return { pageIndex: 0, pageFraction: 0, viewportOffsetPx: 0 };
  }

  const rawViewTop = mapScrollToRawY(layout, contentScroll, vpH);
  const viewportOffsetPx =
    focusOffsetPx !== undefined
      ? Math.max(0, Math.min(vpH, focusOffsetPx))
      : Math.min(vpH * 0.42, rawViewTop);
  const rawFocusY = rawViewTop + viewportOffsetPx;
  const pageIndex = findPageIndexAtRawY(layout, rawFocusY);
  const pageH = Math.max(1, layout.heights[pageIndex]);
  const pageFraction = Math.max(
    0,
    Math.min(1.05, (rawFocusY - layout.rawTops[pageIndex]) / pageH)
  );
  return { pageIndex, pageFraction, viewportOffsetPx };
}

/**
 * Projects a previously captured ScrollAnchor onto an updated VirtualStackLayout (e.g. after zoom).
 */
export function resolveScrollTopForAnchor(
  layout: VirtualStackLayout,
  anchor: ScrollAnchor,
  viewportHeight: number,
  paddingTopPx = 24,
  paddingBottomPx = 112
): number {
  if (layout.count === 0) return 0;
  if (anchor.pageIndex <= 0 && anchor.pageFraction <= 0 && anchor.viewportOffsetPx <= 0) {
    return 0;
  }

  const vpH = Math.max(1, viewportHeight);
  const idx = Math.max(0, Math.min(layout.count - 1, anchor.pageIndex));
  const newFocusY =
    layout.rawTops[idx] + Math.max(0, anchor.pageFraction) * layout.heights[idx];
  const rawAnchor = Math.max(0, newFocusY - anchor.viewportOffsetPx);
  const maxRawScroll = Math.max(0, layout.rawTotalHeight + paddingBottomPx - vpH);
  const clampedRaw = Math.min(maxRawScroll, rawAnchor);

  if (layout.compressionRatio >= 1) {
    return Math.round(Math.max(0, paddingTopPx + clampedRaw));
  }

  const maxTrackScroll = Math.max(1, layout.trackHeight - vpH);
  const maxCompressedRaw = Math.max(1, layout.rawTotalHeight - vpH);
  const trackPos = (Math.min(maxCompressedRaw, clampedRaw) / maxCompressedRaw) * maxTrackScroll;
  return Math.round(Math.max(0, paddingTopPx + trackPos));
}

export interface FixedGridWindow {
  startIdx: number;
  endIdx: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
}

/**
 * Computes visible index window for fixed-row virtualized grids and sidebars
 * (`TocSidebar` with columns=1, `PageOrganizerModal` with columns=2..4).
 */
export function computeFixedGridWindow(params: {
  itemCount: number;
  columns: number;
  rowHeightPx: number;
  scrollTop: number;
  viewportHeight: number;
  overscanRows?: number;
}): FixedGridWindow {
  const { itemCount, rowHeightPx, scrollTop, viewportHeight } = params;
  const cols = Math.max(1, params.columns);
  const overscan = params.overscanRows ?? 2;
  if (itemCount === 0) {
    return { startIdx: 0, endIdx: -1, topSpacerPx: 0, bottomSpacerPx: 0 };
  }

  const totalRows = Math.ceil(itemCount / cols);
  const firstRow = Math.max(0, Math.floor(Math.max(0, scrollTop) / rowHeightPx) - overscan);
  const lastRow = Math.min(
    totalRows - 1,
    Math.ceil((Math.max(0, scrollTop) + Math.max(100, viewportHeight)) / rowHeightPx) + overscan
  );

  const startIdx = firstRow * cols;
  const endIdx = Math.min(itemCount - 1, (lastRow + 1) * cols - 1);
  const topSpacerPx = firstRow * rowHeightPx;
  const bottomSpacerPx = Math.max(0, (totalRows - 1 - lastRow) * rowHeightPx);

  return { startIdx, endIdx, topSpacerPx, bottomSpacerPx };
}

export const FULL_RENDER_HIGH_ZOOM_THRESHOLD = 1.35;
export const TILE_RENDER_ZOOM_THRESHOLD = 1.35;
export const TILE_MAX_SIDE_PX = 2048;
export const TILE_MAX_PIXELS = 2_500_000;
export const TILED_BASE_MAX_PIXELS = 750_000;

/**
 * Adaptive full-page overscan: keep 1 neighbor page warm only on standard-DPR
 * normal reading zooms, and drop to 0 at high DPR or zoomed-in views.
 */
export function computeFullRenderOverscan(zoom: number, dpr = 1): number {
  return zoom > FULL_RENDER_HIGH_ZOOM_THRESHOLD || dpr >= 1.5 ? 0 : 1;
}

export interface PdfTileRect {
  xCss: number;
  yCss: number;
  widthCss: number;
  heightCss: number;
}

/**
 * Decide whether a page should switch from full-page rasterization to a
 * low-res base canvas + viewport-clipped high-res tile canvas.
 */
export function shouldUseTiledRender(
  zoom: number,
  pageWidthPx: number,
  pageHeightPx: number,
  dpr = 1
): boolean {
  if (zoom <= TILE_RENDER_ZOOM_THRESHOLD) return false;
  const safeDpr = Math.max(1, Math.min(2, dpr));
  const scaledW = pageWidthPx * safeDpr;
  const scaledH = pageHeightPx * safeDpr;
  return (
    scaledW * scaledH > TILE_MAX_PIXELS ||
    scaledW > 2200 ||
    scaledH > 2200
  );
}

/**
 * Compute a single viewport-clipped tile rectangle in page-local CSS pixels,
 * padded slightly for smooth panning and clamped to page boundaries.
 */
export function computeVisibleTileRect(params: {
  pageWidthPx: number;
  pageHeightPx: number;
  visibleLeftPx: number;
  visibleTopPx: number;
  visibleRightPx: number;
  visibleBottomPx: number;
  paddingPx?: number;
}): PdfTileRect | null {
  const { pageWidthPx, pageHeightPx } = params;
  if (
    !Number.isFinite(pageWidthPx) ||
    !Number.isFinite(pageHeightPx) ||
    pageWidthPx <= 0 ||
    pageHeightPx <= 0
  ) {
    return null;
  }
  const pad = Math.max(0, params.paddingPx ?? 96);
  const left = Math.max(0, Math.floor(params.visibleLeftPx - pad));
  const top = Math.max(0, Math.floor(params.visibleTopPx - pad));
  const right = Math.min(Math.ceil(pageWidthPx), Math.ceil(params.visibleRightPx + pad));
  const bottom = Math.min(Math.ceil(pageHeightPx), Math.ceil(params.visibleBottomPx + pad));

  const widthCss = right - left;
  const heightCss = bottom - top;
  if (widthCss <= 1 || heightCss <= 1) return null;

  return { xCss: left, yCss: top, widthCss, heightCss };
}
