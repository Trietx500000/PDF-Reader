import React from 'react';
import { LayoutGrid, List, Plus, X } from 'lucide-react';

export type DeskSortBy = 'manual' | 'recent' | 'title' | 'progress';
export type DeskViewMode = 'grid' | 'list';

interface CollectionTabsBarProps {
  allTabs: string[];
  activeCollection: string;
  filteredCount: number;
  draggingDocHash: string | null;
  dragOverCol: string | null;
  creatingCol: boolean;
  newColName: string;
  renamingCol: string | null;
  renameValue: string;
  sortBy: DeskSortBy;
  viewMode: DeskViewMode;
  onSelectCollection: (col: string) => void;
  onChangeRenameValue: (val: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onDragOverCol: (col: string) => void;
  onDragLeaveCol: (col: string) => void;
  onDropOnCol: (col: string, isAll: boolean) => void;
  onOpenColMenu: (col: string, x: number, y: number) => void;
  onDeleteCollection: (col: string) => void;
  onStartCreatingCol: () => void;
  onChangeNewColName: (val: string) => void;
  onCommitNewCol: () => void;
  onCancelCreateCol: () => void;
  onChangeSortBy: (sort: DeskSortBy) => void;
  onChangeViewMode: (mode: DeskViewMode) => void;
}

export const CollectionTabsBar: React.FC<CollectionTabsBarProps> = ({
  allTabs,
  activeCollection,
  filteredCount,
  draggingDocHash,
  dragOverCol,
  creatingCol,
  newColName,
  renamingCol,
  renameValue,
  sortBy,
  viewMode,
  onSelectCollection,
  onChangeRenameValue,
  onCommitRename,
  onCancelRename,
  onDragOverCol,
  onDragLeaveCol,
  onDropOnCol,
  onOpenColMenu,
  onDeleteCollection,
  onStartCreatingCol,
  onChangeNewColName,
  onCommitNewCol,
  onCancelCreateCol,
  onChangeSortBy,
  onChangeViewMode,
}) => {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-4 mb-6 sm:mb-8">
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 min-w-0">
        {allTabs.map((col) => {
          const active = activeCollection === col;
          const isAll = col === 'All';

          if (renamingCol === col) {
            return (
              <form
                key={col}
                onSubmit={(e) => {
                  e.preventDefault();
                  onCommitRename();
                }}
                className="shrink-0"
              >
                <input
                  autoFocus
                  type="text"
                  value={renameValue}
                  onChange={(e) => onChangeRenameValue(e.target.value)}
                  onBlur={onCommitRename}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') onCancelRename();
                  }}
                  className="h-7 px-2.5 text-xs border rounded-full outline-none w-32"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--accent)',
                  }}
                />
              </form>
            );
          }

          return (
            <div
              key={col}
              className={`group relative flex items-center gap-1 h-8 px-3 folio-radius-pill shrink-0 transition-colors ${
                dragOverCol === col ? 'ring-1 ring-[var(--accent)]' : ''
              }`}
              style={{
                backgroundColor: active
                  ? 'var(--bg-paper)'
                  : dragOverCol === col
                    ? 'color-mix(in srgb, var(--accent) 10%, transparent)'
                    : 'transparent',
                boxShadow: active
                  ? 'inset 0 0 0 1px color-mix(in srgb, var(--text-ink) 12%, transparent), 0 1px 3px rgba(0,0,0,0.06)'
                  : 'none',
              }}
              onDragOver={(e) => {
                if (!draggingDocHash) return;
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = 'move';
                onDragOverCol(col);
              }}
              onDragLeave={() => onDragLeaveCol(col)}
              onDrop={(e) => {
                if (!draggingDocHash) return;
                e.preventDefault();
                e.stopPropagation();
                onDropOnCol(col, isAll);
              }}
              onContextMenu={(e) => {
                if (isAll) return;
                e.preventDefault();
                e.stopPropagation();
                onOpenColMenu(col, e.clientX, e.clientY);
              }}
            >
              <button
                type="button"
                onClick={() => onSelectCollection(col)}
                className="text-xs font-medium whitespace-nowrap transition-colors cursor-pointer"
                style={{
                  color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                }}
              >
                {col}
              </button>

              {!isAll && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteCollection(col);
                  }}
                  className="folio-hover opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity w-4 h-4 -mr-1 flex items-center justify-center folio-radius-pill cursor-pointer"
                  style={{ color: 'var(--text-muted)' }}
                  title={`Delete collection "${col}"`}
                  aria-label={`Delete collection ${col}`}
                >
                  <X size={10} />
                </button>
              )}
            </div>
          );
        })}

        {creatingCol ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onCommitNewCol();
            }}
            className="shrink-0"
          >
            <input
              autoFocus
              type="text"
              placeholder="Collection…"
              value={newColName}
              onChange={(e) => onChangeNewColName(e.target.value)}
              onBlur={onCommitNewCol}
              onKeyDown={(e) => {
                if (e.key === 'Escape') onCancelCreateCol();
              }}
              className="h-7 px-2.5 text-xs border rounded-full outline-none w-32"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--accent)',
              }}
            />
          </form>
        ) : (
          <button
            type="button"
            onClick={onStartCreatingCol}
            className="folio-tactile-btn folio-hover h-8 w-8 flex items-center justify-center folio-radius-pill cursor-pointer shrink-0"
            style={{ color: 'var(--text-muted)' }}
            title="New collection"
            aria-label="Add collection"
          >
            <Plus size={14} />
          </button>
        )}
      </div>

      <div className="flex items-center justify-between sm:justify-end gap-2 shrink-0">
        <span
          className="text-xs tabular-nums"
          style={{ color: 'var(--text-muted)' }}
        >
          {filteredCount} {filteredCount === 1 ? 'document' : 'documents'}
        </span>

        <div className="flex items-center gap-2">
          <select
            aria-label="Sort documents"
            value={sortBy}
            onChange={(e) => onChangeSortBy(e.target.value as DeskSortBy)}
            className="h-9 sm:h-7 px-2.5 sm:px-2 text-xs folio-radius-control border-0 outline-none cursor-pointer"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--bg-surface) 80%, transparent)',
              color: 'var(--text-ink)',
            }}
          >
            <option value="manual">Manual order</option>
            <option value="recent">Recent</option>
            <option value="title">Title</option>
            <option value="progress">Progress</option>
          </select>

          <div
            className="flex items-center p-0.5 folio-radius-control"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--bg-surface) 80%, transparent)',
            }}
          >
            <button
              type="button"
              aria-label="Grid view"
              aria-pressed={viewMode === 'grid'}
              onClick={() => onChangeViewMode('grid')}
              className="h-8 w-8 sm:h-6 sm:w-6 flex items-center justify-center folio-radius-control cursor-pointer"
              style={{
                backgroundColor: viewMode === 'grid' ? 'var(--bg-paper)' : 'transparent',
                color: viewMode === 'grid' ? 'var(--text-ink)' : 'var(--text-muted)',
              }}
            >
              <LayoutGrid size={14} className="sm:w-[13px] sm:h-[13px]" />
            </button>
            <button
              type="button"
              aria-label="List view"
              aria-pressed={viewMode === 'list'}
              onClick={() => onChangeViewMode('list')}
              className="h-8 w-8 sm:h-6 sm:w-6 flex items-center justify-center folio-radius-control cursor-pointer"
              style={{
                backgroundColor: viewMode === 'list' ? 'var(--bg-paper)' : 'transparent',
                color: viewMode === 'list' ? 'var(--text-ink)' : 'var(--text-muted)',
              }}
            >
              <List size={14} className="sm:w-[13px] sm:h-[13px]" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
