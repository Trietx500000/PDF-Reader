import React from 'react';
import { Sigma, Trash2 } from 'lucide-react';
import type { TextBoxItem, TextFontChoice } from '@/types/folio';

interface TextMiniToolbarProps {
  textBox: TextBoxItem;
  pageWidthPx?: number;
  onChange: (patch: Partial<TextBoxItem>) => void;
  onConvertToMath: () => void;
  onDelete: () => void;
}

const INK_DOTS: { label: string; color: string }[] = [
  { label: 'Charcoal', color: '#1E1D1A' },
  { label: 'Homework Blue', color: '#1E3A8A' },
  { label: 'Coral', color: '#C84B31' },
];

export const TextMiniToolbar: React.FC<TextMiniToolbarProps> = ({
  textBox,
  pageWidthPx = 800,
  onChange,
  onConvertToMath,
  onDelete,
}) => {
  // Clamp horizontally inside page bounds so toolbar never clips off left or right edge
  const toolbarWidthPx = 290;
  const anchorLeftPx = textBox.x * pageWidthPx;
  const maxShiftLeft = Math.max(0, anchorLeftPx + toolbarWidthPx - (pageWidthPx - 8));
  const clampedOffsetPx = -Math.min(anchorLeftPx - 8, maxShiftLeft);
  const flipBelow = textBox.y < 0.08;

  return (
    <div
      onMouseDown={(e) => e.preventDefault()}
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
      {/* Font Selector */}
      <select
        value={textBox.font}
        onChange={(e) => onChange({ font: e.target.value as TextFontChoice })}
        className="h-6 px-1 text-[11px] bg-transparent border folio-radius-ui outline-none cursor-pointer"
        style={{ borderColor: 'var(--border-subtle)' }}
        title="Font family"
      >
        <option value="sans">Sans</option>
        <option value="mono">Mono</option>
        <option value="serif">Serif</option>
      </select>

      {/* Size 10pt - 24pt */}
      <select
        value={textBox.fontSizePt}
        onChange={(e) => onChange({ fontSizePt: Number(e.target.value) })}
        className="h-6 px-1 text-[11px] tabular-nums bg-transparent border folio-radius-ui outline-none cursor-pointer"
        style={{ borderColor: 'var(--border-subtle)' }}
        title="Font size"
      >
        {[10, 11, 12, 14, 16, 18, 20, 24].map((sz) => (
          <option key={sz} value={sz}>
            {sz}pt
          </option>
        ))}
      </select>

      <div
        className="w-[1px] h-4 mx-0.5"
        style={{ backgroundColor: 'var(--divider-hairline)' }}
      />

      {/* Ink Dots */}
      <div className="flex items-center gap-1 px-0.5">
        {INK_DOTS.map((dot) => {
          const active = textBox.color.toLowerCase() === dot.color.toLowerCase();
          return (
            <button
              key={dot.color}
              type="button"
              onClick={() => onChange({ color: dot.color })}
              className="w-4 h-4 rounded-full border cursor-pointer transition-transform"
              style={{
                backgroundColor: dot.color,
                borderColor: active ? 'var(--accent)' : 'rgba(0,0,0,0.2)',
                transform: active ? 'scale(1.18)' : 'scale(1)',
              }}
              title={dot.label}
            />
          );
        })}
      </div>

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
