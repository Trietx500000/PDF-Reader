import React, { useRef } from 'react';
import { Check, Trash2, X } from 'lucide-react';
import type { StampItem } from '@/types/folio';

export interface EditableStampItemProps {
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

export const EditableStampItem: React.FC<EditableStampItemProps> = ({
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

  const stopDrag = () => {
    dragRef.current = null;
  };

  return (
    <div
      data-canvas-element="stamp"
      tabIndex={interactive ? 0 : -1}
      onPointerDown={(e) => {
        if (!interactive || e.button !== 0) return;
        e.stopPropagation();
        if (eraserActive) {
          onDelete();
          return;
        }
        onSelect();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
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
      onPointerUp={stopDrag}
      onPointerCancel={stopDrag}
      onContextMenu={(e) => {
        if (!interactive) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
      className={`absolute ${selected ? 'z-30' : 'z-20'} -translate-x-1/2 -translate-y-1/2 select-none p-1`}
      style={{
        left: `${stamp.x * 100}%`,
        top: `${stamp.y * 100}%`,
        color: stamp.color,
        border: selected ? '1px solid var(--accent)' : '1px solid transparent',
        borderRadius: 'var(--radius-paper)',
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
          className="px-1.5 py-0.5 text-xs font-medium border folio-radius-paper"
          style={{
            borderColor: stamp.color,
            fontFamily: 'var(--font-mono)',
            backgroundColor: 'color-mix(in srgb, var(--bg-paper) 88%, transparent)',
          }}
        >
          {stamp.label}
        </span>
      )}

      {selected && (
        <>
          <button
            type="button"
            aria-label="Delete stamp"
            title="Delete stamp"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            className="absolute -top-7 right-0 w-6 h-6 flex items-center justify-center folio-radius-paper cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-surface)',
              color: 'var(--status-danger)',
              boxShadow: 'var(--shadow-paper)',
            }}
          >
            <Trash2 size={12} />
          </button>
          <div
            role="presentation"
            onPointerDown={(e) => {
              e.stopPropagation();
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // ignore
              }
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
            className="absolute -bottom-3 -right-3 w-6 h-6 flex items-center justify-center cursor-nwse-resize"
          >
            <span
              className="w-2.5 h-2.5 rounded-[2px]"
              style={{
                backgroundColor: 'var(--bg-paper)',
                border: '1.5px solid var(--accent)',
              }}
            />
          </div>
        </>
      )}
    </div>
  );
};
