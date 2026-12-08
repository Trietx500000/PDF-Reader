import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { PageEntry } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import { TopBar } from '@/components/TopBar';
import { TocSidebar } from '@/components/TocSidebar';
import { PdfViewport } from '@/components/PdfViewport';
import { ScratchpadDrawer } from '@/components/ScratchpadDrawer';
import { StudyToolbar } from '@/components/StudyToolbar';
import { EditToolbar } from '@/components/EditToolbar';
import { FormulaPeekCard } from '@/components/FormulaPeekCard';
import { PageOrganizerModal } from '@/components/PageOrganizerModal';
import { MobileBottomBar } from '@/components/MobileBottomBar';

export const buildPageEntries = (
  pageCount: number,
  sidecar: ReturnType<typeof useFolioStore.getState>['sidecars'][string] | undefined
): PageEntry[] => {
  if (sidecar?.pageOrder && sidecar.pageOrder.length > 0) {
    return sidecar.pageOrder;
  }

  const entries: PageEntry[] = [];
  const inserted = sidecar?.insertedPages ?? [];
  for (let i = 0; i < pageCount; i++) {
    entries.push({
      key: `pdf:${i}`,
      kind: 'pdf',
      pdfPageIndex: i,
      rotation: 0,
    });
    const afterHere = inserted.filter((ins) => ins.afterPdfPageIndex === i);
    for (const ins of afterHere) {
      entries.push({
        key: `inserted:${ins.id}`,
        kind: 'inserted',
        insertedPage: ins,
        rotation: 0,
      });
    }
  }
  return entries;
};

interface ReaderWorkspaceProps {
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  onExportRef: React.MutableRefObject<() => void>;
  onInsertPageRef: React.MutableRefObject<() => void>;
  onJumpPageRef: React.MutableRefObject<(pageNum: number) => void>;
}

