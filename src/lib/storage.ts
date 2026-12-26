import type {
  AppPreferences,
  DocumentSidecar,
  FolioDocumentMeta,
  HighlightItem,
  IndexedPageText,
  InkStroke,
  MathNodeItem,
  NoteBoxItem,
  PastedImageItem,
  StampItem,
  TextBoxItem,
  WhiteoutItem,
} from '@/types/folio';
import { DEFAULT_PREFERENCES } from '@/lib/themes';
import { deleteOpfsPdf, loadOpfsPdfBytes } from '@/lib/opfsStore';

const DB_NAME = 'folio_workspace_db';
const DB_VERSION = 1;

const STORE_DOCS = 'documents';
const STORE_LIBRARY = 'library';
const STORE_SIDECARS = 'sidecars';
const STORE_SEARCH = 'search_pages';
const STORE_PREFS = 'preferences';

export const ASSET_URI_PREFIX = 'folio-asset://';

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

interface SqlPageAnnotation {
  pageId: string;
  pageJson: string;
}

interface SqlSidecarPayload {
  headerJson: string;
  pages: SqlPageAnnotation[];
  updatedAt: number;
}

interface SidecarViewHeader {
  version: 1;
  docHash: string;
  currentPage: number;
  scrollPageOffset: number;
  zoom: number;
  bookmarks: number[];
  pageOrder: DocumentSidecar['pageOrder'];
  insertedPages: DocumentSidecar['insertedPages'];
  formulaPeeks: DocumentSidecar['formulaPeeks'];
  scratchpadTemplate: DocumentSidecar['scratchpadTemplate'];
  updatedAt: number;
}

interface PageOverlayBucket {
  highlights?: HighlightItem[];
  strokes?: InkStroke[];
  textBoxes?: TextBoxItem[];
  mathNodes?: MathNodeItem[];
  noteBoxes?: NoteBoxItem[];
  stamps?: StampItem[];
  whiteouts?: WhiteoutItem[];
  images?: PastedImageItem[];
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

async function invokeTauri<T>(cmd: string, args: Record<string, unknown>): Promise<T | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DOCS)) db.createObjectStore(STORE_DOCS);
      if (!db.objectStoreNames.contains(STORE_LIBRARY)) db.createObjectStore(STORE_LIBRARY);
      if (!db.objectStoreNames.contains(STORE_SIDECARS)) db.createObjectStore(STORE_SIDECARS);
      if (!db.objectStoreNames.contains(STORE_SEARCH)) db.createObjectStore(STORE_SEARCH);
      if (!db.objectStoreNames.contains(STORE_PREFS)) db.createObjectStore(STORE_PREFS);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

async function idbGet<T>(storeName: string, key: string): Promise<T | undefined> {
  if (typeof indexedDB === 'undefined') return undefined;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet<T>(storeName: string, key: string, value: T): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(storeName: string, key: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetAll<T>(storeName: string): Promise<T[]> {
  if (typeof indexedDB === 'undefined') return [];
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve((req.result as T[]) ?? []);
    req.onerror = () => reject(req.error);
  });
}

export function createEmptySidecar(docHash: string): DocumentSidecar {
  return {
    version: 1,
    docHash,
    currentPage: 1,
    scrollPageOffset: 0,
    zoom: 1,
    bookmarks: [],
    pageOrder: null,
    insertedPages: [],
    highlights: [],
    strokes: [],
    textBoxes: [],
    mathNodes: [],
    noteBoxes: [],
    stamps: [],
    whiteouts: [],
    images: [],
    formulaPeeks: [],
    scratchpadTemplate: 'dot',
    updatedAt: Date.now(),
  };
}

// ---------- Binary Asset Store & Hydration (Tauri) ----------

const assetIdToBlobUrl = new Map<string, string>();
const blobUrlToAssetId = new Map<string, string>();
const pendingAssetHydrations = new Map<string, Promise<string>>();

