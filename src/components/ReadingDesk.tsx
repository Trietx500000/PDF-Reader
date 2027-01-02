import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, FileUp, Plus } from 'lucide-react';
import { computePageFilterStyle, getThumbnailFilterStyle } from '@/lib/themes';
import {
  MAX_DISK_PDF_BYTES,
  pickPdfFiles,
  STREAM_INGEST_THRESHOLD_BYTES,
  streamBlobToDiskStore,
  type ImportedPdfPayload,
} from '@/lib/fileBridge';
import { isTauriRuntime } from '@/lib/storage';
import { computeStreamFingerprint } from '@/lib/fingerprint';
import { hasOpfsSupport, writeBlobToOpfs } from '@/lib/opfsStore';
import { importPdfPayload, MAX_IMPORT_PDF_BYTES } from '@/lib/samplePdfs';
import { useFolioStore } from '@/store/useFolioStore';
import { DeskHeader } from '@/components/desk/DeskHeader';
import {
  CollectionTabsBar,
  type DeskSortBy,
  type DeskViewMode,
} from '@/components/desk/CollectionTabsBar';
import { DocumentShelf } from '@/components/desk/DocumentShelf';
import { DeskContextMenus } from '@/components/desk/DeskContextMenus';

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

  const [creatingCol, setCreatingCol] = useState(false);
  const [newColName, setNewColName] = useState('');
  const [renamingCol, setRenamingCol] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const [colMenu, setColMenu] = useState<{ name: string; x: number; y: number } | null>(
    null
  );
  const [docMenu, setDocMenu] = useState<{
    docHash: string;
    x: number;
    y: number;
  } | null>(null);
  const [viewMode, setViewMode] = useState<DeskViewMode>('grid');
  const [sortBy, setSortBy] = useState<DeskSortBy>('manual');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const opticalStyle = useMemo(() => computePageFilterStyle(preferences), [preferences]);
  const thumbFilter = useMemo(
    () => getThumbnailFilterStyle(preferences.themeId),
    [preferences.themeId]
  );

  const allTabs = useMemo(() => ['All', ...collections], [collections]);

  const mostRecentDoc = useMemo(() => {
    if (library.length === 0) return null;
    let best = library[0];
    for (let i = 1; i < library.length; i++) {
      if (library[i].lastOpenedAt > best.lastOpenedAt) best = library[i];
    }
    return best;
  }, [library]);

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
      const isEpub =
        lowerName.endsWith('.epub') || file.type === 'application/epub+zip';
      const isSupported =
        lowerName.endsWith('.pdf') ||
        isEpub ||
        file.type === 'application/pdf';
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
            await writeBlobToOpfs(docHash, file, isEpub ? 'epub' : 'pdf');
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

  const handleDeleteCollectionWithUndo = (col: string) => {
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

      <DeskHeader
        importing={importing}
        comfortOpen={comfortOpen}
        fileInputRef={fileInputRef}
        onOpenSearch={() => openSearch(true)}
        onToggleComfort={() => setComfortOpen(!comfortOpen)}
        onOpenSettings={() => setScreen('settings')}
        onOpenPicker={() => void handleOpenPdfClick()}
        onFilesSelected={(files) => void handleFiles(files)}
      />

      <main className="flex-1 overflow-y-auto">
        <div
          className="w-full max-w-6xl mx-auto px-4 sm:px-10 pt-4 sm:pt-5"
          style={{ paddingBottom: 'calc(5.5rem + var(--safe-bottom))' }}
        >
          {/* Mobile "Continue Reading" Hero Card (ReadEra / Play Books / Kindle pattern) */}
          {mostRecentDoc && activeCollection === 'All' && (
            <section
              aria-label="Continue reading"
              className="md:hidden mb-5"
            >
              <button
                type="button"
                onClick={() => void openDocument(mostRecentDoc.docHash)}
                className="folio-tactile-btn w-full p-3 flex items-center gap-3.5 text-left border folio-radius-control cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--divider-hairline)',
                  boxShadow: 'var(--shadow-paper)',
                }}
              >
                <div
                  className="w-16 h-[76px] p-1 shrink-0 overflow-hidden flex items-center justify-center folio-radius-paper border"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--divider-hairline)',
                    boxShadow: 'var(--shadow-cover)',
                  }}
                >
                  {mostRecentDoc.thumbnailDataUrl ? (
                    <img
                      src={mostRecentDoc.thumbnailDataUrl}
                      alt=""
                      className="max-w-full max-h-full object-contain"
                      style={{ filter: thumbFilter }}
                    />
                  ) : (
                    <BookOpen size={18} style={{ color: 'var(--accent)' }} />
                  )}
                </div>

                <div className="flex-1 min-w-0">
                  <p
                    className="text-[11px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--accent)' }}
                  >
                    Continue Reading
                  </p>
                  <p className="folio-font-reading text-[15px] font-semibold leading-snug line-clamp-2 mt-0.5">
                    {mostRecentDoc.title}
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <div
                      className="flex-1 h-1.5 rounded-full overflow-hidden"
                      style={{
                        backgroundColor:
                          'color-mix(in srgb, var(--border-subtle) 65%, transparent)',
                      }}
                    >
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.max(4, Math.round(mostRecentDoc.progress * 100))}%`,
                          backgroundColor: 'var(--accent)',
                        }}
                      />
                    </div>
                    <span
                      className="text-[11px] font-medium tabular-nums shrink-0"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {mostRecentDoc.format === 'epub' ? 'Ch. ' : 'p. '}
                      {mostRecentDoc.currentPage}/{mostRecentDoc.pageCount}
                    </span>
                  </div>
                </div>
              </button>
            </section>
          )}

          <CollectionTabsBar
            allTabs={allTabs}
            activeCollection={activeCollection}
            filteredCount={filteredDocs.length}
            draggingDocHash={draggingDocHash}
            dragOverCol={dragOverCol}
            creatingCol={creatingCol}
            newColName={newColName}
            renamingCol={renamingCol}
            renameValue={renameValue}
            sortBy={sortBy}
            viewMode={viewMode}
            onSelectCollection={setActiveCollection}
            onChangeRenameValue={setRenameValue}
            onCommitRename={commitRenameCollection}
            onCancelRename={() => {
              setRenamingCol(null);
              setRenameValue('');
            }}
            onDragOverCol={setDragOverCol}
            onDragLeaveCol={(col) => {
              if (dragOverCol === col) setDragOverCol(null);
            }}
            onDropOnCol={(col, isAll) => {
              if (!draggingDocHash) return;
              moveDocumentToCollection(draggingDocHash, isAll ? '' : col);
              showToast(isAll ? 'Moved to All (Unassigned)' : `Moved to "${col}"`);
              setDraggingDocHash(null);
              setDragOverDocHash(null);
              setDragOverCol(null);
            }}
            onOpenColMenu={(col, x, y) => {
              setDocMenu(null);
              setColMenu({ name: col, x, y });
            }}
            onDeleteCollection={handleDeleteCollectionWithUndo}
            onStartCreatingCol={() => setCreatingCol(true)}
            onChangeNewColName={setNewColName}
            onCommitNewCol={commitNewCollection}
            onCancelCreateCol={() => {
              setNewColName('');
              setCreatingCol(false);
            }}
            onChangeSortBy={setSortBy}
            onChangeViewMode={setViewMode}
          />

          <DocumentShelf
            filteredDocs={filteredDocs}
            activeCollection={activeCollection}
            viewMode={viewMode}
            draggingDocHash={draggingDocHash}
            dragOverDocHash={dragOverDocHash}
            opticalStyle={opticalStyle}
            thumbFilter={thumbFilter}
            onOpenDocument={(docHash) => void openDocument(docHash)}
            onOpenPicker={() => void handleOpenPdfClick()}
            onDragStartDoc={setDraggingDocHash}
            onDragEndDoc={() => {
              setDraggingDocHash(null);
              setDragOverDocHash(null);
              setDragOverCol(null);
            }}
            onDragOverDoc={setDragOverDocHash}
            onDragLeaveDoc={(docHash) => {
              if (dragOverDocHash === docHash) setDragOverDocHash(null);
            }}
            onDropOnDoc={(targetDocHash) => {
              if (!draggingDocHash || draggingDocHash === targetDocHash) return;
              reorderLibraryDoc(draggingDocHash, targetDocHash);
              setDraggingDocHash(null);
              setDragOverDocHash(null);
              setDragOverCol(null);
            }}
            onOpenDocMenu={(docHash, x, y) => {
              setColMenu(null);
              setDocMenu({ docHash, x, y });
            }}
          />
        </div>
      </main>

      {/* Thumb-reachable Android Floating Action Button to open PDFs / EPUBs */}
      <button
        type="button"
        onClick={() => void handleOpenPdfClick()}
        disabled={importing}
        aria-label={importing ? 'Opening document' : 'Open PDF or EPUB'}
        className="sm:hidden folio-tactile-btn fixed right-4 z-30 h-13 px-5 flex items-center gap-2 text-sm font-semibold rounded-full folio-tray-shadow cursor-pointer active:scale-95 transition-transform"
        style={{
          bottom: 'calc(18px + var(--safe-bottom))',
          backgroundColor: 'var(--accent)',
          color: 'var(--on-accent)',
        }}
      >
        <Plus size={19} strokeWidth={2.4} />
        <span>{importing ? 'Opening…' : 'Open'}</span>
      </button>

      <DeskContextMenus
        colMenu={colMenu}
        docMenu={docMenu}
        collections={collections}
        filteredDocs={filteredDocs}
        onRenameCol={(name) => {
          setRenamingCol(name);
          setRenameValue(name);
          setColMenu(null);
        }}
        onDeleteCol={(name) => {
          handleDeleteCollectionWithUndo(name);
          setColMenu(null);
        }}
        onMoveDocToCol={(docHash, col) => {
          moveDocumentToCollection(docHash, col);
          setDocMenu(null);
          showToast(col ? `Moved to "${col}"` : 'Moved to All (Unassigned)');
        }}
        onReorderDoc={(dragHash, targetHash) => {
          reorderLibraryDoc(dragHash, targetHash);
          setDocMenu(null);
        }}
        onRemoveDoc={(docHash) => {
          void removeLibraryDoc(docHash);
          setDocMenu(null);
          showToast('Removed from desk');
        }}
      />
    </div>
  );
};
