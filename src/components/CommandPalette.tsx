import React, { useEffect, useMemo, useState } from 'react';
import { Command, X } from 'lucide-react';
import { FOLIO_THEMES } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';
import { ModalShell } from '@/components/ModalShell';

interface CommandPaletteProps {
  onInsertPageBelow: () => void;
  onExportPdf: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = (props) => {
  const open = useFolioStore((s) => s.commandPaletteOpen);
  if (!open) return null;
  return <CommandPaletteInner {...props} />;
};

const CommandPaletteInner: React.FC<CommandPaletteProps> = ({
  onInsertPageBelow,
  onExportPdf,
}) => {
  const setOpen = useFolioStore((s) => s.setCommandPaletteOpen);
  const library = useFolioStore((s) => s.library);
  const openDocument = useFolioStore((s) => s.openDocument);
  const goToDesk = useFolioStore((s) => s.goToDesk);
  const setMode = useFolioStore((s) => s.setMode);
  const setScreen = useFolioStore((s) => s.setScreen);
  const setAppearanceStudioOpen = useFolioStore((s) => s.setAppearanceStudioOpen);
  const scratchpadOpen = useFolioStore((s) => s.scratchpadOpen);
  const setScratchpadOpen = useFolioStore((s) => s.setScratchpadOpen);
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const setBookZenMode = useFolioStore((s) => s.setBookZenMode);
  const bookZenMode = useFolioStore((s) => s.bookZenMode);
  const openSearch = useFolioStore((s) => s.openSearch);

  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  const actions = useMemo(() => {
    const items: { id: string; group: string; label: string; run: () => void }[] = [
      {
        id: 'desk',
        group: 'Navigation',
        label: 'Go to Visual Reading Desk',
        run: () => goToDesk(),
      },
      {
        id: 'search-all',
        group: 'Navigation',
        label: 'Cross-Lecture Search (Ctrl+Shift+F)',
        run: () => openSearch(true),
      },
      {
        id: 'appearance',
        group: 'Navigation',
        label: 'Open Appearance Studio…',
        run: () => setAppearanceStudioOpen(true),
      },
      {
        id: 'settings',
        group: 'Navigation',
        label: 'Open Settings (Ctrl+,)',
        run: () => setScreen('settings'),
      },
      {
        id: 'ocr-models',
        group: 'Navigation',
        label: 'Manage OCR & Formula Models',
        run: () => setScreen('ocr-models'),
      },
    ];

    if (activeDocHash) {
      const isEpub =
        library.find((d) => d.docHash === activeDocHash)?.format === 'epub';
      if (isEpub) {
        items.push(
          {
            id: 'toggle-scratchpad',
            group: 'Workspace',
            label: scratchpadOpen
              ? 'Close Notes & Highlights (S)'
              : 'Open Notes & Highlights (S)',
            run: () => setScratchpadOpen(!scratchpadOpen),
          },
          {
            id: 'zen',
            group: 'Workspace',
            label: bookZenMode ? 'Exit Book Zen Mode (Z)' : 'Enter Book Zen Mode (Z)',
            run: () => {
              setMode('read');
              setBookZenMode(!bookZenMode);
            },
          }
        );
      } else {
        items.push(
          {
            id: 'mode-read',
            group: 'Workspace',
            label: 'Switch to Read Mode',
            run: () => setMode('read'),
          },
          {
            id: 'mode-study',
            group: 'Workspace',
            label: 'Switch to Study Mode',
            run: () => setMode('study'),
          },
          {
            id: 'mode-edit',
            group: 'Workspace',
            label: 'Switch to Homework Edit Mode',
            run: () => setMode('edit'),
          },
          {
            id: 'toggle-scratchpad',
            group: 'Workspace',
            label: scratchpadOpen ? 'Close Scratchpad (S)' : 'Open Scratchpad (S)',
            run: () => {
              setMode('study');
              setScratchpadOpen(!scratchpadOpen);
            },
          },
          {
            id: 'insert-page',
            group: 'Workspace',
            label: 'Insert Study Sheet Below (I)',
            run: () => onInsertPageBelow(),
          },
          {
            id: 'zen',
            group: 'Workspace',
            label: bookZenMode ? 'Exit Book Zen Mode (Z)' : 'Enter Book Zen Mode (Z)',
            run: () => {
              setMode('read');
              setBookZenMode(!bookZenMode);
            },
          },
          {
            id: 'export',
            group: 'Workspace',
            label: 'Export PDF & Security Options…',
            run: () => onExportPdf(),
          }
        );
      }
    }

    for (const doc of library) {
      items.push({
        id: `doc-${doc.docHash}`,
        group: 'Documents',
        label: `Open "${doc.title}"`,
        run: () => void openDocument(doc.docHash),
      });
    }

    for (const theme of FOLIO_THEMES) {
      items.push({
        id: `theme-${theme.id}`,
        group: 'Themes',
        label: `Theme: ${theme.name}`,
        run: () => updatePreference('themeId', theme.id),
      });
    }

    return items;
  }, [
    activeDocHash,
    bookZenMode,
    goToDesk,
    library,
    onExportPdf,
    onInsertPageBelow,
    openDocument,
    openSearch,
    scratchpadOpen,
    setAppearanceStudioOpen,
    setBookZenMode,
    setMode,
    setScratchpadOpen,
    setScreen,
    updatePreference,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions.slice(0, 14);
    return actions.filter(
      (a) => a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q)
    );
  }, [actions, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  return (
    <ModalShell
      open
      onClose={() => setOpen(false)}
      ariaLabel="Command palette"
      align="top"
      maxWidthClass="max-w-lg"
    >
      <div
        className="px-4 py-3 flex items-center gap-2.5 border-b shrink-0"
        style={{ borderColor: 'var(--divider-hairline)' }}
      >
        <Command size={15} style={{ color: 'var(--accent)' }} />
        <input
          autoFocus
          type="text"
          value={query}
          aria-label="Command filter"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && filtered.length > 0) {
              e.preventDefault();
              setActiveIdx((i) => (i + 1) % filtered.length);
            } else if (e.key === 'ArrowUp' && filtered.length > 0) {
              e.preventDefault();
              setActiveIdx((i) => (i - 1 + filtered.length) % filtered.length);
            } else if (e.key === 'Enter' && filtered[activeIdx]) {
              e.preventDefault();
              filtered[activeIdx].run();
              setOpen(false);
              setQuery('');
            }
          }}
          placeholder="Type a command, theme, or document…"
          className="flex-1 bg-transparent text-sm outline-none"
        />
        <button
          type="button"
          aria-label="Close command palette"
          onClick={() => setOpen(false)}
          className="folio-hover w-7 h-7 flex items-center justify-center folio-radius-pill cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
        >
          <X size={15} />
        </button>
      </div>

      <div className="max-h-[54vh] overflow-y-auto p-1.5">
        {filtered.length === 0 ? (
          <div className="py-8 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
            No matching commands.
          </div>
        ) : (
          filtered.map((item, idx) => {
            const isActive = idx === activeIdx;
            return (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  item.run();
                  setOpen(false);
                  setQuery('');
                }}
                className="folio-hover w-full text-left px-3 py-2 text-[13px] folio-radius-control flex items-center justify-between gap-2 cursor-pointer"
                style={{
                  backgroundColor: isActive ? 'var(--surface-hover)' : 'transparent',
                }}
              >
                <span className="truncate">{item.label}</span>
                <span
                  className="text-[11px] shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {item.group}
                </span>
              </button>
            );
          })
        )}
      </div>
    </ModalShell>
  );
};
