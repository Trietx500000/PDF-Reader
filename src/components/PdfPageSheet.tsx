import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  GripHorizontal,
  GripVertical,
  Sigma,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  HighlightItem,
  InkStroke,
  MathNodeItem,
  NoteBoxItem,
  PageEntry,
  PastedImageItem,
  SelectedElement,
  StampItem,
  TextBoxItem,
  WhiteoutItem,
} from '@/types/folio';
import {
  isForcedPdfJsForDocument,
  pdfEngine,
  supportsCanvasFilter,
  switchDocumentToPdfJs,
  type TextLayerSpan,
} from '@/lib/pdfEngine';
import {
  computeVisibleTileRect,
  shouldUseTiledRender,
  TILED_BASE_MAX_PIXELS,
} from '@/lib/pdfVirtualLayout';
import { computePageFilterStyle } from '@/lib/themes';
import {
  ocrSpansToTextLayerSpans,
  prepareMixTexImagePayload,
  preparePageTextImagePayload,
  recognizeFormulaLatex,
  recognizePageText,
} from '@/lib/ocrModels';
import { isTauriRuntime, loadOcrPage } from '@/lib/storage';
import { renderLatexOnly } from '@/lib/mathRender';
import { resolveTextFontFamily } from '@/lib/textFonts';
import { useFolioStore } from '@/store/useFolioStore';
import { InkCanvas } from '@/components/InkCanvas';
import { NoteOverlay } from '@/components/NoteOverlay';
import { TextMiniToolbar } from '@/components/TextMiniToolbar';
import {
  CanvasContextMenu,
  type ContextMenuState,
} from '@/components/CanvasContextMenu';

export interface PageOverlaySlice {
  highlights: HighlightItem[];
  strokes: InkStroke[];
  textBoxes: TextBoxItem[];
  mathNodes: MathNodeItem[];
  noteBoxes: NoteBoxItem[];
  stamps: StampItem[];
  whiteouts: WhiteoutItem[];
  images: PastedImageItem[];
}

interface PdfPageSheetProps {
  docHash: string;
  entry: PageEntry;
  visualPageNum: number;
  pageWidthPx: number;
  zoom?: number;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  opticalStyle?: ReturnType<typeof computePageFilterStyle>;
  lastScrollTimeRef?: React.RefObject<number>;
  scrollVelocityRef?: React.RefObject<number>;
  isCurrentPage?: boolean;
  shouldRenderFull: boolean;
  pinPeekMode: boolean;
  defaultAspectRatio?: number;
  preloadedAspect?: number;
  overlays?: PageOverlaySlice;
  searchHighlightQuery?: string;
  onPageAspectRatio?: (pageKey: string, aspectRatio: number) => void;
  onPinPeekCaptured?: () => void;
  onTextSelected?: (info: {
    x: number;
    y: number;
    text: string;
    pageId: string;
    pdfPageIndex: number;
    rects: { x: number; y: number; width: number; height: number }[];
  }) => void;
}

function rgbToHex(r: number, g: number, b: number): string {
  return (
    '#' +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'))
      .join('')
  );
}

function sampleCanvasBackgroundHex(
  canvas: HTMLCanvasElement | null,
  normX: number,
  normY: number
): string {
  if (!canvas || canvas.width === 0 || canvas.height === 0) return '#FCFBF8';
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return '#FCFBF8';
  const px = Math.max(2, Math.min(canvas.width - 3, Math.round(normX * canvas.width)));
  const py = Math.max(2, Math.min(canvas.height - 3, Math.round(normY * canvas.height)));
  try {
    const data = ctx.getImageData(px - 2, py - 2, 5, 5).data;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
      if (lum > 140) {
        rSum += data[i];
        gSum += data[i + 1];
        bSum += data[i + 2];
        count++;
      }
    }
    if (count > 0) {
      return rgbToHex(rSum / count, gSum / count, bSum / count);
    }
    return rgbToHex(data[0], data[1], data[2]);
  } catch {
    return '#FCFBF8';
  }
}

