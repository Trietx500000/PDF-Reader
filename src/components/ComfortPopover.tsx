import React from 'react';
import { ArrowRight, BookOpen, Columns2, Eye, ScrollText, X } from 'lucide-react';
import type {
  EpubFontFamilyId,
  EpubTextAlign,
  OpticalFilterId,
  ReadViewLayout,
  ThemeId,
} from '@/types/folio';
import { resolveEffectiveOpticalFilter } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';

const EPUB_TYPEFACES: { id: EpubFontFamilyId; label: string; sample: string }[] = [
  { id: 'literary', label: 'Literary', sample: "'Literata', Georgia, serif" },
  { id: 'humanist', label: 'Humanist', sample: "'IBM Plex Sans', system-ui, sans-serif" },
  { id: 'classic', label: 'Classic', sample: "'EB Garamond', Georgia, serif" },
  {
    id: 'accessible',
    label: 'Accessible',
    sample: "'Atkinson Hyperlegible', Verdana, sans-serif",
  },
  { id: 'mono', label: 'Mono', sample: "'JetBrains Mono', ui-monospace, monospace" },
];

const EPUB_MEASURES: { ch: number; label: string }[] = [
  { ch: 54, label: 'Narrow' },
  { ch: 66, label: 'Classic' },
  { ch: 78, label: 'Wide' },
];

const PAPER_LOOKS: {
  id: OpticalFilterId;
  syncedThemeId: ThemeId;
  label: string;
  bg: string;
  line: string;
  ink: string;
}[] = [
  {
    id: 'original',
    syncedThemeId: 'swiss-grid',
    label: 'Original',
    bg: '#FFFFFF',
    line: '#D4D4D8',
    ink: '#18181B',
  },
  {
    id: 'warm',
    syncedThemeId: 'warm-washi',
    label: 'Warm Paper',
    bg: '#F6F1E3',
    line: '#D6CEBA',
    ink: '#26241E',
  },
  {
    id: 'grayscale',
    syncedThemeId: 'kindle-eink',
    label: 'Grayscale',
    bg: '#E3E5E2',
    line: '#B9BCB8',
    ink: '#181918',
  },
  {
    id: 'smartDark',
    syncedThemeId: 'kyoto-moss',
    label: 'Smart Dark',
    bg: '#161A18',
    line: '#2E3631',
    ink: '#D8DFD9',
  },
];

export const ComfortPopover: React.FC = () => {
  const comfortOpen = useFolioStore((s) => s.comfortOpen);
  if (!comfortOpen) return null;
  return <ComfortPopoverInner />;
};

