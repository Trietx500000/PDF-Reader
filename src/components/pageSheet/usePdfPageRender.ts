import React, { useEffect, useRef, useState } from 'react';
import type { PageEntry } from '@/types/folio';
import {
  isForcedPdfJsForDocument,
  pdfEngine,
  switchDocumentToPdfJs,
  type TextLayerSpan,
} from '@/lib/pdfEngine';
import {
  computeVisibleTileRect,
  shouldUseTiledRender,
  TILED_BASE_MAX_PIXELS,
} from '@/lib/pdfVirtualLayout';
import type { computePageFilterStyle } from '@/lib/themes';
import { ocrSpansToTextLayerSpans } from '@/lib/ocrModels';
import { isTauriRuntime, loadOcrPage } from '@/lib/storage';

export interface UsePdfPageRenderArgs {
  docHash: string;
  entry: PageEntry;
  pageWidthPx: number;
  effectiveZoom: number;
  shouldRenderFull: boolean;
  isSafeMode: boolean;
  isCurrentPage?: boolean;
  isPointerInPage: boolean;
  searchHighlightQuery?: string;
  defaultAspectRatio?: number;
  preloadedAspect?: number;
  bakeOpticalInCanvas: boolean;
  opticalStyle: ReturnType<typeof computePageFilterStyle>;
  retryNonce: number;
  sheetRef: React.RefObject<HTMLDivElement | null>;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  tileCanvasRef: React.RefObject<HTMLCanvasElement | null>;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  lastScrollTimeRef?: React.RefObject<number>;
  scrollVelocityRef?: React.RefObject<number>;
  onPageAspectRatio?: (pageKey: string, aspectRatio: number) => void;
}

export function usePdfPageRender({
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
}: UsePdfPageRenderArgs) {
  const renderedIdentityRef = useRef<string>('');
  const lastTileKeyRef = useRef<string>('');
  const nativeFallbackTriedRef = useRef<string | null>(null);

  const [aspectRatio, setAspectRatio] = useState<number>(
    entry.insertedPage?.aspectRatio ?? preloadedAspect ?? defaultAspectRatio ?? 0.77
  );
  const [textSpans, setTextSpans] = useState<TextLayerSpan[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [gpuRestoreNonce, setGpuRestoreNonce] = useState(0);

  const entryKind = entry.kind;
  const entryPdfPageIndex = entry.pdfPageIndex ?? 0;
  const entryRotation = entry.rotation;
  const entryInsertedAspect = entry.insertedPage?.aspectRatio;
  const pageHeightPx = Math.round(pageWidthPx / Math.max(0.35, aspectRatio));
  const safeDpr =
    typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  const useTiledRender =
    !isSafeMode &&
    entryKind === 'pdf' &&
    shouldRenderFull &&
    shouldUseTiledRender(effectiveZoom, pageWidthPx, pageHeightPx, safeDpr);

  // Release WebView2 GPU canvas backing texture immediately when leaving full render or unmounting
  useEffect(() => {
    const c = canvasRef.current;
    return () => {
      renderedIdentityRef.current = '';
      if (c) {
        c.width = 0;
        c.height = 0;
      }
    };
  }, [shouldRenderFull, canvasRef]);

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
  }, [useTiledRender, docHash, entry.key, tileCanvasRef]);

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
      if (
        isTauriRuntime() &&
        !isForcedPdfJsForDocument(docHash) &&
        nativeFallbackTriedRef.current !== docHash
      ) {
        nativeFallbackTriedRef.current = docHash;
        switchDocumentToPdfJs(docHash);
        setLoadError(null);
        setGpuRestoreNonce((n) => n + 1);
        return;
      }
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
    gpuRestoreNonce,
    canvasRef,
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
    gpuRestoreNonce,
  ]);

  // Release GPU textures when app is hidden/minimized and repaint on restore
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
    const onRestoreGpu = () => {
      if (!shouldRenderFull) return;
      if (tileCanvasRef.current || (canvasRef.current && renderedIdentityRef.current === '')) {
        setGpuRestoreNonce((n) => n + 1);
      }
    };
    window.addEventListener('folio://release-gpu-surfaces', onReleaseGpu);
    window.addEventListener('folio://restore-gpu-surfaces', onRestoreGpu);
    return () => {
      window.removeEventListener('folio://release-gpu-surfaces', onReleaseGpu);
      window.removeEventListener('folio://restore-gpu-surfaces', onRestoreGpu);
    };
  }, [isCurrentPage, shouldRenderFull, canvasRef, tileCanvasRef]);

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
        if (!tile) {
          if (tileCanvasRef.current && (tileCanvasRef.current.width !== 0 || tileCanvasRef.current.height !== 0)) {
            lastTileKeyRef.current = '';
            tileCanvasRef.current.width = 0;
            tileCanvasRef.current.height = 0;
            tileCanvasRef.current.style.visibility = 'hidden';
          }
          return;
        }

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
    sheetRef,
    tileCanvasRef,
    gpuRestoreNonce,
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

  return {
    aspectRatio,
    pageHeightPx,
    useTiledRender,
    textSpans,
    loadError,
    setLoadError,
  };
}
