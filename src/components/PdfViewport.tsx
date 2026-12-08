import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Minus, Plus } from 'lucide-react';
import type { PageEntry } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import { PdfPageSheet } from '@/components/PdfPageSheet';
import { ReadingRuler } from '@/components/ReadingRuler';
import { SelectionPopover } from '@/components/SelectionPopover';

interface PdfViewportProps {
  docHash: string;
  pageEntries: PageEntry[];
  pinPeekMode: boolean;
  onPinPeekCaptured: () => void;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
}

export const PdfViewport: React.FC<PdfViewportProps> = ({
  docHash,
  pageEntries,
  pinPeekMode,
  onPinPeekCaptured,
  scrollContainerRef,
}) => {
  const mode = useFolioStore((s) => s.mode);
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
  const [inViewPages, setInViewPages] = useState<Set<number>>(
    () => new Set([Math.max(1, currentPage - 1), currentPage, currentPage + 1])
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
  const isRestoringScrollRef = useRef(false);
  const restoredKeyRef = useRef<string>('');
  const twoFingerTouchStart = useRef<{ time: number; count: number; moved: boolean }>({
    time: 0,
    count: 0,
    moved: false,
  });

  // Measure viewport width continuously
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerWidth(entry.contentRect.width);
      }
    });
    ro.observe(el);
    setContainerWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [scrollContainerRef]);

  // Clear pending search highlight flash after 4s
  useEffect(() => {
    if (!pendingSearchJump || pendingSearchJump.docHash !== docHash) return;
    const t = setTimeout(() => setPendingSearchJump(null), 4200);
    return () => clearTimeout(t);
  }, [pendingSearchJump, docHash, setPendingSearchJump]);

  const isSpread =
    mode === 'read' &&
    preferences.readLayout === 'spread' &&
    containerWidth >= 820;

  const isSinglePage = mode === 'read' && preferences.readLayout === 'single';

  const horizontalMargin =
    mode === 'read'
      ? Math.min(preferences.readMarginsPx, Math.max(8, Math.floor(containerWidth * 0.08)))
      : 12;
  const basePageWidth = useMemo(() => {
    const available = Math.max(260, containerWidth - horizontalMargin * 2 - 16);
    if (isSpread) {
      return Math.min(540, Math.floor((available - 20) / 2)) * zoom;
    }
    return Math.min(820, available) * zoom;
  }, [containerWidth, horizontalMargin, isSpread, zoom]);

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
    return pageEntries.map((entry, idx) => ({ entry, visualNum: idx + 1 }));
  }, [pageEntries, currentPage, isSinglePage, isSpread]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (isRestoringScrollRef.current) return;
    const el = e.currentTarget;
    const st = el.scrollTop;

    // Auto-retract HUD in Read mode when scrolling down
    if (mode === 'read' && preferences.autoHideTopBarInRead) {
      if (st > lastScrollTop.current + 12 && st > 40) {
        setHudVisible(false);
      } else if (st < lastScrollTop.current - 16 || st < 20) {
        setHudVisible(true);
      }
    }
    lastScrollTop.current = st;

    // Detect centermost visible page and sub-page offset in continuous scroll
    if (!isSinglePage && !isSpread) {
      const children = el.querySelectorAll<HTMLElement>('[data-page-num]');
      const rootRect = el.getBoundingClientRect();
      const viewportMid = rootRect.top + el.clientHeight * 0.42;
      const topAnchor = rootRect.top + 24;
      let closestPage = currentPage;
      let closestRect: DOMRect | null = null;
      let closestDist = Infinity;
      children.forEach((child) => {
        const r = child.getBoundingClientRect();
        const mid = r.top + r.height / 2;
        const d = Math.abs(mid - viewportMid);
        if (d < closestDist) {
          closestDist = d;
          closestRect = r;
          const num = Number(child.dataset.pageNum);
          if (!Number.isNaN(num)) closestPage = num;
        }
      });
      const offsetRatio = closestRect
        ? Math.max(
            0,
            Math.min(
              1,
              (topAnchor - (closestRect as DOMRect).top) /
                Math.max(1, (closestRect as DOMRect).height)
            )
          )
        : 0;
      setCurrentPage(docHash, closestPage, pageEntries.length, offsetRatio);
    }
  };

  // Always keep pages near/inside the viewport rendered at full resolution via IntersectionObserver
  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root) return;
    const io = new IntersectionObserver(
      (entries) => {
        setInViewPages((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const num = Number((entry.target as HTMLElement).dataset.pageNum);
            if (!Number.isFinite(num) || num < 1) continue;
            if (entry.isIntersecting) {
              if (!next.has(num)) {
                next.add(num);
                changed = true;
              }
            } else if (next.has(num)) {
              next.delete(num);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { root, rootMargin: '400px 0px', threshold: 0.01 }
    );
    const els = root.querySelectorAll<HTMLElement>('[data-page-num]');
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [scrollContainerRef, docHash, pageEntries.length, isSinglePage, isSpread]);

  // Restore last viewed page and sub-page scroll offset whenever a document opens
  // or layout switches back to continuous scroll, keeping alignment steady while page metas settle.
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

    setInViewPages(new Set([Math.max(1, targetPage - 1), targetPage, targetPage + 1]));

    if (targetPage <= 1 && targetOffset <= 0.005) {
      root.scrollTop = 0;
      lastScrollTop.current = 0;
      restoredKeyRef.current = restoreKey;
      return;
    }

    let cancelled = false;
    let rafId = 0;
    isRestoringScrollRef.current = true;

    const alignToSaved = () => {
      if (cancelled) return;
      const targetEl = root.querySelector<HTMLElement>(`[data-page-num="${targetPage}"]`);
      if (!targetEl) return;
      const rootRect = root.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const nextTop = Math.max(
        0,
        root.scrollTop + (targetRect.top - (rootRect.top + 24)) + targetOffset * targetRect.height
      );
      root.scrollTop = nextTop;
      lastScrollTop.current = nextTop;
      restoredKeyRef.current = restoreKey;
    };

    const stopRestoring = () => {
      if (cancelled) return;
      cancelled = true;
      isRestoringScrollRef.current = false;
      ro?.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
      clearTimeout(settleTimer);
      root.removeEventListener('wheel', stopRestoring);
      root.removeEventListener('pointerdown', stopRestoring);
      root.removeEventListener('touchstart', stopRestoring);
      window.removeEventListener('keydown', stopRestoring);
    };

    const ro =
      typeof ResizeObserver !== 'undefined' && pagesStackRef.current
        ? new ResizeObserver(() => {
            if (!cancelled) {
              if (rafId) cancelAnimationFrame(rafId);
              rafId = requestAnimationFrame(alignToSaved);
            }
          })
        : null;
    if (ro && pagesStackRef.current) {
      ro.observe(pagesStackRef.current);
    }

    rafId = requestAnimationFrame(() => {
      alignToSaved();
      rafId = requestAnimationFrame(alignToSaved);
    });

    root.addEventListener('wheel', stopRestoring, { passive: true });
    root.addEventListener('pointerdown', stopRestoring, { passive: true });
    root.addEventListener('touchstart', stopRestoring, { passive: true });
    window.addEventListener('keydown', stopRestoring, { passive: true });

    const settleTimer = setTimeout(stopRestoring, 550);

    return () => {
      cancelled = true;
      isRestoringScrollRef.current = false;
      ro?.disconnect();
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
    scrollContainerRef,
  ]);

  // Ctrl+Wheel smooth zoom
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.1 : -0.1;
    adjustZoom(docHash, delta);
  };

  // Two-finger tap to Undo and three-finger tap to Redo on touchscreens
  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2 || e.touches.length === 3) {
      twoFingerTouchStart.current = {
        time: Date.now(),
        count: e.touches.length,
        moved: false,
      };
    }
  };
  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length >= 2) {
      twoFingerTouchStart.current.moved = true;
    }
  };
  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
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

  return (
    <div className="relative flex-1 h-full overflow-hidden flex flex-col">
      <ReadingRuler containerRef={scrollContainerRef} />

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onClick={() => {
          if (mode === 'read') setHudVisible(true);
          if (selectionInfo && window.getSelection()?.isCollapsed) {
            setSelectionInfo(null);
          }
        }}
        className="flex-1 overflow-y-scroll overflow-x-auto py-6 sm:py-8 pb-28"
        style={{
          paddingLeft: horizontalMargin,
          paddingRight: horizontalMargin,
          backgroundColor: 'var(--bg-desk)',
          scrollbarGutter: 'stable',
        }}
      >
        <div
          ref={pagesStackRef}
          className={
            isSpread
              ? 'flex items-start justify-center gap-5 min-w-fit mx-auto'
              : 'flex flex-col items-center gap-6 min-w-fit mx-auto'
          }
        >
          {visibleEntries.map(({ entry, visualNum }) => {
            if (!entry) return null;
            const shouldRenderFull =
              isSinglePage ||
              isSpread ||
              inViewPages.has(visualNum) ||
              Math.abs(visualNum - currentPage) <= 1;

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
                shouldRenderFull={shouldRenderFull}
                pinPeekMode={pinPeekMode}
                searchHighlightQuery={searchHighlightQuery}
                onPinPeekCaptured={onPinPeekCaptured}
                onTextSelected={setSelectionInfo}
              />
            );
          })}
        </div>
      </div>

      {/* Single / Spread Page Turn Controls */}
      {(isSinglePage || isSpread) && (
        <div className="pointer-events-none fixed inset-y-0 left-0 right-0 flex items-center justify-between px-3 z-20">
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
            className="pointer-events-auto w-9 h-9 flex items-center justify-center border folio-tray-shadow folio-radius-ui disabled:opacity-25 cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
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
            className="pointer-events-auto w-9 h-9 flex items-center justify-center border folio-tray-shadow folio-radius-ui disabled:opacity-25 cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
            aria-label="Next page"
          >
            <ChevronRight size={16} />
          </button>
        </div>
      )}

      {/* Subtle Bottom-Right Zoom Pill (Desktop) */}
      <div
        className="hidden md:flex fixed right-5 z-20 items-center gap-1 px-1.5 py-1 border folio-tray-shadow folio-radius-ui text-xs tabular-nums"
        style={{
          bottom:
            mode === 'read'
              ? 'calc(16px + var(--safe-bottom))'
              : 'calc(64px + var(--safe-bottom))',
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-muted)',
        }}
      >
        <button
          type="button"
          onClick={() => adjustZoom(docHash, -0.15)}
          className="w-6 h-6 flex items-center justify-center folio-radius-ui hover:bg-black/5 cursor-pointer"
          title="Zoom out"
        >
          <Minus size={12} />
        </button>
        <button
          type="button"
          onClick={() => setZoom(docHash, 1)}
          className="px-1.5 cursor-pointer"
          title="Reset zoom to 100%"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          onClick={() => adjustZoom(docHash, 0.15)}
          className="w-6 h-6 flex items-center justify-center folio-radius-ui hover:bg-black/5 cursor-pointer"
          title="Zoom in"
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
