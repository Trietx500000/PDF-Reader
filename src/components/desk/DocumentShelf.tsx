import React from 'react';
import { FileUp, FolderOpen, MoreHorizontal } from 'lucide-react';
import type { FolioDocumentMeta } from '@/types/folio';
import type { computePageFilterStyle } from '@/lib/themes';
import type { DeskViewMode } from '@/components/desk/CollectionTabsBar';

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

interface DocumentShelfProps {
  filteredDocs: FolioDocumentMeta[];
  activeCollection: string;
  viewMode: DeskViewMode;
  draggingDocHash: string | null;
  dragOverDocHash: string | null;
  opticalStyle: ReturnType<typeof computePageFilterStyle>;
  thumbFilter?: string;
  onOpenDocument: (docHash: string) => void;
  onOpenPicker: () => void;
  onDragStartDoc: (docHash: string) => void;
  onDragEndDoc: () => void;
  onDragOverDoc: (docHash: string) => void;
  onDragLeaveDoc: (docHash: string) => void;
  onDropOnDoc: (targetDocHash: string) => void;
  onOpenDocMenu: (docHash: string, x: number, y: number) => void;
}

export const DocumentShelf: React.FC<DocumentShelfProps> = ({
  filteredDocs,
  activeCollection,
  viewMode,
  draggingDocHash,
  dragOverDocHash,
  opticalStyle,
  thumbFilter,
  onOpenDocument,
  onOpenPicker,
  onDragStartDoc,
  onDragEndDoc,
  onDragOverDoc,
  onDragLeaveDoc,
  onDropOnDoc,
  onOpenDocMenu,
}) => {
  if (filteredDocs.length === 0) {
    return (
      <section>
        <div
          className="py-20 px-6 flex flex-col items-center text-center gap-3 rounded-2xl"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--bg-surface) 55%, transparent)',
          }}
        >
          <FolderOpen size={22} strokeWidth={1.6} style={{ color: 'var(--text-muted)' }} />
          <p className="text-sm font-medium">
            {activeCollection === 'All'
              ? 'Your desk is clear'
              : `Nothing in "${activeCollection}" yet`}
          </p>
          <p className="text-xs max-w-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Drop a PDF or EPUB anywhere on the desk, or open one from your files.
          </p>
          <button
            type="button"
            onClick={onOpenPicker}
            className="folio-tactile-btn mt-2 px-4 h-8 text-xs font-medium folio-radius-pill cursor-pointer hover:opacity-90"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--on-accent)',
            }}
          >
            Open Book or PDF
          </button>
        </div>
      </section>
    );
  }

  if (viewMode === 'list') {
    return (
      <section>
        <div className="divide-y" style={{ borderColor: 'var(--divider-hairline)' }}>
          {filteredDocs.map((doc) => {
            const pct = Math.round(doc.progress * 100);
            return (
              <div
                key={doc.docHash}
                onClick={() => onOpenDocument(doc.docHash)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenDocument(doc.docHash);
                  }
                }}
                className="folio-hover px-3 py-2.5 flex items-center justify-between gap-4 cursor-pointer folio-radius-ui transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className="w-8 h-10 flex items-center justify-center shrink-0 overflow-hidden folio-radius-paper"
                    style={{ backgroundColor: 'var(--bg-paper)' }}
                  >
                    {doc.thumbnailDataUrl ? (
                      <img
                        src={doc.thumbnailDataUrl}
                        alt=""
                        className="max-w-full max-h-full object-contain"
                        style={{ filter: thumbFilter }}
                      />
                    ) : (
                      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {doc.format === 'epub' ? 'EPUB' : 'PDF'}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-[14px] font-medium truncate">{doc.title}</p>
                    <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                      {doc.collection || 'All'}
                      {doc.quarantined
                        ? ' · Quarantine review required'
                        : ` · ${doc.pageCount} pages`}
                    </p>
                  </div>
                </div>
                <div
                  className="flex items-center gap-4 shrink-0 text-xs tabular-nums"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>{pct > 0 ? `${pct}%` : 'Unread'}</span>
                  <span className="hidden sm:inline w-16 text-right">
                    {formatRelativeTime(doc.lastOpenedAt)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  return (
    <section>
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-x-4 sm:gap-x-7 gap-y-7 sm:gap-y-10 items-end">
        {filteredDocs.map((doc) => {
          const pct = Math.round(doc.progress * 100);
          const isDragging = draggingDocHash === doc.docHash;
          const isDropTarget =
            dragOverDocHash === doc.docHash && draggingDocHash !== doc.docHash;
          return (
            <div
              key={doc.docHash}
              data-desk-card={doc.docHash}
              draggable
              onDragStart={(e) => {
                onDragStartDoc(doc.docHash);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', doc.docHash);
              }}
              onDragEnd={onDragEndDoc}
              onDragOver={(e) => {
                if (!draggingDocHash || draggingDocHash === doc.docHash) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                onDragOverDoc(doc.docHash);
              }}
              onDragLeave={() => onDragLeaveDoc(doc.docHash)}
              onDrop={(e) => {
                if (!draggingDocHash || draggingDocHash === doc.docHash) return;
                e.preventDefault();
                e.stopPropagation();
                onDropOnDoc(doc.docHash);
              }}
              className={`group flex flex-col transition-all ${
                isDragging ? 'opacity-45 scale-[0.98]' : ''
              } ${
                isDropTarget
                  ? 'ring-2 ring-[var(--accent)] ring-offset-2 folio-radius-paper'
                  : ''
              }`}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onOpenDocMenu(doc.docHash, e.clientX, e.clientY);
              }}
            >
              <div
                onClick={() => onOpenDocument(doc.docHash)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenDocument(doc.docHash);
                  }
                }}
                className={`relative w-full aspect-[3/4] ${
                  doc.aspectRatio > 1.15 ? 'sm:aspect-[4/3]' : ''
                } flex items-center justify-center transition-transform duration-150 group-hover:-translate-y-0.5 folio-radius-paper cursor-pointer overflow-hidden`}
                style={{
                  backgroundColor:
                    doc.thumbnailDataUrl && doc.aspectRatio <= 1.15
                      ? 'transparent'
                      : 'var(--bg-paper)',
                  boxShadow: 'var(--shadow-cover)',
                }}
              >
                <div className="relative w-full h-full flex items-center justify-center">
                  {doc.thumbnailDataUrl ? (
                    <img
                      src={doc.thumbnailDataUrl}
                      alt={doc.title}
                      draggable={false}
                      className="w-full h-full object-contain folio-radius-paper"
                      style={{ filter: thumbFilter }}
                    />
                  ) : doc.format === 'epub' ? (
                    <div
                      className="w-full h-full flex flex-col justify-between p-4 pl-5 text-left relative folio-radius-paper"
                      style={{
                        backgroundColor:
                          'color-mix(in srgb, var(--bg-surface) 88%, var(--accent) 12%)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div
                        aria-hidden="true"
                        className="absolute left-2.5 top-0 bottom-0 w-[1px]"
                        style={{ backgroundColor: 'var(--divider-hairline)' }}
                      />
                      <span
                        className="text-[9.5px] font-medium uppercase tracking-[0.14em]"
                        style={{ color: 'var(--accent)' }}
                      >
                        EPUB
                      </span>
                      <div className="min-w-0">
                        <p
                          className="text-[13px] font-medium leading-snug line-clamp-4"
                          style={{
                            color: 'var(--text-ink)',
                            fontFamily: "'Literata', Georgia, serif",
                          }}
                        >
                          {doc.title}
                        </p>
                        {doc.author && (
                          <p
                            className="mt-1.5 text-[10.5px] truncate"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {doc.author}
                          </p>
                        )}
                      </div>
                      <div
                        className="w-8 h-[1.5px] rounded-full opacity-50"
                        style={{ backgroundColor: 'var(--accent)' }}
                      />
                    </div>
                  ) : (
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      PDF
                    </span>
                  )}

                  {opticalStyle.tintOverlay && (
                    <div
                      className="pointer-events-none absolute inset-0"
                      style={{
                        backgroundColor: opticalStyle.tintOverlay,
                        opacity: 0.45,
                      }}
                    />
                  )}
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    onOpenDocMenu(doc.docHash, r.right, r.bottom + 4);
                  }}
                  className="hidden sm:flex opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity absolute top-2 right-2 w-6 h-6 items-center justify-center rounded-full cursor-pointer"
                  style={{
                    backgroundColor:
                      'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
                    color: 'var(--text-ink)',
                    boxShadow: '0 1px 4px rgba(0,0,0,0.08)',
                  }}
                  title="Document actions"
                  aria-label={`Actions for ${doc.title}`}
                >
                  <MoreHorizontal size={13} />
                </button>
              </div>

              <div
                className="w-full h-[1.5px] mt-2.5 overflow-hidden rounded-full"
                style={{
                  backgroundColor:
                    pct > 0
                      ? 'color-mix(in srgb, var(--border-subtle) 45%, transparent)'
                      : 'transparent',
                }}
              >
                {pct > 0 && (
                  <div
                    className="h-full transition-all rounded-full"
                    style={{
                      width: `${Math.max(4, pct)}%`,
                      backgroundColor: 'var(--accent)',
                    }}
                  />
                )}
              </div>

              <div className="mt-2 flex items-start justify-between gap-1">
                <button
                  type="button"
                  onClick={() => onOpenDocument(doc.docHash)}
                  className="flex-1 min-w-0 text-left cursor-pointer"
                >
                  <p className="folio-font-reading text-[13.5px] font-medium leading-snug line-clamp-2">
                    {doc.title}
                  </p>
                  <p
                    className="mt-0.5 text-xs tabular-nums truncate"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {doc.format === 'epub' && doc.author ? `${doc.author} · ` : ''}
                    {pct > 0 ? `${pct}% · ` : ''}
                    {formatRelativeTime(doc.lastOpenedAt)}
                  </p>
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    onOpenDocMenu(doc.docHash, r.right, r.bottom + 4);
                  }}
                  className="sm:hidden folio-hover -mr-1.5 -mt-0.5 w-8 h-8 shrink-0 flex items-center justify-center rounded-full cursor-pointer"
                  style={{ color: 'var(--text-muted)' }}
                  aria-label={`Actions for ${doc.title}`}
                >
                  <MoreHorizontal size={16} />
                </button>
              </div>
            </div>
          );
        })}

        {filteredDocs.length <= 3 && (
          <div className="hidden sm:flex flex-col">
            <button
              type="button"
              onClick={onOpenPicker}
              className="folio-hover w-full aspect-[3/4] flex flex-col items-center justify-center gap-2 p-4 border border-dashed folio-radius-paper cursor-pointer transition-colors"
              style={{
                borderColor: 'color-mix(in srgb, var(--text-muted) 35%, transparent)',
                color: 'var(--text-muted)',
              }}
            >
              <FileUp size={20} strokeWidth={1.6} />
              <span className="text-xs font-medium text-center">
                Drop or Open PDF / EPUB
              </span>
            </button>
            <div aria-hidden="true" className="h-[1.5px] mt-2.5" />
            <div aria-hidden="true" className="mt-2 h-[54px]" />
          </div>
        )}
      </div>
    </section>
  );
};
