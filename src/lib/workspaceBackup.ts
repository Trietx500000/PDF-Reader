import type { AppPreferences, DocumentSidecar, FolioDocumentMeta } from '@/types/folio';
import {
  ASSET_URI_PREFIX,
  dehydrateAssetRefSync,
  dehydrateSidecarSnapshot,
  isTauriRuntime,
  loadAllDocumentMetas,
  loadCollections,
  loadPreferences,
  loadSidecar,
  normalizeSidecar,
  saveCollections,
  saveDocumentMeta,
  savePreferences,
  saveSidecar,
} from '@/lib/storage';
import { DEFAULT_PREFERENCES } from '@/lib/themes';
import { saveExportedFile } from '@/lib/fileBridge';
import { buildZipArchive, parseZipArchive, type ZipEntryInput } from '@/lib/zipBuilder';

export interface WorkspaceBackupManifest {
  format: 'folio-workspace-backup';
  version: 1;
  exportedAt: number;
  docCount: number;
  assetCount: number;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(bin);
}

function assetMime(assetId: string): string {
  if (assetId.endsWith('.jpg')) return 'image/jpeg';
  if (assetId.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

async function readAssetBytesForBackup(refUrl: string): Promise<{ assetId: string; bytes: Uint8Array } | null> {
  if (!refUrl.startsWith(ASSET_URI_PREFIX) || !isTauriRuntime()) return null;
  const assetId = refUrl.slice(ASSET_URI_PREFIX.length);
  if (!assetId) return null;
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
    return bytes.byteLength > 0 ? { assetId, bytes } : null;
  } catch {
    return null;
  }
}

export async function exportWorkspaceBackupBytes(): Promise<{
  bytes: Uint8Array;
  docCount: number;
  assetCount: number;
}> {
  const encoder = new TextEncoder();
  const [preferences, collections, library] = await Promise.all([
    loadPreferences(),
    loadCollections(),
    loadAllDocumentMetas(),
  ]);

  const assetEntries = new Map<string, Uint8Array>();
  const exportedLibrary: FolioDocumentMeta[] = [];
  const entries: ZipEntryInput[] = [];

  const collectAsset = async (rawUrl?: string): Promise<string | undefined> => {
    if (!rawUrl) return rawUrl;
    const canonical = dehydrateAssetRefSync(rawUrl);
    if (canonical.startsWith(ASSET_URI_PREFIX)) {
      const assetId = canonical.slice(ASSET_URI_PREFIX.length);
      if (!assetEntries.has(assetId)) {
        const fetched = await readAssetBytesForBackup(canonical);
        if (fetched) assetEntries.set(fetched.assetId, fetched.bytes);
      }
    }
    return canonical;
  };

  for (const doc of library) {
    const thumbRef = await collectAsset(doc.thumbnailDataUrl);
    exportedLibrary.push(
      thumbRef !== doc.thumbnailDataUrl ? { ...doc, thumbnailDataUrl: thumbRef } : doc
    );

    const rawSidecar = await loadSidecar(doc.docHash);
    const dehydrated = await dehydrateSidecarSnapshot(rawSidecar);
    for (const im of dehydrated.images) await collectAsset(im.dataUrl);
    for (const fp of dehydrated.formulaPeeks) await collectAsset(fp.dataUrl);

    entries.push({
      name: `sidecars/${doc.docHash}.notes.json`,
      bytes: encoder.encode(JSON.stringify(dehydrated, null, 2)),
    });
  }

  for (const [assetId, bytes] of assetEntries.entries()) {
    entries.push({
      name: `assets/${assetId}`,
      bytes,
    });
  }

  const manifest: WorkspaceBackupManifest = {
    format: 'folio-workspace-backup',
    version: 1,
    exportedAt: Date.now(),
    docCount: exportedLibrary.length,
    assetCount: assetEntries.size,
  };

  entries.unshift(
    { name: 'manifest.json', bytes: encoder.encode(JSON.stringify(manifest, null, 2)) },
    { name: 'preferences.json', bytes: encoder.encode(JSON.stringify(preferences, null, 2)) },
    {
      name: 'collections.json',
      bytes: encoder.encode(JSON.stringify(collections ?? [], null, 2)),
    },
    { name: 'library.json', bytes: encoder.encode(JSON.stringify(exportedLibrary, null, 2)) }
  );

  return {
    bytes: buildZipArchive(entries),
    docCount: exportedLibrary.length,
    assetCount: assetEntries.size,
  };
}

export async function exportWorkspaceBackupZip(): Promise<{ docCount: number; assetCount: number }> {
  const { bytes, docCount, assetCount } = await exportWorkspaceBackupBytes();
  const stamp = new Date().toISOString().slice(0, 10);
  await saveExportedFile(bytes, `Folio-Workspace-Backup-${stamp}.zip`, {
    mimeType: 'application/zip',
    filterName: 'Folio Workspace Backup',
    extensions: ['zip'],
  });
  return { docCount, assetCount };
}

const SENSITIVE_HOST_PREF_KEYS = new Set<keyof AppPreferences>([
  'ocrCustomRuntimePath',
  'ocrCustomModelPath',
  'ocrLocalEndpointUrl',
]);

const SAFE_DOC_HASH_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;

export function isSafeDocHash(hash: unknown): hash is string {
  return typeof hash === 'string' && SAFE_DOC_HASH_RE.test(hash);
}

export function isSafeRestoredAssetUrl(val: unknown): val is string {
  if (typeof val !== 'string' || !val) return false;
  if (val.startsWith(ASSET_URI_PREFIX)) {
    const id = val.slice(ASSET_URI_PREFIX.length);
    return /^[a-f0-9]{64}\.(png|jpg|webp|bin)$/i.test(id);
  }
  return SAFE_DATA_IMAGE_RE.test(val);
}

export function sanitizeRestoredPreferences(
  parsed: unknown,
  existing: AppPreferences = DEFAULT_PREFERENCES
): AppPreferences {
  const result: AppPreferences = { ...DEFAULT_PREFERENCES };
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const defaults = DEFAULT_PREFERENCES as unknown as Record<string, unknown>;
    const out = result as unknown as Record<string, unknown>;
    for (const key of Object.keys(defaults)) {
      if (SENSITIVE_HOST_PREF_KEYS.has(key as keyof AppPreferences)) continue;
      if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
      const incoming = rec[key];
      const expectedType = typeof defaults[key];
      if (typeof incoming === expectedType) {
        if (expectedType === 'number' && !Number.isFinite(incoming as number)) continue;
        out[key] = incoming;
      }
    }
  }
  // Always preserve host-local OCR paths and network endpoints from local settings
  result.ocrCustomRuntimePath = existing.ocrCustomRuntimePath;
  result.ocrCustomModelPath = existing.ocrCustomModelPath;
  result.ocrLocalEndpointUrl = existing.ocrLocalEndpointUrl;
  return result;
}

