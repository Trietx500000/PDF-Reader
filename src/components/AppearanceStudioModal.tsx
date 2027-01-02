import React from 'react';
import { Check, X } from 'lucide-react';
import {
  CORNER_GEOMETRIES,
  FOLIO_THEMES,
  PAPER_TEMPLATES,
  PEN_SETS,
  TYPOGRAPHY_PAIRINGS,
} from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';

export const AppearanceStudioModal: React.FC = () => {
  const open = useFolioStore((s) => s.appearanceStudioOpen);
  if (!open) return null;
  return <AppearanceStudioInner />;
};

const AppearanceStudioInner: React.FC = () => {
  const setOpen = useFolioStore((s) => s.setAppearanceStudioOpen);
  const preferences = useFolioStore((s) => s.preferences);
  const updatePreference = useFolioStore((s) => s.updatePreference);

  return (
    <aside
      aria-label="Appearance Studio"
      className="fixed top-0 right-0 bottom-0 z-50 w-full sm:w-[390px] flex flex-col border-l transition-transform duration-200"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-ink)',
        boxShadow: 'var(--shadow-float)',
      }}
    >
      <div
        className="px-5 py-3 pt-[calc(0.75rem+var(--safe-top))] flex items-center justify-between border-b shrink-0"
        style={{
          backgroundColor: 'var(--bg-chrome)',
          borderColor: 'var(--divider-hairline)',
        }}
      >
        <div>
          <h2 className="text-[15px] font-semibold">Appearance Studio</h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
            Live preview — desk &amp; pages update instantly.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="folio-hover w-8 h-8 flex items-center justify-center folio-radius-pill cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
          aria-label="Close Appearance Studio"
        >
          <X size={16} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4 pb-[calc(1rem+var(--safe-bottom))] space-y-5">
        {/* 10 Curated Themes */}
        <section>
          <h3 className="text-xs font-semibold uppercase tracking-wider mb-2" style={{ color: 'var(--text-muted)' }}>
            Optical Themes
          </h3>
          <div className="grid grid-cols-2 gap-1.5">
            {FOLIO_THEMES.map((theme) => {
              const active = preferences.themeId === theme.id;
              const ringColor = theme.isDark
                ? 'rgba(255, 255, 255, 0.28)'
                : 'rgba(0, 0, 0, 0.2)';
              return (
                <button
                  key={theme.id}
                  type="button"
                  onClick={() => updatePreference('themeId', theme.id)}
                  className="px-2.5 py-2 border text-left transition-all folio-radius-ui cursor-pointer relative"
                  style={{
                    backgroundColor: theme.tokens.surface,
                    borderColor: active ? theme.tokens.accent : theme.tokens.border,
                    color: theme.tokens.ink,
                    boxShadow: active ? `0 0 0 1px ${theme.tokens.accent}` : 'none',
                  }}
                >
                  <div className="flex items-center gap-1 mb-1">
                    <span
                      className="w-3 h-3 rounded-full"
                      style={{
                        backgroundColor: theme.tokens.desk,
                        boxShadow: `inset 0 0 0 1px ${ringColor}`,
                      }}
                    />
                    <span
                      className="w-3 h-3 rounded-full"
                      style={{
                        backgroundColor: theme.tokens.paper,
                        boxShadow: `inset 0 0 0 1px ${ringColor}`,
                      }}
                    />
                    <span
                      className="w-3 h-3 rounded-full"
                      style={{ backgroundColor: theme.tokens.accent }}
                    />
                    {active && (
                      <Check
                        size={12}
                        className="ml-auto"
                        style={{ color: theme.tokens.accent }}
                      />
                    )}
                  </div>
                  <p className="text-xs font-medium leading-tight truncate">{theme.name}</p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Scratchpad Paper Templates */}
        <section>
          <h3 className="text-xs font-semibold uppercase tracking-wider mb-2" style={{ color: 'var(--text-muted)' }}>
            Scratchpad Paper
          </h3>
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 sm:gap-1.5">
            {PAPER_TEMPLATES.map((tpl) => {
              const active = preferences.paperTemplate === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => updatePreference('paperTemplate', tpl.id)}
                  className="p-1.5 border text-center folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                    boxShadow: active ? '0 0 0 1px var(--accent)' : 'none',
                  }}
                >
                  <div
                    className={`w-full h-8 mb-1 border folio-radius-paper paper-template-${tpl.id}`}
                    style={{
                      borderColor: 'color-mix(in srgb, var(--text-muted) 45%, transparent)',
                    }}
                  />
                  <p className="text-[11px] font-medium truncate">{tpl.short}</p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Curated 4-Pen Ink Sets */}
        <section>
          <h3 className="text-xs font-semibold uppercase tracking-wider mb-2" style={{ color: 'var(--text-muted)' }}>
            4-Pen Ink Set (Hotkeys 1–4)
          </h3>
          <div className="space-y-1">
            {PEN_SETS.map((set) => {
              const active = preferences.penSet === set.id;
              return (
                <button
                  key={set.id}
                  type="button"
                  onClick={() => updatePreference('penSet', set.id)}
                  className="w-full px-3 py-2 border flex items-center justify-between folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                    borderColor: active ? 'var(--accent)' : 'var(--divider-hairline)',
                  }}
                >
                  <span className="text-[13px] font-medium">{set.name}</span>
                  <div className="flex items-center gap-1.5">
                    {[set.fine, set.coral, set.highlighter, set.fourth].map((c, idx) => (
                      <span
                        key={idx}
                        className="w-3.5 h-3.5 rounded-full"
                        style={{
                          backgroundColor: c,
                          boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--text-ink) 25%, transparent)',
                        }}
                      />
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Typography Pairing */}
        <section>
          <h3 className="text-xs font-semibold uppercase tracking-wider mb-2" style={{ color: 'var(--text-muted)' }}>
            Typography Pairing
          </h3>
          <div className="space-y-1">
            {TYPOGRAPHY_PAIRINGS.map((t) => {
              const active = preferences.typography === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => updatePreference('typography', t.id)}
                  className="w-full px-3 py-2 border text-left folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                    borderColor: active ? 'var(--accent)' : 'var(--divider-hairline)',
                  }}
                >
                  <p className="text-[13px] font-medium">{t.name}</p>
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    {t.subtitle}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Corner Geometry */}
        <section>
          <h3 className="text-xs font-semibold uppercase tracking-wider mb-2" style={{ color: 'var(--text-muted)' }}>
            Corner Geometry
          </h3>
          <div className="space-y-1">
            {CORNER_GEOMETRIES.map((g) => {
              const active = preferences.cornerGeometry === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => updatePreference('cornerGeometry', g.id)}
                  className="w-full px-3 py-2 border text-left flex items-center justify-between folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                    borderColor: active ? 'var(--accent)' : 'var(--divider-hairline)',
                  }}
                >
                  <span className="text-[13px] font-medium">{g.name}</span>
                  <span
                    className="w-5 h-5 border"
                    style={{
                      borderRadius: g.uiRadius,
                      borderColor: 'var(--text-muted)',
                    }}
                  />
                </button>
              );
            })}
          </div>
        </section>
      </div>
    </aside>
  );
};
