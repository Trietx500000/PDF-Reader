import React from 'react';
import { Sigma, Trash2 } from 'lucide-react';
import type { TextBoxItem } from '@/types/folio';
import { TextStyleControls } from '@/components/TextStyleControls';

interface TextMiniToolbarProps {
  textBox: TextBoxItem;
  pageWidthPx?: number;
  onChange: (patch: Partial<TextBoxItem>) => void;
  onConvertToMath: () => void;
  onDelete: () => void;
}

export const TextMiniToolbar: React.FC<TextMiniToolbarProps> = ({
  textBox,
  pageWidthPx = 800,
  onChange,
  onConvertToMath,
  onDelete,
}) => {
  // Clamp horizontally inside page bounds so toolbar never clips off left or right edge
  const toolbarWidthPx = 340;
  const anchorLeftPx = textBox.x * pageWidthPx;
  const maxShiftLeft = Math.max(0, anchorLeftPx + toolbarWidthPx - (pageWidthPx - 8));
  const clampedOffsetPx = -Math.min(anchorLeftPx - 8, maxShiftLeft);
  const flipBelow = textBox.y < 0.08;

  return (
    <div
      data-text-style-control="true"
      onMouseDown={(e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (tag !== 'SELECT' && tag !== 'OPTION') e.preventDefault();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className={`absolute z-40 flex items-center gap-1 px-2 py-1 border folio-tray-shadow folio-radius-ui whitespace-nowrap ${
        flipBelow ? 'top-full mt-1.5' : '-top-10'
      }`}
      style={{
        left: `${clampedOffsetPx}px`,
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
        className="w-[1px] h-4 mx-0.5"
        style={{ backgroundColor: 'var(--divider-hairline)' }}
      />

      {/* Convert to KaTeX Math */}
      <button
        type="button"
        onClick={onConvertToMath}
        className="h-6 px-1.5 flex items-center gap-1 text-[11px] font-medium folio-radius-ui hover:bg-black/5 cursor-pointer"
        style={{ color: 'var(--accent)' }}
        title="Convert to KaTeX Math"
      >
        <Sigma size={12} />
        <span>fx</span>
      </button>

      <button
        type="button"
        onClick={onDelete}
        className="w-6 h-6 flex items-center justify-center folio-radius-ui hover:bg-black/5 cursor-pointer"
        style={{ color: 'var(--ink-coral)' }}
        title="Delete text box"
      >
        <Trash2 size={12} />
      </button>
    </div>
  );
};
