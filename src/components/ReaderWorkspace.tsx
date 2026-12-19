import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PageEntry } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import { TopBar } from '@/components/TopBar';
import { PdfSecurityBanner } from '@/components/PdfSecurityBanner';
import { TocSidebar } from '@/components/TocSidebar';
import { PdfViewport } from '@/components/PdfViewport';
import type { PageOverlaySlice } from '@/components/PdfPageSheet';
import { ScratchpadDrawer } from '@/components/ScratchpadDrawer';
import { StudyToolbar } from '@/components/StudyToolbar';
import { EditToolbar } from '@/components/EditToolbar';
import { FormulaPeekCard } from '@/components/FormulaPeekCard';
import { PageOrganizerModal } from '@/components/PageOrganizerModal';
import { BatchOcrModal } from '@/components/BatchOcrModal';
import { ScreenshotModal } from '@/components/ScreenshotModal';
import { MobileBottomBar } from '@/components/MobileBottomBar';

const ExportOptionsModal = React.lazy(() =>
  import('@/components/ExportOptionsModal').then((m) => ({
    default: m.ExportOptionsModal,
  }))
);

export const buildPageEntries = (
  pageCount: number,
  sidecar: ReturnType<typeof useFolioStore.getState>['sidecars'][string] | undefined
): PageEntry[] => {
  if (sidecar?.pageOrder && sidecar.pageOrder.length > 0) {
    return sidecar.pageOrder;
  }

  const entries: PageEntry[] = [];
  const inserted = sidecar?.insertedPages ?? [];
  const insertedByAfter = new Map<number, typeof inserted>();
  for (const ins of inserted) {
    const bucket = insertedByAfter.get(ins.afterPdfPageIndex);
    if (bucket) bucket.push(ins);
    else insertedByAfter.set(ins.afterPdfPageIndex, [ins]);
  }
  for (let i = 0; i < pageCount; i++) {
    entries.push({
      key: `pdf:${i}`,
      kind: 'pdf',
      pdfPageIndex: i,
      rotation: 0,
    });
    const afterHere = insertedByAfter.get(i);
    if (afterHere) {
      for (const ins of afterHere) {
        entries.push({
          key: `inserted:${ins.id}`,
          kind: 'inserted',
          insertedPage: ins,
          rotation: 0,
        });
      }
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
  const openExportModal = useFolioStore((s) => s.openExportModal);
  const exportModalOpen = useFolioStore((s) => s.exportModalOpen);
  const showToast = useFolioStore((s) => s.showToast);

  const [pinPeekMode, setPinPeekMode] = useState(false);
  const [batchOcrOpen, setBatchOcrOpen] = useState(false);
  const viewportScrollToPageRef = useRef<
    ((pageNum: number, behavior?: ScrollBehavior) => void) | null
  >(null);

  const meta = library.find((d) => d.docHash === activeDocHash);
  const sidecar = activeDocHash ? sidecars[activeDocHash] : undefined;
  const pageCount = meta?.pageCount ?? 1;
  const pageOrder = sidecar?.pageOrder;
  const insertedPages = sidecar?.insertedPages;

  const pageEntries = useMemo(
    () => buildPageEntries(pageCount, sidecar),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pageCount, pageOrder, insertedPages]
  );

  const prevOverlayBucketsRef = useRef<Map<string, PageOverlaySlice>>(new Map());
  const highlights = sidecar?.highlights;
  const strokes = sidecar?.strokes;
  const textBoxes = sidecar?.textBoxes;
  const mathNodes = sidecar?.mathNodes;
  const noteBoxes = sidecar?.noteBoxes;
  const stamps = sidecar?.stamps;
  const whiteouts = sidecar?.whiteouts;
  const images = sidecar?.images;

  const overlaysByPageId = useMemo(() => {
    const map = new Map<string, PageOverlaySlice>();
    if (!highlights && !strokes && !textBoxes && !mathNodes && !noteBoxes && !stamps && !whiteouts && !images) {
      prevOverlayBucketsRef.current = map;
      return map;
    }
    const ensure = (pageId: string): PageOverlaySlice => {
      let bucket = map.get(pageId);
      if (!bucket) {
        bucket = {
          highlights: [],
          strokes: [],
          textBoxes: [],
          mathNodes: [],
          noteBoxes: [],
          stamps: [],
          whiteouts: [],
          images: [],
        };
        map.set(pageId, bucket);
      }
      return bucket;
    };
    if (highlights) for (const item of highlights) ensure(item.pageId).highlights.push(item);
    if (strokes) for (const item of strokes) ensure(item.pageId).strokes.push(item);
    if (textBoxes) for (const item of textBoxes) ensure(item.pageId).textBoxes.push(item);
    if (mathNodes) for (const item of mathNodes) ensure(item.pageId).mathNodes.push(item);
    if (noteBoxes) for (const item of noteBoxes) ensure(item.pageId).noteBoxes.push(item);
    if (stamps) for (const item of stamps) ensure(item.pageId).stamps.push(item);
    if (whiteouts) for (const item of whiteouts) ensure(item.pageId).whiteouts.push(item);
    if (images) for (const item of images) ensure(item.pageId).images.push(item);

    // Reuse unchanged page bucket references so React.memo(PdfPageSheet) skips unrelated pages
    const prevBuckets = prevOverlayBucketsRef.current;
    const sameArray = <T,>(a: T[], b: T[]): boolean => {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    };
    for (const [pageId, nextBucket] of map.entries()) {
      const prevBucket = prevBuckets.get(pageId);
      if (
        prevBucket &&
        sameArray(prevBucket.highlights, nextBucket.highlights) &&
        sameArray(prevBucket.strokes, nextBucket.strokes) &&
        sameArray(prevBucket.textBoxes, nextBucket.textBoxes) &&
        sameArray(prevBucket.mathNodes, nextBucket.mathNodes) &&
        sameArray(prevBucket.noteBoxes, nextBucket.noteBoxes) &&
        sameArray(prevBucket.stamps, nextBucket.stamps) &&
        sameArray(prevBucket.whiteouts, nextBucket.whiteouts) &&
        sameArray(prevBucket.images, nextBucket.images)
      ) {
        map.set(pageId, prevBucket);
      }
    }
    prevOverlayBucketsRef.current = map;
    return map;
  }, [highlights, strokes, textBoxes, mathNodes, noteBoxes, stamps, whiteouts, images]);

  const jumpToPage = useCallback(
    (pageNum: number) => {
      if (!activeDocHash) return;
      const clamped = Math.max(1, Math.min(pageEntries.length, pageNum));
      setCurrentPage(activeDocHash, clamped, pageEntries.length);
      if (viewportScrollToPageRef.current) {
        viewportScrollToPageRef.current(clamped, 'auto');
        return;
      }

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

  const handleExportPdf = useCallback(() => {
    if (!activeDocHash || !sidecar || !meta) return;
    openExportModal(null);
  }, [activeDocHash, meta, openExportModal, sidecar]);

  onExportRef.current = handleExportPdf;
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
        onExportPdf={handleExportPdf}
        exporting={false}
        onJumpToPage={jumpToPage}
        onOpenBatchOcr={() => setBatchOcrOpen(true)}
      />

      <PdfSecurityBanner docHash={activeDocHash} />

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
          defaultAspectRatio={meta.aspectRatio || 0.77}
          overlaysByPageId={overlaysByPageId}
          pinPeekMode={pinPeekMode}
          onPinPeekCaptured={() => setPinPeekMode(false)}
          scrollContainerRef={scrollContainerRef}
          scrollToPageRef={viewportScrollToPageRef}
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

      <MobileBottomBar onExportPdf={handleExportPdf} />

      {/* Pinned Reference Formula Peek Cards */}
      {(sidecar?.formulaPeeks ?? []).map((peek) => (
        <FormulaPeekCard key={peek.id} docHash={activeDocHash} peek={peek} />
      ))}

      <PageOrganizerModal docHash={activeDocHash} pageEntries={pageEntries} />

      <BatchOcrModal
        open={batchOcrOpen}
        docHash={activeDocHash}
        docTitle={meta.title}
        collection={meta.collection}
        pageCount={meta.pageCount || pageEntries.length}
        currentPage={currentVisual}
        onClose={() => setBatchOcrOpen(false)}
      />

      <ScreenshotModal />
      {exportModalOpen && sidecar && (
        <Suspense fallback={null}>
          <ExportOptionsModal
            docHash={activeDocHash}
            pageEntries={pageEntries}
            sidecar={sidecar}
          />
        </Suspense>
      )}
    </div>
  );
};