function findSnappedBaselineY(
  canvas: HTMLCanvasElement | null,
  normX: number,
  normY: number
): { y: number; snapped: boolean } {
  if (!canvas || canvas.width === 0 || canvas.height === 0) {
    return { y: normY, snapped: false };
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { y: normY, snapped: false };
  const centerX = Math.round(normX * canvas.width);
  const centerY = Math.round(normY * canvas.height);
  const scanHalfY = 16;
  const sampleW = 64;
  const startX = Math.max(0, Math.min(canvas.width - sampleW, centerX - sampleW / 2));
  const startY = Math.max(0, centerY - scanHalfY);
  const endY = Math.min(canvas.height - 1, centerY + scanHalfY);

  let bestY = centerY;
  let bestScore = 0;
  try {
    for (let y = startY; y <= endY; y++) {
      const row = ctx.getImageData(startX, y, sampleW, 1).data;
      let darkPixels = 0;
      for (let i = 0; i < row.length; i += 4) {
        const lum = (row[i] + row[i + 1] + row[i + 2]) / 3;
        if (lum < 150) darkPixels++;
      }
      if (darkPixels > sampleW * 0.52 && darkPixels > bestScore) {
        bestScore = darkPixels;
        bestY = y;
      }
    }
  } catch {
    return { y: normY, snapped: false };
  }

  if (bestScore > 0) {
    const snappedNormY = Math.max(0.02, (bestY - 14) / canvas.height);
    return { y: snappedNormY, snapped: true };
  }
  return { y: normY, snapped: false };
}

const EMPTY_HIGHLIGHTS: HighlightItem[] = [];
const EMPTY_STROKES: InkStroke[] = [];
const EMPTY_TEXT_BOXES: TextBoxItem[] = [];
const EMPTY_MATH_NODES: MathNodeItem[] = [];
const EMPTY_NOTE_BOXES: NoteBoxItem[] = [];
const EMPTY_STAMPS: StampItem[] = [];
const EMPTY_WHITEOUTS: WhiteoutItem[] = [];
const EMPTY_IMAGES: PastedImageItem[] = [];

const PdfPageSheetInner: React.FC<PdfPageSheetProps> = ({
  docHash,
  entry,
  visualPageNum,
  pageWidthPx,
  zoom,
  scrollContainerRef,
  opticalStyle: opticalStyleProp,
  lastScrollTimeRef,
  scrollVelocityRef,
  isCurrentPage,
  shouldRenderFull,
  pinPeekMode,
  defaultAspectRatio,
  preloadedAspect,
  overlays,
  searchHighlightQuery,
  onPageAspectRatio,
  onPinPeekCaptured,
  onTextSelected,
}) => {
  const mode = useFolioStore((s) => s.mode);
  const studyTool = useFolioStore((s) => s.studyTool);
  const editTool = useFolioStore((s) => s.editTool);
  const activeStamp = useFolioStore((s) => s.activeStamp);
  const screenshotMode = useFolioStore((s) => s.screenshotMode);
  const setScreenshotDraft = useFolioStore((s) => s.setScreenshotDraft);
  const selectedTextBoxId = useFolioStore((s) => s.selectedTextBoxId);
  const selectedElement = useFolioStore((s) => s.selectedElement);
  const setSelectedElement = useFolioStore((s) => s.setSelectedElement);
  const recordHistorySnapshot = useFolioStore((s) => s.recordHistorySnapshot);
  const createDraftTextBox = useFolioStore((s) => s.createDraftTextBox);
  const discardIfEmptyTextBox = useFolioStore((s) => s.discardIfEmptyTextBox);
  const updateTextBox = useFolioStore((s) => s.updateTextBox);
  const removeTextBox = useFolioStore((s) => s.removeTextBox);
  const addMathNode = useFolioStore((s) => s.addMathNode);
  const updateMathNode = useFolioStore((s) => s.updateMathNode);
  const removeMathNode = useFolioStore((s) => s.removeMathNode);
  const addStamp = useFolioStore((s) => s.addStamp);
  const updateStamp = useFolioStore((s) => s.updateStamp);
  const removeStamp = useFolioStore((s) => s.removeStamp);
  const addWhiteout = useFolioStore((s) => s.addWhiteout);
  const updateWhiteout = useFolioStore((s) => s.updateWhiteout);
  const removeWhiteout = useFolioStore((s) => s.removeWhiteout);
  const updatePastedImage = useFolioStore((s) => s.updatePastedImage);
  const removePastedImage = useFolioStore((s) => s.removePastedImage);
  const removeHighlight = useFolioStore((s) => s.removeHighlight);
  const addFormulaPeek = useFolioStore((s) => s.addFormulaPeek);
  const duplicateElement = useFolioStore((s) => s.duplicateElement);
  const showToast = useFolioStore((s) => s.showToast);
  const defaultTextFont = useFolioStore((s) => s.defaultTextFont);
  const defaultTextSizePt = useFolioStore((s) => s.defaultTextSizePt);
  const defaultTextColor = useFolioStore((s) => s.defaultTextColor);
  const setDefaultTextStyle = useFolioStore((s) => s.setDefaultTextStyle);

  const sheetRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tileCanvasRef = useRef<HTMLCanvasElement>(null);
  const renderedIdentityRef = useRef<string>('');
  const lastTileKeyRef = useRef<string>('');

  // Release WebView2 GPU canvas backing texture immediately when leaving full render or unmounting
  useEffect(() => {
    const c = canvasRef.current;
    return () => {
      if (c) {
        c.width = 0;
        c.height = 0;
      }
    };
  }, [shouldRenderFull]);
  const [aspectRatio, setAspectRatio] = useState<number>(
    entry.insertedPage?.aspectRatio ?? preloadedAspect ?? defaultAspectRatio ?? 0.77
  );
  const [textSpans, setTextSpans] = useState<TextLayerSpan[]>([]);
  const [isPointerInPage, setIsPointerInPage] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [editingMathId, setEditingMathId] = useState<string | null>(null);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [ocrScanningBox, setOcrScanningBox] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const [dragBox, setDragBox] = useState<{
    kind: 'whiteout' | 'peek' | 'ocr-math' | 'ocr-text' | 'screenshot';
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);

  const pageId = entry.key;
  const pageHeightPx = Math.round(pageWidthPx / Math.max(0.35, aspectRatio));
  const opticalStyle = useMemo(
    () => opticalStyleProp ?? computePageFilterStyle(useFolioStore.getState().preferences),
    [opticalStyleProp]
  );
  const bakeOpticalInCanvas = supportsCanvasFilter();

  const isSelectMode =
    (mode === 'edit' && editTool === 'select') ||
    (mode === 'study' && studyTool === 'select');

  // Auto-discard empty draft boxes if user switches tool/mode away from active text
  const prevEditToolRef = useRef(editTool);
  useEffect(() => {
    const switchedTool = prevEditToolRef.current !== editTool;
    prevEditToolRef.current = editTool;
    if ((mode !== 'edit' || switchedTool) && editingTextId) {
      discardIfEmptyTextBox(docHash, editingTextId);
      setEditingTextId(null);
    }
  }, [mode, editTool, editingTextId, discardIfEmptyTextBox, docHash]);

  const isSafeMode = useFolioStore((s) => Boolean(s.safeModeDocs[docHash]));
  const entryKind = entry.kind;
  const entryPdfPageIndex = entry.pdfPageIndex ?? 0;
  const entryRotation = entry.rotation;
  const entryInsertedAspect = entry.insertedPage?.aspectRatio;
  const effectiveZoom = zoom ?? 1;
  const safeDpr =
    typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  const useTiledRender =
    !isSafeMode &&
    entryKind === 'pdf' &&
    shouldRenderFull &&
    shouldUseTiledRender(effectiveZoom, pageWidthPx, pageHeightPx, safeDpr);

  // Release high-zoom tile GPU texture when leaving tiled mode or unmounting
  useEffect(() => {
    const tileCanvas = tileCanvasRef.current;
    return () => {
      lastTileKeyRef.current = '';
      if (tileCanvas) {
        tileCanvas.width = 0;
        tileCanvas.height = 0;
        tileCanvas.style.visibility = 'hidden';
      }
    };
  }, [useTiledRender, docHash, entry.key]);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    if (entryKind === 'inserted') {
      if (entryInsertedAspect) setAspectRatio(entryInsertedAspect);
      return;
    }
    const pdfPageNum = entryPdfPageIndex + 1;
    const handlePdfError = (err: unknown) => {
      if (cancelled) return;
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(msg || 'Unable to load PDF page.');
    };

    if (typeof preloadedAspect === 'number' && preloadedAspect > 0) {
      setAspectRatio(preloadedAspect);
    } else {
      void pdfEngine
        .getPageMeta(docHash, pdfPageNum)
        .then((meta) => {
          if (cancelled) return;
          const rotated = entryRotation === 90 || entryRotation === 270;
          const resolvedRatio = rotated ? 1 / meta.aspectRatio : meta.aspectRatio;
          setAspectRatio(resolvedRatio);
          onPageAspectRatio?.(entry.key, resolvedRatio);
        })
        .catch(handlePdfError);
    }

    if (!shouldRenderFull) {
      setTextSpans((prev) => (prev.length === 0 ? prev : []));
      return () => {
        cancelled = true;
      };
    }

    let renderTimer: ReturnType<typeof setTimeout> | null = null;
    const identityKey = `${docHash}:${entry.key}:${entryRotation}`;
    const isInitialPaintForPage = renderedIdentityRef.current !== identityKey;
    const baseDebounceMs = isInitialPaintForPage ? 0 : 45;

    const runRender = () => {
      if (cancelled || !canvasRef.current) return;
      // Defer raster paints briefly only during very fast scroll flings
      const lastScrollMs = lastScrollTimeRef?.current ?? 0;
      const scrollVel = scrollVelocityRef?.current ?? 0;
      if (lastScrollMs > 0 && scrollVel > 3200 && performance.now() - lastScrollMs < 50) {
        renderTimer = setTimeout(runRender, 45);
        return;
      }
      void pdfEngine
        .renderPageToCanvas(
          docHash,
          pdfPageNum,
          canvasRef.current,
          pageWidthPx,
          entryRotation,
          useTiledRender ? TILED_BASE_MAX_PIXELS : undefined,
          {
            // Render visible viewport pages sharp on first frame (avoids blurry->sharp flash
            // and stops isCurrentPage flips from re-rendering exiting pages at DPR 1.0)
            isBackgroundNeighbor: false,
            safeMode: isSafeMode,
            opticalPaint: bakeOpticalInCanvas
              ? {
                  filter: opticalStyle.filter,
                  tintOverlay: opticalStyle.tintOverlay,
                  tintBlend: opticalStyle.tintBlend,
                }
              : undefined,
          }
        )
        .then(() => {
          if (cancelled) return;
          renderedIdentityRef.current = identityKey;
        })
        .catch(handlePdfError);
    };

    const startVelocity = scrollVelocityRef?.current ?? 0;
    const startLastScroll = lastScrollTimeRef?.current ?? 0;
    const flingActive =
      startLastScroll > 0 &&
      startVelocity > 3200 &&
      performance.now() - startLastScroll < 50;
    const debounceMs = flingActive ? 45 : baseDebounceMs;

    if (debounceMs === 0) {
      runRender();
    } else {
      renderTimer = setTimeout(runRender, debounceMs);
    }

    return () => {
      cancelled = true;
      if (renderTimer) clearTimeout(renderTimer);
    };
  }, [
    docHash,
    entry.key,
    entryKind,
    entryPdfPageIndex,
    entryRotation,
    entryInsertedAspect,
    pageWidthPx,
    shouldRenderFull,
    useTiledRender,
    isSafeMode,
    bakeOpticalInCanvas,
    opticalStyle.filter,
    opticalStyle.tintOverlay,
    opticalStyle.tintBlend,
    lastScrollTimeRef,
    scrollVelocityRef,
    onPageAspectRatio,
    preloadedAspect,
    retryNonce,
  ]);

  // Lazy text-layer fetch: only runs when the text layer is actually mounted
  // (current, hovered, or searched page) and after scroll settles so fast scrolling
  // never competes with foreground page rendering on the PDFium worker.
  const needsTextLayer =
    entryKind === 'pdf' &&
    shouldRenderFull &&
    (Boolean(isCurrentPage) || isPointerInPage || Boolean(searchHighlightQuery));

  useEffect(() => {
    if (!shouldRenderFull || entryKind !== 'pdf') {
      setTextSpans((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    if (!needsTextLayer) return;

    let cancelled = false;
    const pdfPageNum = entryPdfPageIndex + 1;
    const delayMs = searchHighlightQuery ? 0 : 180;
    const timer = setTimeout(() => {
      if (cancelled) return;
      void pdfEngine
        .getTextItems(docHash, pdfPageNum, entryRotation)
        .then(async (spans) => {
          if (cancelled) return;
          if (spans.length > 0) {
            setTextSpans(spans);
            return;
          }
          const cachedOcr = await loadOcrPage(docHash, pdfPageNum).catch(() => null);
          if (cancelled) return;
          if (cachedOcr && cachedOcr.spans.length > 0) {
            setTextSpans(ocrSpansToTextLayerSpans(cachedOcr.spans));
          } else {
            setTextSpans([]);
          }
        })
        .catch(() => {
          if (!cancelled) setTextSpans([]);
        });
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    docHash,
    entryKind,
    entryPdfPageIndex,
    entryRotation,
    shouldRenderFull,
    needsTextLayer,
    searchHighlightQuery,
  ]);

  // Release GPU textures when app is hidden/minimized
  useEffect(() => {
    const onReleaseGpu = () => {
      lastTileKeyRef.current = '';
      if (tileCanvasRef.current) {
        tileCanvasRef.current.width = 0;
        tileCanvasRef.current.height = 0;
        tileCanvasRef.current.style.visibility = 'hidden';
      }
      if (!isCurrentPage && canvasRef.current) {
        renderedIdentityRef.current = '';
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
      }
    };
    window.addEventListener('folio://release-gpu-surfaces', onReleaseGpu);
    return () => window.removeEventListener('folio://release-gpu-surfaces', onReleaseGpu);
  }, [isCurrentPage]);

  // High-zoom viewport-clipped tile rendering (<= 4 MP / 16 MB RGBA cap)
  useEffect(() => {
    if (!useTiledRender) return;
    const tileCanvas = tileCanvasRef.current;
    const sheetEl = sheetRef.current;
    if (!tileCanvas || !sheetEl) return;

    const pdfPageNum = entryPdfPageIndex + 1;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const containerEl = scrollContainerRef?.current ?? null;

    // Hide stale tile geometry until the new zoom/page tile commits synchronously
    tileCanvas.style.visibility = 'hidden';
    lastTileKeyRef.current = '';

    const scheduleTileRender = (delayMs: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (cancelled || !tileCanvasRef.current || !sheetRef.current) return;
        const sheetRect = sheetRef.current.getBoundingClientRect();
        const vpRect = containerEl
          ? containerEl.getBoundingClientRect()
          : {
              left: 0,
              top: 0,
              right: window.innerWidth,
              bottom: window.innerHeight,
            };

        const tile = computeVisibleTileRect({
          pageWidthPx,
          pageHeightPx,
          visibleLeftPx: vpRect.left - sheetRect.left,
          visibleTopPx: vpRect.top - sheetRect.top,
          visibleRightPx: vpRect.right - sheetRect.left,
          visibleBottomPx: vpRect.bottom - sheetRect.top,
          paddingPx: 96,
        });
        if (!tile) return;

        const tileKey = `${docHash}:${entry.key}:${entryRotation}:${pageWidthPx}:${tile.xCss},${tile.yCss},${tile.widthCss}x${tile.heightCss}`;
        if (lastTileKeyRef.current === tileKey) return;
        lastTileKeyRef.current = tileKey;

        void pdfEngine
          .renderPageTileToCanvas(
            docHash,
            pdfPageNum,
            tileCanvasRef.current,
            pageWidthPx,
            entryRotation,
            tile,
            (committed) => {
              const target = tileCanvasRef.current;
              if (!target || cancelled) return;
              target.style.left = `${committed.xCss}px`;
              target.style.top = `${committed.yCss}px`;
              target.style.width = `${committed.widthCss}px`;
              target.style.height = `${committed.heightCss}px`;
              target.style.visibility = 'visible';
            },
            bakeOpticalInCanvas
              ? {
                  filter: opticalStyle.filter,
                  tintOverlay: opticalStyle.tintOverlay,
                  tintBlend: opticalStyle.tintBlend,
                }
              : undefined
          )
          .catch(() => {
            if (lastTileKeyRef.current === tileKey) {
              lastTileKeyRef.current = '';
            }
          });
      }, delayMs);
    };

    scheduleTileRender(35);

    const onScrollOrResize = () => scheduleTileRender(45);
    if (containerEl) {
      containerEl.addEventListener('scroll', onScrollOrResize, { passive: true });
    }
    window.addEventListener('resize', onScrollOrResize, { passive: true });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (containerEl) {
        containerEl.removeEventListener('scroll', onScrollOrResize);
      }
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [
    useTiledRender,
    docHash,
    entry.key,
    entryPdfPageIndex,
    entryRotation,
    pageWidthPx,
    pageHeightPx,
    bakeOpticalInCanvas,
    opticalStyle.filter,
    opticalStyle.tintOverlay,
    opticalStyle.tintBlend,
    scrollContainerRef,
  ]);

  useEffect(() => {
    if (entryKind !== 'pdf') return;
    const pdfPageNum = entryPdfPageIndex + 1;
    const onOcrUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ docHash?: string; pageNum?: number }>).detail;
      if (detail?.docHash === docHash && detail?.pageNum === pdfPageNum) {
        void loadOcrPage(docHash, pdfPageNum)
          .then((cached) => {
            if (cached && cached.spans.length > 0) {
              setTextSpans(ocrSpansToTextLayerSpans(cached.spans));
            }
          })
          .catch(() => {});
      }
    };
    window.addEventListener('folio://ocr-page-updated', onOcrUpdated);
    return () => window.removeEventListener('folio://ocr-page-updated', onOcrUpdated);
  }, [docHash, entryKind, entryPdfPageIndex]);

  const highlights = overlays?.highlights ?? EMPTY_HIGHLIGHTS;
  const strokes = overlays?.strokes ?? EMPTY_STROKES;
  const textBoxes = overlays?.textBoxes ?? EMPTY_TEXT_BOXES;
  const mathNodes = overlays?.mathNodes ?? EMPTY_MATH_NODES;
  const noteBoxes = overlays?.noteBoxes ?? EMPTY_NOTE_BOXES;
  const stamps = overlays?.stamps ?? EMPTY_STAMPS;
  const whiteouts = overlays?.whiteouts ?? EMPTY_WHITEOUTS;
  const images = overlays?.images ?? EMPTY_IMAGES;

  const activeInkTool = useMemo(() => {
    if (pinPeekMode) return 'none' as const;
    if (mode === 'study') {
      return studyTool === 'select' ? ('none' as const) : studyTool;
    }
    if (mode === 'edit') {
      if (editTool === 'pen') return 'pen' as const;
      if (editTool === 'eraser') return 'eraser' as const;
    }
    return 'none' as const;
  }, [mode, studyTool, editTool, pinPeekMode]);

  const homeworkBlue =
    getComputedStyle(document.documentElement)
      .getPropertyValue('--ink-homework')
      .trim() || '#1E3A8A';

  const handleEraseNonStrokeAt = (
    nx: number,
    ny: number,
    ensureRecorded: () => void
  ) => {
    for (const st of stamps) {
      if (Math.hypot(st.x - nx, st.y - ny) < 0.04) {
        ensureRecorded();
        removeStamp(docHash, st.id, false);
      }
    }
    for (const wo of whiteouts) {
      if (nx >= wo.x && nx <= wo.x + wo.width && ny >= wo.y && ny <= wo.y + wo.height) {
        ensureRecorded();
        removeWhiteout(docHash, wo.id, false);
      }
    }
    for (const tb of textBoxes) {
      if (nx >= tb.x && nx <= tb.x + tb.width && Math.abs(ny - tb.y) < 0.06) {
        ensureRecorded();
        removeTextBox(docHash, tb.id, false);
      }
    }
    for (const mn of mathNodes) {
      if (Math.hypot(mn.x - nx, mn.y - ny) < 0.08) {
        ensureRecorded();
        removeMathNode(docHash, mn.id, false);
      }
    }
    for (const hi of highlights) {
      if (hi.rects.some((r) => nx >= r.x && nx <= r.x + r.width && ny >= r.y && ny <= r.y + r.height)) {
        ensureRecorded();
        removeHighlight(docHash, hi.id, false);
      }
    }
  };

  const handleSheetMouseUp = () => {
    if (mode !== 'read' && !(mode === 'study' && studyTool === 'select')) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sheetRef.current) return;
    const text = sel.toString().trim();
    if (!text) return;

    const range = sel.getRangeAt(0);
    const sheetRect = sheetRef.current.getBoundingClientRect();
    const clientRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 2 && r.height > 2
    );
    if (clientRects.length === 0) return;

    const first = clientRects[0];
    const rects = clientRects.map((r) => ({
      x: Math.max(0, (r.left - sheetRect.left) / sheetRect.width),
      y: Math.max(0, (r.top - sheetRect.top) / sheetRect.height),
      width: Math.min(1, r.width / sheetRect.width),
      height: Math.min(1, r.height / sheetRect.height),
    }));

    onTextSelected?.({
      x: first.left + first.width / 2,
      y: first.top,
      text,
      pageId,
      pdfPageIndex: entry.pdfPageIndex ?? 0,
      rects,
    });
  };

  const handleSheetPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    setContextMenu(null);
    if (!sheetRef.current) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    // If an active empty text box is open and user clicks elsewhere, discard it cleanly first
    if (editingTextId) {
      discardIfEmptyTextBox(docHash, editingTextId);
      setEditingTextId(null);
    }

    const rect = sheetRef.current.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));

    // Region Screenshot Mode (works in Read, Study, and Edit modes)
    if (screenshotMode) {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragBox({ kind: 'screenshot', startX: nx, startY: ny, curX: nx, curY: ny });
      return;
    }

    // Alt+Drag or Pin Peek selection
    if (pinPeekMode || e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragBox({ kind: 'peek', startX: nx, startY: ny, curX: nx, curY: ny });
      return;
    }

    if (mode !== 'edit') {
      setSelectedElement(null);
      return;
    }

    if (editTool === 'select') {
      if (editingTextId) {
        discardIfEmptyTextBox(docHash, editingTextId);
        setEditingTextId(null);
      }
      setSelectedElement(null);
      setEditingMathId(null);
      return;
    }

    if (editTool === 'whiteout') {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragBox({ kind: 'whiteout', startX: nx, startY: ny, curX: nx, curY: ny });
      return;
    }

    if (editTool === 'ocr-math') {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragBox({ kind: 'ocr-math', startX: nx, startY: ny, curX: nx, curY: ny });
      return;
    }

    if (editTool === 'ocr-text') {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragBox({ kind: 'ocr-text', startX: nx, startY: ny, curX: nx, curY: ny });
      return;
    }

    if (editTool === 'text') {
      e.preventDefault();
      // Do not spawn a duplicate if clicking right on an existing text box
      const hitExisting = textBoxes.find(
        (tb) =>
          nx >= tb.x &&
          nx <= tb.x + Math.max(0.18, tb.width) &&
          ny >= tb.y - 0.01 &&
          ny <= tb.y + 0.06
      );
      if (hitExisting) {
        setSelectedElement({ kind: 'text', id: hitExisting.id, pageId });
        setEditingTextId(hitExisting.id);
        return;
      }

      const snapped = findSnappedBaselineY(canvasRef.current, nx, ny);
      const id = `tb-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
      const item: TextBoxItem = {
        id,
        pageId,
        x: Math.min(0.84, nx),
        y: Math.min(0.92, snapped.y),
        width: 0.34,
        text: '',
        font: defaultTextFont,
        fontSizePt: defaultTextSizePt,
        color: defaultTextColor ?? homeworkBlue,
        snappedBaseline: snapped.snapped,
        createdAt: Date.now(),
      };
      createDraftTextBox(docHash, item);
      setEditingTextId(id);
      return;
    }

    if (editTool === 'math') {
      const id = `math-${Date.now()}`;
      const item: MathNodeItem = {
        id,
        pageId,
        x: Math.min(0.8, nx),
        y: Math.min(0.88, ny),
        latex: '\\lambda_1 = 3,\\; \\lambda_2 = -1',
        fontSizePt: 16,
        color: homeworkBlue,
        createdAt: Date.now(),
      };
      addMathNode(docHash, item);
      setSelectedElement({ kind: 'math', id, pageId });
      setEditingMathId(id);
      return;
    }

    if (editTool === 'stamp') {
      const id = `stp-${Date.now()}`;
      addStamp(docHash, {
        id,
        pageId,
        kind: activeStamp,
        x: nx,
        y: ny,
        size: 0.036,
        color: activeStamp === 'cross' ? '#C84B31' : homeworkBlue,
        label: activeStamp === 'date' ? new Date().toISOString().slice(0, 10) : undefined,
        createdAt: Date.now(),
      });
      setSelectedElement({ kind: 'stamp', id, pageId });
      return;
    }

    setSelectedElement(null);
  };

  const handleSheetPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragBox || !sheetRef.current) return;
    const rect = sheetRef.current.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    setDragBox((prev) => (prev ? { ...prev, curX: nx, curY: ny } : null));
  };

  const handleSheetPointerUp = () => {
    if (!dragBox) return;
    const x = Math.min(dragBox.startX, dragBox.curX);
    const y = Math.min(dragBox.startY, dragBox.curY);
    const w = Math.abs(dragBox.curX - dragBox.startX);
    const h = Math.abs(dragBox.curY - dragBox.startY);

    if (dragBox.kind === 'whiteout') {
      const finalW = Math.max(0.06, w);
      const finalH = Math.max(0.025, h);
      const sampledColor = sampleCanvasBackgroundHex(
        canvasRef.current,
        x + finalW / 2,
        y + finalH / 2
      );
      const id = `wo-${Date.now()}`;
      addWhiteout(docHash, {
        id,
        pageId,
        x,
        y,
        width: finalW,
        height: finalH,
        color: sampledColor,
        createdAt: Date.now(),
      });
      setSelectedElement({ kind: 'whiteout', id, pageId });
    } else if (dragBox.kind === 'peek') {
      if (w > 0.04 && h > 0.03 && canvasRef.current) {
        const c = canvasRef.current;
        const sx = Math.round(x * c.width);
        const sy = Math.round(y * c.height);
        const sw = Math.max(20, Math.round(w * c.width));
        const sh = Math.max(20, Math.round(h * c.height));
        const crop = document.createElement('canvas');
        crop.width = sw;
        crop.height = sh;
        const cctx = crop.getContext('2d');
        if (cctx) {
          cctx.drawImage(c, sx, sy, sw, sh, 0, 0, sw, sh);
          addFormulaPeek(docHash, {
            id: `peek-${Date.now()}`,
            sourcePageIndex: entry.pdfPageIndex ?? 0,
            title: `Formula Peek · p.${visualPageNum}`,
            dataUrl: crop.toDataURL('image/png'),
            xPx: Math.max(24, window.innerWidth - 340),
            yPx: 76,
            widthPx: 300,
            heightPx: 160,
            collapsed: false,
          });
          showToast('Pinned Formula Peek');
        }
      }
      onPinPeekCaptured?.();
    } else if (dragBox.kind === 'ocr-math') {
      if (w <= 0.02 || h <= 0.015) {
        showToast('Drag a larger box around the formula');
      } else if (!canvasRef.current || canvasRef.current.width <= 0 || canvasRef.current.height <= 0) {
        showToast('Switch to a rendered PDF page to scan a formula');
      } else {
        const c = canvasRef.current;
        const sx = Math.max(0, Math.round(x * c.width));
        const sy = Math.max(0, Math.round(y * c.height));
        const sw = Math.max(20, Math.min(c.width - sx, Math.round(w * c.width)));
        const sh = Math.max(20, Math.min(c.height - sy, Math.round(h * c.height)));
        const crop = document.createElement('canvas');
        crop.width = sw;
        crop.height = sh;
        const cctx = crop.getContext('2d');
        if (cctx) {
          cctx.drawImage(c, sx, sy, sw, sh, 0, 0, sw, sh);
          try {
            const prepared = prepareMixTexImagePayload(crop);
            setOcrScanningBox({ x, y, width: w, height: h });
            const currentColors = useFolioStore.getState();
            const prefs = currentColors.preferences;
            const inkColor = currentColors.getActiveInkColor('pen');
            void recognizeFormulaLatex({
              prepared,
              modelId: prefs.activeOcrModelId ?? 'mixtex-onnx',
              customModelDir: prefs.ocrCustomModelPath,
              customRuntimePath: prefs.ocrCustomRuntimePath,
              endpointUrl: prefs.ocrLocalEndpointUrl,
              maxTokens: prefs.ocrMaxTokens,
            })
              .then((res) => {
                const id = `math-${Date.now()}`;
                addMathNode(docHash, {
                  id,
                  pageId,
                  x: Math.min(0.8, x),
                  y: Math.min(0.88, y),
                  latex: res.latex,
                  fontSizePt: 16,
                  color: inkColor,
                  createdAt: Date.now(),
                });
                setSelectedElement({ kind: 'math', id, pageId });
                setEditingMathId(id);
                if (typeof navigator !== 'undefined' && navigator.clipboard) {
                  void navigator.clipboard.writeText(res.latex).catch(() => {});
                }
                showToast(`Formula scanned (${res.elapsedMs}ms) — LaTeX copied`);
              })
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                showToast(msg || 'Formula OCR failed');
              })
              .finally(() => {
                setOcrScanningBox(null);
              });
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Unable to prepare formula crop');
          }
        }
      }
    } else if (dragBox.kind === 'ocr-text') {
      if (w <= 0.02 || h <= 0.015) {
        showToast('Drag a larger box over the text region');
      } else if (!canvasRef.current || canvasRef.current.width <= 0 || canvasRef.current.height <= 0) {
        showToast('Switch to a rendered PDF page to scan text');
      } else {
        const c = canvasRef.current;
        const sx = Math.max(0, Math.round(x * c.width));
        const sy = Math.max(0, Math.round(y * c.height));
        const sw = Math.max(20, Math.min(c.width - sx, Math.round(w * c.width)));
        const sh = Math.max(20, Math.min(c.height - sy, Math.round(h * c.height)));
        const crop = document.createElement('canvas');
        crop.width = sw;
        crop.height = sh;
        const cctx = crop.getContext('2d');
        if (cctx) {
          cctx.drawImage(c, sx, sy, sw, sh, 0, 0, sw, sh);
          try {
            const prepared = preparePageTextImagePayload(crop, 1280);
            setOcrScanningBox({ x, y, width: w, height: h });
            const prefs = useFolioStore.getState().preferences;
            void recognizePageText({
              prepared,
              modelId: prefs.activeTextOcrModelId ?? 'ppocr-en-lite',
              customModelDir: prefs.ocrCustomModelPath,
              customRuntimePath: prefs.ocrCustomRuntimePath,
              endpointUrl: prefs.ocrLocalEndpointUrl,
            })
              .then((res) => {
                if (!res.plainText.trim()) {
                  showToast('No recognizable text found in selection');
                  return;
                }
                if (typeof navigator !== 'undefined' && navigator.clipboard) {
                  void navigator.clipboard.writeText(res.plainText).catch(() => {});
                }
                showToast(`Extracted ${res.spans.length} lines (${res.elapsedMs}ms) — copied`);
              })
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                showToast(msg || 'Text OCR failed');
              })
              .finally(() => {
                setOcrScanningBox(null);
              });
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Unable to prepare text crop');
          }
        }
      }
    } else if (dragBox.kind === 'screenshot') {
      if (w <= 0.015 || h <= 0.015) {
        showToast('Drag a larger box to capture a screenshot');
      } else {
        setScreenshotDraft({
          docHash,
          pageId,
          visualNum: visualPageNum,
          entry,
          rectNorm: { x, y, width: w, height: h },
        });
      }
    }
    setDragBox(null);
  };

  const openElementContextMenu = (
    el: SelectedElement,
    clientX: number,
    clientY: number
  ) => {
    setSelectedElement(el);
    setContextMenu({
      kind: 'element',
      x: clientX,
      y: clientY,
      element: el,
      pageId,
      visualPageNum,
    });
  };

  const searchRects = useMemo(() => {
    if (!searchHighlightQuery || searchHighlightQuery.trim().length < 2) return [];
    const q = searchHighlightQuery.trim().toLowerCase();
    return textSpans.filter((sp) => sp.str.toLowerCase().includes(q));
  }, [searchHighlightQuery, textSpans]);

  return (
    <>
      <div
        ref={sheetRef}
        data-page-num={visualPageNum}
        onPointerDown={handleSheetPointerDown}
        onPointerMove={handleSheetPointerMove}
        onPointerUp={handleSheetPointerUp}
        onMouseUp={handleSheetMouseUp}
        onContextMenu={(e) => {
          if (!sheetRef.current) return;
          e.preventDefault();
          const rect = sheetRef.current.getBoundingClientRect();
          const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
          const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));

          const sel = window.getSelection();
          const selText = sel?.toString().trim() ?? '';
          if (sel && selText.length > 0 && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            if (sheetRef.current.contains(range.commonAncestorContainer)) {
              const rects = Array.from(range.getClientRects())
                .filter((r) => r.width > 1 && r.height > 1)
                .map((r) => ({
                  x: Math.max(0, (r.left - rect.left) / Math.max(1, rect.width)),
                  y: Math.max(0, (r.top - rect.top) / Math.max(1, rect.height)),
                  width: Math.min(1, r.width / Math.max(1, rect.width)),
                  height: Math.min(1, r.height / Math.max(1, rect.height)),
                }));
              setContextMenu({
                kind: 'selection',
                x: e.clientX,
                y: e.clientY,
                pageId,
                pdfPageIndex: entry.pdfPageIndex ?? 0,
                visualPageNum,
                text: selText,
                rects,
              });
              return;
            }
          }

          setContextMenu({
            kind: 'empty',
            x: e.clientX,
            y: e.clientY,
            pageId,
            pdfPageIndex: entry.pdfPageIndex ?? 0,
            visualPageNum,
            entry,
            normX: nx,
            normY: ny,
          });
        }}
        onPointerEnter={() => setIsPointerInPage(true)}
        onPointerLeave={() => {
          const sel = window.getSelection();
          if (
            sel &&
            !sel.isCollapsed &&
            sel.rangeCount > 0 &&
            sheetRef.current?.contains(sel.getRangeAt(0).commonAncestorContainer)
          ) {
            return;
          }
          setIsPointerInPage(false);
        }}
        className={`relative mx-auto overflow-hidden select-none folio-radius-paper folio-paper-shadow ${
          entry.kind === 'inserted'
            ? `paper-template-${entry.insertedPage?.template ?? 'dot'}`
            : ''
        }`}
        style={{
          width: pageWidthPx,
          height: pageHeightPx,
          contain: 'layout paint style',
          backgroundColor: 'var(--bg-paper)',
          cursor:
            screenshotMode || pinPeekMode
              ? 'crosshair'
              : mode === 'edit' && (editTool === 'text' || editTool === 'math' || editTool === 'stamp')
              ? 'text'
              : mode === 'edit' && (editTool === 'whiteout' || editTool === 'ocr-math' || editTool === 'ocr-text')
              ? 'crosshair'
              : 'default',
        }}
      >
        {/* Underlying PDF Canvas or Low-Res Placeholder */}
        {entry.kind === 'pdf' && (
          <div
            className="absolute inset-0 w-full h-full overflow-hidden"
            style={
              !bakeOpticalInCanvas && opticalStyle.filter && opticalStyle.filter !== 'none'
                ? { filter: opticalStyle.filter }
                : undefined
            }
          >
            {loadError ? (
              <div
                data-pdf-load-error="true"
                className="w-full h-full flex flex-col items-center justify-center gap-2 px-6 text-center"
                style={{ color: 'var(--text-muted)' }}
              >
                <span
                  className="text-xs font-medium"
                  style={{ color: 'var(--text-ink)' }}
                >
                  Unable to load page {visualPageNum}
                </span>
                <span className="text-[11px] max-w-xs break-words opacity-80">
                  {loadError}
                </span>
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setLoadError(null);
                      setRetryNonce((n) => n + 1);
                    }}
                    className="folio-tactile-btn h-7 px-3 text-[11px] font-medium rounded-full border cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-ink)',
                    }}
                  >
                    Retry
                  </button>
                  {isTauriRuntime() && !isForcedPdfJsForDocument(docHash) && (
                    <button
                      type="button"
                      onClick={() => {
                        switchDocumentToPdfJs(docHash);
                        setLoadError(null);
                        setRetryNonce((n) => n + 1);
                        showToast('Switched to PDF.js compatibility engine for this document');
                      }}
                      className="folio-tactile-btn h-7 px-3 text-[11px] font-medium rounded-full border cursor-pointer"
                      style={{
                        backgroundColor: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                        borderColor: 'color-mix(in srgb, var(--accent) 35%, transparent)',
                        color: 'var(--accent)',
                      }}
                    >
                      Compatibility Mode (PDF.js)
                    </button>
                  )}
                </div>
              </div>
            ) : shouldRenderFull ? (
              <>
                <canvas
                  ref={canvasRef}
                  className="w-full h-full block"
                  style={{ imageRendering: 'auto' }}
                />
                {useTiledRender && (
                  <canvas
                    ref={tileCanvasRef}
                    data-pdf-tile-canvas="true"
                    className="pointer-events-none absolute block"
                    style={{ visibility: 'hidden', imageRendering: 'auto' }}
                  />
                )}
              </>
            ) : (
              <div
                className="w-full h-full flex items-center justify-center text-xs"
                style={{ color: 'var(--text-muted)' }}
              >
                Page {visualPageNum}
              </div>
            )}

            {!bakeOpticalInCanvas && opticalStyle.tintOverlay && (
              <div
                className="pointer-events-none absolute inset-0"
                style={{
                  backgroundColor: opticalStyle.tintOverlay,
                  mixBlendMode: opticalStyle.tintBlend,
                }}
              />
            )}
          </div>
        )}

        {entry.kind === 'inserted' && (
          <span
            className="pointer-events-none absolute top-2.5 right-3 text-[10px] uppercase tracking-wider opacity-45"
            style={{ color: 'var(--text-muted)' }}
          >
            Solution Sheet · {entry.insertedPage?.template}
          </span>
        )}

        {/* Search match highlights */}
        {searchRects.map((sp, i) => (
          <div
            key={i}
            className="pointer-events-none absolute z-10 animate-pulse"
            style={{
              left: `${sp.xPct}%`,
              top: `${sp.yPct}%`,
              width: `${sp.widthPct}%`,
              height: `${sp.heightPct}%`,
              backgroundColor: 'rgba(245, 190, 65, 0.45)',
              borderRadius: '2px',
            }}
          />
        ))}

        {/* Non-destructive Text Highlights */}
        {highlights.map((hi) => {
          const isSelected =
            selectedElement?.kind === 'highlight' && selectedElement.id === hi.id;
          return hi.rects.map((r, i) => (
            <div
              key={`${hi.id}-${i}`}
              onPointerDown={(e) => {
                if (!isSelectMode || e.button !== 0) return;
                e.stopPropagation();
                setSelectedElement({ kind: 'highlight', id: hi.id, pageId });
              }}
              onContextMenu={(e) => {
                if (mode === 'read') return;
                e.preventDefault();
                e.stopPropagation();
                openElementContextMenu(
                  { kind: 'highlight', id: hi.id, pageId },
                  e.clientX,
                  e.clientY
                );
              }}
              className="absolute z-10"
              style={{
                pointerEvents: isSelectMode ? 'auto' : 'none',
                left: `${r.x * 100}%`,
                top: `${r.y * 100}%`,
                width: `${r.width * 100}%`,
                height: `${r.height * 100}%`,
                backgroundColor:
                  hi.color === 'coral'
                    ? 'rgba(224, 122, 95, 0.34)'
                    : 'rgba(243, 200, 106, 0.42)',
                border: isSelected ? '1px solid var(--accent)' : '1px solid transparent',
                mixBlendMode: opticalStyle.isDarkPage ? 'screen' : 'multiply',
              }}
            />
          ));
        })}

        {/* Invisible Selectable PDF Text Layer (mounted lazily on current, hovered, or searched page) */}
        {entry.kind === 'pdf' &&
          shouldRenderFull &&
          (mode === 'read' || (mode === 'study' && studyTool === 'select')) &&
          (Boolean(isCurrentPage) || isPointerInPage || Boolean(searchHighlightQuery)) && (
            <div className="folio-text-layer z-10">
              {textSpans.map((sp, i) => (
                <span
                  key={i}
                  style={{
                    left: `${sp.xPct}%`,
                    top: `${sp.yPct}%`,
                    fontSize: `${(sp.fontSizePct / 100) * pageHeightPx}px`,
                    transform: sp.angleDeg ? `rotate(${sp.angleDeg}deg)` : undefined,
                  }}
                >
                  {sp.str}
                </span>
              ))}
            </div>
          )}

        {/* Whiteout Patches (Selectable, Movable, Corner Resizable) */}
        {whiteouts.map((wo) => (
          <EditableWhiteoutBox
            key={wo.id}
            whiteout={wo}
            sheetRef={sheetRef}
            selected={
              selectedElement?.kind === 'whiteout' && selectedElement.id === wo.id
            }
            interactive={mode !== 'read'}
            eraserActive={mode === 'edit' && editTool === 'eraser'}
            onSelect={() => setSelectedElement({ kind: 'whiteout', id: wo.id, pageId })}
            onStartDrag={() => recordHistorySnapshot(docHash)}
            onUpdate={(patch) => updateWhiteout(docHash, wo.id, patch, false)}
            onDelete={() => removeWhiteout(docHash, wo.id)}
            onContextMenu={(cx, cy) =>
              openElementContextMenu({ kind: 'whiteout', id: wo.id, pageId }, cx, cy)
            }
          />
        ))}

        {/* Pasted Images (Selectable, Movable, Corner Resizable) */}
        {images.map((im) => (
          <EditableImageBox
            key={im.id}
            image={im}
            sheetRef={sheetRef}
            selected={selectedElement?.kind === 'image' && selectedElement.id === im.id}
            editable={mode !== 'read'}
            eraserActive={mode === 'edit' && editTool === 'eraser'}
            onSelect={() => setSelectedElement({ kind: 'image', id: im.id, pageId })}
            onStartDrag={() => recordHistorySnapshot(docHash)}
            onUpdate={(patch) => updatePastedImage(docHash, im.id, patch, false)}
            onDelete={() => removePastedImage(docHash, im.id)}
            onContextMenu={(cx, cy) =>
              openElementContextMenu({ kind: 'image', id: im.id, pageId }, cx, cy)
            }
          />
        ))}

        {/* Vector Ink Layer (perfect-freehand + Select/Drag/ContextMenu) */}
        <InkCanvas
          docHash={docHash}
          pageId={pageId}
          strokes={strokes}
          activeTool={activeInkTool}
          selectMode={isSelectMode}
          selectedStrokeId={
            selectedElement?.kind === 'stroke' && selectedElement.pageId === pageId
              ? selectedElement.id
              : null
          }
          onSelectStroke={(id) => setSelectedElement({ kind: 'stroke', id, pageId })}
          onContextMenuStroke={(id, cx, cy) =>
            openElementContextMenu({ kind: 'stroke', id, pageId }, cx, cy)
          }
          widthPx={pageWidthPx}
          heightPx={pageHeightPx}
          isDarkPage={opticalStyle.isDarkPage}
          onEraseOtherAtPoint={handleEraseNonStrokeAt}
        />

        {/* Stamps (Selectable, Movable, Corner Resizable) */}
        {stamps.map((st) => (
          <EditableStampItem
            key={st.id}
            stamp={st}
            pageWidthPx={pageWidthPx}
            sheetRef={sheetRef}
            selected={selectedElement?.kind === 'stamp' && selectedElement.id === st.id}
            interactive={mode !== 'read'}
            eraserActive={mode === 'edit' && editTool === 'eraser'}
            onSelect={() => setSelectedElement({ kind: 'stamp', id: st.id, pageId })}
            onStartDrag={() => recordHistorySnapshot(docHash)}
            onUpdate={(patch) => updateStamp(docHash, st.id, patch, false)}
            onDelete={() => removeStamp(docHash, st.id)}
            onContextMenu={(cx, cy) =>
              openElementContextMenu({ kind: 'stamp', id: st.id, pageId }, cx, cy)
            }
          />
        ))}

        {/* Homework Typewriter Text Boxes (Direct Move, Corner Resize, No Ghosts, Clamped Mini-Toolbar) */}
        {textBoxes.map((tb) => {
          const isSelected =
            (selectedElement?.kind === 'text' && selectedElement.id === tb.id) ||
            selectedTextBoxId === tb.id;
          const isEditingThis = editingTextId === tb.id && mode === 'edit';

          return (
            <EditableTextBox
              key={tb.id}
              textBox={tb}
              pageWidthPx={pageWidthPx}
              sheetRef={sheetRef}
              selected={isSelected && mode !== 'read'}
              editing={isEditingThis}
              interactive={mode !== 'read'}
              eraserActive={mode === 'edit' && editTool === 'eraser'}
              onSelect={() => {
                setSelectedElement({ kind: 'text', id: tb.id, pageId });
              }}
              onStartEdit={() => {
                setSelectedElement({ kind: 'text', id: tb.id, pageId });
                if (mode === 'edit') {
                  setEditingTextId(tb.id);
                }
              }}
              onBlurEmptyCheck={() => {
                discardIfEmptyTextBox(docHash, tb.id);
                if (editingTextId === tb.id) setEditingTextId(null);
              }}
              onStartDrag={() => recordHistorySnapshot(docHash)}
              onUpdate={(patch, record = false) => {
                if (
                  patch.font !== undefined ||
                  patch.fontSizePt !== undefined ||
                  patch.color !== undefined
                ) {
                  setDefaultTextStyle({
                    font: patch.font,
                    fontSizePt: patch.fontSizePt,
                    color: patch.color,
                  });
                }
                updateTextBox(docHash, tb.id, patch, record);
              }}
              onConvertToMath={() => {
                const latex = tb.text.trim() || 'x = 1';
                const mathId = `math-${Date.now()}`;
                addMathNode(docHash, {
                  id: mathId,
                  pageId,
                  x: tb.x,
                  y: tb.y,
                  latex,
                  fontSizePt: tb.fontSizePt,
                  color: tb.color,
                  createdAt: Date.now(),
                });
                removeTextBox(docHash, tb.id);
                setSelectedElement({ kind: 'math', id: mathId, pageId });
                setEditingTextId(null);
              }}
              onDelete={() => {
                removeTextBox(docHash, tb.id);
                setSelectedElement(null);
                setEditingTextId(null);
              }}
              onContextMenu={(cx, cy) =>
                openElementContextMenu({ kind: 'text', id: tb.id, pageId }, cx, cy)
              }
            />
          );
        })}

        {/* Rendered KaTeX Math Nodes (Selectable, Movable, Editable) */}
        {mathNodes.map((mn) => (
          <MathNodeOverlay
            key={mn.id}
            node={mn}
            sheetRef={sheetRef}
            selected={selectedElement?.kind === 'math' && selectedElement.id === mn.id}
            isEditing={editingMathId === mn.id}
            editable={mode !== 'read'}
            eraserActive={mode === 'edit' && editTool === 'eraser'}
            onSelect={() => setSelectedElement({ kind: 'math', id: mn.id, pageId })}
            onStartDrag={() => recordHistorySnapshot(docHash)}
            onStartEdit={() => {
              setSelectedElement({ kind: 'math', id: mn.id, pageId });
              setEditingMathId(mn.id);
            }}
            onStopEdit={() => setEditingMathId(null)}
            onChange={(patch, record = false) =>
              updateMathNode(docHash, mn.id, patch, record)
            }
            onDelete={() => removeMathNode(docHash, mn.id)}
            onContextMenu={(cx, cy) =>
              openElementContextMenu({ kind: 'math', id: mn.id, pageId }, cx, cy)
            }
          />
        ))}

        {/* Study Markdown + KaTeX Note Boxes */}
        {noteBoxes.map((nb) => (
          <NoteOverlay
            key={nb.id}
            docHash={docHash}
            note={nb}
            containerRef={sheetRef}
          />
        ))}

        {/* Drag Preview Box for Whiteout, Formula Peek, OCR, or Screenshot */}
        {dragBox && (
          <div
            className="pointer-events-none absolute z-30 border-2 border-dashed"
            style={{
              left: `${Math.min(dragBox.startX, dragBox.curX) * 100}%`,
              top: `${Math.min(dragBox.startY, dragBox.curY) * 100}%`,
              width: `${Math.abs(dragBox.curX - dragBox.startX) * 100}%`,
              height: `${Math.abs(dragBox.curY - dragBox.startY) * 100}%`,
              borderColor:
                dragBox.kind === 'peek' ||
                dragBox.kind === 'ocr-math' ||
                dragBox.kind === 'ocr-text' ||
                dragBox.kind === 'screenshot'
                  ? 'var(--accent)'
                  : 'var(--text-muted)',
              backgroundColor:
                dragBox.kind === 'screenshot'
                  ? 'transparent'
                  : dragBox.kind === 'peek' ||
                      dragBox.kind === 'ocr-math' ||
                      dragBox.kind === 'ocr-text'
                    ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                    : 'rgba(255,255,255,0.65)',
              boxShadow:
                dragBox.kind === 'screenshot'
                  ? '0 0 0 9999px rgba(15, 23, 42, 0.32)'
                  : undefined,
            }}
          >
            {dragBox.kind === 'screenshot' && (
              <span
                className="absolute -bottom-6 right-0 px-1.5 py-0.5 rounded text-[10px] font-mono shadow-sm whitespace-nowrap"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-ink)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {Math.max(1, Math.round(Math.abs(dragBox.curX - dragBox.startX) * pageWidthPx * 2))} ×{' '}
                {Math.max(1, Math.round(Math.abs(dragBox.curY - dragBox.startY) * pageHeightPx * 2))} px
              </span>
            )}
          </div>
        )}

        {/* Active OCR Scanning Overlay */}
        {ocrScanningBox && (
          <div
            className="pointer-events-none absolute z-30 border-2 border-dashed flex items-center justify-center"
            style={{
              left: `${ocrScanningBox.x * 100}%`,
              top: `${ocrScanningBox.y * 100}%`,
              width: `${ocrScanningBox.width * 100}%`,
              height: `${ocrScanningBox.height * 100}%`,
              borderColor: 'var(--accent)',
              backgroundColor: 'color-mix(in srgb, var(--accent) 12%, transparent)',
            }}
          >
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium shadow-sm"
              style={{
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-ink)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <Sparkles size={11} style={{ color: 'var(--accent)' }} />
              Scanning LaTeX…
            </span>
          </div>
        )}
      </div>

      <CanvasContextMenu
        docHash={docHash}
        menu={contextMenu}
        onClose={() => setContextMenu(null)}
        onEditElement={(el) => {
          if (el.kind === 'text') setEditingTextId(el.id);
          if (el.kind === 'math') setEditingMathId(el.id);
        }}
        onQuickAddAt={(kind, targetPageId, nx, ny) => {
          const st = useFolioStore.getState();
          const ink = st.getActiveInkColor('pen');
          if (kind === 'text') {
            st.setMode('edit');
            const id = `tb-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
            createDraftTextBox(docHash, {
              id,
              pageId: targetPageId,
              x: Math.min(0.84, nx),
              y: Math.min(0.92, ny),
              width: 0.34,
              text: '',
              font: defaultTextFont,
              fontSizePt: defaultTextSizePt,
              color: defaultTextColor ?? ink,
              createdAt: Date.now(),
            });
            setEditingTextId(id);
          } else if (kind === 'math') {
            st.setMode('edit');
            const id = `math-${Date.now()}`;
            addMathNode(docHash, {
              id,
              pageId: targetPageId,
              x: Math.min(0.8, nx),
              y: Math.min(0.88, ny),
              latex: '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
              fontSizePt: 16,
              color: ink,
              createdAt: Date.now(),
            });
            setSelectedElement({ kind: 'math', id, pageId: targetPageId });
            setEditingMathId(id);
          } else {
            const id = `note-${Date.now()}`;
            st.addNoteBox(docHash, {
              id,
              pageId: targetPageId,
              x: Math.min(0.65, nx),
              y: Math.min(0.82, ny),
              width: 0.34,
              content: '',
              createdAt: Date.now(),
            });
          }
        }}
        onPasteAt={(targetPageId, nx, ny) => {
          if (selectedElement && selectedElement.pageId === targetPageId) {
            duplicateElement(docHash, selectedElement);
            return;
          }
          void nx;
          void ny;
          showToast('Use Ctrl+V to paste an image, or select an item to duplicate');
        }}
      />
    </>
  );
};

