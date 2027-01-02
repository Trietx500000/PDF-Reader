import React from 'react';
import { BookOpen, Plus, Search, Settings } from 'lucide-react';
import { usePlatform } from '@/lib/platform';
import { WindowControls } from '@/components/WindowControls';

interface DeskHeaderProps {
  importing: boolean;
  comfortOpen: boolean;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onOpenSearch: () => void;
  onToggleComfort: () => void;
  onOpenSettings: () => void;
  onOpenPicker: () => void;
  onFilesSelected: (files: FileList | null) => void;
}

export const DeskHeader: React.FC<DeskHeaderProps> = ({
  importing,
  comfortOpen,
  fileInputRef,
  onOpenSearch,
  onToggleComfort,
  onOpenSettings,
  onOpenPicker,
  onFilesSelected,
}) => {
  const { isDesktopTauri } = usePlatform();
  const dragProps = isDesktopTauri ? { 'data-tauri-drag-region': true } : {};

  return (
    <header
      {...dragProps}
      className="w-full shrink-0 border-b"
      style={{
        borderColor: 'var(--divider-hairline)',
        paddingTop: 'var(--safe-top)',
      }}
    >
      <div
        {...dragProps}
        className="w-full max-w-6xl mx-auto px-4 sm:px-10 min-h-13 flex items-center justify-between gap-2 sm:gap-3"
      >
        <div className="flex items-center gap-2.5" {...dragProps}>
          <div
            className="w-7 h-7 flex items-center justify-center folio-radius-control"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)',
              color: 'var(--accent)',
            }}
          >
            <BookOpen size={15} strokeWidth={2} />
          </div>
          <h1
            className="folio-font-reading text-[19px] font-semibold tracking-tight leading-none"
            {...dragProps}
          >
            Folio
          </h1>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5">
          <button
            type="button"
            onClick={onOpenSearch}
            className="folio-tactile-btn folio-hover h-10 w-10 sm:h-8 sm:w-auto sm:px-3 sm:min-w-[190px] sm:bg-[color-mix(in_srgb,var(--bg-surface)_84%,transparent)] flex items-center justify-center sm:justify-between gap-2 text-xs folio-radius-pill cursor-pointer"
            style={{
              color: 'var(--text-muted)',
            }}
            title="Search across all lectures and books (/ or Ctrl+Shift+F)"
            aria-label="Search library"
          >
            <span className="flex items-center gap-2">
              <Search size={17} className="sm:w-[13.5px] sm:h-[13.5px]" />
              <span className="hidden sm:inline">Search library…</span>
            </span>
            <kbd
              className="hidden md:inline text-[11px] font-mono px-1.5 py-0.2 folio-radius-control"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--bg-desk) 88%, transparent)',
                color: 'var(--text-ink)',
              }}
            >
              /
            </kbd>
          </button>

          <button
            type="button"
            onClick={onToggleComfort}
            className="folio-tactile-btn folio-hover h-10 w-10 sm:h-8 sm:w-8 flex items-center justify-center text-sm sm:text-xs font-semibold folio-radius-pill cursor-pointer"
            style={{
              backgroundColor: comfortOpen
                ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                : 'transparent',
              color: comfortOpen ? 'var(--accent)' : 'var(--text-muted)',
            }}
            title="Paper Look & Comfort"
            aria-label="Paper Look and Comfort"
            aria-pressed={comfortOpen}
          >
            Aa
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            className="folio-tactile-btn folio-hover h-10 w-10 sm:h-8 sm:w-8 flex items-center justify-center folio-radius-pill cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            title="Settings (Ctrl+,)"
            aria-label="Settings"
          >
            <Settings size={18} className="sm:w-[15px] sm:h-[15px]" />
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.epub,application/pdf,application/epub+zip"
            multiple
            className="hidden"
            onChange={(e) => onFilesSelected(e.target.files)}
          />
          <button
            type="button"
            onClick={onOpenPicker}
            disabled={importing}
            className="hidden sm:flex folio-tactile-btn h-8 px-3.5 ml-1 items-center gap-1.5 text-xs font-semibold folio-radius-pill cursor-pointer hover:opacity-90"
            style={{
              backgroundColor: 'var(--accent)',
              color: 'var(--on-accent)',
            }}
          >
            <Plus size={14} strokeWidth={2.2} />
            <span>{importing ? 'Opening…' : 'Open'}</span>
          </button>

          <WindowControls />
        </div>
      </div>
    </header>
  );
};
