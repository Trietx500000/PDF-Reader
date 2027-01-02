import { getPlatformInfoSync, resolveRuntimeOs } from '@/lib/platform';
import { isTauriRuntime } from '@/lib/storage';

export const MAX_DISK_PDF_BYTES = 2000 * 1024 * 1024;
export const STREAM_INGEST_THRESHOLD_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 1024 * 1024;

export type ImportedPdfPayload =
  | {
      kind?: 'memory';
      fileName: string;
      bytes: Uint8Array;
    }
  | {
      kind: 'disk';
      fileName: string;
      docHash: string;
      byteLength: number;
    }
  | {
      kind: 'error';
      fileName: string;
      message: string;
    };

interface IngestedPdfInfo {
  docHash: string;
  byteLength: number;
}

interface LaunchIngestedPdf {
  docHash: string;
  fileName: string;
  byteLength: number;
}

export async function streamBlobToDiskStore(
  file: Blob,
  totalBytes: number
): Promise<IngestedPdfInfo> {
  const { invoke } = await import('@tauri-apps/api/core');
  const sessionId = await invoke<string>('begin_pdf_ingest', { totalBytes });
  try {
    for (let off = 0; off < totalBytes; off += STREAM_CHUNK_BYTES) {
      const slice = file.slice(off, Math.min(totalBytes, off + STREAM_CHUNK_BYTES));
      const chunk = new Uint8Array(await slice.arrayBuffer());
      await invoke('append_pdf_ingest_chunk', chunk, {
        headers: { 'x-ingest-session': sessionId },
      });
    }
    return await invoke<IngestedPdfInfo>('finish_pdf_ingest', { sessionId });
  } catch (err) {
    void invoke('abort_pdf_ingest', { sessionId }).catch(() => {});
    throw err;
  }
}

async function streamFsHandleToDiskStore(
  filePath: string,
  totalBytes: number
): Promise<IngestedPdfInfo> {
  const { invoke } = await import('@tauri-apps/api/core');
  const { open } = await import('@tauri-apps/plugin-fs');
  const handle = await open(filePath, { read: true });
  const sessionId = await invoke<string>('begin_pdf_ingest', { totalBytes });
  const buf = new Uint8Array(STREAM_CHUNK_BYTES);
  try {
    while (true) {
      const bytesRead = await handle.read(buf);
      if (bytesRead === null) break;
      if (bytesRead === 0) continue;
      const chunk = bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead);
      await invoke('append_pdf_ingest_chunk', chunk, {
        headers: { 'x-ingest-session': sessionId },
      });
    }
    return await invoke<IngestedPdfInfo>('finish_pdf_ingest', { sessionId });
  } catch (err) {
    void invoke('abort_pdf_ingest', { sessionId }).catch(() => {});
    throw err;
  } finally {
    await handle.close().catch(() => {});
  }
}

export function extractFileNameFromUri(uriOrPath: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(uriOrPath);
    } catch {
      return uriOrPath;
    }
  })();
  const tail = decoded.split(/[\\/:]/).filter(Boolean).pop() ?? 'Document.pdf';
  const lower = tail.toLowerCase();
  if (lower.endsWith('.pdf') || lower.endsWith('.epub')) return tail;
  return `${tail}.pdf`;
}

export function buildPickerOptionsForOs(os: string): {
  multiple: boolean;
  filters?: { name: string; extensions: string[] }[];
} {
  // Android SAF interprets `filters[].extensions` as MIME types (passing bare
  // 'pdf'/'epub' grays out files, while explicit MIME types resolve cleanly
  // across Android 7–15 / Xiaomi HyperOS document providers).
  if (os === 'android') {
    return {
      multiple: true,
      filters: [
        {
          name: 'PDF & EPUB Documents',
          extensions: [
            'application/pdf',
            'application/epub+zip',
            'application/octet-stream',
          ],
        },
      ],
    };
  }
  return {
    multiple: true,
    filters: [{ name: 'PDF & EPUB Documents', extensions: ['pdf', 'epub'] }],
  };
}

/**
 * Opens PDF files using Tauri dialog + fs (supporting Android scoped storage `content://` URIs)
 * with graceful fallback to standard HTML `<input type="file" accept="application/pdf">` in Web preview.
 */