export const PdfPageSheet = React.memo(PdfPageSheetInner);

interface EditableTextBoxProps {
  textBox: TextBoxItem;
  pageWidthPx: number;
  sheetRef: React.RefObject<HTMLDivElement | null>;
  selected: boolean;
  editing: boolean;
  interactive: boolean;
  eraserActive: boolean;
  onSelect: () => void;
  onStartEdit: () => void;
  onBlurEmptyCheck: () => void;
  onStartDrag: () => void;
  onUpdate: (patch: Partial<TextBoxItem>, record?: boolean) => void;
  onConvertToMath: () => void;
  onDelete: () => void;
  onContextMenu: (cx: number, cy: number) => void;
}

const EditableTextBox: React.FC<EditableTextBoxProps> = ({
  textBox,
  pageWidthPx,
  sheetRef,
  selected,
  editing,
  interactive,
  eraserActive,
  onSelect,
  onStartEdit,
  onBlurEmptyCheck,
  onStartDrag,
  onUpdate,
  onConvertToMath,
  onDelete,
  onContextMenu,
}) => {
  const fontFamily = resolveTextFontFamily(textBox.font);
  const scaledFontPx = textBox.fontSizePt * (pageWidthPx / 760);

  const justDraggedRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const onStartDragRef = useRef(onStartDrag);
  const onUpdateRef = useRef(onUpdate);
  onStartDragRef.current = onStartDrag;
  onUpdateRef.current = onUpdate;

  const dragRef = useRef<{
    mode: 'move' | 'resize';
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    ow: number;
    recorded: boolean;
  } | null>(null);

  useEffect(() => () => cleanupDragRef.current?.(), []);

  const endDrag = () => {
    cleanupDragRef.current?.();
    cleanupDragRef.current = null;
    dragRef.current = null;
    if (justDraggedRef.current) {
      setTimeout(() => {
        justDraggedRef.current = false;
      }, 120);
    }
  };

  const applyDragPoint = (clientX: number, clientY: number) => {
    if (!dragRef.current || !sheetRef.current) return;
    if (Math.hypot(clientX - dragRef.current.sx, clientY - dragRef.current.sy) < 3) return;
    const rect = sheetRef.current.getBoundingClientRect();
    const dx = (clientX - dragRef.current.sx) / Math.max(1, rect.width);
    const dy = (clientY - dragRef.current.sy) / Math.max(1, rect.height);
    justDraggedRef.current = true;
    if (!dragRef.current.recorded) {
      onStartDragRef.current();
      dragRef.current.recorded = true;
    }
    if (dragRef.current.mode === 'move') {
      onUpdateRef.current({
        x: Math.max(0.01, Math.min(0.9, dragRef.current.ox + dx)),
        y: Math.max(0.01, Math.min(0.94, dragRef.current.oy + dy)),
      });
    } else {
      onUpdateRef.current({
        width: Math.max(0.12, Math.min(0.88, dragRef.current.ow + dx)),
      });
    }
  };

  const beginDrag = (e: React.PointerEvent, mode: 'move' | 'resize') => {
    if (!interactive) return;
    e.stopPropagation();
    if (eraserActive) {
      onDelete();
      return;
    }
    cleanupDragRef.current?.();
    justDraggedRef.current = false;
    onSelect();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events may not support capture
    }
    dragRef.current = {
      mode,
      sx: e.clientX,
      sy: e.clientY,
      ox: textBox.x,
      oy: textBox.y,
      ow: textBox.width,
      recorded: false,
    };

    const onWindowMove = (ev: PointerEvent) => applyDragPoint(ev.clientX, ev.clientY);
    const onWindowEnd = () => endDrag();
    window.addEventListener('pointermove', onWindowMove);
    window.addEventListener('pointerup', onWindowEnd);
    window.addEventListener('pointercancel', onWindowEnd);
    cleanupDragRef.current = () => {
      window.removeEventListener('pointermove', onWindowMove);
      window.removeEventListener('pointerup', onWindowEnd);
      window.removeEventListener('pointercancel', onWindowEnd);
    };
  };

  return (
    <div
      data-canvas-element="text"
      onPointerDown={(e) => {
        if (!interactive || e.button !== 0) return;
        e.stopPropagation();
        if (eraserActive) {
          onDelete();
          return;
        }
        if (!editing) {
          beginDrag(e, 'move');
        } else {
          onSelect();
        }
      }}
      onPointerCancel={endDrag}
      onDoubleClick={(e) => {
        if (!interactive) return;
        e.stopPropagation();
        onStartEdit();
      }}
      onClick={(e) => {
        if (!interactive) return;
        e.stopPropagation();
        if (!editing && !justDraggedRef.current && textBox.text === '') onStartEdit();
      }}
      onContextMenu={(e) => {
        if (!interactive) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
      className={`absolute ${selected ? 'z-30' : 'z-20'} group`}
      style={{
        left: `${textBox.x * 100}%`,
        top: `${textBox.y * 100}%`,
        width: `${Math.max(18, textBox.width * 100)}%`,
        minWidth: 110,
        border: selected
          ? '1px solid var(--accent)'
          : '1px solid transparent',
        borderRadius: '3px',
        cursor: interactive && !editing ? 'move' : 'text',
        touchAction: interactive && !editing ? 'none' : 'auto',
      }}
    >
      {/* Clamped Contextual Mini-Toolbar while selected/editing */}
      {selected && (
        <TextMiniToolbar
          textBox={textBox}
          pageWidthPx={pageWidthPx}
          onChange={(patch) => onUpdate(patch, true)}
          onConvertToMath={onConvertToMath}
          onDelete={onDelete}
        />
      )}

      {/* Quiet 6-Dot Drag Handle on Top Edge when selected */}
      {selected && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => beginDrag(e, 'move')}
          className="absolute -top-2.5 left-1/2 -translate-x-1/2 px-1.5 h-3.5 flex items-center justify-center border folio-radius-ui cursor-grab active:cursor-grabbing z-30"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--accent)',
            touchAction: 'none',
          }}
          title="Drag to move"
          aria-label="Drag text box"
        >
          <GripHorizontal size={11} />
        </button>
      )}

      {editing ? (
        <textarea
          autoFocus
          value={textBox.text}
          rows={Math.max(1, textBox.text.split('\n').length)}
          placeholder="Type answer…"
          onPointerDown={(e) => e.stopPropagation()}
          onFocus={onStartEdit}
          onBlur={(e) => {
            if (Date.now() - textBox.createdAt < 180) return;
            const related = e.relatedTarget as HTMLElement | null;
            if (related?.closest?.('[data-text-style-control="true"]')) return;
            onBlurEmptyCheck();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              onBlurEmptyCheck();
            }
          }}
          onChange={(e) => onUpdate({ text: e.target.value })}
          className="bg-transparent outline-none resize-none px-1.5 py-0.5 leading-snug w-full block"
          style={{
            color: textBox.color,
            fontFamily,
            fontSize: `${Math.max(11, scaledFontPx)}px`,
          }}
        />
      ) : (
        <div
          onClick={(e) => {
            if (!interactive || justDraggedRef.current) return;
            e.stopPropagation();
            if (!selected) onSelect();
          }}
          className="px-1.5 py-0.5 leading-snug whitespace-pre-wrap break-words"
          style={{
            color: textBox.color,
            fontFamily,
            fontSize: `${Math.max(11, scaledFontPx)}px`,
            minHeight: '1.4em',
          }}
        >
          {textBox.text}
        </div>
      )}

      {/* 6px Corner Width Resize Handle */}
      {selected && (
        <div
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => beginDrag(e, 'resize')}
          className="absolute -bottom-1 -right-1 w-[7px] h-[7px] rounded-[1px] cursor-ew-resize z-30"
          style={{
            backgroundColor: 'var(--bg-paper)',
            border: '1.5px solid var(--accent)',
            touchAction: 'none',
          }}
          title="Resize width"
        />
      )}
    </div>
  );
};

