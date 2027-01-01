import type { DocumentSidecar, FolioDocumentMeta } from '@/types/folio';
import { isTauriRuntime } from '@/lib/platform';

export const ASSET_URI_PREFIX = 'folio-asset://';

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

export async function dehydrateMetaForDisk(
  meta: FolioDocumentMeta
): Promise<FolioDocumentMeta> {
  if (!meta.thumbnailDataUrl) return meta;
  const ref = await externalizeDataUrlToAsset(meta.thumbnailDataUrl);
  return ref === meta.thumbnailDataUrl ? meta : { ...meta, thumbnailDataUrl: ref };
}

export async function hydrateMetaFromDisk(
  meta: FolioDocumentMeta
): Promise<FolioDocumentMeta> {
  if (!meta.thumbnailDataUrl || !meta.thumbnailDataUrl.startsWith(ASSET_URI_PREFIX)) {
    return meta;
  }
  const blobUrl = await hydrateAssetRef(meta.thumbnailDataUrl);
  return { ...meta, thumbnailDataUrl: blobUrl };
}

export async function externalizeSidecarAssets(
  sidecar: DocumentSidecar
): Promise<DocumentSidecar> {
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

export async function hydrateSidecarAssets(
  sidecar: DocumentSidecar
): Promise<DocumentSidecar> {
  const needsImg = sidecar.images.some((im) => im.dataUrl.startsWith(ASSET_URI_PREFIX));
  const needsPeek = sidecar.formulaPeeks.some((fp) =>
    fp.dataUrl.startsWith(ASSET_URI_PREFIX)
  );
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
