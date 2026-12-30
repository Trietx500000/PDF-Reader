import React from 'react';
import {
  Eraser,
  FilePlus2,
  Highlighter,
  MousePointer,
  PenLine,
  Pin,
  Redo2,
  StickyNote,
  Undo2,
} from 'lucide-react';
import type { StrokeScaleId, StudyToolId } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import { FloatingBottomTray } from '@/components/FloatingBottomTray';

interface StudyToolbarProps {
  onInsertPageBelow: () => void;
  onAddNoteOnCurrentPage: () => void;
  pinPeekActive: boolean;
  onTogglePinPeek: () => void;
}

const STROKE_SCALES: { id: StrokeScaleId; label: string; dotPx: number }[] = [
  { id: 'thin', label: 'Fine', dotPx: 4 },
  { id: 'medium', label: 'Medium', dotPx: 6.5 },
  { id: 'bold', label: 'Bold', dotPx: 9.5 },
];

export const StudyToolbar: React.FC<StudyToolbarProps> = ({
  onInsertPageBelow,
  onAddNoteOnCurrentPage,
  pinPeekActive,
  onTogglePinPeek,
}) => {
  const mode = useFolioStore((s) => s.mode);
  const studyTool = useFolioStore((s) => s.studyTool);
  const setStudyTool = useFolioStore((s) => s.setStudyTool);
  const eraserMode = useFolioStore((s) => s.preferences.eraserMode);
  const strokeScale = useFolioStore((s) => s.preferences.strokeScale ?? 'medium');
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const getActiveInkColor = useFolioStore((s) => s.getActiveInkColor);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const canRedo = useFolioStore((s) => s.canRedo());

  if (mode !== 'study') return null;

  const isInkPenActive =
    !pinPeekActive &&
    (studyTool === 'fine' ||
      studyTool === 'coral' ||
      studyTool === 'highlighter' ||
      studyTool === 'homework');

  const tools: {
    id: StudyToolId;
    label: string;
    hotkey?: string;
    dotColor?: string;
    icon: React.ReactNode;
  }[] = [
    {
      id: 'select',
      label: 'Select',
      hotkey: 'V',
      icon: <MousePointer size={15} />,
    },
    {
      id: 'fine',
      label: 'Fine Pen',
      hotkey: '1',
      dotColor: getActiveInkColor('fine'),
      icon: <PenLine size={15} />,
    },
    {
      id: 'coral',
      label: 'Coral Pen',
      hotkey: '2',
      dotColor: getActiveInkColor('coral'),
      icon: <PenLine size={15} />,
    },
    {
      id: 'highlighter',
      label: 'Highlight',
      hotkey: '3',
      dotColor: getActiveInkColor('highlighter'),
      icon: <Highlighter size={15} />,
    },
    {
      id: 'homework',
      label: 'Blue Pen',
      hotkey: '4',
      dotColor: getActiveInkColor('homework'),
      icon: <PenLine size={15} />,
    },
    {
      id: 'eraser',
      label: 'Eraser',
      hotkey: 'E',
      icon: <Eraser size={15} />,
    },
  ];

  return (
    <FloatingBottomTray>
      <div
        role="toolbar"
        aria-label="Study annotation tools"
        {...({ focusgroup: 'toolbar wrap' } as React.HTMLAttributes<HTMLDivElement>)}
        className="flex items-center gap-0.5 p-1 border folio-radius-control folio-tray-shadow overflow-x-auto no-scrollbar"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--divider-hairline)',
          color: 'var(--text-ink)',
        }}
      >
        {/* History Group */}
        <div role="group" aria-label="History" className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={!canUndo}
            onClick={undo}
            className="folio-tactile-btn folio-hover h-8 w-8 flex items-center justify-center folio-radius-control disabled:opacity-25 disabled:cursor-default cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Undo (Ctrl+Z)"
            aria-label="Undo"
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            disabled={!canRedo}
            onClick={redo}
            className="folio-tactile-btn folio-hover h-8 w-8 flex items-center justify-center folio-radius-control disabled:opacity-25 disabled:cursor-default cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Redo (Ctrl+Y / Ctrl+Shift+Z)"
            aria-label="Redo"
          >
            <Redo2 size={15} />
          </button>
        </div>

        <span
          role="separator"
          aria-orientation="vertical"
          className="w-[1px] h-5 mx-1 shrink-0"
          style={{ backgroundColor: 'var(--divider-hairline)' }}
        />

        {/* 4-Pen Set + Select + Eraser */}
        <div role="group" aria-label="Ink tools" className="flex items-center gap-0.5">
          {tools.map((t) => {
            const active = studyTool === t.id && !pinPeekActive;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={active}
                aria-label={t.label}
                onClick={() => {
                  if (pinPeekActive) onTogglePinPeek();
                  setStudyTool(t.id);
                }}
                className="folio-tactile-btn folio-hover relative h-8 w-8 flex items-center justify-center folio-radius-control cursor-pointer shrink-0"
                style={{
                  backgroundColor: active
                    ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-paper))'
                    : 'transparent',
                  color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                  boxShadow: active
                    ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 42%, transparent)'
                    : 'none',
                }}
                title={t.hotkey ? `${t.label} (${t.hotkey})` : t.label}
              >
                {t.icon}
                {t.dotColor && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-1 right-1 w-2 h-2 rounded-full ring-1 ring-[var(--bg-surface)]"
                    style={{ backgroundColor: t.dotColor }}
                  />
                )}
              </button>
            );
          })}

          {isInkPenActive && (
            <div
              role="group"
              aria-label="Stroke thickness"
              className="flex items-center gap-0.5 pl-1 ml-0.5 border-l"
              style={{ borderColor: 'var(--divider-hairline)' }}
            >
              {STROKE_SCALES.map((sc) => {
                const active = strokeScale === sc.id;
                return (
                  <button
                    key={sc.id}
                    type="button"
                    aria-pressed={active}
                    aria-label={`${sc.label} stroke`}
                    title={`${sc.label} stroke`}
                    onClick={() => updatePreference('strokeScale', sc.id)}
                    className="folio-tactile-btn folio-hover h-7 w-7 flex items-center justify-center folio-radius-control cursor-pointer"
                    style={{
                      backgroundColor: active
                        ? 'color-mix(in srgb, var(--text-ink) 12%, transparent)'
                        : 'transparent',
                    }}
                  >
                    <span
                      className="rounded-full"
                      style={{
                        width: sc.dotPx,
                        height: sc.dotPx,
                        backgroundColor: active ? 'var(--text-ink)' : 'var(--text-muted)',
                      }}
                    />
                  </button>
                );
              })}
            </div>
          )}

          {studyTool === 'eraser' && (
            <button
              type="button"
              onClick={() =>
                updatePreference(
                  'eraserMode',
                  eraserMode === 'whole' ? 'precision' : 'whole'
                )
              }
              className="folio-tactile-btn h-7 px-2.5 ml-1 text-xs font-medium folio-radius-control cursor-pointer whitespace-nowrap"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                color: 'var(--accent)',
              }}
              title="Toggle Whole-Stroke vs Precision eraser"
            >
              {eraserMode === 'whole' ? 'Whole' : 'Precise'}
            </button>
          )}
        </div>

        <span
          role="separator"
          aria-orientation="vertical"
          className="w-[1px] h-5 mx-1 shrink-0"
          style={{ backgroundColor: 'var(--divider-hairline)' }}
        />

        {/* Study Cards & Sheets Group */}
        <div role="group" aria-label="Study inserts" className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onAddNoteOnCurrentPage}
            aria-label="Add Math Note"
            className="folio-tactile-btn folio-hover h-8 w-8 flex items-center justify-center folio-radius-control cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Drop Markdown + KaTeX Study Note"
          >
            <StickyNote size={15} />
          </button>

          <button
            type="button"
            aria-pressed={pinPeekActive}
            aria-label="Pin Formula Peek"
            onClick={onTogglePinPeek}
            className="folio-tactile-btn folio-hover h-8 w-8 flex items-center justify-center folio-radius-control cursor-pointer shrink-0"
            style={{
              backgroundColor: pinPeekActive ? 'var(--accent)' : 'transparent',
              color: pinPeekActive ? 'var(--on-accent)' : 'var(--text-muted)',
            }}
            title="Pin Formula Peek Card (Alt+Drag)"
          >
            <Pin size={15} />
          </button>

          <button
            type="button"
            onClick={onInsertPageBelow}
            aria-label="Insert Study Sheet below"
            className="folio-tactile-btn folio-hover h-8 px-2 flex items-center gap-1.5 text-xs font-medium folio-radius-control cursor-pointer shrink-0 whitespace-nowrap"
            style={{ color: 'var(--text-muted)' }}
            title="Insert Study Sheet Below (I)"
          >
            <FilePlus2 size={15} />
            <span className="hidden xl:inline">Sheet</span>
          </button>
        </div>
      </div>
    </FloatingBottomTray>
  );
};
