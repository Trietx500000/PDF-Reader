import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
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

const FONT_GROUPS = ['Core', 'Academic & Form', 'Handwriting'] as const;

/**
 * Shared Font, Size, and Ink Color controls used by both TextMiniToolbar
 * and the floating EditToolbar / MobileBottomBar text style tray.
 * Uses theme-matched custom menus rather than native <select> popups so contrast
 * stays crisp across all light and dark themes regardless of OS dark mode.
 */
export const TextStyleControls: React.FC<TextStyleControlsProps> = ({
  font,
  fontSizePt,
  color,
  onChange,
  ariaLabelPrefix = 'Text box',
}) => {
  const [openMenu, setOpenMenu] = useState<'font' | 'size' | null>(null);
  const [openUpward, setOpenUpward] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpenMenu(null);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [openMenu]);

  const toggleMenu = (kind: 'font' | 'size', target: HTMLElement) => {
    if (openMenu === kind) {
      setOpenMenu(null);
      return;
    }
    const rect = target.getBoundingClientRect();
    const neededHeight = kind === 'font' ? 350 : 220;
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    setOpenUpward(spaceBelow < neededHeight && spaceAbove > spaceBelow);
    setOpenMenu(kind);
  };

  const activeFontMeta =
    TEXT_FONT_OPTIONS.find((opt) => opt.id === font) ?? TEXT_FONT_OPTIONS[0];

  return (
    <div ref={containerRef} className="flex items-center gap-1.5">
      {/* Font Family Custom Popover */}
      <div className="relative">
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => toggleMenu('font', e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggleMenu('font', e.currentTarget);
            }
          }}
          className="h-6 px-1.5 flex items-center gap-1 text-[11px] border folio-radius-ui outline-none cursor-pointer max-w-[138px]"
          style={{
            backgroundColor: 'var(--bg-paper)',
            borderColor: openMenu === 'font' ? 'var(--accent)' : 'var(--border-subtle)',
            color: 'var(--text-ink)',
            fontFamily: resolveTextFontFamily(font),
          }}
          title="Font family"
          aria-label={`${ariaLabelPrefix} font family`}
          aria-haspopup="listbox"
          aria-expanded={openMenu === 'font'}
        >
          <span className="truncate">{activeFontMeta.label}</span>
          <ChevronDown
            size={11}
            className="shrink-0 opacity-70"
            style={{ color: 'var(--text-muted)' }}
          />
        </button>

        {openMenu === 'font' && (
          <div
            role="listbox"
            aria-label={`${ariaLabelPrefix} font options`}
            data-text-style-control="true"
            className={`absolute left-0 z-50 w-48 max-h-[min(340px,55vh)] overflow-y-auto py-1 border folio-radius-ui ${
              openUpward ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
            }`}
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
              boxShadow: 'var(--shadow-float)',
            }}
          >
            {FONT_GROUPS.map((group, groupIdx) => (
              <div
                key={group}
                className={groupIdx > 0 ? 'mt-1 pt-1 border-t' : ''}
                style={{ borderColor: 'var(--divider-hairline)' }}
              >
                <div
                  className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {group}
                </div>
                {TEXT_FONT_OPTIONS.filter((opt) => opt.group === group).map((opt) => {
                  const selected = opt.id === font;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        onChange({ font: opt.id });
                        setOpenMenu(null);
                      }}
                      className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left text-xs cursor-pointer transition-colors folio-menu-item"
                      style={{
                        fontFamily: opt.fontFamily,
                        color: 'var(--text-ink)',
                        backgroundColor: selected
                          ? 'color-mix(in srgb, var(--accent) 18%, var(--bg-paper))'
                          : 'transparent',
                      }}
                    >
                      <span className="truncate">{opt.label}</span>
                      {selected && (
                        <Check
                          size={12}
                          className="shrink-0"
                          style={{ color: 'var(--accent)' }}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Font Size Custom Popover */}
      <div className="relative">
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => toggleMenu('size', e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggleMenu('size', e.currentTarget);
            }
          }}
          className="h-6 px-1.5 flex items-center gap-1 text-[11px] tabular-nums border folio-radius-ui outline-none cursor-pointer"
          style={{
            backgroundColor: 'var(--bg-paper)',
            borderColor: openMenu === 'size' ? 'var(--accent)' : 'var(--border-subtle)',
            color: 'var(--text-ink)',
          }}
          title="Font size"
          aria-label={`${ariaLabelPrefix} font size`}
          aria-haspopup="listbox"
          aria-expanded={openMenu === 'size'}
        >
          <span>{fontSizePt}pt</span>
          <ChevronDown
            size={10}
            className="shrink-0 opacity-70"
            style={{ color: 'var(--text-muted)' }}
          />
        </button>

        {openMenu === 'size' && (
          <div
            role="listbox"
            aria-label={`${ariaLabelPrefix} font size options`}
            data-text-style-control="true"
            className={`absolute left-0 z-50 w-20 max-h-52 overflow-y-auto py-1 border folio-radius-ui ${
              openUpward ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
            }`}
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
              boxShadow: 'var(--shadow-float)',
            }}
          >
            {TEXT_FONT_SIZES.map((sz) => {
              const selected = sz === fontSizePt;
              return (
                <button
                  key={sz}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    onChange({ fontSizePt: sz });
                    setOpenMenu(null);
                  }}
                  className="w-full px-2.5 py-1 flex items-center justify-between text-left text-xs tabular-nums cursor-pointer transition-colors folio-menu-item"
                  style={{
                    color: 'var(--text-ink)',
                    backgroundColor: selected
                      ? 'color-mix(in srgb, var(--accent) 18%, var(--bg-paper))'
                      : 'transparent',
                  }}
                >
                  <span>{sz}pt</span>
                  {selected && (
                    <Check size={11} style={{ color: 'var(--accent)' }} />
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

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
                borderColor: active ? 'var(--accent)' : 'color-mix(in srgb, var(--text-ink) 28%, transparent)',
                transform: active ? 'scale(1.18)' : 'scale(1)',
              }}
              title={dot.label}
              aria-label={`${ariaLabelPrefix} ${dot.label} ink`}
            />
          );
        })}
      </div>
    </div>
  );
};
