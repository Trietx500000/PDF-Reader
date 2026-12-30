import { useEffect } from 'react';
import {
  cycleTabHash,
  isHelpShortcutKey,
  isTypingTarget,
} from '@/lib/shortcuts';
import { useFolioStore } from '@/store/useFolioStore';

interface ShortcutHandlers {
  onNextPage: () => void;
  onPrevPage: () => void;
  onJumpToPage: (pageNum: number) => void;
  onGetTotalPages: () => number;
  onInsertPageBelow: () => void;
  onRotateCurrentPage: (delta: 90 | -90) => void;
  onOpenFilePicker: () => void;
  onScrollByViewport: (direction: 1 | -1) => void;
  onToggleFullscreen: () => void;
}

export function useKeyboardShortcuts(handlers: ShortcutHandlers) {
  useEffect(() => {
    const toggleCurrentBookmark = (store: ReturnType<typeof useFolioStore.getState>, isEpub: boolean) => {
      if (!store.activeDocHash || store.quarantinedDocs[store.activeDocHash]) return;
      const curPage = store.sidecars[store.activeDocHash]?.currentPage ?? 1;
      const wasBookmarked = store.sidecars[store.activeDocHash]?.bookmarks.includes(curPage) ?? false;
      store.toggleBookmark(store.activeDocHash, curPage);
      const unit = isEpub ? 'chapter' : 'page';
      store.showToast(
        wasBookmarked ? `Removed bookmark on ${unit} ${curPage}` : `Bookmarked ${unit} ${curPage}`
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const store = useFolioStore.getState();
      const lower = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      const typing = isTypingTarget(e.target);

      const isEpub = Boolean(
        store.activeDocHash &&
          store.library.find((d) => d.docHash === store.activeDocHash)?.format === 'epub'
      );
      const isQuarantined = Boolean(
        store.activeDocHash && store.quarantinedDocs[store.activeDocHash]
      );

      // Fullscreen + Zen Mode: F11
      if (e.key === 'F11') {
        e.preventDefault();
        handlers.onToggleFullscreen();
        return;
      }

      // Command Palette: Ctrl+K / Cmd+K
      if (mod && !e.shiftKey && lower === 'k') {
        e.preventDefault();
        store.setCommandPaletteOpen(!store.commandPaletteOpen);
        return;
      }

      // Open file picker: Ctrl+O / Cmd+O
      if (mod && !e.shiftKey && lower === 'o') {
        e.preventDefault();
        handlers.onOpenFilePicker();
        return;
      }

      // Close active tab: Ctrl+W / Cmd+W
      if (mod && !e.shiftKey && lower === 'w') {
        if (store.screen === 'reader' && store.activeDocHash) {
          e.preventDefault();
          store.closeTab(store.activeDocHash);
        }
        return;
      }

      // Cycle open tabs: Ctrl+Tab / Ctrl+Shift+Tab
      if (e.ctrlKey && e.key === 'Tab' && store.openTabs.length > 1) {
        e.preventDefault();
        const nextHash = cycleTabHash(
          store.openTabs,
          store.activeDocHash,
          e.shiftKey ? -1 : 1
        );
        if (nextHash) void store.openDocument(nextHash);
        return;
      }

      // Cross-Lecture Search: Ctrl+Shift+F
      if (mod && e.shiftKey && lower === 'f') {
        e.preventDefault();
        store.openSearch(true);
        return;
      }

      // In-document Search: Ctrl+F / Cmd+F
      if (mod && !e.shiftKey && lower === 'f') {
        e.preventDefault();
        store.openSearch(store.screen === 'desk');
        return;
      }

      // Region Screenshot Mode: Ctrl+Shift+X / Cmd+Shift+X
      if (
        mod &&
        e.shiftKey &&
        lower === 'x' &&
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
        mod &&
        !e.shiftKey &&
        lower === 'e' &&
        store.screen === 'reader' &&
        store.activeDocHash &&
        !isEpub &&
        !isQuarantined
      ) {
        e.preventDefault();
        store.openExportModal(null);
        return;
      }

      // Print / Export Studio: Ctrl+P / Cmd+P
      if (
        mod &&
        !e.shiftKey &&
        lower === 'p' &&
        store.screen === 'reader' &&
        store.activeDocHash &&
        !isQuarantined
      ) {
        e.preventDefault();
        if (isEpub) {
          window.print();
        } else {
          store.openExportModal(null);
        }
        return;
      }

      // Jump to page / chapter: Ctrl+G or Ctrl+Shift+N
      if (
        ((mod && !e.shiftKey && lower === 'g') || (mod && e.shiftKey && lower === 'n')) &&
        store.screen === 'reader' &&
        store.activeDocHash &&
        !isQuarantined
      ) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('folio://focus-page-jump'));
        return;
      }

      // Toggle TOC / Thumbnails sidebar: Ctrl+B or F4
      if (
        ((mod && !e.shiftKey && lower === 'b') || e.key === 'F4') &&
        store.screen === 'reader' &&
        !isQuarantined
      ) {
        e.preventDefault();
        store.setTocOpen(!store.tocOpen);
        return;
      }

      // Book Zen mode only: Ctrl+L
      if (
        mod &&
        !e.shiftKey &&
        lower === 'l' &&
        store.screen === 'reader' &&
        !isQuarantined
      ) {
        e.preventDefault();
        store.setMode('read');
        store.setBookZenMode(!store.bookZenMode);
        return;
      }

      // Layout mode switch: Ctrl+1 (Single), Ctrl+2 (Continuous Scroll), Ctrl+3 (Spread)
      if (
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        (e.key === '1' || e.key === '2' || e.key === '3') &&
        store.screen === 'reader' &&
        !isQuarantined
      ) {
        e.preventDefault();
        const layout =
          e.key === '1' ? 'single' : e.key === '2' ? 'continuous' : 'spread';
        const label =
          layout === 'single'
            ? 'Single page view'
            : layout === 'continuous'
              ? 'Continuous scroll view'
              : 'Two-page spread view';
        store.setMode('read');
        store.updatePreference('readLayout', layout);
        store.showToast(label);
        return;
      }

      // Rotate current PDF page CW/CCW: Ctrl+] / Ctrl+[
      if (
        mod &&
        !e.shiftKey &&
        (e.key === ']' || e.key === '[') &&
        store.screen === 'reader' &&
        !isEpub &&
        !isQuarantined
      ) {
        e.preventDefault();
        handlers.onRotateCurrentPage(e.key === ']' ? 90 : -90);
        return;
      }

      // PDF zoom: Ctrl++ / Ctrl+=, Ctrl+-, Ctrl+0 (EPUB owns its own font-size shortcuts)
      if (
        mod &&
        !e.altKey &&
        store.screen === 'reader' &&
        store.activeDocHash &&
        !isEpub &&
        !isQuarantined
      ) {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault();
          store.adjustZoom(store.activeDocHash, 0.15);
          return;
        }
        if (e.key === '-') {
          e.preventDefault();
          store.adjustZoom(store.activeDocHash, -0.15);
          return;
        }
        if (e.key === '0') {
          e.preventDefault();
          store.setZoom(store.activeDocHash, 1);
          return;
        }
      }

      // Settings: Ctrl+,
      if (mod && e.key === ',') {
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
      if (mod && lower === 'z' && !typing) {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
        return;
      }

      if (mod && lower === 'y' && !typing) {
        e.preventDefault();
        store.redo();
        return;
      }

      // Toggle bookmark unconditionally: Ctrl+Shift+D
      if (
        mod &&
        e.shiftKey &&
        lower === 'd' &&
        !typing &&
        store.screen === 'reader' &&
        store.activeDocHash &&
        !isQuarantined
      ) {
        e.preventDefault();
        toggleCurrentBookmark(store, isEpub);
        return;
      }

      // Duplicate selected element when selected, else toggle bookmark: Ctrl+D
      if (mod && !e.shiftKey && lower === 'd' && !typing) {
        if (store.activeDocHash && store.selectedElement) {
          e.preventDefault();
          store.duplicateElement(store.activeDocHash, store.selectedElement);
        } else if (store.screen === 'reader' && store.activeDocHash && !isQuarantined) {
          e.preventDefault();
          toggleCurrentBookmark(store, isEpub);
        }
        return;
      }

      if (e.key === 'Escape') {
        store.setCommandPaletteOpen(false);
        store.setShortcutsModalOpen(false);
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

      if (typing) return;

      // Keyboard shortcuts cheat-sheet: ?
      if (isHelpShortcutKey(e)) {
        e.preventDefault();
        store.setShortcutsModalOpen(!store.shortcutsModalOpen);
        return;
      }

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

      // PDF PageDown/PageUp/Space/Home/End navigation (EPUB owns these inside EpubViewport)
      if (!isEpub && !isQuarantined && !mod && !e.altKey) {
        const isPagedLayout =
          store.mode === 'read' &&
          (store.preferences.readLayout === 'single' ||
            store.preferences.readLayout === 'spread');
        if (e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) {
          e.preventDefault();
          if (isPagedLayout) handlers.onNextPage();
          else handlers.onScrollByViewport(1);
          return;
        }
        if (e.key === 'PageUp' || (e.key === ' ' && e.shiftKey)) {
          e.preventDefault();
          if (isPagedLayout) handlers.onPrevPage();
          else handlers.onScrollByViewport(-1);
          return;
        }
        if (e.key === 'Home') {
          e.preventDefault();
          handlers.onJumpToPage(1);
          return;
        }
        if (e.key === 'End') {
          e.preventDefault();
          const total = Math.max(1, handlers.onGetTotalPages());
          handlers.onJumpToPage(total);
          return;
        }
      }

      if (lower === 'v') {
        e.preventDefault();
        if (store.mode === 'edit') store.setEditTool('select');
        if (store.mode === 'study') store.setStudyTool('select');
      } else if (e.key === 'j') {
        e.preventDefault();
        handlers.onNextPage();
      } else if (e.key === 'k') {
        e.preventDefault();
        handlers.onPrevPage();
      } else if (e.key === 'b' && !mod && !e.altKey) {
        e.preventDefault();
        toggleCurrentBookmark(store, isEpub);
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
        store.setStudyTool('homework');
      } else if (!isEpub && lower === 'e') {
        if (store.mode === 'study') store.setStudyTool('eraser');
        if (store.mode === 'edit') store.setEditTool('eraser');
      } else if (!isEpub && lower === 't' && store.mode === 'edit') {
        store.setEditTool('text');
      } else if (!isEpub && lower === 'm' && store.mode === 'edit') {
        store.setEditTool('math');
      } else if (!isEpub && lower === 'p' && store.mode === 'edit') {
        store.setEditTool('pen');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handlers]);
}
