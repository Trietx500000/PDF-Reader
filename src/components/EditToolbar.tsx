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

  type ToolDef = {
    id: EditToolId | 'pages';
    label: string;
    hotkey?: string;
    icon: React.ReactNode;
    isAction?: boolean;
    onClick: () => void;
  };

  const toolGroups: ToolDef[][] = [
    [
      {
        id: 'select',
        label: 'Select',
        hotkey: 'V',
        icon: <MousePointer size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setEditTool('select');
        },
      },
      {
        id: 'text',
        label: 'Text',
        hotkey: 'T',
        icon: <Type size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setEditTool('text');
        },
      },
      {
        id: 'math',
        label: 'Math',
        hotkey: 'M',
        icon: <Sigma size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setEditTool('math');
        },
      },
    ],
    [
      {
        id: 'pen',
        label: 'Pen',
        hotkey: 'P',
        icon: <PenLine size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setEditTool('pen');
        },
      },
      {
        id: 'stamp',
        label: 'Stamp',
        icon: <Stamp size={15} />,
        onClick: () => {
          setEditTool('stamp');
          setStampPickerOpen((v) => !v);
        },
      },
      {
        id: 'whiteout',
        label: 'Whiteout',
        icon: <RectangleHorizontal size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setEditTool('whiteout');
        },
      },
      {
        id: 'image',
        label: 'Image',
        isAction: true,
        icon: <ImageIcon size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          imageInputRef.current?.click();
        },
      },
      {
        id: 'eraser',
        label: 'Eraser',
        hotkey: 'E',
        icon: <Eraser size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setEditTool('eraser');
        },
      },
    ],
    [
      {
        id: 'ocr-math',
        label: 'Scan Math',
        icon: <Sparkles size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setEditTool('ocr-math');
        },
      },
      {
        id: 'ocr-text',
        label: 'Scan Text',
        icon: <ScanText size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setEditTool('ocr-text');
        },
      },
    ],
    [
      {
        id: 'pages',
        label: 'Pages',
        isAction: true,
        icon: <Layers size={15} />,
        onClick: () => {
          setStampPickerOpen(false);
          setPageOrganizerOpen(true);
        },
      },
    ],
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
          className="mb-2 mx-auto w-fit flex items-center gap-2 px-3 py-1.5 border folio-radius-control folio-tray-shadow"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--divider-hairline)',
            color: 'var(--text-ink)',
          }}
        >
          <span
            className="text-xs font-medium pr-0.5"
            style={{ color: 'var(--text-muted)' }}
          >
            Text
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
          className="mb-2 mx-auto w-fit flex items-center gap-2.5 px-3.5 py-2 border folio-radius-control folio-tray-shadow text-xs"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--divider-hairline)',
            color: 'var(--text-ink)',
          }}
        >
          {editTool === 'ocr-math' ? (
            <Sparkles size={13} style={{ color: 'var(--accent)' }} />
          ) : (
            <ScanText size={13} style={{ color: 'var(--accent)' }} />
          )}
          <span>
            {editTool === 'ocr-math'
              ? 'Drag a box around any formula to extract LaTeX'
              : 'Drag a box over scanned text to copy it'}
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
          className="folio-popover-enter mb-2 mx-auto w-fit flex items-center gap-1 p-1 border folio-radius-control folio-tray-shadow"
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
                aria-pressed={active}
                onClick={() => {
                  setActiveStamp(st.kind);
                  setStampPickerOpen(false);
                }}
                className="folio-hover h-8 px-2.5 flex items-center gap-1.5 text-xs folio-radius-control cursor-pointer"
                style={{
                  backgroundColor: active
                    ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-paper))'
                    : 'transparent',
                  color: active ? 'var(--accent)' : 'var(--text-ink)',
                }}
              >
                {st.icon}
                <span>{st.label}</span>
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
            className="folio-tactile-btn folio-hover h-9 w-9 flex items-center justify-center folio-radius-control disabled:opacity-25 disabled:cursor-default cursor-pointer shrink-0"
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
            className="folio-tactile-btn folio-hover h-9 w-9 flex items-center justify-center folio-radius-control disabled:opacity-25 disabled:cursor-default cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Redo (Ctrl+Y / Ctrl+Shift+Z)"
            aria-label="Redo"
          >
            <Redo2 size={15} />
          </button>
        </div>

        {toolGroups.map((group, gIdx) => (
          <React.Fragment key={gIdx}>
            <span
              role="separator"
              aria-orientation="vertical"
              className="w-[1px] h-5 mx-1 shrink-0"
              style={{ backgroundColor: 'var(--divider-hairline)' }}
            />
            <div className="flex items-center gap-0.5">
              {group.map((t) => {
                const active = !t.isAction && editTool === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    {...(!t.isAction ? { 'aria-pressed': active } : {})}
                    aria-label={t.label}
                    onClick={t.onClick}
                    className="folio-tactile-btn folio-hover h-9 w-9 flex items-center justify-center folio-radius-control cursor-pointer shrink-0"
                    style={{
                      backgroundColor: active
                        ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-paper))'
                        : 'transparent',
                      color: active ? 'var(--accent)' : 'var(--text-muted)',
                      boxShadow: active
                        ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 42%, transparent)'
                        : 'none',
                    }}
                    title={t.hotkey ? `${t.label} (${t.hotkey})` : t.label}
                  >
                    {t.icon}
                  </button>
                );
              })}
            </div>
          </React.Fragment>
        ))}
      </div>
    </FloatingBottomTray>
  );
};