interface MathNodeOverlayProps {
  node: MathNodeItem;
  sheetRef: React.RefObject<HTMLDivElement | null>;
  selected: boolean;
  isEditing: boolean;
  editable: boolean;
  eraserActive: boolean;
  onSelect: () => void;
  onStartDrag: () => void;
  onStartEdit: () => void;
  onStopEdit: () => void;
  onChange: (patch: Partial<MathNodeItem>, record?: boolean) => void;
  onDelete: () => void;
  onContextMenu: (cx: number, cy: number) => void;
}

const MATH_CHIPS = [
  { label: 'frac', snippet: '\\frac{a}{b}' },
  { label: 'λ', snippet: '\\lambda' },
  { label: '∫', snippet: '\\int_0^\\infty ' },
  { label: '∑', snippet: '\\sum_{i=1}^n ' },
  { label: '[matrix]', snippet: '\\begin{bmatrix} 2 & 1 \\\\ 2 & 1 \\end{bmatrix}' },
];

const MathNodeOverlay: React.FC<MathNodeOverlayProps> = ({
  node,
  sheetRef,
  selected,
  isEditing,
  editable,
  eraserActive,
  onSelect,
  onStartDrag,
  onStartEdit,
  onStopEdit,
  onChange,
  onDelete,
  onContextMenu,
}) => {
  const html = useMemo(() => renderLatexOnly(node.latex, true), [node.latex]);
  const dragRef = useRef<{
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    recorded: boolean;
  } | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const onStartDragRef = useRef(onStartDrag);
  const onChangeRef = useRef(onChange);
  onStartDragRef.current = onStartDrag;
  onChangeRef.current = onChange;

  useEffect(() => () => cleanupDragRef.current?.(), []);

  return (
    <div
      data-canvas-element="math"
      onPointerDown={(e) => {
        if (!editable || e.button !== 0) return;
        e.stopPropagation();
        if (eraserActive) {
          onDelete();
          return;
        }
        onSelect();
        if (isEditing) return;
        cleanupDragRef.current?.();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic pointer events may not support capture
        }
        dragRef.current = {
          sx: e.clientX,
          sy: e.clientY,
          ox: node.x,
          oy: node.y,
          recorded: false,
        };
        const onWindowMove = (ev: PointerEvent) => {
          if (!dragRef.current || !sheetRef.current) return;
          if (Math.hypot(ev.clientX - dragRef.current.sx, ev.clientY - dragRef.current.sy) < 3) {
            return;
          }
          const rect = sheetRef.current.getBoundingClientRect();
          const dx = (ev.clientX - dragRef.current.sx) / Math.max(1, rect.width);
          const dy = (ev.clientY - dragRef.current.sy) / Math.max(1, rect.height);
          if (!dragRef.current.recorded) {
            onStartDragRef.current();
            dragRef.current.recorded = true;
          }
          onChangeRef.current({
            x: Math.max(0.01, Math.min(0.9, dragRef.current.ox + dx)),
            y: Math.max(0.01, Math.min(0.92, dragRef.current.oy + dy)),
          });
        };
        const stopDrag = () => {
          dragRef.current = null;
          window.removeEventListener('pointermove', onWindowMove);
          window.removeEventListener('pointerup', stopDrag);
          window.removeEventListener('pointercancel', stopDrag);
          cleanupDragRef.current = null;
        };
        cleanupDragRef.current = stopDrag;
        window.addEventListener('pointermove', onWindowMove);
        window.addEventListener('pointerup', stopDrag);
        window.addEventListener('pointercancel', stopDrag);
      }}
      onDoubleClick={(e) => {
        if (!editable) return;
        e.stopPropagation();
        onStartEdit();
      }}
      onContextMenu={(e) => {
        if (!editable) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
      className={`absolute ${selected ? 'z-30' : 'z-20'} group`}
      style={{
        left: `${node.x * 100}%`,
        top: `${node.y * 100}%`,
        color: node.color,
        border: selected && !isEditing ? '1px solid var(--accent)' : '1px solid transparent',
        borderRadius: '3px',
        cursor: editable && !isEditing ? 'move' : 'default',
        touchAction: editable && !isEditing ? 'none' : 'auto',
      }}
    >
      {isEditing ? (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="p-2 border folio-tray-shadow folio-radius-ui w-[280px]"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--accent)',
            color: 'var(--text-ink)',
          }}
        >
          <div className="flex items-center justify-between gap-1 mb-1.5">
            <span
              className="text-[10px] font-semibold flex items-center gap-1"
              style={{ color: 'var(--accent)' }}
            >
              <Sigma size={11} /> LaTeX Equation
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={onDelete}
                className="p-0.5 cursor-pointer"
                style={{ color: 'var(--ink-coral)' }}
                title="Delete formula"
              >
                <Trash2 size={11} />
              </button>
              <button
                type="button"
                onClick={onStopEdit}
                className="px-1.5 py-0.5 text-[10px] font-medium folio-radius-ui cursor-pointer"
                style={{ backgroundColor: 'var(--accent)', color: '#FCFBF8' }}
              >
                Done
              </button>
            </div>
          </div>

          <input
            autoFocus
            type="text"
            value={node.latex}
            onChange={(e) => onChange({ latex: e.target.value }, true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === 'Escape') {
                e.stopPropagation();
                onStopEdit();
              }
            }}
            className="w-full px-2 py-1 text-xs border folio-radius-ui outline-none mb-1.5"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              fontFamily: 'var(--font-mono)',
            }}
          />

          <div className="flex flex-wrap gap-1 mb-1.5">
            {MATH_CHIPS.map((c) => (
              <button
                key={c.label}
                type="button"
                onClick={() => onChange({ latex: `${node.latex} ${c.snippet}`.trim() }, true)}
                className="px-1.5 py-0.5 text-[10px] border folio-radius-ui cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                {c.label}
              </button>
            ))}
          </div>

          <div
            className="p-1.5 border folio-radius-paper overflow-x-auto"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--divider-hairline)',
              color: node.color,
            }}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      ) : (
        <div
          className="px-1.5 py-0.5 rounded hover:bg-black/5"
          style={{ fontSize: `${node.fontSizePt}px` }}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      )}
    </div>
  );
};

