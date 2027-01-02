import React from 'react';
import { ArrowLeft, ArrowRight, FolderInput, Pencil, Trash2 } from 'lucide-react';
import type { FolioDocumentMeta } from '@/types/folio';

interface DeskContextMenusProps {
  colMenu: { name: string; x: number; y: number } | null;
  docMenu: { docHash: string; x: number; y: number } | null;
  collections: string[];
  filteredDocs: FolioDocumentMeta[];
  onRenameCol: (name: string) => void;
  onDeleteCol: (name: string) => void;
  onMoveDocToCol: (docHash: string, col: string) => void;
  onReorderDoc: (dragHash: string, targetHash: string) => void;
  onRemoveDoc: (docHash: string) => void;
}

export const DeskContextMenus: React.FC<DeskContextMenusProps> = ({
  colMenu,
  docMenu,
  collections,
  filteredDocs,
  onRenameCol,
  onDeleteCol,
  onMoveDocToCol,
  onReorderDoc,
  onRemoveDoc,
}) => {
  return (
    <>
      {colMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-40 py-1 border folio-radius-ui"
          style={{
            left: Math.max(8, Math.min(colMenu.x, window.innerWidth - 170)),
            top: Math.max(8, Math.min(colMenu.y, window.innerHeight - 100)),
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          <button
            type="button"
            onClick={() => onRenameCol(colMenu.name)}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
          >
            <Pencil size={12} />
            <span>Rename</span>
          </button>
          <button
            type="button"
            onClick={() => onDeleteCol(colMenu.name)}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
            style={{ color: 'var(--ink-correct)' }}
          >
            <Trash2 size={12} />
            <span>Delete</span>
          </button>
        </div>
      )}

      {docMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-48 max-h-[60dvh] overflow-y-auto py-1.5 border folio-radius-ui"
          style={{
            left: Math.max(8, Math.min(docMenu.x, window.innerWidth - 205)),
            top: Math.max(8, Math.min(docMenu.y, window.innerHeight - 220)),
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          <div
            className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider flex items-center gap-1.5"
            style={{ color: 'var(--text-muted)' }}
          >
            <FolderInput size={11} />
            <span>Move to Collection</span>
          </div>

          <button
            type="button"
            onClick={() => onMoveDocToCol(docMenu.docHash, '')}
            className="w-full px-3 py-1.5 text-left text-xs folio-hover cursor-pointer"
          >
            Unassigned (All only)
          </button>

          {collections.map((col) => (
            <button
              key={col}
              type="button"
              onClick={() => onMoveDocToCol(docMenu.docHash, col)}
              className="w-full px-3 py-1.5 text-left text-xs folio-hover truncate cursor-pointer"
            >
              {col}
            </button>
          ))}

          <div
            className="my-1 border-t"
            style={{ borderColor: 'var(--divider-hairline)' }}
          />

          {filteredDocs.length > 1 &&
            (() => {
              const curIdx = filteredDocs.findIndex((d) => d.docHash === docMenu.docHash);
              const prevDoc = curIdx > 0 ? filteredDocs[curIdx - 1] : null;
              const nextDoc =
                curIdx >= 0 && curIdx < filteredDocs.length - 1
                  ? filteredDocs[curIdx + 1]
                  : null;
              return (
                <>
                  {prevDoc && (
                    <button
                      type="button"
                      onClick={() => onReorderDoc(docMenu.docHash, prevDoc.docHash)}
                      className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
                    >
                      <ArrowLeft size={12} />
                      <span>Move Earlier</span>
                    </button>
                  )}
                  {nextDoc && (
                    <button
                      type="button"
                      onClick={() => onReorderDoc(docMenu.docHash, nextDoc.docHash)}
                      className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
                    >
                      <ArrowRight size={12} />
                      <span>Move Later</span>
                    </button>
                  )}
                  <div
                    className="my-1 border-t"
                    style={{ borderColor: 'var(--divider-hairline)' }}
                  />
                </>
              );
            })()}

          <button
            type="button"
            onClick={() => onRemoveDoc(docMenu.docHash)}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
            style={{ color: 'var(--ink-correct)' }}
          >
            <Trash2 size={12} />
            <span>Remove from Desk</span>
          </button>
        </div>
      )}
    </>
  );
};
