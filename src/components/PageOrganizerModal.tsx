import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckSquare,
  Download,
  FilePlus2,
  GripVertical,
  RotateCw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { PageEntry } from '@/types/folio';
import { pdfEngine } from '@/lib/pdfEngine';
import { exportFlattenedPdf } from '@/lib/pdfExporter';
import { computeFixedGridWindow } from '@/lib/pdfVirtualLayout';
import { useFolioStore } from '@/store/useFolioStore';

const ORGANIZER_CARD_HEIGHT_PX = 208;
const ORGANIZER_ROW_HEIGHT_PX = 224; // 208 + gap-4 (16px)
const MAX_ORGANIZER_THUMBS = 20;

function putBoundedOrganizerThumb(
  prev: Record<number, string>,
  pageNum: number,
  url: string
): Record<number, string> {
  const keys = Object.keys(prev);
  if (keys.length < MAX_ORGANIZER_THUMBS || prev[pageNum]) {
    return { ...prev, [pageNum]: url };
  }
  const next = { ...prev };
  delete next[Number(keys[0])];
  next[pageNum] = url;
  return next;
}

interface PageOrganizerModalProps {
  docHash: string;
  pageEntries: PageEntry[];
}

export const PageOrganizerModal: React.FC<PageOrganizerModalProps> = (props) => {
  const open = useFolioStore((s) => s.pageOrganizerOpen);
  if (!open) return null;
  return <PageOrganizerModalInner {...props} />;
};

