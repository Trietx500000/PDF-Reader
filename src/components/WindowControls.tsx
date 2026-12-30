import React from 'react';
import { Minus, Square, X } from 'lucide-react';
import { usePlatform } from '@/lib/platform';
import { flushPendingSaves } from '@/store/useFolioStore';

export const WindowControls: React.FC = () => {
  const { isDesktopTauri, os } = usePlatform();
  if (!isDesktopTauri || os === 'macos') return null;

  const handleMinimize = async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().minimize();
    } catch {
      // ignore outside Tauri desktop
    }
  };

  const handleMaximize = async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().toggleMaximize();
    } catch {
      // ignore outside Tauri desktop
    }
  };

  const handleClose = async () => {
    try {
      await flushPendingSaves();
    } catch {
      // Never block window close if storage flush errors
    }
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().close();
    } catch {
      // ignore outside Tauri desktop
    }
  };

  return (
    <div
      className="flex items-center self-stretch pl-1 ml-1 -mr-3 sm:-mr-4 border-l shrink-0"
      style={{ borderColor: 'var(--divider-hairline)' }}
    >
      <button
        type="button"
        onClick={() => void handleMinimize()}
        className="w-11 h-full min-h-[34px] flex items-center justify-center folio-hover transition-colors cursor-pointer"
        style={{ color: 'var(--text-muted)' }}
        title="Minimize"
        aria-label="Minimize window"
      >
        <Minus size={13} />
      </button>
      <button
        type="button"
        onClick={() => void handleMaximize()}
        className="w-11 h-full min-h-[34px] flex items-center justify-center folio-hover transition-colors cursor-pointer"
        style={{ color: 'var(--text-muted)' }}
        title="Maximize / Restore"
        aria-label="Maximize or restore window"
      >
        <Square size={11} />
      </button>
      <button
        type="button"
        onClick={() => void handleClose()}
        className="w-11 h-full min-h-[34px] flex items-center justify-center hover:bg-[var(--status-danger)] hover:text-white transition-colors cursor-pointer"
        style={{ color: 'var(--text-muted)' }}
        title="Close"
        aria-label="Close window"
      >
        <X size={13.5} />
      </button>
    </div>
  );
};
