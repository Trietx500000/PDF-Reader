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
  ScanText,
  Sigma,
  Sparkles,
  Square,
  Stamp,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import type { EditToolId, StampKind, TextBoxItem } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import { FloatingBottomTray } from '@/components/FloatingBottomTray';
import { TextStyleControls } from '@/components/TextStyleControls';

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
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const sidecars = useFolioStore((s) => s.sidecars);
  const selectedElement = useFolioStore((s) => s.selectedElement);
  const defaultTextFont = useFolioStore((s) => s.defaultTextFont);
  const defaultTextSizePt = useFolioStore((s) => s.defaultTextSizePt);
  const defaultTextColor = useFolioStore((s) => s.defaultTextColor);
  const setDefaultTextStyle = useFolioStore((s) => s.setDefaultTextStyle);
  const updateTextBox = useFolioStore((s) => s.updateTextBox);
  const getActiveInkColor = useFolioStore((s) => s.getActiveInkColor);
  const setPageOrganizerOpen = useFolioStore((s) => s.setPageOrganizerOpen);
  const setScreen = useFolioStore((s) => s.setScreen);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const canRedo = useFolioStore((s) => s.canRedo());

  const [stampPickerOpen, setStampPickerOpen] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);

  if (mode !== 'edit') return null;

  const selectedTextBox =
    activeDocHash && selectedElement?.kind === 'text'
      ? sidecars[activeDocHash]?.textBoxes.find((tb) => tb.id === selectedElement.id)
      : undefined;
  const showTextStyleBar = editTool === 'text' || Boolean(selectedTextBox);
  const activeFont = selectedTextBox?.font ?? defaultTextFont;
  const activeFontSize = selectedTextBox?.fontSizePt ?? defaultTextSizePt;
  const activeTextColor =
    selectedTextBox?.color ?? defaultTextColor ?? getActiveInkColor('pen');

  const handleTextStyleChange = (
    patch: Partial<Pick<TextBoxItem, 'font' | 'fontSizePt' | 'color'>>
  ) => {
    setDefaultTextStyle(patch);
    if (activeDocHash && selectedTextBox) {
      updateTextBox(activeDocHash, selectedTextBox.id, patch, true);
    }
  };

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
      id: 'ocr-math',
      label: 'Scan Math',
      icon: <Sparkles size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('ocr-math');
      },
    },
    {
      id: 'ocr-text',
      label: 'Scan Text',
      icon: <ScanText size={14} />,
      onClick: () => {
        setStampPickerOpen(false);
        setEditTool('ocr-text');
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
    <FloatingBottomTray className="hidden md:block" keepOpen={stampPickerOpen}>
      {/* Floating Text Style Bar (Font, Size, Ink) when Text tool active or a text box is selected */}
      {showTextStyleBar && (
        <div
          data-text-style-control="true"
          onMouseDown={(e) => {
            const tag = (e.target as HTMLElement).tagName;
            if (tag !== 'SELECT' && tag !== 'OPTION') e.preventDefault();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="mb-2 mx-auto w-fit flex items-center gap-1.5 px-2.5 py-1 border rounded-xl folio-tray-shadow"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--divider-hairline)',
            color: 'var(--text-ink)',
          }}
        >
          <span
            className="text-[11px] font-medium pr-1"
            style={{ color: 'var(--text-muted)' }}
          >
            Font
          </span>
          <TextStyleControls
            font={activeFont}
            fontSizePt={activeFontSize}
            color={activeTextColor}
            onChange={handleTextStyleChange}
            ariaLabelPrefix="Edit toolbar"
          />
        </div>
      )}

      {/* Floating Scan Math / Text Hint */}
      {(editTool === 'ocr-math' || editTool === 'ocr-text') && (
        <div
          className="mb-2 mx-auto w-fit flex items-center gap-2.5 px-3 py-1.5 border rounded-xl folio-tray-shadow text-[11px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--divider-hairline)',
            color: 'var(--text-ink)',
          }}
        >
          {editTool === 'ocr-math' ? (
            <Sparkles size={12} style={{ color: 'var(--accent)' }} />
          ) : (
            <ScanText size={12} style={{ color: 'var(--accent)' }} />
          )}
          <span>
            {editTool === 'ocr-math'
              ? 'Drag a box around any formula on a PDF page to extract LaTeX'
              : 'Drag a box over any book-photo text region to extract & copy text'}
          </span>
          <button
            type="button"
            onClick={() => setScreen('ocr-models')}
            className="font-medium underline cursor-pointer hover:opacity-80"
            style={{ color: 'var(--accent)' }}
          >
            OCR Manager
          </button>
        </div>
      )}

      {/* Floating Stamp Picker */}
      {stampPickerOpen && editTool === 'stamp' && (
        <div
          className="folio-popover-enter mb-2 mx-auto w-fit flex items-center gap-1 p-1 border rounded-xl folio-tray-shadow"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--divider-hairline)',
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
        role="toolbar"
        aria-label="Edit and homework tools"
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

        {/* Compact Icon-First Edit Tools */}
        <div role="group" aria-label="Authoring tools" className="flex items-center gap-0.5">
          {tools.map((t) => {
            const isAction = t.id === 'pages' || t.id === 'image';
            const active = !isAction && editTool === t.id;
            const showDividerBefore = t.id === 'ocr-math';
            return (
              <React.Fragment key={t.id}>
                {showDividerBefore && (
                  <span
                    role="separator"
                    aria-orientation="vertical"
                    className="w-[1px] h-4 mx-1 shrink-0"
                    style={{ backgroundColor: 'var(--divider-hairline)' }}
                  />
                )}
                <button
                  type="button"
                  {...(!isAction ? { 'aria-pressed': active } : {})}
                  aria-label={t.label}
                  onClick={t.onClick}
                  className="folio-tactile-btn h-8 w-8 flex items-center justify-center rounded-xl hover:bg-black/5 cursor-pointer shrink-0"
                  style={{
                    backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                    color: active ? 'var(--ink-homework)' : 'var(--text-muted)',
                    boxShadow: active ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
                  }}
                  title={t.hotkey ? `${t.label} (${t.hotkey})` : t.label}
                >
                  {t.icon}
                </button>
              </React.Fragment>
            );
          })}
        </div>
      </div>
    </FloatingBottomTray>
  );
};
