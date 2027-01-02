import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { EpubFontFamilyId } from '@/types/folio';
import {
  epubEngine,
  type EpubPackageInfo,
  type SanitizedEpubChapter,
  type SanitizedEpubNode,
} from '@/lib/epubEngine';
import { computePageFilterStyle } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';
import { ReadingRuler } from '@/components/ReadingRuler';
import { SelectionPopover } from '@/components/SelectionPopover';

export const EPUB_FONT_STACKS: Record<EpubFontFamilyId, string> = {
  literary: "'Literata', 'Georgia', 'Times New Roman', serif",
  humanist: "'IBM Plex Sans', system-ui, -apple-system, sans-serif",
  classic: "'EB Garamond', 'Georgia', serif",
  accessible: "'Atkinson Hyperlegible', 'IBM Plex Sans', 'Verdana', system-ui, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, monospace",
};

interface EpubViewportProps {
  docHash: string;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  jumpToChapterRef?: React.MutableRefObject<
    ((spineIndex: number, fragment?: string | null) => void) | null
  >;
}

const VOID_TAGS = new Set(['br', 'hr', 'img']);

const REACT_ATTR_MAP: Record<string, string> = {
  colspan: 'colSpan',
  rowspan: 'rowSpan',
};

function renderSafeNode(
  node: SanitizedEpubNode,
  key: string,
  onInternalLink: (spineIndex: number, fragment?: string) => void
): React.ReactNode {
  if (node.kind === 'text') {
    return node.text ?? '';
  }
  const tag = node.tag || 'span';
  const props: Record<string, unknown> = { key };
  if (node.attrs) {
    for (const [attrName, attrVal] of Object.entries(node.attrs)) {
      props[REACT_ATTR_MAP[attrName] ?? attrName] = attrVal;
    }
  }

  if (tag === 'img') {
    props.loading = 'lazy';
    props.decoding = 'async';
    props.alt = (node.attrs?.alt as string | undefined) ?? '';
    return React.createElement('img', props);
  }

  if (tag === 'a') {
    if (node.internalLink) {
      const target = node.internalLink;
      props.href = `#${target.fragment ?? ''}`;
      props.onClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
        e.preventDefault();
        onInternalLink(target.spineIndex, target.fragment);
      };
    } else if (node.externalHref) {
      props.href = node.externalHref;
      props.target = '_blank';
      props.rel = 'noopener noreferrer';
    }
  }

  if (VOID_TAGS.has(tag)) {
    return React.createElement(tag, props);
  }

  const children = (node.children ?? []).map((child, idx) =>
    renderSafeNode(child, `${key}.${idx}`, onInternalLink)
  );
  return React.createElement(tag, props, ...children);
}