function parseDataUrlBinary(dataUrl: string): { bytes: Uint8Array; ext: string } | null {
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(dataUrl);
  if (!match) return null;
  const subtype = match[1].toLowerCase();
  const ext = subtype === 'jpeg' ? 'jpg' : subtype;
  try {
    const bin = atob(match[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return { bytes, ext };
  } catch {
    return null;
  }
}

function assetMimeFromId(assetId: string): string {
  if (assetId.endsWith('.jpg')) return 'image/jpeg';
  if (assetId.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

export function dehydrateAssetRefSync(url: string): string {
  if (!url) return url;
  const assetId = blobUrlToAssetId.get(url);
  return assetId ? `${ASSET_URI_PREFIX}${assetId}` : url;
}

export function registerCachedBlobUrl(assetId: string, blobUrl: string): void {
  assetIdToBlobUrl.set(assetId, blobUrl);
  blobUrlToAssetId.set(blobUrl, assetId);
}

/**
 * Revokes and removes any cached blob URLs that are no longer referenced by
 * any active library cover, open sidecar, or open-tab undo/redo snapshot.
 * Content-addressed assets shared across tabs remain intact.
 */
export function pruneUnusedBlobUrls(keepRefs: Iterable<string>): number {
  const keepIds = new Set<string>();
  for (const ref of keepRefs) {
    if (!ref) continue;
    if (ref.startsWith(ASSET_URI_PREFIX)) {
      keepIds.add(ref.slice(ASSET_URI_PREFIX.length));
    } else {
      const mapped = blobUrlToAssetId.get(ref);
      if (mapped) keepIds.add(mapped);
    }
  }

  let revoked = 0;
  for (const [assetId, blobUrl] of Array.from(assetIdToBlobUrl.entries())) {
    if (keepIds.has(assetId) || pendingAssetHydrations.has(assetId)) {
      continue;
    }
    assetIdToBlobUrl.delete(assetId);
    blobUrlToAssetId.delete(blobUrl);
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore already-revoked blob URLs
      }
    }
    revoked += 1;
  }
  return revoked;
}

export function evictSidecarSnapshotCache(docHash: string): void {
  lastSavedPageSnapshots.delete(docHash);
  lastSavedOverlayRefs.delete(docHash);
}

export async function externalizeDataUrlToAsset(url: string): Promise<string> {
  if (!url) return url;
  if (url.startsWith(ASSET_URI_PREFIX)) return url;
  const existingAsset = blobUrlToAssetId.get(url);
  if (existingAsset) return `${ASSET_URI_PREFIX}${existingAsset}`;
  if (!isTauriRuntime() || !url.startsWith('data:image/') || url.length < 1024) {
    return url;
  }
  const parsed = parseDataUrlBinary(url);
  if (!parsed) return url;

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const assetId = await invoke<string>('store_binary_asset', parsed.bytes, {
      headers: { 'x-asset-ext': parsed.ext },
    });
    if (!assetId) return url;
    if (!assetIdToBlobUrl.has(assetId) && typeof URL !== 'undefined') {
      const copy = new Uint8Array(parsed.bytes.byteLength);
      copy.set(parsed.bytes);
      const blobUrl = URL.createObjectURL(
        new Blob([copy.buffer], { type: assetMimeFromId(assetId) })
      );
      assetIdToBlobUrl.set(assetId, blobUrl);
      blobUrlToAssetId.set(blobUrl, assetId);
    }
    return `${ASSET_URI_PREFIX}${assetId}`;
  } catch {
    return url;
  }
}

export async function hydrateAssetRef(url: string): Promise<string> {
  if (!url || !url.startsWith(ASSET_URI_PREFIX)) return url;
  if (!isTauriRuntime() || typeof URL === 'undefined') return url;

  const assetId = url.slice(ASSET_URI_PREFIX.length);
  const cached = assetIdToBlobUrl.get(assetId);
  if (cached) return cached;

  const inflight = pendingAssetHydrations.get(assetId);
  if (inflight) return inflight;

  const promise = (async () => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const raw = await invoke<ArrayBuffer | number[] | Uint8Array>('read_binary_asset', {
        assetId,
      });
      const bytes =
        raw instanceof Uint8Array
          ? raw
          : raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : new Uint8Array(raw);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blobUrl = URL.createObjectURL(
        new Blob([copy.buffer], { type: assetMimeFromId(assetId) })
      );
      assetIdToBlobUrl.set(assetId, blobUrl);
      blobUrlToAssetId.set(blobUrl, assetId);
      return blobUrl;
    } catch {
      return url;
    } finally {
      pendingAssetHydrations.delete(assetId);
    }
  })();

  pendingAssetHydrations.set(assetId, promise);
  return promise;
}

