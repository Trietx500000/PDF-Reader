import React, { useMemo, useRef, useState } from 'react';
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
  const [draftPoints, setDraftPoints] = useState<[number, number, number][] | null>(null);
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

  const toNormalized = (e: React.PointerEvent<SVGElement>): [number, number, number] => {
    const svg = svgRef.current ?? (e.currentTarget as unknown as SVGSVGElement);
    const rect = svg.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    const pressure = e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5;
    return [x, y, pressure];
  };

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
        if (st.points.some(([px, py]) => Math.hypot(px - nx, py - ny) < hitRadius)) {
          hitIds.push(st.id);
        }
      }
      if (hitIds.length > 0) {
        ensureEraserRecorded();
        removeStrokes(docHash, hitIds, false);
      }
    } else {
      let changed = false;
      const nextPageStrokes: InkStroke[] = [];
      for (const st of currentPageStrokes) {
        const segments: [number, number, number][][] = [];
        let current: [number, number, number][] = [];
        let hitAny = false;
        for (const pt of st.points) {
          if (Math.hypot(pt[0] - nx, pt[1] - ny) < hitRadius * 0.85) {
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
    activePointerId.current = e.pointerId;

    const pt = toNormalized(e);
    if (activeTool === 'eraser') {
      isErasing.current = true;
      eraserRecordedRef.current = false;
      eraseAt(pt[0], pt[1]);
      return;
    }

    setDraftPoints([pt]);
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
    setDraftPoints((prev) => {
      if (!prev) return null;
      const last = prev[prev.length - 1];
      if (last && Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 0.0012) {
        return prev;
      }
      return [...prev, pt];
    });
  };

  const finishStroke = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragStrokeRef.current) {
      dragStrokeRef.current = null;
      return;
    }
    if (activePointerId.current !== e.pointerId) return;
    activePointerId.current = null;
    isErasing.current = false;
    eraserRecordedRef.current = false;

    if (!draftPoints || activeTool === 'eraser' || activeTool === 'none') {
      setDraftPoints(null);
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
        draftPoints.length === 1
          ? [draftPoints[0], [draftPoints[0][0] + 0.001, draftPoints[0][1] + 0.001, draftPoints[0][2]]]
          : draftPoints,
      createdAt: Date.now(),
    };
    addStroke(docHash, newStroke);
    setDraftPoints(null);
  };

  const draftPath = useMemo(() => {
    if (!draftPoints || activeTool === 'eraser' || activeTool === 'none') return '';
    const isHi = activeTool === 'highlighter';
    const fake: InkStroke = {
      id: 'draft',
      pageId,
      tool: activeTool,
      color: getActiveInkColor(activeTool),
      size: isHi ? 22 : activeTool === 'pen' ? 4.2 : 3.2,
      opacity: isHi ? 0.36 : 0.96,
      multiply: isHi,
      points: draftPoints,
      createdAt: 0,
    };
    return renderStrokeSvgPath(fake, widthPx, heightPx, penSmoothing);
  }, [draftPoints, activeTool, widthPx, heightPx, penSmoothing, pageId, getActiveInkColor]);

  const strokePaths = useMemo(
    () =>
      strokes.map((st) => ({
        st,
        d: renderStrokeSvgPath(st, widthPx, heightPx, penSmoothing),
      })),
    [strokes, widthPx, heightPx, penSmoothing]
  );

  const selectedStroke = selectedStrokeId
    ? strokes.find((s) => s.id === selectedStrokeId) ?? null
    : null;
  const selectedBounds = selectedStroke
    ? getStrokeBoundsPx(selectedStroke, widthPx, heightPx)
    : null;

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${Math.max(1, widthPx)} ${Math.max(1, heightPx)}`}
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

      {draftPath && activeTool !== 'eraser' && activeTool !== 'none' && (
        <path
          d={draftPath}
          fill={getActiveInkColor(activeTool)}
          fillOpacity={activeTool === 'highlighter' ? 0.36 : 0.96}
          style={{
            mixBlendMode:
              activeTool === 'highlighter'
                ? isDarkPage
                  ? 'screen'
                  : 'multiply'
                : 'normal',
          }}
        />
      )}
    </svg>
  );
};
