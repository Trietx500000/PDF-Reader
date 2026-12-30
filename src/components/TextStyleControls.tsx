import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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

export const TextStyleControls: React.FC<TextStyleControlsProps> = ({
  font,
  fontSizePt,
  color,
  onChange,
  ariaLabelPrefix = 'Text box',
}) => {
  const [openMenu, setOpenMenu] = useState<'font' | 'size' | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; openUp: boolean }>({
    left: 0,
    top: 0,
    openUp: false,
  });
  const [activeIdx, setActiveIdx] = useState<number>(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const fontBtnRef = useRef<HTMLButtonElement>(null);
  const sizeBtnRef = useRef<HTMLButtonElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current?.contains(target) ||
        portalRef.current?.contains(target)
      ) {
        return;
      }
      setOpenMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpenMenu(null);
        return;
      }
      const list = openMenu === 'font' ? TEXT_FONT_OPTIONS : TEXT_FONT_SIZES;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((i) => (i + 1) % list.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((i) => (i - 1 + list.length) % list.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (openMenu === 'font') {
          const opt = TEXT_FONT_OPTIONS[activeIdx];
          if (opt) onChange({ font: opt.id });
        } else {
          const sz = TEXT_FONT_SIZES[activeIdx];
          if (sz !== undefined) onChange({ fontSizePt: sz });
        }
        setOpenMenu(null);
      }
    };
    const onScrollOrResize = () => setOpenMenu(null);

    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [openMenu, activeIdx, onChange]);

  const toggleMenu = (kind: 'font' | 'size', target: HTMLElement) => {
    if (openMenu === kind) {
      setOpenMenu(null);
      return;
    }
    const rect = target.getBoundingClientRect();
    const menuW = kind === 'font' ? 200 : 88;
    const neededH = kind === 'font' ? 320 : 210;
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < neededH && rect.top > spaceBelow;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuW - 8));
    const top = openUp ? Math.max(8, rect.top - 6) : Math.min(window.innerHeight - 16, rect.bottom + 6);

    setMenuPos({ left, top, openUp });
    setActiveIdx(
      kind === 'font'
        ? Math.max(0, TEXT_FONT_OPTIONS.findIndex((o) => o.id === font))
        : Math.max(0, (TEXT_FONT_SIZES as readonly number[]).indexOf(fontSizePt))
    );
    setOpenMenu(kind);
  };

  const activeFontMeta =
    TEXT_FONT_OPTIONS.find((opt) => opt.id === font) ?? TEXT_FONT_OPTIONS[0];

  const portalContent =
    openMenu && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={portalRef}
            role="listbox"
            aria-label={
              openMenu === 'font'
                ? `${ariaLabelPrefix} font options`
                : `${ariaLabelPrefix} font size options`
            }
            data-text-style-control="true"
            onMouseDown={(e) => e.preventDefault()}
            onPointerDown={(e) => e.stopPropagation()}
            className="fixed z-[120] overflow-y-auto py-1 border folio-radius-ui"
            style={{
              left: `${menuPos.left}px`,
              top: menuPos.openUp ? undefined : `${menuPos.top}px`,
              bottom: menuPos.openUp ? `${window.innerHeight - menuPos.top}px` : undefined,
              width: openMenu === 'font' ? '200px' : '88px',
              maxHeight: openMenu === 'font' ? 'min(340px, 55vh)' : '216px',
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
              boxShadow: 'var(--shadow-float)',
            }}
          >
            {openMenu === 'font'
              ? FONT_GROUPS.map((group, groupIdx) => (
                  <div
                    key={group}
                    className={groupIdx > 0 ? 'mt-1 pt-1 border-t' : ''}
                    style={{ borderColor: 'var(--divider-hairline)' }}
                  >
                    <div
                      className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {group}
                    </div>
                    {TEXT_FONT_OPTIONS.filter((opt) => opt.group === group).map((opt) => {
                      const flatIdx = TEXT_FONT_OPTIONS.findIndex((o) => o.id === opt.id);
                      const selected = opt.id === font;
                      const focused = flatIdx === activeIdx;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onMouseEnter={() => setActiveIdx(flatIdx)}
                          onClick={() => {
                            onChange({ font: opt.id });
                            setOpenMenu(null);
                          }}
                          className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left text-[13px] cursor-pointer transition-colors folio-menu-item"
                          style={{
                            fontFamily: opt.fontFamily,
                            color: 'var(--text-ink)',
                            backgroundColor: selected
                              ? 'color-mix(in srgb, var(--accent) 16%, var(--bg-paper))'
                              : focused
                                ? 'var(--surface-hover)'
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
                ))
              : TEXT_FONT_SIZES.map((sz, idx) => {
                  const selected = sz === fontSizePt;
                  const focused = idx === activeIdx;
                  return (
                    <button
                      key={sz}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => {
                        onChange({ fontSizePt: sz });
                        setOpenMenu(null);
                      }}
                      className="w-full px-2.5 py-1.5 flex items-center justify-between text-left text-xs tabular-nums cursor-pointer transition-colors folio-menu-item"
                      style={{
                        color: 'var(--text-ink)',
                        backgroundColor: selected
                          ? 'color-mix(in srgb, var(--accent) 16%, var(--bg-paper))'
                          : focused
                            ? 'var(--surface-hover)'
                            : 'transparent',
                      }}
                    >
                      <span>{sz}pt</span>
                      {selected && <Check size={11} style={{ color: 'var(--accent)' }} />}
                    </button>
                  );
                })}
          </div>,
          document.body
        )
      : null;

  return (
    <div ref={containerRef} className="flex items-center gap-1.5">
      <button
        ref={fontBtnRef}
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => toggleMenu('font', e.currentTarget)}
        onKeyDown={(e) => {
          if (!openMenu && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            toggleMenu('font', e.currentTarget);
          }
        }}
        className="h-7 px-2 flex items-center gap-1 text-xs border folio-radius-control outline-none cursor-pointer max-w-[138px]"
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

      <button
        ref={sizeBtnRef}
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => toggleMenu('size', e.currentTarget)}
        onKeyDown={(e) => {
          if (!openMenu && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            toggleMenu('size', e.currentTarget);
          }
        }}
        className="h-7 px-2 flex items-center gap-1 text-xs tabular-nums border folio-radius-control outline-none cursor-pointer"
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

      <div
        className="w-[1px] h-4 mx-0.5 shrink-0"
        style={{ backgroundColor: 'var(--divider-hairline)' }}
      />

      {/* WCAG 2.5.8 24x24px minimum ink swatch buttons */}
      <div className="flex items-center gap-0.5 shrink-0">
        {TEXT_INK_DOTS.map((dot) => {
          const active = color.toLowerCase() === dot.color.toLowerCase();
          return (
            <button
              key={dot.color}
              type="button"
              aria-pressed={active}
              onClick={() => onChange({ color: dot.color })}
              className="w-6 h-6 flex items-center justify-center folio-radius-pill folio-hover cursor-pointer"
              title={dot.label}
              aria-label={`${ariaLabelPrefix} ${dot.label} ink`}
            >
              <span
                className="w-4 h-4 rounded-full flex items-center justify-center border"
                style={{
                  backgroundColor: dot.color,
                  borderColor: active
                    ? 'var(--accent)'
                    : 'color-mix(in srgb, var(--text-ink) 28%, transparent)',
                  boxShadow: active ? '0 0 0 1.5px var(--accent)' : 'none',
                }}
              >
                {active && (
                  <Check size={9} strokeWidth={3} style={{ color: '#FCFBF8' }} />
                )}
              </span>
            </button>
          );
        })}
      </div>

      {portalContent}
    </div>
  );
};