async function dehydrateMetaForDisk(meta: FolioDocumentMeta): Promise<FolioDocumentMeta> {
  if (!meta.thumbnailDataUrl) return meta;
  const ref = await externalizeDataUrlToAsset(meta.thumbnailDataUrl);
  return ref === meta.thumbnailDataUrl ? meta : { ...meta, thumbnailDataUrl: ref };
}

async function hydrateMetaFromDisk(meta: FolioDocumentMeta): Promise<FolioDocumentMeta> {
  if (!meta.thumbnailDataUrl || !meta.thumbnailDataUrl.startsWith(ASSET_URI_PREFIX)) {
    return meta;
  }
  const blobUrl = await hydrateAssetRef(meta.thumbnailDataUrl);
  return { ...meta, thumbnailDataUrl: blobUrl };
}

async function externalizeSidecarAssets(sidecar: DocumentSidecar): Promise<DocumentSidecar> {
  let imagesChanged = false;
  const images = await Promise.all(
    sidecar.images.map(async (im) => {
      const ref = await externalizeDataUrlToAsset(im.dataUrl);
      if (ref !== im.dataUrl) {
        imagesChanged = true;
        return { ...im, dataUrl: ref };
      }
      return im;
    })
  );

  let peeksChanged = false;
  const formulaPeeks = await Promise.all(
    sidecar.formulaPeeks.map(async (fp) => {
      const ref = await externalizeDataUrlToAsset(fp.dataUrl);
      if (ref !== fp.dataUrl) {
        peeksChanged = true;
        return { ...fp, dataUrl: ref };
      }
      return fp;
    })
  );

  if (!imagesChanged && !peeksChanged) return sidecar;
  return { ...sidecar, images, formulaPeeks };
}

async function hydrateSidecarAssets(sidecar: DocumentSidecar): Promise<DocumentSidecar> {
  const needsImg = sidecar.images.some((im) => im.dataUrl.startsWith(ASSET_URI_PREFIX));
  const needsPeek = sidecar.formulaPeeks.some((fp) => fp.dataUrl.startsWith(ASSET_URI_PREFIX));
  if (!needsImg && !needsPeek) return sidecar;

  const images = needsImg
    ? await Promise.all(
        sidecar.images.map(async (im) =>
          im.dataUrl.startsWith(ASSET_URI_PREFIX)
            ? { ...im, dataUrl: await hydrateAssetRef(im.dataUrl) }
            : im
        )
      )
    : sidecar.images;

  const formulaPeeks = needsPeek
    ? await Promise.all(
        sidecar.formulaPeeks.map(async (fp) =>
          fp.dataUrl.startsWith(ASSET_URI_PREFIX)
            ? { ...fp, dataUrl: await hydrateAssetRef(fp.dataUrl) }
            : fp
        )
      )
    : sidecar.formulaPeeks;

  return { ...sidecar, images, formulaPeeks };
}

// ---------- Per-Page Sidecar Delta Partitioning ----------

