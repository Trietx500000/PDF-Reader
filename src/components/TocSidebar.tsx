import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, FileText, X } from 'lucide-react';
import type { PageEntry } from '@/types/folio';
import { pdfEngine, type PdfOutlineEntry } from '@/lib/pdfEngine';
import { epubEngine, type EpubTocEntry } from '@/lib/epubEngine';
import { computeFixedGridWindow } from '@/lib/pdfVirtualLayout';
import { useFolioStore } from '@/store/useFolioStore';

const SIDEBAR_ROW_HEIGHT_PX = 136;
const MAX_SIDEBAR_THUMBS = 20;

function putBoundedThumb(
  prev: Record<number, string>,
  pageNum: number,
  url: string
): Record<number, string> {
  const keys = Object.keys(prev);
  if (keys.length < MAX_SIDEBAR_THUMBS || prev[pageNum]) {
    return { ...prev, [pageNum]: url };
  }
  const next = { ...prev };
  delete next[Number(keys[0])];
  next[pageNum] = url;
  return next;
}

interface TocSidebarProps {
  docHash: string;
  pageEntries: PageEntry[];
  currentPage: number;
  isEpub?: boolean;
  onJumpToPage: (pageNum: number) => void;
  onJumpToChapter?: (spineIndex: number, fragment?: string | null) => void;
}

