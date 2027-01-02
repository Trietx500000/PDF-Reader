import type {
  AppPreferences,
  DocumentSidecar,
  FolioDocumentMeta,
  IndexedPageText,
} from '@/types/folio';
import { DEFAULT_PREFERENCES } from '@/lib/themes';
import { deleteOpfsPdf, loadOpfsPdfBytes } from '@/lib/opfsStore';
import { isTauriRuntime } from '@/lib/platform';
import {
  idbClear,
  idbDeleteMulti,
  idbGet,
  idbGetAll,
  idbSet,
  invokeTauri,
  STORE_DOCS,
  STORE_LIBRARY,
  STORE_PREFS,
  STORE_SEARCH,
  STORE_SIDECARS,
} from '@/lib/storage/idbAdapter';
import {
  ASSET_URI_PREFIX,
  dehydrateAssetRefSync,
  dehydrateMetaForDisk,
  externalizeDataUrlToAsset,
  externalizeSidecarAssets,
  hydrateAssetRef,
  hydrateMetaFromDisk,
  hydrateSidecarAssets,
  pruneUnusedBlobUrls,
  registerCachedBlobUrl,
} from '@/lib/storage/assetStore';
import {
  assembleSidecarFromSql,
  captureSidecarOverlayRefs,
  computeSidecarDelta,
  createEmptySidecar,
  hasSidecarOverlayChanges,
  normalizeSidecar,
  partitionSidecarByPage,
  type SidecarOverlayRefs,
  type SidecarViewHeader,
  type SqlPageAnnotation,
  type SqlSidecarPayload,
} from '@/lib/storage/sidecarDelta';

export {
  isTauriRuntime,
  ASSET_URI_PREFIX,
  dehydrateAssetRefSync,
  registerCachedBlobUrl,
  pruneUnusedBlobUrls,
  externalizeDataUrlToAsset,
  hydrateAssetRef,
  createEmptySidecar,
  normalizeSidecar,
  partitionSidecarByPage,
  computeSidecarDelta,
  assembleSidecarFromSql,
  captureSidecarOverlayRefs,
  hasSidecarOverlayChanges,
  type SidecarOverlayRefs,
};

export interface StorageBreakdown {
  dataDir: string;
  managedPdfsBytes: number;
  managedPdfsCount: number;
  linkedPdfsCount: number;
  notesAndAssetsBytes: number;
  searchDbBytes: number;
  ocrModelsBytes: number;
}

export interface PruneResult {
  freedBytes: number;
  removedFiles: number;
}

interface WorkspaceBootstrap {
  preferencesJson: string | null;
  collectionsJson: string | null;
  libraryDocsJson: string[];
  migrationDone: boolean;
}

// ---------- Search Index Cache Version ----------

let searchIndexVersion = 0;

export function getSearchIndexVersion(): number {
  return searchIndexVersion;
}

// ---------- Native SQLite Bootstrap & One-Time Migration ----------

const lastSavedPageSnapshots = new Map<string, Map<string, string>>();
const lastSavedOverlayRefs = new Map<string, SidecarOverlayRefs>();
let nativeBootstrapCache: WorkspaceBootstrap | null = null;
let nativeBootstrapPromise: Promise<WorkspaceBootstrap | null> | null = null;
let nativeMigrationCompleted = false;
let bootstrapGeneration = 0;

function invalidateNativeBootstrapCache(): void {
  bootstrapGeneration += 1;
  nativeBootstrapCache = null;
  nativeBootstrapPromise = null;
}

export function evictSidecarSnapshotCache(docHash: string): void {
  lastSavedPageSnapshots.delete(docHash);
  lastSavedOverlayRefs.delete(docHash);
}