export async function restoreWorkspaceBackupBytes(zipBytes: Uint8Array): Promise<{
  importedDocs: number;
  importedSidecars: number;
  preferencesUpdated: boolean;
}> {
  const decoder = new TextDecoder();
  const entries = await parseZipArchive(zipBytes);
  const byName = new Map(entries.map((e) => [e.name, e.bytes]));

  const manifestRaw = byName.get('manifest.json');
  if (manifestRaw) {
    const manifest = JSON.parse(decoder.decode(manifestRaw)) as Partial<WorkspaceBackupManifest>;
    if (manifest.format !== 'folio-workspace-backup') {
      throw new Error('Selected archive is not a valid Folio backup');
    }
  } else if (!byName.has('library.json') && !byName.has('preferences.json')) {
    throw new Error('Archive does not contain Folio workspace metadata');
  }

  const webAssetDataUrls = new Map<string, string>();
  const rehydratedAssetRefs = new Map<string, string>();
  for (const [name, bytes] of byName.entries()) {
    if (!name.startsWith('assets/')) continue;
    const assetId = name.slice('assets/'.length);
    const ext = assetId.split('.').pop()?.toLowerCase() ?? 'png';
    if (isTauriRuntime()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const savedId = await invoke<string>('store_binary_asset', bytes, {
          headers: { 'x-asset-ext': ext },
        });
        rehydratedAssetRefs.set(`${ASSET_URI_PREFIX}${assetId}`, `${ASSET_URI_PREFIX}${savedId}`);
      } catch {
        const dataUrl = `data:${assetMime(assetId)};base64,${uint8ToBase64(bytes)}`;
        webAssetDataUrls.set(`${ASSET_URI_PREFIX}${assetId}`, dataUrl);
      }
    } else {
      const dataUrl = `data:${assetMime(assetId)};base64,${uint8ToBase64(bytes)}`;
      webAssetDataUrls.set(`${ASSET_URI_PREFIX}${assetId}`, dataUrl);
    }
  }

  const resolveRestoredUrl = (val?: string): string | undefined => {
    if (!val) return undefined;
    const mapped = rehydratedAssetRefs.get(val) ?? webAssetDataUrls.get(val) ?? val;
    return isSafeRestoredAssetUrl(mapped) ? mapped : undefined;
  };

  let preferencesUpdated = false;
  const prefsRaw = byName.get('preferences.json');
  if (prefsRaw) {
    const parsedPrefs = JSON.parse(decoder.decode(prefsRaw)) as unknown;
    const existingPrefs = await loadPreferences();
    await savePreferences(sanitizeRestoredPreferences(parsedPrefs, existingPrefs));
    preferencesUpdated = true;
  }

  const colsRaw = byName.get('collections.json');
  if (colsRaw) {
    const incomingCols = JSON.parse(decoder.decode(colsRaw)) as unknown;
    if (Array.isArray(incomingCols)) {
      const existing = (await loadCollections()) ?? [];
      const merged = Array.from(
        new Set([...existing, ...incomingCols.filter((c): c is string => typeof c === 'string')])
      );
      await saveCollections(merged);
    }
  }

  let importedDocs = 0;
  const libRaw = byName.get('library.json');
  if (libRaw) {
    const parsedDocs = JSON.parse(decoder.decode(libRaw)) as unknown;
    const incomingDocs = Array.isArray(parsedDocs) ? (parsedDocs as FolioDocumentMeta[]) : [];
    const existingByHash = new Map((await loadAllDocumentMetas()).map((d) => [d.docHash, d]));
    for (const doc of incomingDocs) {
      if (!doc || !isSafeDocHash(doc.docHash)) continue;
      const existing = existingByHash.get(doc.docHash);
      if (!existing || (doc.lastOpenedAt ?? 0) >= (existing.lastOpenedAt ?? 0)) {
        const cleaned: FolioDocumentMeta = {
          ...doc,
          thumbnailDataUrl: resolveRestoredUrl(doc.thumbnailDataUrl),
        };
        await saveDocumentMeta(cleaned);
        importedDocs += 1;
      }
    }
  }

  let importedSidecars = 0;
  for (const [name, bytes] of byName.entries()) {
    if (!name.startsWith('sidecars/') || !name.endsWith('.notes.json')) continue;
    const docHash = name.slice('sidecars/'.length, -'.notes.json'.length);
    if (!isSafeDocHash(docHash)) continue;

    const rawObj = JSON.parse(decoder.decode(bytes)) as Partial<DocumentSidecar>;
    const normalized = normalizeSidecar(docHash, rawObj);
    const resolvedSidecar: DocumentSidecar = {
      ...normalized,
      images: normalized.images
        .map((im) => {
          const safeUrl = resolveRestoredUrl(im.dataUrl);
          return safeUrl ? { ...im, dataUrl: safeUrl } : null;
        })
        .filter((im): im is NonNullable<typeof im> => im !== null),
      formulaPeeks: normalized.formulaPeeks
        .map((fp) => {
          const safeUrl = resolveRestoredUrl(fp.dataUrl);
          return safeUrl ? { ...fp, dataUrl: safeUrl } : null;
        })
        .filter((fp): fp is NonNullable<typeof fp> => fp !== null),
    };

    const existing = await loadSidecar(docHash);
    const hasLocalActivity =
      existing.highlights.length > 0 ||
      existing.strokes.length > 0 ||
      existing.textBoxes.length > 0 ||
      existing.mathNodes.length > 0 ||
      existing.noteBoxes.length > 0 ||
      existing.stamps.length > 0 ||
      existing.whiteouts.length > 0 ||
      existing.images.length > 0;

    if (!hasLocalActivity || resolvedSidecar.updatedAt >= existing.updatedAt) {
      await saveSidecar(resolvedSidecar);
      importedSidecars += 1;
    }
  }

  return { importedDocs, importedSidecars, preferencesUpdated };
}
