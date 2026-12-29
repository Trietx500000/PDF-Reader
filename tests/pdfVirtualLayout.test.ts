import { describe, expect, test } from 'bun:test';
import {
  MAX_SAFE_SCROLL_HEIGHT_PX,
  buildVirtualStackLayout,
  captureScrollAnchor,
  computeFixedGridWindow,
  computeFullRenderOverscan,
  computeVisibleTileRect,
  findCenterPageAndOffset,
  findVisibleWindow,
  getScrollTopForPage,
  resolveScrollTopForAnchor,
  shouldUseTiledRender,
} from '@/lib/pdfVirtualLayout';

describe('10,000+ page virtual layout', () => {
  const keys10k = Array.from({ length: 10_000 }, (_, i) => `pdf:${i}`);

  test('computes 10,000-page layout rapidly and mounts O(1) pages across scroll', () => {
    const startMs = performance.now();
    const layout = buildVirtualStackLayout({
      keys: keys10k,
      defaultAspectRatio: 0.77,
      pageWidthPx: 800,
      gapPx: 24,
    });
    const elapsedMs = performance.now() - startMs;

    expect(layout.count).toBe(10_000);
    expect(elapsedMs).toBeLessThan(50);

    for (const scrollTop of [0, layout.trackHeight * 0.5, layout.trackHeight - 900]) {
      const win = findVisibleWindow(layout, scrollTop, 900, 24, 2);
      const mountedCount = win.endIdx - win.startIdx + 1;
      expect(mountedCount).toBeGreaterThan(0);
      expect(mountedCount).toBeLessThanOrEqual(8);
    }
  });

  test('round-trips jump scroll position and center-page detection for page 8542', () => {
    const layout = buildVirtualStackLayout({
      keys: keys10k,
      defaultAspectRatio: 0.77,
      pageWidthPx: 780,
      gapPx: 24,
    });

    const targetScroll = getScrollTopForPage(layout, 8542, 0.25, 900, 32);
    const detected = findCenterPageAndOffset(layout, targetScroll, 900, 32);
    expect(detected.pageNum).toBeGreaterThanOrEqual(8542);
    expect(detected.pageNum).toBeLessThanOrEqual(8543);
  });

  test('engages track height compression cleanly when zoomed stack exceeds 10M px', () => {
    const layout = buildVirtualStackLayout({
      keys: keys10k,
      defaultAspectRatio: 0.5,
      pageWidthPx: 2400, // ~4800px height/page => ~48M px raw total height
      gapPx: 24,
    });

    expect(layout.rawTotalHeight).toBeGreaterThan(MAX_SAFE_SCROLL_HEIGHT_PX);
    expect(layout.trackHeight).toBe(MAX_SAFE_SCROLL_HEIGHT_PX);
    expect(layout.compressionRatio).toBeLessThan(1);

    const endScroll = getScrollTopForPage(layout, 9999, 0, 900, 24);
    expect(endScroll).toBeLessThanOrEqual(MAX_SAFE_SCROLL_HEIGHT_PX + 24);
    const win = findVisibleWindow(layout, endScroll, 900, 24, 2);
    expect(win.endIdx).toBeGreaterThanOrEqual(9997);
    expect(win.endIdx - win.startIdx + 1).toBeLessThanOrEqual(8);
  });

  test('computeFixedGridWindow slices sidebar & organizer rows accurately for 10,000 entries', () => {
    const sidebarWin = computeFixedGridWindow({
      itemCount: 10_000,
      columns: 1,
      rowHeightPx: 136,
      scrollTop: 5000 * 136,
      viewportHeight: 680,
      overscanRows: 2,
    });
    expect(sidebarWin.startIdx).toBe(4998);
    expect(sidebarWin.endIdx - sidebarWin.startIdx + 1).toBeLessThanOrEqual(11);

    const organizerWin = computeFixedGridWindow({
      itemCount: 10_000,
      columns: 4,
      rowHeightPx: 224,
      scrollTop: 1000 * 224,
      viewportHeight: 600,
      overscanRows: 1,
    });
    expect(organizerWin.endIdx - organizerWin.startIdx + 1).toBeLessThanOrEqual(24);
  });

  test('zoom in and zoom out keep current page and sub-page line anchored', () => {
    const layout1x = buildVirtualStackLayout({
      keys: keys10k,
      defaultAspectRatio: 0.77,
      pageWidthPx: 780,
      gapPx: 24,
    });
    const layout2x = buildVirtualStackLayout({
      keys: keys10k,
      defaultAspectRatio: 0.77,
      pageWidthPx: 1560,
      gapPx: 24,
    });
    const layoutHalf = buildVirtualStackLayout({
      keys: keys10k,
      defaultAspectRatio: 0.77,
      pageWidthPx: 420,
      gapPx: 24,
    });

    // Top of document stays pinned at scrollTop = 0 across zoom
    const topAnchor = captureScrollAnchor(layout1x, 0, 820, 24);
    expect(resolveScrollTopForAnchor(layout2x, topAnchor, 820, 24)).toBe(0);

    // Mid-book page 50 stays locked on page 50 across 1x -> 2x -> 0.54x zoom
    const startTop = getScrollTopForPage(layout1x, 50, 0.35, 820, 24);
    const midAnchor = captureScrollAnchor(layout1x, startTop, 820, 24);

    const zoomedInTop = resolveScrollTopForAnchor(layout2x, midAnchor, 820, 24);
    expect(findCenterPageAndOffset(layout2x, zoomedInTop, 820, 24).pageNum).toBe(50);

    const zoomedOutTop = resolveScrollTopForAnchor(layoutHalf, midAnchor, 820, 24);
    expect(findCenterPageAndOffset(layoutHalf, zoomedOutTop, 820, 24).pageNum).toBe(50);
  });

  test('zooming into compressed 10,000-page layout stays anchored at page 8542', () => {
    const normalLayout = buildVirtualStackLayout({
      keys: keys10k,
      defaultAspectRatio: 0.65,
      pageWidthPx: 780,
      gapPx: 24,
    });
    const compressedZoomed = buildVirtualStackLayout({
      keys: keys10k,
      defaultAspectRatio: 0.5,
      pageWidthPx: 2400, // exceeds MAX_SAFE_SCROLL_HEIGHT_PX -> compression engaged
      gapPx: 24,
    });

    const page8542Top = getScrollTopForPage(normalLayout, 8542, 0.4, 900, 24);
    const anchor = captureScrollAnchor(normalLayout, page8542Top, 900, 24);
    const zoomedTop = resolveScrollTopForAnchor(compressedZoomed, anchor, 900, 24);
    const detected = findCenterPageAndOffset(compressedZoomed, zoomedTop, 900, 24);
    expect(detected.pageNum).toBe(8542);
  });

  test('captureScrollAnchor honors explicit cursor focusOffsetPx when zooming under pointer', () => {
    const baseKeys = Array.from({ length: 20 }, (_, i) => `pdf:${i}`);
    const layout1x = buildVirtualStackLayout({
      keys: baseKeys,
      defaultAspectRatio: 0.77,
      pageWidthPx: 700,
      gapPx: 24,
    });
    const layout2x = buildVirtualStackLayout({
      keys: baseKeys,
      defaultAspectRatio: 0.77,
      pageWidthPx: 1400,
      gapPx: 24,
    });

    const scrollTop = 1200;
    const cursorY = 620;
    const anchor = captureScrollAnchor(layout1x, scrollTop, 800, 24, cursorY);
    expect(anchor.viewportOffsetPx).toBe(cursorY);

    const beforeRawY = scrollTop - 24 + cursorY;
    const nextScrollTop = resolveScrollTopForAnchor(layout2x, anchor, 800, 24);
    const afterRawY = nextScrollTop - 24 + cursorY;
    const beforePageTop = layout1x.rawTops[anchor.pageIndex];
    const beforeFrac = (beforeRawY - beforePageTop) / layout1x.heights[anchor.pageIndex];
    const afterPageTop = layout2x.rawTops[anchor.pageIndex];
    const afterFrac = (afterRawY - afterPageTop) / layout2x.heights[anchor.pageIndex];
    expect(Math.abs(beforeFrac - afterFrac)).toBeLessThan(0.01);
  });

  test('computeFullRenderOverscan drops neighbor pre-render at high zoom or high DPR', () => {
    expect(computeFullRenderOverscan(1.0, 1)).toBe(1);
    expect(computeFullRenderOverscan(1.35, 1)).toBe(1);
    expect(computeFullRenderOverscan(1.36, 1)).toBe(0);
    expect(computeFullRenderOverscan(1.0, 1.5)).toBe(0);
    expect(computeFullRenderOverscan(2.5, 1)).toBe(0);
  });

  test('shouldUseTiledRender activates only when zoomed past threshold on large canvases', () => {
    expect(shouldUseTiledRender(1.0, 800, 1040, 2)).toBe(false);
    expect(shouldUseTiledRender(1.35, 1400, 1820, 2)).toBe(false);
    // Zoomed past 1.35 on a normal desktop page at 2x DPR => tiled
    expect(shouldUseTiledRender(1.5, 1600, 2080, 2)).toBe(true);
    // Very small page stays untiled even at 2x zoom
    expect(shouldUseTiledRender(2.0, 400, 500, 1)).toBe(false);
  });

  test('computeVisibleTileRect pads and clamps cleanly to page bounds', () => {
    const tile = computeVisibleTileRect({
      pageWidthPx: 1600,
      pageHeightPx: 2200,
      visibleLeftPx: -20,
      visibleTopPx: 500,
      visibleRightPx: 900,
      visibleBottomPx: 1200,
      paddingPx: 100,
    });
    expect(tile).toEqual({
      xCss: 0,
      yCss: 400,
      widthCss: 1000,
      heightCss: 900,
    });

    const offscreen = computeVisibleTileRect({
      pageWidthPx: 1600,
      pageHeightPx: 2200,
      visibleLeftPx: 1800,
      visibleTopPx: 0,
      visibleRightPx: 2400,
      visibleBottomPx: 900,
    });
    expect(offscreen).toBeNull();
  });

  test('jumping 59 -> 10,000 -> 59 stays aligned at top of page 10,000 even under 250% compressed track', () => {
    for (const pageWidthPx of [800, 2000]) {
      const layout = buildVirtualStackLayout({
        keys: keys10k,
        defaultAspectRatio: 0.77,
        pageWidthPx,
        gapPx: 24,
      });
      const vpH = 800;
      const padTop = 24;

      // Start at page 59
      const scroll59 = getScrollTopForPage(layout, 59, 0, vpH, padTop);
      expect(findCenterPageAndOffset(layout, scroll59, vpH, padTop).pageNum).toBe(59);

      // Jump straight to page 10,000 (top of last page)
      const scroll10k = getScrollTopForPage(layout, 10_000, 0, vpH, padTop);
      expect(findCenterPageAndOffset(layout, scroll10k, vpH, padTop).pageNum).toBe(10_000);

      const win10k = findVisibleWindow(layout, scroll10k, vpH, padTop, 2);
      expect(win10k.endIdx).toBe(9_999);
      // Verify page 10,000 DOM top position is NOT clamped upward by >1,000px
      const page10kDomTop =
        padTop + win10k.topSpacerPx + (layout.rawTops[9_999] - layout.rawTops[win10k.startIdx]);
      // Expected DOM top is `scroll10k + 24` (the 24px head margin applied by getScrollTopForPage)
      expect(Math.abs(page10kDomTop - (scroll10k + 24))).toBeLessThanOrEqual(4);

      // Jump back to page 59
      const back59 = getScrollTopForPage(layout, 59, 0, vpH, padTop);
      expect(findCenterPageAndOffset(layout, back59, vpH, padTop).pageNum).toBe(59);
    }
  });
});
