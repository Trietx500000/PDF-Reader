import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, FileText, X } from 'lucide-react';
import type { PageEntry } from '@/types/folio';
import { pdfEngine, type PdfOutlineEntry } from '@/lib/pdfEngine';
import { computeFixedGridWindow } from '@/lib/pdfVirtualLayout';
import { useFolioStore } from '@/store/useFolioStore';

const SIDEBAR_ROW_HEIGHT_PX = 136;
const MAX_SIDEBAR_THUMBS = 36;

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
  onJumpToPage: (pageNum: number) => void;
}

export const TocSidebar: React.FC<TocSidebarProps> = ({
  docHash,
  pageEntries,
  currentPage,
  onJumpToPage,
}) => {
  const tocOpen = useFolioStore((s) => s.tocOpen);
  const setTocOpen = useFolioStore((s) => s.setTocOpen);
  const sidecar = useFolioStore((s) => s.sidecars[docHash]);

  const [tab, setTab] = useState<'thumbs' | 'outline' | 'bookmarks'>('thumbs');
  const [thumbState, setThumbState] = useState<{ docHash: string; urls: Record<number, string> }>({
    docHash,
    urls: {},
  });
  const [outlineState, setOutlineState] = useState<{
    docHash: string;
    entries: PdfOutlineEntry[];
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
    if (!tocOpen) return;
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
  }, [tocOpen, docHash]);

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
    if (!tocOpen || tab !== 'thumbs') {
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
  const bookmarks = sidecar?.bookmarks ?? [];

  return (
    <aside
      className="w-[220px] sm:w-[240px] shrink-0 h-full border-r flex flex-col z-20 select-none"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--divider-hairline)',
        color: 'var(--text-ink)',
      }}
    >
      <div
        className="px-3 py-2.5 flex items-center justify-between border-b"
        style={{ borderColor: 'var(--divider-hairline)' }}
      >
        <div className="flex items-center gap-1 text-[11px] font-medium">
          {(
            [
              { id: 'thumbs', label: 'Pages' },
              { id: 'outline', label: 'Outline' },
              { id: 'bookmarks', label: 'Saved' },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className="px-2 py-1 folio-radius-ui cursor-pointer"
              style={{
                backgroundColor: tab === t.id ? 'var(--bg-paper)' : 'transparent',
                color: tab === t.id ? 'var(--text-ink)' : 'var(--text-muted)',
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setTocOpen(false)}
          className="w-6 h-6 flex items-center justify-center folio-radius-ui cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
          aria-label="Close sidebar"
        >
          <X size={13} />
        </button>
      </div>

      <div
        ref={listRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="flex-1 overflow-y-auto p-3"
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
                    className="w-full flex flex-col items-center gap-1.5 p-2 mb-2.5 border transition-colors folio-radius-ui cursor-pointer"
                    style={{
                      height: SIDEBAR_ROW_HEIGHT_PX - 10,
                      backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                      borderColor: active ? 'var(--accent)' : 'transparent',
                    }}
                  >
                    {entry.kind === 'pdf' ? (
                      <div
                        className="w-28 aspect-[4/3] flex items-center justify-center overflow-hidden border folio-radius-paper"
                        style={{
                          backgroundColor: 'var(--bg-paper)',
                          borderColor: 'var(--border-subtle)',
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
                            Page {pNum}
                          </span>
                        )}
                      </div>
                    ) : (
                      <div
                        className={`w-28 aspect-[4/3] border flex items-center justify-center folio-radius-paper paper-template-${entry.insertedPage?.template ?? 'dot'}`}
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          Solution Sheet
                        </span>
                      </div>
                    )}
                    <span
                      className="text-[11px] tabular-nums"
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
          (outline.length === 0 ? (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              <FileText size={18} className="mx-auto mb-2 opacity-60" />
              No embedded outline in this PDF.
            </div>
          ) : (
            outline.map((item, i) => (
              <button
                key={i}
                type="button"
                onClick={() => onJumpToPage(item.pageNumber)}
                className="w-full text-left px-2.5 py-1.5 text-xs folio-radius-ui hover:opacity-80 flex items-center justify-between gap-2 cursor-pointer"
                style={{ backgroundColor: 'var(--bg-paper)' }}
              >
                <span className="truncate">{item.title}</span>
                <span className="tabular-nums text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {item.pageNumber}
                </span>
              </button>
            ))
          ))}

        {tab === 'bookmarks' &&
          (bookmarks.length === 0 ? (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              <Bookmark size={18} className="mx-auto mb-2 opacity-60" />
              No bookmarked pages yet.
            </div>
          ) : (
            bookmarks.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => onJumpToPage(p)}
                className="w-full text-left px-2.5 py-2 text-xs border folio-radius-ui flex items-center justify-between cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                <span>Bookmarked Page</span>
                <span className="tabular-nums font-medium" style={{ color: 'var(--accent)' }}>
                  p. {p}
                </span>
              </button>
            ))
          ))}
      </div>
    </aside>
  );
};
