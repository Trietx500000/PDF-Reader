import React from 'react';
import { Pencil, Sigma, Trash2 } from 'lucide-react';
import type { TextBoxItem } from '@/types/folio';
import { TextStyleControls } from '@/components/TextStyleControls';

interface TextMiniToolbarProps {
  textBox: TextBoxItem;
  pageWidthPx?: number;
  onChange: (patch: Partial<TextBoxItem>) => void;
  onEdit?: () => void;
  onConvertToMath: () => void;
  onDelete: () => void;
}

export const TextMiniToolbar: React.FC<TextMiniToolbarProps> = ({
  textBox,
  pageWidthPx = 800,
  onChange,
  onEdit,
  onConvertToMath,
  onDelete,
}) => {
  const maxWidth = Math.max(220, pageWidthPx - 16);
  const estToolbarW = Math.min(360, maxWidth);
  const anchorLeftPx = textBox.x * pageWidthPx;
  const maxShiftLeft = Math.max(0, anchorLeftPx + estToolbarW - (pageWidthPx - 8));
  const clampedOffsetPx = -Math.min(Math.max(0, anchorLeftPx - 8), maxShiftLeft);
  const flipBelow = textBox.y < 0.09;

  return (
    <div
      data-text-style-control="true"
      onMouseDown={(e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (tag !== 'SELECT' && tag !== 'OPTION') e.preventDefault();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className={`absolute z-40 flex items-center gap-1 px-2 py-1 border folio-tray-shadow folio-radius-control overflow-x-auto no-scrollbar ${
        flipBelow ? 'top-full mt-2' : '-top-11'
      }`}
      style={{
        left: `${clampedOffsetPx}px`,
        maxWidth: `${maxWidth}px`,
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-ink)',
      }}
    >
      <TextStyleControls
        font={textBox.font}
        fontSizePt={textBox.fontSizePt}
        color={textBox.color}
        onChange={onChange}
        ariaLabelPrefix="Text box"
      />

      <div
        className="w-[1px] h-4 mx-0.5 shrink-0"
        style={{ backgroundColor: 'var(--divider-hairline)' }}
      />

      {onEdit && (
        <button
          type="button"
          onClick={onEdit}
          aria-label="Edit text"
          className="folio-hover h-7 w-7 flex items-center justify-center folio-radius-control cursor-pointer shrink-0"
          style={{ color: 'var(--text-muted)' }}
          title="Edit text"
        >
          <Pencil size={12.5} />
        </button>
      )}

      <button
        type="button"
        onClick={onConvertToMath}
        aria-label="Convert text to math formula"
        className="folio-hover h-7 px-1.5 flex items-center gap-1 text-xs font-medium folio-radius-control cursor-pointer shrink-0"
        style={{ color: 'var(--accent)' }}
        title="Convert to KaTeX Math"
      >
        <Sigma size={12.5} />
        <span>fx</span>
      </button>

      <button
        type="button"
        onClick={onDelete}
        aria-label="Delete text box"
        className="folio-hover h-7 w-7 flex items-center justify-center folio-radius-control cursor-pointer shrink-0"
        style={{ color: 'var(--status-danger)' }}
        title="Delete text box"
      >
        <Trash2 size={13} />
      </button>
    </div>
  );
};
