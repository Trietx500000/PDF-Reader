import { Suspense, lazy, useEffect, useRef } from 'react';
import {
  loadAllDocumentMetas,
  loadCollections,
  saveCollections,
} from '@/lib/storage';
import {
  listenForHostOpenedPdfs,
  MAX_DISK_PDF_BYTES,
  openLaunchPdfsOnce,
  pickPdfFiles,
  STREAM_INGEST_THRESHOLD_BYTES,
  streamBlobToDiskStore,
  type ImportedPdfPayload,
} from '@/lib/fileBridge';
import { computeStreamFingerprint } from '@/lib/fingerprint';
import { hasOpfsSupport, writeBlobToOpfs } from '@/lib/opfsStore';
import { isTauriRuntime } from '@/lib/platform';
import {
  ensureSampleLibrary,
  importPdfPayload,
  MAX_IMPORT_PDF_BYTES,
} from '@/lib/samplePdfs';
import { flushPendingSaves, useFolioStore } from '@/store/useFolioStore';
import { pdfEngine } from '@/lib/pdfEngine';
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
const ShortcutsModal = lazy(() =>
  import('@/components/ShortcutsModal').then((m) => ({ default: m.ShortcutsModal }))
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
  const globalFileInputRef = useRef<HTMLInputElement | null>(null);
  const openIncomingPdfsRef = useRef<(payloads: ImportedPdfPayload[]) => Promise<void>>(
    async () => {}
  );
  const onExportRef = useRef<() => void>(() => {});
  const onInsertPageRef = useRef<() => void>(() => {});
  const onJumpPageRef = useRef<(pageNum: number) => void>(() => {});
  const onRotatePageRef = useRef<(delta: 90 | -90) => void>(() => {});
  const onTotalPagesRef = useRef<number>(1);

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
    openIncomingPdfsRef.current = openIncomingPdfs;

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

    const hasTauri = isTauriRuntime();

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
          if (active && pdfEngine.hasLoadedDocument(active)) {
            pdfEngine.cleanupDocument(active, false);
          }
          setNativeMemoryLevel(true);
        }, 5_000);
      } else {
        if (hiddenTrimTimer) {
          clearTimeout(hiddenTrimTimer);
          hiddenTrimTimer = null;
        }
        window.dispatchEvent(new CustomEvent('folio://restore-gpu-surfaces'));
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
    if (!isTauriRuntime()) return;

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

  const handleToggleFullscreen = async () => {
    const store = useFolioStore.getState();
    if (isTauriRuntime()) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const isFs = await win.isFullscreen();
        const nextFs = !isFs;
        await win.setFullscreen(nextFs);
        if (store.screen === 'reader') {
          if (nextFs) store.setMode('read');
          store.setBookZenMode(nextFs);
        }
      } catch {
        // Ignore if window fullscreen API is unavailable on this platform
      }
      return;
    }
    if (typeof document !== 'undefined') {
      try {
        if (document.fullscreenElement) {
          await document.exitFullscreen();
          if (store.screen === 'reader') store.setBookZenMode(false);
        } else {
          await document.documentElement.requestFullscreen();
          if (store.screen === 'reader') {
            store.setMode('read');
            store.setBookZenMode(true);
          }
        }
      } catch {
        // Ignore rejected fullscreen requests
      }
    }
  };

  const handleGlobalFileInput = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const payloads: ImportedPdfPayload[] = [];
    const inTauri = isTauriRuntime();
    const maxAllowed = inTauri ? MAX_DISK_PDF_BYTES : MAX_IMPORT_PDF_BYTES;
    const store = useFolioStore.getState();
    let skipped = 0;
    let oversizedName: string | null = null;

    for (const file of Array.from(files)) {
      const lowerName = file.name.toLowerCase();
      const isEpub =
        lowerName.endsWith('.epub') || file.type === 'application/epub+zip';
      const isSupported =
        lowerName.endsWith('.pdf') || isEpub || file.type === 'application/pdf';
      if (!isSupported) {
        skipped++;
        continue;
      }
      if (file.size > maxAllowed) {
        oversizedName = file.name;
        continue;
      }
      if (file.size > STREAM_INGEST_THRESHOLD_BYTES && (inTauri || hasOpfsSupport())) {
        try {
          if (inTauri) {
            const ingested = await streamBlobToDiskStore(file, file.size);
            payloads.push({
              kind: 'disk',
              fileName: file.name,
              docHash: ingested.docHash,
              byteLength: ingested.byteLength,
            });
          } else {
            const docHash = await computeStreamFingerprint(file);
            await writeBlobToOpfs(docHash, file, isEpub ? 'epub' : 'pdf');
            payloads.push({
              kind: 'disk',
              fileName: file.name,
              docHash,
              byteLength: file.size,
            });
          }
        } catch (err) {
          payloads.push({
            kind: 'error',
            fileName: file.name,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      payloads.push({
        kind: 'memory',
        fileName: file.name,
        bytes: new Uint8Array(await file.arrayBuffer()),
      });
    }
    if (globalFileInputRef.current) globalFileInputRef.current.value = '';
    if (oversizedName) {
      store.showToast(
        `"${oversizedName}" exceeds the ${Math.round(maxAllowed / (1024 * 1024))} MB safety limit`
      );
    }
    if (payloads.length === 0 && skipped > 0 && !oversizedName) {
      store.showToast('Only PDF (.pdf) and EPUB (.epub) files can be imported onto your desk');
      return;
    }
    if (payloads.length > 0) {
      await openIncomingPdfsRef.current(payloads);
    }
  };

  useKeyboardShortcuts({
    onNextPage: () => {
      const s = useFolioStore.getState();
      if (!s.activeDocHash) return;
      const cur = s.sidecars[s.activeDocHash]?.currentPage ?? 1;
      const isSpread =
        s.mode === 'read' &&
        s.preferences.readLayout === 'spread' &&
        s.library.find((d) => d.docHash === s.activeDocHash)?.format !== 'epub';
      const step = isSpread ? 2 : 1;
      onJumpPageRef.current(Math.min(Math.max(1, onTotalPagesRef.current), cur + step));
    },
    onPrevPage: () => {
      const s = useFolioStore.getState();
      if (!s.activeDocHash) return;
      const cur = s.sidecars[s.activeDocHash]?.currentPage ?? 1;
      const isSpread =
        s.mode === 'read' &&
        s.preferences.readLayout === 'spread' &&
        s.library.find((d) => d.docHash === s.activeDocHash)?.format !== 'epub';
      const step = isSpread ? 2 : 1;
      onJumpPageRef.current(Math.max(1, cur - step));
    },
    onJumpToPage: (pageNum) => onJumpPageRef.current(pageNum),
    onGetTotalPages: () => onTotalPagesRef.current,
    onInsertPageBelow: () => onInsertPageRef.current(),
    onRotateCurrentPage: (delta) => onRotatePageRef.current(delta),
    onOpenFilePicker: () => {
      const s = useFolioStore.getState();
      if (s.screen === 'desk') {
        window.dispatchEvent(new CustomEvent('folio://open-file-picker'));
        return;
      }
      void pickPdfFiles(globalFileInputRef.current, {
        copyToStore: s.preferences.copyImportedPdfs,
      }).then((picked) => {
        if (picked && picked.length > 0) {
          void openIncomingPdfsRef.current(picked);
        }
      });
    },
    onScrollByViewport: (direction) => {
      const el = scrollContainerRef.current;
      if (!el) return;
      const amount = Math.max(120, Math.round(el.clientHeight * 0.85));
      el.scrollBy({ top: direction * amount, behavior: 'auto' });
    },
    onToggleFullscreen: () => {
      void handleToggleFullscreen();
    },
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
      <input
        ref={globalFileInputRef}
        type="file"
        accept=".pdf,.epub,application/pdf,application/epub+zip"
        multiple
        className="hidden"
        onChange={(e) => void handleGlobalFileInput(e.target.files)}
      />
      <Suspense fallback={null}>
        {screen === 'desk' && <ReadingDesk />}
        {screen === 'reader' && (
          <ReaderWorkspace
            scrollContainerRef={scrollContainerRef}
            onExportRef={onExportRef}
            onInsertPageRef={onInsertPageRef}
            onJumpPageRef={onJumpPageRef}
            onRotatePageRef={onRotatePageRef}
            onTotalPagesRef={onTotalPagesRef}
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
        <ShortcutsModal />
      </Suspense>

      {/* Quiet Tactile Toast with optional Undo action */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed left-1/2 -translate-x-1/2 z-[70] px-3.5 py-2 text-[13px] font-medium border folio-tray-shadow folio-radius-ui flex items-center gap-3 w-max ${
            toast.action ? 'pointer-events-auto' : 'pointer-events-none'
          }`}
          style={{
            top: 'calc(54px + var(--safe-top))',
            maxWidth: 'calc(100vw - 24px)',
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-ink)',
          }}
        >
          <span>{toast.text}</span>
          {toast.action && (
            <button
              type="button"
              onClick={() => {
                toast.action?.onClick();
              }}
              className="text-xs font-semibold px-2 py-0.5 folio-radius-ui folio-hover cursor-pointer"
              style={{ color: 'var(--accent)' }}
            >
              {toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