export async function pickPdfFiles(
  fallbackInput?: HTMLInputElement | null,
  opts?: { copyToStore?: boolean }
): Promise<ImportedPdfPayload[] | null> {
  if (!isTauriRuntime()) {
    fallbackInput?.click();
    return null;
  }

  // On Desktop Tauri, let Rust dialog pick & stream-hash/link zero-copy without copying to IPC
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const desktopResults = await invoke<
      { ok?: LaunchIngestedPdf | null; error?: string | null }[]
    >('pick_and_ingest_desktop_pdfs', {
      copyToStore: Boolean(opts?.copyToStore),
    });
    if (Array.isArray(desktopResults)) {
      return desktopResults.flatMap((entry): ImportedPdfPayload[] => {
        if (entry?.ok) {
          return [
            {
              kind: 'disk',
              fileName: extractFileNameFromUri(entry.ok.fileName || 'Document.pdf'),
              docHash: entry.ok.docHash,
              byteLength: entry.ok.byteLength,
            },
          ];
        }
        if (entry?.error) {
          return [{ kind: 'error', fileName: 'Document.pdf', message: entry.error }];
        }
        return [];
      });
    }
  } catch {
    // Expected on mobile/Android content:// picker; continue to plugin-fs fallback below
  }

  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const { readFile, stat } = await import('@tauri-apps/plugin-fs');
    const os = await resolveRuntimeOs();
    const pickerOptions = buildPickerOptionsForOs(os);

    let selection: string | string[] | null;
    try {
      selection = await open(pickerOptions);
    } catch {
      if (os === 'android' && pickerOptions.filters) {
        try {
          selection = await open({ multiple: true });
        } catch {
          fallbackInput?.click();
          return null;
        }
      } else {
        fallbackInput?.click();
        return null;
      }
    }

    if (!selection) {
      return [];
    }

    const { invoke } = await import('@tauri-apps/api/core');
    const paths = Array.isArray(selection) ? selection : [selection];
    const results: ImportedPdfPayload[] = [];
    for (const p of paths) {
      const fileName = extractFileNameFromUri(p);
      try {
        try {
          const ingested = await invoke<IngestedPdfInfo>('ingest_picked_uri', {
            uriOrPath: p,
          });
          results.push({
            kind: 'disk',
            fileName,
            docHash: ingested.docHash,
            byteLength: ingested.byteLength,
          });
          continue;
        } catch {
          // Fall back to @tauri-apps/plugin-fs stat/open/readFile if direct Rust URI open is unavailable
        }

        let knownSize: number | null = null;
        try {
          const info = await stat(p);
          knownSize = info.size;
        } catch {
          // Some Android content:// URI providers omit stat metadata; fall through to readFile
        }
        if (knownSize === 0) {
          results.push({
            kind: 'error',
            fileName,
            message: 'Cannot import an empty PDF file (0 bytes).',
          });
          continue;
        }
        if (knownSize !== null && knownSize > MAX_DISK_PDF_BYTES) {
          results.push({
            kind: 'error',
            fileName,
            message: `PDF exceeds the maximum supported size (${Math.round(MAX_DISK_PDF_BYTES / (1024 * 1024))} MB).`,
          });
          continue;
        }
        if (knownSize !== null && knownSize > STREAM_INGEST_THRESHOLD_BYTES) {
          try {
            const ingested = await streamFsHandleToDiskStore(p, knownSize);
            results.push({
              kind: 'disk',
              fileName,
              docHash: ingested.docHash,
              byteLength: ingested.byteLength,
            });
            continue;
          } catch {
            // Fall through to direct readFile when content:// stream handles fail
          }
        }

        const bytes = await readFile(p);
        if (bytes.byteLength === 0) {
          results.push({
            kind: 'error',
            fileName,
            message: 'Cannot import an empty document (0 bytes).',
          });
          continue;
        }
        if (bytes.byteLength > STREAM_INGEST_THRESHOLD_BYTES) {
          const copy = bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength
          ) as ArrayBuffer;
          const ingested = await streamBlobToDiskStore(
            new Blob([copy]),
            bytes.byteLength
          );
          results.push({
            kind: 'disk',
            fileName,
            docHash: ingested.docHash,
            byteLength: ingested.byteLength,
          });
        } else {
          results.push({
            kind: 'memory',
            fileName,
            bytes,
          });
        }
      } catch (err) {
        results.push({
          kind: 'error',
          fileName,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  } catch {
    fallbackInput?.click();
    return null;
  }
}

export interface ExportFileKindOptions {
  mimeType: string;
  filterName: string;
  extensions: string[];
}

/**
 * Saves arbitrary exported binary bytes cleanly on Desktop Tauri, Android/iOS
 * (SAF Save / Share Sheet / Downloads), and standard Web browser Blob downloads.
 */
export async function saveExportedFile(
  bytes: Uint8Array,
  outputFileName: string,
  kind: ExportFileKindOptions
): Promise<void> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);

  if (isTauriRuntime()) {
    const os = await resolveRuntimeOs();
    const isMobile = os === 'android' || os === 'ios';

    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { writeFile } = await import('@tauri-apps/plugin-fs');
      const target = await save({
        defaultPath: outputFileName,
        filters: [{ name: kind.filterName, extensions: kind.extensions }],
      });
      if (target) {
        await writeFile(target, copy);
        return;
      }
      // On desktop, user cancelling the Save dialog should not force a download
      if (!isMobile) return;
    } catch {
      // Continue to mobile share / downloads / blob fallback
    }

    if (isMobile) {
      // Android / iOS native Share Sheet fallback
      try {
        const exportFile = new File([copy.buffer], outputFileName, {
          type: kind.mimeType,
        });
        if (
          typeof navigator !== 'undefined' &&
          typeof navigator.share === 'function' &&
          typeof navigator.canShare === 'function' &&
          navigator.canShare({ files: [exportFile] })
        ) {
          await navigator.share({ files: [exportFile], title: outputFileName });
          return;
        }
      } catch {
        // Ignore share cancellation/error and try Downloads folder
      }

      try {
        const { BaseDirectory, writeFile } = await import('@tauri-apps/plugin-fs');
        await writeFile(outputFileName, copy, { baseDir: BaseDirectory.Download });
        return;
      } catch {
        // Fall through to Blob download
      }
    }
  }

  // Standard Web / WebView Blob download fallback
  const blob = new Blob([copy.buffer], { type: kind.mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = outputFileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);

  void getPlatformInfoSync();
}

