import React from 'react';
import { Camera, Download, NotebookPen, PanelLeft, PenLine, Search, Sigma, Type } from 'lucide-react';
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

export const MobileBottomBar: React.FC<MobileBottomBarProps> = ({ isEpub = false, onExportPdf }) => {
  const mode = useFolioStore((s) => s.mode);
  const setMode = useFolioStore((s) => s.setMode);
  const editTool = useFolioStore((s) => s.editTool);
  const setEditTool = useFolioStore((s) => s.setEditTool);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const sidecars = useFolioStore((s) => s.sidecars);
  const selectedElement = useFolioStore((s) => s.selectedElement);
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
  const screenshotMode = useFolioStore((s) => s.screenshotMode);
  const setScreenshotMode = useFolioStore((s) => s.setScreenshotMode);
  const showToast = useFolioStore((s) => s.showToast);

  const selectedTextBox =
    activeDocHash && selectedElement?.kind === 'text'
      ? sidecars[activeDocHash]?.textBoxes.find((tb) => tb.id === selectedElement.id)
      : undefined;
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

  return (
    <div
      className="md:hidden fixed left-1/2 -translate-x-1/2 z-40 flex flex-col items-center gap-1.5 w-[94vw] max-w-[380px]"
      style={{ bottom: 'calc(10px + var(--safe-bottom))' }}
    >
      {/* Text Font & Style Bar in Edit mode when Text tool active or a text box is selected */}
      {showMobileTextBar && (
        <div
          data-text-style-control="true"
          onMouseDown={(e) => {
            const tag = (e.target as HTMLElement).tagName;
            if (tag !== 'SELECT' && tag !== 'OPTION') e.preventDefault();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          className="flex items-center justify-center gap-1.5 w-full px-2 py-1.5 border folio-tray-shadow folio-radius-ui"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-ink)',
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

      {/* Compact Thumb-Friendly Edit Quick Bar in Edit mode */}
      {mode === 'edit' && (
        <div
          className="flex items-center justify-around w-full px-2 py-1 border folio-tray-shadow folio-radius-ui"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-ink)',
          }}
        >
          <button
            type="button"
            onClick={() => setEditTool('text')}
            className="min-w-[44px] h-10 px-2 flex items-center justify-center gap-1 text-xs font-medium folio-radius-ui cursor-pointer"
            style={{
              backgroundColor: editTool === 'text' ? 'var(--bg-paper)' : 'transparent',
              color: editTool === 'text' ? 'var(--ink-homework)' : 'var(--text-muted)',
            }}
          >
            <Type size={14} />
            <span>[T]</span>
          </button>

          <button
            type="button"
            onClick={() => setEditTool('math')}
            className="min-w-[44px] h-10 px-2 flex items-center justify-center gap-1 text-xs font-medium folio-radius-ui cursor-pointer"
            style={{
              backgroundColor: editTool === 'math' ? 'var(--bg-paper)' : 'transparent',
              color: editTool === 'math' ? 'var(--ink-homework)' : 'var(--text-muted)',
            }}
          >
            <Sigma size={14} />
            <span>fx</span>
          </button>

          <button
            type="button"
            onClick={() => setEditTool('pen')}
            className="min-w-[44px] h-10 px-2 flex items-center justify-center gap-1 text-xs font-medium folio-radius-ui cursor-pointer"
            style={{
              backgroundColor: editTool === 'pen' ? 'var(--bg-paper)' : 'transparent',
              color: editTool === 'pen' ? 'var(--ink-homework)' : 'var(--text-muted)',
            }}
          >
            <PenLine size={14} />
            <span>Pen</span>
          </button>

          <button
            type="button"
            onClick={onExportPdf}
            className="min-w-[48px] h-9 px-3 flex items-center justify-center gap-1 text-xs font-medium folio-radius-ui cursor-pointer"
            style={{
              backgroundColor: 'var(--accent)',
              color: '#FCFBF8',
            }}
          >
            <Download size={13} />
            <span>Export</span>
          </button>
        </div>
      )}

      {/* Quiet Bottom Thumb-Arc Pill */}
      <div
        className="w-full h-12 px-2 flex items-center justify-between border folio-tray-shadow folio-radius-ui"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        {isEpub ? (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setTocOpen(!tocOpen)}
              className="min-w-[44px] h-10 px-2.5 flex items-center gap-1.5 text-xs font-medium folio-radius-ui cursor-pointer"
              style={{
                backgroundColor: tocOpen ? 'var(--bg-paper)' : 'transparent',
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
              className="min-w-[44px] h-10 px-2.5 flex items-center gap-1.5 text-xs font-medium folio-radius-ui cursor-pointer"
              style={{
                backgroundColor: scratchpadOpen ? 'var(--bg-paper)' : 'transparent',
                color: scratchpadOpen ? 'var(--accent)' : 'var(--text-muted)',
              }}
              aria-label="Notes and Highlights"
            >
              <NotebookPen size={16} />
              <span>Notes</span>
            </button>
          </div>
        ) : (
          <div
            className="flex items-center p-0.5 border folio-radius-ui"
            style={{
              backgroundColor: 'var(--bg-desk)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            {MODES.map((m) => {
              const active = mode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMode(m.id)}
                  className="min-w-[54px] h-9 px-2.5 text-xs font-medium folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                    color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                  }}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        )}

        <div className="flex items-center gap-1">
          {!isEpub && (
            <button
              type="button"
              onClick={() => {
                const next = !screenshotMode;
                setScreenshotMode(next);
                if (next) showToast('Drag a box on any page to screenshot');
              }}
              className="min-w-[40px] h-10 flex items-center justify-center folio-radius-ui cursor-pointer"
              style={{
                backgroundColor: screenshotMode ? 'var(--accent)' : 'transparent',
                color: screenshotMode ? '#FCFBF8' : 'var(--text-muted)',
              }}
              aria-label="Screenshot Region"
            >
              <Camera size={16} />
            </button>
          )}
          <button
            type="button"
            onClick={() => setComfortOpen(!comfortOpen)}
            className="min-w-[44px] h-10 flex items-center justify-center text-xs font-semibold folio-radius-ui cursor-pointer"
            style={{ color: 'var(--text-ink)' }}
            aria-label="Paper Look and Comfort"
          >
            Aa
          </button>
          <button
            type="button"
            onClick={() => openSearch(false)}
            className="min-w-[44px] h-10 flex items-center justify-center folio-radius-ui cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Search"
          >
            <Search size={16} />
          </button>
        </div>
      </div>
    </div>
  );
};