export function partitionSidecarByPage(
  sidecar: DocumentSidecar,
  dehydrateRef: (url: string) => string = dehydrateAssetRefSync
): {
  headerJson: string;
  pages: Map<string, string>;
} {
  const header: SidecarViewHeader = {
    version: 1,
    docHash: sidecar.docHash,
    currentPage: sidecar.currentPage,
    scrollPageOffset: sidecar.scrollPageOffset ?? 0,
    zoom: sidecar.zoom,
    bookmarks: sidecar.bookmarks,
    pageOrder: sidecar.pageOrder,
    insertedPages: sidecar.insertedPages,
    formulaPeeks: sidecar.formulaPeeks.map((fp) => ({
      ...fp,
      dataUrl: dehydrateRef(fp.dataUrl),
    })),
    scratchpadTemplate: sidecar.scratchpadTemplate,
    updatedAt: sidecar.updatedAt,
  };

  const buckets = new Map<string, PageOverlayBucket>();
  const ensure = (pageId: string): PageOverlayBucket => {
    let b = buckets.get(pageId);
    if (!b) {
      b = {};
      buckets.set(pageId, b);
    }
    return b;
  };

  for (const item of sidecar.highlights) {
    const b = ensure(item.pageId);
    (b.highlights ??= []).push(item);
  }
  for (const item of sidecar.strokes) {
    const b = ensure(item.pageId);
    (b.strokes ??= []).push(item);
  }
  for (const item of sidecar.textBoxes) {
    const b = ensure(item.pageId);
    (b.textBoxes ??= []).push(item);
  }
  for (const item of sidecar.mathNodes) {
    const b = ensure(item.pageId);
    (b.mathNodes ??= []).push(item);
  }
  for (const item of sidecar.noteBoxes) {
    const b = ensure(item.pageId);
    (b.noteBoxes ??= []).push(item);
  }
  for (const item of sidecar.stamps) {
    const b = ensure(item.pageId);
    (b.stamps ??= []).push(item);
  }
  for (const item of sidecar.whiteouts) {
    const b = ensure(item.pageId);
    (b.whiteouts ??= []).push(item);
  }
  for (const item of sidecar.images) {
    const b = ensure(item.pageId);
    (b.images ??= []).push({ ...item, dataUrl: dehydrateRef(item.dataUrl) });
  }

  const pages = new Map<string, string>();
  for (const [pageId, bucket] of buckets.entries()) {
    pages.set(pageId, JSON.stringify(bucket));
  }

  return { headerJson: JSON.stringify(header), pages };
}

export function computeSidecarDelta(
  prevSnapshots: ReadonlyMap<string, string> | undefined,
  nextPages: ReadonlyMap<string, string>
): {
  upsertedPages: SqlPageAnnotation[];
  deletedPageIds: string[];
} {
  const upsertedPages: SqlPageAnnotation[] = [];
  const deletedPageIds: string[] = [];

  for (const [pageId, pageJson] of nextPages.entries()) {
    if (!prevSnapshots || prevSnapshots.get(pageId) !== pageJson) {
      upsertedPages.push({ pageId, pageJson });
    }
  }

  if (prevSnapshots) {
    for (const oldPageId of prevSnapshots.keys()) {
      if (!nextPages.has(oldPageId)) {
        deletedPageIds.push(oldPageId);
      }
    }
  }

  return { upsertedPages, deletedPageIds };
}

export function assembleSidecarFromSql(
  docHash: string,
  payload: SqlSidecarPayload
): DocumentSidecar {
  let parsedHeader: Partial<SidecarViewHeader> = {};
  try {
    parsedHeader = JSON.parse(payload.headerJson) as Partial<SidecarViewHeader>;
  } catch {
    parsedHeader = {};
  }

  const highlights: HighlightItem[] = [];
  const strokes: InkStroke[] = [];
  const textBoxes: TextBoxItem[] = [];
  const mathNodes: MathNodeItem[] = [];
  const noteBoxes: NoteBoxItem[] = [];
  const stamps: StampItem[] = [];
  const whiteouts: WhiteoutItem[] = [];
  const images: PastedImageItem[] = [];

  for (const row of payload.pages) {
    try {
      const bucket = JSON.parse(row.pageJson) as PageOverlayBucket;
      if (Array.isArray(bucket.highlights)) highlights.push(...bucket.highlights);
      if (Array.isArray(bucket.strokes)) strokes.push(...bucket.strokes);
      if (Array.isArray(bucket.textBoxes)) textBoxes.push(...bucket.textBoxes);
      if (Array.isArray(bucket.mathNodes)) mathNodes.push(...bucket.mathNodes);
      if (Array.isArray(bucket.noteBoxes)) noteBoxes.push(...bucket.noteBoxes);
      if (Array.isArray(bucket.stamps)) stamps.push(...bucket.stamps);
      if (Array.isArray(bucket.whiteouts)) whiteouts.push(...bucket.whiteouts);
      if (Array.isArray(bucket.images)) images.push(...bucket.images);
    } catch {
      // Skip malformed row gracefully
    }
  }

  return normalizeSidecar(docHash, {
    ...parsedHeader,
    highlights,
    strokes,
    textBoxes,
    mathNodes,
    noteBoxes,
    stamps,
    whiteouts,
    images,
    updatedAt: payload.updatedAt || parsedHeader.updatedAt,
  });
}

