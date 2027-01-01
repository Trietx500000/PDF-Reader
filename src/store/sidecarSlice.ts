import type { DocumentSidecar, InsertedPageItem, PageEntry } from '@/types/folio';
import { createEmptySidecar } from '@/lib/storage';
import { scheduleSaveDocumentMeta, scheduleSaveSidecar } from '@/store/saveScheduler';
import { MAX_HISTORY, type FolioSliceCreator, type SidecarSlice } from '@/store/types';

function patchById<T extends { id: string }>(
  arr: T[],
  id: string,
  patch: Partial<T>
): T[] {
  const idx = arr.findIndex((item) => item.id === id);
  if (idx === -1) return arr;
  const next = arr.slice();
  next[idx] = { ...arr[idx], ...patch };
  return next;
}

function removeById<T extends { id: string }>(arr: T[], id: string): T[] {
  const idx = arr.findIndex((item) => item.id === id);
  if (idx === -1) return arr;
  const next = arr.slice();
  next.splice(idx, 1);
  return next;
}

function moveItemById<T extends { id: string }>(
  arr: T[],
  id: string,
  dir: 'front' | 'back'
): T[] {
  const idx = arr.findIndex((x) => x.id === id);
  if (idx < 0) return arr;
  if (dir === 'front' && idx === arr.length - 1) return arr;
  if (dir === 'back' && idx === 0) return arr;
  const next = arr.slice();
  const [item] = next.splice(idx, 1);
  if (dir === 'front') next.push(item);
  else next.unshift(item);
  return next;
}

