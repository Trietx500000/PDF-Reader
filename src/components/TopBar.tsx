import React, { useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Camera,
  Download,
  PanelLeft,
  Redo2,
  ScanText,
  Search,
  Settings,
  Undo2,
  X,
} from 'lucide-react';
import type { AppMode } from '@/types/folio';
import { usePlatform } from '@/lib/platform';
import { useFolioStore } from '@/store/useFolioStore';
import { WindowControls } from '@/components/WindowControls';

interface TopBarProps {
  totalVisualPages: number;
  onExportPdf: () => void;
  exporting: boolean;
  onJumpToPage: (pageNum: number) => void;
  onOpenBatchOcr?: () => void;
}

const MODES: { id: AppMode; label: string }[] = [
  { id: 'read', label: 'Read' },
  { id: 'study', label: 'Study' },
  { id: 'edit', label: 'Edit' },
];

export const TopBar: React.FC<TopBarProps> = ({
  totalVisualPages,
  onExportPdf,
  exporting,
  onJumpToPage,
  onOpenBatchOcr,
}) => {
  const mode = useFolioStore((s) => s.mode);
  const setMode = useFolioStore((s) => s.setMode);
  const library = useFolioStore((s) => s.library);
  const openTabs = useFolioStore((s) => s.openTabs);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const openDocument = useFolioStore((s) => s.openDocument);
  const closeTab = useFolioStore((s) => s.closeTab);
  const goToDesk = useFolioStore((s) => s.goToDesk);
  const sidecars = useFolioStore((s) => s.sidecars);
  const tocOpen = useFolioStore((s) => s.tocOpen);
  const setTocOpen = useFolioStore((s) => s.setTocOpen);
  const comfortOpen = useFolioStore((s) => s.comfortOpen);
  const setComfortOpen = useFolioStore((s) => s.setComfortOpen);
  const openSearch = useFolioStore((s) => s.openSearch);
  const setScreen = useFolioStore((s) => s.setScreen);
  const hudVisible = useFolioStore((s) => s.hudVisible);
  const setHudVisible = useFolioStore((s) => s.setHudVisible);
  const screenshotMode = useFolioStore((s) => s.screenshotMode);
  const setScreenshotMode = useFolioStore((s) => s.setScreenshotMode);
  const showToast = useFolioStore((s) => s.showToast);
  const preferences = useFolioStore((s) => s.preferences);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const canRedo = useFolioStore((s) => s.canRedo());
  const toggleBookmark = useFolioStore((s) => s.toggleBookmark);

  const { isDesktopTauri } = usePlatform();
  const dragProps = isDesktopTauri ? { 'data-tauri-drag-region': true } : {};

  const [editingPage, setEditingPage] = useState(false);
  const [pageInput, setPageInput] = useState('');

  const activeMeta = library.find((d) => d.docHash === activeDocHash);
  const activeSidecar = activeDocHash ? sidecars[activeDocHash] : undefined;
  const currentPage = activeSidecar?.currentPage ?? 1;
  const isBookmarked = activeSidecar?.bookmarks.includes(currentPage) ?? false;

  const hasVisibleSecurityBanner = useFolioStore((s) => {
    if (!s.activeDocHash || s.dismissedSecurityBanners[s.activeDocHash]) return false;
    const report = s.securityReports[s.activeDocHash];
    return Boolean(report && report.riskLevel !== 'safe');
  });
  // Keep TopBar in normal flex flow while a security banner is visible so it never covers the warning
  const useFixedOverlay = mode === 'read' && !hasVisibleSecurityBanner;
  const autoRetract = useFixedOverlay && preferences.autoHideTopBarInRead && !hudVisible;

  return (
    <>
      {/* Hover sensor strip at top when HUD is retracted in Read mode */}
      {autoRetract && (
        <div
          className="fixed top-0 left-0 right-0 h-5 z-40"
          onMouseEnter={() => setHudVisible(true)}
        />
      )}

      <header
        onMouseEnter={() => {
          if (mode === 'read') setHudVisible(true);
        }}
        className="w-full shrink-0 z-30 border-b transition-all duration-200 flex items-center justify-between px-3 sm:px-4 min-h-[36px] md:min-h-[44px]"
        {...dragProps}
        style={{
          backgroundColor: 'var(--bg-chrome)',
          borderColor: 'var(--divider-hairline)',
          color: 'var(--text-ink)',
          paddingTop: 'var(--safe-top)',
          minHeight: 'calc(40px + var(--safe-top))',
          transform: autoRetract ? 'translateY(-100%)' : 'translateY(0)',
          opacity: autoRetract ? 0 : 1,
          position: useFixedOverlay ? 'fixed' : 'relative',
          top: 0,
          left: 0,
          right: 0,
        }}
      >
        {/* Left: < Desk + TOC + Document Tabs */}
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={goToDesk}
            className="h-7 px-2 flex items-center gap-1 text-xs font-medium folio-radius-ui hover:opacity-80 cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
          >
            <ArrowLeft size={14} />
            <span>Desk</span>
          </button>

          <button
            type="button"
            onClick={() => setTocOpen(!tocOpen)}
            className="h-7 w-7 flex items-center justify-center folio-radius-ui cursor-pointer shrink-0"
            style={{
              backgroundColor: tocOpen
                ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                : 'transparent',
              color: tocOpen ? 'var(--accent)' : 'var(--text-muted)',
            }}
            title="Thumbnails & Contents"
            aria-label="Toggle Thumbnails and Contents"
          >
            <PanelLeft size={15} />
          </button>

          {/* Compact Document Tabs when multiple lectures are open */}
          {openTabs.length > 1 && (
            <div className="hidden lg:flex items-center gap-1 ml-1 max-w-[260px] overflow-x-auto">
              {openTabs.map((hash) => {
                const doc = library.find((d) => d.docHash === hash);
                if (!doc) return null;
                const active = hash === activeDocHash;
                return (
                  <div
                    key={hash}
                    className="flex items-center gap-1 pl-2 pr-1 h-7 text-[11px] folio-radius-ui border shrink-0 max-w-[140px]"
                    style={{
                      backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                      borderColor: active ? 'var(--border-subtle)' : 'transparent',
                      color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => void openDocument(hash)}
                      className="truncate cursor-pointer"
                    >
                      {doc.title}
                    </button>
                    <button
                      type="button"
                      onClick={() => closeTab(hash)}
                      className="opacity-60 hover:opacity-100 cursor-pointer"
                      aria-label={`Close ${doc.title}`}
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Center: Quiet Title + tabular-nums Page Indicator */}
        <div
          className="flex items-center justify-center gap-2 min-w-0 px-2 flex-1"
          {...dragProps}
        >
          <span
            className="hidden sm:inline text-xs font-medium truncate max-w-[240px] md:max-w-[340px]"
            {...dragProps}
          >
            {activeMeta?.title ?? 'Untitled'}
          </span>

          {editingPage ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const n = parseInt(pageInput, 10);
                if (!Number.isNaN(n)) onJumpToPage(n);
                setEditingPage(false);
              }}
            >
              <input
                type="number"
                min={1}
                max={totalVisualPages}
                autoFocus
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={() => setEditingPage(false)}
                className="w-14 h-6 px-1.5 text-center text-xs tabular-nums border folio-radius-ui outline-none"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--accent)',
                }}
              />
            </form>
          ) : (
            <button
              type="button"
              onClick={() => {
                setPageInput(String(currentPage));
                setEditingPage(true);
              }}
              className="px-2 py-0.5 text-xs tabular-nums folio-radius-ui hover:opacity-80 cursor-pointer"
              style={{
                color: 'var(--text-muted)',
                backgroundColor:
                  'color-mix(in srgb, var(--bg-desk) 55%, transparent)',
              }}
              title="Click to jump to page"
            >
              {currentPage} / {totalVisualPages}
            </button>
          )}

          {activeDocHash && (
            <button
              type="button"
              onClick={() => toggleBookmark(activeDocHash, currentPage)}
              className="hidden sm:flex h-6 w-6 items-center justify-center folio-radius-ui cursor-pointer"
              style={{ color: isBookmarked ? 'var(--ink-correct)' : 'var(--text-muted)' }}
              title={isBookmarked ? 'Remove bookmark' : 'Bookmark page'}
            >
              <Bookmark size={13} fill={isBookmarked ? 'currentColor' : 'none'} />
            </button>
          )}
        </div>

        {/* Right: 3-way Mode Switch + Undo/Redo + Search + Aa + Settings + Export PDF */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Desktop Undo/Redo */}
          {mode !== 'read' && (
            <div className="hidden md:flex items-center gap-0.5 mr-1">
              <button
                type="button"
                disabled={!canUndo}
                onClick={undo}
                className="h-7 w-7 flex items-center justify-center folio-radius-ui disabled:opacity-30 cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
                title="Undo (Ctrl+Z)"
              >
                <Undo2 size={14} />
              </button>
              <button
                type="button"
                disabled={!canRedo}
                onClick={redo}
                className="h-7 w-7 flex items-center justify-center folio-radius-ui disabled:opacity-30 cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
                title="Redo (Ctrl+Shift+Z)"
              >
                <Redo2 size={14} />
              </button>
            </div>
          )}

          {/* Calm 3-way Segmented Mode Switch (hidden on small mobile; lives in bottom thumb pill) */}
          <div
            className="hidden md:flex items-center p-0.5 border folio-radius-ui"
            style={{
              backgroundColor: 'var(--bg-desk)',
              borderColor: 'var(--border-subtle)',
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
                  className="px-2.5 py-1 text-xs font-medium transition-colors folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                    color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                    boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                  }}
                >
                  {m.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => {
              const next = !screenshotMode;
              setScreenshotMode(next);
              if (next) showToast('Drag a box on any page to screenshot');
            }}
            className="hidden md:flex h-7 px-2 items-center gap-1 text-xs font-medium border folio-radius-ui cursor-pointer transition-colors"
            style={{
              backgroundColor: screenshotMode ? 'var(--accent)' : 'transparent',
              borderColor: screenshotMode ? 'var(--accent)' : 'transparent',
              color: screenshotMode ? '#FCFBF8' : 'var(--text-muted)',
            }}
            title="Screenshot Region (Ctrl+Shift+X)"
            aria-label="Screenshot Region"
          >
            <Camera size={14} />
            <span className="hidden lg:inline">Snip</span>
          </button>

          {onOpenBatchOcr && (
            <button
              type="button"
              onClick={onOpenBatchOcr}
              className="hidden md:flex h-7 px-2 items-center gap-1 text-xs font-medium folio-radius-ui cursor-pointer hover:bg-black/5 transition-colors"
              style={{ color: 'var(--text-muted)' }}
              title="Scan Book / Image PDF Text (OCR)"
              aria-label="Scan Book Text (OCR)"
            >
              <ScanText size={14} />
              <span className="hidden lg:inline">Scan Text</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => openSearch(false)}
            className="hidden md:flex h-7 w-7 items-center justify-center folio-radius-ui cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            title="Search (/ or Ctrl+Shift+F)"
            aria-label="Search document"
          >
            <Search size={14} />
          </button>

          <button
            type="button"
            onClick={() => setComfortOpen(!comfortOpen)}
            className="hidden md:flex h-7 px-2 items-center justify-center text-xs font-medium border folio-radius-ui cursor-pointer"
            style={{
              backgroundColor: comfortOpen ? 'var(--bg-paper)' : 'transparent',
              borderColor: comfortOpen ? 'var(--border-subtle)' : 'transparent',
              color: 'var(--text-ink)',
            }}
            title="Paper Look & Comfort"
          >
            Aa
          </button>

          <button
            type="button"
            onClick={() => setScreen('settings')}
            className="h-7 w-7 flex items-center justify-center folio-radius-ui cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            title="Settings (Ctrl+,)"
            aria-label="Settings"
          >
            <Settings size={14} />
          </button>

          <button
            type="button"
            disabled={exporting}
            onClick={onExportPdf}
            className="h-7 px-2.5 flex items-center gap-1.5 text-xs font-medium border folio-radius-ui transition-colors cursor-pointer"
            style={{
              backgroundColor:
                mode === 'edit' ? 'var(--accent)' : 'var(--bg-paper)',
              borderColor:
                mode === 'edit' ? 'var(--accent)' : 'var(--border-subtle)',
              color: mode === 'edit' ? '#FCFBF8' : 'var(--text-ink)',
            }}
            title="Export PDF, password-protect, images, or notes backup"
          >
            <Download size={13} />
            <span className="hidden sm:inline">
              {exporting ? 'Exporting…' : 'Export PDF'}
            </span>
          </button>

          <WindowControls />
        </div>
      </header>
    </>
  );
};
