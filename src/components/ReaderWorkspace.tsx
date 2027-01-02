import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { PageEntry } from '@/types/folio';
import { rotatePageQuarterTurn } from '@/lib/shortcuts';
import { useFolioStore } from '@/store/useFolioStore';
import { TopBar } from '@/components/TopBar';
import { PdfSecurityBanner } from '@/components/PdfSecurityBanner';
import { PdfQuarantineGate } from '@/components/PdfQuarantineGate';
import { TocSidebar } from '@/components/TocSidebar';
import { PdfViewport } from '@/components/PdfViewport';
import { EpubViewport } from '@/components/EpubViewport';
import type { PageOverlaySlice } from '@/components/PdfPageSheet';
import { ScratchpadDrawer } from '@/components/ScratchpadDrawer';
import { StudyToolbar } from '@/components/StudyToolbar';
import { EditToolbar } from '@/components/EditToolbar';
import { MobileBottomBar } from '@/components/MobileBottomBar';

const FormulaPeekCard = React.lazy(() =>
  import('@/components/FormulaPeekCard').then((m) => ({
    default: m.FormulaPeekCard,
  }))
);
const PageOrganizerModal = React.lazy(() =>
  import('@/components/PageOrganizerModal').then((m) => ({
    default: m.PageOrganizerModal,
  }))
);
const BatchOcrModal = React.lazy(() =>
  import('@/components/BatchOcrModal').then((m) => ({
    default: m.BatchOcrModal,
  }))
);
const ScreenshotModal = React.lazy(() =>
  import('@/components/ScreenshotModal').then((m) => ({
    default: m.ScreenshotModal,
  }))
);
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
  onRotatePageRef: React.MutableRefObject<(delta: 90 | -90) => void>;
  onTotalPagesRef: React.MutableRefObject<number>;
}

const overlayGroupCache = new WeakMap<readonly unknown[], Map<string, unknown[]>>();

function groupByPageIdCached<T extends { pageId: string }>(
  items: readonly T[] | undefined
): Map<string, T[]> | null {
  if (!items || items.length === 0) return null;
  const cached = overlayGroupCache.get(items);
  if (cached) return cached as Map<string, T[]>;
  const map = new Map<string, T[]>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const bucket = map.get(item.pageId);
    if (bucket) bucket.push(item);
    else map.set(item.pageId, [item]);
  }
  overlayGroupCache.set(items, map as Map<string, unknown[]>);
  return map;
}

