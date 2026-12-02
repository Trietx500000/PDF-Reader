import { useEffect, useRef } from 'react';
import { loadCollections, saveCollections } from '@/lib/storage';
import { ensureSampleLibrary } from '@/lib/samplePdfs';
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
    const bootstrap = async () => {
      try {
        await loadInitialPreferences();
        const docs = await ensureSampleLibrary();
        const storedCols = await loadCollections();
        if (!cancelled) {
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
    return () => {
      cancelled = true;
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
