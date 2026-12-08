import React from 'react';
import { Minus, Square, X } from 'lucide-react';
import { usePlatform } from '@/lib/platform';
import { flushPendingSaves } from '@/store/useFolioStore';

export const WindowControls: React.FC = () => {
  const { isDesktopTauri } = usePlatform();
  if (!isDesktopTauri) return null;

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
      className="flex items-center gap-0.5 pl-2 ml-1 border-l shrink-0"
      style={{ borderColor: 'var(--divider-hairline)' }}
    >
      <button
        type="button"
        onClick={() => void handleMinimize()}
        className="w-7 h-7 flex items-center justify-center folio-radius-ui hover:bg-black/6 transition-colors cursor-pointer"
        style={{ color: 'var(--text-muted)' }}
        title="Minimize"
        aria-label="Minimize window"
      >
        <Minus size={13} />
      </button>
      <button
        type="button"
        onClick={() => void handleMaximize()}
        className="w-7 h-7 flex items-center justify-center folio-radius-ui hover:bg-black/6 transition-colors cursor-pointer"
        style={{ color: 'var(--text-muted)' }}
        title="Maximize / Restore"
        aria-label="Maximize or restore window"
      >
        <Square size={11} />
      </button>
      <button
        type="button"
        onClick={() => void handleClose()}
        className="w-7 h-7 flex items-center justify-center folio-radius-ui hover:bg-[#C84B31]/15 hover:text-[#C84B31] transition-colors cursor-pointer"
        style={{ color: 'var(--text-muted)' }}
        title="Close"
        aria-label="Close window"
      >
        <X size={13} />
      </button>
    </div>
  );
};
