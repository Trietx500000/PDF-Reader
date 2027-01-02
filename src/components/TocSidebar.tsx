import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, Copy, FileText, Highlighter, StickyNote, X } from 'lucide-react';
import type { PageEntry } from '@/types/folio';
import { pdfEngine, type PdfOutlineEntry } from '@/lib/pdfEngine';
import { epubEngine, type EpubTocEntry } from '@/lib/epubEngine';
import { computeFixedGridWindow } from '@/lib/pdfVirtualLayout';
import { getThumbnailFilterStyle } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';

const SIDEBAR_ROW_HEIGHT_PX = 160;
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
  const themeId = useFolioStore((s) => s.preferences.themeId);
  const showToast = useFolioStore((s) => s.showToast);

  const [tab, setTab] = useState<'thumbs' | 'outline' | 'notes'>(isEpub ? 'outline' : 'thumbs');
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

  const thumbFilter = useMemo(() => getThumbnailFilterStyle(themeId), [themeId]);

  useEffect(() => {
    if (!tocOpen || !listRef.current) return;
    const el = listRef.current;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) setViewportHeight(e.contentRect.height);
    });
    ro.observe(el);
    setViewportHeight(el.clientHeight || 600);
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
            const url = await pdfEngine.renderThumbnail(docHash, pNum, 150);
            if (!cancelled && url) {
              setThumbState((prev) =>
                prev.docHash === docHash
                  ? { docHash, urls: putBoundedThumb(prev.urls, pNum, url) }
                  : { docHash, urls: { [pNum]: url } }
              );
            }
          } catch {
            // Skip failed thumbnail
          }
        }
      })();
    }, 60);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [tocOpen, tab, docHash, pageEntries, thumbWindow.startIdx, thumbWindow.endIdx]);

  if (!tocOpen) return null;

  const thumbs = thumbState.docHash === docHash ? thumbState.urls : {};
  const outline = outlineState.docHash === docHash ? outlineState.entries : [];
  const epubToc = epubTocState.docHash === docHash ? epubTocState.entries : [];
  const bookmarks = sidecar?.bookmarks ?? [];
  const highlights = sidecar?.highlights ?? [];
  const noteBoxes = sidecar?.noteBoxes ?? [];

  const pageNumForKey = (pageId: string, fallback = 1) => {
    const idx = pageEntries.findIndex((p) => p.key === pageId);
    return idx >= 0 ? idx + 1 : fallback;
  };

  const handleCopyMarkdownNotes = async () => {
    const lines: string[] = [];
    for (const h of highlights) {
      const p = isEpub ? (h.epubRange?.spineIndex ?? h.pageIndex) + 1 : pageNumForKey(h.pageId, h.pageIndex + 1);
      lines.push(`- **${isEpub ? 'Ch.' : 'p.'} ${p}** — > ${h.text.replace(/\s+/g, ' ').trim()}`);
    }
    for (const n of noteBoxes) {
      if (!n.content.trim()) continue;
      const label = n.pageId.startsWith('scratch:') ? 'Scratchpad' : `${isEpub ? 'Ch.' : 'p.'} ${pageNumForKey(n.pageId)}`;
      lines.push(`- **${label} Note**: ${n.content.trim()}`);
    }
    if (lines.length === 0) return;
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      showToast('Copied annotations as Markdown');
    } catch {
      showToast('Clipboard unavailable');
    }
  };

  const sidebarTabs = isEpub
    ? ([
        { id: 'outline', label: 'Outline' },
        { id: 'notes', label: 'Notes' },
      ] as const)
    : ([
        { id: 'thumbs', label: 'Pages' },
        { id: 'outline', label: 'Outline' },
        { id: 'notes', label: 'Notes' },
      ] as const);

  const jumpAndMaybeClose = (pageNum: number) => {
    onJumpToPage(pageNum);
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setTocOpen(false);
    }
  };

  return (
    <>
      {/* Scrim backdrop when rendered as overlay drawer on < 1024px viewports (above mobile bottom dock) */}
      <div
        aria-hidden="true"
        onClick={() => setTocOpen(false)}
        className="lg:hidden fixed inset-0 z-[45] folio-scrim"
      />

      <aside
        aria-label="Contents, Pages, and Notes"
        className="fixed lg:static inset-y-0 left-0 w-[84vw] max-w-[340px] lg:w-[228px] shrink-0 h-full border-r flex flex-col z-[48] lg:z-20 select-none folio-tray-shadow lg:shadow-none"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--divider-hairline)',
          color: 'var(--text-ink)',
          paddingTop: 'var(--safe-top)',
          paddingBottom: 'var(--safe-bottom)',
        }}
      >
        <div className="px-3 pt-3 pb-2 flex items-center justify-between gap-2">
          <div
            className="flex items-center p-0.5 folio-radius-pill text-xs font-medium"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--bg-desk) 88%, transparent)',
            }}
          >
            {sidebarTabs.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className="px-2.5 py-1 folio-radius-pill transition-colors cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                    color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                    boxShadow: active
                      ? 'inset 0 0 0 1px color-mix(in srgb, var(--text-ink) 12%, transparent), 0 1px 2px rgba(0,0,0,0.08)'
                      : 'none',
                  }}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => setTocOpen(false)}
            className="folio-tactile-btn folio-hover w-7 h-7 flex items-center justify-center folio-radius-pill cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Close sidebar"
          >
            <X size={14} />
          </button>
        </div>

        <div
          ref={listRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          className="flex-1 overflow-y-auto px-2.5 pb-4 pt-1"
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
                      onClick={() => jumpAndMaybeClose(visualNum)}
                      className="folio-hover group w-full flex flex-col items-center justify-center gap-1.5 p-2 mb-2 folio-radius-ui transition-colors cursor-pointer"
                      style={{
                        height: SIDEBAR_ROW_HEIGHT_PX - 10,
                        backgroundColor: active
                          ? 'color-mix(in srgb, var(--accent) 12%, transparent)'
                          : 'transparent',
                      }}
                    >
                      {entry.kind === 'pdf' ? (
                        <div className="w-[112px] h-[112px] flex items-end justify-center">
                          {thumb ? (
                            <img
                              src={thumb}
                              alt={`Page ${visualNum}`}
                              className={`max-w-full max-h-full object-contain folio-radius-paper transition-shadow ${
                                active ? 'ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--bg-surface)]' : ''
                              }`}
                              style={{
                                filter: thumbFilter,
                                boxShadow: 'var(--shadow-paper)',
                              }}
                            />
                          ) : (
                            <div
                              className={`w-[82px] h-[106px] flex items-center justify-center folio-radius-paper text-xs ${
                                active ? 'ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--bg-surface)]' : ''
                              }`}
                              style={{
                                backgroundColor: 'var(--bg-paper)',
                                color: 'var(--text-muted)',
                                boxShadow: 'var(--shadow-paper)',
                              }}
                            >
                              {pNum}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div
                          className={`w-[86px] h-[112px] flex items-center justify-center folio-radius-paper paper-template-${entry.insertedPage?.template ?? 'dot'} ${
                            active ? 'ring-2 ring-[var(--accent)]' : ''
                          }`}
                          style={{ boxShadow: 'var(--shadow-paper)' }}
                        >
                          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            Sheet
                          </span>
                        </div>
                      )}
                      <span
                        className={`text-xs tabular-nums ${active ? 'font-semibold' : ''}`}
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
                  <FileText size={18} strokeWidth={1.5} className="mx-auto mb-2 opacity-60" />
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
                        onClick={() => {
                          if (onJumpToChapter) onJumpToChapter(item.spineIndex, item.fragment);
                          else onJumpToPage(item.spineIndex + 1);
                          if (typeof window !== 'undefined' && window.innerWidth < 1024) {
                            setTocOpen(false);
                          }
                        }}
                        className="folio-menu-item folio-font-reading w-full text-left pr-2.5 py-1.5 text-[13px] folio-radius-ui flex items-center justify-between gap-2 cursor-pointer transition-colors"
                        style={{
                          paddingLeft: `${10 + Math.min(4, item.level) * 12}px`,
                          backgroundColor: isActive
                            ? 'color-mix(in srgb, var(--accent) 12%, transparent)'
                            : 'transparent',
                          color: isActive ? 'var(--accent)' : 'var(--text-ink)',
                          fontWeight: item.level === 0 ? 500 : 400,
                        }}
                      >
                        <span className="truncate">{item.title}</span>
                        <span
                          className="tabular-nums text-[11px] shrink-0"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {item.spineIndex + 1}
                        </span>
                      </button>
                    );
                  })}
                </nav>
              )
            ) : outline.length === 0 ? (
              <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                <FileText size={18} strokeWidth={1.5} className="mx-auto mb-2 opacity-60" />
                No outline in this PDF
              </div>
            ) : (
              <div className="space-y-0.5">
                {outline.map((item, i) => {
                  const isActive = item.pageNumber === currentPage;
                  const level = (item as PdfOutlineEntry & { level?: number }).level ?? 0;
                  return (
                    <button
                      key={i}
                      type="button"
                      onClick={() => jumpAndMaybeClose(item.pageNumber)}
                      className="folio-menu-item folio-font-reading w-full text-left pr-2.5 py-1.5 text-[13px] folio-radius-ui flex items-center justify-between gap-2 cursor-pointer transition-colors"
                      style={{
                        paddingLeft: `${10 + Math.min(4, level) * 12}px`,
                        backgroundColor: isActive
                          ? 'color-mix(in srgb, var(--accent) 12%, transparent)'
                          : 'transparent',
                        color: isActive ? 'var(--accent)' : 'var(--text-ink)',
                      }}
                    >
                      <span className="truncate">{item.title}</span>
                      <span
                        className="tabular-nums text-[11px] shrink-0"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {item.pageNumber}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}

          {tab === 'notes' && (
            <div className="space-y-4">
              {(highlights.length > 0 || noteBoxes.some((n) => n.content.trim())) && (
                <button
                  type="button"
                  onClick={() => void handleCopyMarkdownNotes()}
                  className="folio-hover w-full h-8 px-2.5 flex items-center justify-center gap-1.5 text-xs font-medium folio-radius-control cursor-pointer"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--bg-desk) 80%, transparent)',
                    color: 'var(--accent)',
                  }}
                >
                  <Copy size={12.5} />
                  <span>Copy Notes (Markdown)</span>
                </button>
              )}

              {bookmarks.length > 0 && (
                <section className="space-y-1">
                  <h3
                    className="px-2 text-[11px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Bookmarks ({bookmarks.length})
                  </h3>
                  {bookmarks.map((p) => (
                    <button
                      key={`bm-${p}`}
                      type="button"
                      onClick={() => jumpAndMaybeClose(p)}
                      className="folio-menu-item w-full text-left px-2.5 py-1.5 text-[13px] folio-radius-ui flex items-center justify-between cursor-pointer"
                      style={{
                        backgroundColor:
                          p === currentPage
                            ? 'color-mix(in srgb, var(--accent) 12%, transparent)'
                            : 'transparent',
                      }}
                    >
                      <span>{isEpub ? `Chapter ${p}` : `Page ${p}`}</span>
                      <Bookmark
                        size={12}
                        fill="currentColor"
                        style={{ color: 'var(--ink-correct)' }}
                      />
                    </button>
                  ))}
                </section>
              )}

              {highlights.length > 0 && (
                <section className="space-y-1.5">
                  <h3
                    className="px-2 text-[11px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Highlights ({highlights.length})
                  </h3>
                  {highlights.map((h) => {
                    const targetPage = isEpub
                      ? (h.epubRange?.spineIndex ?? h.pageIndex) + 1
                      : pageNumForKey(h.pageId, h.pageIndex + 1);
                    return (
                      <button
                        key={h.id}
                        type="button"
                        onClick={() => jumpAndMaybeClose(targetPage)}
                        className="folio-hover w-full text-left px-2.5 py-2 folio-radius-ui space-y-1 cursor-pointer"
                        style={{
                          backgroundColor: 'color-mix(in srgb, var(--bg-paper) 75%, transparent)',
                        }}
                      >
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="inline-flex items-center gap-1 font-medium" style={{ color: 'var(--accent)' }}>
                            <Highlighter size={11} />
                            {isEpub ? `Ch. ${targetPage}` : `p. ${targetPage}`}
                          </span>
                        </div>
                        <p className="folio-font-reading text-xs leading-snug line-clamp-3">
                          {h.text}
                        </p>
                      </button>
                    );
                  })}
                </section>
              )}

              {noteBoxes.filter((n) => n.content.trim()).length > 0 && (
                <section className="space-y-1.5">
                  <h3
                    className="px-2 text-[11px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Sticky Notes ({noteBoxes.filter((n) => n.content.trim()).length})
                  </h3>
                  {noteBoxes
                    .filter((n) => n.content.trim())
                    .map((n) => {
                      const isScratch = n.pageId.startsWith('scratch:');
                      const targetPage = pageNumForKey(n.pageId, 1);
                      return (
                        <button
                          key={n.id}
                          type="button"
                          onClick={() => {
                            if (!isScratch) jumpAndMaybeClose(targetPage);
                          }}
                          className="folio-hover w-full text-left px-2.5 py-2 folio-radius-ui space-y-1 cursor-pointer"
                          style={{
                            backgroundColor: 'color-mix(in srgb, var(--bg-paper) 75%, transparent)',
                          }}
                        >
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                            <StickyNote size={11} />
                            {isScratch ? 'Scratchpad' : isEpub ? `Ch. ${targetPage}` : `p. ${targetPage}`}
                          </span>
                          <p className="folio-font-reading text-xs leading-snug line-clamp-3">
                            {n.content}
                          </p>
                        </button>
                      );
                    })}
                </section>
              )}

              {bookmarks.length === 0 &&
                highlights.length === 0 &&
                noteBoxes.filter((n) => n.content.trim()).length === 0 && (
                  <div className="py-10 text-center text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    <Bookmark size={18} strokeWidth={1.5} className="mx-auto mb-2 opacity-60" />
                    No bookmarks, highlights, or notes yet.
                  </div>
                )}
            </div>
          )}
        </div>
      </aside>
    </>
  );
};
