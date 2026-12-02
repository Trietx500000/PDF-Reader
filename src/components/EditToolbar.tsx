import React, { useRef, useState } from 'react';
import {
  Calendar,
  Check,
  Circle,
  Eraser,
  Image as ImageIcon,
  Layers,
  MousePointer,
  PenLine,
  RectangleHorizontal,
  Redo2,
  Sigma,
  Square,
  Stamp,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import type { EditToolId, StampKind } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';

interface EditToolbarProps {
  onInsertImageFile: (file: File) => void;
}

const STAMP_OPTIONS: { kind: StampKind; label: string; icon: React.ReactNode }[] = [
  { kind: 'check', label: 'Check ✓', icon: <Check size={14} /> },
  { kind: 'cross', label: 'Cross ✗', icon: <X size={14} /> },
  { kind: 'circle', label: 'Circle', icon: <Circle size={13} /> },
  { kind: 'box', label: 'Box', icon: <Square size={13} /> },
  { kind: 'date', label: 'Date', icon: <Calendar size={13} /> },
];

export const EditToolbar: React.FC<EditToolbarProps> = ({ onInsertImageFile }) => {
  const mode = useFolioStore((s) => s.mode);
  const editTool = useFolioStore((s) => s.editTool);
  const setEditTool = useFolioStore((s) => s.setEditTool);
  const activeStamp = useFolioStore((s) => s.activeStamp);
  const setActiveStamp = useFolioStore((s) => s.setActiveStamp);
  const setPageOrganizerOpen = useFolioStore((s) => s.setPageOrganizerOpen);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const canRedo = useFolioStore((s) => s.canRedo());

  const [stampPickerOpen, setStampPickerOpen] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);

  if (mode !== 'edit') return null;

  const tools: {
    id: EditToolId | 'pages';
    label: string;
    hotkey?: string;
    icon: React.ReactNode;
    onClick: () => void;
  }[] = [
    {
      id: 'select',
      label: 'Select',
      hotkey: 'V',
      icon: <MousePointer size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('select');
      },
    },
    {
      id: 'text',
      label: 'Text',
      icon: <Type size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('text');
      },
    },
    {
      id: 'math',
      label: 'Math',
      icon: <Sigma size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('math');
      },
    },
    {
      id: 'pen',
      label: 'Pen',
      icon: <PenLine size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('pen');
      },
    },
    {
      id: 'stamp',
      label: 'Stamp',
      icon: <Stamp size={14} />,
      onClick: () => {
        setEditTool('stamp');
        setStampPickerOpen((v) => !v);
      },
    },
    {
      id: 'whiteout',
      label: 'Whiteout',
      icon: <RectangleHorizontal size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('whiteout');
      },
    },
    {
      id: 'image',
      label: 'Image',
      icon: <ImageIcon size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('image');
        imageInputRef.current?.click();
      },
    },
    {
      id: 'pages',
      label: 'Pages',
      icon: <Layers size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setPageOrganizerOpen(true);
      },
    },
    {
      id: 'eraser',
      label: 'Eraser',
      icon: <Eraser size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('eraser');
      },
    },
  ];

  return (
    <div
      className="hidden md:block fixed left-1/2 -translate-x-1/2 z-30 max-w-[96vw]"
      style={{ bottom: 'calc(16px + var(--safe-bottom))' }}
    >
      {/* Floating Stamp Picker */}
      {stampPickerOpen && editTool === 'stamp' && (
        <div
          className="mb-2 mx-auto w-fit flex items-center gap-1 p-1 border folio-tray-shadow folio-radius-ui"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-ink)',
          }}
        >
          {STAMP_OPTIONS.map((st) => {
            const active = activeStamp === st.kind;
            return (
              <button
                key={st.kind}
                type="button"
                onClick={() => {
                  setActiveStamp(st.kind);
                  setStampPickerOpen(false);
                }}
                className="h-7 px-2 flex items-center gap-1 text-xs folio-radius-ui cursor-pointer"
                style={{
                  backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                  color: active ? 'var(--accent)' : 'var(--text-ink)',
                  border: active
                    ? '1px solid var(--border-subtle)'
                    : '1px solid transparent',
                }}
              >
                {st.icon}
                <span className="hidden sm:inline">{st.label}</span>
              </button>
            );
          })}
        </div>
      )}

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onInsertImageFile(f);
          e.target.value = '';
        }}
      />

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
          const active = editTool === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={t.onClick}
              className="h-8 px-2.5 flex items-center gap-1.5 text-xs font-medium whitespace-nowrap transition-colors folio-radius-ui cursor-pointer"
              style={{
                backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                color: active ? 'var(--ink-homework)' : 'var(--text-muted)',
                border: active
                  ? '1px solid var(--border-subtle)'
                  : '1px solid transparent',
              }}
              title={t.hotkey ? `${t.label} (${t.hotkey})` : t.label}
            >
              {t.icon}
              <span className="hidden sm:inline">{t.label}</span>
              {t.hotkey && (
                <span className="hidden lg:inline text-[10px] opacity-55 tabular-nums">
                  {t.hotkey}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};
