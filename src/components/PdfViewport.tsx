import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Minus, Plus } from 'lucide-react';
import type { PageEntry } from '@/types/folio';
import {
  isForcedPdfJsForDocument,
  pdfEngine,
  switchDocumentToPdfJs,
} from '@/lib/pdfEngine';
import { isTauriRuntime } from '@/lib/storage';
import { computePageFilterStyle } from '@/lib/themes';
import {
  buildVirtualStackLayout,
  captureScrollAnchor,
  computeFullRenderOverscan,
  findCenterPageAndOffset,
  findVisibleWindow,
  getScrollTopForPage,
  resolveScrollTopForAnchor,
  type ScrollAnchor,
  type VirtualStackLayout,
} from '@/lib/pdfVirtualLayout';
import { useFolioStore } from '@/store/useFolioStore';
import { PdfPageSheet, type PageOverlaySlice } from '@/components/PdfPageSheet';
import { ReadingRuler } from '@/components/ReadingRuler';
import { SelectionPopover } from '@/components/SelectionPopover';

interface PdfViewportProps {
  docHash: string;
  pageEntries: PageEntry[];
  defaultAspectRatio: number;
  overlaysByPageId: Map<string, PageOverlaySlice>;
  pinPeekMode: boolean;
  onPinPeekCaptured: () => void;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  scrollToPageRef?: React.MutableRefObject<((pageNum: number, behavior?: ScrollBehavior) => void) | null>;
}

