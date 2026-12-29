import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Camera,
  Download,
  MoreHorizontal,
  NotebookPen,
  PanelLeft,
  ScanText,
  Search,
  Settings,
  X,
} from 'lucide-react';
import type { AppMode } from '@/types/folio';
import { usePlatform } from '@/lib/platform';
import { useFolioStore } from '@/store/useFolioStore';
import { WindowControls } from '@/components/WindowControls';

interface TopBarProps {
  totalVisualPages: number;
  isEpub?: boolean;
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
  isEpub = false,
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
  const scratchpadOpen = useFolioStore((s) => s.scratchpadOpen);
  const setScratchpadOpen = useFolioStore((s) => s.setScratchpadOpen);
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
  const toggleBookmark = useFolioStore((s) => s.toggleBookmark);

  const { isDesktopTauri } = usePlatform();
  const dragProps = isDesktopTauri ? { 'data-tauri-drag-region': true } : {};

  const [editingPage, setEditingPage] = useState(false);
  const [pageInput, setPageInput] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const moreWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreWrapRef.current && !moreWrapRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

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
  const autoRetract =
    useFixedOverlay && preferences.autoHideTopBarInRead && !hudVisible && !moreOpen && !editingPage;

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
        onFocusCapture={() => {
          if (mode === 'read') setHudVisible(true);
        }}
        className="w-full shrink-0 z-30 border-b transition-[transform,opacity] duration-200 flex items-center justify-between px-3 sm:px-4"
        {...dragProps}
        style={{
          backgroundColor: 'var(--bg-chrome)',
          borderColor: 'var(--divider-hairline)',
          color: 'var(--text-ink)',
          paddingTop: 'var(--safe-top)',
          minHeight: 'calc(38px + var(--safe-top))',
          transform: autoRetract ? 'translateY(-100%)' : 'translateY(0)',
          opacity: autoRetract ? 0 : 1,
          position: useFixedOverlay ? 'fixed' : 'relative',
          top: 0,
          left: 0,
          right: 0,
        }}
      >
        {/* Left: Quiet Desk Back + Sidebar Toggle + Borderless Tabs */}
        <div className="flex items-center gap-1 min-w-0">
          <button
            type="button"
            onClick={goToDesk}
            className="folio-tactile-btn h-7 px-2 flex items-center gap-1 text-xs font-medium rounded-full hover:bg-black/5 cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="Back to Reading Desk"
          >
            <ArrowLeft size={14} />
            <span className="hidden md:inline">Desk</span>
          </button>

          <button
            type="button"
            onClick={() => setTocOpen(!tocOpen)}
            aria-pressed={tocOpen}
            className="folio-tactile-btn h-7 w-7 flex items-center justify-center rounded-full cursor-pointer shrink-0 hover:bg-black/5"
            style={{
              backgroundColor: tocOpen
                ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                : 'transparent',
              color: tocOpen ? 'var(--accent)' : 'var(--text-muted)',
            }}
            title={isEpub ? 'Table of Contents' : 'Contents & Thumbnails'}
            aria-label={isEpub ? 'Toggle Table of Contents' : 'Toggle Thumbnails and Contents'}
          >
            <PanelLeft size={14.5} />
          </button>

