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
  const setOpen = useFolioStore((s) => s.setAppearanceStudioOpen);
  const preferences = useFolioStore((s) => s.preferences);
  const updatePreference = useFolioStore((s) => s.updatePreference);

  if (!open) return null;

  return (
    <aside
      aria-label="Appearance Studio"
      className="fixed top-0 right-0 bottom-0 z-50 w-full sm:w-[380px] flex flex-col border-l transition-transform duration-200"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-ink)',
        boxShadow: 'var(--shadow-float)',
      }}
    >
      <div
        className="px-5 py-3.5 flex items-center justify-between border-b shrink-0"
        style={{
          backgroundColor: 'var(--bg-chrome)',
          borderColor: 'var(--divider-hairline)',
        }}
      >
        <div>
          <h2 className="text-sm font-semibold">Appearance Studio</h2>
          <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
            Live preview — watch the desk &amp; pages update as you click.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="w-8 h-8 flex items-center justify-center folio-radius-ui cursor-pointer hover:bg-black/5"
          style={{ color: 'var(--text-muted)' }}
          aria-label="Close Appearance Studio"
        >
          <X size={16} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-5 space-y-6">
        {/* 10 Curated Themes */}
        <section>
          <h3 className="text-xs font-semibold mb-2.5">Optical Theme Presets (10)</h3>
          <div className="grid grid-cols-2 gap-2">
            {FOLIO_THEMES.map((theme) => {
              const active = preferences.themeId === theme.id;
              return (
                <button
                  key={theme.id}
                  type="button"
                  onClick={() => updatePreference('themeId', theme.id)}
                  className="p-2.5 border text-left transition-all folio-radius-ui cursor-pointer relative"
                  style={{
                    backgroundColor: theme.tokens.surface,
                    borderColor: active ? theme.tokens.accent : theme.tokens.border,
                    color: theme.tokens.ink,
                    boxShadow: active ? `0 0 0 1px ${theme.tokens.accent}` : 'none',
                  }}
                >
                  <div className="flex items-center gap-1 mb-1.5">
                    <span
                      className="w-3 h-3 rounded-full border"
                      style={{
                        backgroundColor: theme.tokens.desk,
                        borderColor: theme.tokens.border,
                      }}
                    />
                    <span
                      className="w-3 h-3 rounded-full border"
                      style={{
                        backgroundColor: theme.tokens.paper,
                        borderColor: theme.tokens.border,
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
                  <p className="text-[11px] font-medium leading-tight">{theme.name}</p>
                  <p className="text-[10px] opacity-70 mt-0.5">{theme.category}</p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Scratchpad Paper Templates */}
        <section>
          <h3 className="text-xs font-semibold mb-2">Scratchpad Paper Template</h3>
          <div className="grid grid-cols-3 gap-2">
            {PAPER_TEMPLATES.map((tpl) => {
              const active = preferences.paperTemplate === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => updatePreference('paperTemplate', tpl.id)}
                  className="p-2 border text-left folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                    boxShadow: active ? '0 0 0 1px var(--accent)' : 'none',
                  }}
                >
                  <div
                    className={`w-full h-9 mb-1.5 border folio-radius-paper paper-template-${tpl.id}`}
                    style={{ borderColor: 'var(--border-subtle)' }}
                  />
                  <p className="text-[11px] font-medium">{tpl.short}</p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Curated 4-Pen Ink Sets */}
        <section>
          <h3 className="text-xs font-semibold mb-2">4-Pen Ink Set (Hotkeys 1–4)</h3>
          <div className="space-y-1.5">
            {PEN_SETS.map((set) => {
              const active = preferences.penSet === set.id;
              return (
                <button
                  key={set.id}
                  type="button"
                  onClick={() => updatePreference('penSet', set.id)}
                  className="w-full p-2.5 border flex items-center justify-between folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                  }}
                >
                  <span className="text-xs font-medium">{set.name}</span>
                  <div className="flex items-center gap-1.5">
                    {[set.fine, set.coral, set.highlighter, set.fourth].map((c, idx) => (
                      <span
                        key={idx}
                        className="w-3.5 h-3.5 rounded-full border border-black/15"
                        style={{ backgroundColor: c }}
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
          <h3 className="text-xs font-semibold mb-2">Typography Pairing</h3>
          <div className="space-y-1.5">
            {TYPOGRAPHY_PAIRINGS.map((t) => {
              const active = preferences.typography === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => updatePreference('typography', t.id)}
                  className="w-full p-2.5 border text-left folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                  }}
                >
                  <p className="text-xs font-medium">{t.name}</p>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {t.subtitle}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Corner Geometry */}
        <section>
          <h3 className="text-xs font-semibold mb-2">Corner Geometry</h3>
          <div className="space-y-1.5">
            {CORNER_GEOMETRIES.map((g) => {
              const active = preferences.cornerGeometry === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => updatePreference('cornerGeometry', g.id)}
                  className="w-full p-2.5 border text-left flex items-center justify-between folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                  }}
                >
                  <span className="text-xs font-medium">{g.name}</span>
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