export const PdfViewport: React.FC<PdfViewportProps> = ({
  docHash,
  pageEntries,
  defaultAspectRatio,
  overlaysByPageId,
  pinPeekMode,
  onPinPeekCaptured,
  scrollContainerRef,
  scrollToPageRef,
}) => {
  const mode = useFolioStore((s) => s.mode);
  const bookZenMode = useFolioStore((s) => s.bookZenMode);
  const hudVisible = useFolioStore((s) => s.hudVisible);
  const preferences = useFolioStore((s) => s.preferences);
  const sidecar = useFolioStore((s) => s.sidecars[docHash]);
  const scrollRestoreNonce = useFolioStore((s) => s.scrollRestoreNonce);
  const setCurrentPage = useFolioStore((s) => s.setCurrentPage);
  const setZoom = useFolioStore((s) => s.setZoom);
  const adjustZoom = useFolioStore((s) => s.adjustZoom);
  const setHudVisible = useFolioStore((s) => s.setHudVisible);
  const addHighlight = useFolioStore((s) => s.addHighlight);
  const addNoteBox = useFolioStore((s) => s.addNoteBox);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const pendingSearchJump = useFolioStore((s) => s.pendingSearchJump);
  const setPendingSearchJump = useFolioStore((s) => s.setPendingSearchJump);

  const currentPage = sidecar?.currentPage ?? 1;
  const zoom = sidecar?.zoom ?? 1;

  const [containerWidth, setContainerWidth] = useState<number>(860);
  const [containerHeight, setContainerHeight] = useState<number>(720);
  const [scrollTop, setScrollTop] = useState<number>(0);
  const [aspectOverrides, setAspectOverrides] = useState<Map<string, number>>(
    () => new Map()
  );
  const [preloadedPdfAspects, setPreloadedPdfAspects] = useState<Float32Array | null>(
    () => pdfEngine.getPreloadedPageAspects?.(docHash) ?? null
  );
  const [selectionInfo, setSelectionInfo] = useState<{
    x: number;
    y: number;
    text: string;
    pageId: string;
    pdfPageIndex: number;
    rects: { x: number; y: number; width: number; height: number }[];
  } | null>(null);

  const pagesStackRef = useRef<HTMLDivElement>(null);
  const lastScrollTop = useRef(0);
  const lastScrollTimeRef = useRef(0);
  const scrollVelocityRef = useRef(0);
  const pendingScrollRef = useRef<{ pageNum: number; offset: number } | null>(null);
  const scrollOffsetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReportedPageRef = useRef(currentPage);
  lastReportedPageRef.current = currentPage;
  const scrollRafRef = useRef<number>(0);
  const isRestoringScrollRef = useRef(false);
  const restoredKeyRef = useRef<string>('');
  const committedLayoutRef = useRef<VirtualStackLayout | null>(null);
  const committedDocHashRef = useRef<string>(docHash);
  const prevContinuousRef = useRef<boolean>(false);
  const anchorRef = useRef<ScrollAnchor>({
    pageIndex: Math.max(0, currentPage - 1),
    pageFraction: sidecar?.scrollPageOffset ?? 0,
    viewportOffsetPx: 0,
  });
  const suppressScrollSyncRef = useRef(false);
  const suppressRafRef = useRef<number>(0);
  const pendingCursorXRef = useRef<{ clientX: number; fracX: number } | null>(null);
  const zoomRafRef = useRef<number>(0);
  const zoomCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomGestureRef = useRef<{
    baseZoom: number;
    originX: number;
    originY: number;
  } | null>(null);
  const pendingZoomTargetRef = useRef<number | null>(null);
  const twoFingerTouchStart = useRef<{ time: number; count: number; moved: boolean }>({
    time: 0,
    count: 0,
    moved: false,
  });
  const pinchGestureRef = useRef<{
    startDist: number;
    baseZoom: number;
    pinching: boolean;
    targetZoom: number;
    originX: number;
    originY: number;
  } | null>(null);
  const singleSwipeRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextClickRef = useRef(false);

  useEffect(() => {
    setAspectOverrides(new Map());
    let cancelled = false;
    const immediate = pdfEngine.getPreloadedPageAspects?.(docHash) ?? null;
    setPreloadedPdfAspects(immediate);
    if (!immediate) {
      const isSafeMode = Boolean(useFolioStore.getState().safeModeDocs[docHash]);
      void pdfEngine
        .loadDocument(docHash, undefined, undefined, isSafeMode ? { safeMode: true } : undefined)
        .then(() => {
          if (!cancelled) {
            setPreloadedPdfAspects(pdfEngine.getPreloadedPageAspects?.(docHash) ?? null);
          }
        })
        .catch(async () => {
          if (cancelled || !isTauriRuntime() || isForcedPdfJsForDocument(docHash)) return;
          switchDocumentToPdfJs(docHash);
          try {
            await pdfEngine.loadDocument(
              docHash,
              undefined,
              undefined,
              isSafeMode ? { safeMode: true } : undefined
            );
            if (!cancelled) {
              setPreloadedPdfAspects(pdfEngine.getPreloadedPageAspects?.(docHash) ?? null);
            }
          } catch {
            // Handled per-page by usePdfPageRender
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [docHash]);

  // Measure viewport dimensions continuously
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerWidth(entry.contentRect.width);
        setContainerHeight(entry.contentRect.height);
      }
    });
    ro.observe(el);
    setContainerWidth(el.clientWidth);
    setContainerHeight(el.clientHeight);
    return () => ro.disconnect();
  }, [scrollContainerRef]);

  const isNarrowViewport = containerWidth < 768;
  const isSpread =
    mode === 'read' &&
    preferences.readLayout === 'spread' &&
    containerWidth >= 820;

  const isSinglePage = mode === 'read' && preferences.readLayout === 'single';
  const isContinuous = !isSinglePage && !isSpread;
  const paddingTopPx = isNarrowViewport
    ? mode === 'read'
      ? 10
      : 12
    : mode === 'read'
      ? 56
      : 32;

  const horizontalMargin = isNarrowViewport
    ? 4
    : mode === 'read'
      ? Math.min(preferences.readMarginsPx, Math.max(8, Math.floor(containerWidth * 0.08)))
      : 12;
  const basePageWidth = useMemo(() => {
    const gutterAllowance = isNarrowViewport ? 0 : 16;
    const available = Math.max(260, containerWidth - horizontalMargin * 2 - gutterAllowance);
    if (isSpread) {
      return Math.min(540, Math.floor((available - 20) / 2)) * zoom;
    }
    return Math.min(820, available) * zoom;
  }, [containerWidth, horizontalMargin, isNarrowViewport, isSpread, zoom]);

  const entryKeys = useMemo(() => pageEntries.map((e) => e.key), [pageEntries]);
  const insertedAspects = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of pageEntries) {
      if (entry.kind === 'inserted' && entry.insertedPage?.aspectRatio) {
        map.set(entry.key, entry.insertedPage.aspectRatio);
      }
    }
    return map;
  }, [pageEntries]);

  const entryAspects = useMemo(() => {
    if (!preloadedPdfAspects || preloadedPdfAspects.length === 0) return null;
    const out = new Float32Array(pageEntries.length);
    for (let i = 0; i < pageEntries.length; i++) {
      const e = pageEntries[i];
      if (e.kind === 'pdf') {
        const raw = preloadedPdfAspects[e.pdfPageIndex ?? 0];
        if (raw > 0) {
          out[i] = e.rotation === 90 || e.rotation === 270 ? 1 / raw : raw;
        }
      }
    }
    return out;
  }, [pageEntries, preloadedPdfAspects]);

  const stackLayout = useMemo(
    () =>
      buildVirtualStackLayout({
        keys: entryKeys,
        defaultAspectRatio,
        pageWidthPx: Math.round(basePageWidth),
        gapPx: isNarrowViewport ? 10 : 24,
        aspectOverrides,
        insertedAspects,
        entryAspects,
      }),
    [
      entryKeys,
      defaultAspectRatio,
      basePageWidth,
      isNarrowViewport,
      aspectOverrides,
      insertedAspects,
      entryAspects,
    ]
  );

  const stackLayoutRef = useRef(stackLayout);
  stackLayoutRef.current = stackLayout;

  const isSameDocAsCommitted = committedDocHashRef.current === docHash;
  const layoutChanged =
    isContinuous &&
    isSameDocAsCommitted &&
    committedLayoutRef.current !== null &&
    committedLayoutRef.current !== stackLayout;

  const opticalStyle = useMemo(() => computePageFilterStyle(preferences), [preferences]);

  const effectiveScrollTop = layoutChanged
    ? resolveScrollTopForAnchor(
        stackLayout,
        anchorRef.current,
        containerHeight,
        paddingTopPx,
        112
      )
    : (scrollContainerRef.current?.scrollTop ?? scrollTop);

  const virtualWindow = useMemo(
    () =>
      isContinuous
        ? findVisibleWindow(stackLayout, effectiveScrollTop, containerHeight, paddingTopPx, 1)
        : null,
    [isContinuous, stackLayout, effectiveScrollTop, containerHeight, paddingTopPx]
  );

  const safeDpr =
    typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  const fullRenderOverscan = computeFullRenderOverscan(zoom, safeDpr);

  const coreRenderWindow = useMemo(
    () =>
      isContinuous
        ? findVisibleWindow(
            stackLayout,
            effectiveScrollTop,
            containerHeight,
            paddingTopPx,
            fullRenderOverscan
          )
        : null,
    [
      isContinuous,
      stackLayout,
      effectiveScrollTop,
      containerHeight,
      paddingTopPx,
      fullRenderOverscan,
    ]
  );

  const visibleEntries = useMemo(() => {
    if (isSinglePage) {
      const idx = Math.max(0, Math.min(pageEntries.length - 1, currentPage - 1));
      return [{ entry: pageEntries[idx], visualNum: idx + 1 }];
    }
    if (isSpread) {
      const startIdx = Math.max(0, Math.floor((currentPage - 1) / 2) * 2);
      const list = [{ entry: pageEntries[startIdx], visualNum: startIdx + 1 }];
      if (startIdx + 1 < pageEntries.length) {
        list.push({ entry: pageEntries[startIdx + 1], visualNum: startIdx + 2 });
      }
      return list;
    }
    if (!virtualWindow || virtualWindow.endIdx < virtualWindow.startIdx) return [];
    const slice: { entry: PageEntry; visualNum: number }[] = [];
    for (let i = virtualWindow.startIdx; i <= virtualWindow.endIdx; i++) {
      const entry = pageEntries[i];
      if (entry) slice.push({ entry, visualNum: i + 1 });
    }
    return slice;
  }, [pageEntries, currentPage, isSinglePage, isSpread, virtualWindow]);

  useEffect(() => {
    pdfEngine.setPriorityFocusPage(docHash, currentPage);
  }, [docHash, currentPage]);

  // Re-anchor DOM scrollTop synchronously before paint whenever zoom, width, or page ratios change
  useLayoutEffect(() => {
    const wasContinuous = prevContinuousRef.current;
    prevContinuousRef.current = isContinuous;

    if (committedDocHashRef.current !== docHash) {
      committedDocHashRef.current = docHash;
      committedLayoutRef.current = stackLayout;
      return;
    }
    if (!isContinuous || !wasContinuous) {
      committedLayoutRef.current = stackLayout;
      return;
    }
    const prev = committedLayoutRef.current;
    committedLayoutRef.current = stackLayout;
    if (!prev || prev === stackLayout || isRestoringScrollRef.current) return;

    const root = scrollContainerRef.current;
    if (!root) return;
    const vpH = root.clientHeight || containerHeight;
    const nextTop = resolveScrollTopForAnchor(
      stackLayout,
      anchorRef.current,
      vpH,
      paddingTopPx,
      112
    );

    if (Math.abs(root.scrollTop - nextTop) >= 1) {
      suppressScrollSyncRef.current = true;
      if (suppressRafRef.current) cancelAnimationFrame(suppressRafRef.current);
      root.scrollTop = nextTop;
      lastScrollTop.current = nextTop;
      setScrollTop(nextTop);
      suppressRafRef.current = requestAnimationFrame(() => {
        suppressScrollSyncRef.current = false;
      });
    } else {
      lastScrollTop.current = nextTop;
      setScrollTop((cur) => (cur === nextTop ? cur : nextTop));
    }

    // Keep horizontal position locked under cursor during Ctrl+Wheel / trackpad pinch zoom
    const cursorXAnchor = pendingCursorXRef.current;
    if (cursorXAnchor && pagesStackRef.current) {
      pendingCursorXRef.current = null;
      const stackRect = pagesStackRef.current.getBoundingClientRect();
      const targetClientX = stackRect.left + cursorXAnchor.fracX * stackRect.width;
      const deltaX = targetClientX - cursorXAnchor.clientX;
      if (Math.abs(deltaX) >= 0.5) {
        root.scrollLeft += deltaX;
      }
    }

    const detected = findCenterPageAndOffset(
      stackLayout,
      nextTop,
      vpH,
      paddingTopPx
    );
    const pageNum = nextTop <= 16 ? 1 : detected.pageNum;
    const scrollPageOffset = nextTop <= 16 ? 0 : detected.scrollPageOffset;
    pdfEngine.setPriorityFocusPage(docHash, pageNum);
    setCurrentPage(docHash, pageNum, pageEntries.length, scrollPageOffset);
  }, [
    stackLayout,
    isContinuous,
    docHash,
    pageEntries.length,
    containerHeight,
    paddingTopPx,
    scrollContainerRef,
    setCurrentPage,
  ]);

  // Jump cleanly to search match page (including offscreen pages in virtualized docs) & clear flash
  useEffect(() => {
    if (!pendingSearchJump || pendingSearchJump.docHash !== docHash) return;
    if (isContinuous && scrollContainerRef.current) {
      const el = scrollContainerRef.current;
      const top = getScrollTopForPage(
        stackLayoutRef.current,
        pendingSearchJump.pageNum,
        0,
        el.clientHeight,
        paddingTopPx
      );
      anchorRef.current = captureScrollAnchor(
        stackLayoutRef.current,
        top,
        el.clientHeight,
        paddingTopPx
      );
      lastScrollTop.current = top;
      setScrollTop(top);
      suppressScrollSyncRef.current = true;
      if (suppressRafRef.current) cancelAnimationFrame(suppressRafRef.current);
      el.scrollTo({ top, behavior: 'auto' });
      suppressRafRef.current = requestAnimationFrame(() => {
        suppressScrollSyncRef.current = false;
      });
    }
    const t = setTimeout(() => setPendingSearchJump(null), 4200);
    return () => clearTimeout(t);
  }, [
    pendingSearchJump,
    docHash,
    isContinuous,
    paddingTopPx,
    scrollContainerRef,
    setPendingSearchJump,
  ]);

  useEffect(() => {
    if (!scrollToPageRef) return;
    scrollToPageRef.current = (pageNum: number, behavior: ScrollBehavior = 'auto') => {
      const el = scrollContainerRef.current;
      if (!el || isSinglePage || isSpread) return;
      const top = getScrollTopForPage(
        stackLayoutRef.current,
        pageNum,
        0,
        el.clientHeight,
        paddingTopPx
      );
      anchorRef.current = captureScrollAnchor(
        stackLayoutRef.current,
        top,
        el.clientHeight,
        paddingTopPx
      );
      lastScrollTop.current = top;
      setScrollTop(top);
      if (behavior === 'auto') {
        suppressScrollSyncRef.current = true;
        if (suppressRafRef.current) cancelAnimationFrame(suppressRafRef.current);
      }
      el.scrollTo({ top, behavior });
      if (behavior === 'auto') {
        suppressRafRef.current = requestAnimationFrame(() => {
          suppressScrollSyncRef.current = false;
        });
      }
    };
    return () => {
      scrollToPageRef.current = null;
    };
  }, [scrollToPageRef, scrollContainerRef, isSinglePage, isSpread, paddingTopPx]);

  const handlePageAspectRatio = useCallback((pageKey: string, ratio: number) => {
    setAspectOverrides((prev) => {
      const cur = prev.get(pageKey);
      if (cur !== undefined && Math.abs(cur - ratio) < 0.002) return prev;
      const next = new Map(prev);
      next.set(pageKey, ratio);
      return next;
    });
  }, []);

  const flushPendingScrollOffset = useCallback(() => {
    if (scrollOffsetTimerRef.current) {
      clearTimeout(scrollOffsetTimerRef.current);
      scrollOffsetTimerRef.current = null;
    }
    const pending = pendingScrollRef.current;
    if (!pending) return;
    pendingScrollRef.current = null;
    setCurrentPage(docHash, pending.pageNum, pageEntries.length, pending.offset);
  }, [docHash, pageEntries.length, setCurrentPage]);

  useEffect(() => {
    const onHideOrUnload = () => {
      if (document.hidden || eventIsUnload()) {
        flushPendingScrollOffset();
      }
    };
    const eventIsUnload = () => true;
    const onVisibility = () => {
      if (document.hidden) flushPendingScrollOffset();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onHideOrUnload);
    window.addEventListener('beforeunload', onHideOrUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHideOrUnload);
      window.removeEventListener('beforeunload', onHideOrUnload);
      flushPendingScrollOffset();
    };
  }, [flushPendingScrollOffset]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (isRestoringScrollRef.current || suppressScrollSyncRef.current) return;
    const el = e.currentTarget;
    const st = el.scrollTop;
    const now = performance.now();
    const dt = now - lastScrollTimeRef.current;
    if (dt > 0 && dt < 250) {
      scrollVelocityRef.current = Math.abs(st - lastScrollTop.current) / (dt / 1000);
    } else {
      scrollVelocityRef.current = 0;
    }
    lastScrollTimeRef.current = now;

    // Auto-retract HUD in Read mode when scrolling down (always on narrow/mobile screens)
    if (mode === 'read' && (preferences.autoHideTopBarInRead || isNarrowViewport)) {
      const currentlyVisible = useFolioStore.getState().hudVisible;
      if (st > lastScrollTop.current + 12 && st > 40) {
        if (currentlyVisible) setHudVisible(false);
      } else if (!isNarrowViewport && (st < lastScrollTop.current - 16 || st < 20)) {
        if (!currentlyVisible) setHudVisible(true);
      }
    }
    lastScrollTop.current = st;

    if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(() => {
      setScrollTop(st);
    });

    // O(log N) center page & sub-page offset detection; commit immediately only on page change
    // and defer fine sub-page offset writes until scroll settles / tab hides / closes
    if (isContinuous) {
      anchorRef.current = captureScrollAnchor(
        stackLayoutRef.current,
        st,
        el.clientHeight,
        paddingTopPx
      );
      const detected = findCenterPageAndOffset(
        stackLayoutRef.current,
        st,
        el.clientHeight,
        paddingTopPx
      );
      const pageNum = st <= 16 ? 1 : detected.pageNum;
      const scrollPageOffset = st <= 16 ? 0 : detected.scrollPageOffset;
      pdfEngine.setPriorityFocusPage(docHash, pageNum);
      if (pageNum !== lastReportedPageRef.current) {
        lastReportedPageRef.current = pageNum;
        pendingScrollRef.current = null;
        if (scrollOffsetTimerRef.current) {
          clearTimeout(scrollOffsetTimerRef.current);
          scrollOffsetTimerRef.current = null;
        }
        setCurrentPage(docHash, pageNum, pageEntries.length, scrollPageOffset);
      } else {
        pendingScrollRef.current = { pageNum, offset: scrollPageOffset };
        if (scrollOffsetTimerRef.current) clearTimeout(scrollOffsetTimerRef.current);
        scrollOffsetTimerRef.current = setTimeout(flushPendingScrollOffset, 180);
      }
    }
  };

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      if (suppressRafRef.current) cancelAnimationFrame(suppressRafRef.current);
      if (zoomRafRef.current) cancelAnimationFrame(zoomRafRef.current);
    };
  }, []);

  // Restore last viewed page and sub-page scroll offset directly via virtual layout offsets
  useEffect(() => {
    if (isSinglePage || isSpread) {
      restoredKeyRef.current = '';
      return;
    }
    const latestSidecar = useFolioStore.getState().sidecars[docHash];
    if (!latestSidecar) return;
    const root = scrollContainerRef.current;
    if (!root) return;

    const restoreKey = `${docHash}:${scrollRestoreNonce}:cont`;
    if (restoredKeyRef.current === restoreKey) return;

    const targetPage = Math.max(
      1,
      Math.min(pageEntries.length, latestSidecar.currentPage ?? 1)
    );
    const targetOffset = Math.max(0, Math.min(1, latestSidecar.scrollPageOffset ?? 0));

    if (targetPage <= 1 && targetOffset <= 0.005) {
      root.scrollTop = 0;
      lastScrollTop.current = 0;
      anchorRef.current = { pageIndex: 0, pageFraction: 0, viewportOffsetPx: 0 };
      setScrollTop(0);
      restoredKeyRef.current = restoreKey;
      return;
    }

    let cancelled = false;
    let rafId = 0;
    isRestoringScrollRef.current = true;

    const alignToSaved = () => {
      if (cancelled) return;
      const nextTop = getScrollTopForPage(
        stackLayoutRef.current,
        targetPage,
        targetOffset,
        root.clientHeight,
        paddingTopPx
      );
      root.scrollTop = nextTop;
      lastScrollTop.current = nextTop;
      anchorRef.current = captureScrollAnchor(
        stackLayoutRef.current,
        nextTop,
        root.clientHeight,
        paddingTopPx
      );
      setScrollTop(nextTop);
      restoredKeyRef.current = restoreKey;
    };

    const stopRestoring = () => {
      if (cancelled) return;
      cancelled = true;
      isRestoringScrollRef.current = false;
      if (rafId) cancelAnimationFrame(rafId);
      clearTimeout(settleTimer);
      root.removeEventListener('wheel', stopRestoring);
      root.removeEventListener('pointerdown', stopRestoring);
      root.removeEventListener('touchstart', stopRestoring);
      window.removeEventListener('keydown', stopRestoring);
    };

    rafId = requestAnimationFrame(() => {
      alignToSaved();
      rafId = requestAnimationFrame(alignToSaved);
    });

    root.addEventListener('wheel', stopRestoring, { passive: true });
    root.addEventListener('pointerdown', stopRestoring, { passive: true });
    root.addEventListener('touchstart', stopRestoring, { passive: true });
    window.addEventListener('keydown', stopRestoring, { passive: true });

    const settleTimer = setTimeout(stopRestoring, 360);

    return () => {
      cancelled = true;
      isRestoringScrollRef.current = false;
      if (rafId) cancelAnimationFrame(rafId);
      clearTimeout(settleTimer);
      root.removeEventListener('wheel', stopRestoring);
      root.removeEventListener('pointerdown', stopRestoring);
      root.removeEventListener('touchstart', stopRestoring);
      window.removeEventListener('keydown', stopRestoring);
    };
  }, [
    docHash,
    scrollRestoreNonce,
    isSinglePage,
    isSpread,
    pageEntries.length,
    paddingTopPx,
    scrollContainerRef,
  ]);

  // Native non-passive Ctrl+Wheel / trackpad pinch zoom with GPU transform preview
  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root) return;

    const clearPreviewTransform = () => {
      const stack = pagesStackRef.current;
      if (stack) {
        stack.style.transform = '';
        stack.style.transformOrigin = '';
        stack.style.willChange = '';
      }
      zoomGestureRef.current = null;
    };

    const commitZoomGesture = () => {
      if (zoomCommitTimerRef.current) {
        clearTimeout(zoomCommitTimerRef.current);
        zoomCommitTimerRef.current = null;
      }
      if (zoomRafRef.current) {
        cancelAnimationFrame(zoomRafRef.current);
        zoomRafRef.current = 0;
      }
      const gesture = zoomGestureRef.current;
      const target = pendingZoomTargetRef.current;
      pendingZoomTargetRef.current = null;
      clearPreviewTransform();
      if (target !== null && (!gesture || Math.abs(target - gesture.baseZoom) >= 0.001)) {
        setZoom(docHash, target);
      } else {
        pendingCursorXRef.current = null;
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();

      const rawDelta =
        e.deltaMode === 1
          ? e.deltaY * 16
          : e.deltaMode === 2
            ? e.deltaY * 120
            : e.deltaY;
      // Smooth multiplicative zoom feel for both notched wheels and trackpad pinch
      const factor = Math.exp(-rawDelta * 0.0022);
      const baseCommittedZoom = useFolioStore.getState().sidecars[docHash]?.zoom ?? 1;
      const currentZoom = pendingZoomTargetRef.current ?? baseCommittedZoom;
      const nextZoom = Math.max(0.5, Math.min(4, Number((currentZoom * factor).toFixed(3))));
      pendingZoomTargetRef.current = nextZoom;

      // Capture exact cursor anchor once at gesture start so GPU preview and layout commit agree
      if (!zoomGestureRef.current && pagesStackRef.current) {
        const rootRect = root.getBoundingClientRect();
        const cursorY = Math.max(0, Math.min(root.clientHeight, e.clientY - rootRect.top));
        if (isContinuous) {
          anchorRef.current = captureScrollAnchor(
            stackLayoutRef.current,
            root.scrollTop,
            root.clientHeight,
            paddingTopPx,
            cursorY
          );
        }
        const stackRect = pagesStackRef.current.getBoundingClientRect();
        if (stackRect.width > 0) {
          pendingCursorXRef.current = {
            clientX: e.clientX,
            fracX: (e.clientX - stackRect.left) / stackRect.width,
          };
        }
        zoomGestureRef.current = {
          baseZoom: Math.max(0.01, baseCommittedZoom),
          originX: e.clientX - stackRect.left,
          originY: e.clientY - stackRect.top,
        };
      }

      if (!zoomRafRef.current) {
        zoomRafRef.current = requestAnimationFrame(() => {
          zoomRafRef.current = 0;
          const gesture = zoomGestureRef.current;
          const target = pendingZoomTargetRef.current;
          const stack = pagesStackRef.current;
          if (!gesture || target === null || !stack) return;
          const previewScale = target / gesture.baseZoom;
          stack.style.willChange = 'transform';
          stack.style.transformOrigin = `${gesture.originX}px ${gesture.originY}px`;
          stack.style.transform = `scale(${previewScale})`;
        });
      }

      if (zoomCommitTimerRef.current) clearTimeout(zoomCommitTimerRef.current);
      zoomCommitTimerRef.current = setTimeout(commitZoomGesture, 110);
    };

    const preventSafariGesture = (e: Event) => {
      e.preventDefault();
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    root.addEventListener('gesturestart', preventSafariGesture, { passive: false });
    root.addEventListener('gesturechange', preventSafariGesture, { passive: false });
    return () => {
      root.removeEventListener('wheel', onWheel);
      root.removeEventListener('gesturestart', preventSafariGesture);
      root.removeEventListener('gesturechange', preventSafariGesture);
      if (zoomCommitTimerRef.current) {
        clearTimeout(zoomCommitTimerRef.current);
        zoomCommitTimerRef.current = null;
      }
      if (zoomRafRef.current) {
        cancelAnimationFrame(zoomRafRef.current);
        zoomRafRef.current = 0;
      }
      pendingZoomTargetRef.current = null;
      pendingCursorXRef.current = null;
      clearPreviewTransform();
    };
  }, [scrollContainerRef, docHash, isContinuous, paddingTopPx, setZoom]);

  // Native non-passive touch listeners so two-finger pinch zooms ONLY the PDF
  // (preventing Android WebView from zooming the app chrome) and single-page swipe works smoothly.
  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root) return;

    const resetPreview = () => {
      const stack = pagesStackRef.current;
      if (stack) {
        stack.style.transform = '';
        stack.style.transformOrigin = '';
        stack.style.willChange = '';
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2 || e.touches.length === 3) {
        twoFingerTouchStart.current = {
          time: Date.now(),
          count: e.touches.length,
          moved: false,
        };
      }
      if (e.touches.length === 1 && isSinglePage && zoom <= 1.05) {
        singleSwipeRef.current = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          time: Date.now(),
        };
      } else {
        singleSwipeRef.current = null;
      }

      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        if (dist > 10 && pagesStackRef.current) {
          const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          const stackRect = pagesStackRef.current.getBoundingClientRect();
          const currentZoom = useFolioStore.getState().sidecars[docHash]?.zoom ?? 1;
          pinchGestureRef.current = {
            startDist: dist,
            baseZoom: currentZoom,
            pinching: false,
            targetZoom: currentZoom,
            originX: midX - stackRect.left,
            originY: midY - stackRect.top,
          };
        }
      } else if (pinchGestureRef.current) {
        pinchGestureRef.current = null;
        resetPreview();
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length >= 2) {
        twoFingerTouchStart.current.moved = true;
      }
      if (e.touches.length === 2 && pinchGestureRef.current) {
        // Prevent Android/iOS WebView from natively zooming the whole UI chrome
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        const pg = pinchGestureRef.current;
        if (Math.abs(dist - pg.startDist) > 10) {
          if (!pg.pinching) {
            const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
            const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
            const rootRect = root.getBoundingClientRect();
            if (isContinuous) {
              anchorRef.current = captureScrollAnchor(
                stackLayoutRef.current,
                root.scrollTop,
                root.clientHeight,
                paddingTopPx,
                Math.max(0, Math.min(root.clientHeight, midY - rootRect.top))
              );
            }
            if (pagesStackRef.current) {
              const stackRect = pagesStackRef.current.getBoundingClientRect();
              if (stackRect.width > 0) {
                pendingCursorXRef.current = {
                  clientX: midX,
                  fracX: (midX - stackRect.left) / stackRect.width,
                };
              }
            }
          }
          pg.pinching = true;
          const scale = dist / pg.startDist;
          const nextZoom = Math.max(0.5, Math.min(4, Number((pg.baseZoom * scale).toFixed(2))));
          pg.targetZoom = nextZoom;
          if (pagesStackRef.current) {
            const stack = pagesStackRef.current;
            const previewScale = nextZoom / Math.max(0.01, pg.baseZoom);
            stack.style.willChange = 'transform';
            stack.style.transformOrigin = `${pg.originX}px ${pg.originY}px`;
            stack.style.transform = `scale(${previewScale})`;
          }
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2 && pinchGestureRef.current) {
        const pg = pinchGestureRef.current;
        pinchGestureRef.current = null;
        resetPreview();
        if (pg.pinching && Math.abs(pg.targetZoom - pg.baseZoom) >= 0.02) {
          suppressNextClickRef.current = true;
          setZoom(docHash, pg.targetZoom);
          twoFingerTouchStart.current.count = 0;
          return;
        }
      }

      if (singleSwipeRef.current && e.changedTouches.length === 1 && e.touches.length === 0) {
        const start = singleSwipeRef.current;
        singleSwipeRef.current = null;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) {
          const dx = e.changedTouches[0].clientX - start.x;
          const dy = e.changedTouches[0].clientY - start.y;
          const elapsed = Date.now() - start.time;
          if (elapsed < 600 && Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.35) {
            suppressNextClickRef.current = true;
            const cur = useFolioStore.getState().sidecars[docHash]?.currentPage ?? 1;
            const next = dx < 0 ? Math.min(pageEntries.length, cur + 1) : Math.max(1, cur - 1);
            if (next !== cur) setCurrentPage(docHash, next, pageEntries.length);
            return;
          }
        }
      }

      if (
        preferences.twoFingerTapUndo &&
        !twoFingerTouchStart.current.moved &&
        Date.now() - twoFingerTouchStart.current.time < 320 &&
        e.touches.length === 0
      ) {
        if (twoFingerTouchStart.current.count === 2) undo();
        else if (twoFingerTouchStart.current.count === 3) redo();
        twoFingerTouchStart.current.count = 0;
      }
    };

    root.addEventListener('touchstart', onTouchStart, { passive: true });
    root.addEventListener('touchmove', onTouchMove, { passive: false });
    root.addEventListener('touchend', onTouchEnd, { passive: true });
    root.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      root.removeEventListener('touchstart', onTouchStart);
      root.removeEventListener('touchmove', onTouchMove);
      root.removeEventListener('touchend', onTouchEnd);
      root.removeEventListener('touchcancel', onTouchEnd);
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      resetPreview();
    };
  }, [
    scrollContainerRef,
    docHash,
    isContinuous,
    isSinglePage,
    zoom,
    paddingTopPx,
    pageEntries.length,
    preferences.twoFingerTapUndo,
    setCurrentPage,
    setZoom,
    undo,
    redo,
  ]);

  const handleViewportClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (selectionInfo && window.getSelection()?.isCollapsed) {
      setSelectionInfo(null);
      return;
    }
    if (mode !== 'read') return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('a, button, input, textarea, select, [role="button"], [data-note-card]')) {
      return;
    }

    const root = scrollContainerRef.current;
    const rect = root?.getBoundingClientRect();
    const clickX = e.clientX;
    const clickY = e.clientY;

    // On touch/narrow screens, support double-tap-to-zoom (1.0x <-> 1.85x) & 3-zone tap navigation
    if (isNarrowViewport && rect && root) {
      const now = Date.now();
      const prevTap = lastTapRef.current;
      if (
        prevTap &&
        now - prevTap.time < 280 &&
        Math.hypot(clickX - prevTap.x, clickY - prevTap.y) < 36
      ) {
        lastTapRef.current = null;
        if (singleTapTimerRef.current) {
          clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        const curZoom = useFolioStore.getState().sidecars[docHash]?.zoom ?? 1;
        const nextZoom = curZoom > 1.25 ? 1 : 1.85;
        if (isContinuous) {
          anchorRef.current = captureScrollAnchor(
            stackLayoutRef.current,
            root.scrollTop,
            root.clientHeight,
            paddingTopPx,
            Math.max(0, Math.min(root.clientHeight, clickY - rect.top))
          );
        }
        if (nextZoom > 1 && pagesStackRef.current) {
          const stackRect = pagesStackRef.current.getBoundingClientRect();
          if (stackRect.width > 0) {
            pendingCursorXRef.current = {
              clientX: rect.left + rect.width / 2,
              fracX: Math.max(0, Math.min(1, (clickX - stackRect.left) / stackRect.width)),
            };
          }
        }
        setZoom(docHash, nextZoom);
        return;
      }

      lastTapRef.current = { time: now, x: clickX, y: clickY };
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      const relX = (clickX - rect.left) / Math.max(1, rect.width);
      singleTapTimerRef.current = setTimeout(() => {
        singleTapTimerRef.current = null;
        const curZoom = useFolioStore.getState().sidecars[docHash]?.zoom ?? 1;
        if (isSinglePage && curZoom <= 1.05 && relX < 0.22) {
          const cur = useFolioStore.getState().sidecars[docHash]?.currentPage ?? 1;
          if (cur > 1) setCurrentPage(docHash, cur - 1, pageEntries.length);
        } else if (isSinglePage && curZoom <= 1.05 && relX > 0.78) {
          const cur = useFolioStore.getState().sidecars[docHash]?.currentPage ?? 1;
          if (cur < pageEntries.length) setCurrentPage(docHash, cur + 1, pageEntries.length);
        } else {
          const curHud = useFolioStore.getState().hudVisible;
          setHudVisible(!curHud);
        }
      }, 210);
      return;
    }

    // Desktop click toggles HUD cleanly in Read mode
    const curHud = useFolioStore.getState().hudVisible;
    setHudVisible(!curHud);
  };

  return (
    <div className="relative flex-1 h-full overflow-hidden flex flex-col">
      <ReadingRuler containerRef={scrollContainerRef} />

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onClick={handleViewportClick}
        className={`flex-1 overflow-y-scroll overflow-x-auto pb-28 ${
          isNarrowViewport
            ? 'pt-2.5'
            : mode === 'read'
              ? 'pt-14 sm:pt-16'
              : 'py-6 sm:py-8'
        }`}
        style={{
          paddingTop: isNarrowViewport
            ? 'calc(10px + var(--safe-top))'
            : undefined,
          paddingLeft: horizontalMargin,
          paddingRight: horizontalMargin,
          paddingBottom: isNarrowViewport
            ? 'calc(5rem + var(--safe-bottom))'
            : 'calc(7rem + var(--safe-bottom))',
          backgroundColor: 'var(--bg-desk)',
          scrollbarGutter: isNarrowViewport ? 'auto' : 'stable',
          touchAction: 'pan-x pan-y',
        }}
      >
        <div
          ref={pagesStackRef}
          className={
            isSpread
              ? 'flex items-start justify-center gap-5 min-w-fit mx-auto'
              : isNarrowViewport
                ? 'flex flex-col items-center gap-2.5 min-w-fit mx-auto'
                : 'flex flex-col items-center gap-6 min-w-fit mx-auto'
          }
        >
          {isContinuous && virtualWindow && virtualWindow.startIdx > 0 && (
            <div
              aria-hidden
              style={{
                height: Math.max(0, virtualWindow.topSpacerPx - stackLayout.gapPx),
                width: 1,
                flexShrink: 0,
              }}
            />
          )}

          {visibleEntries.map(({ entry, visualNum }) => {
            if (!entry) return null;
            const idx = visualNum - 1;
            const shouldRenderFull =
              isSinglePage ||
              isSpread ||
              (coreRenderWindow !== null &&
                idx >= coreRenderWindow.startIdx &&
                idx <= coreRenderWindow.endIdx) ||
              Math.abs(visualNum - currentPage) <= fullRenderOverscan;

            const searchHighlightQuery =
              pendingSearchJump &&
              pendingSearchJump.docHash === docHash &&
              pendingSearchJump.pageNum === visualNum
                ? pendingSearchJump.query
                : undefined;

            return (
              <PdfPageSheet
                key={entry.key}
                docHash={docHash}
                entry={entry}
                visualPageNum={visualNum}
                pageWidthPx={Math.round(basePageWidth)}
                zoom={zoom}
                scrollContainerRef={scrollContainerRef}
                opticalStyle={opticalStyle}
                lastScrollTimeRef={lastScrollTimeRef}
                scrollVelocityRef={scrollVelocityRef}
                isCurrentPage={visualNum === currentPage}
                shouldRenderFull={shouldRenderFull}
                pinPeekMode={pinPeekMode}
                defaultAspectRatio={defaultAspectRatio}
                preloadedAspect={entryAspects && entryAspects[idx] > 0 ? entryAspects[idx] : undefined}
                overlays={overlaysByPageId.get(entry.key)}
                searchHighlightQuery={searchHighlightQuery}
                onPageAspectRatio={handlePageAspectRatio}
                onPinPeekCaptured={onPinPeekCaptured}
                onTextSelected={setSelectionInfo}
              />
            );
          })}

          {isContinuous &&
            virtualWindow &&
            virtualWindow.endIdx >= virtualWindow.startIdx &&
            virtualWindow.endIdx < pageEntries.length - 1 && (
              <div
                aria-hidden
                style={{
                  height: Math.max(0, virtualWindow.bottomSpacerPx - stackLayout.gapPx),
                  width: 1,
                  flexShrink: 0,
                }}
              />
            )}
        </div>
      </div>

      {/* Quiet Edge-Hover Page Turn Controls (Desktop Single / Spread — phones use tap zones & swipe) */}
      {(isSinglePage || isSpread) && (
        <div className="hidden md:flex pointer-events-none absolute inset-y-0 left-0 right-0 items-center justify-between px-3 z-20">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() =>
              setCurrentPage(
                docHash,
                Math.max(1, currentPage - (isSpread ? 2 : 1)),
                pageEntries.length
              )
            }
            className="folio-tactile-btn pointer-events-auto w-9 h-9 flex items-center justify-center folio-radius-pill opacity-35 hover:opacity-100 focus-visible:opacity-100 disabled:!opacity-0 disabled:pointer-events-none cursor-pointer transition-opacity"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--bg-surface) 88%, transparent)',
              boxShadow: 'var(--shadow-paper)',
              color: 'var(--text-ink)',
            }}
            aria-label="Previous page"
          >
            <ChevronLeft size={16} />
          </button>

          <button
            type="button"
            disabled={currentPage >= pageEntries.length}
            onClick={() =>
              setCurrentPage(
                docHash,
                Math.min(pageEntries.length, currentPage + (isSpread ? 2 : 1)),
                pageEntries.length
              )
            }
            className="folio-tactile-btn pointer-events-auto w-9 h-9 flex items-center justify-center folio-radius-pill opacity-35 hover:opacity-100 focus-visible:opacity-100 disabled:!opacity-0 disabled:pointer-events-none cursor-pointer transition-opacity"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--bg-surface) 88%, transparent)',
              boxShadow: 'var(--shadow-paper)',
              color: 'var(--text-ink)',
            }}
            aria-label="Next page"
          >
            <ChevronRight size={16} />
          </button>
        </div>
      )}

      {/* Quiet Bottom-Right Zoom Pill (desktop always; mobile only when zoomed in/out with quick 100% reset) */}
      <div
        className={`${
          Math.abs(zoom - 1) >= 0.03 ? 'flex' : 'hidden md:flex'
        } absolute right-3 md:right-4 ${
          mode === 'read' && !hudVisible
            ? 'bottom-[calc(34px+var(--safe-bottom))] md:bottom-[calc(16px+var(--safe-bottom))]'
            : mode !== 'read' && containerWidth < 680
              ? 'bottom-[calc(114px+var(--safe-bottom))]'
              : 'bottom-[calc(126px+var(--safe-bottom))] md:bottom-[calc(16px+var(--safe-bottom))]'
        } z-20 items-center gap-0.5 px-1.5 py-1 border folio-radius-control folio-tray-shadow text-xs tabular-nums transition-[opacity,bottom] duration-200 ${
          bookZenMode
            ? 'opacity-0 pointer-events-none'
            : mode === 'read' && !hudVisible && Math.abs(zoom - 1) < 0.02
              ? 'opacity-30 hover:opacity-100 focus-within:opacity-100'
              : 'opacity-90 md:opacity-80 hover:opacity-100 focus-within:opacity-100'
        }`}
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--divider-hairline)',
          color: 'var(--text-muted)',
        }}
      >
        <button
          type="button"
          onClick={() => adjustZoom(docHash, -0.15)}
          className="folio-tactile-btn folio-hover w-7 h-7 flex items-center justify-center folio-radius-control cursor-pointer"
          title="Zoom out"
          aria-label="Zoom out"
        >
          <Minus size={12} />
        </button>
        <button
          type="button"
          onClick={() => setZoom(docHash, 1)}
          className="px-1.5 font-medium cursor-pointer hover:text-[var(--text-ink)]"
          title="Reset zoom to 100%"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          onClick={() => adjustZoom(docHash, 0.15)}
          className="folio-tactile-btn folio-hover w-7 h-7 flex items-center justify-center folio-radius-control cursor-pointer"
          title="Zoom in"
          aria-label="Zoom in"
        >
          <Plus size={12} />
        </button>
      </div>

      {/* Just-in-Time Text Selection Highlight Popover */}
      {selectionInfo && (
        <SelectionPopover
          x={selectionInfo.x}
          y={selectionInfo.y}
          selectedText={selectionInfo.text}
          onHighlight={(color) => {
            addHighlight(docHash, {
              id: `hi-${Date.now()}`,
              pageIndex: selectionInfo.pdfPageIndex,
              pageId: selectionInfo.pageId,
              rects: selectionInfo.rects,
              color,
              text: selectionInfo.text,
              createdAt: Date.now(),
            });
            window.getSelection()?.removeAllRanges();
            setSelectionInfo(null);
          }}
          onAddNote={() => {
            const firstRect = selectionInfo.rects[0];
            addNoteBox(docHash, {
              id: `note-${Date.now()}`,
              pageId: selectionInfo.pageId,
              x: Math.min(0.7, firstRect?.x ?? 0.1),
              y: Math.min(0.85, (firstRect?.y ?? 0.1) + 0.04),
              width: 0.34,
              content: `> "${selectionInfo.text.slice(0, 80)}"\n\n`,
              createdAt: Date.now(),
            });
            window.getSelection()?.removeAllRanges();
            setSelectionInfo(null);
          }}
          onClose={() => {
            window.getSelection()?.removeAllRanges();
            setSelectionInfo(null);
          }}
        />
      )}
    </div>
  );
};