async function ensureNativeStorageMigrated(): Promise<WorkspaceBootstrap | null> {
  if (!isTauriRuntime()) return null;
  if (nativeBootstrapCache) return nativeBootstrapCache;
  if (nativeBootstrapPromise) return nativeBootstrapPromise;

  const gen = bootstrapGeneration;
  nativeBootstrapPromise = (async () => {
    const boot = await invokeTauri<WorkspaceBootstrap>('load_workspace_bootstrap', {});
    if (!boot) {
      if (gen === bootstrapGeneration) nativeBootstrapPromise = null;
      return null;
    }

    if (!boot.migrationDone && typeof indexedDB !== 'undefined') {
      try {
        const [legacyPrefs, legacyCols, legacyDocs, legacySidecars] = await Promise.all([
          idbGet<Partial<AppPreferences>>(STORE_PREFS, 'user_prefs').catch(() => undefined),
          idbGet<string[]>(STORE_PREFS, 'user_collections').catch(() => undefined),
          idbGetAll<FolioDocumentMeta>(STORE_LIBRARY).catch(() => [] as FolioDocumentMeta[]),
          idbGetAll<DocumentSidecar>(STORE_SIDECARS).catch(() => [] as DocumentSidecar[]),
        ]);

        if (!boot.preferencesJson && legacyPrefs) {
          const json = JSON.stringify({ ...DEFAULT_PREFERENCES, ...legacyPrefs });
          await invokeTauri('save_kv_setting', { key: 'user_prefs', valueJson: json });
          boot.preferencesJson = json;
        }
        if (!boot.collectionsJson && Array.isArray(legacyCols)) {
          const json = JSON.stringify(legacyCols);
          await invokeTauri('save_kv_setting', { key: 'user_collections', valueJson: json });
          boot.collectionsJson = json;
        }

        if (boot.libraryDocsJson.length === 0 && legacyDocs.length > 0) {
          for (const doc of legacyDocs) {
            const diskDoc = await dehydrateMetaForDisk(doc);
            const metaJson = JSON.stringify(diskDoc);
            await invokeTauri('upsert_library_doc_sql', {
              docHash: doc.docHash,
              metaJson,
              lastOpenedAt: doc.lastOpenedAt || 0,
              sortOrder: typeof doc.sortOrder === 'number' ? doc.sortOrder : null,
            });
            boot.libraryDocsJson.push(metaJson);
          }
        }

        for (const sc of legacySidecars) {
          if (!sc?.docHash) continue;
          const existingSql = await invokeTauri<SqlSidecarPayload | null>('load_sidecar_sql', {
            docHash: sc.docHash,
          });
          if (!existingSql || (sc.updatedAt ?? 0) > existingSql.updatedAt) {
            const cleaned = await externalizeSidecarAssets(normalizeSidecar(sc.docHash, sc));
            const { headerJson, pages } = partitionSidecarByPage(cleaned);
            const upsertedPages: SqlPageAnnotation[] = Array.from(pages.entries()).map(
              ([pageId, pageJson]) => ({ pageId, pageJson })
            );
            await invokeTauri('save_sidecar_delta_sql', {
              docHash: sc.docHash,
              headerJson,
              upsertedPages,
              deletedPageIds: [],
              updatedAt: cleaned.updatedAt,
            });
          }
        }
      } catch {
        // Non-fatal migration fallback; legacy reads still heal cleanly
      }
      await invokeTauri('save_kv_setting', { key: 'migration_v2_done', valueJson: 'true' });
      boot.migrationDone = true;
    }

    nativeMigrationCompleted = boot.migrationDone;
    if (gen === bootstrapGeneration) {
      nativeBootstrapCache = boot;
    }
    return boot;
  })();

  return nativeBootstrapPromise;
}

// ---------- Write Tracking & Document Binary IO ----------

const pendingBinaryWrites = new Map<string, Promise<void>>();
const activeStorageWrites = new Set<Promise<void>>();

function trackStorageWrite(promise: Promise<void>): Promise<void> {
  const tracked = promise.finally(() => {
    activeStorageWrites.delete(tracked);
  });
  activeStorageWrites.add(tracked);
  return tracked;
}

export async function awaitPendingStorageWrites(): Promise<void> {
  while (activeStorageWrites.size > 0) {
    await Promise.allSettled(Array.from(activeStorageWrites));
  }
}

const DISK_INGEST_CHUNK_BYTES = 1024 * 1024;

async function writeBytesToTauriDiskStore(bytes: Uint8Array): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core');
  const totalBytes = bytes.byteLength;
  const sessionId = await invoke<string>('begin_pdf_ingest', { totalBytes });
  try {
    for (let off = 0; off < totalBytes; off += DISK_INGEST_CHUNK_BYTES) {
      const slice = bytes.subarray(off, Math.min(totalBytes, off + DISK_INGEST_CHUNK_BYTES));
      await invoke('append_pdf_ingest_chunk', slice, {
        headers: { 'x-ingest-session': sessionId },
      });
    }
    await invoke('finish_pdf_ingest', { sessionId });
  } catch (err) {
    void invoke('abort_pdf_ingest', { sessionId }).catch(() => {});
    throw err;
  }
}

