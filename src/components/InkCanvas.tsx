import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getStroke } from 'perfect-freehand';
import type { InkStroke } from '@/types/folio';
import { getStrokeSizeMultiplier, resolveStrokeDisplayColor } from '@/lib/themes';
import { useFolioStore } from '@/store/useFolioStore';

export function getSvgPathFromStroke(points: number[][]): string {
  if (!points.length) return '';
  const d = points.reduce(
    (acc, [x0, y0], i, arr) => {
      const [x1, y1] = arr[(i + 1) % arr.length];
      acc.push(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
      return acc;
    },
    ['M', ...points[0], 'Q'] as (string | number)[]
  );
  d.push('Z');
  return d.join(' ');
}

export const INK_COORD_WIDTH = 1000;

export function computeInkCoordHeight(widthPx: number, heightPx: number): number {
  const safeW = Math.max(1, widthPx);
  const safeH = Math.max(1, heightPx);
  return Math.max(1, Math.round(INK_COORD_WIDTH * (safeH / safeW)));
}

interface NormalizedBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const strokeBoundsCache = new WeakMap<InkStroke, NormalizedBounds | null>();

function getCachedStrokeBounds(stroke: InkStroke): NormalizedBounds | null {
  if (strokeBoundsCache.has(stroke)) {
    return strokeBoundsCache.get(stroke) ?? null;
  }
  const pts = stroke.points;
  if (pts.length === 0) {
    strokeBoundsCache.set(stroke, null);
    return null;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const px = pts[i][0];
    const py = pts[i][1];
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const bounds: NormalizedBounds = { minX, minY, maxX, maxY };
  strokeBoundsCache.set(stroke, bounds);
  return bounds;
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-12) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  const cx = ax + t * abx;
  const cy = ay + t * aby;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

/**
 * Iterative Ramer-Douglas-Peucker simplification for normalized freehand strokes.
 * Preserves endpoints and original stylus pressure while removing redundant samples.
 */
export function simplifyStrokePointsRdp(
  points: [number, number, number][],
  epsilon = 0.0005
): [number, number, number][] {
  const n = points.length;
  if (n <= 4 || epsilon <= 0) {
    return points.slice();
  }
  const epsSq = epsilon * epsilon;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;

    const ax = points[start][0];
    const ay = points[start][1];
    const bx = points[end][0];
    const by = points[end][1];
    let maxDistSq = -1;
    let splitIdx = -1;

    for (let i = start + 1; i < end; i++) {
      const distSq = pointToSegmentDistSq(points[i][0], points[i][1], ax, ay, bx, by);
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        splitIdx = i;
      }
    }

    if (splitIdx !== -1 && maxDistSq > epsSq) {
      keep[splitIdx] = 1;
      stack.push([start, splitIdx], [splitIdx, end]);
    }
  }

  const out: [number, number, number][] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

export function hitTestStrokeNormalized(
  stroke: InkStroke,
  nx: number,
  ny: number,
  radius: number
): boolean {
  const bounds = getCachedStrokeBounds(stroke);
  if (!bounds) return false;
  if (
    nx < bounds.minX - radius ||
    nx > bounds.maxX + radius ||
    ny < bounds.minY - radius ||
    ny > bounds.maxY + radius
  ) {
    return false;
  }
  const pts = stroke.points;
  const r2 = radius * radius;
  if (pts.length === 1) {
    const dx = pts[0][0] - nx;
    const dy = pts[0][1] - ny;
    return dx * dx + dy * dy < r2;
  }
  for (let i = 0; i < pts.length - 1; i++) {
    if (
      pointToSegmentDistSq(nx, ny, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) < r2
    ) {
      return true;
    }
  }
  return false;
}

const MAX_INK_DPR = 1.5;
const MAX_INK_CANVAS_PIXELS = 2_500_000;

interface CommittedLayerPaintSnapshot {
  canvas: HTMLCanvasElement;
  targetW: number;
  targetH: number;
  coordW: number;
  coordH: number;
  widthPx: number;
  heightPx: number;
  dpr: number;
  themeId: string;
  penSetId: string;
  isDarkPage: boolean;
  penSmoothing: number;
  gpuRestoreNonce: number;
  selectedStrokeId: string | null;
  strokes: InkStroke[];
}

interface CachedStrokeGeometry {
  coordH: number;
  smoothing: number;
  d: string;
  path2d: Path2D | null;
}

const strokePathCache = new WeakMap<InkStroke, CachedStrokeGeometry>();

function getCachedStrokeGeometry(
  stroke: InkStroke,
  coordH: number,
  smoothing: number
): CachedStrokeGeometry {
  const cached = strokePathCache.get(stroke);
  if (cached && cached.coordH === coordH && cached.smoothing === smoothing) {
    return cached;
  }
  const d = renderStrokeSvgPath(stroke, INK_COORD_WIDTH, coordH, smoothing);
  const path2d =
    d && typeof Path2D !== 'undefined' ? new Path2D(d) : null;
  const entry: CachedStrokeGeometry = { coordH, smoothing, d, path2d };
  strokePathCache.set(stroke, entry);
  return entry;
}

export function renderStrokeSvgPath(
  stroke: InkStroke,
  widthPx: number,
  heightPx: number,
  smoothing = 65
): string {
  if (stroke.points.length === 0) return '';
  const scaled = stroke.points.map(([x, y, p]) => [x * widthPx, y * heightPx, p]);
  const sizePx = Math.max(1.5, (stroke.size / 1000) * widthPx);
  const smoothFactor = 0.25 + (smoothing / 100) * 0.55;
  const outline = getStroke(scaled, {
    size: sizePx,
    thinning: stroke.tool === 'highlighter' ? 0 : 0.45,
    smoothing: smoothFactor,
    streamline: 0.48,
    simulatePressure: true,
    start: { taper: stroke.tool === 'highlighter' ? 0 : 4 },
    end: { taper: stroke.tool === 'highlighter' ? 0 : 6 },
  });
  return getSvgPathFromStroke(outline);
}

function getStrokeBoundsPx(
  stroke: InkStroke,
  widthPx: number,
  heightPx: number
): { x: number; y: number; w: number; h: number } | null {
  if (stroke.points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [nx, ny] of stroke.points) {
    if (nx < minX) minX = nx;
    if (ny < minY) minY = ny;
    if (nx > maxX) maxX = nx;
    if (ny > maxY) maxY = ny;
  }
  const pad = Math.max(6, (stroke.size / 1000) * widthPx);
  return {
    x: minX * widthPx - pad,
    y: minY * heightPx - pad,
    w: Math.max(14, (maxX - minX) * widthPx + pad * 2),
    h: Math.max(14, (maxY - minY) * heightPx + pad * 2),
  };
}

interface InkCanvasProps {
  docHash: string;
  pageId: string;
  strokes: InkStroke[];
  activeTool: 'fine' | 'coral' | 'highlighter' | 'homework' | 'pen' | 'eraser' | 'none';
  selectMode?: boolean;
  selectedStrokeId?: string | null;
  onSelectStroke?: (strokeId: string) => void;
  onContextMenuStroke?: (strokeId: string, clientX: number, clientY: number) => void;
  widthPx: number;
  heightPx: number;
  isDarkPage?: boolean;
  onEraseOtherAtPoint?: (normX: number, normY: number, ensureRecorded: () => void) => void;
}

export const InkCanvas: React.FC<InkCanvasProps> = ({
  docHash,
  pageId,
  strokes,
  activeTool,
  selectMode = false,
  selectedStrokeId = null,
  onSelectStroke,
  onContextMenuStroke,
  widthPx,
  heightPx,
  isDarkPage = false,
  onEraseOtherAtPoint,
}) => {
  const addStroke = useFolioStore((s) => s.addStroke);
  const removeStrokes = useFolioStore((s) => s.removeStrokes);
  const replacePageStrokes = useFolioStore((s) => s.replacePageStrokes);
  const translateStroke = useFolioStore((s) => s.translateStroke);
  const recordHistorySnapshot = useFolioStore((s) => s.recordHistorySnapshot);
  const getActiveInkColor = useFolioStore((s) => s.getActiveInkColor);
  const themeId = useFolioStore((s) => s.preferences.themeId);
  const penSetId = useFolioStore((s) => s.preferences.penSet);
  const strokeScale = useFolioStore((s) => s.preferences.strokeScale);
  const stylusOnly = useFolioStore((s) => s.preferences.stylusOnly);
  const eraserMode = useFolioStore((s) => s.preferences.eraserMode);
  const penSmoothing = useFolioStore((s) => s.preferences.penSmoothing);

  const svgRef = useRef<SVGSVGElement>(null);
  const highlighterCanvasRef = useRef<HTMLCanvasElement>(null);
  const penCanvasRef = useRef<HTMLCanvasElement>(null);
  const prevHighlighterPaintRef = useRef<CommittedLayerPaintSnapshot | null>(null);
  const prevPenPaintRef = useRef<CommittedLayerPaintSnapshot | null>(null);
  const svgRectRef = useRef<DOMRect | null>(null);
  const draftPathRef = useRef<SVGPathElement>(null);
  const draftPointsRef = useRef<[number, number, number][] | null>(null);
  const draftRafRef = useRef<number>(0);
  const activePointerId = useRef<number | null>(null);
  const isErasing = useRef(false);
  const eraserRecordedRef = useRef(false);
  const currentPageStrokesRef = useRef<InkStroke[]>(strokes);
  useEffect(() => {
    currentPageStrokesRef.current = strokes;
  }, [strokes]);
  const dragStrokeRef = useRef<{
    id: string;
    lastNx: number;
    lastNy: number;
    recorded: boolean;
  } | null>(null);

  const canDraw = activeTool !== 'none';
  const coordW = INK_COORD_WIDTH;
  const coordH = useMemo(() => computeInkCoordHeight(widthPx, heightPx), [widthPx, heightPx]);

  const toNormalized = (e: React.PointerEvent<SVGElement>): [number, number, number] => {
    const rect =
      svgRectRef.current ??
      (svgRef.current ?? (e.currentTarget as unknown as SVGSVGElement)).getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    const pressure = e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5;
    return [x, y, pressure];
  };

  const paintDraftPath = () => {
    const el = draftPathRef.current;
    const pts = draftPointsRef.current;
    if (!el || !pts || activeTool === 'eraser' || activeTool === 'none') {
      if (el) el.setAttribute('d', '');
      return;
    }
    const isHi = activeTool === 'highlighter';
    const fake: InkStroke = {
      id: 'draft',
      pageId,
      tool: activeTool === 'homework' ? 'pen' : activeTool,
      inkRole: activeTool === 'pen' ? 'homework' : activeTool,
      color: getActiveInkColor(activeTool),
      size: isHi ? 22 : activeTool === 'pen' ? 4.2 : 3.2,
      opacity: isHi ? 0.36 : 0.96,
      multiply: isHi,
      points: pts,
      createdAt: 0,
    };
    el.setAttribute('d', renderStrokeSvgPath(fake, coordW, coordH, penSmoothing));
  };

  const scheduleDraftPaint = () => {
    if (draftRafRef.current) return;
    draftRafRef.current = requestAnimationFrame(() => {
      draftRafRef.current = 0;
      paintDraftPath();
    });
  };

  const clearDraftPath = () => {
    if (draftRafRef.current) {
      cancelAnimationFrame(draftRafRef.current);
      draftRafRef.current = 0;
    }
    draftPointsRef.current = null;
    if (draftPathRef.current) {
      draftPathRef.current.setAttribute('d', '');
    }
  };

  useEffect(() => {
    return () => {
      if (draftRafRef.current) {
        cancelAnimationFrame(draftRafRef.current);
        draftRafRef.current = 0;
      }
    };
  }, []);

  const ensureEraserRecorded = () => {
    if (!eraserRecordedRef.current) {
      recordHistorySnapshot(docHash);
      eraserRecordedRef.current = true;
    }
  };

  const eraseAt = (nx: number, ny: number) => {
    const hitRadius = 0.024;
    const currentPageStrokes = currentPageStrokesRef.current;

    if (eraserMode === 'whole') {
      const hitIds: string[] = [];
      for (const st of currentPageStrokes) {
        if (hitTestStrokeNormalized(st, nx, ny, hitRadius)) {
          hitIds.push(st.id);
        }
      }
      if (hitIds.length > 0) {
        const hitSet = new Set(hitIds);
        currentPageStrokesRef.current = currentPageStrokes.filter((s) => !hitSet.has(s.id));
        ensureEraserRecorded();
        removeStrokes(docHash, hitIds, false);
      }
    } else {
      const segRadius = hitRadius * 0.85;
      const segR2 = segRadius * segRadius;
      let changed = false;
      const nextPageStrokes: InkStroke[] = [];
      for (const st of currentPageStrokes) {
        if (!hitTestStrokeNormalized(st, nx, ny, segRadius)) {
          nextPageStrokes.push(st);
          continue;
        }
        const segments: [number, number, number][][] = [];
        let current: [number, number, number][] = [];
        let hitAny = false;
        for (const pt of st.points) {
          const dx = pt[0] - nx;
          const dy = pt[1] - ny;
          if (dx * dx + dy * dy < segR2) {
            hitAny = true;
            if (current.length >= 2) segments.push(current);
            current = [];
          } else {
            current.push(pt);
          }
        }
        if (current.length >= 2) segments.push(current);
        if (!hitAny) {
          nextPageStrokes.push(st);
        } else {
          changed = true;
          segments.forEach((seg, idx) => {
            nextPageStrokes.push({
              ...st,
              id: `${st.id}-s${idx}-${Date.now()}`,
              points: seg,
            });
          });
        }
      }
      if (changed) {
        currentPageStrokesRef.current = nextPageStrokes;
        ensureEraserRecorded();
        replacePageStrokes(docHash, pageId, nextPageStrokes, false);
      }
    }
    onEraseOtherAtPoint?.(nx, ny, ensureEraserRecorded);
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!canDraw) return;
    if (stylusOnly && e.pointerType === 'touch') return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    svgRectRef.current = (svgRef.current ?? e.currentTarget).getBoundingClientRect();
    activePointerId.current = e.pointerId;

    const pt = toNormalized(e);
    if (activeTool === 'eraser') {
      isErasing.current = true;
      eraserRecordedRef.current = false;
      eraseAt(pt[0], pt[1]);
      return;
    }

    draftPointsRef.current = [pt];
    const el = draftPathRef.current;
    if (el) {
      el.setAttribute('fill', getActiveInkColor(activeTool));
      el.setAttribute('fill-opacity', String(activeTool === 'highlighter' ? 0.36 : 0.96));
      el.style.mixBlendMode =
        activeTool === 'highlighter'
          ? isDarkPage
            ? 'screen'
            : 'multiply'
          : 'normal';
    }
    scheduleDraftPaint();
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragStrokeRef.current) {
      const pt = toNormalized(e);
      const dx = pt[0] - dragStrokeRef.current.lastNx;
      const dy = pt[1] - dragStrokeRef.current.lastNy;
      if (Math.abs(dx) > 0.0005 || Math.abs(dy) > 0.0005) {
        if (!dragStrokeRef.current.recorded) {
          recordHistorySnapshot(docHash);
          dragStrokeRef.current.recorded = true;
        }
        translateStroke(docHash, dragStrokeRef.current.id, dx, dy, false);
        dragStrokeRef.current.lastNx = pt[0];
        dragStrokeRef.current.lastNy = pt[1];
      }
      return;
    }

    if (activePointerId.current !== e.pointerId) return;
    const pt = toNormalized(e);
    if (isErasing.current && activeTool === 'eraser') {
      eraseAt(pt[0], pt[1]);
      return;
    }
    const pts = draftPointsRef.current;
    if (!pts) return;
    const last = pts[pts.length - 1];
    if (last) {
      const dx = pt[0] - last[0];
      const dy = pt[1] - last[1];
      if (dx * dx + dy * dy < 0.0012 * 0.0012) return;
    }
    pts.push(pt);
    scheduleDraftPaint();
  };

  const finishStroke = (e: React.PointerEvent<SVGSVGElement>) => {
    svgRectRef.current = null;
    if (dragStrokeRef.current) {
      dragStrokeRef.current = null;
      return;
    }
    if (activePointerId.current !== e.pointerId) return;
    activePointerId.current = null;
    isErasing.current = false;
    eraserRecordedRef.current = false;

    const pts = draftPointsRef.current;
    if (!pts || pts.length === 0 || activeTool === 'eraser' || activeTool === 'none') {
      clearDraftPath();
      return;
    }

    const color = getActiveInkColor(activeTool);
    const isHi = activeTool === 'highlighter';
    const scaleMult = getStrokeSizeMultiplier(strokeScale);
    const baseSize = isHi ? 22 : activeTool === 'pen' ? 4.2 : 3.2;
    const strokeTool: InkStroke['tool'] = activeTool === 'homework' ? 'pen' : activeTool;
    const inkRole: InkStroke['inkRole'] =
      activeTool === 'pen' ? 'homework' : activeTool;
    const newStroke: InkStroke = {
      id: `ink-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      pageId,
      tool: strokeTool,
      inkRole,
      color,
      size: Number((baseSize * scaleMult).toFixed(2)),
      opacity: isHi ? 0.36 : 0.96,
      multiply: isHi,
      points:
        pts.length === 1
          ? [pts[0], [pts[0][0] + 0.001, pts[0][1] + 0.001, pts[0][2]]]
          : simplifyStrokePointsRdp(pts),
      createdAt: Date.now(),
    };
    clearDraftPath();
    addStroke(docHash, newStroke);
  };

  const strokeGeometries = useMemo(
    () =>
      strokes.map((st) => ({
        st,
        geom: getCachedStrokeGeometry(st, coordH, penSmoothing),
      })),
    [strokes, coordH, penSmoothing]
  );

  const hasCommittedHighlighters = useMemo(
    () => strokes.some((s) => s.multiply && s.id !== selectedStrokeId),
    [strokes, selectedStrokeId]
  );
  const hasCommittedPens = useMemo(
    () => strokes.some((s) => !s.multiply && s.id !== selectedStrokeId),
    [strokes, selectedStrokeId]
  );

  const [gpuRestoreNonce, setGpuRestoreNonce] = useState(0);

  // Bake unselected committed strokes onto 1-2 static GPU canvases (0 canvases when
  // page has no ink) so scrolling/zooming 500+ stroke pages composites flat textures
  // at 120-300Hz instead of hundreds of live mix-blend-mode SVG DOM nodes.
  // Uses O(1) incremental canvas draw strictly when buffers, layout/visual deps,
  // and element-wise prefix reference equality all hold.
  useEffect(() => {
    const paintLayer = (
      canvas: HTMLCanvasElement | null,
      active: boolean,
      multiplyLayer: boolean,
      prevRef: React.MutableRefObject<CommittedLayerPaintSnapshot | null>
    ) => {
      if (!canvas) {
        prevRef.current = null;
        return;
      }
      if (!active || widthPx <= 0 || heightPx <= 0) {
        prevRef.current = null;
        if (canvas.width !== 0 || canvas.height !== 0) {
          canvas.width = 0;
          canvas.height = 0;
        }
        return;
      }
      const rawDpr =
        typeof window !== 'undefined'
          ? Math.min(window.devicePixelRatio || 1, MAX_INK_DPR)
          : 1;
      let targetW = Math.max(1, Math.round(widthPx * rawDpr));
      let targetH = Math.max(1, Math.round(heightPx * rawDpr));
      if (targetW * targetH > MAX_INK_CANVAS_PIXELS) {
        const s = Math.sqrt(MAX_INK_CANVAS_PIXELS / (targetW * targetH));
        targetW = Math.max(1, Math.round(targetW * s));
        targetH = Math.max(1, Math.round(targetH * s));
      }

      const prev = prevRef.current;
      let canIncremental = false;
      if (
        prev !== null &&
        prev.canvas === canvas &&
        canvas.width > 0 &&
        canvas.height > 0 &&
        canvas.width === targetW &&
        canvas.height === targetH &&
        prev.targetW === targetW &&
        prev.targetH === targetH &&
        prev.coordW === coordW &&
        prev.coordH === coordH &&
        prev.widthPx === widthPx &&
        prev.heightPx === heightPx &&
        prev.dpr === rawDpr &&
        prev.themeId === themeId &&
        prev.penSetId === penSetId &&
        prev.isDarkPage === isDarkPage &&
        prev.penSmoothing === penSmoothing &&
        prev.gpuRestoreNonce === gpuRestoreNonce &&
        prev.selectedStrokeId === selectedStrokeId &&
        strokes.length > prev.strokes.length
      ) {
        canIncremental = true;
        for (let i = 0; i < prev.strokes.length; i++) {
          if (prev.strokes[i] !== strokes[i]) {
            canIncremental = false;
            break;
          }
        }
      }

      if (!canIncremental && (canvas.width !== targetW || canvas.height !== targetH)) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        prevRef.current = null;
        return;
      }

      if (canIncremental && prev) {
        ctx.setTransform(targetW / coordW, 0, 0, targetH / coordH, 0, 0);
        for (let i = prev.strokes.length; i < strokeGeometries.length; i++) {
          const { st, geom } = strokeGeometries[i];
          if (Boolean(st.multiply) !== multiplyLayer || st.id === selectedStrokeId) {
            continue;
          }
          if (!geom.path2d) continue;
          ctx.globalAlpha = st.opacity;
          ctx.fillStyle = resolveStrokeDisplayColor(st, isDarkPage, themeId, penSetId);
          ctx.fill(geom.path2d);
        }
        ctx.globalAlpha = 1;
      } else {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, targetW, targetH);
        ctx.setTransform(targetW / coordW, 0, 0, targetH / coordH, 0, 0);

        for (const { st, geom } of strokeGeometries) {
          if (Boolean(st.multiply) !== multiplyLayer || st.id === selectedStrokeId) {
            continue;
          }
          if (!geom.path2d) continue;
          ctx.globalAlpha = st.opacity;
          ctx.fillStyle = resolveStrokeDisplayColor(st, isDarkPage, themeId, penSetId);
          ctx.fill(geom.path2d);
        }
        ctx.globalAlpha = 1;
      }

      prevRef.current = {
        canvas,
        targetW,
        targetH,
        coordW,
        coordH,
        widthPx,
        heightPx,
        dpr: rawDpr,
        themeId,
        penSetId,
        isDarkPage,
        penSmoothing,
        gpuRestoreNonce,
        selectedStrokeId,
        strokes,
      };
    };

    paintLayer(
      highlighterCanvasRef.current,
      hasCommittedHighlighters,
      true,
      prevHighlighterPaintRef
    );
    paintLayer(penCanvasRef.current, hasCommittedPens, false, prevPenPaintRef);
  }, [
    strokes,
    strokeGeometries,
    hasCommittedHighlighters,
    hasCommittedPens,
    selectedStrokeId,
    widthPx,
    heightPx,
    coordW,
    coordH,
    gpuRestoreNonce,
    isDarkPage,
    themeId,
    penSetId,
    penSmoothing,
  ]);

  useEffect(() => {
    const onReleaseGpu = () => {
      prevHighlighterPaintRef.current = null;
      prevPenPaintRef.current = null;
      const hi = highlighterCanvasRef.current;
      const pen = penCanvasRef.current;
      if (hi) {
        hi.width = 0;
        hi.height = 0;
      }
      if (pen) {
        pen.width = 0;
        pen.height = 0;
      }
    };
    const onRestoreGpu = () => {
      setGpuRestoreNonce((n) => n + 1);
    };
    window.addEventListener('folio://release-gpu-surfaces', onReleaseGpu);
    window.addEventListener('folio://restore-gpu-surfaces', onRestoreGpu);
    return () => {
      window.removeEventListener('folio://release-gpu-surfaces', onReleaseGpu);
      window.removeEventListener('folio://restore-gpu-surfaces', onRestoreGpu);
    };
  }, []);

  useEffect(() => {
    const hi = highlighterCanvasRef.current;
    const pen = penCanvasRef.current;
    return () => {
      prevHighlighterPaintRef.current = null;
      prevPenPaintRef.current = null;
      if (hi) {
        hi.width = 0;
        hi.height = 0;
      }
      if (pen) {
        pen.width = 0;
        pen.height = 0;
      }
    };
  }, []);

  const selectedEntry = selectedStrokeId
    ? strokeGeometries.find((e) => e.st.id === selectedStrokeId) ?? null
    : null;
  const selectedStroke = selectedEntry?.st ?? null;
  const selectedBounds = selectedStroke
    ? getStrokeBoundsPx(selectedStroke, coordW, coordH)
    : null;
  const interactiveHitMode = selectMode && !canDraw;

  return (
    <>
      {hasCommittedHighlighters && (
        <canvas
          ref={highlighterCanvasRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 w-full h-full z-15"
          style={{ mixBlendMode: isDarkPage ? 'screen' : 'multiply' }}
        />
      )}
      {hasCommittedPens && (
        <canvas
          ref={penCanvasRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 w-full h-full z-15"
        />
      )}
      <svg
        ref={svgRef}
        viewBox={`0 0 ${coordW} ${coordH}`}
        className="absolute inset-0 w-full h-full z-15"
        style={{
          pointerEvents: canDraw ? 'auto' : 'none',
          touchAction: canDraw && !stylusOnly ? 'none' : 'pan-y',
          cursor:
            activeTool === 'eraser'
              ? 'cell'
              : canDraw
              ? 'crosshair'
              : 'default',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishStroke}
        onPointerCancel={finishStroke}
      >
        {/* Mount invisible hit-only paths strictly in Select mode; 0 committed DOM nodes during Read/Draw */}
        {interactiveHitMode &&
          strokeGeometries.map(({ st, geom }) => {
            const isSelected = st.id === selectedStrokeId;
            return (
              <path
                key={st.id}
                d={geom.d}
                fill={isSelected ? st.color : '#000000'}
                fillOpacity={isSelected ? st.opacity : 0}
                style={{
                  pointerEvents: 'fill',
                  cursor: 'move',
                  mixBlendMode: isSelected && st.multiply
                    ? isDarkPage
                      ? 'screen'
                      : 'multiply'
                    : 'normal',
                }}
                onPointerDown={(e) => {
                  if (!selectMode || canDraw || e.button !== 0) return;
                  e.stopPropagation();
                  onSelectStroke?.(st.id);
                  const pt = toNormalized(e);
                  svgRectRef.current = svgRef.current?.getBoundingClientRect() ?? null;
                  dragStrokeRef.current = {
                    id: st.id,
                    lastNx: pt[0],
                    lastNy: pt[1],
                    recorded: false,
                  };
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (!dragStrokeRef.current || dragStrokeRef.current.id !== st.id) return;
                  e.stopPropagation();
                  const pt = toNormalized(e);
                  const dx = pt[0] - dragStrokeRef.current.lastNx;
                  const dy = pt[1] - dragStrokeRef.current.lastNy;
                  if (Math.abs(dx) > 0.0005 || Math.abs(dy) > 0.0005) {
                    if (!dragStrokeRef.current.recorded) {
                      recordHistorySnapshot(docHash);
                      dragStrokeRef.current.recorded = true;
                    }
                    translateStroke(docHash, st.id, dx, dy, false);
                    dragStrokeRef.current.lastNx = pt[0];
                    dragStrokeRef.current.lastNy = pt[1];
                  }
                }}
                onPointerUp={() => {
                  svgRectRef.current = null;
                  dragStrokeRef.current = null;
                }}
                onContextMenu={(e) => {
                  if (!selectMode && canDraw) return;
                  e.preventDefault();
                  e.stopPropagation();
                  onSelectStroke?.(st.id);
                  onContextMenuStroke?.(st.id, e.clientX, e.clientY);
                }}
              />
            );
          })}

        {!interactiveHitMode && selectedEntry && (
          <path
            key={selectedEntry.st.id}
            d={selectedEntry.geom.d}
            fill={selectedEntry.st.color}
            fillOpacity={selectedEntry.st.opacity}
            pointerEvents="none"
            style={{
              mixBlendMode: selectedEntry.st.multiply
                ? isDarkPage
                  ? 'screen'
                  : 'multiply'
                : 'normal',
            }}
          />
        )}

        {/* 1px Warm-Accent Selection Bounding Box for Selected Ink Stroke */}
        {selectedBounds && (
          <rect
            x={selectedBounds.x}
            y={selectedBounds.y}
            width={selectedBounds.w}
            height={selectedBounds.h}
            fill="none"
            stroke="var(--accent)"
            strokeWidth={1}
            strokeDasharray="4 2"
            pointerEvents="none"
          />
        )}

        <path ref={draftPathRef} d="" pointerEvents="none" />
      </svg>
    </>
  );
};
