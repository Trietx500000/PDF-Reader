import { create } from 'zustand';
import type {
  AppMode,
  AppPreferences,
  AppScreen,
  DocumentSidecar,
  EditToolId,
  FolioDocumentMeta,
  FormulaPeekItem,
  HighlightItem,
  InkStroke,
  InsertedPageItem,
  MathNodeItem,
  NoteBoxItem,
  PageEntry,
  PaperTemplateId,
  PastedImageItem,
  SelectedElement,
  StampItem,
  StampKind,
  StudyToolId,
  TextBoxItem,
  TextFontChoice,
  WhiteoutItem,
} from '@/types/folio';
import {
  applyThemeToDocument,
  DEFAULT_PREFERENCES,
  getPenSet,
  getThemeById,
} from '@/lib/themes';
import {
  awaitPendingStorageWrites,
  createEmptySidecar,
  deleteDocumentCompletely,
  evictSidecarSnapshotCache,
  loadAllDocumentMetas,
  loadCollections,
  loadPreferences,
  loadSidecar,
  pruneUnusedBlobUrls,
  saveCollections,
  saveDocumentMeta,
  savePreferences,
  saveSidecar,
  sortLibraryDocs,
} from '@/lib/storage';
import { pdfEngine, setForcePdfJsForDocument } from '@/lib/pdfEngine';
import {
  clearCachedSecurityReport,
  getPdfSandboxStatus,
  scanDocumentSecurity,
  type PdfSecurityReport,
} from '@/lib/pdfSecurityScan';

function collectActiveAssetUrls(state: {
  library: FolioDocumentMeta[];
  sidecars: Record<string, DocumentSidecar>;
  history: Record<string, SidecarHistory>;
}): string[] {
  const urls: string[] = [];
  for (const doc of state.library) {
    if (doc.thumbnailDataUrl) urls.push(doc.thumbnailDataUrl);
  }
  const collectSidecar = (sc: DocumentSidecar | undefined) => {
    if (!sc) return;
    for (const im of sc.images) {
      if (im.dataUrl) urls.push(im.dataUrl);
    }
    for (const fp of sc.formulaPeeks) {
      if (fp.dataUrl) urls.push(fp.dataUrl);
    }
  };
  for (const sc of Object.values(state.sidecars)) {
    collectSidecar(sc);
  }
  for (const h of Object.values(state.history)) {
    for (const sc of h.past) collectSidecar(sc);
    for (const sc of h.future) collectSidecar(sc);
  }
  return urls;
}

function evictEpubDoc(docHash: string): void {
  void import('@/lib/epubEngine')
    .then(({ epubEngine }) => epubEngine.evictDocument(docHash))
    .catch(() => {});
}

const MAX_HISTORY = 40;

interface SidecarHistory {
  past: DocumentSidecar[];
  future: DocumentSidecar[];
}

interface ToastMessage {
  id: number;
  text: string;
  action?: { label: string; onClick: () => void };
}

export interface ScreenshotDraft {
  docHash: string;
  pageId: string;
  visualNum: number;
  entry: import('@/types/folio').PageEntry;
  rectNorm: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

interface FolioState {
  initialized: boolean;
  screen: AppScreen;
  mode: AppMode;
  library: FolioDocumentMeta[];
  collections: string[];
  activeCollection: string;
  openTabs: string[]; // docHashes
  activeDocHash: string | null;
  sidecars: Record<string, DocumentSidecar>;
  history: Record<string, SidecarHistory>;
  preferences: AppPreferences;

  // Tool & UI panel states
  studyTool: StudyToolId;
  editTool: EditToolId;
  activeStamp: StampKind;
  defaultTextFont: TextFontChoice;
  defaultTextSizePt: number;
  defaultTextColor: string | null;
  scratchpadOpen: boolean;
  tocOpen: boolean;
  comfortOpen: boolean;
  appearanceStudioOpen: boolean;
  searchOpen: boolean;
  searchGlobalMode: boolean;
  searchInitialQuery: string;
  lastDarkThemeId: AppPreferences['themeId'];
  lastLightThemeId: AppPreferences['themeId'];
  commandPaletteOpen: boolean;
  shortcutsModalOpen: boolean;
  pageOrganizerOpen: boolean;
  exportModalOpen: boolean;
  exportSelectedKeys: string[] | null;
  bookZenMode: boolean;
  hudVisible: boolean;
  screenshotMode: boolean;
  screenshotDraft: ScreenshotDraft | null;
  securityReports: Record<string, PdfSecurityReport>;
  dismissedSecurityBanners: Record<string, boolean>;
  quarantinedDocs: Record<string, boolean>;
  safeModeDocs: Record<string, boolean>;
  selectedTextBoxId: string | null;
  selectedElement: SelectedElement | null;
  draftTextSnapshots: Record<string, DocumentSidecar>;
  pendingSearchJump: { docHash: string; pageNum: number; query: string } | null;
  scrollRestoreNonce: number;
  toast: ToastMessage | null;

  // Actions
  setInitialized: (val: boolean) => void;
  setScreen: (screen: AppScreen) => void;
  setMode: (mode: AppMode) => void;
  setActiveCollection: (collection: string) => void;
  setCollections: (collections: string[]) => void;
  addCollection: (name: string) => void;
  renameCollection: (oldName: string, newName: string) => void;
  deleteCollection: (name: string) => void;
  moveDocumentToCollection: (docHash: string, collection: string) => void;
  reorderLibraryDoc: (dragDocHash: string, targetDocHash: string) => void;
  setLibrary: (docs: FolioDocumentMeta[]) => void;
  upsertLibraryDoc: (doc: FolioDocumentMeta) => void;
  replaceMigratedDoc: (oldDocHash: string, migratedDoc: FolioDocumentMeta) => void;
  removeLibraryDoc: (docHash: string) => Promise<void>;

