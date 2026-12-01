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

/**
 * Exports flattened PDF bytes safely on Desktop Tauri, Android/iOS (SAF Save / Share Sheet / Downloads),
 * and standard Web browser Blob downloads.
 */
export async function saveExportedPdf(
  pdfBytes: Uint8Array,
  outputFileName: string
): Promise<void> {
  const copy = new Uint8Array(pdfBytes.byteLength);
  copy.set(pdfBytes);

  if (isTauriRuntime()) {
    const os = await resolveRuntimeOs();
    const isMobile = os === 'android' || os === 'ios';

    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { writeFile } = await import('@tauri-apps/plugin-fs');
      const target = await save({
        defaultPath: outputFileName,
        filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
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
        const pdfFile = new File([copy.buffer], outputFileName, {
          type: 'application/pdf',
        });
        if (
          typeof navigator !== 'undefined' &&
          typeof navigator.share === 'function' &&
          typeof navigator.canShare === 'function' &&
          navigator.canShare({ files: [pdfFile] })
        ) {
          await navigator.share({ files: [pdfFile], title: outputFileName });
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
  const blob = new Blob([copy.buffer], { type: 'application/pdf' });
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
