import { beforeEach, describe, expect, test } from 'bun:test';
import { createEmptySidecar } from '@/lib/storage';
import { flushPendingSaves, useFolioStore } from '@/store/useFolioStore';
import type { InkStroke, TextBoxItem } from '@/types/folio';

const DOC = 'test-doc-hash-01';

function makeStroke(id: string): InkStroke {
  return {
    id,
    pageId: 'pdf:0',
    tool: 'fine',
    color: '#1E1D1A',
    size: 2,
    opacity: 1,
    multiply: false,
    points: [
      [0.1, 0.1, 0.5],
      [0.2, 0.2, 0.5],
    ],
    createdAt: Date.now(),
  };
}

function makeTextBox(id: string, text: string): TextBoxItem {
  return {
    id,
    pageId: 'pdf:0',
    x: 0.2,
    y: 0.2,
    width: 0.3,
    text,
    font: 'sans',
    fontSizePt: 14,
    color: '#1E3A8A',
    createdAt: Date.now(),
  };
}

describe('useFolioStore workspace & undo behavior', () => {
  beforeEach(() => {
    useFolioStore.setState({
      activeDocHash: DOC,
      mode: 'edit',
      editTool: 'select',
      studyTool: 'fine',
      defaultTextFont: 'sans',
      defaultTextSizePt: 14,
      defaultTextColor: null,
      selectedTextBoxId: null,
      selectedElement: null,
      draftTextSnapshots: {},
      sidecars: { [DOC]: createEmptySidecar(DOC) },
      history: { [DOC]: { past: [], future: [] } },
    });
  });

  test('discardIfEmptyTextBox removes empty drafts while keeping populated boxes', () => {
    const store = useFolioStore.getState();
    store.createDraftTextBox(DOC, makeTextBox('tb-empty', '   '));
    store.createDraftTextBox(DOC, makeTextBox('tb-real', 'Answer = 42'));

    store.discardIfEmptyTextBox(DOC, 'tb-empty');
    store.discardIfEmptyTextBox(DOC, 'tb-real');

    const boxes = useFolioStore.getState().sidecars[DOC].textBoxes;
    expect(boxes.map((b) => b.id)).toEqual(['tb-real']);
  });

  test('removeStrokes restores multiple erased strokes in a single atomic Undo step', () => {
    const store = useFolioStore.getState();
    store.addStroke(DOC, makeStroke('s1'));
    store.addStroke(DOC, makeStroke('s2'));
    store.addStroke(DOC, makeStroke('s3'));

    store.removeStrokes(DOC, ['s1', 's3'], true);
    expect(useFolioStore.getState().sidecars[DOC].strokes.map((s) => s.id)).toEqual(['s2']);

    useFolioStore.getState().undo();
    expect(useFolioStore.getState().sidecars[DOC].strokes.map((s) => s.id)).toEqual([
      's1',
      's2',
      's3',
    ]);

    useFolioStore.getState().redo();
    expect(useFolioStore.getState().sidecars[DOC].strokes.map((s) => s.id)).toEqual(['s2']);
  });

  test('addFormulaPeek, updateFormulaPeek, and removeFormulaPeek manage peek lifecycle cleanly', () => {
    const store = useFolioStore.getState();
    store.addFormulaPeek(DOC, {
      id: 'pk-1',
      sourcePageIndex: 0,
      title: 'Theorem 1',
      dataUrl: 'data:image/png;base64,AA==',
      xPx: 100,
      yPx: 100,
      widthPx: 280,
      heightPx: 140,
      collapsed: false,
    });
    expect(useFolioStore.getState().sidecars[DOC].formulaPeeks.length).toBe(1);

    useFolioStore.getState().updateFormulaPeek(DOC, 'pk-1', { collapsed: true });
    expect(useFolioStore.getState().sidecars[DOC].formulaPeeks[0].collapsed).toBe(true);

    useFolioStore.getState().removeFormulaPeek(DOC, 'pk-1');
    expect(useFolioStore.getState().sidecars[DOC].formulaPeeks.length).toBe(0);
  });

  test('default text style updates persist across tool switches and selection clears', () => {
    const store = useFolioStore.getState();
    store.setDefaultTextStyle({ font: 'patrick', fontSizePt: 16, color: '#C84B31' });
    store.setSelectedElement({ kind: 'text', id: 'tb-x', pageId: 'pdf:0' });
    store.setEditTool('pen');

    const state = useFolioStore.getState();
    expect(state.defaultTextFont).toBe('patrick');
    expect(state.defaultTextSizePt).toBe(16);
    expect(state.defaultTextColor).toBe('#C84B31');
    expect(state.selectedElement).toBeNull();
  });

  test('note drag history records once via recordHistorySnapshot and un-recorded move updates', () => {
    const store = useFolioStore.getState();
    store.addNoteBox(DOC, {
      id: 'n1',
      pageId: 'pdf:0',
      x: 0.1,
      y: 0.1,
      width: 0.3,
      content: 'Note',
      createdAt: Date.now(),
    });

    useFolioStore.getState().recordHistorySnapshot(DOC);
    useFolioStore.getState().updateNoteBox(DOC, 'n1', { x: 0.2, y: 0.2 }, false);
    useFolioStore.getState().updateNoteBox(DOC, 'n1', { x: 0.35, y: 0.4 }, false);

    useFolioStore.getState().undo();
    const note = useFolioStore.getState().sidecars[DOC].noteBoxes[0];
    expect(note.x).toBe(0.1);
    expect(note.y).toBe(0.1);
  });

  test('setCurrentPage persists sub-page scrollPageOffset, flushPendingSaves settles immediately, and openDocument preserves vs jumps cleanly', async () => {
    const store = useFolioStore.getState();
    store.setLibrary([
      {
        docHash: DOC,
        title: 'Multi Page Doc',
        fileName: 'multi.pdf',
        collection: 'Lectures',
        pageCount: 12,
        aspectRatio: 1.3,
        fileSize: 2048,
        lastOpenedAt: 1000,
        addedAt: 1000,
        currentPage: 1,
        progress: 0.08,
      },
    ]);

    store.setCurrentPage(DOC, 7, 12, 0.482);
    const sc = useFolioStore.getState().sidecars[DOC];
    expect(sc.currentPage).toBe(7);
    expect(sc.scrollPageOffset).toBe(0.482);
    expect(useFolioStore.getState().library[0].currentPage).toBe(7);

    // Flushing cancels pending 180ms save timers and completes without error
    await flushPendingSaves();

    // Reopening without targetPage preserves viewed page and offset and bumps scrollRestoreNonce
    const prevNonce = useFolioStore.getState().scrollRestoreNonce;
    await useFolioStore.getState().openDocument(DOC);
    expect(useFolioStore.getState().sidecars[DOC].currentPage).toBe(7);
    expect(useFolioStore.getState().sidecars[DOC].scrollPageOffset).toBe(0.482);
    expect(useFolioStore.getState().scrollRestoreNonce).toBe(prevNonce + 1);

    // Opening with explicit targetPage jumps to top of targetPage
    await useFolioStore.getState().openDocument(DOC, 3);
    expect(useFolioStore.getState().sidecars[DOC].currentPage).toBe(3);
    expect(useFolioStore.getState().sidecars[DOC].scrollPageOffset).toBe(0);
  });

  test('setCurrentPage performs a single atomic Zustand update and cancels debounced meta timer on direct actions', async () => {
    const store = useFolioStore.getState();
    store.setLibrary([
      {
        docHash: DOC,
        title: 'Atomic Scroll Doc',
        fileName: 'atomic.pdf',
        collection: '',
        pageCount: 20,
        aspectRatio: 0.77,
        fileSize: 4096,
        lastOpenedAt: 1000,
        addedAt: 1000,
        currentPage: 1,
        progress: 0.05,
      },
    ]);

    let notifications = 0;
    const unsub = useFolioStore.subscribe(() => {
      notifications += 1;
    });

    useFolioStore.getState().setCurrentPage(DOC, 9, 20, 0.25);
    expect(notifications).toBe(1);
    expect(useFolioStore.getState().sidecars[DOC].currentPage).toBe(9);
    expect(useFolioStore.getState().library[0].currentPage).toBe(9);
    expect(useFolioStore.getState().library[0].progress).toBe(0.45);

    // Direct metadata edit while debounced timer is pending preserves new collection
    useFolioStore.getState().moveDocumentToCollection(DOC, 'Physics');
    expect(useFolioStore.getState().library[0].collection).toBe('Physics');

    unsub();
    await flushPendingSaves();
    expect(useFolioStore.getState().library[0].collection).toBe('Physics');
  });
});
