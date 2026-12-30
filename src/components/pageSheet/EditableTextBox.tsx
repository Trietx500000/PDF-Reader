import React, { useEffect, useRef } from 'react';
import { GripHorizontal } from 'lucide-react';
import type { TextBoxItem } from '@/types/folio';
import { resolveTextFontFamily } from '@/lib/textFonts';
import { TextMiniToolbar } from '@/components/TextMiniToolbar';

export interface EditableTextBoxProps {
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

export const EditableTextBox: React.FC<EditableTextBoxProps> = ({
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
          onEdit={onStartEdit}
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
          placeholder="Write text…"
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

      {/* Accessible 24x24px Corner Width Resize Handle */}
      {selected && (
        <div
          role="presentation"
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => beginDrag(e, 'resize')}
          className="absolute -bottom-3 -right-3 w-6 h-6 flex items-center justify-center cursor-ew-resize z-30"
          style={{ touchAction: 'none' }}
          title="Resize width"
        >
          <span
            className="w-2.5 h-2.5 rounded-[2px]"
            style={{
              backgroundColor: 'var(--bg-paper)',
              border: '1.5px solid var(--accent)',
            }}
          />
        </div>
      )}
    </div>
  );
};