export const TocSidebar: React.FC<TocSidebarProps> = ({
  docHash,
  pageEntries,
  currentPage,
  isEpub = false,
  onJumpToPage,
  onJumpToChapter,
}) => {
  const tocOpen = useFolioStore((s) => s.tocOpen);
  const setTocOpen = useFolioStore((s) => s.setTocOpen);
  const sidecar = useFolioStore((s) => s.sidecars[docHash]);

  const [tab, setTab] = useState<'thumbs' | 'outline' | 'bookmarks'>(isEpub ? 'outline' : 'thumbs');
  const [thumbState, setThumbState] = useState<{ docHash: string; urls: Record<number, string> }>({
    docHash,
    urls: {},
  });
  const [outlineState, setOutlineState] = useState<{
    docHash: string;
    entries: PdfOutlineEntry[];
  }>({ docHash, entries: [] });
  const [epubTocState, setEpubTocState] = useState<{
    docHash: string;
    entries: EpubTocEntry[];
  }>({ docHash, entries: [] });
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!tocOpen || !listRef.current) return;
    const el = listRef.current;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) setViewportHeight(e.contentRect.height);
    });
    ro.observe(el);
    setViewportHeight(el.clientHeight || 600);
    // Keep active page visible when opening sidebar on massive books
    const targetTop = Math.max(0, (currentPage - 2) * SIDEBAR_ROW_HEIGHT_PX);
    el.scrollTop = targetTop;
    setScrollTop(targetTop);
    return () => ro.disconnect();
  }, [tocOpen, docHash]);

  useEffect(() => {
    if (isEpub && tab === 'thumbs') {
      setTab('outline');
    }
  }, [isEpub, tab]);

  useEffect(() => {
    if (!tocOpen || isEpub) return;
    let cancelled = false;
    void pdfEngine
      .getOutline(docHash)
      .then((entries) => {
        if (!cancelled) setOutlineState({ docHash, entries });
      })
      .catch(() => {
        if (!cancelled) setOutlineState({ docHash, entries: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [tocOpen, docHash, isEpub]);

  useEffect(() => {
    if (!tocOpen || !isEpub) return;
    let cancelled = false;
    void epubEngine
      .loadPackage(docHash)
      .then((pkg) => {
        if (!cancelled) setEpubTocState({ docHash, entries: pkg.toc });
      })
      .catch(() => {
        if (!cancelled) setEpubTocState({ docHash, entries: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [tocOpen, docHash, isEpub]);

  const thumbWindow = useMemo(
    () =>
      computeFixedGridWindow({
        itemCount: pageEntries.length,
        columns: 1,
        rowHeightPx: SIDEBAR_ROW_HEIGHT_PX,
        scrollTop,
        viewportHeight,
        overscanRows: 3,
      }),
    [pageEntries.length, scrollTop, viewportHeight]
  );

  // Fetch thumbnails only for currently visible virtualized sidebar items
  useEffect(() => {
    if (!tocOpen || isEpub || tab !== 'thumbs') {
      setThumbState((prev) =>
        Object.keys(prev.urls).length === 0 ? prev : { docHash, urls: {} }
      );
      return;
    }
    if (thumbState.docHash !== docHash) {
      setThumbState({ docHash, urls: {} });
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        for (let idx = thumbWindow.startIdx; idx <= thumbWindow.endIdx; idx++) {
          if (cancelled) break;
          const entry = pageEntries[idx];
          if (!entry || entry.kind !== 'pdf' || entry.pdfPageIndex === undefined) continue;
          const pNum = entry.pdfPageIndex + 1;
          try {
            const url = await pdfEngine.renderThumbnail(docHash, pNum, 130);
            if (!cancelled && url) {
              setThumbState((prev) =>
                prev.docHash === docHash
                  ? { docHash, urls: putBoundedThumb(prev.urls, pNum, url) }
                  : { docHash, urls: { [pNum]: url } }
              );
            }
          } catch {
            // Skip failed page thumbnail without breaking remaining visible entries
          }
        }
      })();
    }, 60);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    tocOpen,
    tab,
    docHash,
    pageEntries,
    thumbWindow.startIdx,
    thumbWindow.endIdx,
  ]);

  if (!tocOpen) return null;

  const thumbs = thumbState.docHash === docHash ? thumbState.urls : {};
  const outline = outlineState.docHash === docHash ? outlineState.entries : [];
  const epubToc = epubTocState.docHash === docHash ? epubTocState.entries : [];
  const bookmarks = sidecar?.bookmarks ?? [];
  const sidebarTabs = isEpub
    ? ([
        { id: 'outline', label: 'Outline' },
        { id: 'bookmarks', label: 'Saved' },
      ] as const)
    : ([
        { id: 'thumbs', label: 'Pages' },
        { id: 'outline', label: 'Outline' },
        { id: 'bookmarks', label: 'Saved' },
      ] as const);

  return (
    <aside
      className="w-[216px] sm:w-[232px] shrink-0 h-full border-r flex flex-col z-20 select-none"
      style={{
        backgroundColor: 'color-mix(in srgb, var(--bg-surface) 76%, var(--bg-desk))',
        borderColor: 'var(--divider-hairline)',
        color: 'var(--text-ink)',
      }}
    >
      <div className="px-3 pt-2.5 pb-2 flex items-center justify-between gap-2">
        <div
          className="flex items-center p-0.5 rounded-full text-[11px] font-medium"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--bg-desk) 75%, transparent)',
          }}
        >
          {sidebarTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className="px-2.5 py-0.5 rounded-full transition-colors cursor-pointer"
              style={{
                backgroundColor: tab === t.id ? 'var(--bg-paper)' : 'transparent',
                color: tab === t.id ? 'var(--text-ink)' : 'var(--text-muted)',
                boxShadow: tab === t.id ? '0 1px 2px rgba(0,0,0,0.05)' : 'none',
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setTocOpen(false)}
          className="folio-tactile-btn w-6 h-6 flex items-center justify-center rounded-full hover:bg-black/5 cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
          aria-label="Close sidebar"
        >
          <X size={13} />
        </button>
      </div>

      <div
        ref={listRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="flex-1 overflow-y-auto px-2.5 pb-3 pt-1"
      >
        {tab === 'thumbs' && (
          <div>
            {thumbWindow.topSpacerPx > 0 && (
              <div aria-hidden style={{ height: thumbWindow.topSpacerPx }} />
            )}
            {pageEntries
              .slice(thumbWindow.startIdx, thumbWindow.endIdx + 1)
              .map((entry, offset) => {
                const idx = thumbWindow.startIdx + offset;
                const visualNum = idx + 1;
                const active = visualNum === currentPage;
                const pNum = (entry.pdfPageIndex ?? 0) + 1;
                const thumb = entry.kind === 'pdf' ? thumbs[pNum] : undefined;

                return (
                  <button
                    key={entry.key}
                    type="button"
                    onClick={() => onJumpToPage(visualNum)}
                    className="group w-full flex flex-col items-center gap-1.5 p-2 mb-2 rounded-xl transition-colors cursor-pointer hover:bg-black/4"
                    style={{
                      height: SIDEBAR_ROW_HEIGHT_PX - 10,
                      backgroundColor: active
                        ? 'color-mix(in srgb, var(--accent) 8%, transparent)'
                        : 'transparent',
                    }}
                  >
                    {entry.kind === 'pdf' ? (
                      <div
                        className={`w-28 aspect-[4/3] flex items-center justify-center overflow-hidden folio-radius-paper transition-shadow ${
                          active ? 'ring-2 ring-[var(--accent)]' : ''
                        }`}
                        style={{
                          backgroundColor: 'var(--bg-paper)',
                          boxShadow: 'var(--shadow-paper)',
                        }}
                      >
                        {thumb ? (
                          <img
                            src={thumb}
                            alt={`Page ${visualNum}`}
                            className="max-w-full max-h-full object-contain"
                          />
                        ) : (
                          <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                            {pNum}
                          </span>
                        )}
                      </div>
                    ) : (
                      <div
                        className={`w-28 aspect-[4/3] flex items-center justify-center folio-radius-paper paper-template-${entry.insertedPage?.template ?? 'dot'} ${
                          active ? 'ring-2 ring-[var(--accent)]' : ''
                        }`}
                        style={{ boxShadow: 'var(--shadow-paper)' }}
                      >
                        <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          Sheet
                        </span>
                      </div>
                    )}
                    <span
                      className={`text-[11px] tabular-nums ${active ? 'font-semibold' : ''}`}
                      style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
                    >
                      {visualNum}
                    </span>
                  </button>
                );
              })}
            {thumbWindow.bottomSpacerPx > 0 && (
              <div aria-hidden style={{ height: thumbWindow.bottomSpacerPx }} />
            )}
          </div>
        )}

        {tab === 'outline' &&
          (isEpub ? (
            epubToc.length === 0 ? (
              <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                <FileText size={16} strokeWidth={1.6} className="mx-auto mb-2 opacity-50" />
                No table of contents in this book
              </div>
            ) : (
              <nav aria-label="Table of contents" className="space-y-0.5">
                {epubToc.map((item, i) => {
                  const isActive = item.spineIndex + 1 === currentPage;
                  return (
                    <button
                      key={`${item.spineIndex}-${item.fragment ?? ''}-${i}`}
                      type="button"
                      onClick={() =>
                        onJumpToChapter
                          ? onJumpToChapter(item.spineIndex, item.fragment)
                          : onJumpToPage(item.spineIndex + 1)
                      }
                      className="folio-menu-item w-full text-left pr-2.5 py-1.5 text-xs rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors"
                      style={{
                        paddingLeft: `${10 + Math.min(4, item.level) * 12}px`,
                        backgroundColor: isActive
                          ? 'color-mix(in srgb, var(--accent) 10%, transparent)'
                          : 'transparent',
                        color: isActive ? 'var(--accent)' : 'var(--text-ink)',
                        fontWeight: item.level === 0 ? 500 : 400,
                      }}
                    >
                      <span className="truncate">{item.title}</span>
                      <span className="tabular-nums text-[10.5px] opacity-55 shrink-0">
                        {item.spineIndex + 1}
                      </span>
                    </button>
                  );
                })}
              </nav>
            )
          ) : outline.length === 0 ? (
            <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              <FileText size={16} strokeWidth={1.6} className="mx-auto mb-2 opacity-50" />
              No outline in this PDF
            </div>
          ) : (
            <div className="space-y-0.5">
              {outline.map((item, i) => {
                const isActive = item.pageNumber === currentPage;
                return (
                  <button
                    key={i}
                    type="button"
                    onClick={() => onJumpToPage(item.pageNumber)}
                    className="folio-menu-item w-full text-left px-2.5 py-1.5 text-xs rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors"
                    style={{
                      backgroundColor: isActive
                        ? 'color-mix(in srgb, var(--accent) 10%, transparent)'
                        : 'transparent',
                      color: isActive ? 'var(--accent)' : 'var(--text-ink)',
                    }}
                  >
                    <span className="truncate">{item.title}</span>
                    <span className="tabular-nums text-[11px] opacity-65 shrink-0">
                      {item.pageNumber}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}

        {tab === 'bookmarks' &&
          (bookmarks.length === 0 ? (
            <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              <Bookmark size={16} strokeWidth={1.6} className="mx-auto mb-2 opacity-50" />
              {isEpub ? 'No saved chapters yet' : 'No saved pages yet'}
            </div>
          ) : (
            <div className="space-y-0.5">
              {bookmarks.map((p) => {
                const isActive = p === currentPage;
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => onJumpToPage(p)}
                    className="folio-menu-item w-full text-left px-2.5 py-1.5 text-xs rounded-lg flex items-center justify-between cursor-pointer transition-colors"
                    style={{
                      backgroundColor: isActive
                        ? 'color-mix(in srgb, var(--accent) 10%, transparent)'
                        : 'transparent',
                    }}
                  >
                    <span>{isEpub ? `Chapter ${p}` : `Page ${p}`}</span>
                    <Bookmark
                      size={11.5}
                      fill="currentColor"
                      style={{ color: 'var(--ink-correct)' }}
                    />
                  </button>
                );
              })}
            </div>
          ))}
      </div>
    </aside>
  );
};