          {/* Whisper-Quiet Borderless Document Tabs when multiple documents are open */}
          {openTabs.length > 1 && (
            <div className="hidden lg:flex items-center gap-0.5 ml-1 max-w-[260px] overflow-x-auto no-scrollbar">
              {openTabs.map((hash) => {
                const doc = library.find((d) => d.docHash === hash);
                if (!doc) return null;
                const active = hash === activeDocHash;
                return (
                  <div
                    key={hash}
                    className="group flex items-center gap-1 pl-2.5 pr-1.5 h-6 text-[11px] rounded-full shrink-0 max-w-[136px] transition-colors"
                    style={{
                      backgroundColor: active
                        ? 'color-mix(in srgb, var(--bg-paper) 92%, transparent)'
                        : 'transparent',
                      color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                      boxShadow: active ? '0 1px 2px rgba(0,0,0,0.05)' : 'none',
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
                      className="opacity-0 group-hover:opacity-75 group-focus-within:opacity-75 hover:!opacity-100 transition-opacity cursor-pointer"
                      aria-label={`Close ${doc.title}`}
                    >
                      <X size={10.5} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Center: Quiet Title + Tabular Page Counter + Bookmark */}
        <div
          className="flex items-center justify-center gap-1.5 min-w-0 px-2 flex-1"
          {...dragProps}
        >
          <span
            className="hidden sm:inline text-xs font-medium truncate max-w-[220px] md:max-w-[320px]"
            style={{ color: 'var(--text-ink)' }}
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
                inputMode="numeric"
                min={1}
                max={totalVisualPages}
                autoFocus
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={() => setEditingPage(false)}
                className="w-20 h-6 px-2 text-center text-xs tabular-nums border rounded-full outline-none"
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
              className="px-2 py-0.5 text-[11px] tabular-nums rounded-full hover:bg-black/5 cursor-pointer transition-colors"
              style={{ color: 'var(--text-muted)' }}
              title={isEpub ? 'Click to jump to chapter' : 'Click to jump to page'}
            >
              {isEpub ? 'Ch. ' : ''}
              {currentPage} <span className="opacity-50">/</span> {totalVisualPages}
            </button>
          )}

          {activeDocHash && (
            <button
              type="button"
              onClick={() => toggleBookmark(activeDocHash, currentPage)}
              aria-pressed={isBookmarked}
              className={`folio-tactile-btn hidden sm:flex h-6 w-6 items-center justify-center rounded-full cursor-pointer transition-opacity ${
                isBookmarked ? 'opacity-100' : 'opacity-55 hover:opacity-100'
              }`}
              style={{ color: isBookmarked ? 'var(--ink-correct)' : 'var(--text-muted)' }}
              title={
                isBookmarked
                  ? 'Remove bookmark'
                  : isEpub
                  ? 'Bookmark chapter'
                  : 'Bookmark page'
              }
              aria-label={isEpub ? 'Toggle chapter bookmark' : 'Toggle page bookmark'}
            >
              <Bookmark size={12.5} fill={isBookmarked ? 'currentColor' : 'none'} />
            </button>
          )}
        </div>

        {/* Right: Minimalist 4-Control Cluster (Mode Pill + Search + Aa + More Overflow) */}
        <div className="flex items-center gap-1 shrink-0">
          {!isEpub && screenshotMode && (
            <button
              type="button"
              onClick={() => setScreenshotMode(false)}
              className="folio-tactile-btn hidden md:flex h-6 px-2.5 mr-1 items-center gap-1 text-[11px] font-medium rounded-full cursor-pointer"
              style={{
                backgroundColor: 'var(--accent)',
                color: '#FCFBF8',
              }}
              title="Cancel screenshot snip (Esc)"
            >
              <Camera size={12} />
              <span>Snipping</span>
              <X size={11} />
            </button>
          )}

          {/* Borderless Capsule 3-Way Mode Switch (PDF only; EPUB uses minimalist Read view) */}
          {!isEpub && (
            <div
              className="hidden md:flex items-center p-0.5 rounded-full mr-1"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--bg-desk) 82%, transparent)',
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
                    className="px-2.5 py-0.5 text-[11px] font-medium transition-colors rounded-full cursor-pointer"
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
          )}

          {isEpub && (
            <button
              type="button"
              onClick={() => setScratchpadOpen(!scratchpadOpen)}
              aria-pressed={scratchpadOpen}
              className="folio-tactile-btn hidden md:flex h-7 w-7 items-center justify-center rounded-full hover:bg-black/5 cursor-pointer"
              style={{
                backgroundColor: scratchpadOpen
                  ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                  : 'transparent',
                color: scratchpadOpen ? 'var(--accent)' : 'var(--text-muted)',
              }}
              title="Notes & Highlights (s)"
              aria-label="Toggle Notes and Highlights"
            >
              <NotebookPen size={14} />
            </button>
          )}

          <button
            type="button"
            onClick={() => openSearch(false)}
            className="folio-tactile-btn hidden md:flex h-7 w-7 items-center justify-center rounded-full hover:bg-black/5 cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            title="Search document (/ or Ctrl+Shift+F)"
            aria-label="Search document"
          >
            <Search size={14} />
          </button>

          <button
            type="button"
            onClick={() => setComfortOpen(!comfortOpen)}
            aria-pressed={comfortOpen}
            className="folio-tactile-btn hidden md:flex h-7 w-7 items-center justify-center text-xs font-medium rounded-full hover:bg-black/5 cursor-pointer"
            style={{
              backgroundColor: comfortOpen
                ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                : 'transparent',
              color: comfortOpen ? 'var(--accent)' : 'var(--text-muted)',
            }}
            title="Paper Look & Comfort"
            aria-label="Paper Look and Comfort"
          >
            Aa
          </button>

          {/* Progressive-Disclosure Overflow Menu (Export, Snip, Scan Text, Settings) */}
          <div ref={moreWrapRef} className="relative">
            <button
              type="button"
              onClick={() => setMoreOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-label="Document tools and export"
              title="Tools & Export"
              className="folio-tactile-btn h-7 w-7 flex items-center justify-center rounded-full hover:bg-black/5 cursor-pointer"
              style={{
                backgroundColor: moreOpen
                  ? 'color-mix(in srgb, var(--text-ink) 8%, transparent)'
                  : 'transparent',
                color: moreOpen ? 'var(--text-ink)' : 'var(--text-muted)',
              }}
            >
              <MoreHorizontal size={15} />
            </button>

            {moreOpen && (
              <div
                role="menu"
                aria-label="Document tools"
                className="folio-popover-enter absolute right-0 top-[calc(100%+6px)] w-56 py-1.5 border rounded-xl z-50 select-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                  boxShadow: 'var(--shadow-float)',
                  color: 'var(--text-ink)',
                }}
              >
                {!isEpub && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={exporting}
                      onClick={() => {
                        setMoreOpen(false);
                        onExportPdf();
                      }}
                      className="folio-menu-item w-full px-3 py-1.5 text-xs flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="flex items-center gap-2 font-medium">
                        <Download size={13.5} style={{ color: 'var(--accent)' }} />
                        <span>{exporting ? 'Exporting…' : 'Export PDF…'}</span>
                      </span>
                      <span className="text-[10px] font-mono opacity-55">Ctrl+E</span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        const next = !screenshotMode;
                        setScreenshotMode(next);
                        if (next) showToast('Drag a box on any page to screenshot');
                      }}
                      className="folio-menu-item w-full px-3 py-1.5 text-xs flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="flex items-center gap-2">
                        <Camera size={13.5} style={{ color: 'var(--text-muted)' }} />
                        <span>{screenshotMode ? 'Cancel Region Snip' : 'Snip Region'}</span>
                      </span>
                      <span className="text-[10px] font-mono opacity-55">Ctrl+Shift+X</span>
                    </button>

                    {onOpenBatchOcr && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          onOpenBatchOcr();
                        }}
                        className="folio-menu-item w-full px-3 py-1.5 text-xs flex items-center justify-between gap-2 cursor-pointer"
                      >
                        <span className="flex items-center gap-2">
                          <ScanText size={13.5} style={{ color: 'var(--text-muted)' }} />
                          <span>Scan Book Text (OCR)</span>
                        </span>
                      </button>
                    )}

