import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  FileUp,
  FolderInput,
  FolderOpen,
  LayoutGrid,
  List,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { computePageFilterStyle, getThumbnailFilterStyle } from '@/lib/themes';
import {
  MAX_DISK_PDF_BYTES,
  pickPdfFiles,
  STREAM_INGEST_THRESHOLD_BYTES,
  streamBlobToDiskStore,
  type ImportedPdfPayload,
} from '@/lib/fileBridge';
import { usePlatform } from '@/lib/platform';
import { isTauriRuntime } from '@/lib/storage';
import { computeStreamFingerprint } from '@/lib/fingerprint';
import { hasOpfsSupport, writeBlobToOpfs } from '@/lib/opfsStore';
import { importPdfPayload, MAX_IMPORT_PDF_BYTES } from '@/lib/samplePdfs';
import { useFolioStore } from '@/store/useFolioStore';
import { WindowControls } from '@/components/WindowControls';

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export const ReadingDesk: React.FC = () => {
  const library = useFolioStore((s) => s.library);
  const collections = useFolioStore((s) => s.collections);
  const activeCollection = useFolioStore((s) => s.activeCollection);
  const setActiveCollection = useFolioStore((s) => s.setActiveCollection);
  const addCollection = useFolioStore((s) => s.addCollection);
  const renameCollection = useFolioStore((s) => s.renameCollection);
  const deleteCollection = useFolioStore((s) => s.deleteCollection);
  const moveDocumentToCollection = useFolioStore((s) => s.moveDocumentToCollection);
  const reorderLibraryDoc = useFolioStore((s) => s.reorderLibraryDoc);
  const openDocument = useFolioStore((s) => s.openDocument);
  const upsertLibraryDoc = useFolioStore((s) => s.upsertLibraryDoc);
  const replaceMigratedDoc = useFolioStore((s) => s.replaceMigratedDoc);
  const removeLibraryDoc = useFolioStore((s) => s.removeLibraryDoc);
  const setScreen = useFolioStore((s) => s.setScreen);
  const setComfortOpen = useFolioStore((s) => s.setComfortOpen);
  const comfortOpen = useFolioStore((s) => s.comfortOpen);
  const openSearch = useFolioStore((s) => s.openSearch);
  const preferences = useFolioStore((s) => s.preferences);
  const showToast = useFolioStore((s) => s.showToast);

  const [dragActive, setDragActive] = useState(false);
  const [draggingDocHash, setDraggingDocHash] = useState<string | null>(null);
  const [dragOverDocHash, setDragOverDocHash] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  // Inline collection creation & rename state
  const [creatingCol, setCreatingCol] = useState(false);
  const [newColName, setNewColName] = useState('');
  const [renamingCol, setRenamingCol] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // Context menus (collection tab & document cover)
  const [colMenu, setColMenu] = useState<{ name: string; x: number; y: number } | null>(
    null
  );
  const [docMenu, setDocMenu] = useState<{
    docHash: string;
    x: number;
    y: number;
  } | null>(null);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [sortBy, setSortBy] = useState<'manual' | 'recent' | 'title' | 'progress'>('manual');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const { isDesktopTauri } = usePlatform();
  const dragProps = isDesktopTauri ? { 'data-tauri-drag-region': true } : {};
  const opticalStyle = useMemo(() => computePageFilterStyle(preferences), [preferences]);
  const thumbFilter = useMemo(
    () => getThumbnailFilterStyle(preferences.themeId),
    [preferences.themeId]
  );

  const allTabs = useMemo(() => ['All', ...collections], [collections]);

  const filteredDocs = useMemo(() => {
    const base =
      activeCollection === 'All'
        ? library
        : library.filter((d) => d.collection === activeCollection);
    if (sortBy === 'manual') return base;
    const copy = [...base];
    if (sortBy === 'recent') copy.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
    else if (sortBy === 'title') copy.sort((a, b) => a.title.localeCompare(b.title));
    else if (sortBy === 'progress') copy.sort((a, b) => b.progress - a.progress);
    return copy;
  }, [library, activeCollection, sortBy]);

  const importPayloads = async (items: ImportedPdfPayload[]) => {
    if (items.length === 0) return;
    setImporting(true);
    try {
      let importedCount = 0;
      for (const item of items) {
        try {
          let migratedFromLegacy = false;
          const meta = await importPdfPayload(item, {
            collection: activeCollection !== 'All' ? activeCollection : '',
            deferIndexing: true,
            onMetaUpdated: (updated) => upsertLibraryDoc(updated),
            onMigrated: (oldHash, migrated) => {
              migratedFromLegacy = true;
              replaceMigratedDoc(oldHash, migrated);
            },
          });
          if (meta.collection && !collections.includes(meta.collection)) {
            addCollection(meta.collection);
          }
          if (!migratedFromLegacy) {
            upsertLibraryDoc(meta);
          }
          importedCount++;
          showToast(`Added "${meta.title}"`);
        } catch (err) {
          showToast(`Could not open "${item.fileName}": ${String(err)}`);
        }
      }
      if (importedCount > 1) {
        showToast(`Imported ${importedCount} documents`);
      }
    } finally {
      setImporting(false);
      setDragActive(false);
    }
  };

  const handleFiles = async (files: FileList | null) => {
    setDragActive(false);
    if (!files || files.length === 0) return;
    const payloads: ImportedPdfPayload[] = [];
    const maxAllowed = isTauriRuntime() ? MAX_DISK_PDF_BYTES : MAX_IMPORT_PDF_BYTES;
    let skipped = 0;
    let oversizedName: string | null = null;
    for (const file of Array.from(files)) {
      const lowerName = file.name.toLowerCase();
      const isSupported =
        lowerName.endsWith('.pdf') ||
        lowerName.endsWith('.epub') ||
        file.type === 'application/pdf' ||
        file.type === 'application/epub+zip';
      if (!isSupported) {
        skipped++;
        continue;
      }
      if (file.size > maxAllowed) {
        oversizedName = file.name;
        continue;
      }
      if (file.size > STREAM_INGEST_THRESHOLD_BYTES && (isTauriRuntime() || hasOpfsSupport())) {
        try {
          if (isTauriRuntime()) {
            const ingested = await streamBlobToDiskStore(file, file.size);
            payloads.push({
              kind: 'disk',
              fileName: file.name,
              docHash: ingested.docHash,
              byteLength: ingested.byteLength,
            });
          } else {
            const docHash = await computeStreamFingerprint(file);
            await writeBlobToOpfs(docHash, file);
            payloads.push({
              kind: 'disk',
              fileName: file.name,
              docHash,
              byteLength: file.size,
            });
          }
        } catch (err) {
          payloads.push({
            kind: 'error',
            fileName: file.name,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      const buf = await file.arrayBuffer();
      payloads.push({ kind: 'memory', fileName: file.name, bytes: new Uint8Array(buf) });
    }
    if (oversizedName) {
      showToast(
        `"${oversizedName}" exceeds the ${Math.round(maxAllowed / (1024 * 1024))} MB safety limit`
      );
    }
    if (payloads.length === 0 && skipped > 0 && !oversizedName) {
      showToast('Only PDF (.pdf) and EPUB (.epub) files can be imported onto your desk');
      return;
    }
    await importPayloads(payloads);
  };

  const handleOpenPdfClick = async () => {
    const picked = await pickPdfFiles(fileInputRef.current, {
      copyToStore: preferences.copyImportedPdfs,
    });
    if (picked && picked.length > 0) {
      await importPayloads(picked);
    }
  };

  const openPickerRef = useRef<() => void>(() => {});
  openPickerRef.current = () => {
    void handleOpenPdfClick();
  };
  useEffect(() => {
    const onOpenPicker = () => openPickerRef.current();
    window.addEventListener('folio://open-file-picker', onOpenPicker);
    return () => window.removeEventListener('folio://open-file-picker', onOpenPicker);
  }, []);

  const commitNewCollection = () => {
    const trimmed = newColName.trim();
    if (trimmed) {
      addCollection(trimmed);
      showToast(`Created collection "${trimmed}"`);
    }
    setNewColName('');
    setCreatingCol(false);
  };

  const commitRenameCollection = () => {
    if (renamingCol && renameValue.trim()) {
      renameCollection(renamingCol, renameValue.trim());
      showToast(`Renamed to "${renameValue.trim()}"`);
    }
    setRenamingCol(null);
    setRenameValue('');
  };

  return (
    <div
      className="h-full w-full flex flex-col overflow-hidden select-none"
      style={{ backgroundColor: 'var(--bg-desk)', color: 'var(--text-ink)' }}
      onClick={() => {
        setColMenu(null);
        setDocMenu(null);
      }}
      onDragOver={(e) => {
        if (draggingDocHash || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragActive(false);
      }}
      onDrop={(e) => {
        if (draggingDocHash) {
          setDraggingDocHash(null);
          setDragOverDocHash(null);
          setDragOverCol(null);
          return;
        }
        if (!e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        void handleFiles(e.dataTransfer.files);
      }}
    >
      {/* Drag-and-drop overlay */}
      {dragActive && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center pointer-events-none"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--bg-desk) 92%, transparent)',
          }}
        >
          <div
            className="px-8 py-6 border border-dashed flex flex-col items-center gap-2 folio-radius-ui"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--accent)',
              boxShadow: 'var(--shadow-float)',
            }}
          >
            <FileUp size={26} style={{ color: 'var(--accent)' }} />
            <p className="text-sm font-medium">Drop PDF or EPUB onto your desk</p>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              Original file stays untouched · Notes saved alongside
            </p>
          </div>
        </div>
      )}

      {/* Header Aligned With Shelf Content Rail */}
      <header
        {...dragProps}
        className="w-full shrink-0 border-b"
        style={{
          borderColor: 'var(--divider-hairline)',
          paddingTop: 'var(--safe-top)',
        }}
      >
        <div
          {...dragProps}
          className="w-full max-w-6xl mx-auto px-5 sm:px-10 min-h-13 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2.5" {...dragProps}>
            <div
              className="w-7 h-7 flex items-center justify-center folio-radius-control"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                color: 'var(--accent)',
              }}
            >
              <BookOpen size={15} strokeWidth={2} />
            </div>
            <h1
              className="folio-font-reading text-[19px] font-semibold tracking-tight leading-none"
              {...dragProps}
            >
              Folio
            </h1>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => openSearch(true)}
              className="folio-tactile-btn folio-hover h-8 px-3 sm:min-w-[190px] flex items-center justify-between gap-2 text-xs folio-radius-pill cursor-pointer"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--bg-surface) 84%, transparent)',
                color: 'var(--text-muted)',
              }}
              title="Search across all lectures and books (/ or Ctrl+Shift+F)"
            >
              <span className="flex items-center gap-2">
                <Search size={13.5} />
                <span className="hidden sm:inline">Search library…</span>
              </span>
              <kbd
                className="hidden md:inline text-[11px] font-mono px-1.5 py-0.2 folio-radius-control"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--bg-desk) 88%, transparent)',
                  color: 'var(--text-ink)',
                }}
              >
                /
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => setComfortOpen(!comfortOpen)}
              className="folio-tactile-btn folio-hover h-8 w-8 flex items-center justify-center text-xs font-semibold folio-radius-pill cursor-pointer"
              style={{
                backgroundColor: comfortOpen
                  ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                  : 'transparent',
                color: comfortOpen ? 'var(--accent)' : 'var(--text-muted)',
              }}
              title="Paper Look & Comfort"
              aria-label="Paper Look and Comfort"
              aria-pressed={comfortOpen}
            >
              Aa
            </button>

            <button
              type="button"
              onClick={() => setScreen('settings')}
              className="folio-tactile-btn folio-hover h-8 w-8 flex items-center justify-center folio-radius-pill cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
              title="Settings (Ctrl+,)"
              aria-label="Settings"
            >
              <Settings size={15} />
            </button>

            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.epub,application/pdf,application/epub+zip"
              multiple
              className="hidden"
              onChange={(e) => void handleFiles(e.target.files)}
            />
            <button
              type="button"
              onClick={() => void handleOpenPdfClick()}
              disabled={importing}
              className="folio-tactile-btn h-8 px-3.5 ml-1 flex items-center gap-1.5 text-xs font-semibold folio-radius-pill cursor-pointer hover:opacity-90"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--on-accent)',
              }}
            >
              <Plus size={14} strokeWidth={2.2} />
              <span>{importing ? 'Opening…' : 'Open'}</span>
            </button>

            <WindowControls />
          </div>
        </div>
      </header>

      {/* Main Desk Surface */}
      <main className="flex-1 overflow-y-auto">
        <div className="w-full max-w-6xl mx-auto px-5 sm:px-10 pt-5 pb-16">
          {/* Unified Minimalist Shelf Filter Row (Collections + Count in one calm line) */}
          <div className="flex items-center justify-between gap-4 mb-8">
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
              {allTabs.map((col) => {
                const active = activeCollection === col;
                const isAll = col === 'All';

                if (renamingCol === col) {
                  return (
                    <form
                      key={col}
                      onSubmit={(e) => {
                        e.preventDefault();
                        commitRenameCollection();
                      }}
                      className="shrink-0"
                    >
                      <input
                        autoFocus
                        type="text"
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onBlur={commitRenameCollection}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            setRenamingCol(null);
                            setRenameValue('');
                          }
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
                      setDragOverCol(col);
                    }}
                    onDragLeave={() => {
                      if (dragOverCol === col) setDragOverCol(null);
                    }}
                    onDrop={(e) => {
                      if (!draggingDocHash) return;
                      e.preventDefault();
                      e.stopPropagation();
                      const targetCol = isAll ? '' : col;
                      moveDocumentToCollection(draggingDocHash, targetCol);
                      showToast(isAll ? 'Moved to All (Unassigned)' : `Moved to "${col}"`);
                      setDraggingDocHash(null);
                      setDragOverDocHash(null);
                      setDragOverCol(null);
                    }}
                    onContextMenu={(e) => {
                      if (isAll) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setDocMenu(null);
                      setColMenu({ name: col, x: e.clientX, y: e.clientY });
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveCollection(col)}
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
                          const prevCols = [...collections];
                          const prevDocs = library.filter((d) => d.collection === col).map((d) => d.docHash);
                          deleteCollection(col);
                          showToast(`Removed "${col}" tab (PDFs kept in All)`, {
                            label: 'Undo',
                            onClick: () => {
                              useFolioStore.getState().setCollections(prevCols);
                              for (const h of prevDocs) {
                                useFolioStore.getState().moveDocumentToCollection(h, col);
                              }
                            },
                          });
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

              {/* Subtle '+' inline collection creator */}
              {creatingCol ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    commitNewCollection();
                  }}
                  className="shrink-0"
                >
                  <input
                    autoFocus
                    type="text"
                    placeholder="Collection…"
                    value={newColName}
                    onChange={(e) => setNewColName(e.target.value)}
                    onBlur={commitNewCollection}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setNewColName('');
                        setCreatingCol(false);
                      }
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
                  onClick={() => setCreatingCol(true)}
                  className="folio-tactile-btn folio-hover h-8 w-8 flex items-center justify-center folio-radius-pill cursor-pointer shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                  title="New collection"
                  aria-label="Add collection"
                >
                  <Plus size={14} />
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span
                className="hidden sm:inline text-xs tabular-nums"
                style={{ color: 'var(--text-muted)' }}
              >
                {filteredDocs.length} {filteredDocs.length === 1 ? 'document' : 'documents'}
              </span>

              <select
                aria-label="Sort documents"
                value={sortBy}
                onChange={(e) =>
                  setSortBy(e.target.value as 'manual' | 'recent' | 'title' | 'progress')
                }
                className="hidden sm:block h-7 px-2 text-xs folio-radius-control border-0 outline-none cursor-pointer"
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
                className="hidden sm:flex items-center p-0.5 folio-radius-control"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--bg-surface) 80%, transparent)',
                }}
              >
                <button
                  type="button"
                  aria-label="Grid view"
                  aria-pressed={viewMode === 'grid'}
                  onClick={() => setViewMode('grid')}
                  className="h-6 w-6 flex items-center justify-center folio-radius-control cursor-pointer"
                  style={{
                    backgroundColor: viewMode === 'grid' ? 'var(--bg-paper)' : 'transparent',
                    color: viewMode === 'grid' ? 'var(--text-ink)' : 'var(--text-muted)',
                  }}
                >
                  <LayoutGrid size={13} />
                </button>
                <button
                  type="button"
                  aria-label="List view"
                  aria-pressed={viewMode === 'list'}
                  onClick={() => setViewMode('list')}
                  className="h-6 w-6 flex items-center justify-center folio-radius-control cursor-pointer"
                  style={{
                    backgroundColor: viewMode === 'list' ? 'var(--bg-paper)' : 'transparent',
                    color: viewMode === 'list' ? 'var(--text-ink)' : 'var(--text-muted)',
                  }}
                >
                  <List size={13} />
                </button>
              </div>
            </div>
          </div>

          {/* Shelf Grid */}
          <section>
            {filteredDocs.length === 0 ? (
              <div
                className="py-20 px-6 flex flex-col items-center text-center gap-3 rounded-2xl"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--bg-surface) 55%, transparent)',
                }}
              >
                <FolderOpen size={22} strokeWidth={1.6} style={{ color: 'var(--text-muted)' }} />
                <p className="text-sm font-medium">
                  {activeCollection === 'All'
                    ? 'Your desk is clear'
                    : `Nothing in "${activeCollection}" yet`}
                </p>
                <p className="text-xs max-w-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  Drop a PDF or EPUB anywhere on the desk, or open one from your files.
                </p>
                <button
                  type="button"
                  onClick={() => void handleOpenPdfClick()}
                  className="folio-tactile-btn mt-2 px-4 h-8 text-xs font-medium folio-radius-pill cursor-pointer hover:opacity-90"
                  style={{
                    backgroundColor: 'var(--accent)',
                    color: 'var(--on-accent)',
                  }}
                >
                  Open Book or PDF
                </button>
              </div>
            ) : viewMode === 'list' ? (
              <div className="divide-y" style={{ borderColor: 'var(--divider-hairline)' }}>
                {filteredDocs.map((doc) => {
                  const pct = Math.round(doc.progress * 100);
                  return (
                    <div
                      key={doc.docHash}
                      onClick={() => void openDocument(doc.docHash)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void openDocument(doc.docHash);
                        }
                      }}
                      className="folio-hover px-3 py-2.5 flex items-center justify-between gap-4 cursor-pointer folio-radius-ui transition-colors"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-10 flex items-center justify-center shrink-0 overflow-hidden folio-radius-paper" style={{ backgroundColor: 'var(--bg-paper)' }}>
                          {doc.thumbnailDataUrl ? (
                            <img
                              src={doc.thumbnailDataUrl}
                              alt=""
                              className="max-w-full max-h-full object-contain"
                              style={{ filter: thumbFilter }}
                            />
                          ) : (
                            <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                              {doc.format === 'epub' ? 'EPUB' : 'PDF'}
                            </span>
                          )}
                        </div>
                        <div className="min-w-0">
                          <p className="text-[14px] font-medium truncate">{doc.title}</p>
                          <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                            {doc.collection || 'All'}
                            {doc.quarantined ? ' · Quarantine review required' : ` · ${doc.pageCount} pages`}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-4 shrink-0 text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                        <span>{pct > 0 ? `${pct}%` : 'Unread'}</span>
                        <span className="hidden sm:inline w-16 text-right">{formatRelativeTime(doc.lastOpenedAt)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-x-7 gap-y-10 items-end">
                {filteredDocs.map((doc) => {
                  const pct = Math.round(doc.progress * 100);
                  const isDragging = draggingDocHash === doc.docHash;
                  const isDropTarget =
                    dragOverDocHash === doc.docHash && draggingDocHash !== doc.docHash;
                  return (
                    <div
                      key={doc.docHash}
                      data-desk-card={doc.docHash}
                      draggable
                      onDragStart={(e) => {
                        setDraggingDocHash(doc.docHash);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', doc.docHash);
                      }}
                      onDragEnd={() => {
                        setDraggingDocHash(null);
                        setDragOverDocHash(null);
                        setDragOverCol(null);
                      }}
                      onDragOver={(e) => {
                        if (!draggingDocHash || draggingDocHash === doc.docHash) return;
                        e.preventDefault();
                        e.stopPropagation();
                        e.dataTransfer.dropEffect = 'move';
                        setDragOverDocHash(doc.docHash);
                      }}
                      onDragLeave={() => {
                        if (dragOverDocHash === doc.docHash) setDragOverDocHash(null);
                      }}
                      onDrop={(e) => {
                        if (!draggingDocHash || draggingDocHash === doc.docHash) return;
                        e.preventDefault();
                        e.stopPropagation();
                        reorderLibraryDoc(draggingDocHash, doc.docHash);
                        setDraggingDocHash(null);
                        setDragOverDocHash(null);
                        setDragOverCol(null);
                      }}
                      className={`group flex flex-col transition-all ${
                        isDragging ? 'opacity-45 scale-[0.98]' : ''
                      } ${
                        isDropTarget
                          ? 'ring-2 ring-[var(--accent)] ring-offset-2 folio-radius-paper'
                          : ''
                      }`}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setColMenu(null);
                        setDocMenu({
                          docHash: doc.docHash,
                          x: e.clientX,
                          y: e.clientY,
                        });
                      }}
                    >
                      {/* Aspect-Aware Paper Cover Thumbnail with Dark-Mode Dimming */}
                      <div
                        onClick={() => void openDocument(doc.docHash)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            void openDocument(doc.docHash);
                          }
                        }}
                        className={`relative w-full ${
                          doc.aspectRatio > 1.15 ? 'aspect-[4/3]' : 'aspect-[3/4]'
                        } flex items-center justify-center transition-transform duration-150 group-hover:-translate-y-0.5 folio-radius-paper cursor-pointer overflow-hidden`}
                        style={{
                          backgroundColor: doc.thumbnailDataUrl ? 'transparent' : 'var(--bg-paper)',
                          boxShadow: 'var(--shadow-cover)',
                        }}
                      >
                        <div className="relative w-full h-full flex items-center justify-center">
                          {doc.thumbnailDataUrl ? (
                            <img
                              src={doc.thumbnailDataUrl}
                              alt={doc.title}
                              draggable={false}
                              className="w-full h-full object-contain folio-radius-paper"
                              style={{ filter: thumbFilter }}
                            />
                          ) : doc.format === 'epub' ? (
                            <div
                              className="w-full h-full flex flex-col justify-between p-4 pl-5 text-left relative folio-radius-paper"
                              style={{
                                backgroundColor: 'color-mix(in srgb, var(--bg-surface) 88%, var(--accent) 12%)',
                                border: '1px solid var(--border-subtle)',
                              }}
                            >
                              <div
                                aria-hidden="true"
                                className="absolute left-2.5 top-0 bottom-0 w-[1px]"
                                style={{ backgroundColor: 'var(--divider-hairline)' }}
                              />
                              <span
                                className="text-[9.5px] font-medium uppercase tracking-[0.14em]"
                                style={{ color: 'var(--accent)' }}
                              >
                                EPUB
                              </span>
                              <div className="min-w-0">
                                <p
                                  className="text-[13px] font-medium leading-snug line-clamp-4"
                                  style={{
                                    color: 'var(--text-ink)',
                                    fontFamily: "'Literata', Georgia, serif",
                                  }}
                                >
                                  {doc.title}
                                </p>
                                {doc.author && (
                                  <p
                                    className="mt-1.5 text-[10.5px] truncate"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    {doc.author}
                                  </p>
                                )}
                              </div>
                              <div
                                className="w-8 h-[1.5px] rounded-full opacity-50"
                                style={{ backgroundColor: 'var(--accent)' }}
                              />
                            </div>
                          ) : (
                            <span
                              className="text-xs"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              PDF
                            </span>
                          )}

                          {opticalStyle.tintOverlay && (
                            <div
                              className="pointer-events-none absolute inset-0"
                              style={{
                                backgroundColor: opticalStyle.tintOverlay,
                                opacity: 0.45,
                              }}
                            />
                          )}
                        </div>

                        {/* Subtle '...' Action Trigger (hover, keyboard focus, and coarse touch) */}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setColMenu(null);
                            const r = e.currentTarget.getBoundingClientRect();
                            setDocMenu({
                              docHash: doc.docHash,
                              x: r.right,
                              y: r.bottom + 4,
                            });
                          }}
                          className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity absolute top-2 right-2 w-6 h-6 flex items-center justify-center rounded-full cursor-pointer"
                          style={{
                            backgroundColor:
                              'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
                            color: 'var(--text-ink)',
                            boxShadow: '0 1px 4px rgba(0,0,0,0.08)',
                          }}
                          title="Document actions"
                          aria-label={`Actions for ${doc.title}`}
                        >
                          <MoreHorizontal size={13} />
                        </button>
                      </div>

                      {/* Whisper-Thin Theme-Harmonious Reading Progress Line */}
                      <div
                        className="w-full h-[1.5px] mt-2.5 overflow-hidden rounded-full"
                        style={{
                          backgroundColor:
                            pct > 0
                              ? 'color-mix(in srgb, var(--border-subtle) 45%, transparent)'
                              : 'transparent',
                        }}
                      >
                        {pct > 0 && (
                          <div
                            className="h-full transition-all rounded-full"
                            style={{
                              width: `${Math.max(4, pct)}%`,
                              backgroundColor: 'var(--accent)',
                            }}
                          />
                        )}
                      </div>

                      {/* Title & Quiet Single-Line Meta */}
                      <button
                        type="button"
                        onClick={() => void openDocument(doc.docHash)}
                        className="mt-2 text-left cursor-pointer"
                      >
                        <p className="folio-font-reading text-[13.5px] font-medium leading-snug line-clamp-2">
                          {doc.title}
                        </p>
                        <p
                          className="mt-0.5 text-xs tabular-nums truncate"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {doc.format === 'epub' && doc.author ? `${doc.author} · ` : ''}
                          {pct > 0 ? `${pct}% · ` : ''}
                          {formatRelativeTime(doc.lastOpenedAt)}
                        </p>
                      </button>
                    </div>
                  );
                })}

                {filteredDocs.length <= 3 && (
                  <div className="flex flex-col">
                    <button
                      type="button"
                      onClick={() => void handleOpenPdfClick()}
                      className="folio-hover w-full aspect-[3/4] flex flex-col items-center justify-center gap-2 p-4 border border-dashed folio-radius-paper cursor-pointer transition-colors"
                      style={{
                        borderColor: 'color-mix(in srgb, var(--text-muted) 35%, transparent)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <FileUp size={20} strokeWidth={1.6} />
                      <span className="text-xs font-medium text-center">
                        Drop or Open PDF / EPUB
                      </span>
                    </button>
                    {/* Match shelf progress + title + meta footer height so cover bottoms align */}
                    <div aria-hidden="true" className="h-[1.5px] mt-2.5" />
                    <div aria-hidden="true" className="mt-2 h-[54px]" />
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </main>

      {/* Collection Tab Context Menu (Rename / Delete) */}
      {colMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-40 py-1 border folio-radius-ui"
          style={{
            left: Math.min(colMenu.x, window.innerWidth - 170),
            top: Math.min(colMenu.y, window.innerHeight - 100),
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          <button
            type="button"
            onClick={() => {
              setRenamingCol(colMenu.name);
              setRenameValue(colMenu.name);
              setColMenu(null);
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
          >
            <Pencil size={12} />
            <span>Rename</span>
          </button>
          <button
            type="button"
            onClick={() => {
              deleteCollection(colMenu.name);
              showToast(`Removed "${colMenu.name}" tab (PDFs kept in All)`);
              setColMenu(null);
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
            style={{ color: 'var(--ink-correct)' }}
          >
            <Trash2 size={12} />
            <span>Delete</span>
          </button>
        </div>
      )}

      {/* Document Cover Context / '...' Menu (Move to Collection / Remove) */}
      {docMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-48 py-1.5 border folio-radius-ui"
          style={{
            left: Math.min(docMenu.x, window.innerWidth - 205),
            top: Math.min(docMenu.y, window.innerHeight - 220),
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
            onClick={() => {
              moveDocumentToCollection(docMenu.docHash, '');
              setDocMenu(null);
              showToast('Moved to All (Unassigned)');
            }}
            className="w-full px-3 py-1.5 text-left text-xs folio-hover cursor-pointer"
          >
            Unassigned (All only)
          </button>

          {collections.map((col) => (
            <button
              key={col}
              type="button"
              onClick={() => {
                moveDocumentToCollection(docMenu.docHash, col);
                setDocMenu(null);
                showToast(`Moved to "${col}"`);
              }}
              className="w-full px-3 py-1.5 text-left text-xs folio-hover truncate cursor-pointer"
            >
              {col}
            </button>
          ))}

          <div
            className="my-1 border-t"
            style={{ borderColor: 'var(--divider-hairline)' }}
          />

          {filteredDocs.length > 1 && (() => {
            const curIdx = filteredDocs.findIndex((d) => d.docHash === docMenu.docHash);
            const prevDoc = curIdx > 0 ? filteredDocs[curIdx - 1] : null;
            const nextDoc =
              curIdx >= 0 && curIdx < filteredDocs.length - 1 ? filteredDocs[curIdx + 1] : null;
            return (
              <>
                {prevDoc && (
                  <button
                    type="button"
                    onClick={() => {
                      reorderLibraryDoc(docMenu.docHash, prevDoc.docHash);
                      setDocMenu(null);
                    }}
                    className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
                  >
                    <ArrowLeft size={12} />
                    <span>Move Earlier</span>
                  </button>
                )}
                {nextDoc && (
                  <button
                    type="button"
                    onClick={() => {
                      reorderLibraryDoc(docMenu.docHash, nextDoc.docHash);
                      setDocMenu(null);
                    }}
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
            onClick={() => {
              void removeLibraryDoc(docMenu.docHash);
              setDocMenu(null);
              showToast('Removed from desk');
            }}
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 folio-hover cursor-pointer"
            style={{ color: 'var(--ink-correct)' }}
          >
            <Trash2 size={12} />
            <span>Remove from Desk</span>
          </button>
        </div>
      )}
    </div>
  );
};
