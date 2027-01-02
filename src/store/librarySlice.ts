import type { AppMode, DocumentSidecar, FolioDocumentMeta } from '@/types/folio';
import {
  deleteDocumentCompletely,
  evictSidecarSnapshotCache,
  loadSidecar,
  pruneUnusedBlobUrls,
  saveCollections,
  saveDocumentMeta,
  sortLibraryDocs,
} from '@/lib/storage';
import { pdfEngine } from '@/lib/pdfEngine';
import { clearCachedSecurityReport, scanDocumentSecurity } from '@/lib/pdfSecurityScan';
import {
  cancelDeskIdleEvict,
  cancelPendingMetaSave,
  cancelPendingSave,
  flushPendingSaves,
  scheduleDeskIdleEvict,
} from '@/store/saveScheduler';
import type { FolioSliceCreator, LibrarySlice, SidecarHistory } from '@/store/types';

export function collectActiveAssetUrls(state: {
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

export function evictEpubDoc(docHash: string): void {
  void import('@/lib/epubEngine')
    .then(({ epubEngine }) => epubEngine.evictDocument(docHash))
    .catch(() => {});
}

let openRequestSeq = 0;

export const createLibrarySlice: FolioSliceCreator<LibrarySlice> = (set, get) => ({
  library: [],
  collections: [],
  activeCollection: 'All',
  openTabs: [],
  activeDocHash: null,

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
        cancelPendingMetaSave(updated.docHash);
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
        cancelPendingMetaSave(updated.docHash);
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
        cancelPendingMetaSave(docHash);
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

      const copy = ordered.slice();
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);

      const reindexed = copy.map((doc, idx) => {
        if (doc.sortOrder === idx) return doc;
        const updated = { ...doc, sortOrder: idx };
        cancelPendingMetaSave(updated.docHash);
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
      cancelPendingMetaSave(normalizedDoc.docHash);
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

    // Smart Auto-Mode Detection: on mobile phones always open in Read mode (like ReadEra/Play Books);
    // on desktop, landscape slide decks open in Study mode and portrait books / EPUBs in Read mode.
    const isEpub = meta?.format === 'epub';
    const isNarrowMobile = typeof window !== 'undefined' && window.innerWidth < 768;
    const isSlideDeck = !isEpub && meta ? meta.aspectRatio > 1.15 : false;
    const autoMode: AppMode = !isNarrowMobile && isSlideDeck ? 'study' : 'read';

    const updatedMeta: FolioDocumentMeta | undefined = meta
      ? { ...meta, lastOpenedAt: Date.now() }
      : undefined;
    if (updatedMeta) {
      cancelPendingMetaSave(docHash);
      void saveDocumentMeta(updatedMeta);
    }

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
      scratchpadOpen:
        !isNarrowMobile &&
        !shouldQuarantine &&
        isSlideDeck &&
        s.preferences.autoOpenScratchpadForSlides,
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
    scheduleDeskIdleEvict(() => {
      if (get().screen === 'desk') {
        pdfEngine.pruneInactiveDocuments([], 0);
      }
    }, 15_000);
    set({ screen: 'desk', comfortOpen: false, selectedTextBoxId: null });
  },
});