export async function saveDocumentBinary(docHash: string, bytes: Uint8Array): Promise<void> {
  const prev = pendingBinaryWrites.get(docHash) ?? Promise.resolve();
  const writePromise = prev
    .catch(() => {})
    .then(async () => {
      if (isTauriRuntime()) {
        const existingLen = await getDiskPdfLength(docHash).catch(() => null);
        if (existingLen && existingLen > 0) return;
        try {
          await writeBytesToTauriDiskStore(bytes);
          return;
        } catch {
          // Fall back to IndexedDB if native disk store is temporarily unavailable
        }
      }
      await idbSet(STORE_DOCS, docHash, bytes);
    })
    .finally(() => {
      if (pendingBinaryWrites.get(docHash) === writePromise) {
        pendingBinaryWrites.delete(docHash);
      }
    });
  pendingBinaryWrites.set(docHash, writePromise);
  await writePromise;
}

export async function getDiskPdfLength(docHash: string): Promise<number | null> {
  const len = await invokeTauri<number | null>('get_pdf_disk_info', { docHash });
  return typeof len === 'number' && Number.isFinite(len) && len > 0 ? len : null;
}

export async function readDiskPdfRange(
  docHash: string,
  begin: number,
  end: number
): Promise<Uint8Array> {
  if (!isTauriRuntime()) {
    throw new Error('Disk range reads require Tauri runtime.');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  const raw = await invoke<ArrayBuffer | number[] | Uint8Array>('read_pdf_range', {
    docHash,
    begin,
    end,
  });
  return raw instanceof Uint8Array
    ? raw
    : raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : new Uint8Array(raw);
}

export async function loadDocumentBinary(docHash: string): Promise<Uint8Array | null> {
  const pending = pendingBinaryWrites.get(docHash);
  if (pending) {
    await pending.catch(() => {});
  }

  // Prefer managed/linked disk file on Tauri when available
  if (isTauriRuntime()) {
    const diskLen = await getDiskPdfLength(docHash);
    if (diskLen && diskLen > 0) {
      const out = new Uint8Array(diskLen);
      const chunkSize = 2 * 1024 * 1024;
      for (let off = 0; off < diskLen; off += chunkSize) {
        const chunk = await readDiskPdfRange(docHash, off, Math.min(diskLen, off + chunkSize));
        out.set(chunk, off);
      }
      return out;
    }
  } else {
    const opfsBytes = await loadOpfsPdfBytes(docHash);
    if (opfsBytes) return opfsBytes;
  }

  const res = await idbGet<Uint8Array>(STORE_DOCS, docHash);
  if (res && res.byteLength > 0 && isTauriRuntime()) {
    // Auto-promote legacy IndexedDB-only entries to Rust disk store for PDFium/EPUB access
    void writeBytesToTauriDiskStore(res).catch(() => {});
  }
  return res ?? null;
}

// ---------- Library Metadata ----------

export async function saveDocumentMeta(meta: FolioDocumentMeta): Promise<void> {
  invalidateNativeBootstrapCache();
  if (isTauriRuntime()) {
    await trackStorageWrite(
      (async () => {
        const diskMeta = await dehydrateMetaForDisk(meta);
        await invokeTauri('upsert_library_doc_sql', {
          docHash: diskMeta.docHash,
          metaJson: JSON.stringify(diskMeta),
          lastOpenedAt: diskMeta.lastOpenedAt || 0,
          sortOrder: typeof diskMeta.sortOrder === 'number' ? diskMeta.sortOrder : null,
        });
      })()
    );
    return;
  }
  await trackStorageWrite(idbSet(STORE_LIBRARY, meta.docHash, meta));
}

export async function loadDocumentMeta(
  docHash: string
): Promise<FolioDocumentMeta | null> {
  if (isTauriRuntime()) {
    if (!nativeMigrationCompleted) {
      await ensureNativeStorageMigrated();
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const raw = await invoke<string | null | undefined>('load_library_doc_sql', {
        docHash,
      });
      if (typeof raw === 'string') {
        const parsed = JSON.parse(raw) as FolioDocumentMeta;
        return await hydrateMetaFromDisk(parsed);
      }
      if (raw === null) {
        return null;
      }
    } catch {
      // Fall back to full scan when running against older Tauri backends
    }
    const metas = await loadAllDocumentMetas();
    return metas.find((d) => d.docHash === docHash) ?? null;
  }
  const res = await idbGet<FolioDocumentMeta>(STORE_LIBRARY, docHash);
  return res ?? null;
}

export function sortLibraryDocs(metas: FolioDocumentMeta[]): FolioDocumentMeta[] {
  return [...metas].sort((a, b) => {
    const aHas = typeof a.sortOrder === 'number' && Number.isFinite(a.sortOrder);
    const bHas = typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder);
    if (aHas && bHas && a.sortOrder !== b.sortOrder) {
      return (a.sortOrder as number) - (b.sortOrder as number);
    }
    if (aHas !== bHas) {
      return aHas ? 1 : -1;
    }
    return b.lastOpenedAt - a.lastOpenedAt;
  });
}