// ---------- Native SQLite Bootstrap & One-Time Migration ----------

export interface SidecarOverlayRefs {
  highlights: DocumentSidecar['highlights'];
  strokes: DocumentSidecar['strokes'];
  textBoxes: DocumentSidecar['textBoxes'];
  mathNodes: DocumentSidecar['mathNodes'];
  noteBoxes: DocumentSidecar['noteBoxes'];
  stamps: DocumentSidecar['stamps'];
  whiteouts: DocumentSidecar['whiteouts'];
  images: DocumentSidecar['images'];
  formulaPeeks: DocumentSidecar['formulaPeeks'];
}

export function captureSidecarOverlayRefs(sidecar: DocumentSidecar): SidecarOverlayRefs {
  return {
    highlights: sidecar.highlights,
    strokes: sidecar.strokes,
    textBoxes: sidecar.textBoxes,
    mathNodes: sidecar.mathNodes,
    noteBoxes: sidecar.noteBoxes,
    stamps: sidecar.stamps,
    whiteouts: sidecar.whiteouts,
    images: sidecar.images,
    formulaPeeks: sidecar.formulaPeeks,
  };
}

export function hasSidecarOverlayChanges(
  prev: SidecarOverlayRefs | undefined,
  next: DocumentSidecar
): boolean {
  if (!prev) return true;
  return (
    prev.highlights !== next.highlights ||
    prev.strokes !== next.strokes ||
    prev.textBoxes !== next.textBoxes ||
    prev.mathNodes !== next.mathNodes ||
    prev.noteBoxes !== next.noteBoxes ||
    prev.stamps !== next.stamps ||
    prev.whiteouts !== next.whiteouts ||
    prev.images !== next.images ||
    prev.formulaPeeks !== next.formulaPeeks
  );
}

const lastSavedPageSnapshots = new Map<string, Map<string, string>>();
const lastSavedOverlayRefs = new Map<string, SidecarOverlayRefs>();
let nativeBootstrapCache: WorkspaceBootstrap | null = null;
let nativeBootstrapPromise: Promise<WorkspaceBootstrap | null> | null = null;