interface EditableStampItemProps {
  stamp: StampItem;
  pageWidthPx: number;
  sheetRef: React.RefObject<HTMLDivElement | null>;
  selected: boolean;
  interactive: boolean;
  eraserActive: boolean;
  onSelect: () => void;
  onStartDrag: () => void;
  onUpdate: (patch: Partial<StampItem>) => void;
  onDelete: () => void;
  onContextMenu: (cx: number, cy: number) => void;
}

const EditableStampItem: React.FC<EditableStampItemProps> = ({
  stamp,
  pageWidthPx,
  sheetRef,
  selected,
  interactive,
  eraserActive,
  onSelect,
  onStartDrag,
  onUpdate,
  onDelete,
  onContextMenu,
}) => {
  const dragRef = useRef<{
    mode: 'move' | 'resize';
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    osize: number;
    recorded: boolean;
  } | null>(null);

  return (
    <div
      data-canvas-element="stamp"
      onPointerDown={(e) => {
        if (!interactive || e.button !== 0) return;
        e.stopPropagation();
        if (eraserActive) {
          onDelete();
          return;
        }
        onSelect();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = {
          mode: 'move',
          sx: e.clientX,
          sy: e.clientY,
          ox: stamp.x,
          oy: stamp.y,
          osize: stamp.size,
          recorded: false,
        };
      }}
      onPointerMove={(e) => {
        if (!dragRef.current || !sheetRef.current) return;
        const rect = sheetRef.current.getBoundingClientRect();
        const dx = (e.clientX - dragRef.current.sx) / Math.max(1, rect.width);
        const dy = (e.clientY - dragRef.current.sy) / Math.max(1, rect.height);
        if (Math.hypot(dx, dy) < 0.002) return;
        if (!dragRef.current.recorded) {
          onStartDrag();
          dragRef.current.recorded = true;
        }
        if (dragRef.current.mode === 'move') {
          onUpdate({
            x: Math.max(0.02, Math.min(0.98, dragRef.current.ox + dx)),
            y: Math.max(0.02, Math.min(0.98, dragRef.current.oy + dy)),
          });
        } else {
          onUpdate({
            size: Math.max(0.02, Math.min(0.18, dragRef.current.osize + dx)),
          });
        }
      }}
      onPointerUp={() => {
        dragRef.current = null;
      }}
      onContextMenu={(e) => {
        if (!interactive) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
      className="absolute z-20 -translate-x-1/2 -translate-y-1/2 select-none p-1"
      style={{
        left: `${stamp.x * 100}%`,
        top: `${stamp.y * 100}%`,
        color: stamp.color,
        border: selected ? '1px solid var(--accent)' : '1px solid transparent',
        borderRadius: '3px',
        cursor: interactive ? 'move' : 'default',
      }}
    >
      {stamp.kind === 'check' && (
        <Check size={Math.max(18, stamp.size * pageWidthPx)} strokeWidth={2.8} />
      )}
      {stamp.kind === 'cross' && (
        <X size={Math.max(18, stamp.size * pageWidthPx)} strokeWidth={2.8} />
      )}
      {stamp.kind === 'circle' && (
        <div
          className="rounded-full border-2"
          style={{
            width: Math.max(20, stamp.size * pageWidthPx),
            height: Math.max(20, stamp.size * pageWidthPx),
            borderColor: stamp.color,
          }}
        />
      )}
      {stamp.kind === 'box' && (
        <div
          className="border-2"
          style={{
            width: Math.max(20, stamp.size * pageWidthPx),
            height: Math.max(20, stamp.size * pageWidthPx),
            borderColor: stamp.color,
          }}
        />
      )}
      {stamp.kind === 'date' && (
        <span
          className="px-1.5 py-0.5 text-[11px] font-medium border folio-radius-ui"
          style={{
            borderColor: stamp.color,
            fontFamily: 'var(--font-mono)',
            backgroundColor: 'color-mix(in srgb, var(--bg-paper) 85%, transparent)',
          }}
        >
          {stamp.label}
        </span>
      )}

      {selected && (
        <div
          onPointerDown={(e) => {
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragRef.current = {
              mode: 'resize',
              sx: e.clientX,
              sy: e.clientY,
              ox: stamp.x,
              oy: stamp.y,
              osize: stamp.size,
              recorded: false,
            };
          }}
          className="absolute -bottom-1 -right-1 w-[7px] h-[7px] rounded-[1px] cursor-nwse-resize"
          style={{
            backgroundColor: 'var(--bg-paper)',
            border: '1.5px solid var(--accent)',
          }}
        />
      )}
    </div>
  );
};

interface EditableWhiteoutBoxProps {
  whiteout: WhiteoutItem;
  sheetRef: React.RefObject<HTMLDivElement | null>;
  selected: boolean;
  interactive: boolean;
  eraserActive: boolean;
  onSelect: () => void;
  onStartDrag: () => void;
  onUpdate: (patch: Partial<WhiteoutItem>) => void;
  onDelete: () => void;
  onContextMenu: (cx: number, cy: number) => void;
}

const EditableWhiteoutBox: React.FC<EditableWhiteoutBoxProps> = ({
  whiteout,
  sheetRef,
  selected,
  interactive,
  eraserActive,
  onSelect,
  onStartDrag,
  onUpdate,
  onDelete,
  onContextMenu,
}) => {
  const dragRef = useRef<{
    mode: 'move' | 'resize';
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    ow: number;
    oh: number;
    recorded: boolean;
  } | null>(null);

  return (
    <div
      data-canvas-element="whiteout"
      onPointerDown={(e) => {
        if (!interactive || e.button !== 0) return;
        e.stopPropagation();
        if (eraserActive) {
          onDelete();
          return;
        }
        onSelect();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = {
          mode: 'move',
          sx: e.clientX,
          sy: e.clientY,
          ox: whiteout.x,
          oy: whiteout.y,
          ow: whiteout.width,
          oh: whiteout.height,
          recorded: false,
        };
      }}
      onPointerMove={(e) => {
        if (!dragRef.current || !sheetRef.current) return;
        const rect = sheetRef.current.getBoundingClientRect();
        const dx = (e.clientX - dragRef.current.sx) / Math.max(1, rect.width);
        const dy = (e.clientY - dragRef.current.sy) / Math.max(1, rect.height);
        if (Math.hypot(dx, dy) < 0.002) return;
        if (!dragRef.current.recorded) {
          onStartDrag();
          dragRef.current.recorded = true;
        }
        if (dragRef.current.mode === 'move') {
          onUpdate({
            x: Math.max(0, Math.min(0.95, dragRef.current.ox + dx)),
            y: Math.max(0, Math.min(0.96, dragRef.current.oy + dy)),
          });
        } else {
          onUpdate({
            width: Math.max(0.03, dragRef.current.ow + dx),
            height: Math.max(0.015, dragRef.current.oh + dy),
          });
        }
      }}
      onPointerUp={() => {
        dragRef.current = null;
      }}
      onContextMenu={(e) => {
        if (!interactive) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
      className="absolute z-10 hover:border-black/15"
      style={{
        left: `${whiteout.x * 100}%`,
        top: `${whiteout.y * 100}%`,
        width: `${whiteout.width * 100}%`,
        height: `${whiteout.height * 100}%`,
        backgroundColor: whiteout.color,
        border: selected ? '1px solid var(--accent)' : '1px solid transparent',
        cursor: interactive ? 'move' : 'default',
      }}
    >
      {selected && (
        <div
          onPointerDown={(e) => {
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragRef.current = {
              mode: 'resize',
              sx: e.clientX,
              sy: e.clientY,
              ox: whiteout.x,
              oy: whiteout.y,
              ow: whiteout.width,
              oh: whiteout.height,
              recorded: false,
            };
          }}
          className="absolute -bottom-1 -right-1 w-[7px] h-[7px] rounded-[1px] cursor-nwse-resize"
          style={{
            backgroundColor: 'var(--bg-paper)',
            border: '1.5px solid var(--accent)',
          }}
        />
      )}
    </div>
  );
};

interface EditableImageBoxProps {
  image: PastedImageItem;
  sheetRef: React.RefObject<HTMLDivElement | null>;
  selected: boolean;
  editable: boolean;
  eraserActive: boolean;
  onSelect: () => void;
  onStartDrag: () => void;
  onUpdate: (patch: Partial<PastedImageItem>) => void;
  onDelete: () => void;
  onContextMenu: (cx: number, cy: number) => void;
}

const EditableImageBox: React.FC<EditableImageBoxProps> = ({
  image,
  sheetRef,
  selected,
  editable,
  eraserActive,
  onSelect,
  onStartDrag,
  onUpdate,
  onDelete,
  onContextMenu,
}) => {
  const dragRef = useRef<{
    mode: 'move' | 'resize';
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    ow: number;
    oh: number;
    recorded: boolean;
  } | null>(null);

  return (
    <div
      data-canvas-element="image"
      onPointerDown={(e) => {
        if (!editable || e.button !== 0) return;
        e.stopPropagation();
        if (eraserActive) {
          onDelete();
          return;
        }
        onSelect();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = {
          mode: 'move',
          sx: e.clientX,
          sy: e.clientY,
          ox: image.x,
          oy: image.y,
          ow: image.width,
          oh: image.height,
          recorded: false,
        };
      }}
      onPointerMove={(e) => {
        if (!dragRef.current || !sheetRef.current) return;
        const rect = sheetRef.current.getBoundingClientRect();
        const dx = (e.clientX - dragRef.current.sx) / Math.max(1, rect.width);
        const dy = (e.clientY - dragRef.current.sy) / Math.max(1, rect.height);
        if (Math.hypot(dx, dy) < 0.002) return;
        if (!dragRef.current.recorded) {
          onStartDrag();
          dragRef.current.recorded = true;
        }
        if (dragRef.current.mode === 'move') {
          onUpdate({
            x: Math.max(0, Math.min(0.9, dragRef.current.ox + dx)),
            y: Math.max(0, Math.min(0.9, dragRef.current.oy + dy)),
          });
        } else {
          onUpdate({
            width: Math.max(0.06, dragRef.current.ow + dx),
            height: Math.max(0.06, dragRef.current.oh + dy),
          });
        }
      }}
      onPointerUp={() => {
        dragRef.current = null;
      }}
      onContextMenu={(e) => {
        if (!editable) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
      className="absolute z-15 group"
      style={{
        left: `${image.x * 100}%`,
        top: `${image.y * 100}%`,
        width: `${image.width * 100}%`,
        height: `${image.height * 100}%`,
        border: selected ? '1px solid var(--accent)' : '1px solid transparent',
        cursor: editable ? 'move' : 'default',
      }}
    >
      <img
        src={image.dataUrl}
        alt="Inserted diagram"
        className="w-full h-full object-contain pointer-events-none"
        style={{ imageRendering: 'auto' }}
      />
      {editable && (
        <>
          <span className="opacity-0 group-hover:opacity-100 absolute top-1 left-1 p-0.5 bg-white/80 rounded">
            <GripVertical size={11} />
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            className="opacity-0 group-hover:opacity-100 absolute top-1 right-1 p-1 bg-white/90 rounded cursor-pointer"
            style={{ color: 'var(--ink-coral)' }}
          >
            <Trash2 size={11} />
          </button>
          <div
            onPointerDown={(e) => {
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              dragRef.current = {
                mode: 'resize',
                sx: e.clientX,
                sy: e.clientY,
                ox: image.x,
                oy: image.y,
                ow: image.width,
                oh: image.height,
                recorded: false,
              };
            }}
            className={`absolute -bottom-1 -right-1 w-[7px] h-[7px] rounded-[1px] cursor-nwse-resize ${
              selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
            }`}
            style={{
              backgroundColor: 'var(--bg-paper)',
              border: '1.5px solid var(--accent)',
            }}
          />
        </>
      )}
    </div>
  );
};
