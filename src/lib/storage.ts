import type {
  AppPreferences,
  DocumentSidecar,
  FolioDocumentMeta,
  IndexedPageText,
} from '@/types/folio';
import { DEFAULT_PREFERENCES } from '@/lib/themes';

const DB_NAME = 'folio_workspace_db';
const DB_VERSION = 1;

const STORE_DOCS = 'documents';
const STORE_LIBRARY = 'library';
const STORE_SIDECARS = 'sidecars';
const STORE_SEARCH = 'search_pages';
const STORE_PREFS = 'preferences';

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

export async function loadDocumentBinary(docHash: string): Promise<Uint8Array | null> {
  const pending = pendingBinaryWrites.get(docHash);
  if (pending) {
    await pending.catch(() => {});
  }
  const res = await idbGet<Uint8Array>(STORE_DOCS, docHash);
  return res ?? null;
}

export async function saveDocumentMeta(meta: FolioDocumentMeta): Promise<void> {
  await trackStorageWrite(idbSet(STORE_LIBRARY, meta.docHash, meta));
}

export async function loadDocumentMeta(
  docHash: string
): Promise<FolioDocumentMeta | null> {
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
  const metas = await idbGetAll<FolioDocumentMeta>(STORE_LIBRARY);
  return sortLibraryDocs(metas);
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
    docHash: typeof r.docHash === 'string' && r.docHash.trim() ? r.docHash : docHash,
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
    images: Array.isArray(r.images) ? r.images : [],
    formulaPeeks: Array.isArray(r.formulaPeeks) ? r.formulaPeeks : [],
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
  await Promise.all([
    idbDelete(STORE_DOCS, docHash),
    idbDelete(STORE_LIBRARY, docHash),
    idbDelete(STORE_SIDECARS, docHash),
    idbDelete(STORE_SEARCH, docHash),
    invokeTauri('delete_sidecar', { docHash }),
    invokeTauri('delete_document_index', { docHash }),
  ]);
}

export async function hasSidecar(docHash: string): Promise<boolean> {
  const tauriJson = await invokeTauri<string | null>('read_sidecar', { docHash });
  if (tauriJson) return true;
  const local = await idbGet<DocumentSidecar>(STORE_SIDECARS, docHash);
  return Boolean(local);
}

export async function loadSidecar(docHash: string): Promise<DocumentSidecar> {
  const [tauriJson, rawLocal] = await Promise.all([
    invokeTauri<string | null>('read_sidecar', { docHash }),
    idbGet<DocumentSidecar>(STORE_SIDECARS, docHash),
  ]);

  let diskSidecar: DocumentSidecar | null = null;
  let diskTimestamp = -1;
  if (tauriJson) {
    try {
      const parsedRaw = JSON.parse(tauriJson) as Partial<DocumentSidecar> | null;
      if (parsedRaw && typeof parsedRaw === 'object') {
        diskTimestamp =
          typeof parsedRaw.updatedAt === 'number' && Number.isFinite(parsedRaw.updatedAt)
            ? parsedRaw.updatedAt
            : 0;
        diskSidecar = normalizeSidecar(docHash, parsedRaw);
      }
    } catch {
      diskSidecar = null;
    }
  }

  const localSidecar = rawLocal ? normalizeSidecar(docHash, rawLocal) : null;
  const localTimestamp =
    rawLocal && typeof rawLocal.updatedAt === 'number' && Number.isFinite(rawLocal.updatedAt)
      ? rawLocal.updatedAt
      : 0;

  if (diskSidecar && localSidecar) {
    if (localTimestamp > diskTimestamp) {
      // Heal stale disk sidecar asynchronously when IndexedDB holds newer edits/page position
      void invokeTauri('write_sidecar', {
        docHash,
        payload: JSON.stringify(localSidecar),
      });
      return localSidecar;
    }
    if (diskTimestamp > localTimestamp) {
      void idbSet(STORE_SIDECARS, docHash, diskSidecar);
    }
    return diskSidecar;
  }

  if (diskSidecar) {
    await idbSet(STORE_SIDECARS, docHash, diskSidecar);
    return diskSidecar;
  }

  return localSidecar ?? createEmptySidecar(docHash);
}

export async function saveSidecar(sidecar: DocumentSidecar): Promise<void> {
  const payload: DocumentSidecar = { ...sidecar, updatedAt: Date.now() };
  await trackStorageWrite(
    Promise.all([
      idbSet(STORE_SIDECARS, sidecar.docHash, payload),
      invokeTauri('write_sidecar', {
        docHash: sidecar.docHash,
        payload: JSON.stringify(payload),
      }),
    ]).then(() => undefined)
  );
}

export async function saveSearchPages(
  docHash: string,
  title: string,
  pages: IndexedPageText[]
): Promise<void> {
  await idbSet(STORE_SEARCH, docHash, pages);
  await invokeTauri('index_document_pages', {
    docHash,
    title,
    pages: pages.map((p) => ({ page_num: p.pageNum, body: p.body })),
  });
}

export async function loadAllSearchPages(): Promise<IndexedPageText[]> {
  const allDocs = await idbGetAll<IndexedPageText[]>(STORE_SEARCH);
  return allDocs.flat();
}

export async function loadPreferences(): Promise<AppPreferences> {
  const stored = await idbGet<Partial<AppPreferences>>(STORE_PREFS, 'user_prefs');
  return { ...DEFAULT_PREFERENCES, ...(stored ?? {}) };
}

export async function savePreferences(prefs: AppPreferences): Promise<void> {
  await idbSet(STORE_PREFS, 'user_prefs', prefs);
}

export async function loadCollections(): Promise<string[] | null> {
  const stored = await idbGet<string[]>(STORE_PREFS, 'user_collections');
  return Array.isArray(stored) ? stored : null;
}

export async function saveCollections(collections: string[]): Promise<void> {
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
