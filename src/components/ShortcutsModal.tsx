import React from 'react';
import { Keyboard, X } from 'lucide-react';
import { SHORTCUT_GROUPS } from '@/lib/shortcuts';
import { useFolioStore } from '@/store/useFolioStore';
import { ModalShell } from '@/components/ModalShell';

export const ShortcutsModal: React.FC = () => {
  const open = useFolioStore((s) => s.shortcutsModalOpen);
  const setOpen = useFolioStore((s) => s.setShortcutsModalOpen);

  return (
    <ModalShell
      open={open}
      onClose={() => setOpen(false)}
      ariaLabel="Keyboard shortcuts"
      maxWidthClass="max-w-3xl"
    >
      <div
        className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ borderColor: 'var(--divider-hairline)' }}
      >
        <div className="flex items-center gap-2">
          <Keyboard size={16} style={{ color: 'var(--accent)' }} />
          <h2 className="text-[15px] font-semibold tracking-tight">Keyboard Shortcuts</h2>
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="folio-hover w-7 h-7 flex items-center justify-center folio-radius-pill cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
          aria-label="Close keyboard shortcuts"
        >
          <X size={15} />
        </button>
      </div>

      <div className="p-5 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-x-7 gap-y-5">
        {SHORTCUT_GROUPS.map((group) => (
          <section key={group.title} className="space-y-1.5">
            <h3
              className="text-[11px] font-semibold uppercase tracking-wider pb-1 border-b"
              style={{
                color: 'var(--text-muted)',
                borderColor: 'var(--divider-hairline)',
              }}
            >
              {group.title}
            </h3>
            <div className="divide-y" style={{ borderColor: 'var(--divider-hairline)' }}>
              {group.items.map((item) => (
                <div
                  key={`${group.title}-${item.keys}`}
                  className="py-1.5 flex items-center justify-between gap-3 text-[13px]"
                >
                  <span className="leading-snug">{item.desc}</span>
                  <kbd
                    className="px-1.5 py-0.5 text-[11px] border folio-radius-control tabular-nums whitespace-nowrap shrink-0"
                    style={{
                      backgroundColor: 'var(--bg-paper)',
                      borderColor: 'var(--border-subtle)',
                      fontFamily: 'var(--font-mono)',
                    }}
                  >
                    {item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>

      <div
        className="px-5 py-2.5 border-t text-xs shrink-0 flex items-center justify-between"
        style={{
          borderColor: 'var(--divider-hairline)',
          color: 'var(--text-muted)',
        }}
      >
        <span>On macOS, substitute Cmd for Ctrl.</span>
        <span>Press Esc or ? to close</span>
      </div>
    </ModalShell>
  );
};
