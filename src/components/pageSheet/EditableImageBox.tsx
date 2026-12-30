import React, { useRef } from 'react';
import { GripVertical, Trash2 } from 'lucide-react';
import type { PastedImageItem } from '@/types/folio';

export interface EditableImageBoxProps {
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

export const EditableImageBox: React.FC<EditableImageBoxProps> = ({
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

  const stopDrag = () => {
    dragRef.current = null;
  };

  return (
    <div
      data-canvas-element="image"
      tabIndex={editable ? 0 : -1}
      onPointerDown={(e) => {
        if (!editable || e.button !== 0) return;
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
            x: Math.max(0, Math.min(1 - dragRef.current.ow, dragRef.current.ox + dx)),
            y: Math.max(0, Math.min(1 - dragRef.current.oh, dragRef.current.oy + dy)),
          });
        } else {
          const maxW = Math.max(0.06, 1 - dragRef.current.ox);
          const maxH = Math.max(0.06, 1 - dragRef.current.oy);
          const nextW = Math.max(0.06, Math.min(maxW, dragRef.current.ow + dx));
          if (e.shiftKey) {
            onUpdate({
              width: nextW,
              height: Math.max(0.06, Math.min(maxH, dragRef.current.oh + dy)),
            });
          } else {
            const ratio = dragRef.current.oh / Math.max(0.01, dragRef.current.ow);
            const scaledH = Math.max(0.06, Math.min(maxH, nextW * ratio));
            onUpdate({
              width: Math.min(maxW, scaledH / ratio),
              height: scaledH,
            });
          }
        }
      }}
      onPointerUp={stopDrag}
      onPointerCancel={stopDrag}
      onContextMenu={(e) => {
        if (!editable) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
      className={`absolute ${selected ? 'z-30' : 'z-20'} group`}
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
          <span
            className={`absolute top-1 left-1 p-1 folio-radius-paper transition-opacity ${
              selected ? 'opacity-90' : 'opacity-0 group-hover:opacity-90'
            }`}
            style={{
              backgroundColor: 'var(--bg-surface)',
              color: 'var(--text-muted)',
              boxShadow: 'var(--shadow-paper)',
            }}
          >
            <GripVertical size={12} />
          </span>
          <button
            type="button"
            aria-label="Delete image"
            title="Delete image"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            className={`absolute top-1 right-1 w-6 h-6 flex items-center justify-center folio-radius-paper cursor-pointer transition-opacity ${
              selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
            }`}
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
                ox: image.x,
                oy: image.y,
                ow: image.width,
                oh: image.height,
                recorded: false,
              };
            }}
            className={`absolute -bottom-3 -right-3 w-6 h-6 flex items-center justify-center cursor-nwse-resize ${
              selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
            }`}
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
