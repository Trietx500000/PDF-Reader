import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  Eraser,
  Highlighter,
  Moon,
  MousePointer,
  NotebookPen,
  PanelLeft,
  PenLine,
  Redo2,
  RotateCcw,
  ScrollText,
  Sigma,
  Sun,
  Type,
  Undo2,
} from 'lucide-react';
import type { TextBoxItem } from '@/types/folio';
import { getThemeById } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';
import { TextStyleControls } from '@/components/TextStyleControls';

interface MobileBottomBarProps {
  isEpub?: boolean;
  totalVisualPages: number;
  currentPage: number;
  activeTitle?: string;
  onJumpToPage: (pageNum: number) => void;
  onExportPdf: () => void;
}

export const MobileBottomBar: React.FC<MobileBottomBarProps> = ({
  isEpub = false,
  totalVisualPages,
  currentPage,
  activeTitle,
  onJumpToPage,
}) => {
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
  const tocOpen = useFolioStore((s) => s.tocOpen);
  const setTocOpen = useFolioStore((s) => s.setTocOpen);
  const scratchpadOpen = useFolioStore((s) => s.scratchpadOpen);
  const setScratchpadOpen = useFolioStore((s) => s.setScratchpadOpen);
  const preferences = useFolioStore((s) => s.preferences);
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const lastDarkThemeId = useFolioStore((s) => s.lastDarkThemeId);
  const lastLightThemeId = useFolioStore((s) => s.lastLightThemeId);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const canRedo = useFolioStore((s) => s.canRedo());
  const bookZenMode = useFolioStore((s) => s.bookZenMode);
  const hudVisible = useFolioStore((s) => s.hudVisible);
  const setHudVisible = useFolioStore((s) => s.setHudVisible);

  // Scrubber state (ReadEra / Play Books / Kindle style live slider + undo-jump chip)
  const [scrubPage, setScrubPage] = useState<number | null>(null);
  const [undoJumpPage, setUndoJumpPage] = useState<number | null>(null);
  const undoJumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrubOriginRef = useRef<number>(currentPage);

  useEffect(() => {
    setScrubPage(null);
    setUndoJumpPage(null);
  }, [activeDocHash]);

  useEffect(() => {
    return () => {
      if (undoJumpTimerRef.current) clearTimeout(undoJumpTimerRef.current);
    };
  }, []);

  const safeTotal = Math.max(1, totalVisualPages);
  const displayPage = Math.max(1, Math.min(safeTotal, scrubPage ?? currentPage));
  const progressPct = safeTotal > 1 ? Math.round(((displayPage - 1) / (safeTotal - 1)) * 100) : 100;
  const currentTheme = getThemeById(preferences.themeId);
  const isDarkTheme = currentTheme.isDark;
  const isSingleLayout = preferences.readLayout === 'single';

  const isReadingMode = isEpub || mode === 'read';
  const dockHidden = isReadingMode && (!hudVisible || bookZenMode);

  const showMobileTextBar =
    !isEpub && mode === 'edit' && (editTool === 'text' || Boolean(selectedTextBox));

  const handleTextStyleChange = (
    patch: Partial<Pick<TextBoxItem, 'font' | 'fontSizePt' | 'color'>>
  ) => {
    setDefaultTextStyle(patch);
    if (activeDocHash && selectedTextBox) {
      updateTextBox(activeDocHash, selectedTextBox.id, patch, true);
    }
  };

  const commitScrub = (target: number) => {
    const origin = scrubOriginRef.current;
    setScrubPage(null);
    if (target !== origin) {
      onJumpToPage(target);
      setUndoJumpPage(origin);
      if (undoJumpTimerRef.current) clearTimeout(undoJumpTimerRef.current);
      undoJumpTimerRef.current = setTimeout(() => setUndoJumpPage(null), 8000);
    }
  };

  const handleToggleDayNight = () => {
    updatePreference('themeId', isDarkTheme ? lastLightThemeId : lastDarkThemeId);
  };

  const handleToggleLayout = () => {
    updatePreference('readLayout', isSingleLayout ? 'continuous' : 'single');
  };

  const renderDockAction = (
    key: string,
    label: string,
    icon: React.ReactNode,
    active: boolean,
    onClick: () => void
  ) => (
    <button
      key={key}
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-pressed={active}
      className="folio-tactile-btn folio-hover min-h-[50px] flex flex-col items-center justify-center gap-1 px-1 folio-radius-control cursor-pointer transition-colors"
      style={{
        color: active ? 'var(--accent)' : 'var(--text-ink)',
        backgroundColor: active
          ? 'color-mix(in srgb, var(--accent) 12%, transparent)'
          : 'transparent',
      }}
    >
      <span className="flex items-center justify-center h-5">{icon}</span>
      <span
        className="text-[11px] font-medium leading-none truncate max-w-full"
        style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
      >
        {label}
      </span>
    </button>
  );

  const renderAnnotateTool = (
    key: string,
    label: string,
    icon: React.ReactNode,
    active: boolean,
    onClick: () => void,
    opts?: { dotColor?: string }
  ) => (
    <button
      key={key}
      type="button"
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className="folio-tactile-btn folio-hover relative min-w-[46px] h-11 px-2 flex flex-col items-center justify-center gap-0.5 folio-radius-control shrink-0 cursor-pointer"
      style={{
        backgroundColor: active
          ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-paper))'
          : 'transparent',
        color: active ? 'var(--accent)' : 'var(--text-ink)',
      }}
    >
      {icon}
      <span
        className="text-[10px] leading-none font-medium"
        style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}
      >
        {label}
      </span>
      {opts?.dotColor && (
        <span
          aria-hidden="true"
          className="absolute top-1.5 right-2 w-2 h-2 rounded-full ring-1 ring-black/15"
          style={{ backgroundColor: opts.dotColor }}
        />
      )}
    </button>
  );

  return (
    <>
      {/* Whisper-quiet Android reading status bar when HUD is hidden (ReadEra / Kindle / Play Books style) */}
      {isReadingMode && !bookZenMode && (
        <div
          aria-hidden={!dockHidden}
          className={`md:hidden fixed bottom-0 left-0 right-0 z-20 pointer-events-none transition-opacity duration-200 ${
            dockHidden ? 'opacity-100' : 'opacity-0'
          }`}
          style={{
            backgroundColor: 'color-mix(in srgb, var(--bg-desk) 88%, transparent)',
            paddingBottom: 'var(--safe-bottom)',
          }}
        >
          <div
            className="h-6 px-3.5 flex items-center justify-between gap-3 text-[11px] tabular-nums"
            style={{ color: 'var(--text-muted)' }}
          >
            <span className="truncate min-w-0 opacity-80">{activeTitle ?? ''}</span>
            <span className="shrink-0 font-medium opacity-90">
              {isEpub ? 'Ch. ' : ''}
              {currentPage} / {safeTotal} · {progressPct}%
            </span>
          </div>
          <div
            className="w-full h-[2px]"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--border-subtle) 50%, transparent)',
            }}
          >
            <div
              className="h-full transition-[width] duration-150"
              style={{
                width: `${Math.max(2, progressPct)}%`,
                backgroundColor: 'var(--accent)',
              }}
            />
          </div>
        </div>
      )}

      {/* Main Edge-to-Edge Android Reader Bottom Sheet / Annotation Dock */}
      <div
        className={`md:hidden fixed left-0 right-0 bottom-0 z-30 flex flex-col border-t rounded-t-[18px] folio-tray-shadow transition-[transform,opacity] duration-200 ${
          dockHidden ? 'translate-y-full opacity-0 pointer-events-none' : 'translate-y-0 opacity-100'
        }`}
        style={{
          backgroundColor: 'var(--bg-chrome)',
          borderColor: 'var(--divider-hairline)',
          color: 'var(--text-ink)',
          paddingBottom: 'max(14px, var(--safe-bottom))',
        }}
      >
        {isReadingMode ? (
          <div className="px-3 pt-2.5 pb-1 flex flex-col gap-1.5">
            {/* Live Page Scrub Preview Pill */}
            {scrubPage !== null && (
              <div className="flex justify-center -mt-1 mb-0.5 pointer-events-none">
                <span
                  className="px-3 py-1 rounded-full text-xs font-semibold tabular-nums folio-tray-shadow"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--on-accent)',
                  }}
                >
                  {isEpub ? 'Chapter' : 'Page'} {displayPage} of {safeTotal} · {progressPct}%
                </span>
              </div>
            )}

            {/* Row 1: Interactive Page / Chapter Scrubber Slider */}
            <div className="flex items-center gap-2.5 px-1">
              <button
                type="button"
                onClick={() => {
                  window.dispatchEvent(new CustomEvent('folio://focus-page-jump'));
                }}
                className="folio-hover min-w-[44px] h-8 px-1.5 flex items-center justify-center text-xs font-semibold tabular-nums folio-radius-control shrink-0 cursor-pointer"
                style={{ color: 'var(--text-ink)' }}
                aria-label="Jump to page number"
              >
                {isEpub ? `Ch ${displayPage}` : `p. ${displayPage}`}
              </button>

              <input
                type="range"
                aria-label={isEpub ? 'Chapter progress slider' : 'Page progress slider'}
                min={1}
                max={safeTotal}
                step={1}
                disabled={safeTotal <= 1}
                value={displayPage}
                onPointerDown={() => {
                  scrubOriginRef.current = currentPage;
                  setScrubPage(currentPage);
                }}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setScrubPage(val);
                }}
                onPointerUp={(e) => commitScrub(Number(e.currentTarget.value))}
                onTouchEnd={(e) => commitScrub(Number(e.currentTarget.value))}
                onKeyUp={(e) => commitScrub(Number(e.currentTarget.value))}
                className="flex-1 h-8 accent-[var(--accent)] cursor-pointer disabled:opacity-40"
              />

              {undoJumpPage !== null && undoJumpPage !== currentPage ? (
                <button
                  type="button"
                  onClick={() => {
                    const target = undoJumpPage;
                    setUndoJumpPage(null);
                    onJumpToPage(target);
                  }}
                  className="folio-tactile-btn h-7 px-2 flex items-center gap-1 text-[11px] font-medium tabular-nums folio-radius-pill shrink-0 cursor-pointer"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--accent) 14%, var(--bg-paper))',
                    color: 'var(--accent)',
                  }}
                  aria-label={`Return to page ${undoJumpPage}`}
                >
                  <RotateCcw size={11} />
                  <span>{undoJumpPage}</span>
                </button>
              ) : (
                <span
                  className="min-w-[36px] text-right text-xs tabular-nums shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {safeTotal}
                </span>
              )}
            </div>

            {/* Row 2: 5 Balanced Android Reader Action Tabs */}
            <div className="grid grid-cols-5 gap-1 pt-0.5">
              {renderDockAction(
                'contents',
                'Contents',
                <PanelLeft size={19} />,
                tocOpen,
                () => setTocOpen(!tocOpen)
              )}
              {renderDockAction(
                'display',
                'Display',
                <span className="text-[15px] font-semibold leading-none">Aa</span>,
                comfortOpen,
                () => setComfortOpen(!comfortOpen)
              )}
              {renderDockAction(
                'layout',
                isSingleLayout ? 'Paged' : 'Scroll',
                isSingleLayout ? <BookOpen size={19} /> : <ScrollText size={19} />,
                isSingleLayout,
                handleToggleLayout
              )}
              {isEpub
                ? renderDockAction(
                    'notes',
                    'Notes',
                    <NotebookPen size={19} />,
                    scratchpadOpen,
                    () => setScratchpadOpen(!scratchpadOpen)
                  )
                : renderDockAction(
                    'annotate',
                    'Annotate',
                    <PenLine size={19} />,
                    false,
                    () => {
                      setMode('study');
                      setHudVisible(true);
                    }
                  )}
              {renderDockAction(
                'theme',
                isDarkTheme ? 'Day' : 'Night',
                isDarkTheme ? <Sun size={19} /> : <Moon size={19} />,
                isDarkTheme,
                handleToggleDayNight
              )}
            </div>
          </div>
        ) : (
          /* Study / Edit Mobile Annotation Dock (Xodo / Adobe Acrobat style with 1-tap Done) */
          <div className="flex flex-col">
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

            {/* Header strip: Study/Edit switcher + Page badge + Undo/Redo + Done */}
            <div
              className="px-3 py-1.5 flex items-center justify-between gap-2 border-b"
              style={{ borderColor: 'var(--divider-hairline)' }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <div
                  className="flex items-center p-0.5 folio-radius-pill shrink-0"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--bg-desk) 88%, transparent)',
                  }}
                  role="tablist"
                  aria-label="Annotation mode"
                >
                  {(['study', 'edit'] as const).map((m) => {
                    const active = mode === m;
                    return (
                      <button
                        key={m}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setMode(m)}
                        className="h-7 px-3 text-xs font-medium folio-radius-pill cursor-pointer capitalize"
                        style={{
                          backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                          color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                        }}
                      >
                        {m}
                      </button>
                    );
                  })}
                </div>
                <span
                  className="text-[11px] font-medium tabular-nums truncate"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {currentPage}/{safeTotal}
                </span>
              </div>

              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  disabled={!canUndo}
                  onClick={undo}
                  aria-label="Undo"
                  className="folio-hover w-9 h-9 flex items-center justify-center folio-radius-control disabled:opacity-25 cursor-pointer"
                  style={{ color: 'var(--text-ink)' }}
                >
                  <Undo2 size={17} />
                </button>
                <button
                  type="button"
                  disabled={!canRedo}
                  onClick={redo}
                  aria-label="Redo"
                  className="folio-hover w-9 h-9 flex items-center justify-center folio-radius-control disabled:opacity-25 cursor-pointer"
                  style={{ color: 'var(--text-ink)' }}
                >
                  <Redo2 size={17} />
                </button>
                <button
                  type="button"
                  onClick={() => setScratchpadOpen(!scratchpadOpen)}
                  aria-label="Toggle Scratchpad"
                  aria-pressed={scratchpadOpen}
                  className="folio-hover h-8 px-2 flex items-center gap-1 text-[11px] font-medium folio-radius-control cursor-pointer"
                  style={{
                    color: scratchpadOpen ? 'var(--accent)' : 'var(--text-muted)',
                    backgroundColor: scratchpadOpen
                      ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                      : 'transparent',
                  }}
                >
                  <NotebookPen size={15} />
                  <span>Pad</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMode('read')}
                  className="folio-tactile-btn h-8 px-3 ml-1 flex items-center gap-1 text-xs font-semibold folio-radius-pill cursor-pointer"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--on-accent)',
                  }}
                >
                  <Check size={14} />
                  <span>Done</span>
                </button>
              </div>
            </div>

            {/* Spacious 44px+ Touch Tool Row */}
            <div className="px-2 py-1.5 flex items-center justify-around gap-1 overflow-x-auto no-scrollbar">
              {mode === 'study' ? (
                <>
                  {renderAnnotateTool(
                    'select',
                    'Select',
                    <MousePointer size={18} />,
                    studyTool === 'select',
                    () => setStudyTool('select')
                  )}
                  {renderAnnotateTool(
                    'fine',
                    'Pen',
                    <PenLine size={18} />,
                    studyTool === 'fine',
                    () => setStudyTool('fine'),
                    { dotColor: getActiveInkColor('fine') }
                  )}
                  {renderAnnotateTool(
                    'coral',
                    'Coral',
                    <PenLine size={18} />,
                    studyTool === 'coral',
                    () => setStudyTool('coral'),
                    { dotColor: getActiveInkColor('coral') }
                  )}
                  {renderAnnotateTool(
                    'highlighter',
                    'Mark',
                    <Highlighter size={18} />,
                    studyTool === 'highlighter',
                    () => setStudyTool('highlighter'),
                    { dotColor: getActiveInkColor('highlighter') }
                  )}
                  {renderAnnotateTool(
                    'eraser',
                    'Erase',
                    <Eraser size={18} />,
                    studyTool === 'eraser',
                    () => setStudyTool('eraser')
                  )}
                </>
              ) : (
                <>
                  {renderAnnotateTool(
                    'select',
                    'Select',
                    <MousePointer size={18} />,
                    editTool === 'select',
                    () => setEditTool('select')
                  )}
                  {renderAnnotateTool(
                    'text',
                    'Text',
                    <Type size={18} />,
                    editTool === 'text',
                    () => setEditTool('text')
                  )}
                  {renderAnnotateTool(
                    'math',
                    'Math',
                    <Sigma size={18} />,
                    editTool === 'math',
                    () => setEditTool('math')
                  )}
                  {renderAnnotateTool(
                    'pen',
                    'Pen',
                    <PenLine size={18} />,
                    editTool === 'pen',
                    () => setEditTool('pen')
                  )}
                  {renderAnnotateTool(
                    'eraser',
                    'Erase',
                    <Eraser size={18} />,
                    editTool === 'eraser',
                    () => setEditTool('eraser')
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
};
