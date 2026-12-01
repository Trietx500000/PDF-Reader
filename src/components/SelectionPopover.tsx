import React, { useState } from 'react';
import { BookOpenCheck, StickyNote, X } from 'lucide-react';

interface SelectionPopoverProps {
  x: number;
  y: number;
  selectedText: string;
  onHighlight: (color: 'amber' | 'coral') => void;
  onAddNote: () => void;
  onClose: () => void;
}

const MINI_GLOSSARY: Record<string, string> = {
  eigenvalue: 'A scalar λ such that Av = λv for some nonzero eigenvector v.',
  eigenvalues: 'Scalars λ satisfying det(A − λI) = 0 for a square matrix A.',
  recurrence: 'An equation defining a sequence or value recursively in terms of smaller subproblems.',
  typography: 'The art and technique of arranging type to make written language legible and calm.',
  substructure: 'Property where an optimal solution contains optimal solutions to its subproblems.',
  washi: 'Traditional Japanese handmade paper prized for warm fibers and durability.',
  marginalia: 'Notes, underlines, and reflections written in the margins of a book or manuscript.',
};

export const SelectionPopover: React.FC<SelectionPopoverProps> = ({
  x,
  y,
  selectedText,
  onHighlight,
  onAddNote,
  onClose,
}) => {
  const [lookupResult, setLookupResult] = useState<string | null>(null);

  const handleLookup = () => {
    const firstWord = selectedText
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    const match = MINI_GLOSSARY[firstWord];
    if (match) {
      setLookupResult(match);
    } else {
      setLookupResult(
        `"${selectedText.slice(0, 64)}${selectedText.length > 64 ? '…' : ''}" — ${selectedText.trim().split(/\s+/).length} words selected in document.`
      );
    }
  };

  return (
    <div
      className="fixed z-50 -translate-x-1/2 -translate-y-full pb-2"
      style={{ left: x, top: Math.max(54, y) }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div
        className="flex flex-col gap-1.5 p-1.5 border folio-tray-shadow folio-radius-ui"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onHighlight('amber')}
            className="w-7 h-7 flex items-center justify-center folio-radius-ui hover:bg-black/5 cursor-pointer"
            title="Amber Highlight"
            aria-label="Amber Highlight"
          >
            <span
              className="w-3.5 h-3.5 rounded-full border border-black/15"
              style={{ backgroundColor: '#F3C86A' }}
            />
          </button>

          <button
            type="button"
            onClick={() => onHighlight('coral')}
            className="w-7 h-7 flex items-center justify-center folio-radius-ui hover:bg-black/5 cursor-pointer"
            title="Coral Highlight"
            aria-label="Coral Highlight"
          >
            <span
              className="w-3.5 h-3.5 rounded-full border border-black/15"
              style={{ backgroundColor: '#E07A5F' }}
            />
          </button>

          <div
            className="w-[1px] h-4 mx-0.5"
            style={{ backgroundColor: 'var(--divider-hairline)' }}
          />

          <button
            type="button"
            onClick={onAddNote}
            className="h-7 px-2 flex items-center gap-1 text-xs folio-radius-ui hover:bg-black/5 cursor-pointer"
            title="Add margin note"
          >
            <StickyNote size={13} />
            <span>Note</span>
          </button>

          <button
            type="button"
            onClick={handleLookup}
            className="h-7 px-2 flex items-center gap-1 text-xs folio-radius-ui hover:bg-black/5 cursor-pointer"
            title="Look up / Define"
          >
            <BookOpenCheck size={13} />
            <span>Look Up</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="w-6 h-7 flex items-center justify-center folio-radius-ui opacity-60 hover:opacity-100 cursor-pointer"
            aria-label="Dismiss"
          >
            <X size={12} />
          </button>
        </div>

        {lookupResult && (
          <div
            className="max-w-[280px] px-2.5 py-2 text-[11px] leading-relaxed border-t"
            style={{
              borderColor: 'var(--divider-hairline)',
              color: 'var(--text-muted)',
            }}
          >
            {lookupResult}
          </div>
        )}
      </div>
    </div>
  );
};
