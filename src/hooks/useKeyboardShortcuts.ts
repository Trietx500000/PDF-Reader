import { useEffect } from 'react';
import { useFolioStore } from '@/store/useFolioStore';

interface ShortcutHandlers {
  onNextPage: () => void;
  onPrevPage: () => void;
  onInsertPageBelow: () => void;
}

function isTypingInField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    target.isContentEditable
  );
}

export function useKeyboardShortcuts(handlers: ShortcutHandlers) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const store = useFolioStore.getState();

      // Command Palette: Ctrl+K / Cmd+K
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        store.setCommandPaletteOpen(!store.commandPaletteOpen);
        return;
      }

      // Cross-Lecture Search: Ctrl+Shift+F
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        store.openSearch(true);
        return;
      }

      const isEpub = Boolean(
        store.activeDocHash &&
          store.library.find((d) => d.docHash === store.activeDocHash)?.format === 'epub'
      );

      // Region Screenshot Mode: Ctrl+Shift+X / Cmd+Shift+X
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === 'x' &&
        store.screen === 'reader' &&
        !isEpub
      ) {
        e.preventDefault();
        const next = !store.screenshotMode;
        store.setScreenshotMode(next);
        if (next) store.showToast('Drag a box on any page to screenshot');
        return;
      }

      // Export Studio: Ctrl+E / Cmd+E
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        e.key.toLowerCase() === 'e' &&
        store.screen === 'reader' &&
        store.activeDocHash &&
        !isEpub &&
        !store.quarantinedDocs[store.activeDocHash]
      ) {
        e.preventDefault();
        store.openExportModal();
        return;
      }

      // Settings: Ctrl+,
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        store.setScreen(
          store.screen === 'settings' || store.screen === 'ocr-models'
            ? store.activeDocHash
              ? 'reader'
              : 'desk'
            : 'settings'
        );
        return;
      }

      // Undo / Redo: Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'z' &&
        !isTypingInField(e.target)
      ) {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
        return;
      }

      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'y' &&
        !isTypingInField(e.target)
      ) {
        e.preventDefault();
        store.redo();
        return;
      }

      // Duplicate selected element: Ctrl+D
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'd' &&
        !isTypingInField(e.target)
      ) {
        if (store.activeDocHash && store.selectedElement) {
          e.preventDefault();
          store.duplicateElement(store.activeDocHash, store.selectedElement);
        }
        return;
      }

      if (e.key === 'Escape') {
        store.setCommandPaletteOpen(false);
        store.setSearchOpen(false);
        store.setComfortOpen(false);
        store.setAppearanceStudioOpen(false);
        store.setPageOrganizerOpen(false);
        store.setExportModalOpen(false);
        store.setScreenshotMode(false);
        store.setScreenshotDraft(null);
        if (store.activeDocHash && store.selectedTextBoxId) {
          store.discardIfEmptyTextBox(store.activeDocHash, store.selectedTextBoxId);
        }
        store.setSelectedElement(null);
        if (store.mode === 'edit') store.setEditTool('select');
        if (store.mode === 'study') store.setStudyTool('select');
        return;
      }

      if (isTypingInField(e.target)) return;

      // Delete / Backspace selected element
      if (
        (e.key === 'Delete' || e.key === 'Backspace') &&
        store.activeDocHash &&
        store.selectedElement
      ) {
        e.preventDefault();
        store.deleteElement(store.activeDocHash, store.selectedElement);
        return;
      }

      // Arrow key nudging (2px normal, 10px with Shift)
      if (
        store.activeDocHash &&
        store.selectedElement &&
        ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)
      ) {
        e.preventDefault();
        const step = (e.shiftKey ? 10 : 2) / 800;
        if (e.key === 'ArrowUp') store.nudgeSelectedElement(0, -step);
        if (e.key === 'ArrowDown') store.nudgeSelectedElement(0, step);
        if (e.key === 'ArrowLeft') store.nudgeSelectedElement(-step, 0);
        if (e.key === 'ArrowRight') store.nudgeSelectedElement(step, 0);
        return;
      }

      // "/" Search
      if (e.key === '/') {
        e.preventDefault();
        store.openSearch(store.screen === 'desk');
        return;
      }

      if (store.screen !== 'reader') return;

      if (e.key.toLowerCase() === 'v') {
        e.preventDefault();
        if (store.mode === 'edit') store.setEditTool('select');
        if (store.mode === 'study') store.setStudyTool('select');
      } else if (e.key === 'j') {
        e.preventDefault();
        handlers.onNextPage();
      } else if (e.key === 'k') {
        e.preventDefault();
        handlers.onPrevPage();
      } else if (e.key === 's') {
        e.preventDefault();
        if (!isEpub && store.mode === 'read') store.setMode('study');
        store.setScratchpadOpen(!store.scratchpadOpen);
      } else if (e.key === 'i') {
        if (isEpub) return;
        e.preventDefault();
        handlers.onInsertPageBelow();
      } else if (e.key === 'z') {
        e.preventDefault();
        store.setMode('read');
        store.setBookZenMode(!store.bookZenMode);
      } else if (!isEpub && e.key === '1') {
        store.setStudyTool('fine');
      } else if (!isEpub && e.key === '2') {
        store.setStudyTool('coral');
      } else if (!isEpub && e.key === '3') {
        store.setStudyTool('highlighter');
      } else if (!isEpub && e.key === '4') {
        store.setStudyTool('eraser');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handlers]);
}