async function ensureNativeStorageMigrated(): Promise<WorkspaceBootstrap | null> {
  if (!isTauriRuntime()) return null;
  if (nativeBootstrapCache) return nativeBootstrapCache;
  if (nativeBootstrapPromise) return nativeBootstrapPromise;

  nativeBootstrapPromise = (async () => {
    const boot = await invokeTauri<WorkspaceBootstrap>('load_workspace_bootstrap', {});
    if (!boot) return null;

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

    nativeBootstrapCache = boot;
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

export async function saveDocumentBinary(docHash: string, bytes: Uint8Array): Promise<void> {
  const prev = pendingBinaryWrites.get(docHash) ?? Promise.resolve();
  const writePromise = prev
    .catch(() => {})
    .then(() => idbSet(STORE_DOCS, docHash, bytes))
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
  return res ?? null;
}

// ---------- Library Metadata ----------

export async function saveDocumentMeta(meta: FolioDocumentMeta): Promise<void> {
  nativeBootstrapCache = null;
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

// ---------- Sidecar Normalization & Delta Sync ----------

const SAFE_SIDECAR_DOC_HASH_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_SIDECAR_ASSET_RE = /^[a-f0-9]{64}\.(png|jpg|webp|bin)$/i;
const SAFE_SIDECAR_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;

function isSafeSidecarMediaUrl(val: unknown): val is string {
  if (typeof val !== 'string' || !val) return false;
  if (val.startsWith(ASSET_URI_PREFIX)) {
    return SAFE_SIDECAR_ASSET_RE.test(val.slice(ASSET_URI_PREFIX.length));
  }
  if (val.startsWith('blob:')) return true;
  return SAFE_SIDECAR_DATA_IMAGE_RE.test(val);
}

export function normalizeSidecar(docHash: string, raw: unknown): DocumentSidecar {
  const base = createEmptySidecar(docHash);
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Partial<DocumentSidecar>;
  const safeNum = (val: unknown, fallback: number, min: number, max: number): number =>
    typeof val === 'number' && Number.isFinite(val)
      ? Math.max(min, Math.min(max, val))
      : fallback;

  return {
    version: 1,
    docHash:
      typeof r.docHash === 'string' && SAFE_SIDECAR_DOC_HASH_RE.test(r.docHash)
        ? r.docHash
        : docHash,
    currentPage: Math.round(safeNum(r.currentPage, 1, 1, 100_000)),
    scrollPageOffset: Number(safeNum(r.scrollPageOffset, 0, 0, 1).toFixed(3)),
    zoom: Number(safeNum(r.zoom, 1, 0.5, 4).toFixed(2)),
    bookmarks: Array.isArray(r.bookmarks)
      ? r.bookmarks.filter((b): b is number => typeof b === 'number' && Number.isFinite(b) && b >= 1)
      : [],
    pageOrder: Array.isArray(r.pageOrder) ? r.pageOrder : null,
    insertedPages: Array.isArray(r.insertedPages) ? r.insertedPages : [],
    highlights: Array.isArray(r.highlights) ? r.highlights : [],
    strokes: Array.isArray(r.strokes) ? r.strokes : [],
    textBoxes: Array.isArray(r.textBoxes) ? r.textBoxes : [],
    mathNodes: Array.isArray(r.mathNodes) ? r.mathNodes : [],
    noteBoxes: Array.isArray(r.noteBoxes) ? r.noteBoxes : [],
    stamps: Array.isArray(r.stamps) ? r.stamps : [],
    whiteouts: Array.isArray(r.whiteouts) ? r.whiteouts : [],
    images: Array.isArray(r.images)
      ? r.images.filter(
          (im) => Boolean(im) && typeof im === 'object' && isSafeSidecarMediaUrl(im.dataUrl)
        )
      : [],
    formulaPeeks: Array.isArray(r.formulaPeeks)
      ? r.formulaPeeks.filter(
          (fp) =>
            Boolean(fp) &&
            typeof fp === 'object' &&
            (fp.dataUrl === undefined || isSafeSidecarMediaUrl(fp.dataUrl))
        )
      : [],
    scratchpadTemplate:
      r.scratchpadTemplate === 'dot' ||
      r.scratchpadTemplate === 'grid' ||
      r.scratchpadTemplate === 'ruled' ||
      r.scratchpadTemplate === 'cornell' ||
      r.scratchpadTemplate === 'blank'
        ? r.scratchpadTemplate
        : 'dot',
    updatedAt: safeNum(r.updatedAt, Date.now(), 0, Number.MAX_SAFE_INTEGER),
  };
}

export async function deleteDocumentCompletely(docHash: string): Promise<void> {
  nativeBootstrapCache = null;
  lastSavedPageSnapshots.delete(docHash);
  lastSavedOverlayRefs.delete(docHash);
  await Promise.all([
    idbDelete(STORE_DOCS, docHash),
    idbDelete(STORE_LIBRARY, docHash),
    idbDelete(STORE_SIDECARS, docHash),
    idbDelete(STORE_SEARCH, docHash),
    deleteOpfsPdf(docHash),
    invokeTauri('delete_library_doc_sql', { docHash }),
    invokeTauri('delete_sidecar', { docHash }),
    invokeTauri('delete_document_index', { docHash }),
    invokeTauri('delete_pdf_file', { docHash }),
  ]);
}

export async function hasSidecar(docHash: string): Promise<boolean> {
  if (isTauriRuntime()) {
    const sql = await invokeTauri<SqlSidecarPayload | null>('load_sidecar_sql', { docHash });
    if (sql) return true;
  }
  const tauriJson = await invokeTauri<string | null>('read_sidecar', { docHash });
  if (tauriJson) return true;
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
  nativeBootstrapCache = null;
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
  nativeBootstrapCache = null;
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
  if (typeof indexedDB !== 'undefined') {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_SEARCH, 'readwrite');
      tx.objectStore(STORE_SEARCH).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  await invokeTauri('clear_search_index', {});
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

export async function dehydrateSidecarSnapshot(sidecar: DocumentSidecar): Promise<DocumentSidecar> {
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