export async function loadAllDocumentMetas(): Promise<FolioDocumentMeta[]> {
  if (isTauriRuntime()) {
    const boot = await ensureNativeStorageMigrated();
    if (boot) {
      const parsed: FolioDocumentMeta[] = [];
      for (const raw of boot.libraryDocsJson) {
        try {
          const item = JSON.parse(raw) as FolioDocumentMeta;
          parsed.push(await hydrateMetaFromDisk(item));
        } catch {
          // ignore corrupt entry
        }
      }
      return sortLibraryDocs(parsed);
    }
  }
  const metas = await idbGetAll<FolioDocumentMeta>(STORE_LIBRARY);
  return sortLibraryDocs(metas);
}

// ---------- Delete & Sidecar Sync ----------

export async function deleteDocumentCompletely(docHash: string): Promise<void> {
  invalidateNativeBootstrapCache();
  lastSavedPageSnapshots.delete(docHash);
  lastSavedOverlayRefs.delete(docHash);
  searchIndexVersion += 1;

  if (isTauriRuntime()) {
    const idbStores = nativeMigrationCompleted
      ? [STORE_DOCS]
      : [STORE_DOCS, STORE_LIBRARY, STORE_SIDECARS, STORE_SEARCH];
    await Promise.all([
      idbDeleteMulti(idbStores, docHash),
      invokeTauri('delete_library_doc_sql', { docHash }),
      invokeTauri('delete_sidecar', { docHash }),
      invokeTauri('delete_document_index', { docHash }),
      invokeTauri('delete_pdf_file', { docHash }),
    ]);
    return;
  }

  await Promise.all([
    idbDeleteMulti([STORE_DOCS, STORE_LIBRARY, STORE_SIDECARS, STORE_SEARCH], docHash),
    deleteOpfsPdf(docHash),
  ]);
}

export async function hasSidecar(docHash: string): Promise<boolean> {
  if (isTauriRuntime()) {
    const sql = await invokeTauri<SqlSidecarPayload | null>('load_sidecar_sql', { docHash });
    if (sql) return true;
    const tauriJson = await invokeTauri<string | null>('read_sidecar', { docHash });
    if (tauriJson) return true;
    if (!nativeMigrationCompleted) {
      const local = await idbGet<DocumentSidecar>(STORE_SIDECARS, docHash);
      return Boolean(local);
    }
    return false;
  }
  const local = await idbGet<DocumentSidecar>(STORE_SIDECARS, docHash);
  return Boolean(local);
}

export async function loadSidecar(docHash: string): Promise<DocumentSidecar> {
  if (isTauriRuntime()) {
    await ensureNativeStorageMigrated();
    const [sqlPayload, legacyDiskJson] = await Promise.all([
      invokeTauri<SqlSidecarPayload | null>('load_sidecar_sql', { docHash }),
      invokeTauri<string | null>('read_sidecar', { docHash }),
    ]);

    let legacySidecar: DocumentSidecar | null = null;
    if (legacyDiskJson) {
      try {
        legacySidecar = normalizeSidecar(docHash, JSON.parse(legacyDiskJson));
      } catch {
        legacySidecar = null;
      }
    }

    const sqlSidecar = sqlPayload ? assembleSidecarFromSql(docHash, sqlPayload) : null;
    let chosen: DocumentSidecar | null = null;
    if (sqlSidecar && legacySidecar) {
      chosen = legacySidecar.updatedAt > sqlSidecar.updatedAt ? legacySidecar : sqlSidecar;
    } else {
      chosen = sqlSidecar ?? legacySidecar;
    }

    if (chosen) {
      const { pages } = partitionSidecarByPage(chosen);
      lastSavedPageSnapshots.set(docHash, pages);
      if (!sqlSidecar || (legacySidecar && legacySidecar.updatedAt > sqlSidecar.updatedAt)) {
        void saveSidecar(chosen);
      }
      return await hydrateSidecarAssets(chosen);
    }

    return createEmptySidecar(docHash);
  }

  const rawLocal = await idbGet<DocumentSidecar>(STORE_SIDECARS, docHash);
  return rawLocal ? normalizeSidecar(docHash, rawLocal) : createEmptySidecar(docHash);
}