export const EpubViewport: React.FC<EpubViewportProps> = ({
  docHash,
  scrollContainerRef,
  jumpToChapterRef,
}) => {
  const preferences = useFolioStore((s) => s.preferences);
  const sidecar = useFolioStore((s) => s.sidecars[docHash]);
  const bookZenMode = useFolioStore((s) => s.bookZenMode);
  const hudVisible = useFolioStore((s) => s.hudVisible);
  const setHudVisible = useFolioStore((s) => s.setHudVisible);
  const setCurrentPage = useFolioStore((s) => s.setCurrentPage);
  const setScrollPageOffset = useFolioStore((s) => s.setScrollPageOffset);
  const addHighlight = useFolioStore((s) => s.addHighlight);
  const addNoteBox = useFolioStore((s) => s.addNoteBox);
  const setScratchpadOpen = useFolioStore((s) => s.setScratchpadOpen);
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const showToast = useFolioStore((s) => s.showToast);

  const [pkg, setPkg] = useState<EpubPackageInfo | null>(null);
  const [chapter, setChapter] = useState<SanitizedEpubChapter | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingChapter, setLoadingChapter] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  // Paginated sub-page state (for Single and Spread layouts)
  const [subPage, setSubPage] = useState(0);
  const [totalSubPages, setTotalSubPages] = useState(1);
  const [viewportSize, setViewportSize] = useState({ w: 960, h: 720 });
  const [pendingFragment, setPendingFragment] = useState<string | null>(null);
  const [pendingGoLastSubPage, setPendingGoLastSubPage] = useState(false);
  const [selectionInfo, setSelectionInfo] = useState<{
    x: number;
    y: number;
    text: string;
    spineIndex: number;
  } | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const flowRef = useRef<HTMLElement>(null);
  const restoredForChapterRef = useRef<string>('');
  const lastScrollTopRef = useRef(0);
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchSwipeStartRef = useRef<{ x: number; y: number } | null>(null);

  const totalChapters = Math.max(1, pkg?.spine.length ?? 1);
  const activeSpineIndex = Math.max(
    0,
    Math.min(totalChapters - 1, (sidecar?.currentPage ?? 1) - 1)
  );
  const layout = preferences.readLayout;
  const isSpread = layout === 'spread' && viewportSize.w >= 900;
  const isPaginated = layout === 'single' || layout === 'spread';
  const isRtl = pkg?.direction === 'rtl';
  const columnsCount = isSpread ? 2 : 1;

  const opticalStyle = useMemo(() => computePageFilterStyle(preferences), [preferences]);

  // Load EPUB package once per document
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setPkg(null);
    setChapter(null);
    void epubEngine
      .loadPackage(docHash)
      .then((info) => {
        if (cancelled) return;
        setPkg(info);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [docHash]);

  // Load active spine chapter on demand and revoke previous chapter blob URLs cleanly
  useEffect(() => {
    if (!pkg) return;
    let cancelled = false;
    let loadedUrls: string[] = [];
    setLoadingChapter(true);
    setLoadError(null);

    void epubEngine
      .loadChapterContent(docHash, activeSpineIndex)
      .then((loaded) => {
        if (cancelled) {
          for (const u of loaded.blobUrls) URL.revokeObjectURL(u);
          return;
        }
        loadedUrls = loaded.blobUrls;
        setChapter(loaded);
        setLoadingChapter(false);
        setAnnouncement(
          `${loaded.title}, chapter ${activeSpineIndex + 1} of ${pkg.spine.length}`
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadingChapter(false);
        setLoadError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      for (const u of loadedUrls) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
    };
  }, [docHash, pkg, activeSpineIndex]);

  // Track viewport size for crisp column pagination
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const measure = () => {
      setViewportSize({
        w: Math.max(320, el.clientWidth),
        h: Math.max(320, el.clientHeight),
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollContainerRef]);

  // Compute paginated column geometry before navigation helpers reference pageStridePx
  const isNarrowViewport = viewportSize.w < 768;
  const columnGapPx = isSpread ? 56 : isNarrowViewport ? 28 : 40;
  const sidePaddingPx = isNarrowViewport
    ? Math.max(14, Math.min(24, Math.round(preferences.readMarginsPx * 0.45)))
    : Math.max(16, Math.min(96, preferences.readMarginsPx));
  const paginatedInnerW = useMemo(() => {
    const maxStageW = isSpread
      ? Math.min(viewportSize.w - sidePaddingPx * 2, Math.max(760, preferences.epubMeasureCh * 16.5))
      : Math.min(viewportSize.w - sidePaddingPx * 2, Math.max(280, preferences.epubMeasureCh * 10.6));
    return Math.max(260, Math.round(maxStageW));
  }, [viewportSize.w, sidePaddingPx, isSpread, preferences.epubMeasureCh]);
  const paginatedInnerH = Math.max(
    240,
    viewportSize.h - (bookZenMode ? 56 : isNarrowViewport ? 56 : 112)
  );
  const pageStridePx = paginatedInnerW + columnGapPx;

  // Navigation helpers
  const goToChapter = useCallback(
    (spineIndex: number, fragment?: string | null, startAtEnd = false) => {
      if (!pkg) return;
      const clamped = Math.max(0, Math.min(pkg.spine.length - 1, spineIndex));
      setSelectionInfo(null);
      setPendingFragment(fragment ?? null);
      setPendingGoLastSubPage(startAtEnd);
      restoredForChapterRef.current = '';
      if (clamped !== activeSpineIndex) {
        setCurrentPage(docHash, clamped + 1, pkg.spine.length);
        setScrollPageOffset(docHash, startAtEnd ? 1 : 0);
      } else {
        if (fragment && flowRef.current) {
          if (isPaginated) {
            const target = flowRef.current.querySelector(`[id="${CSS.escape(fragment)}"]`);
            if (target) {
              const flowRect = flowRef.current.getBoundingClientRect();
              const targetRect = target.getBoundingClientRect();
              const offsetPx = isRtl
                ? flowRect.right - targetRect.right
                : targetRect.left - flowRect.left;
              const pageIdx = Math.max(
                0,
                Math.min(totalSubPages - 1, Math.floor(Math.max(0, offsetPx) / Math.max(1, pageStridePx)))
              );
              setSubPage(pageIdx);
              setScrollPageOffset(docHash, totalSubPages > 1 ? pageIdx / (totalSubPages - 1) : 0);
            }
          } else {
            const target = flowRef.current.querySelector(`[id="${CSS.escape(fragment)}"]`);
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
          setPendingFragment(null);
        } else {
          setSubPage(startAtEnd ? Math.max(0, totalSubPages - 1) : 0);
          if (!isPaginated && scrollContainerRef.current) {
            scrollContainerRef.current.scrollTop = startAtEnd
              ? scrollContainerRef.current.scrollHeight
              : 0;
          }
        }
      }
    },
    [
      pkg,
      activeSpineIndex,
      docHash,
      setCurrentPage,
      setScrollPageOffset,
      totalSubPages,
      isPaginated,
      isRtl,
      pageStridePx,
      scrollContainerRef,
    ]
  );

  useEffect(() => {
    if (jumpToChapterRef) {
      jumpToChapterRef.current = (idx, frag) => goToChapter(idx, frag, false);
    }
    return () => {
      if (jumpToChapterRef) jumpToChapterRef.current = null;
    };
  }, [jumpToChapterRef, goToChapter]);

  // Recompute paginated column count whenever chapter, font size, measure, or viewport changes
  useLayoutEffect(() => {
    if (!isPaginated || !flowRef.current || !chapter) return;
    const el = flowRef.current;
    const count = Math.max(1, Math.ceil((el.scrollWidth - 2) / Math.max(1, pageStridePx)));
    setTotalSubPages(count);

    if (pendingGoLastSubPage) {
      setSubPage(count - 1);
      setPendingGoLastSubPage(false);
    } else if (pendingFragment) {
      const target = el.querySelector(`[id="${CSS.escape(pendingFragment)}"]`);
      if (target) {
        const flowRect = el.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const offsetPx = isRtl
          ? flowRect.right - targetRect.right
          : targetRect.left - flowRect.left;
        const pageIdx = Math.max(
          0,
          Math.min(count - 1, Math.floor(Math.max(0, offsetPx) / Math.max(1, pageStridePx)))
        );
        setSubPage(pageIdx);
      } else {
        setSubPage(0);
      }
      restoredForChapterRef.current = `${docHash}:${chapter.spineIndex}`;
      setPendingFragment(null);
    } else if (restoredForChapterRef.current !== `${docHash}:${chapter.spineIndex}`) {
      restoredForChapterRef.current = `${docHash}:${chapter.spineIndex}`;
      const savedOffset = sidecar?.scrollPageOffset ?? 0;
      const targetPage = Math.max(0, Math.min(count - 1, Math.round(savedOffset * (count - 1))));
      setSubPage(targetPage);
    } else {
      setSubPage((prev) => Math.max(0, Math.min(count - 1, prev)));
    }
  }, [
    isPaginated,
    isRtl,
    chapter,
    docHash,
    pageStridePx,
    paginatedInnerH,
    preferences.epubFontSizePx,
    preferences.epubLineHeight,
    preferences.epubFontFamily,
    preferences.epubMeasureCh,
    preferences.epubParagraphSpacingEm,
    preferences.epubLetterSpacingEm,
    preferences.epubTextAlign,
    pendingFragment,
    pendingGoLastSubPage,
    sidecar?.scrollPageOffset,
  ]);

  // Restore scroll offset in Continuous mode or jump to #fragment
  useEffect(() => {
    if (!chapter || isPaginated) return;
    const scroller = scrollContainerRef.current;
    if (!scroller) return;

    if (pendingFragment) {
      const target = flowRef.current?.querySelector(`[id="${CSS.escape(pendingFragment)}"]`);
      setPendingFragment(null);
      if (target) {
        target.scrollIntoView({ behavior: 'auto', block: 'start' });
        return;
      }
    }

    const key = `${docHash}:${chapter.spineIndex}`;
    if (restoredForChapterRef.current !== key) {
      restoredForChapterRef.current = key;
      const frac = sidecar?.scrollPageOffset ?? 0;
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTop = Math.round(frac * maxScroll);
      lastScrollTopRef.current = scroller.scrollTop;
    }
  }, [chapter, isPaginated, docHash, pendingFragment, scrollContainerRef, sidecar?.scrollPageOffset]);

  // Turn forward/back by page or chapter
  const turnPage = useCallback(
    (delta: 1 | -1) => {
      if (!pkg) return;
      if (isPaginated) {
        const next = subPage + delta;
        if (next >= 0 && next < totalSubPages) {
          setSubPage(next);
          setScrollPageOffset(docHash, totalSubPages > 1 ? next / (totalSubPages - 1) : 0);
          setAnnouncement(`Page ${next + 1} of ${totalSubPages}`);
        } else if (delta === 1 && activeSpineIndex < pkg.spine.length - 1) {
          goToChapter(activeSpineIndex + 1, null, false);
        } else if (delta === -1 && activeSpineIndex > 0) {
          goToChapter(activeSpineIndex - 1, null, true);
        }
      } else {
        const scroller = scrollContainerRef.current;
        if (!scroller) return;
        const step = Math.round(scroller.clientHeight * 0.85);
        scroller.scrollBy({
          top: delta * step,
          behavior: 'smooth',
        });
      }
    },
    [
      pkg,
      isPaginated,
      subPage,
      totalSubPages,
      activeSpineIndex,
      docHash,
      setScrollPageOffset,
      goToChapter,
      scrollContainerRef,
    ]
  );

  // Full keyboard navigation & font-size shortcuts (WCAG Operable)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (document.querySelector('dialog[open]')) return;

      if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        const next = Math.min(28, preferences.epubFontSizePx + 1);
        updatePreference('epubFontSizePx', next);
        showToast(`Font size ${next}px`);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        const next = Math.max(14, preferences.epubFontSizePx - 1);
        updatePreference('epubFontSizePx', next);
        showToast(`Font size ${next}px`);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        updatePreference('epubFontSizePx', 18);
        showToast('Font size reset to 18px');
        return;
      }

      if (e.key === 'ArrowRight' || e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) {
        if (isPaginated || e.key === 'ArrowRight') {
          e.preventDefault();
          turnPage(e.key === 'ArrowRight' && isRtl ? -1 : 1);
        }
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp' || (e.key === ' ' && e.shiftKey)) {
        if (isPaginated || e.key === 'ArrowLeft') {
          e.preventDefault();
          turnPage(e.key === 'ArrowLeft' && isRtl ? 1 : -1);
        }
      } else if (e.key === 'Home' && isPaginated) {
        e.preventDefault();
        setSubPage(0);
      } else if (e.key === 'End' && isPaginated) {
        e.preventDefault();
        setSubPage(Math.max(0, totalSubPages - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isPaginated,
    isRtl,
    turnPage,
    totalSubPages,
    preferences.epubFontSizePx,
    updatePreference,
    showToast,
  ]);

  // Continuous scroll tracking & HUD auto-hide
  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || isPaginated || !chapter) return;
    const top = el.scrollTop;
    const prev = lastScrollTopRef.current;
    lastScrollTopRef.current = top;

    if (preferences.autoHideTopBarInRead) {
      if (top > prev + 16 && top > 80 && hudVisible) setHudVisible(false);
      else if (top < prev - 14 && !hudVisible) setHudVisible(true);
    }

    if (scrollSaveTimerRef.current) clearTimeout(scrollSaveTimerRef.current);
    scrollSaveTimerRef.current = setTimeout(() => {
      const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
      setScrollPageOffset(docHash, Math.max(0, Math.min(1, top / maxScroll)));
    }, 180);
  }, [
    scrollContainerRef,
    isPaginated,
    chapter,
    preferences.autoHideTopBarInRead,
    hudVisible,
    setHudVisible,
    setScrollPageOffset,
    docHash,
  ]);

  useEffect(() => {
    return () => {
      if (scrollSaveTimerRef.current) clearTimeout(scrollSaveTimerRef.current);
    };
  }, []);

  // Text selection popover handler (Copy / Quote to Notes)
  const handleMouseUp = useCallback(() => {
    if (!chapter) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setSelectionInfo(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setSelectionInfo(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!flowRef.current?.contains(range.commonAncestorContainer)) {
      return;
    }
    const rect = range.getBoundingClientRect();
    setSelectionInfo({
      x: rect.left + rect.width / 2,
      y: Math.max(56, rect.top - 10),
      text,
      spineIndex: chapter.spineIndex,
    });
  }, [chapter]);

  const renderedNodes = useMemo(() => {
    if (!chapter) return null;
    return chapter.nodes.map((node, idx) =>
      renderSafeNode(node, `${chapter.spineIndex}-${idx}`, (spIdx, frag) => {
        goToChapter(spIdx, frag, false);
      })
    );
  }, [chapter, goToChapter]);

  const proseStyle: React.CSSProperties = {
    fontFamily: EPUB_FONT_STACKS[preferences.epubFontFamily],
    fontSize: `${preferences.epubFontSizePx}px`,
    lineHeight: preferences.epubLineHeight,
    letterSpacing: `${preferences.epubLetterSpacingEm}em`,
    wordSpacing: `${(preferences.epubLetterSpacingEm * 1.8).toFixed(3)}em`,
    textAlign: preferences.epubTextAlign,
    hyphens: preferences.epubTextAlign === 'justify' ? 'auto' : 'none',
    ['--epub-para-gap' as string]: `${preferences.epubParagraphSpacingEm}em`,
    color: 'var(--text-ink)',
  };

  const chapterPercent = pkg
    ? Math.round(
        ((activeSpineIndex +
          (isPaginated
            ? totalSubPages > 1
              ? subPage / (totalSubPages - 1)
              : 1
            : sidecar?.scrollPageOffset ?? 0)) /
          Math.max(1, pkg.spine.length)) *
          100
      )
    : 0;

  return (
    <div
      className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col"
      style={{ backgroundColor: 'var(--bg-paper)' }}
    >
      {/* Screen-reader live region announcing chapter/page navigation */}
      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>

      {/* Subtle ambient warmth overlay matching Folio's theme */}
      {opticalStyle.tintOverlay && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-10"
          style={{
            backgroundColor: opticalStyle.tintOverlay,
            mixBlendMode: opticalStyle.tintBlend,
            opacity: 0.4,
          }}
        />
      )}

      {/* Optional Reading Ruler */}
      <ReadingRuler containerRef={scrollContainerRef} />

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onPointerUp={handleMouseUp}
        onTouchStart={(e) => {
          if (isPaginated && e.touches.length === 1) {
            touchSwipeStartRef.current = {
              x: e.touches[0].clientX,
              y: e.touches[0].clientY,
            };
          } else {
            touchSwipeStartRef.current = null;
          }
        }}
        onTouchEnd={(e) => {
          if (!isPaginated || !touchSwipeStartRef.current || e.changedTouches.length !== 1) return;
          const start = touchSwipeStartRef.current;
          touchSwipeStartRef.current = null;
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) return;
          const dx = e.changedTouches[0].clientX - start.x;
          const dy = e.changedTouches[0].clientY - start.y;
          if (Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.4) {
            const dir = dx < 0 ? (isRtl ? -1 : 1) : (isRtl ? 1 : -1);
            turnPage(dir);
          }
        }}
        onClick={(e) => {
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed) return;
          const target = e.target as HTMLElement | null;
          if (target?.closest('a, button, input, textarea, [role="button"]')) return;
          if (isPaginated && isNarrowViewport && scrollContainerRef.current) {
            const rect = scrollContainerRef.current.getBoundingClientRect();
            const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
            if (relX < 0.22) {
              turnPage(isRtl ? 1 : -1);
              return;
            }
            if (relX > 0.78) {
              turnPage(isRtl ? -1 : 1);
              return;
            }
          }
          if (!bookZenMode) setHudVisible(!hudVisible);
        }}
        className={`flex-1 w-full relative ${
          isPaginated ? 'overflow-hidden flex items-center justify-center' : 'overflow-y-auto'
        }`}
        style={{
          paddingTop: isNarrowViewport
            ? 'calc(14px + var(--safe-top))'
            : isPaginated
              ? bookZenMode
                ? 36
                : 56
              : bookZenMode
                ? 48
                : 68,
          paddingBottom: isNarrowViewport
            ? 'calc(34px + var(--safe-bottom))'
            : isPaginated
              ? 52
              : 108,
        }}
      >
        {loadError ? (
          <div className="max-w-md mx-auto my-20 p-6 folio-radius-ui border text-center space-y-3" style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-surface)' }}>
            <p className="text-sm font-medium">Unable to open book chapter</p>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {loadError}
            </p>
            <div className="flex items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => goToChapter(activeSpineIndex, null, false)}
                className="folio-hover px-3 py-1.5 text-xs font-medium folio-radius-control cursor-pointer"
                style={{ backgroundColor: 'var(--bg-paper)', color: 'var(--text-ink)' }}
              >
                Retry
              </button>
              {pkg && activeSpineIndex < pkg.spine.length - 1 && (
                <button
                  type="button"
                  onClick={() => goToChapter(activeSpineIndex + 1, null, false)}
                  className="px-3 py-1.5 text-xs font-medium folio-radius-control cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--on-accent)' }}
                >
                  Next Chapter
                </button>
              )}
            </div>
          </div>
        ) : !pkg || (loadingChapter && !chapter) ? (
          <div className="py-24 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            Opening chapter…
          </div>
        ) : isPaginated ? (
          <div
            ref={stageRef}
            className="relative overflow-hidden"
            style={{
              width: `${paginatedInnerW}px`,
              height: `${paginatedInnerH}px`,
            }}
          >
            {/* Subtle book-spine hairline in 2-page Spread mode */}
            {isSpread && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute top-4 bottom-4 left-1/2 -translate-x-1/2 w-[1px]"
                style={{ backgroundColor: 'var(--divider-hairline)' }}
              />
            )}

            <article
              ref={flowRef}
              lang={pkg.language || 'en'}
              dir={pkg.direction}
              className="epub-prose h-full will-change-transform transition-transform duration-200 ease-out motion-reduce:transition-none"
              style={{
                ...proseStyle,
                columnCount: columnsCount,
                columnGap: `${columnGapPx}px`,
                columnFill: 'auto',
                width: `${paginatedInnerW}px`,
                height: `${paginatedInnerH}px`,
                transform: `translate3d(${isRtl ? subPage * pageStridePx : -subPage * pageStridePx}px, 0, 0)`,
              }}
            >
              {renderedNodes}
            </article>
          </div>
        ) : (
          <div
            className="mx-auto w-full"
            style={{
              maxWidth: `min(100%, ${preferences.epubMeasureCh}ch)`,
              paddingLeft: `${Math.max(20, sidePaddingPx)}px`,
              paddingRight: `${Math.max(20, sidePaddingPx)}px`,
            }}
          >
            <article
              ref={flowRef}
              lang={pkg.language || 'en'}
              dir={pkg.direction}
              className="epub-prose"
              style={proseStyle}
            >
              {renderedNodes}
            </article>

            {/* Quiet End-of-Chapter Navigation */}
            <nav
              aria-label="Chapter navigation"
              className="mt-16 pt-6 border-t flex items-center justify-between gap-4"
              style={{ borderColor: 'var(--divider-hairline)' }}
            >
              <button
                type="button"
                disabled={activeSpineIndex <= 0}
                onClick={() => goToChapter(activeSpineIndex - 1, null, false)}
                className="folio-tactile-btn folio-hover inline-flex items-center gap-1.5 text-xs font-medium px-3 py-2 folio-radius-pill disabled:opacity-25 disabled:pointer-events-none cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
              >
                <ChevronLeft size={14} />
                <span>Previous Chapter</span>
              </button>

              <button
                type="button"
                disabled={activeSpineIndex >= pkg.spine.length - 1}
                onClick={() => goToChapter(activeSpineIndex + 1, null, false)}
                className="folio-tactile-btn inline-flex items-center gap-1.5 text-xs font-medium px-3.5 py-2 rounded-full hover:opacity-90 disabled:opacity-25 disabled:pointer-events-none cursor-pointer"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                  color: 'var(--accent)',
                }}
              >
                <span>Next Chapter</span>
                <ChevronRight size={14} />
              </button>
            </nav>
          </div>
        )}
      </div>

      {/* Edge Page Turn Controls (Desktop Single / Spread — phones use tap zones & swipe) */}
      {isPaginated && pkg && (
        <div className="hidden md:flex pointer-events-none absolute inset-y-0 left-0 right-0 items-center justify-between px-3 z-20">
          <button
            type="button"
            disabled={isRtl ? activeSpineIndex >= pkg.spine.length - 1 && subPage >= totalSubPages - 1 : activeSpineIndex === 0 && subPage === 0}
            onClick={() => turnPage(isRtl ? 1 : -1)}
            aria-label={isRtl ? 'Next page' : 'Previous page'}
            className="folio-tactile-btn pointer-events-auto w-9 h-9 flex items-center justify-center folio-radius-pill opacity-35 hover:opacity-100 focus-visible:opacity-100 disabled:!opacity-0 disabled:pointer-events-none cursor-pointer transition-opacity"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--bg-surface) 88%, transparent)',
              boxShadow: 'var(--shadow-paper)',
              color: 'var(--text-ink)',
            }}
          >
            <ChevronLeft size={16} />
          </button>

          <button
            type="button"
            disabled={isRtl ? activeSpineIndex === 0 && subPage === 0 : activeSpineIndex >= pkg.spine.length - 1 && subPage >= totalSubPages - 1}
            onClick={() => turnPage(isRtl ? -1 : 1)}
            aria-label={isRtl ? 'Previous page' : 'Next page'}
            className="folio-tactile-btn pointer-events-auto w-9 h-9 flex items-center justify-center folio-radius-pill opacity-35 hover:opacity-100 focus-visible:opacity-100 disabled:!opacity-0 disabled:pointer-events-none cursor-pointer transition-opacity"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--bg-surface) 88%, transparent)',
              boxShadow: 'var(--shadow-paper)',
              color: 'var(--text-ink)',
            }}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      )}

      {/* Whisper-Quiet Bottom Reading Progress Indicator (desktop only — mobile uses unified bottom reading footer) */}
      {pkg && chapter && !bookZenMode && (
        <div
          className={`hidden md:flex pointer-events-none absolute bottom-[calc(12px+var(--safe-bottom))] left-1/2 -translate-x-1/2 z-20 px-3 py-1 rounded-full text-[11px] tabular-nums whitespace-nowrap items-center gap-1.5 max-w-[calc(100%-24px)] transition-opacity duration-200 ${
            hudVisible ? 'opacity-75' : 'opacity-30'
          }`}
          style={{
            backgroundColor: 'color-mix(in srgb, var(--bg-surface) 78%, transparent)',
            color: 'var(--text-muted)',
          }}
        >
          <span className="max-w-[180px] sm:max-w-[240px] truncate">{chapter.title}</span>
          {isPaginated && (
            <span className="shrink-0">
              · p.{subPage + 1}/{totalSubPages}
            </span>
          )}
          <span className="shrink-0">· {Math.min(100, Math.max(0, chapterPercent))}%</span>
        </div>
      )}

      {/* Selection Popover (Copy / Save Quote Highlight / Send to Notes) */}
      {selectionInfo && (
        <SelectionPopover
          x={selectionInfo.x}
          y={selectionInfo.y}
          selectedText={selectionInfo.text}
          onHighlight={(color) => {
            addHighlight(docHash, {
              id: `hi-${Date.now()}`,
              pageIndex: selectionInfo.spineIndex,
              pageId: `epub:${selectionInfo.spineIndex}`,
              rects: [],
              color,
              text: selectionInfo.text,
              epubRange: {
                spineIndex: selectionInfo.spineIndex,
                startOffset: 0,
                endOffset: selectionInfo.text.length,
              },
              createdAt: Date.now(),
            });
            showToast('Saved highlight to bookmarks & notes');
            window.getSelection()?.removeAllRanges();
            setSelectionInfo(null);
          }}
          onAddNote={() => {
            setScratchpadOpen(true);
            addNoteBox(docHash, {
              id: `note-${Date.now()}`,
              pageId: `scratch:${docHash}`,
              x: 0.06,
              y: 0.06,
              width: 0.82,
              content: `> ${selectionInfo.text.slice(0, 260)}\n\n`,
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