  openDocument: (docHash: string, targetPage?: number) => Promise<void>;
  closeTab: (docHash: string) => void;
  goToDesk: () => void;

  // Sidecar mutations (undoable)
  getActiveSidecar: () => DocumentSidecar | null;
  mutateSidecar: (
    docHash: string,
    updater: (prev: DocumentSidecar) => DocumentSidecar,
    recordHistory?: boolean
  ) => void;
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;

  setCurrentPage: (
    docHash: string,
    pageNum: number,
    totalPages?: number,
    scrollPageOffset?: number
  ) => void;
  setScrollPageOffset: (docHash: string, scrollPageOffset: number) => void;
  setZoom: (docHash: string, zoom: number) => void;
  adjustZoom: (docHash: string, delta: number) => void;
  toggleBookmark: (docHash: string, pdfPageNum: number) => void;

  addHighlight: (docHash: string, item: HighlightItem) => void;
  removeHighlight: (docHash: string, id: string, record?: boolean) => void;
  addStroke: (docHash: string, stroke: InkStroke) => void;
  removeStroke: (docHash: string, id: string, record?: boolean) => void;
  removeStrokes: (docHash: string, ids: string[], record?: boolean) => void;
  replacePageStrokes: (docHash: string, pageId: string, strokes: InkStroke[], record?: boolean) => void;

  recordHistorySnapshot: (docHash: string) => void;
  createDraftTextBox: (docHash: string, item: TextBoxItem) => void;
  discardIfEmptyTextBox: (docHash: string, id: string) => void;
  addTextBox: (docHash: string, item: TextBoxItem) => void;
  updateTextBox: (docHash: string, id: string, patch: Partial<TextBoxItem>, record?: boolean) => void;
  removeTextBox: (docHash: string, id: string, record?: boolean) => void;

  addMathNode: (docHash: string, item: MathNodeItem) => void;
  updateMathNode: (docHash: string, id: string, patch: Partial<MathNodeItem>, record?: boolean) => void;
  removeMathNode: (docHash: string, id: string, record?: boolean) => void;

  addNoteBox: (docHash: string, item: NoteBoxItem) => void;
  updateNoteBox: (docHash: string, id: string, patch: Partial<NoteBoxItem>, record?: boolean) => void;
  removeNoteBox: (docHash: string, id: string, record?: boolean) => void;

  addStamp: (docHash: string, item: StampItem) => void;
  updateStamp: (docHash: string, id: string, patch: Partial<StampItem>, record?: boolean) => void;
  removeStamp: (docHash: string, id: string, record?: boolean) => void;

  addWhiteout: (docHash: string, item: WhiteoutItem) => void;
  updateWhiteout: (docHash: string, id: string, patch: Partial<WhiteoutItem>, record?: boolean) => void;
  removeWhiteout: (docHash: string, id: string, record?: boolean) => void;

  addPastedImage: (docHash: string, item: PastedImageItem) => void;
  updatePastedImage: (docHash: string, id: string, patch: Partial<PastedImageItem>, record?: boolean) => void;
  removePastedImage: (docHash: string, id: string) => void;

  translateStroke: (docHash: string, id: string, dx: number, dy: number, record?: boolean) => void;
  deleteElement: (docHash: string, el: SelectedElement) => void;
  duplicateElement: (docHash: string, el: SelectedElement) => void;
  reorderElement: (docHash: string, el: SelectedElement, dir: 'front' | 'back') => void;
  nudgeSelectedElement: (dxNorm: number, dyNorm: number) => void;

  insertScratchPage: (docHash: string, afterPdfPageIndex: number, template?: PaperTemplateId) => void;
  setPageOrder: (docHash: string, order: PageEntry[]) => void;
  addFormulaPeek: (docHash: string, peek: FormulaPeekItem) => void;
  updateFormulaPeek: (docHash: string, id: string, patch: Partial<FormulaPeekItem>) => void;
  removeFormulaPeek: (docHash: string, id: string) => void;
  setScratchpadTemplate: (docHash: string, template: PaperTemplateId) => void;

  // Preferences
  loadInitialPreferences: () => Promise<void>;
  updatePreference: <K extends keyof AppPreferences>(key: K, value: AppPreferences[K]) => void;
  resetPreference: <K extends keyof AppPreferences>(key: K) => void;
  resetAllPreferences: () => void;

