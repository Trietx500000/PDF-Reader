import React from 'react';
import type { TextBoxItem, TextFontChoice } from '@/types/folio';
import {
  resolveTextFontFamily,
  TEXT_FONT_OPTIONS,
  TEXT_FONT_SIZES,
  TEXT_INK_DOTS,
} from '@/lib/textFonts';

interface TextStyleControlsProps {
  font: TextFontChoice;
  fontSizePt: number;
  color: string;
  onChange: (patch: Partial<Pick<TextBoxItem, 'font' | 'fontSizePt' | 'color'>>) => void;
  ariaLabelPrefix?: string;
}

/**
 * Shared Font, Size, and Ink Color controls used by both TextMiniToolbar
 * and the floating EditToolbar / MobileBottomBar text style tray.
 */
export const TextStyleControls: React.FC<TextStyleControlsProps> = ({
  font,
  fontSizePt,
  color,
  onChange,
  ariaLabelPrefix = 'Text box',
}) => {
  return (
    <>
      <select
        value={font}
        onChange={(e) => onChange({ font: e.target.value as TextFontChoice })}
        className="h-6 px-1.5 text-[11px] bg-transparent border folio-radius-ui outline-none cursor-pointer max-w-[130px]"
        style={{
          borderColor: 'var(--border-subtle)',
          fontFamily: resolveTextFontFamily(font),
        }}
        title="Font family"
        aria-label={`${ariaLabelPrefix} font family`}
      >
        {(['Core', 'Academic & Form', 'Handwriting'] as const).map((group) => (
          <optgroup key={group} label={group}>
            {TEXT_FONT_OPTIONS.filter((opt) => opt.group === group).map((opt) => (
              <option key={opt.id} value={opt.id} style={{ fontFamily: opt.fontFamily }}>
                {opt.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>

      <select
        value={fontSizePt}
        onChange={(e) => onChange({ fontSizePt: Number(e.target.value) })}
        className="h-6 px-1 text-[11px] tabular-nums bg-transparent border folio-radius-ui outline-none cursor-pointer"
        style={{ borderColor: 'var(--border-subtle)' }}
        title="Font size"
        aria-label={`${ariaLabelPrefix} font size`}
      >
        {TEXT_FONT_SIZES.map((sz) => (
          <option key={sz} value={sz}>
            {sz}pt
          </option>
        ))}
      </select>

      <div
        className="w-[1px] h-4 mx-0.5 shrink-0"
        style={{ backgroundColor: 'var(--divider-hairline)' }}
      />

      <div className="flex items-center gap-1 px-0.5 shrink-0">
        {TEXT_INK_DOTS.map((dot) => {
          const active = color.toLowerCase() === dot.color.toLowerCase();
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
              aria-label={`${ariaLabelPrefix} ${dot.label} ink`}
            />
          );
        })}
      </div>
    </>
  );
};
