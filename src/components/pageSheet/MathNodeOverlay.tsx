import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Sigma, Trash2 } from 'lucide-react';
import type { MathNodeItem } from '@/types/folio';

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
    .replace(/'/g, '&#39;');
}

export interface MathNodeOverlayProps {
  node: MathNodeItem;
  pageWidthPx?: number;
  sheetRef: React.RefObject<HTMLDivElement | null>;
  selected: boolean;
  isEditing: boolean;
  editable: boolean;
  eraserActive: boolean;
  onSelect: () => void;
  onStartDrag: () => void;
  onStartEdit: () => void;
  onStopEdit: () => void;
  onChange: (patch: Partial<MathNodeItem>, record?: boolean) => void;
  onDelete: () => void;
  onContextMenu: (cx: number, cy: number) => void;
}

const MATH_CHIPS = [
  { label: 'frac', snippet: '\\frac{a}{b}' },
  { label: 'λ', snippet: '\\lambda' },
  { label: '∫', snippet: '\\int_0^\\infty ' },
  { label: '∑', snippet: '\\sum_{i=1}^n ' },
  { label: '[matrix]', snippet: '\\begin{bmatrix} 2 & 1 \\\\ 2 & 1 \\end{bmatrix}' },
];

export const MathNodeOverlay: React.FC<MathNodeOverlayProps> = ({
  node,
  pageWidthPx = 760,
  sheetRef,
  selected,
  isEditing,
  editable,
  eraserActive,
  onSelect,
  onStartDrag,
  onStartEdit,
  onStopEdit,
  onChange,
  onDelete,
  onContextMenu,
}) => {
  const [mathRender, setMathRender] = useState<MathRenderModule | null>(() => cachedMathRender);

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

  const html = useMemo(() => {
    const expr = node.latex || '\\text{fx}';
    if (mathRender) {
      return mathRender.renderLatexOnly(expr, true);
    }
    return `<code>${escapeFallbackHtml(node.latex || 'fx')}</code>`;
  }, [mathRender, node.latex]);
  const scaledFontPx = Math.max(10, Math.round(node.fontSizePt * (pageWidthPx / 760)));
  const anchorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [editorPos, setEditorPos] = useState<{ left: number; top: number }>({ left: 16, top: 80 });

  const dragRef = useRef<{
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    recorded: boolean;
  } | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const onStartDragRef = useRef(onStartDrag);
  const onChangeRef = useRef(onChange);
  onStartDragRef.current = onStartDrag;
  onChangeRef.current = onChange;

  useEffect(() => () => cleanupDragRef.current?.(), []);

  useEffect(() => {
    if (!isEditing) return;
    const anchor = anchorRef.current;
    if (anchor) {
      const r = anchor.getBoundingClientRect();
      const left = Math.max(10, Math.min(r.left, window.innerWidth - 300));
      const top =
        r.bottom + 185 < window.innerHeight
          ? r.bottom + 6
          : Math.max(12, r.top - 185);
      setEditorPos({ left, top });
    }
    inputRef.current?.focus();
  }, [isEditing]);

  const finishEdit = () => {
    if (!node.latex.trim()) {
      onDelete();
      return;
    }
    onStopEdit();
  };

  const insertSnippet = (snippet: string) => {
    const inp = inputRef.current;
    if (inp && typeof inp.selectionStart === 'number') {
      const start = inp.selectionStart;
      const end = inp.selectionEnd ?? start;
      const next = `${node.latex.slice(0, start)}${snippet}${node.latex.slice(end)}`;
      onChange({ latex: next }, true);
      requestAnimationFrame(() => {
        inp.focus();
        inp.setSelectionRange(start + snippet.length, start + snippet.length);
      });
    } else {
      onChange({ latex: `${node.latex} ${snippet}`.trim() }, true);
    }
  };

  const editorPortal =
    isEditing && typeof document !== 'undefined'
      ? createPortal(
          <div
            data-canvas-element="math-editor"
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            className="fixed z-[120] p-3 border folio-tray-shadow folio-radius-ui w-[288px]"
            style={{
              left: `${editorPos.left}px`,
              top: `${editorPos.top}px`,
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--accent)',
              color: 'var(--text-ink)',
            }}
          >
            <div className="flex items-center justify-between gap-1 mb-2">
              <span
                className="text-xs font-semibold flex items-center gap-1"
                style={{ color: 'var(--accent)' }}
              >
                <Sigma size={12} /> LaTeX Equation
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={onDelete}
                  aria-label="Delete formula"
                  className="folio-hover p-1 folio-radius-control cursor-pointer"
                  style={{ color: 'var(--status-danger)' }}
                  title="Delete formula"
                >
                  <Trash2 size={12.5} />
                </button>
                <button
                  type="button"
                  onClick={finishEdit}
                  className="px-2.5 py-1 text-xs font-medium folio-radius-control cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--on-accent)' }}
                >
                  Done
                </button>
              </div>
            </div>

            <input
              ref={inputRef}
              autoFocus
              type="text"
              value={node.latex}
              placeholder="e.g. \frac{a}{b} = c"
              aria-label="LaTeX equation input"
              onChange={(e) => onChange({ latex: e.target.value }, true)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape') {
                  e.stopPropagation();
                  finishEdit();
                }
              }}
              className="w-full px-2.5 py-1.5 text-xs border folio-radius-control outline-none mb-2"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                fontFamily: 'var(--font-mono)',
              }}
            />

            <div className="flex flex-wrap gap-1 mb-2">
              {MATH_CHIPS.map((c) => (
                <button
                  key={c.label}
                  type="button"
                  onClick={() => insertSnippet(c.snippet)}
                  className="folio-hover px-2 py-0.5 text-[11px] border folio-radius-control cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {c.label}
                </button>
              ))}
            </div>

            <div
              className="p-2 folio-radius-paper overflow-x-auto min-h-[38px] flex items-center"
              style={{
                backgroundColor: 'var(--bg-paper)',
                color: node.color,
              }}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          </div>,
          document.body
        )
      : null;

  return (
    <div
      ref={anchorRef}
      data-canvas-element="math"
      tabIndex={editable ? 0 : -1}
      onPointerDown={(e) => {
        if (!editable || e.button !== 0) return;
        e.stopPropagation();
        if (eraserActive) {
          onDelete();
          return;
        }
        onSelect();
        if (isEditing) return;
        cleanupDragRef.current?.();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        dragRef.current = {
          sx: e.clientX,
          sy: e.clientY,
          ox: node.x,
          oy: node.y,
          recorded: false,
        };
        const onWindowMove = (ev: PointerEvent) => {
          if (!dragRef.current || !sheetRef.current) return;
          if (Math.hypot(ev.clientX - dragRef.current.sx, ev.clientY - dragRef.current.sy) < 3) {
            return;
          }
          const rect = sheetRef.current.getBoundingClientRect();
          const dx = (ev.clientX - dragRef.current.sx) / Math.max(1, rect.width);
          const dy = (ev.clientY - dragRef.current.sy) / Math.max(1, rect.height);
          if (!dragRef.current.recorded) {
            onStartDragRef.current();
            dragRef.current.recorded = true;
          }
          onChangeRef.current({
            x: Math.max(0.01, Math.min(0.9, dragRef.current.ox + dx)),
            y: Math.max(0.01, Math.min(0.92, dragRef.current.oy + dy)),
          });
        };
        const stopDrag = () => {
          dragRef.current = null;
          window.removeEventListener('pointermove', onWindowMove);
          window.removeEventListener('pointerup', stopDrag);
          window.removeEventListener('pointercancel', stopDrag);
          cleanupDragRef.current = null;
        };
        cleanupDragRef.current = stopDrag;
        window.addEventListener('pointermove', onWindowMove);
        window.addEventListener('pointerup', stopDrag);
        window.addEventListener('pointercancel', stopDrag);
      }}
      onDoubleClick={(e) => {
        if (!editable) return;
        e.stopPropagation();
        onStartEdit();
      }}
      onKeyDown={(e) => {
        if (!editable || isEditing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          onStartEdit();
        }
      }}
      onContextMenu={(e) => {
        if (!editable) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e.clientX, e.clientY);
      }}
      className={`absolute ${selected ? 'z-30' : 'z-20'} group`}
      style={{
        left: `${node.x * 100}%`,
        top: `${node.y * 100}%`,
        color: node.color,
        border: selected && !isEditing ? '1px solid var(--accent)' : '1px solid transparent',
        borderRadius: 'var(--radius-paper)',
        cursor: editable && !isEditing ? 'move' : 'default',
        touchAction: editable && !isEditing ? 'none' : 'auto',
      }}
    >
      <div
        className="folio-hover px-1.5 py-0.5 folio-radius-paper"
        style={{
          fontSize: `${scaledFontPx}px`,
          opacity: node.latex.trim() ? 1 : 0.55,
        }}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {editorPortal}
    </div>
  );
};
