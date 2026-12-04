import React, { useEffect, useRef } from 'react';
import { ChevronDown, ChevronUp, GripHorizontal, Pin, X } from 'lucide-react';
import type { FormulaPeekItem } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';

interface FormulaPeekCardProps {
  docHash: string;
  peek: FormulaPeekItem;
}

export const FormulaPeekCard: React.FC<FormulaPeekCardProps> = ({ docHash, peek }) => {
  const updateFormulaPeek = useFolioStore((s) => s.updateFormulaPeek);
  const removeFormulaPeek = useFolioStore((s) => s.removeFormulaPeek);
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const updateRef = useRef(updateFormulaPeek);
  updateRef.current = updateFormulaPeek;

  useEffect(() => () => cleanupDragRef.current?.(), []);

  const maxVisibleWidth =
    typeof window !== 'undefined' ? Math.min(peek.widthPx, Math.max(220, window.innerWidth - 16)) : peek.widthPx;
  const clampedLeft =
    typeof window !== 'undefined'
      ? Math.max(8, Math.min(peek.xPx, Math.max(8, window.innerWidth - maxVisibleWidth - 8)))
      : peek.xPx;
  const clampedTop =
    typeof window !== 'undefined'
      ? Math.max(48, Math.min(peek.yPx, Math.max(48, window.innerHeight - 44)))
      : peek.yPx;

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    e.stopPropagation();
    cleanupDragRef.current?.();
    const captureTarget = e.currentTarget;
    const pointerId = e.pointerId;
    dragRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      ox: clampedLeft,
      oy: clampedTop,
    };

    const onWindowMove = (ev: PointerEvent) => {
      if (!dragRef.current) return;
      const maxX = Math.max(8, window.innerWidth - 60);
      const maxY = Math.max(48, window.innerHeight - 44);
      updateRef.current(docHash, peek.id, {
        xPx: Math.max(8, Math.min(maxX, dragRef.current.ox + (ev.clientX - dragRef.current.sx))),
        yPx: Math.max(48, Math.min(maxY, dragRef.current.oy + (ev.clientY - dragRef.current.sy))),
      });
    };

    const stopDrag = () => {
      dragRef.current = null;
      try {
        if (captureTarget.hasPointerCapture?.(pointerId)) {
          captureTarget.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if capture already released
      }
      window.removeEventListener('pointermove', onWindowMove);
      window.removeEventListener('pointerup', stopDrag);
      window.removeEventListener('pointercancel', stopDrag);
      cleanupDragRef.current = null;
    };

    cleanupDragRef.current = stopDrag;
    window.addEventListener('pointermove', onWindowMove);
    window.addEventListener('pointerup', stopDrag);
    window.addEventListener('pointercancel', stopDrag);
  };

  return (
    <div
      data-canvas-element="peek"
      className="fixed z-40 border folio-tray-shadow folio-radius-ui overflow-hidden select-none"
      style={{
        left: clampedLeft,
        top: clampedTop,
        width: maxVisibleWidth,
        backgroundColor: 'color-mix(in srgb, var(--bg-surface) 94%, transparent)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-ink)',
        backdropFilter: 'blur(6px)',
      }}
    >
      <div
        onPointerDown={startDrag}
        className="px-2.5 py-1.5 flex items-center justify-between gap-2 border-b cursor-grab active:cursor-grabbing"
        style={{ borderColor: 'var(--divider-hairline)', touchAction: 'none' }}
      >
        <div className="flex items-center gap-1.5 text-[11px] font-medium truncate">
          <Pin size={11} style={{ color: 'var(--accent)' }} />
          <GripHorizontal size={12} className="opacity-45" />
          <span className="truncate">{peek.title}</span>
        </div>

        <div
          className="flex items-center gap-1 shrink-0"
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => updateFormulaPeek(docHash, peek.id, { collapsed: !peek.collapsed })}
            className="w-6 h-6 flex items-center justify-center folio-radius-ui cursor-pointer hover:bg-black/5 transition-colors"
            style={{ color: 'var(--text-muted)', touchAction: 'manipulation' }}
            aria-label={peek.collapsed ? 'Expand Formula Peek' : 'Collapse Formula Peek'}
            title={peek.collapsed ? 'Expand' : 'Collapse'}
          >
            {peek.collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          </button>
          <button
            type="button"
            onClick={() => removeFormulaPeek(docHash, peek.id)}
            className="w-6 h-6 flex items-center justify-center folio-radius-ui cursor-pointer hover:bg-black/5 transition-colors"
            style={{ color: 'var(--text-muted)', touchAction: 'manipulation' }}
            aria-label="Remove Formula Peek"
            title="Remove Formula Peek"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {!peek.collapsed && (
        <div className="p-2 bg-white/80 max-h-[210px] overflow-auto">
          <img
            src={peek.dataUrl}
            alt={peek.title}
            className="w-full h-auto object-contain folio-radius-paper"
            draggable={false}
          />
        </div>
      )}
    </div>
  );
};
