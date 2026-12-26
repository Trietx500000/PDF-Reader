import { Suspense, lazy, useEffect, useRef } from 'react';
import {
  loadAllDocumentMetas,
  loadCollections,
  saveCollections,
} from '@/lib/storage';
import {
  listenForHostOpenedPdfs,
  openLaunchPdfsOnce,
  type ImportedPdfPayload,
} from '@/lib/fileBridge';
import { ensureSampleLibrary, importPdfPayload } from '@/lib/samplePdfs';
import { flushPendingSaves, useFolioStore } from '@/store/useFolioStore';
import { ComfortPopover } from '@/components/ComfortPopover';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';

const ReadingDesk = lazy(() =>
  import('@/components/ReadingDesk').then((m) => ({ default: m.ReadingDesk }))
);
const ReaderWorkspace = lazy(() =>
  import('@/components/ReaderWorkspace').then((m) => ({ default: m.ReaderWorkspace }))
);
const SettingsView = lazy(() =>
  import('@/components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const OcrModelManagerView = lazy(() =>
  import('@/components/OcrModelManagerView').then((m) => ({ default: m.OcrModelManagerView }))
);
const AppearanceStudioModal = lazy(() =>
  import('@/components/AppearanceStudioModal').then((m) => ({
    default: m.AppearanceStudioModal,
  }))
);
const SearchOverlay = lazy(() =>
  import('@/components/SearchOverlay').then((m) => ({ default: m.SearchOverlay }))
);
const CommandPalette = lazy(() =>
  import('@/components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);

export function App() {
  const initialized = useFolioStore((s) => s.initialized);
  const setInitialized = useFolioStore((s) => s.setInitialized);
  const loadInitialPreferences = useFolioStore((s) => s.loadInitialPreferences);
  const setLibrary = useFolioStore((s) => s.setLibrary);
  const setCollections = useFolioStore((s) => s.setCollections);
  const screen = useFolioStore((s) => s.screen);
  const toast = useFolioStore((s) => s.toast);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const onExportRef = useRef<() => void>(() => {});
  const onInsertPageRef = useRef<() => void>(() => {});
  const onJumpPageRef = useRef<(pageNum: number) => void>(() => {});

  useEffect(() => {
    let cancelled = false;
    let unlistenHostOpen: (() => void) | null = null;

    const openIncomingPdfs = async (payloads: ImportedPdfPayload[]) => {
      let lastImportedHash: string | null = null;
      const store = useFolioStore.getState();
      for (const item of payloads) {
        try {
          let migratedFromLegacy = false;
          const meta = await importPdfPayload(item, {
            deferIndexing: true,
            onMetaUpdated: (updated) => {
              if (!cancelled) useFolioStore.getState().upsertLibraryDoc(updated);
            },
            onMigrated: (oldHash, migrated) => {
              migratedFromLegacy = true;
              if (!cancelled) {
                useFolioStore.getState().replaceMigratedDoc(oldHash, migrated);
              }
            },
          });
          if (cancelled) return;
          if (meta.collection && !store.collections.includes(meta.collection)) {
            store.addCollection(meta.collection);
          }
          if (!migratedFromLegacy) {
            store.upsertLibraryDoc(meta);
          }
          lastImportedHash = meta.docHash;
        } catch (err) {
          if (!cancelled) {
            store.showToast(`Could not open "${item.fileName}": ${String(err)}`);
          }
        }
      }
      if (!cancelled && lastImportedHash) {
        await useFolioStore.getState().openDocument(lastImportedHash);
      }
    };

    const bootstrap = async () => {
      try {
        await loadInitialPreferences();
        if (cancelled) return;
        const copyToStore = useFolioStore.getState().preferences.copyImportedPdfs;
        const [existingMetas, storedCols, launchPdfs] = await Promise.all([
          loadAllDocumentMetas(),
          loadCollections(),
          openLaunchPdfsOnce(copyToStore),
        ]);
        if (cancelled) return;

        if (launchPdfs.length > 0) {
          setLibrary(existingMetas);
          if (storedCols === null) {
            const seededCols = Array.from(
              new Set(
                existingMetas
                  .map((d) => d.collection)
                  .filter((c) => c && c.trim() !== '')
              )
            );
            await saveCollections(seededCols);
            setCollections(seededCols);
          }
          await openIncomingPdfs(launchPdfs);
          setInitialized(true);

          // If first-ever launch happened via File Explorer, seed sample folios in background
          if (existingMetas.length === 0) {
            void ensureSampleLibrary().then((samples) => {
              if (cancelled) return;
              for (const sample of samples) {
                useFolioStore.getState().upsertLibraryDoc(sample);
              }
            });
          }
        } else {
          const docs =
            existingMetas.length > 0 ? existingMetas : await ensureSampleLibrary();
          if (cancelled) return;
          setLibrary(docs);
          if (storedCols === null) {
            const seeded = Array.from(
              new Set(docs.map((d) => d.collection).filter((c) => c && c.trim() !== ''))
            );
            await saveCollections(seeded);
            setCollections(seeded);
          }
        }
      } catch (err) {
        console.error('Folio bootstrap error:', err);
      } finally {
        if (!cancelled) {
          setInitialized(true);
        }
      }
    };

    void bootstrap();
    void listenForHostOpenedPdfs(
      (payloads) => {
        if (!cancelled) {
          void openIncomingPdfs(payloads);
        }
      },
      () => useFolioStore.getState().preferences.copyImportedPdfs
    ).then((fn) => {
      if (cancelled) fn();
      else unlistenHostOpen = fn;
    });

    return () => {
      cancelled = true;
      unlistenHostOpen?.();
    };
  }, [loadInitialPreferences, setCollections, setInitialized, setLibrary]);

  // Flush pending page/scroll/annotation saves on close, hide, or OS close request
  useEffect(() => {
    let unlistenClose: (() => void) | null = null;
    let disposed = false;
    let hiddenTrimTimer: ReturnType<typeof setTimeout> | null = null;

    const hasTauri =
      typeof window !== 'undefined' &&
      Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

    const setNativeMemoryLevel = (low: boolean) => {
      if (!hasTauri) return;
      void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('set_webview_memory_level', { low }))
        .catch(() => {});
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        void flushPendingSaves();
        if (hiddenTrimTimer) clearTimeout(hiddenTrimTimer);
        hiddenTrimTimer = setTimeout(() => {
          hiddenTrimTimer = null;
          if (document.visibilityState !== 'hidden') return;
          window.dispatchEvent(new CustomEvent('folio://release-gpu-surfaces'));
          const active = useFolioStore.getState().activeDocHash;
          if (active) {
            void import('@/lib/pdfEngine')
              .then(({ pdfEngine }) => {
                if (pdfEngine.hasLoadedDocument(active)) {
                  pdfEngine.cleanupDocument(active, false);
                }
              })
              .catch(() => {});
          }
          setNativeMemoryLevel(true);
        }, 5_000);
      } else {
        if (hiddenTrimTimer) {
          clearTimeout(hiddenTrimTimer);
          hiddenTrimTimer = null;
        }
        setNativeMemoryLevel(false);
      }
    };
    const handlePageHide = () => {
      void flushPendingSaves();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);

    if (hasTauri) {
      void (async () => {
        try {
          const { listen } = await import('@tauri-apps/api/event');
          const { invoke } = await import('@tauri-apps/api/core');
          const fn = await listen('folio://flush-before-close', async () => {
            try {
              await flushPendingSaves();
            } finally {
              await invoke('confirm_window_close').catch(() => {});
            }
          });
          if (disposed) fn();
          else unlistenClose = fn;
        } catch {
          // ignore outside Tauri
        }
      })();
    }

    return () => {
      disposed = true;
      if (hiddenTrimTimer) clearTimeout(hiddenTrimTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
      unlistenClose?.();
    };
  }, []);

  // Lower WebView2 memory target while idling on Desk; restore immediately in Reader
  useEffect(() => {
    const hasTauri =
      typeof window !== 'undefined' &&
      Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
    if (!hasTauri) return;

    const invokeLevel = (low: boolean) => {
      void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('set_webview_memory_level', { low }))
        .catch(() => {});
    };

    if (screen === 'desk') {
      const timer = setTimeout(() => invokeLevel(true), 15_000);
      return () => clearTimeout(timer);
    }
    invokeLevel(false);
    return undefined;
  }, [screen]);

  useKeyboardShortcuts({
    onNextPage: () => {
      const s = useFolioStore.getState();
      if (!s.activeDocHash) return;
      const cur = s.sidecars[s.activeDocHash]?.currentPage ?? 1;
      onJumpPageRef.current(cur + 1);
    },
    onPrevPage: () => {
      const s = useFolioStore.getState();
      if (!s.activeDocHash) return;
      const cur = s.sidecars[s.activeDocHash]?.currentPage ?? 1;
      onJumpPageRef.current(Math.max(1, cur - 1));
    },
    onInsertPageBelow: () => onInsertPageRef.current(),
  });

  if (!initialized) {
    return (
      <div
        className="h-full w-full flex flex-col items-center justify-center gap-2 text-xs"
        style={{ backgroundColor: 'var(--bg-desk)', color: 'var(--text-muted)' }}
      >
        <div
          className="w-6 h-6 rounded-full border-2 border-t-transparent animate-spin"
          style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
        />
        <span>Preparing your reading desk…</span>
      </div>
    );
  }

  return (
    <div className="h-full w-full relative overflow-hidden">
      <Suspense fallback={null}>
        {screen === 'desk' && <ReadingDesk />}
        {screen === 'reader' && (
          <ReaderWorkspace
            scrollContainerRef={scrollContainerRef}
            onExportRef={onExportRef}
            onInsertPageRef={onInsertPageRef}
            onJumpPageRef={onJumpPageRef}
          />
        )}
        {screen === 'settings' && <SettingsView />}
        {screen === 'ocr-models' && <OcrModelManagerView />}
      </Suspense>

      {/* Global Overlays */}
      <ComfortPopover />
      <Suspense fallback={null}>
        <AppearanceStudioModal />
        <SearchOverlay />
        <CommandPalette
          onInsertPageBelow={() => onInsertPageRef.current()}
          onExportPdf={() => onExportRef.current()}
        />
      </Suspense>

      {/* Quiet Tactile Toast */}
      {toast && (
        <div
          className="fixed top-14 left-1/2 -translate-x-1/2 z-[60] px-3.5 py-1.5 text-xs font-medium border folio-tray-shadow folio-radius-ui pointer-events-none"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-ink)',
          }}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}
