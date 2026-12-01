import React, { useEffect, useState } from 'react';
import { Bookmark, FileText, X } from 'lucide-react';
import type { PageEntry } from '@/types/folio';
import { pdfEngine, type PdfOutlineEntry } from '@/lib/pdfEngine';
import { useFolioStore } from '@/store/useFolioStore';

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
  const [thumbs, setThumbs] = useState<Record<number, string>>({});
  const [outline, setOutline] = useState<PdfOutlineEntry[]>([]);

  useEffect(() => {
    if (!tocOpen) return;
    let cancelled = false;
    void pdfEngine.getOutline(docHash).then((entries) => {
      if (!cancelled) setOutline(entries);
    });

    // Progressive thumbnail generation for PDF pages
    const loadThumbs = async () => {
      for (const entry of pageEntries) {
        if (cancelled) break;
        if (entry.kind === 'pdf' && entry.pdfPageIndex !== undefined) {
          const pNum = entry.pdfPageIndex + 1;
          if (!thumbs[pNum]) {
            const url = await pdfEngine.renderThumbnail(docHash, pNum, 130);
            if (!cancelled && url) {
              setThumbs((prev) => ({ ...prev, [pNum]: url }));
            }
          }
        }
      }
    };
    void loadThumbs();
    return () => {
      cancelled = true;
    };
  }, [tocOpen, docHash, pageEntries.length]);

  if (!tocOpen) return null;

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

      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {tab === 'thumbs' &&
          pageEntries.map((entry, idx) => {
            const visualNum = idx + 1;
            const active = visualNum === currentPage;
            const pNum = (entry.pdfPageIndex ?? 0) + 1;
            const thumb = entry.kind === 'pdf' ? thumbs[pNum] : undefined;

            return (
              <button
                key={entry.key}
                type="button"
                onClick={() => onJumpToPage(visualNum)}
                className="w-full flex flex-col items-center gap-1.5 p-2 border transition-colors folio-radius-ui cursor-pointer"
                style={{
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
