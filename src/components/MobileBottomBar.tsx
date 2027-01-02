import React from 'react';
import {
  Eraser,
  Highlighter,
  MousePointer,
  NotebookPen,
  PanelLeft,
  PenLine,
  Redo2,
  Search,
  Sigma,
  Type,
  Undo2,
} from 'lucide-react';
import type { AppMode, TextBoxItem } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import { TextStyleControls } from '@/components/TextStyleControls';

interface MobileBottomBarProps {
  isEpub?: boolean;
  onExportPdf: () => void;
}

const MODES: { id: AppMode; label: string }[] = [
  { id: 'read', label: 'Read' },
  { id: 'study', label: 'Study' },
  { id: 'edit', label: 'Edit' },
];

export const MobileBottomBar: React.FC<MobileBottomBarProps> = ({ isEpub = false }) => {
  const mode = useFolioStore((s) => s.mode);
  const setMode = useFolioStore((s) => s.setMode);
  const studyTool = useFolioStore((s) => s.studyTool);
  const setStudyTool = useFolioStore((s) => s.setStudyTool);
  const editTool = useFolioStore((s) => s.editTool);
  const setEditTool = useFolioStore((s) => s.setEditTool);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const selectedTextBox = useFolioStore((s) =>
    s.activeDocHash && s.selectedElement?.kind === 'text'
      ? s.sidecars[s.activeDocHash]?.textBoxes.find((tb) => tb.id === s.selectedElement!.id)
      : undefined
  );
  const defaultTextFont = useFolioStore((s) => s.defaultTextFont);
  const defaultTextSizePt = useFolioStore((s) => s.defaultTextSizePt);
  const defaultTextColor = useFolioStore((s) => s.defaultTextColor);
  const setDefaultTextStyle = useFolioStore((s) => s.setDefaultTextStyle);
  const updateTextBox = useFolioStore((s) => s.updateTextBox);
  const getActiveInkColor = useFolioStore((s) => s.getActiveInkColor);
  const comfortOpen = useFolioStore((s) => s.comfortOpen);
  const setComfortOpen = useFolioStore((s) => s.setComfortOpen);
  const openSearch = useFolioStore((s) => s.openSearch);
  const tocOpen = useFolioStore((s) => s.tocOpen);
  const setTocOpen = useFolioStore((s) => s.setTocOpen);
  const scratchpadOpen = useFolioStore((s) => s.scratchpadOpen);
  const setScratchpadOpen = useFolioStore((s) => s.setScratchpadOpen);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const bookZenMode = useFolioStore((s) => s.bookZenMode);
  const hudVisible = useFolioStore((s) => s.hudVisible);
  const canRedo = useFolioStore((s) => s.canRedo());

  if (bookZenMode && !hudVisible) return null;

  const showMobileTextBar =
    mode === 'edit' && (editTool === 'text' || Boolean(selectedTextBox));

  const handleTextStyleChange = (
    patch: Partial<Pick<TextBoxItem, 'font' | 'fontSizePt' | 'color'>>
  ) => {
    setDefaultTextStyle(patch);
    if (activeDocHash && selectedTextBox) {
      updateTextBox(activeDocHash, selectedTextBox.id, patch, true);
    }
  };

  const renderToolBtn = (
    key: string,
    label: string,
    icon: React.ReactNode,
    active: boolean,
    onClick: () => void,
    opts?: { disabled?: boolean; dotColor?: string }
  ) => (
    <button
      key={key}
      type="button"
      disabled={opts?.disabled}
      aria-label={label}
      aria-pressed={opts?.disabled ? undefined : active}
      onClick={onClick}
      className="folio-tactile-btn folio-hover relative min-w-[31px] sm:min-w-[36px] h-9 px-1 sm:px-2 flex items-center justify-center folio-radius-control shrink-0 disabled:opacity-25 cursor-pointer"
      style={{
        backgroundColor: active
          ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-paper))'
          : 'transparent',
        color: active ? 'var(--accent)' : 'var(--text-muted)',
      }}
    >
      {icon}
      {opts?.dotColor && (
        <span
          aria-hidden="true"
          className="absolute bottom-1 right-1 w-1.5 h-1.5 rounded-full"
          style={{ backgroundColor: opts.dotColor }}
        />
      )}
    </button>
  );

  return (
    <div
      className="md:hidden fixed left-3 right-3 z-30 flex flex-col border folio-tray-shadow folio-radius-control overflow-hidden"
      style={{
        bottom: 'calc(10px + var(--safe-bottom))',
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--divider-hairline)',
        color: 'var(--text-ink)',
      }}
    >
      {/* Attached Slim Text Style Shelf (only while actively editing text) */}
      {showMobileTextBar && (
        <div
          data-text-style-control="true"
          onMouseDown={(e) => {
            const tag = (e.target as HTMLElement).tagName;
            if (tag !== 'SELECT' && tag !== 'OPTION') e.preventDefault();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="flex items-center justify-center gap-1.5 px-2.5 py-1.5 border-b"
          style={{
            borderColor: 'var(--divider-hairline)',
            backgroundColor: 'var(--bg-paper)',
          }}
        >
          <TextStyleControls
            font={selectedTextBox?.font ?? defaultTextFont}
            fontSizePt={selectedTextBox?.fontSizePt ?? defaultTextSizePt}
            color={
              selectedTextBox?.color ?? defaultTextColor ?? getActiveInkColor('pen')
            }
            onChange={handleTextStyleChange}
            ariaLabelPrefix="Mobile text"
          />
        </div>
      )}

      {/* Single Compact Unified Mobile Dock */}
      <div className="h-12 px-1.5 flex items-center gap-1 overflow-x-auto no-scrollbar">
        {isEpub ? (
          <div className="flex items-center justify-between w-full gap-1">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setTocOpen(!tocOpen)}
                className="folio-hover min-w-[44px] h-9 px-2.5 flex items-center gap-1.5 text-xs font-medium folio-radius-control cursor-pointer"
                style={{
                  backgroundColor: tocOpen
                    ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-paper))'
                    : 'transparent',
                  color: tocOpen ? 'var(--accent)' : 'var(--text-ink)',
                }}
                aria-label="Table of Contents"
              >
                <PanelLeft size={16} />
                <span>Contents</span>
              </button>
              <button
                type="button"
                onClick={() => setScratchpadOpen(!scratchpadOpen)}
                className="folio-hover min-w-[44px] h-9 px-2.5 flex items-center gap-1.5 text-xs font-medium folio-radius-control cursor-pointer"
                style={{
                  backgroundColor: scratchpadOpen
                    ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-paper))'
                    : 'transparent',
                  color: scratchpadOpen ? 'var(--accent)' : 'var(--text-muted)',
                }}
                aria-label="Notes and Highlights"
              >
                <NotebookPen size={16} />
                <span>Notes</span>
              </button>
            </div>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => setComfortOpen(!comfortOpen)}
                className="folio-hover min-w-[40px] h-9 flex items-center justify-center text-xs font-semibold folio-radius-control cursor-pointer"
                style={{ color: comfortOpen ? 'var(--accent)' : 'var(--text-ink)' }}
                aria-label="Paper Look and Comfort"
              >
                Aa
              </button>
              <button
                type="button"
                onClick={() => openSearch(false)}
                className="folio-hover min-w-[40px] h-9 flex items-center justify-center folio-radius-control cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
                aria-label="Search"
              >
                <Search size={16} />
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Flat Mode Switcher (no concentric outer border) */}
            <div
              className="flex items-center p-0.5 folio-radius-pill shrink-0"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--bg-desk) 88%, transparent)',
              }}
              role="tablist"
              aria-label="Workspace mode"
            >
              {MODES.map((m) => {
                const active = mode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setMode(m.id)}
                    className="h-8 px-2 text-xs font-medium folio-radius-pill cursor-pointer whitespace-nowrap"
                    style={{
                      backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                      color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                      boxShadow: active ? '0 1px 2px rgba(0,0,0,0.08)' : 'none',
                    }}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>

            {mode === 'read' ? (
              <div className="flex items-center gap-0.5 ml-auto shrink-0">
                <button
                  type="button"
                  onClick={() => setComfortOpen(!comfortOpen)}
                  className="folio-hover min-w-[40px] h-9 flex items-center justify-center text-xs font-semibold folio-radius-control cursor-pointer"
                  style={{ color: comfortOpen ? 'var(--accent)' : 'var(--text-ink)' }}
                  aria-label="Paper Look and Comfort"
                >
                  Aa
                </button>
                <button
                  type="button"
                  onClick={() => openSearch(false)}
                  className="folio-hover min-w-[40px] h-9 flex items-center justify-center folio-radius-control cursor-pointer"
                  style={{ color: 'var(--text-muted)' }}
                  aria-label="Search"
                >
                  <Search size={16} />
                </button>
              </div>
            ) : (
              <>
                <span
                  aria-hidden="true"
                  className="w-[1px] h-5 shrink-0"
                  style={{ backgroundColor: 'var(--divider-hairline)' }}
                />
                <div className="flex items-center gap-0.5 shrink-0">
                  {renderToolBtn('undo', 'Undo', <Undo2 size={15} />, false, undo, {
                    disabled: !canUndo,
                  })}
                  {renderToolBtn('redo', 'Redo', <Redo2 size={15} />, false, redo, {
                    disabled: !canRedo,
                  })}
                  {mode === 'study' ? (
                    <>
                      {renderToolBtn(
                        'select',
                        'Select',
                        <MousePointer size={15} />,
                        studyTool === 'select',
                        () => setStudyTool('select')
                      )}
                      {renderToolBtn(
                        'fine',
                        'Fine Pen',
                        <PenLine size={15} />,
                        studyTool === 'fine',
                        () => setStudyTool('fine'),
                        { dotColor: getActiveInkColor('fine') }
                      )}
                      {renderToolBtn(
                        'highlighter',
                        'Highlight',
                        <Highlighter size={15} />,
                        studyTool === 'highlighter',
                        () => setStudyTool('highlighter'),
                        { dotColor: getActiveInkColor('highlighter') }
                      )}
                      {renderToolBtn(
                        'eraser',
                        'Eraser',
                        <Eraser size={15} />,
                        studyTool === 'eraser',
                        () => setStudyTool('eraser')
                      )}
                    </>
                  ) : (
                    <>
                      {renderToolBtn(
                        'select',
                        'Select',
                        <MousePointer size={15} />,
                        editTool === 'select',
                        () => setEditTool('select')
                      )}
                      {renderToolBtn(
                        'text',
                        'Text',
                        <Type size={15} />,
                        editTool === 'text',
                        () => setEditTool('text')
                      )}
                      {renderToolBtn(
                        'math',
                        'Math',
                        <Sigma size={15} />,
                        editTool === 'math',
                        () => setEditTool('math')
                      )}
                      {renderToolBtn(
                        'pen',
                        'Pen',
                        <PenLine size={15} />,
                        editTool === 'pen',
                        () => setEditTool('pen')
                      )}
                      {renderToolBtn(
                        'eraser',
                        'Eraser',
                        <Eraser size={15} />,
                        editTool === 'eraser',
                        () => setEditTool('eraser')
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
};
