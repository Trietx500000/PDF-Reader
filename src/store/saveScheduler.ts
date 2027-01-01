import type { DocumentSidecar, FolioDocumentMeta } from '@/types/folio';
import {
  awaitPendingStorageWrites,
  saveDocumentMeta,
  saveSidecar,
} from '@/lib/storage';

interface SaveSchedulerStateSnapshot {
  library: FolioDocumentMeta[];
  sidecars: Record<string, DocumentSidecar>;
  activeDocHash: string | null;
}

const sidecarSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const metaSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
let getSnapshot: (() => SaveSchedulerStateSnapshot) | null = null;
let deskIdleEvictTimer: ReturnType<typeof setTimeout> | null = null;

export function registerSaveSchedulerState(
  getter: () => SaveSchedulerStateSnapshot
): void {
  getSnapshot = getter;
}

export function cancelPendingMetaSave(docHash: string): void {
  const existing = metaSaveTimers.get(docHash);
  if (existing) {
    clearTimeout(existing);
    metaSaveTimers.delete(docHash);
  }
}

export function cancelPendingSave(docHash: string): void {
  const existing = sidecarSaveTimers.get(docHash);
  if (existing) {
    clearTimeout(existing);
    sidecarSaveTimers.delete(docHash);
  }
  cancelPendingMetaSave(docHash);
}

export function scheduleSaveSidecar(sidecar: DocumentSidecar): void {
  const existing = sidecarSaveTimers.get(sidecar.docHash);
  if (existing) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    sidecarSaveTimers.delete(sidecar.docHash);
    void saveSidecar(sidecar);
  }, 180);
  sidecarSaveTimers.set(sidecar.docHash, timer);
}

export function scheduleSaveDocumentMeta(docHash: string): void {
  cancelPendingMetaSave(docHash);
  const timer = setTimeout(() => {
    metaSaveTimers.delete(docHash);
    const liveMeta = getSnapshot?.().library.find((d) => d.docHash === docHash);
    if (liveMeta) {
      void saveDocumentMeta(liveMeta);
    }
  }, 600);
  metaSaveTimers.set(docHash, timer);
}

export function cancelDeskIdleEvict(): void {
  if (deskIdleEvictTimer) {
    clearTimeout(deskIdleEvictTimer);
    deskIdleEvictTimer = null;
  }
}

export function scheduleDeskIdleEvict(onIdle: () => void, delayMs = 15_000): void {
  cancelDeskIdleEvict();
  deskIdleEvictTimer = setTimeout(() => {
    deskIdleEvictTimer = null;
    onIdle();
  }, delayMs);
}

/**
 * Cancels all pending debounced sidecar and metadata save timers and persists
 * latest sidecar + document metadata immediately (used before window close / tab hide).
 */
export async function flushPendingSaves(): Promise<void> {
  const state = getSnapshot?.();
  if (!state) {
    await awaitPendingStorageWrites();
    return;
  }
  const pendingSidecars = Array.from(sidecarSaveTimers.keys());
  const pendingMetas = Array.from(metaSaveTimers.keys());
  const flushedMetaHashes = new Set<string>();
  const writes: Promise<void>[] = [];

  for (const hash of pendingSidecars) {
    const existing = sidecarSaveTimers.get(hash);
    if (existing) {
      clearTimeout(existing);
      sidecarSaveTimers.delete(hash);
    }
    const sidecar = state.sidecars[hash];
    if (sidecar) {
      writes.push(saveSidecar(sidecar));
    }
  }

  for (const hash of pendingMetas) {
    cancelPendingMetaSave(hash);
    const meta = state.library.find((d) => d.docHash === hash);
    if (meta) {
      flushedMetaHashes.add(hash);
      writes.push(saveDocumentMeta(meta));
    }
  }

  if (state.activeDocHash && !flushedMetaHashes.has(state.activeDocHash)) {
    const activeMeta = state.library.find((d) => d.docHash === state.activeDocHash);
    if (activeMeta) {
      writes.push(saveDocumentMeta(activeMeta));
    }
  }

  if (writes.length > 0) {
    await Promise.allSettled(writes);
  }
  await awaitPendingStorageWrites();
}
