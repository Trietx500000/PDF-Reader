import { describe, expect, test } from 'bun:test';
import {
  MAX_SAFE_SCROLL_HEIGHT_PX,
  buildVirtualStackLayout,
  captureScrollAnchor,
  computeFixedGridWindow,
  findCenterPageAndOffset,
  findVisibleWindow,
  getScrollTopForPage,
  resolveScrollTopForAnchor,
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
});
