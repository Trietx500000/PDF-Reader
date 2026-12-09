import { getPlatformInfoSync, resolveRuntimeOs } from '@/lib/platform';
import { isTauriRuntime } from '@/lib/storage';

export interface ImportedPdfPayload {
  fileName: string;
  bytes: Uint8Array;
}

function extractFileNameFromUri(uriOrPath: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(uriOrPath);
    } catch {
      return uriOrPath;
    }
  })();
  const tail = decoded.split(/[\\/:]/).filter(Boolean).pop() ?? 'Document.pdf';
  return tail.toLowerCase().endsWith('.pdf') ? tail : `${tail}.pdf`;
}

/**
 * Opens PDF files using Tauri dialog + fs (supporting Android scoped storage `content://` URIs)
 * with graceful fallback to standard HTML `<input type="file" accept="application/pdf">` in Web preview.
 */
export async function pickPdfFiles(
  fallbackInput?: HTMLInputElement | null
): Promise<ImportedPdfPayload[] | null> {
  if (!isTauriRuntime()) {
    fallbackInput?.click();
    return null;
  }

  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const { readFile } = await import('@tauri-apps/plugin-fs');

    const selection = await open({
      multiple: true,
      filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
    });

    if (!selection) {
      return [];
    }

    const paths = Array.isArray(selection) ? selection : [selection];
    const results: ImportedPdfPayload[] = [];
    for (const p of paths) {
      const bytes = await readFile(p);
      results.push({
        fileName: extractFileNameFromUri(p),
        bytes,
      });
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
export async function openLaunchPdfsFromHost(): Promise<ImportedPdfPayload[]> {
  if (!isTauriRuntime()) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const refs = await invoke<LaunchPdfRef[]>('take_launch_pdf_paths');
    if (!Array.isArray(refs) || refs.length === 0) return [];

    const results: ImportedPdfPayload[] = [];
    for (const entry of refs) {
      if (!entry?.id) continue;
      try {
        const raw = await invoke<ArrayBuffer | number[] | Uint8Array>(
          'read_launch_pdf_bytes',
          { id: entry.id }
        );
        const bytes =
          raw instanceof Uint8Array
            ? raw
            : raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : new Uint8Array(raw);
        if (bytes.byteLength > 0) {
          results.push({
            fileName: extractFileNameFromUri(entry.fileName || 'Document.pdf'),
            bytes,
          });
        }
      } catch {
        // Skip unreadable or oversized launch file without blocking startup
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
export function openLaunchPdfsOnce(): Promise<ImportedPdfPayload[]> {
  if (!initialLaunchPromise) {
    initialLaunchPromise = openLaunchPdfsFromHost();
  }
  return initialLaunchPromise;
}

/**
 * Listens for OS file-open events emitted while the app is already running.
 */
export async function listenForHostOpenedPdfs(
  onPdfs: (payloads: ImportedPdfPayload[]) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen('folio://launch-pdfs', async () => {
      const payloads = await openLaunchPdfsFromHost();
      if (payloads.length > 0) {
        onPdfs(payloads);
      }
    });
    return unlisten;
  } catch {
    return () => {};
  }
}
