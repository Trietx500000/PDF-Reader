import { useEffect, useRef } from 'react';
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
import { ensureSampleLibrary, importPdfBytes } from '@/lib/samplePdfs';
import { useFolioStore } from '@/store/useFolioStore';
import { ReadingDesk } from '@/components/ReadingDesk';
import { ReaderWorkspace } from '@/components/ReaderWorkspace';
import { SettingsView } from '@/components/SettingsView';
import { ComfortPopover } from '@/components/ComfortPopover';
import { AppearanceStudioModal } from '@/components/AppearanceStudioModal';
import { SearchOverlay } from '@/components/SearchOverlay';
import { CommandPalette } from '@/components/CommandPalette';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';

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
          const meta = await importPdfBytes(item.bytes, {
            fileName: item.fileName,
            deferIndexing: true,
            onMetaUpdated: (updated) => {
              if (!cancelled) useFolioStore.getState().upsertLibraryDoc(updated);
            },
          });
          if (cancelled) return;
          if (meta.collection && !store.collections.includes(meta.collection)) {
            store.addCollection(meta.collection);
          }
          store.upsertLibraryDoc(meta);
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
        const [, existingMetas, storedCols, launchPdfs] = await Promise.all([
          loadInitialPreferences(),
          loadAllDocumentMetas(),
          loadCollections(),
          openLaunchPdfsOnce(),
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
    void listenForHostOpenedPdfs((payloads) => {
      if (!cancelled) {
        void openIncomingPdfs(payloads);
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenHostOpen = fn;
    });

    return () => {
      cancelled = true;
      unlistenHostOpen?.();
    };
  }, [loadInitialPreferences, setCollections, setInitialized, setLibrary]);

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

      {/* Global Overlays */}
      <ComfortPopover />
      <AppearanceStudioModal />
      <SearchOverlay />
      <CommandPalette
        onInsertPageBelow={() => onInsertPageRef.current()}
        onExportPdf={() => onExportRef.current()}
      />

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