const PageOrganizerModalInner: React.FC<PageOrganizerModalProps> = ({
  docHash,
  pageEntries,
}) => {
  const setOpen = useFolioStore((s) => s.setPageOrganizerOpen);
  const openExportModal = useFolioStore((s) => s.openExportModal);
  const setPageOrder = useFolioStore((s) => s.setPageOrder);
  const insertScratchPage = useFolioStore((s) => s.insertScratchPage);
  const sidecar = useFolioStore((s) => s.sidecars[docHash]);
  const docFileName = useFolioStore(
    (s) => s.library.find((d) => d.docHash === docHash)?.fileName
  );
  const showToast = useFolioStore((s) => s.showToast);

  const [thumbs, setThumbs] = useState<Record<number, string>>({});
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(520);
  const [columns, setColumns] = useState(() =>
    typeof window !== 'undefined'
      ? window.innerWidth >= 768
        ? 4
        : window.innerWidth >= 640
          ? 3
          : 2
      : 4
  );
  const gridContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setThumbs({});
    setSelectedKeys([]);
    setDragIdx(null);
    setScrollTop(0);
  }, [docHash]);

  useEffect(() => {
    const updateCols = () => {
      setColumns(window.innerWidth >= 768 ? 4 : window.innerWidth >= 640 ? 3 : 2);
    };
    window.addEventListener('resize', updateCols);
    return () => window.removeEventListener('resize', updateCols);
  }, []);

  useEffect(() => {
    const el = gridContainerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) setViewportHeight(e.contentRect.height);
    });
    ro.observe(el);
    setViewportHeight(el.clientHeight || 520);
    return () => ro.disconnect();
  }, []);

  const gridWindow = useMemo(
    () =>
      computeFixedGridWindow({
        itemCount: pageEntries.length,
        columns,
        rowHeightPx: ORGANIZER_ROW_HEIGHT_PX,
        scrollTop,
        viewportHeight,
        overscanRows: 1,
      }),
    [pageEntries.length, columns, scrollTop, viewportHeight]
  );

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        for (let idx = gridWindow.startIdx; idx <= gridWindow.endIdx; idx++) {
          if (cancelled) break;
          const entry = pageEntries[idx];
          if (!entry || entry.kind !== 'pdf' || entry.pdfPageIndex === undefined) continue;
          const pNum = entry.pdfPageIndex + 1;
          try {
            const url = await pdfEngine.renderThumbnail(docHash, pNum, 150);
            if (!cancelled && url) {
              setThumbs((p) => (p[pNum] ? p : putBoundedOrganizerThumb(p, pNum, url)));
            }
          } catch {
            // Skip failed page thumbnail without breaking visible range
          }
        }
      })();
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [docHash, pageEntries, gridWindow.startIdx, gridWindow.endIdx]);

  const rotatePage = (idx: number) => {
    const next = pageEntries.map((entry, i) =>
      i === idx
        ? { ...entry, rotation: (((entry.rotation + 90) % 360) as 0 | 90 | 180 | 270) }
        : entry
    );
    setPageOrder(docHash, next);
  };

  const deletePage = (idx: number) => {
    if (pageEntries.length <= 1) {
      showToast('A document needs at least one page');
      return;
    }
    const prevOrder = [...pageEntries];
    const removedKey = pageEntries[idx]?.key;
    const next = pageEntries.filter((_, i) => i !== idx);
    if (removedKey) {
      setSelectedKeys((prev) => prev.filter((k) => k !== removedKey));
    }
    setPageOrder(docHash, next);
    showToast(`Deleted page ${idx + 1}`, {
      label: 'Undo',
      onClick: () => setPageOrder(docHash, prevOrder),
    });
  };

  const handleDrop = (targetIdx: number) => {
    if (dragIdx === null || dragIdx === targetIdx) {
      setDragIdx(null);
      return;
    }
    const copy = [...pageEntries];
    const [moved] = copy.splice(dragIdx, 1);
    copy.splice(targetIdx, 0, moved);
    setPageOrder(docHash, copy);
    setDragIdx(null);
  };

  const toggleSelect = (key: string) => {
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const handleExtractSelected = async () => {
    if (!sidecar || selectedKeys.length === 0) return;
    const subset = pageEntries.filter((e) => selectedKeys.includes(e.key));
    if (subset.length === 0) {
      setSelectedKeys([]);
      return;
    }
    try {
      await exportFlattenedPdf(
        docHash,
        `${(docFileName?.replace(/\.pdf$/i, '') || 'folio')}-extract.pdf`,
        subset,
        sidecar
      );
      showToast(`Extracted ${subset.length} page(s) to PDF`);
    } catch (err) {
      showToast(`Extract failed: ${String(err)}`);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 folio-scrim"
      onClick={() => setOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Page Organizer"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl max-h-[88dvh] flex flex-col border folio-tray-shadow folio-radius-ui overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        {/* Header */}
        <div
          className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-2 border-b"
          style={{ borderColor: 'var(--divider-hairline)' }}
        >
          <div>
            <h2 className="text-sm font-semibold">Page Organizer</h2>
            <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              Drag pages to reorder, rotate 90°, delete, extract, or insert a grid sheet.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                const lastPdf = [...pageEntries]
                  .reverse()
                  .find((e) => e.kind === 'pdf')?.pdfPageIndex ?? 0;
                insertScratchPage(docHash, lastPdf, 'grid');
              }}
              className="h-8 px-2.5 flex items-center gap-1.5 text-xs font-medium border folio-radius-ui cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--accent)',
              }}
            >
              <FilePlus2 size={13} />
              <span>+ Grid Page</span>
            </button>

            {selectedKeys.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => void handleExtractSelected()}
                  className="h-8 px-2.5 flex items-center gap-1.5 text-xs font-semibold folio-radius-control cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--on-accent)' }}
                >
                  <Download size={13} />
                  <span>Extract ({selectedKeys.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    openExportModal(selectedKeys);
                    setOpen(false);
                  }}
                  className="h-8 px-2.5 flex items-center gap-1 text-xs font-medium border folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-ink)',
                  }}
                  title="Open full Export Studio with selected pages"
                >
                  <span>Options…</span>
                </button>
              </>
            )}

            <button
              type="button"
              aria-label="Close Page Organizer"
              onClick={() => setOpen(false)}
              className="folio-hover w-8 h-8 flex items-center justify-center folio-radius-pill cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Virtualized Page Grid */}
        <div
          ref={gridContainerRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          className="flex-1 overflow-y-auto p-5"
        >
          {gridWindow.topSpacerPx > 0 && (
            <div aria-hidden style={{ height: gridWindow.topSpacerPx }} />
          )}
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
            {pageEntries
              .slice(gridWindow.startIdx, gridWindow.endIdx + 1)
              .map((entry, offset) => {
                const idx = gridWindow.startIdx + offset;
                const pNum = (entry.pdfPageIndex ?? 0) + 1;
                const thumb = entry.kind === 'pdf' ? thumbs[pNum] : undefined;
                const selected = selectedKeys.includes(entry.key);

                return (
                  <div
                    key={entry.key}
                    draggable
                    onDragStart={() => setDragIdx(idx)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => handleDrop(idx)}
                    className="group p-2.5 border flex flex-col gap-2 folio-radius-ui transition-all"
                    style={{
                      height: ORGANIZER_CARD_HEIGHT_PX,
                      backgroundColor: 'var(--bg-paper)',
                      borderColor: selected ? 'var(--accent)' : 'var(--border-subtle)',
                      opacity: dragIdx === idx ? 0.5 : 1,
                    }}
                  >
                <div className="flex items-center justify-between text-[11px]">
                  <span className="flex items-center gap-1 cursor-grab" style={{ color: 'var(--text-muted)' }}>
                    <GripVertical size={12} />
                    <span className="tabular-nums font-medium">#{idx + 1}</span>
                  </span>
                  <button
                    type="button"
                    aria-pressed={selected}
                    aria-label={selected ? `Deselect page ${idx + 1}` : `Select page ${idx + 1}`}
                    onClick={() => toggleSelect(entry.key)}
                    className="folio-hover w-6 h-6 flex items-center justify-center folio-radius-control cursor-pointer"
                    style={{ color: selected ? 'var(--accent)' : 'var(--text-muted)' }}
                    title="Select for extraction"
                  >
                    {selected ? <CheckSquare size={14} /> : <Square size={14} />}
                  </button>
                </div>

                <div
                  className="w-full aspect-[4/3] flex items-center justify-center overflow-hidden border folio-radius-paper"
                  style={{
                    borderColor: 'var(--divider-hairline)',
                    backgroundColor: 'var(--bg-surface)',
                  }}
                >
                  {entry.kind === 'pdf' ? (
                    thumb ? (
                      <img
                        src={thumb}
                        alt={`Page ${idx + 1}`}
                        className="max-w-full max-h-full object-contain transition-transform"
                        style={{ transform: `rotate(${entry.rotation}deg)` }}
                      />
                    ) : (
                      <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        PDF p.{pNum}
                      </span>
                    )
                  ) : (
                    <div
                      className={`w-full h-full flex items-center justify-center paper-template-${entry.insertedPage?.template ?? 'dot'}`}
                    >
                      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        Study Sheet
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={() => rotatePage(idx)}
                    className="folio-hover h-7 px-2 flex items-center gap-1 text-[11px] folio-radius-control cursor-pointer"
                    style={{ color: 'var(--text-muted)' }}
                    title="Rotate 90°"
                  >
                    <RotateCw size={11} />
                    <span>{entry.rotation}°</span>
                  </button>

                  <button
                    type="button"
                    aria-label={`Delete page ${idx + 1}`}
                    onClick={() => deletePage(idx)}
                    className="folio-hover h-7 w-7 flex items-center justify-center folio-radius-control cursor-pointer"
                    style={{ color: 'var(--status-danger)' }}
                    title="Delete page"
                  >
                    <Trash2 size={12.5} />
                  </button>
                </div>
              </div>
                );
              })}
          </div>
          {gridWindow.bottomSpacerPx > 0 && (
            <div aria-hidden style={{ height: gridWindow.bottomSpacerPx }} />
          )}
        </div>
      </div>
    </div>
  );
};
