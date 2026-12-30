import React, { useState } from 'react';
import { Check, Copy, Search, StickyNote, X } from 'lucide-react';
import { useFolioStore } from '@/store/useFolioStore';

interface SelectionPopoverProps {
  x: number;
  y: number;
  selectedText: string;
  onHighlight: (color: 'amber' | 'coral') => void;
  onAddNote: () => void;
  onClose: () => void;
}

export const SelectionPopover: React.FC<SelectionPopoverProps> = ({
  x,
  y,
  selectedText,
  onHighlight,
  onAddNote,
  onClose,
}) => {
  const openSearch = useFolioStore((s) => s.openSearch);
  const showToast = useFolioStore((s) => s.showToast);
  const [copied, setCopied] = useState(false);

  const clampedX =
    typeof window !== 'undefined'
      ? Math.max(150, Math.min(x, window.innerWidth - 150))
      : x;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(selectedText);
      setCopied(true);
      showToast('Copied selected text');
      setTimeout(() => onClose(), 220);
    } catch {
      showToast('Clipboard access unavailable');
    }
  };

  const handleSearchInDoc = () => {
    const q = selectedText.trim().slice(0, 80);
    openSearch(false, q);
    onClose();
  };

  return (
    <div
      className="fixed z-50 -translate-x-1/2 -translate-y-full pb-2"
      style={{ left: clampedX, top: Math.max(58, y) }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div
        role="toolbar"
        aria-label="Selection actions"
        className="flex items-center gap-0.5 p-1 border folio-tray-shadow folio-radius-control"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        <button
          type="button"
          onClick={() => onHighlight('amber')}
          className="folio-hover w-7 h-7 flex items-center justify-center folio-radius-control cursor-pointer"
          title="Amber Highlight"
          aria-label="Highlight in amber"
        >
          <span
            className="w-3.5 h-3.5 rounded-full border"
            style={{
              backgroundColor: '#F3C86A',
              borderColor: 'color-mix(in srgb, var(--text-ink) 20%, transparent)',
            }}
          />
        </button>

        <button
          type="button"
          onClick={() => onHighlight('coral')}
          className="folio-hover w-7 h-7 flex items-center justify-center folio-radius-control cursor-pointer"
          title="Coral Highlight"
          aria-label="Highlight in coral"
        >
          <span
            className="w-3.5 h-3.5 rounded-full border"
            style={{
              backgroundColor: '#E07A5F',
              borderColor: 'color-mix(in srgb, var(--text-ink) 20%, transparent)',
            }}
          />
        </button>

        <div
          className="w-[1px] h-4 mx-0.5"
          style={{ backgroundColor: 'var(--divider-hairline)' }}
        />

        <button
          type="button"
          onClick={() => void handleCopy()}
          className="folio-hover h-7 px-2 flex items-center gap-1 text-xs font-medium folio-radius-control cursor-pointer"
          title="Copy selected text"
        >
          {copied ? (
            <Check size={13} style={{ color: 'var(--status-success)' }} />
          ) : (
            <Copy size={13} />
          )}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>

        <button
          type="button"
          onClick={onAddNote}
          className="folio-hover h-7 px-2 flex items-center gap-1 text-xs folio-radius-control cursor-pointer"
          title="Add margin note"
        >
          <StickyNote size={13} />
          <span>Note</span>
        </button>

        <button
          type="button"
          onClick={handleSearchInDoc}
          className="folio-hover h-7 px-2 flex items-center gap-1 text-xs folio-radius-control cursor-pointer"
          title="Search this phrase in document"
        >
          <Search size={13} />
          <span>Find</span>
        </button>

        <button
          type="button"
          onClick={onClose}
          className="folio-hover w-7 h-7 flex items-center justify-center folio-radius-control cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
          aria-label="Dismiss selection toolbar"
        >
          <X size={12.5} />
        </button>
      </div>
    </div>
  );
};