export const ReaderWorkspace: React.FC<ReaderWorkspaceProps> = ({
  scrollContainerRef,
  onExportRef,
  onInsertPageRef,
  onJumpPageRef,
}) => {
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const library = useFolioStore((s) => s.library);
  const sidecars = useFolioStore((s) => s.sidecars);
  const mode = useFolioStore((s) => s.mode);
  const insertScratchPage = useFolioStore((s) => s.insertScratchPage);
  const addNoteBox = useFolioStore((s) => s.addNoteBox);
  const addPastedImage = useFolioStore((s) => s.addPastedImage);
  const setCurrentPage = useFolioStore((s) => s.setCurrentPage);
  const showToast = useFolioStore((s) => s.showToast);

  const [exporting, setExporting] = useState(false);
  const [pinPeekMode, setPinPeekMode] = useState(false);

  const meta = library.find((d) => d.docHash === activeDocHash);
  const sidecar = activeDocHash ? sidecars[activeDocHash] : undefined;

  const pageEntries = useMemo(
    () => buildPageEntries(meta?.pageCount ?? 1, sidecar),
    [meta?.pageCount, sidecar]
  );

  const jumpToPage = useCallback(
    (pageNum: number) => {
      if (!activeDocHash) return;
      const clamped = Math.max(1, Math.min(pageEntries.length, pageNum));
      setCurrentPage(activeDocHash, clamped, pageEntries.length);

      const container = scrollContainerRef.current;
      if (container) {
        const el = container.querySelector<HTMLElement>(`[data-page-num="${clamped}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    },
    [activeDocHash, pageEntries.length, scrollContainerRef, setCurrentPage]
  );

  const handleInsertPageBelow = useCallback(() => {
    if (!activeDocHash || !sidecar) return;
    const currentIdx = Math.max(0, Math.min(pageEntries.length - 1, (sidecar.currentPage ?? 1) - 1));
    let anchorPdfIdx = 0;
    for (let i = currentIdx; i >= 0; i--) {
      if (pageEntries[i].kind === 'pdf' && pageEntries[i].pdfPageIndex !== undefined) {
        anchorPdfIdx = pageEntries[i].pdfPageIndex!;
        break;
      }
    }
    insertScratchPage(activeDocHash, anchorPdfIdx);
  }, [activeDocHash, insertScratchPage, pageEntries, sidecar]);

  const handleExportPdf = useCallback(async () => {
    if (!activeDocHash || !sidecar || !meta) return;
    setExporting(true);
    try {
      const { exportFlattenedPdf } = await import('@/lib/pdfExporter');
      const base = meta.fileName.replace(/\.pdf$/i, '');
      await exportFlattenedPdf(
        activeDocHash,
        `${base}-folio-edited.pdf`,
        pageEntries,
        sidecar
      );
      showToast('Exported flattened PDF');
    } catch (err) {
      showToast(`Export failed: ${String(err)}`);
    } finally {
      setExporting(false);
    }
  }, [activeDocHash, meta, pageEntries, showToast, sidecar]);

  onExportRef.current = () => void handleExportPdf();
  onInsertPageRef.current = handleInsertPageBelow;
  onJumpPageRef.current = jumpToPage;

  // Clipboard image paste (Ctrl+V) in Edit mode
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (mode !== 'edit' || !activeDocHash || !sidecar) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (!blob) continue;
          const reader = new FileReader();
          reader.onload = () => {
            const dataUrl = String(reader.result);
            const curEntry =
              pageEntries[Math.max(0, (sidecar.currentPage ?? 1) - 1)] ?? pageEntries[0];
            addPastedImage(activeDocHash, {
              id: `img-${Date.now()}`,
              pageId: curEntry.key,
              x: 0.18,
              y: 0.2,
              width: 0.34,
              height: 0.24,
              dataUrl,
              createdAt: Date.now(),
            });
            showToast('Pasted image onto page');
          };
          reader.readAsDataURL(blob);
          break;
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [activeDocHash, addPastedImage, mode, pageEntries, showToast, sidecar]);

  const handleInsertImageFile = (file: File) => {
    if (!activeDocHash || !sidecar) return;
    const reader = new FileReader();
    reader.onload = () => {
      const curEntry =
        pageEntries[Math.max(0, (sidecar.currentPage ?? 1) - 1)] ?? pageEntries[0];
      addPastedImage(activeDocHash, {
        id: `img-${Date.now()}`,
        pageId: curEntry.key,
        x: 0.16,
        y: 0.2,
        width: 0.36,
        height: 0.25,
        dataUrl: String(reader.result),
        createdAt: Date.now(),
      });
      showToast('Inserted image onto page');
    };
    reader.readAsDataURL(file);
  };

  if (!activeDocHash || !meta) return null;

  const currentVisual = sidecar?.currentPage ?? 1;
  const currentEntry = pageEntries[Math.max(0, Math.min(pageEntries.length - 1, currentVisual - 1))];

  return (
    <div
      className="h-full w-full flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-desk)', color: 'var(--text-ink)' }}
    >
      <TopBar
        totalVisualPages={pageEntries.length}
        onExportPdf={() => void handleExportPdf()}
        exporting={exporting}
        onJumpToPage={jumpToPage}
      />

      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        <TocSidebar
          docHash={activeDocHash}
          pageEntries={pageEntries}
          currentPage={currentVisual}
          onJumpToPage={jumpToPage}
        />

        <PdfViewport
          docHash={activeDocHash}
          pageEntries={pageEntries}
          pinPeekMode={pinPeekMode}
          onPinPeekCaptured={() => setPinPeekMode(false)}
          scrollContainerRef={scrollContainerRef}
        />

        <ScratchpadDrawer docHash={activeDocHash} />
      </div>

      {/* Floating Study & Edit Tool Trays */}
      <StudyToolbar
        onInsertPageBelow={handleInsertPageBelow}
        onAddNoteOnCurrentPage={() => {
          if (!currentEntry) return;
          addNoteBox(activeDocHash, {
            id: `note-${Date.now()}`,
            pageId: currentEntry.key,
            x: 0.12,
            y: 0.16,
            width: 0.36,
            content: '$$\\text{OPT}(i,w) = \\max(\\text{OPT}(i-1,w),\\; v_i + \\text{OPT}(i-1, w-w_i))$$',
            createdAt: Date.now(),
          });
        }}
        pinPeekActive={pinPeekMode}
        onTogglePinPeek={() => setPinPeekMode((v) => !v)}
      />

      <EditToolbar onInsertImageFile={handleInsertImageFile} />

      <MobileBottomBar onExportPdf={() => void handleExportPdf()} />

      {/* Pinned Reference Formula Peek Cards */}
      {(sidecar?.formulaPeeks ?? []).map((peek) => (
        <FormulaPeekCard key={peek.id} docHash={activeDocHash} peek={peek} />
      ))}

      <PageOrganizerModal docHash={activeDocHash} pageEntries={pageEntries} />
    </div>
  );
};