                    <div
                      role="separator"
                      className="my-1 h-[1px]"
                      style={{ backgroundColor: 'var(--divider-hairline)' }}
                    />
                  </>
                )}

                {isEpub && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        setScratchpadOpen(!scratchpadOpen);
                      }}
                      className="folio-menu-item w-full px-3 py-1.5 text-xs flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="flex items-center gap-2">
                        <NotebookPen size={13.5} style={{ color: 'var(--text-muted)' }} />
                        <span>{scratchpadOpen ? 'Hide Notes' : 'Notes & Highlights'}</span>
                      </span>
                      <span className="text-[10px] font-mono opacity-55">S</span>
                    </button>
                    <div
                      role="separator"
                      className="my-1 h-[1px]"
                      style={{ backgroundColor: 'var(--divider-hairline)' }}
                    />
                  </>
                )}

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    setScreen('settings');
                  }}
                  className="folio-menu-item w-full px-3 py-1.5 text-xs flex items-center justify-between gap-2 cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <Settings size={13.5} style={{ color: 'var(--text-muted)' }} />
                    <span>Settings</span>
                  </span>
                  <span className="text-[10px] font-mono opacity-55">Ctrl+,</span>
                </button>
              </div>
            )}
          </div>

          <WindowControls />
        </div>
      </header>
    </>
  );
};
