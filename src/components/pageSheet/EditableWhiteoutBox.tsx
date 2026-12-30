import React, { useRef } from 'react';
import { Trash2 } from 'lucide-react';
import type { WhiteoutItem } from '@/types/folio';

export interface EditableWhiteoutBoxProps {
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

export const EditableWhiteoutBox: React.FC<EditableWhiteoutBoxProps> = ({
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

  const stopDrag = () => {
    dragRef.current = null;
  };

  return (
    <div
      data-canvas-element="whiteout"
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
            x: Math.max(0, Math.min(1 - dragRef.current.ow, dragRef.current.ox + dx)),
            y: Math.max(0, Math.min(1 - dragRef.current.oh, dragRef.current.oy + dy)),
          });
        } else {
          onUpdate({
            width: Math.max(0.03, Math.min(1 - dragRef.current.ox, dragRef.current.ow + dx)),
            height: Math.max(0.015, Math.min(1 - dragRef.current.oy, dragRef.current.oh + dy)),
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
      className={`absolute ${selected ? 'z-20' : 'z-10'}`}
      style={{
        left: `${whiteout.x * 100}%`,
        top: `${whiteout.y * 100}%`,
        width: `${whiteout.width * 100}%`,
        height: `${whiteout.height * 100}%`,
        backgroundColor: whiteout.color,
        border: selected
          ? '1px solid var(--accent)'
          : interactive
            ? '1px dashed color-mix(in srgb, var(--text-muted) 32%, transparent)'
            : '1px solid transparent',
        cursor: interactive ? 'move' : 'default',
      }}
    >
      {selected && (
        <>
          <button
            type="button"
            aria-label="Delete whiteout"
            title="Delete whiteout"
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
                ox: whiteout.x,
                oy: whiteout.y,
                ow: whiteout.width,
                oh: whiteout.height,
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
