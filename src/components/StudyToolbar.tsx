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
import type { StudyToolId } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import { FloatingBottomTray } from '@/components/FloatingBottomTray';

interface StudyToolbarProps {
  onInsertPageBelow: () => void;
  onAddNoteOnCurrentPage: () => void;
  pinPeekActive: boolean;
  onTogglePinPeek: () => void;
}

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
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const getActiveInkColor = useFolioStore((s) => s.getActiveInkColor);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const canRedo = useFolioStore((s) => s.canRedo());

  if (mode !== 'study') return null;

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
      icon: <MousePointer size={14} />,
    },
    {
      id: 'fine',
      label: 'Fine Pen',
      hotkey: '1',
      dotColor: getActiveInkColor('fine'),
      icon: <PenLine size={14} />,
    },
    {
      id: 'coral',
      label: 'Coral Pen',
      hotkey: '2',
      dotColor: getActiveInkColor('coral'),
      icon: <PenLine size={14} />,
    },
    {
      id: 'highlighter',
      label: 'Highlight',
      hotkey: '3',
      dotColor: getActiveInkColor('highlighter'),
      icon: <Highlighter size={14} />,
    },
    {
      id: 'eraser',
      label: 'Eraser',
      hotkey: '4',
      icon: <Eraser size={14} />,
    },
  ];

  return (
    <FloatingBottomTray>
      <div
        role="toolbar"
        aria-label="Study annotation tools"
        {...({ focusgroup: 'toolbar wrap' } as React.HTMLAttributes<HTMLDivElement>)}
        className="flex items-center gap-0.5 p-1 border rounded-2xl folio-tray-shadow overflow-x-auto no-scrollbar"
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
            className="folio-tactile-btn h-8 w-8 flex items-center justify-center rounded-xl hover:bg-black/5 disabled:opacity-25 disabled:cursor-default cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Undo (Ctrl+Z)"
            aria-label="Undo"
          >
            <Undo2 size={14.5} />
          </button>
          <button
            type="button"
            disabled={!canRedo}
            onClick={redo}
            className="folio-tactile-btn h-8 w-8 flex items-center justify-center rounded-xl hover:bg-black/5 disabled:opacity-25 disabled:cursor-default cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Redo (Ctrl+Y / Ctrl+Shift+Z)"
            aria-label="Redo"
          >
            <Redo2 size={14.5} />
          </button>
        </div>

        <span
          role="separator"
          aria-orientation="vertical"
          className="w-[1px] h-4 mx-1 shrink-0"
          style={{ backgroundColor: 'var(--divider-hairline)' }}
        />

        {/* Ink & Selection Group */}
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
                className="folio-tactile-btn relative h-8 w-8 flex items-center justify-center rounded-xl cursor-pointer shrink-0 hover:bg-black/5"
                style={{
                  backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                  color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                  boxShadow: active ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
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

          {studyTool === 'eraser' && (
            <button
              type="button"
              onClick={() =>
                updatePreference(
                  'eraserMode',
                  eraserMode === 'whole' ? 'precision' : 'whole'
                )
              }
              className="folio-tactile-btn h-6 px-2 ml-0.5 text-[10px] font-medium rounded-lg cursor-pointer whitespace-nowrap"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--accent) 12%, transparent)',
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
          className="w-[1px] h-4 mx-1 shrink-0"
          style={{ backgroundColor: 'var(--divider-hairline)' }}
        />

        {/* Study Cards & Sheets Group */}
        <div role="group" aria-label="Study inserts" className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={onAddNoteOnCurrentPage}
            aria-label="Add Math Note"
            className="folio-tactile-btn h-8 w-8 flex items-center justify-center rounded-xl hover:bg-black/5 cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Drop Markdown + KaTeX Math Note"
          >
            <StickyNote size={14.5} />
          </button>

          <button
            type="button"
            aria-pressed={pinPeekActive}
            aria-label="Pin Formula Peek"
            onClick={onTogglePinPeek}
            className="folio-tactile-btn h-8 w-8 flex items-center justify-center rounded-xl cursor-pointer shrink-0 hover:bg-black/5"
            style={{
              backgroundColor: pinPeekActive ? 'var(--accent)' : 'transparent',
              color: pinPeekActive ? '#FCFBF8' : 'var(--text-muted)',
            }}
            title="Pin Formula Peek Card (Alt+Drag)"
          >
            <Pin size={14.5} />
          </button>

          <button
            type="button"
            onClick={onInsertPageBelow}
            aria-label="Insert scratch page below"
            className="folio-tactile-btn h-8 px-2 flex items-center gap-1 text-[11px] font-medium rounded-xl hover:bg-black/5 cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Insert Scratch Page Below (I)"
          >
            <FilePlus2 size={14} />
            <span className="hidden sm:inline">Page</span>
          </button>
        </div>
      </div>
    </FloatingBottomTray>
  );
};
