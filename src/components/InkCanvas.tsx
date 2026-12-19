import React, { useEffect, useMemo, useRef } from 'react';
import { getStroke } from 'perfect-freehand';
import type { InkStroke } from '@/types/folio';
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

export function hitTestStrokeNormalized(
  stroke: InkStroke,
  nx: number,
  ny: number,
  radius: number
): boolean {
  const pts = stroke.points;
  if (pts.length === 0) return false;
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
  if (nx < minX - radius || nx > maxX + radius || ny < minY - radius || ny > maxY + radius) {
    return false;
  }
  const r2 = radius * radius;
  for (let i = 0; i < pts.length; i++) {
    const dx = pts[i][0] - nx;
    const dy = pts[i][1] - ny;
    if (dx * dx + dy * dy < r2) return true;
  }
  return false;
}

const strokePathCache = new WeakMap<
  InkStroke,
  { coordH: number; smoothing: number; d: string }
>();

function getCachedStrokeSvgPath(
  stroke: InkStroke,
  coordH: number,
  smoothing: number
): string {
  const cached = strokePathCache.get(stroke);
  if (cached && cached.coordH === coordH && cached.smoothing === smoothing) {
    return cached.d;
  }
  const d = renderStrokeSvgPath(stroke, INK_COORD_WIDTH, coordH, smoothing);
  strokePathCache.set(stroke, { coordH, smoothing, d });
  return d;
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
  activeTool: 'fine' | 'coral' | 'highlighter' | 'pen' | 'eraser' | 'none';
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
  const stylusOnly = useFolioStore((s) => s.preferences.stylusOnly);
  const eraserMode = useFolioStore((s) => s.preferences.eraserMode);
  const penSmoothing = useFolioStore((s) => s.preferences.penSmoothing);

  const svgRef = useRef<SVGSVGElement>(null);
  const svgRectRef = useRef<DOMRect | null>(null);
  const draftPathRef = useRef<SVGPathElement>(null);
  const draftPointsRef = useRef<[number, number, number][] | null>(null);
  const draftRafRef = useRef<number>(0);
  const activePointerId = useRef<number | null>(null);
  const isErasing = useRef(false);
  const eraserRecordedRef = useRef(false);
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
      tool: activeTool,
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
    const currentPageStrokes = (
      useFolioStore.getState().sidecars[docHash]?.strokes ?? strokes
    ).filter((s) => s.pageId === pageId);

    if (eraserMode === 'whole') {
      const hitIds: string[] = [];
      for (const st of currentPageStrokes) {
        if (hitTestStrokeNormalized(st, nx, ny, hitRadius)) {
          hitIds.push(st.id);
        }
      }
      if (hitIds.length > 0) {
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
    const newStroke: InkStroke = {
      id: `ink-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      pageId,
      tool: activeTool,
      color,
      size: isHi ? 22 : activeTool === 'pen' ? 4.2 : 3.2,
      opacity: isHi ? 0.36 : 0.96,
      multiply: isHi,
      points:
        pts.length === 1
          ? [pts[0], [pts[0][0] + 0.001, pts[0][1] + 0.001, pts[0][2]]]
          : pts.slice(),
      createdAt: Date.now(),
    };
    clearDraftPath();
    addStroke(docHash, newStroke);
  };

  const strokePaths = useMemo(
    () =>
      strokes.map((st) => ({
        st,
        d: getCachedStrokeSvgPath(st, coordH, penSmoothing),
      })),
    [strokes, coordH, penSmoothing]
  );

  const selectedStroke = selectedStrokeId
    ? strokes.find((s) => s.id === selectedStrokeId) ?? null
    : null;
  const selectedBounds = selectedStroke
    ? getStrokeBoundsPx(selectedStroke, coordW, coordH)
    : null;

  return (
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
      {strokePaths.map(({ st, d }) => {
        return (
          <path
            key={st.id}
            d={d}
            fill={st.color}
            fillOpacity={st.opacity}
            style={{
              pointerEvents: selectMode && !canDraw ? 'visiblePainted' : 'none',
              cursor: selectMode && !canDraw ? 'move' : undefined,
              mixBlendMode: st.multiply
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
  );
};
