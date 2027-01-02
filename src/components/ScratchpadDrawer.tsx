import React, { useRef, useState } from 'react';
import { ChevronRight, Plus, Sigma, Trash2, X } from 'lucide-react';
import type { PaperTemplateId } from '@/types/folio';
import { PAPER_TEMPLATES } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';
import { InkCanvas } from '@/components/InkCanvas';
import { NoteOverlay } from '@/components/NoteOverlay';

interface ScratchpadDrawerProps {
  docHash: string;
  isEpub?: boolean;
  onJumpToChapter?: (spineIndex: number) => void;
}

export const ScratchpadDrawer: React.FC<ScratchpadDrawerProps> = ({
  docHash,
  isEpub = false,
  onJumpToChapter,
}) => {
  const mode = useFolioStore((s) => s.mode);
  const scratchpadOpen = useFolioStore((s) => s.scratchpadOpen);
  const setScratchpadOpen = useFolioStore((s) => s.setScratchpadOpen);
  const sidecar = useFolioStore((s) => s.sidecars[docHash]);
  const setScratchpadTemplate = useFolioStore((s) => s.setScratchpadTemplate);
  const studyTool = useFolioStore((s) => s.studyTool);
  const selectedElement = useFolioStore((s) => s.selectedElement);
  const setSelectedElement = useFolioStore((s) => s.setSelectedElement);
  const preferences = useFolioStore((s) => s.preferences);
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const addNoteBox = useFolioStore((s) => s.addNoteBox);
  const removeHighlight = useFolioStore((s) => s.removeHighlight);
  const removeNoteBox = useFolioStore((s) => s.removeNoteBox);
  const updateNoteBox = useFolioStore((s) => s.updateNoteBox);

  const canvasBoxRef = useRef<HTMLDivElement>(null);
  const [boxSize, setBoxSize] = useState({ w: 520, h: 740 });
  const [sheetHeightPx, setSheetHeightPx] = useState(740);

  const template: PaperTemplateId =
    sidecar?.scratchpadTemplate ?? preferences.paperTemplate;
  const pageId = `scratch:${docHash}`;
  const strokes = (sidecar?.strokes ?? []).filter((s) => s.pageId === pageId);
  const notes = (sidecar?.noteBoxes ?? []).filter((n) => n.pageId === pageId);
  const epubHighlights = isEpub
    ? (sidecar?.highlights ?? []).filter(
        (h) => Boolean(h.epubRange) || h.pageId.startsWith('epub:')
      )
    : [];

  const measureRef = (node: HTMLDivElement | null) => {
    canvasBoxRef.current = node;
    if (node) {
      const w = node.clientWidth || 520;
      const h = node.clientHeight || sheetHeightPx;
      if (Math.abs(w - boxSize.w) > 8 || Math.abs(h - boxSize.h) > 8) {
        setBoxSize({ w, h });
      }
    }
  };

  if (!isEpub && mode === 'read') return null;
  if (!scratchpadOpen) return null;

  const activeInkTool =
    studyTool === 'select'
      ? 'none'
      : studyTool === 'homework'
        ? 'pen'
        : studyTool;

  const addQuickNote = () => {
    addNoteBox(docHash, {
      id: `note-${Date.now()}`,
      pageId,
      x: 0.08,
      y: 0.08 + (notes.length % 5) * 0.14,
      width: 0.78,
      content: '',
      createdAt: Date.now(),
    });
  };

  return (
    <section
      aria-label={isEpub ? 'Notes and Highlights' : 'Engineering Scratchpad'}
      className="fixed bottom-0 left-0 right-0 h-[52dvh] pb-[calc(66px+var(--safe-bottom))] md:pb-0 md:static md:h-full border-t md:border-t-0 md:border-l flex flex-col z-[25] md:z-30 shrink-0 transition-all"
      style={{
        width:
          typeof window !== 'undefined' && window.innerWidth >= 768
            ? `${100 - preferences.scratchpadSplitRatio}%`
            : '100%',
        maxWidth: typeof window !== 'undefined' && window.innerWidth >= 768 ? '560px' : undefined,
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--divider-hairline)',
        color: 'var(--text-ink)',
      }}
    >
      {/* Mobile top grip bar */}
      <div className="md:hidden flex justify-center pt-1.5 pb-0.5">
        <span
          className="w-8 h-1 rounded-full"
          style={{ backgroundColor: 'var(--border-subtle)' }}
        />
      </div>

      {/* Scratchpad / EPUB Notes Header */}
      <div
        className="px-3 py-2 flex items-center justify-between gap-2 border-b shrink-0"
        style={{ borderColor: 'var(--divider-hairline)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[13px] font-semibold truncate">
            {isEpub ? 'Notes & Highlights' : 'Scratchpad'}
          </span>
          {!isEpub && (
            <select
              aria-label="Scratchpad paper template"
              value={template}
              onChange={(e) =>
                setScratchpadTemplate(docHash, e.target.value as PaperTemplateId)
              }
              className="h-7 px-2 text-xs border folio-radius-control outline-none cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-ink)',
              }}
            >
              {PAPER_TEMPLATES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.short}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex items-center gap-1">
          {!isEpub && (
            <div className="hidden lg:flex items-center gap-0.5 mr-1">
              {([50, 60, 70] as const).map((ratio) => (
                <button
                  key={ratio}
                  type="button"
                  onClick={() => updatePreference('scratchpadSplitRatio', ratio)}
                  className="folio-hover px-1.5 py-0.5 text-[11px] tabular-nums folio-radius-control cursor-pointer"
                  style={{
                    backgroundColor:
                      preferences.scratchpadSplitRatio === ratio
                        ? 'var(--bg-paper)'
                        : 'transparent',
                    color:
                      preferences.scratchpadSplitRatio === ratio
                        ? 'var(--accent)'
                        : 'var(--text-muted)',
                  }}
                  title={`PDF ${ratio}% / Scratchpad ${100 - ratio}%`}
                >
                  {ratio}/{100 - ratio}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={addQuickNote}
            className="folio-hover h-7 px-2 flex items-center gap-1 text-xs font-medium folio-radius-control cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-paper)',
              color: 'var(--text-ink)',
            }}
            title={isEpub ? 'Add Reading Note' : 'Insert Markdown / KaTeX Note'}
          >
            {!isEpub && <Sigma size={12} />}
            <Plus size={11} />
            <span>Note</span>
          </button>

          <button
            type="button"
            onClick={() => setScratchpadOpen(false)}
            className="folio-hover h-8 w-8 md:h-7 md:w-7 flex items-center justify-center folio-radius-control cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            title={isEpub ? 'Close Notes (S)' : 'Collapse Scratchpad (S)'}
            aria-label={isEpub ? 'Close Notes and Highlights' : 'Close Scratchpad'}
          >
            <ChevronRight size={15} className="hidden md:block" />
            <X size={15} className="md:hidden" />
          </button>
        </div>
      </div>

      {isEpub ? (
        <div className="flex-1 overflow-y-auto p-3.5 space-y-5">
          <div className="space-y-2">
            <p
              className="text-[11px] font-semibold uppercase tracking-wider px-0.5"
              style={{ color: 'var(--text-muted)' }}
            >
              Highlights ({epubHighlights.length})
            </p>
            {epubHighlights.length === 0 ? (
              <p
                className="text-xs px-3 py-5 folio-radius-ui text-center leading-relaxed"
                style={{
                  color: 'var(--text-muted)',
                  backgroundColor: 'color-mix(in srgb, var(--bg-desk) 55%, transparent)',
                }}
              >
                Select any passage in the book to save a highlight or quote.
              </p>
            ) : (
              epubHighlights.map((h) => {
                const spineIdx = h.epubRange?.spineIndex ?? h.pageIndex;
                return (
                  <div
                    key={h.id}
                    className="group p-3 folio-radius-ui space-y-1.5"
                    style={{
                      backgroundColor: 'var(--bg-paper)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onJumpToChapter?.(spineIdx)}
                        className="inline-flex items-center gap-1.5 text-xs font-medium cursor-pointer hover:underline"
                        style={{ color: 'var(--accent)' }}
                      >
                        <span
                          aria-hidden="true"
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{
                            backgroundColor: h.color === 'coral' ? '#E07A5F' : '#F3C86A',
                          }}
                        />
                        <span>Chapter {spineIdx + 1}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeHighlight(docHash, h.id)}
                        className="opacity-65 hover:opacity-100 cursor-pointer p-1 folio-radius-ui folio-hover"
                        style={{ color: 'var(--text-muted)' }}
                        aria-label="Delete highlight"
                        title="Delete highlight"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                    <p
                      className="folio-font-reading text-[13px] leading-relaxed pl-2.5 border-l-2"
                      style={{
                        borderColor: h.color === 'coral' ? '#E07A5F' : '#F3C86A',
                        color: 'var(--text-ink)',
                      }}
                    >
                      {h.text}
                    </p>
                  </div>
                );
              })
            )}
          </div>

          <div className="space-y-2">
            <p
              className="text-[11px] font-semibold uppercase tracking-wider px-0.5"
              style={{ color: 'var(--text-muted)' }}
            >
              Notes ({notes.length})
            </p>
            {notes.length === 0 ? (
              <p
                className="text-xs px-3 py-5 folio-radius-ui text-center"
                style={{
                  color: 'var(--text-muted)',
                  backgroundColor: 'color-mix(in srgb, var(--bg-desk) 55%, transparent)',
                }}
              >
                No reading notes yet. Click + Note to start writing.
              </p>
            ) : (
              notes.map((n) => (
                <div
                  key={n.id}
                  className="p-3 folio-radius-ui space-y-1.5"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                  }}
                >
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => removeNoteBox(docHash, n.id)}
                      className="opacity-65 hover:opacity-100 cursor-pointer p-1 folio-radius-ui folio-hover"
                      style={{ color: 'var(--text-muted)' }}
                      aria-label="Delete note"
                      title="Delete note"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  <textarea
                    value={n.content}
                    onChange={(e) =>
                      updateNoteBox(docHash, n.id, { content: e.target.value }, false)
                    }
                    placeholder="Write a note or reflection…"
                    rows={4}
                    className="folio-font-reading w-full text-[13px] leading-relaxed bg-transparent outline-none resize-y"
                    style={{ color: 'var(--text-ink)' }}
                  />
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-3 pb-7 flex flex-col gap-3">
          <div
            ref={measureRef}
            className={`relative w-full folio-paper-shadow folio-radius-paper paper-template-${template}`}
            style={{ minHeight: `${sheetHeightPx}px` }}
          >
            {template === 'cornell' && (
              <div
                className="pointer-events-none absolute bottom-0 left-0 right-0 h-24 border-t px-3 py-1.5 text-[11px]"
                style={{
                  borderColor: 'color-mix(in srgb, var(--ink-correct) 35%, transparent)',
                  color: 'var(--text-muted)',
                }}
              >
                Summary
              </div>
            )}

            <InkCanvas
              docHash={docHash}
              pageId={pageId}
              strokes={strokes}
              activeTool={activeInkTool}
              selectMode={studyTool === 'select'}
              selectedStrokeId={
                selectedElement?.kind === 'stroke' && selectedElement.pageId === pageId
                  ? selectedElement.id
                  : null
              }
              onSelectStroke={(id) =>
                setSelectedElement({ kind: 'stroke', id, pageId })
              }
              widthPx={boxSize.w}
              heightPx={boxSize.h}
            />

            {notes.map((n) => (
              <NoteOverlay
                key={n.id}
                docHash={docHash}
                note={n}
                containerRef={canvasBoxRef}
              />
            ))}
          </div>

          <button
            type="button"
            onClick={() => setSheetHeightPx((h) => h + 420)}
            className="folio-hover w-full h-8 text-xs font-medium folio-radius-control cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            + Extend Scratchpad Sheet
          </button>
        </div>
      )}
    </section>
  );
};
