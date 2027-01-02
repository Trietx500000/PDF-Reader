import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Camera,
  Download,
  Minus,
  MoreHorizontal,
  NotebookPen,
  PanelLeft,
  Plus,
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

interface TopBarTabItemProps {
  docHash: string;
  active: boolean;
  onSelect: (hash: string) => void;
  onClose: (hash: string) => void;
}

const TopBarTabItem: React.FC<TopBarTabItemProps> = React.memo(
  ({ docHash, active, onSelect, onClose }) => {
    const title = useFolioStore(
      (s) => s.library.find((d) => d.docHash === docHash)?.title
    );
    if (!title) return null;
    return (
      <div
        className="group flex items-center gap-1 pl-2.5 pr-1.5 h-7 text-xs folio-radius-pill shrink-0 max-w-[144px] transition-colors"
        style={{
          backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
          color: active ? 'var(--text-ink)' : 'var(--text-muted)',
          boxShadow: active
            ? 'inset 0 0 0 1px color-mix(in srgb, var(--text-ink) 12%, transparent)'
            : 'none',
        }}
      >
        <button
          type="button"
          onClick={() => onSelect(docHash)}
          className="truncate cursor-pointer"
        >
          {title}
        </button>
        <button
          type="button"
          onClick={() => onClose(docHash)}
          className="opacity-0 group-hover:opacity-75 group-focus-within:opacity-75 hover:!opacity-100 transition-opacity cursor-pointer"
          aria-label={`Close ${title}`}
        >
          <X size={11} />
        </button>
      </div>
    );
  }
);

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
  const openTabs = useFolioStore((s) => s.openTabs);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const openDocument = useFolioStore((s) => s.openDocument);
  const closeTab = useFolioStore((s) => s.closeTab);
  const goToDesk = useFolioStore((s) => s.goToDesk);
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
  const adjustZoom = useFolioStore((s) => s.adjustZoom);
  const setZoom = useFolioStore((s) => s.setZoom);
  const currentZoom = useFolioStore((s) =>
    s.activeDocHash ? s.sidecars[s.activeDocHash]?.zoom ?? 1 : 1
  );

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

  const activeTitle = useFolioStore((s) =>
    s.activeDocHash
      ? s.library.find((d) => d.docHash === s.activeDocHash)?.title
      : undefined
  );
  const currentPage = useFolioStore((s) =>
    s.activeDocHash ? s.sidecars[s.activeDocHash]?.currentPage ?? 1 : 1
  );
  const isBookmarked = useFolioStore((s) => {
    if (!s.activeDocHash) return false;
    const sc = s.sidecars[s.activeDocHash];
    if (!sc) return false;
    return sc.bookmarks.includes(sc.currentPage ?? 1);
  });

  useEffect(() => {
    const onFocusJump = () => {
      setPageInput(String(currentPage));
      setEditingPage(true);
    };
    window.addEventListener('folio://focus-page-jump', onFocusJump);
    return () => window.removeEventListener('folio://focus-page-jump', onFocusJump);
  }, [currentPage]);

  const hasVisibleSecurityBanner = useFolioStore((s) => {
    if (!s.activeDocHash || s.dismissedSecurityBanners[s.activeDocHash]) return false;
    const report = s.securityReports[s.activeDocHash];
    return Boolean(report && report.riskLevel !== 'safe');
  });
  const isNarrowScreen =
    typeof window !== 'undefined' ? window.innerWidth < 768 : false;
  const useFixedOverlay = mode === 'read' && !hasVisibleSecurityBanner;
  const autoRetract =
    useFixedOverlay &&
    (preferences.autoHideTopBarInRead || isNarrowScreen) &&
    !hudVisible &&
    !moreOpen &&
    !editingPage;

  const handleToggleScratchpad = () => {
    if (!isEpub && mode === 'read') setMode('study');
    setScratchpadOpen(!scratchpadOpen);
  };

  return (
    <>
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
        className="w-full shrink-0 z-30 border-b transition-[transform,opacity] duration-200 flex items-center justify-between px-1.5 sm:px-3 md:px-4"
        {...dragProps}
        style={{
          backgroundColor: 'var(--bg-chrome)',
          borderColor: 'var(--divider-hairline)',
          color: 'var(--text-ink)',
          paddingTop: 'var(--safe-top)',
          minHeight: 'calc(50px + var(--safe-top))',
          transform: autoRetract ? 'translateY(-100%)' : 'translateY(0)',
          opacity: autoRetract ? 0 : 1,
          pointerEvents: autoRetract ? 'none' : 'auto',
          position: useFixedOverlay ? 'fixed' : 'relative',
          top: 0,
          left: 0,
          right: 0,
        }}
      >
        {/* Left: Desk Back + Desktop Sidebar Toggle + Document Tabs */}
        <div className="flex items-center gap-0.5 md:gap-1 min-w-0 shrink-0">
          <button
            type="button"
            onClick={goToDesk}
            className="folio-tactile-btn folio-hover h-10 w-10 md:h-8 md:w-auto md:px-2 flex items-center justify-center md:justify-start gap-1 text-xs font-medium folio-radius-pill cursor-pointer shrink-0"
            style={{ color: 'var(--text-ink)' }}
            title="Back to Reading Desk"
            aria-label="Back to Reading Desk"
          >
            <ArrowLeft size={18} className="md:w-[15px] md:h-[15px]" />
            <span className="hidden md:inline" style={{ color: 'var(--text-muted)' }}>
              Desk
            </span>
          </button>

          <button
            type="button"
            onClick={() => setTocOpen(!tocOpen)}
            aria-pressed={tocOpen}
            className="folio-tactile-btn folio-hover hidden md:flex h-8 w-8 items-center justify-center folio-radius-pill cursor-pointer shrink-0"
            style={{
              backgroundColor: tocOpen
                ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                : 'transparent',
              color: tocOpen ? 'var(--accent)' : 'var(--text-muted)',
            }}
            title={isEpub ? 'Table of Contents' : 'Contents & Thumbnails (Ctrl+B)'}
            aria-label={isEpub ? 'Toggle Table of Contents' : 'Toggle Thumbnails and Contents'}
          >
            <PanelLeft size={15} />
          </button>

          {openTabs.length > 1 && (
            <div className="hidden lg:flex items-center gap-0.5 ml-1 max-w-[260px] xl:max-w-[360px] overflow-x-auto no-scrollbar">
              {openTabs.map((hash) => (
                <TopBarTabItem
                  key={hash}
                  docHash={hash}
                  active={hash === activeDocHash}
                  onSelect={(h) => void openDocument(h)}
                  onClose={closeTab}
                />
              ))}
            </div>
          )}
        </div>

        {/* Center: Book/PDF Title (always visible on mobile!) + Desktop Page Counter + Bookmark */}
        <div
          className="flex items-center justify-start md:justify-center gap-1.5 min-w-0 px-1.5 md:px-2 flex-1"
          {...dragProps}
        >
          <span
            className="text-[14px] md:text-[13px] font-medium truncate min-w-0 flex-1 md:flex-initial md:max-w-[340px]"
            style={{ color: 'var(--text-ink)' }}
            {...dragProps}
          >
            {activeTitle ?? 'Untitled'}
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
                onFocus={(e) => e.currentTarget.select()}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setEditingPage(false);
                  }
                }}
                onBlur={() => setEditingPage(false)}
                className="w-20 h-7 md:h-6 px-2 text-center text-xs tabular-nums border folio-radius-pill outline-none"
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
              className="hidden md:inline-flex folio-hover px-2 py-0.5 text-xs tabular-nums whitespace-nowrap shrink-0 folio-radius-pill cursor-pointer transition-colors"
              style={{ color: 'var(--text-muted)' }}
              title={isEpub ? 'Click to jump to chapter' : 'Click to jump to page (Ctrl+G)'}
            >
              {isEpub ? 'Ch. ' : ''}
              {currentPage} / {totalVisualPages}
            </button>
          )}

          {activeDocHash && (
            <button
              type="button"
              onClick={() => toggleBookmark(activeDocHash, currentPage)}
              aria-pressed={isBookmarked}
              className="folio-tactile-btn folio-hover hidden md:flex h-7 w-7 items-center justify-center folio-radius-pill cursor-pointer"
              style={{ color: isBookmarked ? 'var(--ink-correct)' : 'var(--text-muted)' }}
              title={
                isBookmarked
                  ? 'Remove bookmark'
                  : isEpub
                    ? 'Bookmark chapter'
                    : 'Bookmark page (B)'
              }
              aria-label={isEpub ? 'Toggle chapter bookmark' : 'Toggle page bookmark'}
            >
              <Bookmark size={13.5} fill={isBookmarked ? 'currentColor' : 'none'} />
            </button>
          )}
        </div>

        {/* Right: Mobile Search + Bookmark + More / Desktop Mode Pill + Scratchpad + Search + Aa + Overflow */}
        <div className="flex items-center gap-0.5 md:gap-1 shrink-0">
          <button
            type="button"
            onClick={() => openSearch(false)}
            className="folio-tactile-btn folio-hover flex md:hidden h-10 w-10 items-center justify-center folio-radius-pill cursor-pointer"
            style={{ color: 'var(--text-ink)' }}
            aria-label="Search document"
          >
            <Search size={18} />
          </button>

          {activeDocHash && (
            <button
              type="button"
              onClick={() => toggleBookmark(activeDocHash, currentPage)}
              aria-pressed={isBookmarked}
              className="folio-tactile-btn folio-hover flex md:hidden h-10 w-10 items-center justify-center folio-radius-pill cursor-pointer"
              style={{ color: isBookmarked ? 'var(--ink-correct)' : 'var(--text-ink)' }}
              aria-label={isEpub ? 'Toggle chapter bookmark' : 'Toggle page bookmark'}
            >
              <Bookmark size={18} fill={isBookmarked ? 'currentColor' : 'none'} />
            </button>
          )}
          {!isEpub && screenshotMode && (
            <button
              type="button"
              onClick={() => setScreenshotMode(false)}
              className="folio-tactile-btn hidden md:flex h-7 px-2.5 mr-1 items-center gap-1 text-xs font-medium folio-radius-pill cursor-pointer"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--on-accent)',
              }}
              title="Cancel screenshot snip (Esc)"
            >
              <Camera size={12.5} />
              <span>Snipping</span>
              <X size={11} />
            </button>
          )}

          {!isEpub && (
            <div
              className="hidden md:flex items-center p-0.5 folio-radius-pill mr-1"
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
                    className="px-2.5 py-1 text-xs font-medium transition-colors folio-radius-pill cursor-pointer"
                    style={{
                      backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                      color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                      boxShadow: active
                        ? 'inset 0 0 0 1px color-mix(in srgb, var(--text-ink) 12%, transparent), 0 1px 2px rgba(0,0,0,0.08)'
                        : 'none',
                    }}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>
          )}

          <button
            type="button"
            onClick={handleToggleScratchpad}
            aria-pressed={scratchpadOpen}
            className="folio-tactile-btn folio-hover hidden md:flex h-8 w-8 items-center justify-center folio-radius-pill cursor-pointer"
            style={{
              backgroundColor: scratchpadOpen
                ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                : 'transparent',
              color: scratchpadOpen ? 'var(--accent)' : 'var(--text-muted)',
            }}
            title={isEpub ? 'Notes & Highlights (S)' : 'Toggle Scratchpad (S)'}
            aria-label={isEpub ? 'Toggle Notes and Highlights' : 'Open Engineering Scratchpad'}
          >
            <NotebookPen size={15} />
          </button>

          <button
            type="button"
            onClick={() => openSearch(false)}
            className="folio-tactile-btn folio-hover hidden md:flex h-8 w-8 items-center justify-center folio-radius-pill cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            title="Search document (/ or Ctrl+Shift+F)"
            aria-label="Search document"
          >
            <Search size={15} />
          </button>

          <button
            type="button"
            onClick={() => setComfortOpen(!comfortOpen)}
            aria-pressed={comfortOpen}
            className="folio-tactile-btn folio-hover hidden md:flex h-8 w-8 items-center justify-center text-xs font-semibold folio-radius-pill cursor-pointer"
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

          <div ref={moreWrapRef} className="relative">
            <button
              type="button"
              onClick={() => setMoreOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-label="Document tools and export"
              title="Tools & Export"
              className="folio-tactile-btn folio-hover h-10 w-10 md:h-8 md:w-8 flex items-center justify-center folio-radius-pill cursor-pointer"
              style={{
                backgroundColor: moreOpen ? 'var(--surface-hover)' : 'transparent',
                color: moreOpen ? 'var(--text-ink)' : 'var(--text-muted)',
              }}
            >
              <MoreHorizontal size={18} className="md:w-4 md:h-4" />
            </button>

            {moreOpen && (
              <div
                role="menu"
                aria-label="Document tools"
                className="folio-popover-enter absolute right-0 top-[calc(100%+6px)] w-56 py-1.5 border folio-radius-ui z-50 select-none"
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
                      className="folio-menu-item w-full px-3 py-2 text-xs flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="flex items-center gap-2 font-medium">
                        <Download size={14} style={{ color: 'var(--accent)' }} />
                        <span>{exporting ? 'Exporting…' : 'Export PDF…'}</span>
                      </span>
                      <span className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                        Ctrl+E
                      </span>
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
                      className="folio-menu-item w-full px-3 py-2 text-xs flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="flex items-center gap-2">
                        <Camera size={14} style={{ color: 'var(--text-muted)' }} />
                        <span>{screenshotMode ? 'Cancel Region Snip' : 'Snip Region'}</span>
                      </span>
                      <span className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                        Ctrl+Shift+X
                      </span>
                    </button>

                    {onOpenBatchOcr && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          onOpenBatchOcr();
                        }}
                        className="folio-menu-item w-full px-3 py-2 text-xs flex items-center justify-between gap-2 cursor-pointer"
                      >
                        <span className="flex items-center gap-2">
                          <ScanText size={14} style={{ color: 'var(--text-muted)' }} />
                          <span>Scan Book Text (OCR)</span>
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        handleToggleScratchpad();
                      }}
                      className="md:hidden folio-menu-item w-full px-3 py-2 text-xs flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="flex items-center gap-2">
                        <NotebookPen size={14} style={{ color: 'var(--text-muted)' }} />
                        <span>{scratchpadOpen ? 'Hide Scratchpad' : 'Open Scratchpad'}</span>
                      </span>
                    </button>

                    {activeDocHash && (
                      <div
                        className="md:hidden px-3 py-1.5 flex items-center justify-between gap-2 text-xs"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span>Zoom</span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => adjustZoom(activeDocHash, -0.15)}
                            className="folio-hover w-7 h-7 flex items-center justify-center border folio-radius-control cursor-pointer"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              backgroundColor: 'var(--bg-paper)',
                              color: 'var(--text-ink)',
                            }}
                            aria-label="Zoom out"
                          >
                            <Minus size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setZoom(activeDocHash, 1)}
                            className="folio-hover h-7 px-2 tabular-nums text-[11px] font-medium border folio-radius-control cursor-pointer"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              backgroundColor: 'var(--bg-paper)',
                              color: 'var(--text-ink)',
                            }}
                          >
                            {Math.round(currentZoom * 100)}%
                          </button>
                          <button
                            type="button"
                            onClick={() => adjustZoom(activeDocHash, 0.15)}
                            className="folio-hover w-7 h-7 flex items-center justify-center border folio-radius-control cursor-pointer"
                            style={{
                              borderColor: 'var(--border-subtle)',
                              backgroundColor: 'var(--bg-paper)',
                              color: 'var(--text-ink)',
                            }}
                            aria-label="Zoom in"
                          >
                            <Plus size={12} />
                          </button>
                        </div>
                      </div>
                    )}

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
                    setComfortOpen(!comfortOpen);
                  }}
                  className="md:hidden folio-menu-item w-full px-3 py-2 text-xs flex items-center gap-2 cursor-pointer"
                >
                  <span className="w-3.5 text-center font-semibold" style={{ color: 'var(--text-muted)' }}>
                    Aa
                  </span>
                  <span>Paper Look &amp; Comfort</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    openSearch(false);
                  }}
                  className="md:hidden folio-menu-item w-full px-3 py-2 text-xs flex items-center gap-2 cursor-pointer"
                >
                  <Search size={14} style={{ color: 'var(--text-muted)' }} />
                  <span>Search Document</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    setScreen('settings');
                  }}
                  className="folio-menu-item w-full px-3 py-2 text-xs flex items-center justify-between gap-2 cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <Settings size={14} style={{ color: 'var(--text-muted)' }} />
                    <span>Settings</span>
                  </span>
                  <span className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                    Ctrl+,
                  </span>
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
