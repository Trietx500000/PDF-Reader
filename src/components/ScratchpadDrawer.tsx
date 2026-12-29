import React, { useRef, useState } from 'react';
import { ChevronRight, NotebookPen, Plus, Sigma, Trash2, X } from 'lucide-react';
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
  const [boxSize, setBoxSize] = useState({ w: 560, h: 740 });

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

  // Measure scratchpad surface dynamically
  const measureRef = (node: HTMLDivElement | null) => {
    canvasBoxRef.current = node;
    if (node) {
      const w = node.clientWidth || 560;
      const h = node.clientHeight || 740;
      if (Math.abs(w - boxSize.w) > 8 || Math.abs(h - boxSize.h) > 8) {
        setBoxSize({ w, h });
      }
    }
  };

  if (!isEpub && mode === 'read') return null;

  const activeInkTool =
    studyTool === 'select' ? 'none' : studyTool;

  const addQuickNote = () => {
    addNoteBox(docHash, {
      id: `note-${Date.now()}`,
      pageId,
      x: 0.08,
      y: 0.08 + (notes.length % 5) * 0.14,
      width: 0.72,
      content: isEpub
        ? ''
        : '$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$',
      createdAt: Date.now(),
    });
  };

  return (
    <>
      {/* Quiet Minimalist Right-Edge Pull Tab when closed */}
      {!scratchpadOpen && (
        <>
          <button
            type="button"
            onClick={() => setScratchpadOpen(true)}
            aria-label="Open Engineering Scratchpad"
            className="folio-tactile-btn hidden md:flex fixed right-3 top-1/2 -translate-y-1/2 z-30 w-8 h-10 items-center justify-center border rounded-xl folio-tray-shadow opacity-55 hover:opacity-100 focus-visible:opacity-100 cursor-pointer transition-opacity"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--divider-hairline)',
              color: 'var(--text-muted)',
            }}
            title="Open Scratchpad (S)"
          >
            <NotebookPen size={14.5} />
          </button>

          {/* Mobile Compact Pill Trigger above bottom bar */}
          <button
            type="button"
            onClick={() => setScratchpadOpen(true)}
            className="folio-tactile-btn md:hidden fixed right-3 z-30 h-8 px-2.5 border rounded-full folio-tray-shadow flex items-center gap-1.5 opacity-80 active:opacity-100 cursor-pointer"
            style={{
              bottom: 'calc(114px + var(--safe-bottom))',
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--divider-hairline)',
              color: 'var(--text-muted)',
            }}
            aria-label="Open Scratchpad"
          >
            <NotebookPen size={13} />
            <span className="text-[10px] font-medium">Notes</span>
          </button>
        </>
      )}

      {/* Open Scratchpad Panel: Split Side-by-Side on Desktop, 40% Bottom Sheet on Mobile */}
      {scratchpadOpen && (
        <section
          className="fixed bottom-0 left-0 right-0 h-[42vh] md:static md:h-full border-t md:border-t-0 md:border-l flex flex-col z-30 shrink-0 transition-all"
          style={{
            width:
              typeof window !== 'undefined' && window.innerWidth >= 768
                ? `${100 - preferences.scratchpadSplitRatio}%`
                : '100%',
            paddingBottom: 'var(--safe-bottom)',
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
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
              <span className="text-xs font-semibold truncate">
                {isEpub ? 'Notes & Highlights' : 'Scratchpad'}
              </span>
              {!isEpub && (
                <select
                  value={template}
                  onChange={(e) =>
                    setScratchpadTemplate(docHash, e.target.value as PaperTemplateId)
                  }
                  className="h-6 px-1.5 text-[11px] border folio-radius-ui outline-none cursor-pointer"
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
                      className="px-1.5 py-0.5 text-[10px] tabular-nums folio-radius-ui cursor-pointer"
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
                      title={`Split ${ratio}/${100 - ratio}`}
                    >
                      {ratio}/{100 - ratio}
                    </button>
                  ))}
                </div>
              )}

              <button
                type="button"
                onClick={addQuickNote}
                className="h-6 px-2 flex items-center gap-1 text-[11px] border folio-radius-ui cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-ink)',
                }}
                title={isEpub ? 'Add Reading Note' : 'Insert KaTeX Math Note'}
              >
                {!isEpub && <Sigma size={11} />}
                <Plus size={10} />
                {isEpub && <span>Note</span>}
              </button>

              <button
                type="button"
                onClick={() => setScratchpadOpen(false)}
                className="h-8 w-8 md:h-6 md:w-6 flex items-center justify-center folio-radius-ui cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
                title={isEpub ? 'Close Notes (s)' : 'Collapse Scratchpad (s)'}
                aria-label={isEpub ? 'Close Notes and Highlights' : 'Close Scratchpad'}
              >
                <ChevronRight size={14} className="hidden md:block" />
                <X size={14} className="md:hidden" />
              </button>
            </div>
          </div>

          {isEpub ? (
            <div className="flex-1 overflow-y-auto p-3 space-y-4">
              {/* Saved Quote Highlights */}
              <div className="space-y-2">
                <p
                  className="text-[10.5px] font-medium uppercase tracking-wider px-0.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Highlights ({epubHighlights.length})
                </p>
                {epubHighlights.length === 0 ? (
                  <p
                    className="text-xs px-2.5 py-4 rounded-xl text-center leading-relaxed"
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
                        className="group p-2.5 rounded-xl border space-y-1.5"
                        style={{
                          backgroundColor: 'var(--bg-paper)',
                          borderColor: 'var(--divider-hairline)',
                        }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => onJumpToChapter?.(spineIdx)}
                            className="inline-flex items-center gap-1.5 text-[11px] font-medium cursor-pointer hover:underline"
                            style={{ color: 'var(--accent)' }}
                          >
                            <span
                              aria-hidden="true"
                              className="w-2.5 h-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: h.color }}
                            />
                            <span>Ch. {spineIdx + 1}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => removeHighlight(docHash, h.id)}
                            className="opacity-60 hover:opacity-100 cursor-pointer p-0.5 rounded"
                            style={{ color: 'var(--text-muted)' }}
                            aria-label="Delete highlight"
                            title="Delete highlight"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                        <p
                          className="text-xs leading-relaxed pl-2 border-l-2"
                          style={{
                            borderColor: h.color,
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

              {/* Freeform Reading Notes */}
              <div className="space-y-2">
                <p
                  className="text-[10.5px] font-medium uppercase tracking-wider px-0.5"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Notes ({notes.length})
                </p>
                {notes.length === 0 ? (
                  <p
                    className="text-xs px-2.5 py-4 rounded-xl text-center"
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
                      className="p-2.5 rounded-xl border space-y-1.5"
                      style={{
                        backgroundColor: 'var(--bg-paper)',
                        borderColor: 'var(--divider-hairline)',
                      }}
                    >
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => removeNoteBox(docHash, n.id)}
                          className="opacity-60 hover:opacity-100 cursor-pointer p-0.5 rounded"
                          style={{ color: 'var(--text-muted)' }}
                          aria-label="Delete note"
                          title="Delete note"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                      <textarea
                        value={n.content}
                        onChange={(e) =>
                          updateNoteBox(docHash, n.id, { content: e.target.value }, false)
                        }
                        placeholder="Write a note or reflection…"
                        rows={4}
                        className="w-full text-xs leading-relaxed bg-transparent outline-none resize-y"
                        style={{ color: 'var(--text-ink)' }}
                      />
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto p-3">
            <div
              ref={measureRef}
              className={`relative w-full min-h-[680px] border folio-paper-shadow folio-radius-paper paper-template-${template}`}
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {template === 'cornell' && (
                <div
                  className="pointer-events-none absolute bottom-0 left-0 right-0 h-24 border-t px-3 py-1.5 text-[10px]"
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
          </div>
          )}
        </section>
      )}
    </>
  );
};
