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

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_DOCS)) db.createObjectStore(STORE_DOCS);
      if (!db.objectStoreNames.contains(STORE_LIBRARY)) db.createObjectStore(STORE_LIBRARY);
      if (!db.objectStoreNames.contains(STORE_SIDECARS)) db.createObjectStore(STORE_SIDECARS);
      if (!db.objectStoreNames.contains(STORE_SEARCH)) db.createObjectStore(STORE_SEARCH);
      if (!db.objectStoreNames.contains(STORE_PREFS)) db.createObjectStore(STORE_PREFS);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet<T>(storeName: string, key: string): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet<T>(storeName: string, key: string, value: T): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(storeName: string, key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetAll<T>(storeName: string): Promise<T[]> {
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

export async function saveDocumentBinary(docHash: string, bytes: Uint8Array): Promise<void> {
  await idbSet(STORE_DOCS, docHash, bytes);
}

export async function loadDocumentBinary(docHash: string): Promise<Uint8Array | null> {
  const res = await idbGet<Uint8Array>(STORE_DOCS, docHash);
  return res ?? null;
}

export async function saveDocumentMeta(meta: FolioDocumentMeta): Promise<void> {
  await idbSet(STORE_LIBRARY, meta.docHash, meta);
}

export async function loadAllDocumentMetas(): Promise<FolioDocumentMeta[]> {
  const metas = await idbGetAll<FolioDocumentMeta>(STORE_LIBRARY);
  return metas.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

export async function deleteDocumentCompletely(docHash: string): Promise<void> {
  await Promise.all([
    idbDelete(STORE_DOCS, docHash),
    idbDelete(STORE_LIBRARY, docHash),
    idbDelete(STORE_SIDECARS, docHash),
    idbDelete(STORE_SEARCH, docHash),
    invokeTauri('delete_document_index', { docHash }),
  ]);
}

export async function loadSidecar(docHash: string): Promise<DocumentSidecar> {
  const tauriJson = await invokeTauri<string | null>('read_sidecar', { docHash });
  if (tauriJson) {
    try {
      const parsed = JSON.parse(tauriJson) as DocumentSidecar;
      await idbSet(STORE_SIDECARS, docHash, parsed);
      return parsed;
    } catch {
      // fall through to IndexedDB
    }
  }
  const local = await idbGet<DocumentSidecar>(STORE_SIDECARS, docHash);
  return local ?? createEmptySidecar(docHash);
}

export async function saveSidecar(sidecar: DocumentSidecar): Promise<void> {
  const payload: DocumentSidecar = { ...sidecar, updatedAt: Date.now() };
  await idbSet(STORE_SIDECARS, sidecar.docHash, payload);
  await invokeTauri('write_sidecar', {
    docHash: sidecar.docHash,
    payload: JSON.stringify(payload),
  });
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
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SEARCH, 'readwrite');
    tx.objectStore(STORE_SEARCH).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  await invokeTauri('clear_search_index', {});
}
