import React, { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus, Sigma, X } from 'lucide-react';
import type { PaperTemplateId } from '@/types/folio';
import { PAPER_TEMPLATES } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';
import { InkCanvas } from '@/components/InkCanvas';
import { NoteOverlay } from '@/components/NoteOverlay';

interface ScratchpadDrawerProps {
  docHash: string;
}

export const ScratchpadDrawer: React.FC<ScratchpadDrawerProps> = ({ docHash }) => {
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

  const canvasBoxRef = useRef<HTMLDivElement>(null);
  const [boxSize, setBoxSize] = useState({ w: 560, h: 740 });

  const template: PaperTemplateId =
    sidecar?.scratchpadTemplate ?? preferences.paperTemplate;
  const pageId = `scratch:${docHash}`;
  const strokes = (sidecar?.strokes ?? []).filter((s) => s.pageId === pageId);
  const notes = (sidecar?.noteBoxes ?? []).filter((n) => n.pageId === pageId);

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

  if (mode === 'read') return null;

  const activeInkTool =
    studyTool === 'select' ? 'none' : studyTool;

  const addQuickMathNote = () => {
    addNoteBox(docHash, {
      id: `note-${Date.now()}`,
      pageId,
      x: 0.08,
      y: 0.08 + (notes.length % 5) * 0.14,
      width: 0.72,
      content: '$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$',
      createdAt: Date.now(),
    });
  };

  return (
    <>
      {/* Desktop Pull-Out Tab when closed */}
      {!scratchpadOpen && (
        <>
          <button
            type="button"
            onClick={() => setScratchpadOpen(true)}
            className="hidden md:flex fixed right-0 top-1/2 -translate-y-1/2 z-30 flex-col items-center gap-1.5 py-3 px-1.5 border border-r-0 folio-tray-shadow cursor-pointer transition-transform hover:-translate-x-0.5"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
              borderRadius: '7px 0 0 7px',
            }}
            title="Pull out Engineering Scratchpad (s)"
          >
            <ChevronLeft size={14} style={{ color: 'var(--accent)' }} />
            <span
              className="text-[11px] font-medium tracking-wide"
              style={{ writingMode: 'vertical-rl' }}
            >
              Scratchpad
            </span>
          </button>

          {/* Mobile 32x4px Grip Handle positioned cleanly above Study/Edit bars */}
          <button
            type="button"
            onClick={() => setScratchpadOpen(true)}
            className="md:hidden fixed left-1/2 -translate-x-1/2 z-30 px-4 py-1.5 border folio-tray-shadow folio-radius-ui flex flex-col items-center gap-1 cursor-pointer"
            style={{
              bottom:
                mode === 'study'
                  ? 'calc(130px + var(--safe-bottom))'
                  : 'calc(134px + var(--safe-bottom))',
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
            aria-label="Open Scratchpad"
          >
            <span
              className="w-8 h-1 rounded-full"
              style={{ backgroundColor: 'var(--border-subtle)' }}
            />
            <span className="text-[10px] font-medium">Scratchpad</span>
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

          {/* Scratchpad Header */}
          <div
            className="px-3 py-2 flex items-center justify-between gap-2 border-b shrink-0"
            style={{ borderColor: 'var(--divider-hairline)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-semibold">Scratchpad</span>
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
            </div>

            <div className="flex items-center gap-1">
              {/* Desktop Split Presets */}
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

              <button
                type="button"
                onClick={addQuickMathNote}
                className="h-6 px-2 flex items-center gap-1 text-[11px] border folio-radius-ui cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-ink)',
                }}
                title="Insert KaTeX Math Note"
              >
                <Sigma size={11} />
                <Plus size={10} />
              </button>

              <button
                type="button"
                onClick={() => setScratchpadOpen(false)}
                className="h-8 w-8 md:h-6 md:w-6 flex items-center justify-center folio-radius-ui cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
                title="Collapse Scratchpad (s)"
                aria-label="Close Scratchpad"
              >
                <ChevronRight size={14} className="hidden md:block" />
                <X size={14} className="md:hidden" />
              </button>
            </div>
          </div>

          {/* Interactive Paper Sheet */}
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
        </section>
      )}
    </>
  );
};