/**
 * Exports flattened PDF bytes safely on Desktop Tauri, Android/iOS (SAF Save / Share Sheet / Downloads),
 * and standard Web browser Blob downloads.
 */
export async function saveExportedPdf(
  pdfBytes: Uint8Array,
  outputFileName: string
): Promise<void> {
  await saveExportedFile(pdfBytes, outputFileName, {
    mimeType: 'application/pdf',
    filterName: 'PDF Document',
    extensions: ['pdf'],
  });
}

interface LaunchPdfRef {
  id: string;
  fileName: string;
}

/**
 * Reads any PDF files queued by the OS when launching Folio (e.g. Windows
 * File Explorer "Open with" / default PDF association) via handle-scoped binary Tauri IPC.
 */
export async function openLaunchPdfsFromHost(
  copyToStore = false
): Promise<ImportedPdfPayload[]> {
  if (!isTauriRuntime()) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const refs = await invoke<LaunchPdfRef[]>('take_launch_pdf_paths');
    if (!Array.isArray(refs) || refs.length === 0) return [];

    const results: ImportedPdfPayload[] = [];
    for (const entry of refs) {
      if (!entry?.id) continue;
      const fileName = extractFileNameFromUri(entry.fileName || 'Document.pdf');
      try {
        const ingested = await invoke<LaunchIngestedPdf>('ingest_launch_pdf_by_id', {
          id: entry.id,
          copyToStore,
        });
        if (ingested?.docHash && ingested.byteLength > 0) {
          results.push({
            kind: 'disk',
            fileName: extractFileNameFromUri(ingested.fileName || fileName),
            docHash: ingested.docHash,
            byteLength: ingested.byteLength,
          });
        }
      } catch (err) {
        results.push({
          kind: 'error',
          fileName,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

let initialLaunchPromise: Promise<ImportedPdfPayload[]> | null = null;

/**
 * Fetches initial CLI/host launch PDFs once per page session so React StrictMode
 * double-mounts cannot accidentally drain and lose launch files.
 */
export function openLaunchPdfsOnce(copyToStore = false): Promise<ImportedPdfPayload[]> {
  if (!initialLaunchPromise) {
    initialLaunchPromise = openLaunchPdfsFromHost(copyToStore);
  }
  return initialLaunchPromise;
}

/**
 * Listens for OS file-open events emitted while the app is already running.
 */
export async function listenForHostOpenedPdfs(
  onPdfs: (payloads: ImportedPdfPayload[]) => void,
  getCopyToStore?: () => boolean
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen('folio://launch-pdfs', async () => {
      const payloads = await openLaunchPdfsFromHost(Boolean(getCopyToStore?.()));
      if (payloads.length > 0) {
        onPdfs(payloads);
      }
    });
    return unlisten;
  } catch {
    return () => {};
  }
}
