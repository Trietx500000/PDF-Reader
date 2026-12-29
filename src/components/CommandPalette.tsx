import React, { useMemo, useState } from 'react';
import { Command, X } from 'lucide-react';
import { FOLIO_THEMES } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';

interface CommandPaletteProps {
  onInsertPageBelow: () => void;
  onExportPdf: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  onInsertPageBelow,
  onExportPdf,
}) => {
  const open = useFolioStore((s) => s.commandPaletteOpen);
  const setOpen = useFolioStore((s) => s.setCommandPaletteOpen);
  const library = useFolioStore((s) => s.library);
  const openDocument = useFolioStore((s) => s.openDocument);
  const goToDesk = useFolioStore((s) => s.goToDesk);
  const setMode = useFolioStore((s) => s.setMode);
  const setScreen = useFolioStore((s) => s.setScreen);
  const scratchpadOpen = useFolioStore((s) => s.scratchpadOpen);
  const setScratchpadOpen = useFolioStore((s) => s.setScratchpadOpen);
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const setBookZenMode = useFolioStore((s) => s.setBookZenMode);
  const bookZenMode = useFolioStore((s) => s.bookZenMode);
  const openSearch = useFolioStore((s) => s.openSearch);

  const [query, setQuery] = useState('');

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
        id: 'settings',
        group: 'Navigation',
        label: 'Open Settings (Ctrl+,)',
        run: () => setScreen('settings'),
      },
      {
        id: 'ocr-models',
        group: 'Navigation',
        label: 'Manage OCR & Formula Models (MixTeX)',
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
              ? 'Close Notes & Highlights (s)'
              : 'Open Notes & Highlights (s)',
            run: () => setScratchpadOpen(!scratchpadOpen),
          },
          {
            id: 'zen',
            group: 'Workspace',
            label: bookZenMode ? 'Exit Book Zen Mode (z)' : 'Enter Book Zen Mode (z)',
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
            label: scratchpadOpen ? 'Close Scratchpad (s)' : 'Open Pull-Out Scratchpad (s)',
            run: () => {
              setMode('study');
              setScratchpadOpen(!scratchpadOpen);
            },
          },
          {
            id: 'insert-page',
            group: 'Workspace',
            label: 'Insert Grid Solution Page Below (i)',
            run: () => onInsertPageBelow(),
          },
          {
            id: 'zen',
            group: 'Workspace',
            label: bookZenMode ? 'Exit Book Zen Mode (z)' : 'Enter Book Zen Mode (z)',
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

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-16 px-4 bg-black/35"
      onClick={() => setOpen(false)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg border folio-tray-shadow folio-radius-ui overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        <div
          className="px-3.5 py-2.5 flex items-center gap-2 border-b"
          style={{ borderColor: 'var(--divider-hairline)' }}
        >
          <Command size={14} style={{ color: 'var(--accent)' }} />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && filtered[0]) {
                filtered[0].run();
                setOpen(false);
              }
            }}
            placeholder="Type a command, theme, or document…"
            className="flex-1 bg-transparent text-sm outline-none"
          />
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="w-6 h-6 flex items-center justify-center folio-radius-ui cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={14} />
          </button>
        </div>

        <div className="max-h-[54vh] overflow-y-auto p-1.5">
          {filtered.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                item.run();
                setOpen(false);
                setQuery('');
              }}
              className="w-full text-left px-3 py-2 text-xs folio-radius-ui hover:bg-black/5 flex items-center justify-between gap-2 cursor-pointer"
            >
              <span>{item.label}</span>
              <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {item.group}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
