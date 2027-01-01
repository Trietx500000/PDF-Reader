import React, { useEffect, useMemo, useRef, useState } from 'react';
import { GripVertical, Trash2 } from 'lucide-react';
import type { NoteBoxItem } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';

type MathRenderModule = typeof import('@/lib/mathRender');
let cachedMathRender: MathRenderModule | null = null;
let mathRenderLoadPromise: Promise<MathRenderModule> | null = null;

function loadMathRender(): Promise<MathRenderModule> {
  if (cachedMathRender) return Promise.resolve(cachedMathRender);
  if (!mathRenderLoadPromise) {
    mathRenderLoadPromise = Promise.all([
      import('@/lib/mathRender'),
      typeof document !== 'undefined'
        ? // @ts-expect-error Vite bundles CSS side-effect import
          import('katex/dist/katex.min.css').catch(() => undefined)
        : Promise.resolve(undefined),
    ]).then(([mod]) => {
      cachedMathRender = mod;
      return mod;
    });
  }
  return mathRenderLoadPromise;
}

function escapeFallbackHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\n/g, '<br/>');
}

interface NoteOverlayProps {
  docHash: string;
  note: NoteBoxItem;
  containerRef: React.RefObject<HTMLDivElement | null>;
}

export const NoteOverlay: React.FC<NoteOverlayProps> = ({
  docHash,
  note,
  containerRef,
}) => {
  const updateNoteBox = useFolioStore((s) => s.updateNoteBox);
  const removeNoteBox = useFolioStore((s) => s.removeNoteBox);
  const recordHistorySnapshot = useFolioStore((s) => s.recordHistorySnapshot);

  const [editing, setEditing] = useState(note.content.trim() === '');
  const [dragging, setDragging] = useState(false);
  const [draft, setDraft] = useState(note.content);
  const [mathRender, setMathRender] = useState<MathRenderModule | null>(() => cachedMathRender);
  const dragOrigin = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    recorded: boolean;
  } | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupDragRef.current?.(), []);

  useEffect(() => {
    if (mathRender) return;
    let cancelled = false;
    void loadMathRender().then((mod) => {
      if (!cancelled) setMathRender(mod);
    });
    return () => {
      cancelled = true;
    };
  }, [mathRender]);

  const renderedHtml = useMemo(() => {
    const text = note.content || '*Empty note*';
    if (mathRender) {
      return mathRender.renderMarkdownWithKatex(text);
    }
    return escapeFallbackHtml(text);
  }, [mathRender, note.content]);

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    cleanupDragRef.current?.();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events may not support capture
    }
    dragOrigin.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: note.x,
      origY: note.y,
      recorded: false,
    };
    setDragging(true);

    const onWindowMove = (ev: PointerEvent) => {
      if (!dragOrigin.current || !containerRef.current) return;
      if (
        Math.hypot(ev.clientX - dragOrigin.current.startX, ev.clientY - dragOrigin.current.startY) <
        3
      ) {
        return;
      }
      if (!dragOrigin.current.recorded) {
        recordHistorySnapshot(docHash);
        dragOrigin.current.recorded = true;
      }
      const rect = containerRef.current.getBoundingClientRect();
      const dx = (ev.clientX - dragOrigin.current.startX) / Math.max(1, rect.width);
      const dy = (ev.clientY - dragOrigin.current.startY) / Math.max(1, rect.height);
      updateNoteBox(
        docHash,
        note.id,
        {
          x: Math.max(0.01, Math.min(0.82, dragOrigin.current.origX + dx)),
          y: Math.max(0.01, Math.min(0.9, dragOrigin.current.origY + dy)),
        },
        false
      );
    };

    const stopDrag = () => {
      dragOrigin.current = null;
      setDragging(false);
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
      data-canvas-element="note"
      className={`absolute ${dragging || editing ? 'z-30' : 'z-20'} group border folio-radius-ui p-2.5 text-[13px] transition-shadow`}
      style={{
        left: `${Math.min(note.x, 0.72) * 100}%`,
        top: `${note.y * 100}%`,
        width: 'min(340px, 86%)',
        minWidth: 196,
        backgroundColor: 'color-mix(in srgb, var(--bg-paper) 97%, transparent)',
        borderColor: editing ? 'var(--accent)' : 'var(--border-subtle)',
        color: 'var(--text-ink)',
        boxShadow: 'var(--shadow-tray)',
      }}
      onPointerDown={(e) => {
        if (!editing && e.button === 0) {
          startDrag(e);
        } else {
          e.stopPropagation();
        }
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div
        onPointerDown={startDrag}
        className="flex items-center justify-between gap-1 mb-1.5 cursor-grab active:cursor-grabbing"
        style={{ touchAction: 'none' }}
      >
        <span
          className="inline-flex items-center opacity-55 group-hover:opacity-100"
          style={{ color: 'var(--text-muted)' }}
          title="Drag note"
        >
          <GripVertical size={13} />
        </span>
        <div
          className="flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              setDraft(note.content);
              setEditing(!editing);
            }}
            className="folio-hover text-[11px] font-medium px-1.5 py-0.5 folio-radius-control cursor-pointer"
            style={{ color: 'var(--accent)' }}
          >
            {editing ? 'Done' : 'Edit'}
          </button>
          <button
            type="button"
            onClick={() => removeNoteBox(docHash, note.id)}
            className="folio-hover p-1 folio-radius-control cursor-pointer"
            style={{ color: 'var(--status-danger)' }}
            aria-label="Delete note"
            title="Delete note"
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      {editing ? (
        <textarea
          autoFocus
          rows={3}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              if (!draft.trim()) removeNoteBox(docHash, note.id);
              else {
                updateNoteBox(docHash, note.id, { content: draft });
                setEditing(false);
              }
            }
          }}
          onBlur={() => {
            if (!draft.trim()) {
              removeNoteBox(docHash, note.id);
            } else {
              updateNoteBox(docHash, note.id, { content: draft });
              setEditing(false);
            }
          }}
          placeholder="Write a note or LaTeX ($...$ / $$...$$)"
          aria-label="Study note content"
          className="folio-font-reading w-full bg-transparent outline-none resize-y text-[13px] leading-relaxed"
        />
      ) : (
        <div
          onDoubleClick={() => {
            setDraft(note.content);
            setEditing(true);
          }}
          className="folio-font-reading leading-relaxed cursor-text break-words [&_.katex-display]:my-1.5 [&_.katex-display]:overflow-x-auto [&_.katex-display]:text-[0.92em]"
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      )}
    </div>
  );
};