const ComfortPopoverInner: React.FC = () => {
  const setComfortOpen = useFolioStore((s) => s.setComfortOpen);
  const setAppearanceStudioOpen = useFolioStore((s) => s.setAppearanceStudioOpen);
  const preferences = useFolioStore((s) => s.preferences);
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const lastDarkThemeId = useFolioStore((s) => s.lastDarkThemeId);
  const lastLightThemeId = useFolioStore((s) => s.lastLightThemeId);
  const mode = useFolioStore((s) => s.mode);
  const screen = useFolioStore((s) => s.screen);
  const activeFormat = useFolioStore((s) =>
    s.activeDocHash ? s.library.find((d) => d.docHash === s.activeDocHash)?.format : undefined
  );

  const isEpubReader = screen === 'reader' && activeFormat === 'epub';
  const effectiveFilter = resolveEffectiveOpticalFilter(preferences);

  const selectPaperLook = (look: (typeof PAPER_LOOKS)[number]) => {
    updatePreference('cleanScans', false);
    if (preferences.syncPageToTheme) {
      if (look.id === 'smartDark') {
        updatePreference('themeId', lastDarkThemeId);
      } else if (look.id === 'warm') {
        updatePreference('themeId', lastLightThemeId);
      } else {
        updatePreference('themeId', look.syncedThemeId);
      }
    } else {
      updatePreference('opticalFilter', look.id);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end md:items-start md:justify-end md:pt-12 md:pr-4 pointer-events-auto"
      onClick={() => setComfortOpen(false)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full md:w-[330px] max-h-[85dvh] overflow-y-auto p-4 pb-[calc(1.25rem+var(--safe-bottom))] md:pb-4 border-t md:border rounded-t-[20px] md:folio-radius-ui"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
          boxShadow: 'var(--shadow-float)',
        }}
      >
        <div className="md:hidden flex justify-center -mt-1.5 mb-2.5" aria-hidden="true">
          <span
            className="w-9 h-1 rounded-full"
            style={{ backgroundColor: 'var(--border-subtle)' }}
          />
        </div>
        <div className="flex items-center justify-between mb-3">
          <span className="text-sm md:text-xs font-semibold tracking-tight">Paper Look &amp; Comfort</span>
          <button
            type="button"
            onClick={() => setComfortOpen(false)}
            className="folio-hover w-9 h-9 md:w-6 md:h-6 flex items-center justify-center folio-radius-pill cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Close Paper Look popover"
          >
            <X size={16} className="md:w-3.5 md:h-3.5" />
          </button>
        </div>

        {/* Paper Look miniature visual page previews */}
        <p className="text-[11px] font-medium mb-2" style={{ color: 'var(--text-muted)' }}>
          Paper Look
        </p>
        <div className="grid grid-cols-4 gap-2 mb-4">
          {PAPER_LOOKS.map((look) => {
            const active = !preferences.cleanScans && effectiveFilter === look.id;

            return (
              <button
                key={look.id}
                type="button"
                onClick={() => selectPaperLook(look)}
                className="flex flex-col items-center gap-1.5 cursor-pointer"
              >
                <div
                  className="w-full h-12 p-1.5 border flex flex-col justify-between folio-radius-paper transition-all"
                  style={{
                    backgroundColor: look.bg,
                    borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                    boxShadow: active ? '0 0 0 1px var(--accent)' : 'none',
                  }}
                >
                  <div className="w-3/4 h-[2px]" style={{ backgroundColor: look.ink }} />
                  <div className="w-full h-[1.5px]" style={{ backgroundColor: look.line }} />
                  <div className="w-4/5 h-[1.5px]" style={{ backgroundColor: look.line }} />
                  <div className="w-2/3 h-[1.5px]" style={{ backgroundColor: look.line }} />
                </div>
                <span
                  className="text-[11px]"
                  style={{
                    color: active ? 'var(--accent)' : 'var(--text-muted)',
                    fontWeight: active ? 600 : 400,
                  }}
                >
                  {look.label}
                </span>
              </button>
            );
          })}
        </div>

        {/* Warmth Slider */}
        <div className="mb-4">
          <div className="flex items-center justify-between text-xs mb-1">
            <span>Warmth</span>
            <span className="tabular-nums text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {preferences.warmth}%
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            value={preferences.warmth}
            onChange={(e) => updatePreference('warmth', Number(e.target.value))}
            className="w-full accent-[var(--accent)] cursor-pointer"
          />
        </div>

        {/* Plain-Language Switches */}
        <div
          className="space-y-2.5 pt-3 border-t"
          style={{ borderColor: 'var(--divider-hairline)' }}
        >
          <ToggleRow
            label="Sync page to theme"
            checked={preferences.syncPageToTheme}
            onChange={(v) => updatePreference('syncPageToTheme', v)}
          />
          {!isEpubReader && (
            <>
              <ToggleRow
                label="Clean up messy scans"
                checked={preferences.cleanScans}
                onChange={(v) => updatePreference('cleanScans', v)}
              />
              {preferences.cleanScans && (
                <div className="pl-2 pb-1">
                  <div
                    className="flex justify-between text-[11px] mb-1"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span>Cleanup threshold</span>
                    <span className="tabular-nums">{preferences.scanThreshold}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={preferences.scanThreshold}
                    onChange={(e) => updatePreference('scanThreshold', Number(e.target.value))}
                    className="w-full accent-[var(--accent)]"
                  />
                </div>
              )}
            </>
          )}
          <ToggleRow
            label="Warm up at night"
            checked={preferences.warmAtNight}
            onChange={(v) => updatePreference('warmAtNight', v)}
          />
          {!isEpubReader && (
            <ToggleRow
              label="Finger scrolls, pen writes"
              checked={preferences.stylusOnly}
              onChange={(v) => updatePreference('stylusOnly', v)}
            />
          )}
          <ToggleRow
            label="E-Ink high-contrast mode"
            checked={preferences.themeId === 'kindle-eink'}
            onChange={(v) =>
              updatePreference('themeId', v ? 'kindle-eink' : lastLightThemeId)
            }
          />
        </div>

        {/* EPUB Typography & Accessibility Controls */}
        {isEpubReader && (
          <div
            className="mt-3 pt-3 border-t space-y-3"
            style={{ borderColor: 'var(--divider-hairline)' }}
          >
            <div>
              <p
                className="text-[11px] font-medium mb-1.5"
                style={{ color: 'var(--text-muted)' }}
              >
                Typeface
              </p>
              <div className="grid grid-cols-5 gap-1">
                {EPUB_TYPEFACES.map((f) => {
                  const active = preferences.epubFontFamily === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => updatePreference('epubFontFamily', f.id)}
                      className="h-11 px-1 flex flex-col items-center justify-center border folio-radius-ui cursor-pointer transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                        borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                        color: active ? 'var(--accent)' : 'var(--text-ink)',
                      }}
                      title={f.label}
                    >
                      <span className="text-sm leading-none" style={{ fontFamily: f.sample }}>
                        Ag
                      </span>
                      <span className="text-[9.5px] mt-1 opacity-80 truncate max-w-full">
                        {f.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span>Font size</span>
                <span className="tabular-nums text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {preferences.epubFontSizePx}px
                </span>
              </div>
              <input
                type="range"
                min={14}
                max={28}
                step={1}
                value={preferences.epubFontSizePx}
                onChange={(e) => updatePreference('epubFontSizePx', Number(e.target.value))}
                className="w-full accent-[var(--accent)] cursor-pointer"
                aria-label="EPUB font size"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span>Line spacing</span>
                <span className="tabular-nums text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {preferences.epubLineHeight.toFixed(2)}
                </span>
              </div>
              <input
                type="range"
                min={1.4}
                max={2.2}
                step={0.05}
                value={preferences.epubLineHeight}
                onChange={(e) => updatePreference('epubLineHeight', Number(e.target.value))}
                className="w-full accent-[var(--accent)] cursor-pointer"
                aria-label="EPUB line spacing"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <p
                  className="text-[11px] font-medium mb-1"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Line width
                </p>
                <div
                  className="grid grid-cols-3 gap-0.5 p-0.5 border folio-radius-ui"
                  style={{
                    backgroundColor: 'var(--bg-desk)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {EPUB_MEASURES.map((m) => {
                    const active = preferences.epubMeasureCh === m.ch;
                    return (
                      <button
                        key={m.ch}
                        type="button"
                        onClick={() => updatePreference('epubMeasureCh', m.ch)}
                        className="h-6 text-[10px] font-medium folio-radius-ui cursor-pointer"
                        style={{
                          backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                          color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                        }}
                      >
                        {m.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <p
                  className="text-[11px] font-medium mb-1"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Alignment
                </p>
                <div
                  className="grid grid-cols-2 gap-0.5 p-0.5 border folio-radius-ui"
                  style={{
                    backgroundColor: 'var(--bg-desk)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {(
                    [
                      { id: 'left', label: 'Left' },
                      { id: 'justify', label: 'Justify' },
                    ] as { id: EpubTextAlign; label: string }[]
                  ).map((a) => {
                    const active = preferences.epubTextAlign === a.id;
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => updatePreference('epubTextAlign', a.id)}
                        className="h-6 text-[10px] font-medium folio-radius-ui cursor-pointer"
                        style={{
                          backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                          color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                        }}
                      >
                        {a.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <ToggleRow
              label="WCAG relaxed text spacing"
              checked={preferences.epubLetterSpacingEm > 0.01}
              onChange={(v) => updatePreference('epubLetterSpacingEm', v ? 0.04 : 0)}
            />
          </div>
        )}

        {/* Book Reading Controls when inside Reader */}
        {screen === 'reader' && (mode === 'read' || isEpubReader) && (
          <div
            className="mt-3 pt-3 border-t space-y-3"
            style={{ borderColor: 'var(--divider-hairline)' }}
          >
            <div>
              <p
                className="text-[11px] font-medium mb-1.5"
                style={{ color: 'var(--text-muted)' }}
              >
                Book Layout
              </p>
              <div
                className="grid grid-cols-3 gap-1 p-0.5 border folio-radius-ui"
                style={{
                  backgroundColor: 'var(--bg-desk)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                {(
                  [
                    { id: 'single', label: 'Single', icon: BookOpen },
                    { id: 'continuous', label: 'Scroll', icon: ScrollText },
                    { id: 'spread', label: 'Spread', icon: Columns2 },
                  ] as { id: ReadViewLayout; label: string; icon: typeof BookOpen }[]
                ).map((item) => {
                  const Icon = item.icon;
                  const active = preferences.readLayout === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => updatePreference('readLayout', item.id)}
                      className="h-7 flex items-center justify-center gap-1 text-[11px] font-medium folio-radius-ui cursor-pointer"
                      style={{
                        backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                        color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                      }}
                    >
                      <Icon size={12} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <span>Reading margins</span>
                <span
                  className="tabular-nums text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {preferences.readMarginsPx}px
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={80}
                step={4}
                value={preferences.readMarginsPx}
                onChange={(e) => updatePreference('readMarginsPx', Number(e.target.value))}
                className="w-full accent-[var(--accent)]"
              />
            </div>

            <ToggleRow
              label="Reading ruler"
              checked={preferences.readingRuler}
              onChange={(v) => updatePreference('readingRuler', v)}
              icon={<Eye size={13} />}
            />
          </div>
        )}

        {/* Open full Appearance Studio */}
        <button
          type="button"
          onClick={() => setAppearanceStudioOpen(true)}
          className="mt-4 w-full h-9 px-3 flex items-center justify-between text-xs font-medium border folio-radius-ui cursor-pointer hover:opacity-90"
          style={{
            backgroundColor: 'var(--bg-paper)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--accent)',
          }}
        >
          <span>All 10 Themes &amp; Paper Templates</span>
          <ArrowRight size={14} />
        </button>
      </div>
    </div>
  );
};

interface ToggleRowProps {
  label: string;
  checked: boolean;
  onChange: (val: boolean) => void;
  icon?: React.ReactNode;
}

const ToggleRow: React.FC<ToggleRowProps> = ({ label, checked, onChange, icon }) => (
  <label className="flex items-center justify-between gap-3 py-0.5 cursor-pointer select-none">
    <span className="text-xs flex items-center gap-1.5">
      {icon}
      {label}
    </span>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="relative w-9 h-5 rounded-full transition-colors cursor-pointer shrink-0"
      style={{
        backgroundColor: checked ? 'var(--accent)' : 'var(--border-subtle)',
      }}
    >
      <span
        className="absolute top-0.5 left-0.5 w-4 h-4 rounded-full transition-transform"
        style={{
          backgroundColor: '#FCFBF8',
          transform: checked ? 'translateX(16px)' : 'translateX(0)',
        }}
      />
    </button>
  </label>
);
