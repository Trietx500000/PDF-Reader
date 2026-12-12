import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  FileUp,
  FolderInput,
  FolderOpen,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { computePageFilterStyle } from '@/lib/themes';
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

  const fileInputRef = useRef<HTMLInputElement>(null);
  const { isDesktopTauri } = usePlatform();
  const dragProps = isDesktopTauri ? { 'data-tauri-drag-region': true } : {};
  const opticalStyle = useMemo(() => computePageFilterStyle(preferences), [preferences]);

  const allTabs = useMemo(() => ['All', ...collections], [collections]);

  const filteredDocs = useMemo(() => {
    if (activeCollection === 'All') return library;
    return library.filter((d) => d.collection === activeCollection);
  }, [library, activeCollection]);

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
        showToast(`Imported ${importedCount} PDF documents`);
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
      if (
        !file.name.toLowerCase().endsWith('.pdf') &&
        file.type !== 'application/pdf'
      ) {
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
      showToast('Only PDF files (.pdf) can be imported onto your desk');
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
            backgroundColor: 'color-mix(in srgb, var(--bg-desk) 82%, transparent)',
            backdropFilter: 'blur(3px)',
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
            <p className="text-sm font-medium">Drop PDF onto your desk</p>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              Original file stays untouched · Notes saved alongside
            </p>
          </div>
        </div>
      )}

      {/* Seamless Integrated Top Header */}
      <header
        {...dragProps}
        className="w-full shrink-0 min-h-11 px-4 sm:px-8 border-b flex items-center justify-between gap-3"
        style={{
          backgroundColor: 'var(--bg-chrome)',
          borderColor: 'var(--divider-hairline)',
          paddingTop: 'var(--safe-top)',
          minHeight: 'calc(44px + var(--safe-top))',
        }}
      >
        <div className="flex items-center gap-2.5" {...dragProps}>
          <div
            className="w-6 h-6 flex items-center justify-center folio-radius-ui"
            style={{
              backgroundColor: 'var(--accent)',
              color: '#FCFBF8',
            }}
          >
            <BookOpen size={13} strokeWidth={2} />
          </div>
          <h1
            className="text-sm font-semibold tracking-tight leading-none"
            {...dragProps}
          >
            Folio
          </h1>
        </div>

        {/* Quiet Header Actions + Native Window Controls */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => openSearch(true)}
            className="h-7 px-2.5 flex items-center gap-1.5 text-xs border transition-colors folio-radius-ui cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
            title="Search across all lectures and books (Ctrl+Shift+F)"
          >
            <Search size={13} />
            <span className="hidden sm:inline">Search lectures…</span>
            <kbd
              className="hidden md:inline text-[10px] px-1 border folio-radius-ui tabular-nums"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              /
            </kbd>
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            multiple
            className="hidden"
            onChange={(e) => void handleFiles(e.target.files)}
          />
          <button
            type="button"
            onClick={() => void handleOpenPdfClick()}
            disabled={importing}
            className="h-7 px-2.5 flex items-center gap-1 text-xs font-medium border folio-radius-ui transition-colors hover:bg-black/5 cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-chrome)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            <Plus size={13} />
            <span>{importing ? 'Opening…' : 'Open PDF'}</span>
          </button>

          <button
            type="button"
            onClick={() => setComfortOpen(!comfortOpen)}
            className="h-7 px-2 text-xs font-medium folio-radius-ui hover:bg-black/5 cursor-pointer"
            style={{
              backgroundColor: comfortOpen ? 'var(--bg-paper)' : 'transparent',
              color: 'var(--text-ink)',
            }}
            title="Paper Look & Comfort"
          >
            Aa
          </button>

          <button
            type="button"
            onClick={() => setScreen('settings')}
            className="h-7 w-7 flex items-center justify-center folio-radius-ui hover:bg-black/5 cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
            title="Settings (Ctrl+,)"
            aria-label="Settings"
          >
            <Settings size={14} />
          </button>

          <WindowControls />
        </div>
      </header>

      {/* Main Desk Surface */}
      <main className="flex-1 overflow-y-scroll">
        <div className="w-full max-w-6xl mx-auto px-5 sm:px-10 pt-7 pb-14">
          {/* Clean Borderless Underline Course / Collection Tabs */}
          <div
            className="flex items-center gap-6 overflow-x-auto border-b mb-7"
            style={{ borderColor: 'var(--divider-hairline)' }}
          >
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
                    className="pb-2 shrink-0"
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
                      className="h-6 px-1.5 text-xs border folio-radius-ui outline-none w-32"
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
                  className={`group relative flex items-center gap-1 pb-2.5 shrink-0 px-1 folio-radius-ui transition-colors ${
                    dragOverCol === col ? 'bg-black/5 ring-1 ring-[var(--accent)]' : ''
                  }`}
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
                        deleteCollection(col);
                        showToast(`Removed "${col}" tab (PDFs kept in All)`);
                      }}
                      className="opacity-0 group-hover:opacity-100 transition-opacity w-4 h-4 flex items-center justify-center rounded-full hover:bg-black/8 cursor-pointer"
                      style={{ color: 'var(--text-muted)' }}
                      title={`Delete collection "${col}"`}
                      aria-label={`Delete collection ${col}`}
                    >
                      <X size={11} />
                    </button>
                  )}

                  {active && (
                    <span
                      className="absolute bottom-0 left-0 right-0 h-[2px]"
                      style={{ backgroundColor: 'var(--accent)' }}
                    />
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
                className="pb-2 shrink-0"
              >
                <input
                  autoFocus
                  type="text"
                  placeholder="Course name…"
                  value={newColName}
                  onChange={(e) => setNewColName(e.target.value)}
                  onBlur={commitNewCollection}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setNewColName('');
                      setCreatingCol(false);
                    }
                  }}
                  className="h-6 px-2 text-xs border folio-radius-ui outline-none w-32"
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
                className="pb-2.5 flex items-center gap-1 text-xs transition-colors hover:opacity-80 cursor-pointer shrink-0"
                style={{ color: 'var(--text-muted)' }}
                title="Create new course or collection"
                aria-label="Add collection"
              >
                <Plus size={13} />
              </button>
            )}
          </div>

          {/* Hero Shelf: Pick up where you left off */}
          <section>
            <div className="flex items-baseline justify-between mb-5">
              <h2 className="text-sm font-semibold tracking-tight">
                Pick up where you left off
              </h2>
              <span className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {filteredDocs.length} {filteredDocs.length === 1 ? 'folio' : 'folios'}
              </span>
            </div>

            {filteredDocs.length === 0 ? (
              <div
                className="py-16 px-6 border border-dashed flex flex-col items-center text-center gap-3 folio-radius-ui"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                <FolderOpen size={24} style={{ color: 'var(--text-muted)' }} />
                <p className="text-sm font-medium">
                  {activeCollection === 'All'
                    ? 'Your reading desk is empty'
                    : `No documents in "${activeCollection}"`}
                </p>
                <p className="text-xs max-w-sm" style={{ color: 'var(--text-muted)' }}>
                  Drag and drop any lecture slide deck, worksheet, or book PDF anywhere onto
                  the desk to begin studying.
                </p>
                <button
                  type="button"
                  onClick={() => void handleOpenPdfClick()}
                  className="mt-1 px-3.5 h-8 text-xs font-medium border folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-chrome)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-ink)',
                  }}
                >
                  + Open PDF
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-6 sm:gap-8">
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
                      {/* Clean 3:4 Paper Cover Thumbnail with Live Paper Tint */}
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
                        className="relative w-full aspect-[3/4] flex items-center justify-center p-2.5 transition-transform duration-150 group-hover:-translate-y-0.5 folio-radius-paper cursor-pointer overflow-hidden"
                        style={{
                          backgroundColor: 'var(--bg-paper)',
                          boxShadow: 'var(--shadow-cover)',
                        }}
                      >
                        <div
                          className="relative w-full h-full flex items-center justify-center"
                          style={{ filter: opticalStyle.filter }}
                        >
                          {doc.thumbnailDataUrl ? (
                            <img
                              src={doc.thumbnailDataUrl}
                              alt={doc.title}
                              draggable={false}
                              className="max-h-full max-w-full object-contain folio-radius-paper"
                            />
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
                                mixBlendMode: opticalStyle.tintBlend,
                              }}
                            />
                          )}
                        </div>

                        {/* Subtle '...' Hover Menu Trigger */}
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
                          className="opacity-0 group-hover:opacity-100 transition-opacity absolute top-2 right-2 w-6 h-6 flex items-center justify-center folio-radius-ui cursor-pointer"
                          style={{
                            backgroundColor:
                              'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
                            color: 'var(--text-ink)',
                            border: '1px solid var(--border-subtle)',
                          }}
                          title="Document actions"
                          aria-label={`Actions for ${doc.title}`}
                        >
                          <MoreHorizontal size={13} />
                        </button>
                      </div>

                      {/* Whisper-Thin 2px Warm-Amber Reading Progress Bar */}
                      <div
                        className="w-full h-[2px] mt-3 overflow-hidden"
                        style={{
                          backgroundColor:
                            'color-mix(in srgb, var(--border-subtle) 55%, transparent)',
                        }}
                      >
                        <div
                          className="h-full transition-all"
                          style={{
                            width: `${Math.max(5, pct)}%`,
                            backgroundColor: '#D4963A',
                          }}
                        />
                      </div>

                      {/* Title & Meta */}
                      <button
                        type="button"
                        onClick={() => void openDocument(doc.docHash)}
                        className="mt-2 text-left cursor-pointer"
                      >
                        <p className="text-[13px] font-medium leading-snug line-clamp-2">
                          {doc.title}
                        </p>
                        <div
                          className="mt-1 flex items-center justify-between text-[11px] tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <span>{pct}% read</span>
                          <span>{formatRelativeTime(doc.lastOpenedAt)}</span>
                        </div>
                      </button>
                    </div>
                  );
                })}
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
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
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
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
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
            className="w-full px-3 py-1.5 text-left text-xs hover:bg-black/5 cursor-pointer"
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
              className="w-full px-3 py-1.5 text-left text-xs hover:bg-black/5 truncate cursor-pointer"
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
                    className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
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
                    className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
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
            className="w-full px-3 py-1.5 text-left text-xs flex items-center gap-2 hover:bg-black/5 cursor-pointer"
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
