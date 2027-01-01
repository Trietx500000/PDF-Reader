import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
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
  supportsCanvasFilter,
  switchDocumentToPdfJs,
} from '@/lib/pdfEngine';
import { computePageFilterStyle } from '@/lib/themes';
import { isTauriRuntime } from '@/lib/storage';
import { useFolioStore } from '@/store/useFolioStore';
import { InkCanvas } from '@/components/InkCanvas';
import type { ContextMenuState } from '@/components/CanvasContextMenu';
import {
  findSnappedBaselineY,
  sampleCanvasBackgroundHex,
} from '@/components/pageSheet/canvasHelpers';
import { EditableTextBox } from '@/components/pageSheet/EditableTextBox';
import { EditableStampItem } from '@/components/pageSheet/EditableStampItem';
import { EditableWhiteoutBox } from '@/components/pageSheet/EditableWhiteoutBox';
import { EditableImageBox } from '@/components/pageSheet/EditableImageBox';
import { usePdfPageRender } from '@/components/pageSheet/usePdfPageRender';
import {
  runOcrMathCrop,
  runOcrTextCrop,
  type OcrScanBox,
} from '@/components/pageSheet/pageCropActions';

const NoteOverlay = React.lazy(() =>
  import('@/components/NoteOverlay').then((m) => ({
    default: m.NoteOverlay,
  }))
);
const MathNodeOverlay = React.lazy(() =>
  import('@/components/pageSheet/MathNodeOverlay').then((m) => ({
    default: m.MathNodeOverlay,
  }))
);
const CanvasContextMenu = React.lazy(() =>
  import('@/components/CanvasContextMenu').then((m) => ({
    default: m.CanvasContextMenu,
  }))
);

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
  const pageId = entry.key;
  const mode = useFolioStore((s) => s.mode);
  const studyTool = useFolioStore((s) => (s.mode === 'study' ? s.studyTool : null));
  const editTool = useFolioStore((s) => (s.mode === 'edit' ? s.editTool : null));
  const activeStamp = useFolioStore((s) =>
    s.mode === 'edit' && s.editTool === 'stamp' ? s.activeStamp : 'check'
  );
  const screenshotMode = useFolioStore((s) => s.screenshotMode);
  const setScreenshotDraft = useFolioStore((s) => s.setScreenshotDraft);
  const selectedTextBoxId = useFolioStore((s) => {
    const id = s.selectedTextBoxId;
    if (!id || !overlays?.textBoxes?.length) return null;
    return overlays.textBoxes.some((tb) => tb.id === id) ? id : null;
  });
  const selectedElement = useFolioStore((s) =>
    s.selectedElement?.pageId === pageId ? s.selectedElement : null
  );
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
  const setDefaultTextStyle = useFolioStore((s) => s.setDefaultTextStyle);
  const isSafeMode = useFolioStore((s) => Boolean(s.safeModeDocs[docHash]));

  const sheetRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tileCanvasRef = useRef<HTMLCanvasElement>(null);

  const [isPointerInPage, setIsPointerInPage] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [editingMathId, setEditingMathId] = useState<string | null>(null);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [ocrScanningBox, setOcrScanningBox] = useState<OcrScanBox | null>(null);
  const [dragBox, setDragBox] = useState<{
    kind: 'whiteout' | 'peek' | 'ocr-math' | 'ocr-text' | 'screenshot';
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);

  const opticalStyle = useMemo(
    () => opticalStyleProp ?? computePageFilterStyle(useFolioStore.getState().preferences),
    [opticalStyleProp]
  );
  const bakeOpticalInCanvas = supportsCanvasFilter();
  const effectiveZoom = zoom ?? 1;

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

  const { pageHeightPx, useTiledRender, textSpans, loadError, setLoadError } =
    usePdfPageRender({
      docHash,
      entry,
      pageWidthPx,
      effectiveZoom,
      shouldRenderFull,
      isSafeMode,
      isCurrentPage,
      isPointerInPage,
      searchHighlightQuery,
      defaultAspectRatio,
      preloadedAspect,
      bakeOpticalInCanvas,
      opticalStyle,
      retryNonce,
      sheetRef,
      canvasRef,
      tileCanvasRef,
      scrollContainerRef,
      lastScrollTimeRef,
      scrollVelocityRef,
      onPageAspectRatio,
    });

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
    if (mode === 'study' && studyTool) {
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
      const { defaultTextFont, defaultTextSizePt, defaultTextColor } = useFolioStore.getState();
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
        latex: '',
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
        try {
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
        } finally {
          crop.width = 0;
          crop.height = 0;
        }
      }
      onPinPeekCaptured?.();
    } else if (dragBox.kind === 'ocr-math') {
      runOcrMathCrop({
        canvas: canvasRef.current,
        docHash,
        pageId,
        x,
        y,
        w,
        h,
        setOcrScanningBox,
        addMathNode,
        setSelectedElement,
        setEditingMathId,
        showToast,
      });
    } else if (dragBox.kind === 'ocr-text') {
      runOcrTextCrop({
        canvas: canvasRef.current,
        x,
        y,
        w,
        h,
        setOcrScanningBox,
        showToast,
      });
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
              : mode === 'edit' && editTool === 'text'
                ? 'text'
                : mode === 'edit' &&
                    (editTool === 'math' ||
                      editTool === 'stamp' ||
                      editTool === 'whiteout' ||
                      editTool === 'ocr-math' ||
                      editTool === 'ocr-text')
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

        {/* Whiteout Patches */}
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

        {/* Pasted Images */}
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

        {/* Vector Ink Layer */}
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

        {/* Stamps */}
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

        {/* Homework Typewriter Text Boxes */}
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

        {/* Rendered KaTeX Math Nodes */}
        {mathNodes.length > 0 && (
          <Suspense fallback={null}>
            {mathNodes.map((mn) => (
              <MathNodeOverlay
                key={mn.id}
                node={mn}
                pageWidthPx={pageWidthPx}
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
          </Suspense>
        )}

        {/* Study Markdown + KaTeX Note Boxes */}
        {noteBoxes.length > 0 && (
          <Suspense fallback={null}>
            {noteBoxes.map((nb) => (
              <NoteOverlay
                key={nb.id}
                docHash={docHash}
                note={nb}
                containerRef={sheetRef}
              />
            ))}
          </Suspense>
        )}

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
                  ? '0 0 0 9999px var(--surface-scrim)'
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
              {editTool === 'ocr-text' ? 'Scanning text…' : 'Scanning LaTeX…'}
            </span>
          </div>
        )}
      </div>

      {contextMenu && (
        <Suspense fallback={null}>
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
                  font: st.defaultTextFont,
                  fontSizePt: st.defaultTextSizePt,
                  color: st.defaultTextColor ?? ink,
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
                  latex: '',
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
        </Suspense>
      )}
    </>
  );
};

export const PdfPageSheet = React.memo(PdfPageSheetInner);