export async function saveSidecar(sidecar: DocumentSidecar): Promise<void> {
  const payload: DocumentSidecar = { ...sidecar, updatedAt: Date.now() };
  if (isTauriRuntime()) {
    await trackStorageWrite(
      (async () => {
        const prevRefs = lastSavedOverlayRefs.get(payload.docHash);
        const hasPrevPages = lastSavedPageSnapshots.has(payload.docHash);
        if (hasPrevPages && !hasSidecarOverlayChanges(prevRefs, payload)) {
          // Header-only fast path (scroll/zoom/bookmark/page order): skip full page re-serialization
          const header: SidecarViewHeader = {
            version: 1,
            docHash: payload.docHash,
            currentPage: payload.currentPage,
            scrollPageOffset: payload.scrollPageOffset ?? 0,
            zoom: payload.zoom,
            bookmarks: payload.bookmarks,
            pageOrder: payload.pageOrder,
            insertedPages: payload.insertedPages,
            formulaPeeks: payload.formulaPeeks.map((fp) => ({
              ...fp,
              dataUrl: dehydrateAssetRefSync(fp.dataUrl),
            })),
            scratchpadTemplate: payload.scratchpadTemplate,
            updatedAt: payload.updatedAt,
          };
          await invokeTauri('save_sidecar_delta_sql', {
            docHash: payload.docHash,
            headerJson: JSON.stringify(header),
            upsertedPages: [],
            deletedPageIds: [],
            updatedAt: payload.updatedAt,
          });
          return;
        }

        const cleaned = await externalizeSidecarAssets(payload);
        const { headerJson, pages } = partitionSidecarByPage(cleaned);
        const prevMap = lastSavedPageSnapshots.get(cleaned.docHash);
        const { upsertedPages, deletedPageIds } = computeSidecarDelta(prevMap, pages);
        await invokeTauri('save_sidecar_delta_sql', {
          docHash: cleaned.docHash,
          headerJson,
          upsertedPages,
          deletedPageIds,
          updatedAt: cleaned.updatedAt,
        });
        lastSavedPageSnapshots.set(cleaned.docHash, pages);
        lastSavedOverlayRefs.set(cleaned.docHash, captureSidecarOverlayRefs(payload));
      })()
    );
    return;
  }

  await trackStorageWrite(idbSet(STORE_SIDECARS, sidecar.docHash, payload));
}

// ---------- Search Index, Preferences, Collections & Diagnostics ----------

export async function saveSearchPages(
  docHash: string,
  title: string,
  pages: IndexedPageText[],
  opts?: { replaceExisting?: boolean }
): Promise<void> {
  const replaceExisting = opts?.replaceExisting ?? true;
  searchIndexVersion += 1;
  if (!isTauriRuntime()) {
    if (replaceExisting) {
      await idbSet(STORE_SEARCH, docHash, pages);
    } else {
      const existing = (await idbGet<IndexedPageText[]>(STORE_SEARCH, docHash)) ?? [];
      await idbSet(STORE_SEARCH, docHash, [...existing, ...pages]);
    }
    return;
  }
  await invokeTauri('index_document_pages', {
    docHash,
    title,
    pages: pages.map((p) => ({ page_num: p.pageNum, body: p.body })),
    replaceExisting,
  });
}

export async function loadAllSearchPages(): Promise<IndexedPageText[]> {
  const allDocs = await idbGetAll<IndexedPageText[]>(STORE_SEARCH);
  return allDocs.flat();
}

export async function loadPreferences(): Promise<AppPreferences> {
  if (isTauriRuntime()) {
    const boot = await ensureNativeStorageMigrated();
    if (boot?.preferencesJson) {
      try {
        return {
          ...DEFAULT_PREFERENCES,
          ...(JSON.parse(boot.preferencesJson) as Partial<AppPreferences>),
        };
      } catch {
        // fall through
      }
    }
  }
  const stored = await idbGet<Partial<AppPreferences>>(STORE_PREFS, 'user_prefs');
  return { ...DEFAULT_PREFERENCES, ...(stored ?? {}) };
}