export const ReaderWorkspace: React.FC<ReaderWorkspaceProps> = ({
  scrollContainerRef,
  onExportRef,
  onInsertPageRef,
  onJumpPageRef,
  onRotatePageRef,
  onTotalPagesRef,
}) => {
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const isQuarantined = useFolioStore((s) =>
    Boolean(s.activeDocHash && s.quarantinedDocs[s.activeDocHash])
  );
  const meta = useFolioStore(
    useShallow((s) => {
      const m = s.activeDocHash
        ? s.library.find((d) => d.docHash === s.activeDocHash)
        : undefined;
      if (!m) return undefined;
      return {
        docHash: m.docHash,
        title: m.title,
        fileName: m.fileName,
        format: m.format,
        collection: m.collection,
        pageCount: m.pageCount,
        aspectRatio: m.aspectRatio,
      };
    })
  );
  const sidecar = useFolioStore((s) => (s.activeDocHash ? s.sidecars[s.activeDocHash] : undefined));
  const mode = useFolioStore((s) => s.mode);
  const insertScratchPage = useFolioStore((s) => s.insertScratchPage);
  const setPageOrder = useFolioStore((s) => s.setPageOrder);
  const addNoteBox = useFolioStore((s) => s.addNoteBox);
  const addPastedImage = useFolioStore((s) => s.addPastedImage);
  const setCurrentPage = useFolioStore((s) => s.setCurrentPage);
  const openExportModal = useFolioStore((s) => s.openExportModal);
  const exportModalOpen = useFolioStore((s) => s.exportModalOpen);
  const pageOrganizerOpen = useFolioStore((s) => s.pageOrganizerOpen);
  const hasScreenshotDraft = useFolioStore((s) => Boolean(s.screenshotDraft));
  const tocOpen = useFolioStore((s) => s.tocOpen);
  const setTocOpen = useFolioStore((s) => s.setTocOpen);
  const scratchpadOpen = useFolioStore((s) => s.scratchpadOpen);
  const setScratchpadOpen = useFolioStore((s) => s.setScratchpadOpen);
  const showToast = useFolioStore((s) => s.showToast);

  const prevScratchpadOpenRef = useRef(scratchpadOpen);
  const prevTocOpenRef = useRef(tocOpen);

  // Prevent 3-pane squeeze on <=1440px laptops by collapsing the opposite drawer when one opens
  useEffect(() => {
    const w = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const scratchOpened = scratchpadOpen && !prevScratchpadOpenRef.current;
    const tocOpened = tocOpen && !prevTocOpenRef.current;
    prevScratchpadOpenRef.current = scratchpadOpen;
    prevTocOpenRef.current = tocOpen;
    if (scratchOpened && tocOpen && w < 1440) {
      setTocOpen(false);
    } else if (tocOpened && scratchpadOpen && w < 1200) {
      setScratchpadOpen(false);
    }
  }, [scratchpadOpen, tocOpen, setTocOpen, setScratchpadOpen]);

  const [pinPeekMode, setPinPeekMode] = useState(false);
  const [batchOcrOpen, setBatchOcrOpen] = useState(false);
  const viewportScrollToPageRef = useRef<
    ((pageNum: number, behavior?: ScrollBehavior) => void) | null
  >(null);
  const epubJumpToChapterRef = useRef<
    ((spineIndex: number, fragment?: string | null) => void) | null
  >(null);

  const isEpub = meta?.format === 'epub';
  const pageCount = Math.max(1, meta?.pageCount ?? 1);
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
    const byHighlights = groupByPageIdCached(highlights);
    const byStrokes = groupByPageIdCached(strokes);
    const byTextBoxes = groupByPageIdCached(textBoxes);
    const byMathNodes = groupByPageIdCached(mathNodes);
    const byNoteBoxes = groupByPageIdCached(noteBoxes);
    const byStamps = groupByPageIdCached(stamps);
    const byWhiteouts = groupByPageIdCached(whiteouts);
    const byImages = groupByPageIdCached(images);

    const pageIds = new Set<string>();
    const groups = [
      byHighlights,
      byStrokes,
      byTextBoxes,
      byMathNodes,
      byNoteBoxes,
      byStamps,
      byWhiteouts,
      byImages,
    ];
    for (const g of groups) {
      if (!g) continue;
      for (const id of g.keys()) pageIds.add(id);
    }
    if (pageIds.size === 0) {
      prevOverlayBucketsRef.current = map;
      return map;
    }

    const prevBuckets = prevOverlayBucketsRef.current;
    const emptyArr = [] as never[];
    for (const pageId of pageIds) {
      const nextHighlights = byHighlights?.get(pageId) ?? emptyArr;
      const nextStrokes = byStrokes?.get(pageId) ?? emptyArr;
      const nextTextBoxes = byTextBoxes?.get(pageId) ?? emptyArr;
      const nextMathNodes = byMathNodes?.get(pageId) ?? emptyArr;
      const nextNoteBoxes = byNoteBoxes?.get(pageId) ?? emptyArr;
      const nextStamps = byStamps?.get(pageId) ?? emptyArr;
      const nextWhiteouts = byWhiteouts?.get(pageId) ?? emptyArr;
      const nextImages = byImages?.get(pageId) ?? emptyArr;

      const prevBucket = prevBuckets.get(pageId);
      if (
        prevBucket &&
        prevBucket.highlights.length === nextHighlights.length &&
        prevBucket.strokes.length === nextStrokes.length &&
        prevBucket.textBoxes.length === nextTextBoxes.length &&
        prevBucket.mathNodes.length === nextMathNodes.length &&
        prevBucket.noteBoxes.length === nextNoteBoxes.length &&
        prevBucket.stamps.length === nextStamps.length &&
        prevBucket.whiteouts.length === nextWhiteouts.length &&
        prevBucket.images.length === nextImages.length &&
        prevBucket.highlights.every((v, i) => v === nextHighlights[i]) &&
        prevBucket.strokes.every((v, i) => v === nextStrokes[i]) &&
        prevBucket.textBoxes.every((v, i) => v === nextTextBoxes[i]) &&
        prevBucket.mathNodes.every((v, i) => v === nextMathNodes[i]) &&
        prevBucket.noteBoxes.every((v, i) => v === nextNoteBoxes[i]) &&
        prevBucket.stamps.every((v, i) => v === nextStamps[i]) &&
        prevBucket.whiteouts.every((v, i) => v === nextWhiteouts[i]) &&
        prevBucket.images.every((v, i) => v === nextImages[i])
      ) {
        map.set(pageId, prevBucket);
      } else {
        map.set(pageId, {
          highlights: nextHighlights,
          strokes: nextStrokes,
          textBoxes: nextTextBoxes,
          mathNodes: nextMathNodes,
          noteBoxes: nextNoteBoxes,
          stamps: nextStamps,
          whiteouts: nextWhiteouts,
          images: nextImages,
        });
      }
    }
    prevOverlayBucketsRef.current = map;
    return map;
  }, [highlights, strokes, textBoxes, mathNodes, noteBoxes, stamps, whiteouts, images]);

  const jumpToPage = useCallback(
    (pageNum: number) => {
      if (!activeDocHash) return;
      if (isEpub) {
        const clamped = Math.max(1, Math.min(pageCount, pageNum));
        if (epubJumpToChapterRef.current) {
          epubJumpToChapterRef.current(clamped - 1, null);
        } else {
          setCurrentPage(activeDocHash, clamped, pageCount);
        }
        return;
      }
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
    [activeDocHash, isEpub, pageCount, pageEntries.length, scrollContainerRef, setCurrentPage]
  );

  const jumpToChapter = useCallback(
    (spineIndex: number, fragment?: string | null) => {
      if (!activeDocHash) return;
      if (epubJumpToChapterRef.current) {
        epubJumpToChapterRef.current(spineIndex, fragment);
      } else {
        setCurrentPage(activeDocHash, spineIndex + 1, pageCount);
      }
    },
    [activeDocHash, pageCount, setCurrentPage]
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

  const handleRotateCurrentPage = useCallback(
    (delta: 90 | -90) => {
      if (!activeDocHash || !sidecar || isEpub) return;
      const curIdx = Math.max(
        0,
        Math.min(pageEntries.length - 1, (sidecar.currentPage ?? 1) - 1)
      );
      let nextRotation: 0 | 90 | 180 | 270 = 0;
      const next = pageEntries.map((entry, i) => {
        if (i !== curIdx) return entry;
        nextRotation = rotatePageQuarterTurn(entry.rotation, delta);
        return { ...entry, rotation: nextRotation };
      });
      setPageOrder(activeDocHash, next);
      showToast(`Page ${curIdx + 1} rotated to ${nextRotation}°`);
    },
    [activeDocHash, isEpub, pageEntries, setPageOrder, showToast, sidecar]
  );

  onExportRef.current = handleExportPdf;
  onInsertPageRef.current = handleInsertPageBelow;
  onJumpPageRef.current = jumpToPage;
  onRotatePageRef.current = handleRotateCurrentPage;
  onTotalPagesRef.current = isEpub ? pageCount : pageEntries.length;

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
        totalVisualPages={isEpub ? pageCount : pageEntries.length}
        isEpub={isEpub}
        onExportPdf={handleExportPdf}
        exporting={false}
        onJumpToPage={jumpToPage}
        onOpenBatchOcr={isEpub ? undefined : () => setBatchOcrOpen(true)}
      />

      {isQuarantined ? (
        <PdfQuarantineGate docHash={activeDocHash} fileName={meta.fileName || meta.title} />
      ) : (
        <>
          <PdfSecurityBanner docHash={activeDocHash} />

          <div className="flex-1 flex min-h-0 overflow-hidden relative">
            <TocSidebar
              docHash={activeDocHash}
              pageEntries={pageEntries}
              currentPage={currentVisual}
              isEpub={isEpub}
              onJumpToPage={jumpToPage}
              onJumpToChapter={jumpToChapter}
            />

            {/* Dedicated Canvas Stage so floating toolbars center over the PDF pane, not 50vw */}
            <div className="relative flex-1 min-w-0 flex flex-col overflow-hidden">
              {isEpub ? (
                <EpubViewport
                  docHash={activeDocHash}
                  scrollContainerRef={scrollContainerRef}
                  jumpToChapterRef={epubJumpToChapterRef}
                />
              ) : (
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
              )}

              {/* Canvas-Centered Floating Study & Edit Tool Trays (PDF only) */}
              {!isEpub && (
                <>
                  <StudyToolbar
                    onInsertPageBelow={handleInsertPageBelow}
                    onAddNoteOnCurrentPage={() => {
                      if (!currentEntry) return;
                      addNoteBox(activeDocHash, {
                        id: `note-${Date.now()}`,
                        pageId: currentEntry.key,
                        x: 0.54,
                        y: 0.14,
                        width: 0.38,
                        content: '',
                        createdAt: Date.now(),
                      });
                    }}
                    pinPeekActive={pinPeekMode}
                    onTogglePinPeek={() => setPinPeekMode((v) => !v)}
                  />

                  <EditToolbar onInsertImageFile={handleInsertImageFile} />
                </>
              )}
            </div>

            <ScratchpadDrawer
              docHash={activeDocHash}
              isEpub={isEpub}
              onJumpToChapter={(idx) => jumpToChapter(idx, null)}
            />
          </div>
        </>
      )}

      {!isQuarantined && (
        <MobileBottomBar
          isEpub={isEpub}
          totalVisualPages={isEpub ? pageCount : pageEntries.length}
          currentPage={currentVisual}
          activeTitle={meta.title}
          onJumpToPage={jumpToPage}
          onExportPdf={handleExportPdf}
        />
      )}

      {/* Pinned Reference Formula Peek Cards */}
      {!isEpub && (sidecar?.formulaPeeks?.length ?? 0) > 0 && (
        <Suspense fallback={null}>
          {(sidecar?.formulaPeeks ?? []).map((peek) => (
            <FormulaPeekCard key={peek.id} docHash={activeDocHash} peek={peek} />
          ))}
        </Suspense>
      )}

      {!isEpub && pageOrganizerOpen && (
        <Suspense fallback={null}>
          <PageOrganizerModal docHash={activeDocHash} pageEntries={pageEntries} />
        </Suspense>
      )}

      {!isEpub && batchOcrOpen && (
        <Suspense fallback={null}>
          <BatchOcrModal
            open={batchOcrOpen}
            docHash={activeDocHash}
            docTitle={meta.title}
            collection={meta.collection}
            pageCount={meta.pageCount || pageEntries.length}
            currentPage={currentVisual}
            onClose={() => setBatchOcrOpen(false)}
          />
        </Suspense>
      )}

      {!isEpub && hasScreenshotDraft && (
        <Suspense fallback={null}>
          <ScreenshotModal />
        </Suspense>
      )}
      {!isEpub && exportModalOpen && sidecar && (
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