export const createSidecarSlice: FolioSliceCreator<SidecarSlice> = (set, get) => ({
  sidecars: {},
  history: {},
  draftTextSnapshots: {},

  getActiveSidecar: () => {
    const s = get();
    if (!s.activeDocHash) return null;
    return s.sidecars[s.activeDocHash] ?? createEmptySidecar(s.activeDocHash);
  },

  mutateSidecar: (docHash, updater, recordHistory = true) => {
    const s = get();
    const prev = s.sidecars[docHash] ?? createEmptySidecar(docHash);
    const next = updater(prev);
    if (next === prev) return;

    const docHistory = s.history[docHash] ?? { past: [], future: [] };
    const nextHistory = recordHistory
      ? {
          past: [...docHistory.past.slice(-(MAX_HISTORY - 1)), prev],
          future: [],
        }
      : docHistory;

    scheduleSaveSidecar(next);
    set({
      sidecars: { ...s.sidecars, [docHash]: next },
      history: { ...s.history, [docHash]: nextHistory },
    });
  },

  undo: () => {
    const s = get();
    const docHash = s.activeDocHash;
    if (!docHash) return;
    const hist = s.history[docHash];
    if (!hist || hist.past.length === 0) return;

    const previous = hist.past[hist.past.length - 1];
    const current = s.sidecars[docHash];
    const nextPast = hist.past.slice(0, -1);
    const nextFuture = current
      ? [current, ...hist.future.slice(0, MAX_HISTORY - 1)]
      : hist.future;

    scheduleSaveSidecar(previous);
    set({
      sidecars: { ...s.sidecars, [docHash]: previous },
      history: { ...s.history, [docHash]: { past: nextPast, future: nextFuture } },
    });
    get().showToast('Undid last action');
  },

  redo: () => {
    const s = get();
    const docHash = s.activeDocHash;
    if (!docHash) return;
    const hist = s.history[docHash];
    if (!hist || hist.future.length === 0) return;

    const next = hist.future[0];
    const current = s.sidecars[docHash];
    const nextPast = current
      ? [...hist.past.slice(-(MAX_HISTORY - 1)), current]
      : hist.past;
    const nextFuture = hist.future.slice(1);

    scheduleSaveSidecar(next);
    set({
      sidecars: { ...s.sidecars, [docHash]: next },
      history: { ...s.history, [docHash]: { past: nextPast, future: nextFuture } },
    });
    get().showToast('Redid action');
  },

  canUndo: () => {
    const s = get();
    if (!s.activeDocHash) return false;
    return (s.history[s.activeDocHash]?.past.length ?? 0) > 0;
  },

  canRedo: () => {
    const s = get();
    if (!s.activeDocHash) return false;
    return (s.history[s.activeDocHash]?.future.length ?? 0) > 0;
  },

  setCurrentPage: (docHash, pageNum, totalPages, scrollPageOffset) => {
    if (!Number.isFinite(pageNum)) return;
    const s = get();
    const meta = s.library.find((d) => d.docHash === docHash);
    const rawTotal = totalPages ?? meta?.pageCount ?? 1;
    const total = Number.isFinite(rawTotal) && rawTotal >= 1 ? rawTotal : 1;
    const clamped = Math.max(1, Math.min(Math.round(pageNum), total));
    const progress = total <= 1 ? 1 : Number((clamped / total).toFixed(2));
    const nextOffset =
      typeof scrollPageOffset === 'number' && Number.isFinite(scrollPageOffset)
        ? Math.max(0, Math.min(1, Number(scrollPageOffset.toFixed(3))))
        : undefined;

    const prevSidecar = s.sidecars[docHash] ?? createEmptySidecar(docHash);
    const prevOffset = prevSidecar.scrollPageOffset ?? 0;
    const offsetChanged =
      nextOffset !== undefined && Math.abs(prevOffset - nextOffset) >= 0.005;
    const sidecarChanged = prevSidecar.currentPage !== clamped || offsetChanged;
    const metaChanged = Boolean(
      meta && (meta.currentPage !== clamped || meta.progress !== progress)
    );
    if (!sidecarChanged && !metaChanged) return;

    const nextSidecar: DocumentSidecar = sidecarChanged
      ? {
          ...prevSidecar,
          currentPage: clamped,
          ...(nextOffset !== undefined ? { scrollPageOffset: nextOffset } : {}),
        }
      : prevSidecar;

    if (sidecarChanged) scheduleSaveSidecar(nextSidecar);
    if (metaChanged) scheduleSaveDocumentMeta(docHash);

    set((st) => ({
      ...(sidecarChanged
        ? {
            sidecars: {
              ...st.sidecars,
              [docHash]: nextSidecar,
            },
          }
        : {}),
      ...(metaChanged
        ? {
            library: st.library.map((d) =>
              d.docHash === docHash ? { ...d, currentPage: clamped, progress } : d
            ),
          }
        : {}),
    }));
  },

  setScrollPageOffset: (docHash, scrollPageOffset) => {
    if (!Number.isFinite(scrollPageOffset)) return;
    const clamped = Math.max(0, Math.min(1, Number(scrollPageOffset.toFixed(3))));
    get().mutateSidecar(
      docHash,
      (prev) => {
        const prevOffset = prev.scrollPageOffset ?? 0;
        if (Math.abs(prevOffset - clamped) < 0.005) return prev;
        return { ...prev, scrollPageOffset: clamped };
      },
      false
    );
  },

  setZoom: (docHash, zoom) => {
    if (!Number.isFinite(zoom)) return;
    const clamped = Math.max(0.5, Math.min(4, Number(zoom.toFixed(2))));
    get().mutateSidecar(
      docHash,
      (prev) => (prev.zoom === clamped ? prev : { ...prev, zoom: clamped }),
      false
    );
  },

  adjustZoom: (docHash, delta) => {
    if (!Number.isFinite(delta)) return;
    get().mutateSidecar(
      docHash,
      (prev) => {
        const base = Number.isFinite(prev.zoom) ? prev.zoom : 1;
        const clamped = Math.max(
          0.5,
          Math.min(4, Number((base + delta).toFixed(2)))
        );
        return prev.zoom === clamped ? prev : { ...prev, zoom: clamped };
      },
      false
    );
  },

  toggleBookmark: (docHash, pdfPageNum) => {
    get().mutateSidecar(docHash, (prev) => {
      const exists = prev.bookmarks.includes(pdfPageNum);
      return {
        ...prev,
        bookmarks: exists
          ? prev.bookmarks.filter((b) => b !== pdfPageNum)
          : [...prev.bookmarks, pdfPageNum].sort((a, b) => a - b),
      };
    });
  },

  addHighlight: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, highlights: [...p.highlights, item] })),
  removeHighlight: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const highlights = removeById(p.highlights, id);
        return highlights === p.highlights ? p : { ...p, highlights };
      },
      record
    ),

  addStroke: (docHash, stroke) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, strokes: [...p.strokes, stroke] })),
  removeStroke: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const strokes = removeById(p.strokes, id);
        return strokes === p.strokes ? p : { ...p, strokes };
      },
      record
    ),
  removeStrokes: (docHash, ids, record = true) => {
    if (ids.length === 0) return;
    const setIds = new Set(ids);
    get().mutateSidecar(
      docHash,
      (p) => {
        const strokes = p.strokes.filter((st) => !setIds.has(st.id));
        return strokes.length === p.strokes.length ? p : { ...p, strokes };
      },
      record
    );
  },
  replacePageStrokes: (docHash, pageId, strokes, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        strokes: [...p.strokes.filter((st) => st.pageId !== pageId), ...strokes],
      }),
      record
    ),

  recordHistorySnapshot: (docHash) => {
    const s = get();
    const prev = s.sidecars[docHash] ?? createEmptySidecar(docHash);
    const docHistory = s.history[docHash] ?? { past: [], future: [] };
    set({
      history: {
        ...s.history,
        [docHash]: {
          past: [...docHistory.past.slice(-(MAX_HISTORY - 1)), prev],
          future: [],
        },
      },
    });
  },

  createDraftTextBox: (docHash, item) => {
    const s = get();
    const prev = s.sidecars[docHash] ?? createEmptySidecar(docHash);
    const next: DocumentSidecar = { ...prev, textBoxes: [...prev.textBoxes, item] };
    set({
      sidecars: { ...s.sidecars, [docHash]: next },
      draftTextSnapshots: { ...s.draftTextSnapshots, [item.id]: prev },
      selectedTextBoxId: item.id,
      selectedElement: { kind: 'text', id: item.id, pageId: item.pageId },
    });
  },

  discardIfEmptyTextBox: (docHash, id) => {
    const s = get();
    const sidecar = s.sidecars[docHash];
    if (!sidecar) return;
    const tb = sidecar.textBoxes.find((t) => t.id === id);
    if (!tb) return;

    const restDrafts = { ...s.draftTextSnapshots };
    delete restDrafts[id];

    if (tb.text.trim() === '') {
      const next: DocumentSidecar = {
        ...sidecar,
        textBoxes: removeById(sidecar.textBoxes, id),
      };
      scheduleSaveSidecar(next);
      set({
        sidecars: { ...s.sidecars, [docHash]: next },
        draftTextSnapshots: restDrafts,
        selectedTextBoxId: s.selectedTextBoxId === id ? null : s.selectedTextBoxId,
        selectedElement:
          s.selectedElement?.kind === 'text' && s.selectedElement.id === id
            ? null
            : s.selectedElement,
      });
    } else {
      set({ draftTextSnapshots: restDrafts });
    }
  },

  addTextBox: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, textBoxes: [...p.textBoxes, item] })),
  updateTextBox: (docHash, id, patch, record = false) => {
    const s = get();
    const preSnap = s.draftTextSnapshots[id];
    if (preSnap && typeof patch.text === 'string' && patch.text.trim() !== '') {
      const docHistory = s.history[docHash] ?? { past: [], future: [] };
      const restDrafts = { ...s.draftTextSnapshots };
      delete restDrafts[id];
      set({
        draftTextSnapshots: restDrafts,
        history: {
          ...s.history,
          [docHash]: {
            past: [...docHistory.past.slice(-(MAX_HISTORY - 1)), preSnap],
            future: [],
          },
        },
      });
    }
    get().mutateSidecar(
      docHash,
      (p) => {
        const textBoxes = patchById(p.textBoxes, id, patch);
        return textBoxes === p.textBoxes ? p : { ...p, textBoxes };
      },
      record
    );
  },
  removeTextBox: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const textBoxes = removeById(p.textBoxes, id);
        return textBoxes === p.textBoxes ? p : { ...p, textBoxes };
      },
      record
    ),

  addMathNode: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, mathNodes: [...p.mathNodes, item] })),
  updateMathNode: (docHash, id, patch, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const mathNodes = patchById(p.mathNodes, id, patch);
        return mathNodes === p.mathNodes ? p : { ...p, mathNodes };
      },
      record
    ),
  removeMathNode: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const mathNodes = removeById(p.mathNodes, id);
        return mathNodes === p.mathNodes ? p : { ...p, mathNodes };
      },
      record
    ),

  addNoteBox: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, noteBoxes: [...p.noteBoxes, item] })),
  updateNoteBox: (docHash, id, patch, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const noteBoxes = patchById(p.noteBoxes, id, patch);
        return noteBoxes === p.noteBoxes ? p : { ...p, noteBoxes };
      },
      record
    ),
  removeNoteBox: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const noteBoxes = removeById(p.noteBoxes, id);
        return noteBoxes === p.noteBoxes ? p : { ...p, noteBoxes };
      },
      record
    ),

  addStamp: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, stamps: [...p.stamps, item] })),
  updateStamp: (docHash, id, patch, record = false) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const stamps = patchById(p.stamps, id, patch);
        return stamps === p.stamps ? p : { ...p, stamps };
      },
      record
    ),
  removeStamp: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const stamps = removeById(p.stamps, id);
        return stamps === p.stamps ? p : { ...p, stamps };
      },
      record
    ),

  addWhiteout: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, whiteouts: [...p.whiteouts, item] })),
  updateWhiteout: (docHash, id, patch, record = false) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const whiteouts = patchById(p.whiteouts, id, patch);
        return whiteouts === p.whiteouts ? p : { ...p, whiteouts };
      },
      record
    ),
  removeWhiteout: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const whiteouts = removeById(p.whiteouts, id);
        return whiteouts === p.whiteouts ? p : { ...p, whiteouts };
      },
      record
    ),

  addPastedImage: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, images: [...p.images, item] })),
  updatePastedImage: (docHash, id, patch, record = false) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const images = patchById(p.images, id, patch);
        return images === p.images ? p : { ...p, images };
      },
      record
    ),
  removePastedImage: (docHash, id) =>
    get().mutateSidecar(docHash, (p) => {
      const images = removeById(p.images, id);
      return images === p.images ? p : { ...p, images };
    }),

  translateStroke: (docHash, id, dx, dy, record = false) =>
    get().mutateSidecar(
      docHash,
      (p) => {
        const idx = p.strokes.findIndex((st) => st.id === id);
        if (idx === -1) return p;
        const nextStrokes = p.strokes.slice();
        const st = nextStrokes[idx];
        nextStrokes[idx] = {
          ...st,
          points: st.points.map(([px, py, pr]) => [
            Math.max(0, Math.min(1, px + dx)),
            Math.max(0, Math.min(1, py + dy)),
            pr,
          ]),
        };
        return { ...p, strokes: nextStrokes };
      },
      record
    ),

  deleteElement: (docHash, el) => {
    const s = get();
    s.mutateSidecar(docHash, (p) => {
      switch (el.kind) {
        case 'text': {
          const textBoxes = removeById(p.textBoxes, el.id);
          return textBoxes === p.textBoxes ? p : { ...p, textBoxes };
        }
        case 'math': {
          const mathNodes = removeById(p.mathNodes, el.id);
          return mathNodes === p.mathNodes ? p : { ...p, mathNodes };
        }
        case 'stamp': {
          const stamps = removeById(p.stamps, el.id);
          return stamps === p.stamps ? p : { ...p, stamps };
        }
        case 'whiteout': {
          const whiteouts = removeById(p.whiteouts, el.id);
          return whiteouts === p.whiteouts ? p : { ...p, whiteouts };
        }
        case 'image': {
          const images = removeById(p.images, el.id);
          return images === p.images ? p : { ...p, images };
        }
        case 'stroke': {
          const strokes = removeById(p.strokes, el.id);
          return strokes === p.strokes ? p : { ...p, strokes };
        }
        case 'highlight': {
          const highlights = removeById(p.highlights, el.id);
          return highlights === p.highlights ? p : { ...p, highlights };
        }
      }
    });
    set({
      selectedElement: null,
      selectedTextBoxId: null,
    });
  },

  duplicateElement: (docHash, el) => {
    const s = get();
    const newId = `${el.kind}-dup-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const off = 0.025;
    s.mutateSidecar(docHash, (p) => {
      switch (el.kind) {
        case 'text': {
          const src = p.textBoxes.find((x) => x.id === el.id);
          if (!src) return p;
          return {
            ...p,
            textBoxes: [
              ...p.textBoxes,
              {
                ...src,
                id: newId,
                x: Math.min(0.9, src.x + off),
                y: Math.min(0.92, src.y + off),
                createdAt: Date.now(),
              },
            ],
          };
        }
        case 'math': {
          const src = p.mathNodes.find((x) => x.id === el.id);
          if (!src) return p;
          return {
            ...p,
            mathNodes: [
              ...p.mathNodes,
              {
                ...src,
                id: newId,
                x: Math.min(0.9, src.x + off),
                y: Math.min(0.92, src.y + off),
                createdAt: Date.now(),
              },
            ],
          };
        }
        case 'stamp': {
          const src = p.stamps.find((x) => x.id === el.id);
          if (!src) return p;
          return {
            ...p,
            stamps: [
              ...p.stamps,
              {
                ...src,
                id: newId,
                x: Math.min(0.94, src.x + off),
                y: Math.min(0.94, src.y + off),
                createdAt: Date.now(),
              },
            ],
          };
        }
        case 'whiteout': {
          const src = p.whiteouts.find((x) => x.id === el.id);
          if (!src) return p;
          return {
            ...p,
            whiteouts: [
              ...p.whiteouts,
              {
                ...src,
                id: newId,
                x: Math.min(0.9, src.x + off),
                y: Math.min(0.9, src.y + off),
                createdAt: Date.now(),
              },
            ],
          };
        }
        case 'image': {
          const src = p.images.find((x) => x.id === el.id);
          if (!src) return p;
          return {
            ...p,
            images: [
              ...p.images,
              {
                ...src,
                id: newId,
                x: Math.min(0.88, src.x + off),
                y: Math.min(0.88, src.y + off),
                createdAt: Date.now(),
              },
            ],
          };
        }
        case 'stroke': {
          const src = p.strokes.find((x) => x.id === el.id);
          if (!src) return p;
          return {
            ...p,
            strokes: [
              ...p.strokes,
              {
                ...src,
                id: newId,
                points: src.points.map(([px, py, pr]) => [
                  Math.min(1, px + off),
                  Math.min(1, py + off),
                  pr,
                ]),
                createdAt: Date.now(),
              },
            ],
          };
        }
        case 'highlight': {
          const src = p.highlights.find((x) => x.id === el.id);
          if (!src) return p;
          return {
            ...p,
            highlights: [
              ...p.highlights,
              {
                ...src,
                id: newId,
                rects: src.rects.map((r) => ({ ...r, y: Math.min(0.95, r.y + off) })),
                createdAt: Date.now(),
              },
            ],
          };
        }
      }
    });
    set({
      selectedElement: { kind: el.kind, id: newId, pageId: el.pageId },
      selectedTextBoxId: el.kind === 'text' ? newId : null,
    });
  },

  reorderElement: (docHash, el, dir) => {
    get().mutateSidecar(docHash, (p) => {
      switch (el.kind) {
        case 'text': {
          const textBoxes = moveItemById(p.textBoxes, el.id, dir);
          return textBoxes === p.textBoxes ? p : { ...p, textBoxes };
        }
        case 'math': {
          const mathNodes = moveItemById(p.mathNodes, el.id, dir);
          return mathNodes === p.mathNodes ? p : { ...p, mathNodes };
        }
        case 'stamp': {
          const stamps = moveItemById(p.stamps, el.id, dir);
          return stamps === p.stamps ? p : { ...p, stamps };
        }
        case 'whiteout': {
          const whiteouts = moveItemById(p.whiteouts, el.id, dir);
          return whiteouts === p.whiteouts ? p : { ...p, whiteouts };
        }
        case 'image': {
          const images = moveItemById(p.images, el.id, dir);
          return images === p.images ? p : { ...p, images };
        }
        case 'stroke': {
          const strokes = moveItemById(p.strokes, el.id, dir);
          return strokes === p.strokes ? p : { ...p, strokes };
        }
        case 'highlight': {
          const highlights = moveItemById(p.highlights, el.id, dir);
          return highlights === p.highlights ? p : { ...p, highlights };
        }
      }
    });
  },

  nudgeSelectedElement: (dxNorm, dyNorm) => {
    const s = get();
    const docHash = s.activeDocHash;
    const el = s.selectedElement;
    if (!docHash || !el) return;
    s.mutateSidecar(docHash, (p) => {
      const clamp01 = (v: number) => Math.max(0, Math.min(0.96, v));
      switch (el.kind) {
        case 'text': {
          const idx = p.textBoxes.findIndex((x) => x.id === el.id);
          if (idx === -1) return p;
          const x = p.textBoxes[idx];
          const textBoxes = p.textBoxes.slice();
          textBoxes[idx] = { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) };
          return { ...p, textBoxes };
        }
        case 'math': {
          const idx = p.mathNodes.findIndex((x) => x.id === el.id);
          if (idx === -1) return p;
          const x = p.mathNodes[idx];
          const mathNodes = p.mathNodes.slice();
          mathNodes[idx] = { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) };
          return { ...p, mathNodes };
        }
        case 'stamp': {
          const idx = p.stamps.findIndex((x) => x.id === el.id);
          if (idx === -1) return p;
          const x = p.stamps[idx];
          const stamps = p.stamps.slice();
          stamps[idx] = { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) };
          return { ...p, stamps };
        }
        case 'whiteout': {
          const idx = p.whiteouts.findIndex((x) => x.id === el.id);
          if (idx === -1) return p;
          const x = p.whiteouts[idx];
          const whiteouts = p.whiteouts.slice();
          whiteouts[idx] = { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) };
          return { ...p, whiteouts };
        }
        case 'image': {
          const idx = p.images.findIndex((x) => x.id === el.id);
          if (idx === -1) return p;
          const x = p.images[idx];
          const images = p.images.slice();
          images[idx] = { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) };
          return { ...p, images };
        }
        case 'stroke': {
          const idx = p.strokes.findIndex((st) => st.id === el.id);
          if (idx === -1) return p;
          const st = p.strokes[idx];
          const strokes = p.strokes.slice();
          strokes[idx] = {
            ...st,
            points: st.points.map(([px, py, pr]) => [
              Math.max(0, Math.min(1, px + dxNorm)),
              Math.max(0, Math.min(1, py + dyNorm)),
              pr,
            ]),
          };
          return { ...p, strokes };
        }
        default:
          return p;
      }
    });
  },

  insertScratchPage: (docHash, afterPdfPageIndex, template) => {
    const s = get();
    const meta = s.library.find((d) => d.docHash === docHash);
    const tpl = template ?? s.preferences.paperTemplate;
    const newPage: InsertedPageItem = {
      id: `ins-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      afterPdfPageIndex,
      template: tpl,
      aspectRatio: meta?.aspectRatio ?? 0.77,
    };

    s.mutateSidecar(docHash, (prev) => {
      const insertedPages = [...prev.insertedPages, newPage];
      let pageOrder = prev.pageOrder;
      if (pageOrder) {
        const entry: PageEntry = {
          key: `inserted:${newPage.id}`,
          kind: 'inserted',
          insertedPage: newPage,
          rotation: 0,
        };
        const idx = pageOrder.findIndex(
          (e) => e.kind === 'pdf' && e.pdfPageIndex === afterPdfPageIndex
        );
        const copy = pageOrder.slice();
        copy.splice(idx >= 0 ? idx + 1 : copy.length, 0, entry);
        pageOrder = copy;
      }
      return { ...prev, insertedPages, pageOrder };
    });
    get().showToast('Inserted solution sheet below');
  },

  setPageOrder: (docHash, order) =>
    get().mutateSidecar(docHash, (prev) => ({ ...prev, pageOrder: order })),

  addFormulaPeek: (docHash, peek) =>
    get().mutateSidecar(docHash, (prev) => ({
      ...prev,
      formulaPeeks: [...prev.formulaPeeks, peek],
    })),

  updateFormulaPeek: (docHash, id, patch) =>
    get().mutateSidecar(
      docHash,
      (prev) => {
        const formulaPeeks = patchById(prev.formulaPeeks, id, patch);
        return formulaPeeks === prev.formulaPeeks ? prev : { ...prev, formulaPeeks };
      },
      false
    ),

  removeFormulaPeek: (docHash, id) =>
    get().mutateSidecar(docHash, (prev) => {
      const formulaPeeks = removeById(prev.formulaPeeks, id);
      return formulaPeeks === prev.formulaPeeks ? prev : { ...prev, formulaPeeks };
    }),

  setScratchpadTemplate: (docHash, template) =>
    get().mutateSidecar(
      docHash,
      (prev) =>
        prev.scratchpadTemplate === template
          ? prev
          : { ...prev, scratchpadTemplate: template },
      false
    ),
});