export async function savePreferences(prefs: AppPreferences): Promise<void> {
  invalidateNativeBootstrapCache();
  if (isTauriRuntime()) {
    await invokeTauri('save_kv_setting', {
      key: 'user_prefs',
      valueJson: JSON.stringify(prefs),
    });
    return;
  }
  await idbSet(STORE_PREFS, 'user_prefs', prefs);
}

export async function loadCollections(): Promise<string[] | null> {
  if (isTauriRuntime()) {
    const boot = await ensureNativeStorageMigrated();
    if (boot?.collectionsJson) {
      try {
        const parsed = JSON.parse(boot.collectionsJson);
        return Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
  }
  const stored = await idbGet<string[]>(STORE_PREFS, 'user_collections');
  return Array.isArray(stored) ? stored : null;
}

export async function saveCollections(collections: string[]): Promise<void> {
  invalidateNativeBootstrapCache();
  if (isTauriRuntime()) {
    await invokeTauri('save_kv_setting', {
      key: 'user_collections',
      valueJson: JSON.stringify(collections),
    });
    return;
  }
  await idbSet(STORE_PREFS, 'user_collections', collections);
}

export async function clearSearchStorage(): Promise<void> {
  searchIndexVersion += 1;
  if (isTauriRuntime()) {
    await invokeTauri('clear_search_index', {});
    return;
  }
  await idbClear(STORE_SEARCH);
}

export interface StoredOcrPage {
  spans: Array<{
    text: string;
    confidence: number;
    xPct: number;
    yPct: number;
    widthPct: number;
    heightPct: number;
  }>;
  plainText: string;
}

const memOcrPages = new Map<string, StoredOcrPage>();

export async function saveOcrPage(
  docHash: string,
  pageNum: number,
  spans: StoredOcrPage['spans'],
  plainText: string
): Promise<void> {
  const key = `${docHash}:${pageNum}`;
  memOcrPages.set(key, { spans, plainText });
  if (isTauriRuntime()) {
    await invokeTauri('save_ocr_page', {
      docHash,
      pageNum,
      spansJson: JSON.stringify(spans),
      plainText,
    });
  }
}

export async function loadOcrPage(
  docHash: string,
  pageNum: number
): Promise<StoredOcrPage | null> {
  const key = `${docHash}:${pageNum}`;
  const cached = memOcrPages.get(key);
  if (cached) return cached;
  if (isTauriRuntime()) {
    const row = await invokeTauri<{
      pageNum: number;
      spansJson: string;
      plainText: string;
    } | null>('load_ocr_page', { docHash, pageNum });
    if (row) {
      try {
        const parsed = JSON.parse(row.spansJson) as StoredOcrPage['spans'];
        const entry = { spans: Array.isArray(parsed) ? parsed : [], plainText: row.plainText };
        memOcrPages.set(key, entry);
        return entry;
      } catch {
        return { spans: [], plainText: row.plainText };
      }
    }
  }
  return null;
}

export async function listOcrPageNums(docHash: string): Promise<number[]> {
  if (isTauriRuntime()) {
    const nums = await invokeTauri<number[]>('list_ocr_page_nums', { docHash });
    if (Array.isArray(nums)) return nums;
  }
  const prefix = `${docHash}:`;
  const result: number[] = [];
  for (const key of memOcrPages.keys()) {
    if (key.startsWith(prefix)) {
      const n = parseInt(key.slice(prefix.length), 10);
      if (Number.isFinite(n)) result.push(n);
    }
  }
  return result.sort((a, b) => a - b);
}

export async function fetchStorageStats(): Promise<StorageBreakdown | null> {
  return await invokeTauri<StorageBreakdown>('get_storage_stats', {});
}

export async function pruneRedundantPdfCopies(): Promise<PruneResult | null> {
  return await invokeTauri<PruneResult>('prune_redundant_pdf_copies', {});
}

export async function dehydrateSidecarSnapshot(
  sidecar: DocumentSidecar
): Promise<DocumentSidecar> {
  const cleaned = await externalizeSidecarAssets(normalizeSidecar(sidecar.docHash, sidecar));
  return {
    ...cleaned,
    images: cleaned.images.map((im) => ({ ...im, dataUrl: dehydrateAssetRefSync(im.dataUrl) })),
    formulaPeeks: cleaned.formulaPeeks.map((fp) => ({
      ...fp,
      dataUrl: dehydrateAssetRefSync(fp.dataUrl),
    })),
  };
}
