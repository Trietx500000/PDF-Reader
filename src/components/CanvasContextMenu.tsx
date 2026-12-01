import React, { useEffect } from 'react';
import {
  ArrowDownToLine,
  ArrowUpToLine,
  ClipboardPaste,
  Copy,
  FilePlus2,
  Pencil,
  Redo2,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { SelectedElement } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';

export type ContextMenuState =
  | {
      kind: 'element';
      x: number;
      y: number;
      element: SelectedElement;
    }
  | {
      kind: 'empty';
      x: number;
      y: number;
      pageId: string;
      pdfPageIndex: number;
      normX: number;
      normY: number;
    };

interface CanvasContextMenuProps {
  docHash: string;
  menu: ContextMenuState | null;
  onClose: () => void;
  onEditElement?: (el: SelectedElement) => void;
  onPasteAt?: (pageId: string, normX: number, normY: number) => void;
}

export const CanvasContextMenu: React.FC<CanvasContextMenuProps> = ({
  docHash,
  menu,
  onClose,
  onEditElement,
  onPasteAt,
}) => {
  const duplicateElement = useFolioStore((s) => s.duplicateElement);
  const reorderElement = useFolioStore((s) => s.reorderElement);
  const deleteElement = useFolioStore((s) => s.deleteElement);
  const undo = useFolioStore((s) => s.undo);
  const redo = useFolioStore((s) => s.redo);
  const canUndo = useFolioStore((s) => s.canUndo());
  const canRedo = useFolioStore((s) => s.canRedo());
  const insertScratchPage = useFolioStore((s) => s.insertScratchPage);

  useEffect(() => {
    if (!menu) return;
    const close = () => onClose();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const left = Math.min(menu.x, window.innerWidth - 210);
  const top = Math.min(menu.y, window.innerHeight - 210);

  return (
    <div
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 w-52 py-1.5 border select-none"
      style={{
        left: Math.max(8, left),
        top: Math.max(8, top),
        borderRadius: '8px',
        backgroundColor: 'var(--bg-chrome)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-ink)',
        boxShadow: 'var(--shadow-float)',
      }}
    >
      {menu.kind === 'element' ? (
        <>
          {(menu.element.kind === 'text' || menu.element.kind === 'math') && (
            <button
              type="button"
              onClick={() => {
                onEditElement?.(menu.element);
                onClose();
              }}
              className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
            >
              <Pencil size={13} />
              <span>Edit</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              duplicateElement(docHash, menu.element);
              onClose();
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center justify-between hover:bg-black/5 cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Copy size={13} />
              <span>Duplicate</span>
            </span>
            <span className="text-[10px] opacity-55">Ctrl+D</span>
          </button>

          <button
            type="button"
            onClick={() => {
              reorderElement(docHash, menu.element, 'front');
              onClose();
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
          >
            <ArrowUpToLine size={13} />
            <span>Bring to Front</span>
          </button>

          <button
            type="button"
            onClick={() => {
              reorderElement(docHash, menu.element, 'back');
              onClose();
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
          >
            <ArrowDownToLine size={13} />
            <span>Send to Back</span>
          </button>

          <div
            className="my-1 border-t"
            style={{ borderColor: 'var(--divider-hairline)' }}
          />

          <button
            type="button"
            onClick={() => {
              deleteElement(docHash, menu.element);
              onClose();
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center justify-between hover:bg-black/5 cursor-pointer"
            style={{ color: 'var(--ink-coral)' }}
          >
            <span className="flex items-center gap-2">
              <Trash2 size={13} />
              <span>Delete</span>
            </span>
            <span className="text-[10px] opacity-70">Del</span>
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={() => {
              onPasteAt?.(menu.pageId, menu.normX, menu.normY);
              onClose();
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
          >
            <ClipboardPaste size={13} />
            <span>Paste</span>
          </button>

          <button
            type="button"
            disabled={!canUndo}
            onClick={() => {
              undo();
              onClose();
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center justify-between hover:bg-black/5 disabled:opacity-35 cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Undo2 size={13} />
              <span>Undo</span>
            </span>
            <span className="text-[10px] opacity-55">Ctrl+Z</span>
          </button>

          <button
            type="button"
            disabled={!canRedo}
            onClick={() => {
              redo();
              onClose();
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center justify-between hover:bg-black/5 disabled:opacity-35 cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <Redo2 size={13} />
              <span>Redo</span>
            </span>
            <span className="text-[10px] opacity-55">Ctrl+Y</span>
          </button>

          <div
            className="my-1 border-t"
            style={{ borderColor: 'var(--divider-hairline)' }}
          />

          <button
            type="button"
            onClick={() => {
              insertScratchPage(docHash, menu.pdfPageIndex);
              onClose();
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
          >
            <FilePlus2 size={13} style={{ color: 'var(--accent)' }} />
            <span>Insert Scratchpad Page Below</span>
          </button>
        </>
      )}
    </div>
  );
};
