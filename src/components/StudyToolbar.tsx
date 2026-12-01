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
    <div
      className="fixed md:bottom-4 left-1/2 -translate-x-1/2 z-30 max-w-[96vw]"
      style={{ bottom: 'calc(64px + var(--safe-bottom))' }}
    >
      <div
        className="flex items-center gap-1 px-2 py-1.5 border folio-tray-shadow folio-radius-ui overflow-x-auto"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        {/* Undo / Redo */}
        <button
          type="button"
          disabled={!canUndo}
          onClick={undo}
          className="h-8 w-8 flex items-center justify-center folio-radius-ui hover:bg-black/5 disabled:opacity-30 disabled:cursor-default cursor-pointer shrink-0"
          style={{ color: 'var(--text-ink)' }}
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
        >
          <Undo2 size={14} />
        </button>
        <button
          type="button"
          disabled={!canRedo}
          onClick={redo}
          className="h-8 w-8 flex items-center justify-center folio-radius-ui hover:bg-black/5 disabled:opacity-30 disabled:cursor-default cursor-pointer shrink-0"
          style={{ color: 'var(--text-ink)' }}
          title="Redo (Ctrl+Y / Ctrl+Shift+Z)"
          aria-label="Redo"
        >
          <Redo2 size={14} />
        </button>

        <div
          className="w-[1px] h-5 mx-1 shrink-0"
          style={{ backgroundColor: 'var(--divider-hairline)' }}
        />

        {tools.map((t) => {
          const active = studyTool === t.id && !pinPeekActive;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                if (pinPeekActive) onTogglePinPeek();
                setStudyTool(t.id);
              }}
              className="h-8 px-2.5 flex items-center gap-1.5 text-xs font-medium whitespace-nowrap transition-colors folio-radius-ui cursor-pointer"
              style={{
                backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                border: active
                  ? '1px solid var(--border-subtle)'
                  : '1px solid transparent',
              }}
              title={t.hotkey ? `${t.label} [${t.hotkey}]` : t.label}
            >
              {t.dotColor ? (
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: t.dotColor }}
                />
              ) : (
                t.icon
              )}
              <span className="hidden sm:inline">{t.label}</span>
              {t.hotkey && (
                <span className="hidden lg:inline text-[10px] opacity-55 tabular-nums">
                  {t.hotkey}
                </span>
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
            className="h-7 px-2 text-[10px] border folio-radius-ui cursor-pointer whitespace-nowrap"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--accent)',
            }}
            title="Toggle Whole-Stroke vs Precision eraser"
          >
            {eraserMode === 'whole' ? 'Whole' : 'Precise'}
          </button>
        )}

        <div
          className="w-[1px] h-5 mx-1 shrink-0"
          style={{ backgroundColor: 'var(--divider-hairline)' }}
        />

        <button
          type="button"
          onClick={onAddNoteOnCurrentPage}
          className="h-8 px-2.5 flex items-center gap-1.5 text-xs font-medium whitespace-nowrap folio-radius-ui hover:bg-black/5 cursor-pointer"
          title="Drop Markdown + KaTeX math note"
        >
          <StickyNote size={14} style={{ color: 'var(--accent)' }} />
          <span className="hidden sm:inline">Math Note</span>
        </button>

        <button
          type="button"
          onClick={onTogglePinPeek}
          className="h-8 px-2.5 flex items-center gap-1.5 text-xs font-medium whitespace-nowrap folio-radius-ui cursor-pointer"
          style={{
            backgroundColor: pinPeekActive ? 'var(--accent)' : 'transparent',
            color: pinPeekActive ? '#FCFBF8' : 'var(--text-ink)',
          }}
          title="Drag over a theorem to pin a Formula Peek card (or Alt+Drag)"
        >
          <Pin size={14} />
          <span className="hidden sm:inline">Pin Peek</span>
        </button>

        <button
          type="button"
          onClick={onInsertPageBelow}
          className="h-8 px-2.5 flex items-center gap-1.5 text-xs font-medium whitespace-nowrap folio-radius-ui hover:bg-black/5 cursor-pointer"
          title="Insert Scratch Page Below (i)"
        >
          <FilePlus2 size={14} style={{ color: 'var(--accent)' }} />
          <span>+ Page</span>
        </button>
      </div>
    </div>
  );
};