  // UI toggles
  setStudyTool: (tool: StudyToolId) => void;
  setEditTool: (tool: EditToolId) => void;
  setActiveStamp: (stamp: StampKind) => void;
  setDefaultTextStyle: (patch: {
    font?: TextFontChoice;
    fontSizePt?: number;
    color?: string | null;
  }) => void;
  setScratchpadOpen: (open: boolean) => void;
  setTocOpen: (open: boolean) => void;
  setComfortOpen: (open: boolean) => void;
  setAppearanceStudioOpen: (open: boolean) => void;
  openSearch: (globalMode: boolean, initialQuery?: string) => void;
  setSearchOpen: (open: boolean) => void;
  setSearchInitialQuery: (q: string) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setShortcutsModalOpen: (open: boolean) => void;
  setPageOrganizerOpen: (open: boolean) => void;
  openExportModal: (selectedKeys?: string[] | null) => void;
  setExportModalOpen: (open: boolean) => void;
  setBookZenMode: (zen: boolean) => void;
  setHudVisible: (visible: boolean) => void;
  setScreenshotMode: (active: boolean) => void;
  setScreenshotDraft: (draft: ScreenshotDraft | null) => void;
  dismissSecurityBanner: (docHash: string) => void;
  approveSafeViewOpen: (docHash: string) => Promise<void>;
  rejectQuarantinedDocument: (docHash: string) => Promise<void>;
  setSelectedTextBoxId: (id: string | null) => void;
  setSelectedElement: (el: SelectedElement | null) => void;
  setPendingSearchJump: (jump: { docHash: string; pageNum: number; query: string } | null) => void;
  showToast: (text: string, action?: { label: string; onClick: () => void }) => void;
  getActiveInkColor: (tool?: 'fine' | 'coral' | 'highlighter' | 'homework' | 'pen') => string;
}

const sidecarSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
let toastCounter = 1;
let openRequestSeq = 0;

function cancelPendingSave(docHash: string) {
  const existing = sidecarSaveTimers.get(docHash);
  if (existing) {
    clearTimeout(existing);
    sidecarSaveTimers.delete(docHash);
  }
}

function scheduleSaveSidecar(sidecar: DocumentSidecar) {
  cancelPendingSave(sidecar.docHash);
  const timer = setTimeout(() => {
    sidecarSaveTimers.delete(sidecar.docHash);
    void saveSidecar(sidecar);
  }, 180);
  sidecarSaveTimers.set(sidecar.docHash, timer);
}

/**
 * Cancels all pending debounced sidecar save timers and persists latest sidecar
 * + active document metadata immediately (used before window close / tab hide).
 */
export async function flushPendingSaves(): Promise<void> {
  const state = useFolioStore.getState();
  const pendingHashes = Array.from(sidecarSaveTimers.keys());
  const writes: Promise<void>[] = [];

  for (const hash of pendingHashes) {
    cancelPendingSave(hash);
    const sidecar = state.sidecars[hash];
    if (sidecar) {
      writes.push(saveSidecar(sidecar));
    }
  }

  if (state.activeDocHash) {
    const activeMeta = state.library.find((d) => d.docHash === state.activeDocHash);
    if (activeMeta) {
      writes.push(saveDocumentMeta(activeMeta));
    }
  }

  if (writes.length > 0) {
    await Promise.allSettled(writes);
  }
  await awaitPendingStorageWrites();
}

let deskIdleEvictTimer: ReturnType<typeof setTimeout> | null = null;
function cancelDeskIdleEvict() {
  if (deskIdleEvictTimer) {
    clearTimeout(deskIdleEvictTimer);
    deskIdleEvictTimer = null;
  }
}

export const useFolioStore = create<FolioState>((set, get) => ({
  initialized: false,
  screen: 'desk',
  mode: 'read',
  library: [],
  collections: [],
  activeCollection: 'All',
  openTabs: [],
  activeDocHash: null,
  sidecars: {},
  history: {},
  preferences: DEFAULT_PREFERENCES,

  studyTool: 'fine',
  editTool: 'select',
  activeStamp: 'check',
  defaultTextFont: 'sans',
  defaultTextSizePt: 14,
  defaultTextColor: null,
  scratchpadOpen: false,
  tocOpen: false,
  comfortOpen: false,
  appearanceStudioOpen: false,
  searchOpen: false,
  searchGlobalMode: true,
  searchInitialQuery: '',
  lastDarkThemeId: 'kyoto-moss',
  lastLightThemeId: 'warm-washi',
  commandPaletteOpen: false,
  shortcutsModalOpen: false,
  pageOrganizerOpen: false,
  exportModalOpen: false,
  exportSelectedKeys: null,
  bookZenMode: false,
  hudVisible: true,
  screenshotMode: false,
  screenshotDraft: null,
  securityReports: {},
  dismissedSecurityBanners: {},
  quarantinedDocs: {},
  safeModeDocs: {},
  selectedTextBoxId: null,
  selectedElement: null,
  draftTextSnapshots: {},
  pendingSearchJump: null,
  scrollRestoreNonce: 0,
  toast: null,

  setInitialized: (initialized) => set({ initialized }),
  setScreen: (screen) => set({ screen }),
  setMode: (mode) =>
    set((s) => ({
      mode,
      selectedTextBoxId: null,
      selectedElement: null,
      hudVisible: true,
      bookZenMode: mode === 'read' ? s.bookZenMode : false,
    })),
  setActiveCollection: (activeCollection) => set({ activeCollection }),
  setCollections: (collections) => {
    void saveCollections(collections);
    set({ collections });
  },
  addCollection: (name) => {
    const trimmed = name.trim();
    if (!trimmed || trimmed.toLowerCase() === 'all') return;
    set((s) => {
      const existing = s.collections.find((c) => c.toLowerCase() === trimmed.toLowerCase());
      if (existing) {
        return { activeCollection: existing };
      }
      const next = [...s.collections, trimmed];
      void saveCollections(next);
      return { collections: next, activeCollection: trimmed };
    });
  },
  renameCollection: (oldName, newName) => {
    const trimmed = newName.trim();
    if (!trimmed || trimmed.toLowerCase() === 'all' || trimmed === oldName) return;
    set((s) => {
      const nextCollections = s.collections.map((c) => (c === oldName ? trimmed : c));
      const unique = Array.from(new Set(nextCollections));
      void saveCollections(unique);
      const nextLib = s.library.map((d) => {
        if (d.collection !== oldName) return d;
        const updated = { ...d, collection: trimmed };
        void saveDocumentMeta(updated);
        return updated;
      });
      return {
        collections: unique,
        library: nextLib,
        activeCollection: s.activeCollection === oldName ? trimmed : s.activeCollection,
      };
    });
  },
  deleteCollection: (name) => {
    set((s) => {
      const nextCollections = s.collections.filter((c) => c !== name);
      void saveCollections(nextCollections);
      // Never delete PDFs inside the collection — simply unassign them so they remain under "All"
      const nextLib = s.library.map((d) => {
        if (d.collection !== name) return d;
        const updated = { ...d, collection: '' };
        void saveDocumentMeta(updated);
        return updated;
      });
      return {
        collections: nextCollections,
        library: nextLib,
        activeCollection: s.activeCollection === name ? 'All' : s.activeCollection,
      };
    });
  },
  moveDocumentToCollection: (docHash, collection) => {
    set((s) => {
      const target = collection.trim();
      const nextCollections =
        target && !s.collections.includes(target)
          ? [...s.collections, target]
          : s.collections;
      if (nextCollections !== s.collections) void saveCollections(nextCollections);
      const nextLib = s.library.map((d) => {
        if (d.docHash !== docHash) return d;
        const updated = { ...d, collection: target };
        void saveDocumentMeta(updated);
        return updated;
      });
      return { collections: nextCollections, library: nextLib };
    });
  },
  reorderLibraryDoc: (dragDocHash, targetDocHash) => {
    if (dragDocHash === targetDocHash) return;
    set((s) => {
      const ordered = sortLibraryDocs(s.library);
      const fromIdx = ordered.findIndex((d) => d.docHash === dragDocHash);
      const toIdx = ordered.findIndex((d) => d.docHash === targetDocHash);
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return {};

      const copy = [...ordered];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);

      const reindexed = copy.map((doc, idx) => {
        if (doc.sortOrder === idx) return doc;
        const updated = { ...doc, sortOrder: idx };
        void saveDocumentMeta(updated);
        return updated;
      });
      return { library: reindexed };
    });
  },
  setLibrary: (library) => set({ library: sortLibraryDocs(library) }),
  upsertLibraryDoc: (doc) => {
    set((s) => {
      const existing = s.library.find((d) => d.docHash === doc.docHash);
      const minSort = s.library.reduce(
        (acc, d) => (typeof d.sortOrder === 'number' ? Math.min(acc, d.sortOrder) : acc),
        0
      );
      const hasCustomSort = s.library.some((d) => typeof d.sortOrder === 'number');
      const normalizedDoc: FolioDocumentMeta = existing
        ? { ...doc, sortOrder: existing.sortOrder ?? doc.sortOrder }
        : hasCustomSort && doc.sortOrder === undefined
        ? { ...doc, sortOrder: minSort - 1 }
        : doc;
      void saveDocumentMeta(normalizedDoc);

      const next = existing
        ? s.library.map((d) => (d.docHash === doc.docHash ? normalizedDoc : d))
        : [normalizedDoc, ...s.library];
      return { library: sortLibraryDocs(next) };
    });
  },
  replaceMigratedDoc: (oldDocHash, migratedDoc) => {
    cancelPendingSave(oldDocHash);
    pdfEngine.evictDocument(oldDocHash);
    evictEpubDoc(oldDocHash);
    set((s) => {
      const nextLib = sortLibraryDocs([
        migratedDoc,
        ...s.library.filter(
          (d) => d.docHash !== oldDocHash && d.docHash !== migratedDoc.docHash
        ),
      ]);
      const nextTabs = Array.from(
        new Set(s.openTabs.map((h) => (h === oldDocHash ? migratedDoc.docHash : h)))
      );
      const nextSidecars = { ...s.sidecars };
      if (nextSidecars[oldDocHash] && !nextSidecars[migratedDoc.docHash]) {
        nextSidecars[migratedDoc.docHash] = {
          ...nextSidecars[oldDocHash],
          docHash: migratedDoc.docHash,
        };
      }
      delete nextSidecars[oldDocHash];
      const nextHistory = { ...s.history };
      if (nextHistory[oldDocHash] && !nextHistory[migratedDoc.docHash]) {
        nextHistory[migratedDoc.docHash] = nextHistory[oldDocHash];
      }
      delete nextHistory[oldDocHash];
      return {
        library: nextLib,
        openTabs: nextTabs,
        activeDocHash:
          s.activeDocHash === oldDocHash ? migratedDoc.docHash : s.activeDocHash,
        sidecars: nextSidecars,
        history: nextHistory,
      };
    });
  },
  removeLibraryDoc: async (docHash) => {
    cancelPendingSave(docHash);
    pdfEngine.evictDocument(docHash);
    evictEpubDoc(docHash);
    await deleteDocumentCompletely(docHash);
    set((s) => {
      const openTabs = s.openTabs.filter((h) => h !== docHash);
      const activeDocHash =
        s.activeDocHash === docHash ? (openTabs[0] ?? null) : s.activeDocHash;
      const nextSidecars = { ...s.sidecars };
      delete nextSidecars[docHash];
      const nextHistory = { ...s.history };
      delete nextHistory[docHash];
      const nextReports = { ...s.securityReports };
      delete nextReports[docHash];
      const nextQuarantined = { ...s.quarantinedDocs };
      delete nextQuarantined[docHash];
      const nextSafeMode = { ...s.safeModeDocs };
      delete nextSafeMode[docHash];
      clearCachedSecurityReport(docHash);
      return {
        library: s.library.filter((d) => d.docHash !== docHash),
        openTabs,
        activeDocHash,
        sidecars: nextSidecars,
        history: nextHistory,
        securityReports: nextReports,
        quarantinedDocs: nextQuarantined,
        safeModeDocs: nextSafeMode,
        screen: activeDocHash ? s.screen : 'desk',
      };
    });
    pruneUnusedBlobUrls(collectActiveAssetUrls(get()));
  },

  openDocument: async (docHash, targetPage) => {
    const reqId = ++openRequestSeq;
    const state = get();
    const meta = state.library.find((d) => d.docHash === docHash);

    // Pre-parse security gate: run deep scan BEFORE mounting PdfViewport or opening in PDFium/PDF.js
    const [loadedSidecar, report] = await Promise.all([
      state.sidecars[docHash] ? Promise.resolve(state.sidecars[docHash]) : loadSidecar(docHash),
      scanDocumentSecurity(docHash).catch(() => null),
    ]);
    if (reqId !== openRequestSeq) {
      return;
    }

    let sidecar = loadedSidecar;
    if (targetPage && Number.isFinite(targetPage) && targetPage >= 1) {
      sidecar = { ...sidecar, currentPage: targetPage, scrollPageOffset: 0 };
    }

    const alreadyApprovedSafe = Boolean(get().safeModeDocs[docHash]);
    const shouldQuarantine = Boolean(report && report.riskLevel === 'high' && !alreadyApprovedSafe);

    // Smart Auto-Mode Detection: EPUBs always open in Read mode; landscape slide decks in Study mode; portrait books in Read mode
    const isEpub = meta?.format === 'epub';
    const isSlideDeck = !isEpub && meta ? meta.aspectRatio > 1.15 : false;
    const autoMode: AppMode = isSlideDeck ? 'study' : 'read';

    const updatedMeta: FolioDocumentMeta | undefined = meta
      ? { ...meta, lastOpenedAt: Date.now() }
      : undefined;
    if (updatedMeta) void saveDocumentMeta(updatedMeta);

    set((s) => ({
      screen: 'reader',
      mode: autoMode,
      activeDocHash: docHash,
      openTabs: s.openTabs.includes(docHash) ? s.openTabs : [...s.openTabs, docHash],
      sidecars: { ...s.sidecars, [docHash]: sidecar },
      library: updatedMeta
        ? s.library.map((d) => (d.docHash === docHash ? updatedMeta : d))
        : s.library,
      securityReports: report
        ? { ...s.securityReports, [docHash]: report }
        : s.securityReports,
      quarantinedDocs: shouldQuarantine
        ? { ...s.quarantinedDocs, [docHash]: true }
        : (() => {
            if (!s.quarantinedDocs[docHash]) return s.quarantinedDocs;
            const next = { ...s.quarantinedDocs };
            delete next[docHash];
            return next;
          })(),
      scratchpadOpen: !shouldQuarantine && isSlideDeck && s.preferences.autoOpenScratchpadForSlides,
      hudVisible: true,
      bookZenMode: false,
      selectedTextBoxId: null,
      selectedElement: null,
      scrollRestoreNonce: s.scrollRestoreNonce + 1,
    }));

    cancelDeskIdleEvict();
    // Keep only the active document resident in PDFium / PDF.js; local range reads reopen inactive tabs fast
    const prevActive = state.activeDocHash;
    if (prevActive && prevActive !== docHash) {
      pdfEngine.cleanupDocument(prevActive, true);
    }
    if (shouldQuarantine || isEpub) {
      pdfEngine.evictDocument(docHash);
      pdfEngine.pruneInactiveDocuments([], 0);
      if (shouldQuarantine && isEpub) {
        evictEpubDoc(docHash);
      }
    } else {
      pdfEngine.pruneInactiveDocuments([docHash], 1);
    }
  },

  closeTab: (docHash) => {
    const flushPromise = flushPendingSaves();
    pdfEngine.evictDocument(docHash);
    evictEpubDoc(docHash);
    set((s) => {
      const nextTabs = s.openTabs.filter((t) => t !== docHash);
      const nextHistory = { ...s.history };
      delete nextHistory[docHash];
      const nextSidecars = { ...s.sidecars };
      delete nextSidecars[docHash];
      const nextReports = { ...s.securityReports };
      delete nextReports[docHash];
      const nextQuarantined = { ...s.quarantinedDocs };
      delete nextQuarantined[docHash];
      const nextSafeMode = { ...s.safeModeDocs };
      delete nextSafeMode[docHash];

      if (nextTabs.length === 0) {
        pdfEngine.pruneInactiveDocuments([], 0);
        return {
          openTabs: [],
          activeDocHash: null,
          screen: 'desk',
          history: nextHistory,
          sidecars: nextSidecars,
          securityReports: nextReports,
          quarantinedDocs: nextQuarantined,
          safeModeDocs: nextSafeMode,
        };
      }
      const nextActive =
        s.activeDocHash === docHash ? nextTabs[nextTabs.length - 1] : s.activeDocHash;
      const keepHashes = nextActive
        ? [nextActive, ...nextTabs.filter((t) => t !== nextActive).reverse()]
        : [];
      pdfEngine.pruneInactiveDocuments(keepHashes, 1);
      return {
        openTabs: nextTabs,
        activeDocHash: nextActive,
        history: nextHistory,
        sidecars: nextSidecars,
        securityReports: nextReports,
        quarantinedDocs: nextQuarantined,
        safeModeDocs: nextSafeMode,
        scrollRestoreNonce: s.scrollRestoreNonce + 1,
      };
    });
    // Wait until pending sidecar saves finish dehydrating blob: -> folio-asset:// before revoking
    void flushPromise.finally(() => {
      const live = get();
      if (!live.openTabs.includes(docHash)) {
        evictSidecarSnapshotCache(docHash);
      }
      pruneUnusedBlobUrls(collectActiveAssetUrls(live));
    });
  },

  goToDesk: () => {
    void flushPendingSaves();
    const active = get().activeDocHash;
    pdfEngine.pruneInactiveDocuments(active ? [active] : [], 1);
    if (active) {
      pdfEngine.cleanupDocument(active, false);
    }
    cancelDeskIdleEvict();
    deskIdleEvictTimer = setTimeout(() => {
      deskIdleEvictTimer = null;
      if (get().screen === 'desk') {
        pdfEngine.pruneInactiveDocuments([], 0);
      }
    }, 15_000);
    set({ screen: 'desk', comfortOpen: false, selectedTextBoxId: null });
  },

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
    const nextFuture = current ? [current, ...hist.future.slice(0, MAX_HISTORY - 1)] : hist.future;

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
    const nextPast = current ? [...hist.past.slice(-(MAX_HISTORY - 1)), current] : hist.past;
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

    s.mutateSidecar(
      docHash,
      (prev) => {
        const prevOffset = prev.scrollPageOffset ?? 0;
        const offsetChanged =
          nextOffset !== undefined && Math.abs(prevOffset - nextOffset) >= 0.005;
        if (prev.currentPage === clamped && !offsetChanged) {
          return prev;
        }
        return {
          ...prev,
          currentPage: clamped,
          ...(nextOffset !== undefined ? { scrollPageOffset: nextOffset } : {}),
        };
      },
      false
    );
    if (meta && (meta.currentPage !== clamped || meta.progress !== progress)) {
      const updated = { ...meta, currentPage: clamped, progress };
      void saveDocumentMeta(updated);
      set((st) => ({
        library: st.library.map((d) => (d.docHash === docHash ? updated : d)),
      }));
    }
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
    get().mutateSidecar(docHash, (prev) => ({ ...prev, zoom: clamped }), false);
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
        return { ...prev, zoom: clamped };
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
      (p) => ({
        ...p,
        highlights: p.highlights.filter((h) => h.id !== id),
      }),
      record
    ),

  addStroke: (docHash, stroke) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, strokes: [...p.strokes, stroke] })),
  removeStroke: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        strokes: p.strokes.filter((st) => st.id !== id),
      }),
      record
    ),
  removeStrokes: (docHash, ids, record = true) => {
    if (ids.length === 0) return;
    const setIds = new Set(ids);
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        strokes: p.strokes.filter((st) => !setIds.has(st.id)),
      }),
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
        textBoxes: sidecar.textBoxes.filter((t) => t.id !== id),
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
      // First real typing in a newly created draft box -> commit single pre-creation snapshot onto Undo stack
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
      (p) => ({
        ...p,
        textBoxes: p.textBoxes.map((tb) => (tb.id === id ? { ...tb, ...patch } : tb)),
      }),
      record
    );
  },
  removeTextBox: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        textBoxes: p.textBoxes.filter((tb) => tb.id !== id),
      }),
      record
    ),

  addMathNode: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, mathNodes: [...p.mathNodes, item] })),
  updateMathNode: (docHash, id, patch, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        mathNodes: p.mathNodes.map((m) => (m.id === id ? { ...m, ...patch } : m)),
      }),
      record
    ),
  removeMathNode: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        mathNodes: p.mathNodes.filter((m) => m.id !== id),
      }),
      record
    ),

  addNoteBox: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, noteBoxes: [...p.noteBoxes, item] })),
  updateNoteBox: (docHash, id, patch, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        noteBoxes: p.noteBoxes.map((n) => (n.id === id ? { ...n, ...patch } : n)),
      }),
      record
    ),
  removeNoteBox: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        noteBoxes: p.noteBoxes.filter((n) => n.id !== id),
      }),
      record
    ),

  addStamp: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, stamps: [...p.stamps, item] })),
  updateStamp: (docHash, id, patch, record = false) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        stamps: p.stamps.map((st) => (st.id === id ? { ...st, ...patch } : st)),
      }),
      record
    ),
  removeStamp: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        stamps: p.stamps.filter((st) => st.id !== id),
      }),
      record
    ),

  addWhiteout: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, whiteouts: [...p.whiteouts, item] })),
  updateWhiteout: (docHash, id, patch, record = false) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        whiteouts: p.whiteouts.map((w) => (w.id === id ? { ...w, ...patch } : w)),
      }),
      record
    ),
  removeWhiteout: (docHash, id, record = true) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        whiteouts: p.whiteouts.filter((w) => w.id !== id),
      }),
      record
    ),

  addPastedImage: (docHash, item) =>
    get().mutateSidecar(docHash, (p) => ({ ...p, images: [...p.images, item] })),
  updatePastedImage: (docHash, id, patch, record = false) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        images: p.images.map((im) => (im.id === id ? { ...im, ...patch } : im)),
      }),
      record
    ),
  removePastedImage: (docHash, id) =>
    get().mutateSidecar(docHash, (p) => ({
      ...p,
      images: p.images.filter((im) => im.id !== id),
    })),

  translateStroke: (docHash, id, dx, dy, record = false) =>
    get().mutateSidecar(
      docHash,
      (p) => ({
        ...p,
        strokes: p.strokes.map((st) =>
          st.id === id
            ? {
                ...st,
                points: st.points.map(([px, py, pr]) => [
                  Math.max(0, Math.min(1, px + dx)),
                  Math.max(0, Math.min(1, py + dy)),
                  pr,
                ]),
              }
            : st
        ),
      }),
      record
    ),

  deleteElement: (docHash, el) => {
    const s = get();
    s.mutateSidecar(docHash, (p) => {
      switch (el.kind) {
        case 'text':
          return { ...p, textBoxes: p.textBoxes.filter((x) => x.id !== el.id) };
        case 'math':
          return { ...p, mathNodes: p.mathNodes.filter((x) => x.id !== el.id) };
        case 'stamp':
          return { ...p, stamps: p.stamps.filter((x) => x.id !== el.id) };
        case 'whiteout':
          return { ...p, whiteouts: p.whiteouts.filter((x) => x.id !== el.id) };
        case 'image':
          return { ...p, images: p.images.filter((x) => x.id !== el.id) };
        case 'stroke':
          return { ...p, strokes: p.strokes.filter((x) => x.id !== el.id) };
        case 'highlight':
          return { ...p, highlights: p.highlights.filter((x) => x.id !== el.id) };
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
              { ...src, id: newId, x: Math.min(0.9, src.x + off), y: Math.min(0.92, src.y + off), createdAt: Date.now() },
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
              { ...src, id: newId, x: Math.min(0.9, src.x + off), y: Math.min(0.92, src.y + off), createdAt: Date.now() },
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
              { ...src, id: newId, x: Math.min(0.94, src.x + off), y: Math.min(0.94, src.y + off), createdAt: Date.now() },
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
              { ...src, id: newId, x: Math.min(0.9, src.x + off), y: Math.min(0.9, src.y + off), createdAt: Date.now() },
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
              { ...src, id: newId, x: Math.min(0.88, src.x + off), y: Math.min(0.88, src.y + off), createdAt: Date.now() },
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
    const moveItem = <T extends { id: string }>(arr: T[]): T[] => {
      const idx = arr.findIndex((x) => x.id === el.id);
      if (idx < 0) return arr;
      const item = arr[idx];
      const rest = arr.filter((_, i) => i !== idx);
      return dir === 'front' ? [...rest, item] : [item, ...rest];
    };
    get().mutateSidecar(docHash, (p) => {
      switch (el.kind) {
        case 'text':
          return { ...p, textBoxes: moveItem(p.textBoxes) };
        case 'math':
          return { ...p, mathNodes: moveItem(p.mathNodes) };
        case 'stamp':
          return { ...p, stamps: moveItem(p.stamps) };
        case 'whiteout':
          return { ...p, whiteouts: moveItem(p.whiteouts) };
        case 'image':
          return { ...p, images: moveItem(p.images) };
        case 'stroke':
          return { ...p, strokes: moveItem(p.strokes) };
        case 'highlight':
          return { ...p, highlights: moveItem(p.highlights) };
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
        case 'text':
          return {
            ...p,
            textBoxes: p.textBoxes.map((x) =>
              x.id === el.id ? { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) } : x
            ),
          };
        case 'math':
          return {
            ...p,
            mathNodes: p.mathNodes.map((x) =>
              x.id === el.id ? { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) } : x
            ),
          };
        case 'stamp':
          return {
            ...p,
            stamps: p.stamps.map((x) =>
              x.id === el.id ? { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) } : x
            ),
          };
        case 'whiteout':
          return {
            ...p,
            whiteouts: p.whiteouts.map((x) =>
              x.id === el.id ? { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) } : x
            ),
          };
        case 'image':
          return {
            ...p,
            images: p.images.map((x) =>
              x.id === el.id ? { ...x, x: clamp01(x.x + dxNorm), y: clamp01(x.y + dyNorm) } : x
            ),
          };
        case 'stroke':
          return {
            ...p,
            strokes: p.strokes.map((st) =>
              st.id === el.id
                ? {
                    ...st,
                    points: st.points.map(([px, py, pr]) => [
                      Math.max(0, Math.min(1, px + dxNorm)),
                      Math.max(0, Math.min(1, py + dyNorm)),
                      pr,
                    ]),
                  }
                : st
            ),
          };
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
        const copy = [...pageOrder];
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
      (prev) => ({
        ...prev,
        formulaPeeks: prev.formulaPeeks.map((fp) => (fp.id === id ? { ...fp, ...patch } : fp)),
      }),
      false
    ),

  removeFormulaPeek: (docHash, id) =>
    get().mutateSidecar(docHash, (prev) => ({
      ...prev,
      formulaPeeks: prev.formulaPeeks.filter((fp) => fp.id !== id),
    })),

  setScratchpadTemplate: (docHash, template) =>
    get().mutateSidecar(docHash, (prev) => ({ ...prev, scratchpadTemplate: template }), false),

  loadInitialPreferences: async () => {
    const [prefs, docs, storedCollections] = await Promise.all([
      loadPreferences(),
      loadAllDocumentMetas(),
      loadCollections(),
    ]);
    applyThemeToDocument(prefs);
    const loadedTheme = getThemeById(prefs.themeId);
    set({
      preferences: prefs,
      library: docs,
      collections: storedCollections ?? [],
      ...(loadedTheme.isDark
        ? { lastDarkThemeId: loadedTheme.id }
        : { lastLightThemeId: loadedTheme.id }),
    });
  },

  updatePreference: (key, value) => {
    set((s) => {
      const next: AppPreferences = { ...s.preferences, [key]: value };
      let lastDarkThemeId = s.lastDarkThemeId;
      let lastLightThemeId = s.lastLightThemeId;
      if (key === 'themeId') {
        const theme = getThemeById(next.themeId);
        if (theme.isDark) lastDarkThemeId = theme.id;
        else if (theme.id !== 'kindle-eink') lastLightThemeId = theme.id;
        if (next.syncPageToTheme) {
          next.opticalFilter = theme.defaultOpticalFilter;
        }
      }
      applyThemeToDocument(next);
      void savePreferences(next);
      return { preferences: next, lastDarkThemeId, lastLightThemeId };
    });
  },

  resetPreference: (key) => {
    get().updatePreference(key, DEFAULT_PREFERENCES[key]);
  },

  resetAllPreferences: () => {
    applyThemeToDocument(DEFAULT_PREFERENCES);
    void savePreferences(DEFAULT_PREFERENCES);
    set({ preferences: DEFAULT_PREFERENCES });
  },

  setStudyTool: (studyTool) => set({ studyTool, selectedElement: null, selectedTextBoxId: null }),
  setEditTool: (editTool) => set({ editTool, selectedTextBoxId: null, selectedElement: null }),
  setActiveStamp: (activeStamp) => set({ activeStamp }),
  setDefaultTextStyle: (patch) =>
    set((s) => ({
      defaultTextFont: patch.font ?? s.defaultTextFont,
      defaultTextSizePt: patch.fontSizePt ?? s.defaultTextSizePt,
      defaultTextColor:
        patch.color !== undefined ? patch.color : s.defaultTextColor,
    })),
  setScratchpadOpen: (scratchpadOpen) => set({ scratchpadOpen }),
  setTocOpen: (tocOpen) => set({ tocOpen }),
  setComfortOpen: (comfortOpen) => set({ comfortOpen }),
  setAppearanceStudioOpen: (appearanceStudioOpen) =>
    set({ appearanceStudioOpen, comfortOpen: false }),
  openSearch: (globalMode, initialQuery = '') =>
    set({ searchOpen: true, searchGlobalMode: globalMode, searchInitialQuery: initialQuery }),
  setSearchOpen: (searchOpen) =>
    set((s) => ({
      searchOpen,
      searchInitialQuery: searchOpen ? s.searchInitialQuery : '',
    })),
  setSearchInitialQuery: (searchInitialQuery) => set({ searchInitialQuery }),
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
  setShortcutsModalOpen: (shortcutsModalOpen) => set({ shortcutsModalOpen }),
  setPageOrganizerOpen: (pageOrganizerOpen) => set({ pageOrganizerOpen }),
  openExportModal: (selectedKeys = null) =>
    set({
      exportModalOpen: true,
      exportSelectedKeys: selectedKeys && selectedKeys.length > 0 ? selectedKeys : null,
    }),
  setExportModalOpen: (exportModalOpen) =>
    set((s) => ({
      exportModalOpen,
      exportSelectedKeys: exportModalOpen ? s.exportSelectedKeys : null,
    })),
  setBookZenMode: (bookZenMode) => set({ bookZenMode, hudVisible: !bookZenMode }),
  setHudVisible: (hudVisible) => set({ hudVisible }),
  setScreenshotMode: (screenshotMode) =>
    set({
      screenshotMode,
      ...(screenshotMode ? { screenshotDraft: null } : {}),
    }),
  setScreenshotDraft: (screenshotDraft) =>
    set({
      screenshotDraft,
      ...(screenshotDraft ? { screenshotMode: false } : {}),
    }),
  dismissSecurityBanner: (docHash) =>
    set((s) => ({
      dismissedSecurityBanners: { ...s.dismissedSecurityBanners, [docHash]: true },
    })),
  approveSafeViewOpen: async (docHash) => {
    const state = get();
    const meta = state.library.find((d) => d.docHash === docHash);
    const isEpub = meta?.format === 'epub';
    let updatedMeta = meta;

    if (isEpub) {
      if (meta && meta.pageCount < 1) {
        try {
          const { epubEngine } = await import('@/lib/epubEngine');
          const pkg = await epubEngine.loadPackage(docHash);
          if (!pkg || pkg.spine.length < 1) {
            epubEngine.evictDocument(docHash);
            get().showToast('Could not open EPUB: book contains zero readable chapters.');
            return;
          }
          updatedMeta = {
            ...meta,
            title: pkg.title || meta.title,
            author: pkg.author || meta.author,
            pageCount: pkg.spine.length,
            progress: Number((1 / Math.max(1, pkg.spine.length)).toFixed(2)),
            lastOpenedAt: Date.now(),
          };
          await saveDocumentMeta(updatedMeta);
        } catch (err) {
          get().showToast(`Could not open EPUB in Safe View: ${String(err)}`);
          return;
        }
      }
    } else {
      // Fail-closed: if desktop native PDFium fell back to in-process, route Safe View
      // through the memory-safe PDF.js Web Worker inside WebView2's sandbox instead.
      const sandboxStatus = await getPdfSandboxStatus().catch(() => null);
      if (sandboxStatus && sandboxStatus.mode === 'in-process-fallback') {
        setForcePdfJsForDocument(docHash, true);
        get().showToast(
          'OS PDF sandbox unavailable — routing Safe View through WebView2 PDF.js isolation.'
        );
      }

      // Hydrate page count & aspect ratio on demand if pre-parse quarantine skipped initial load
      if (meta && meta.pageCount < 1) {
        try {
          const doc = await pdfEngine.loadDocument(docHash, undefined, meta.fileSize, {
            safeMode: true,
          });
          if (!doc || doc.numPages < 1) {
            pdfEngine.evictDocument(docHash);
            get().showToast('Could not open PDF: file contains zero readable pages.');
            return;
          }
          const firstPage = await pdfEngine.getPageMeta(docHash, 1);
          updatedMeta = {
            ...meta,
            pageCount: doc.numPages,
            aspectRatio: firstPage.aspectRatio,
            progress: Number((1 / Math.max(1, doc.numPages)).toFixed(2)),
            lastOpenedAt: Date.now(),
          };
          await saveDocumentMeta(updatedMeta);
        } catch (err) {
          pdfEngine.evictDocument(docHash);
          get().showToast(`Could not open PDF in Safe View: ${String(err)}`);
          return;
        }
      }
    }

    set((s) => {
      const nextQuarantined = { ...s.quarantinedDocs };
      delete nextQuarantined[docHash];
      return {
        quarantinedDocs: nextQuarantined,
        safeModeDocs: { ...s.safeModeDocs, [docHash]: true },
        library: updatedMeta
          ? s.library.map((d) => (d.docHash === docHash ? updatedMeta! : d))
          : s.library,
        scrollRestoreNonce: s.scrollRestoreNonce + 1,
      };
    });
  },
  rejectQuarantinedDocument: async (docHash) => {
    await get().removeLibraryDoc(docHash);
    get().showToast('Removed high-risk document without opening it');
  },
  setSelectedTextBoxId: (selectedTextBoxId) => set({ selectedTextBoxId }),
  setSelectedElement: (selectedElement) =>
    set({
      selectedElement,
      selectedTextBoxId:
        selectedElement?.kind === 'text' ? selectedElement.id : null,
    }),
  setPendingSearchJump: (pendingSearchJump) => set({ pendingSearchJump }),
  showToast: (text, action) => {
    const id = ++toastCounter;
    set({ toast: { id, text, action } });
    setTimeout(() => {
      set((s) => (s.toast?.id === id ? { toast: null } : {}));
    }, action ? 5200 : 2400);
  },
  getActiveInkColor: (tool) => {
    const { preferences, studyTool } = get();
    const penSet = getPenSet(preferences.penSet);
    const theme = getThemeById(preferences.themeId);
    const target =
      tool ??
      (studyTool === 'highlighter'
        ? 'highlighter'
        : studyTool === 'coral'
          ? 'coral'
          : studyTool === 'homework'
            ? 'homework'
            : 'fine');
    if (target === 'coral') return theme.isDark ? theme.tokens.correction : penSet.coral;
    if (target === 'highlighter') return penSet.highlighter;
    if (target === 'pen' || target === 'homework')
      return theme.isDark ? theme.tokens.homework : penSet.fourth;
    return theme.isDark ? theme.tokens.ink : penSet.fine;
  },
}));
