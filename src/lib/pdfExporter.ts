import type { DocumentSidecar, FolioDocumentMeta, PageEntry } from '@/types/folio';
import { saveExportedFile } from '@/lib/fileBridge';
import { buildZipArchive } from '@/lib/zipBuilder';
import {
  normalizeExportFileName,
  resolveSelectedPageEntries,
  type PdfExportOptions,
} from '@/lib/export/types';
import { buildFlattenedPdfBytes } from '@/lib/export/pdfBuilder';
import { renderEntryToPngBytes } from '@/lib/export/canvasRenderer';
import { releaseCanvas } from '@/lib/export/helpers';

export * from '@/lib/export/types';
export { buildFlattenedPdfBytes } from '@/lib/export/pdfBuilder';
export { renderEntryToCanvas } from '@/lib/export/canvasRenderer';

export function buildSidecarBackupBytes(
  docHash: string,
  sidecar: DocumentSidecar,
  meta?: FolioDocumentMeta
): Uint8Array {
  const payload = {
    app: 'Folio',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    docHash,
    title: meta?.title ?? sidecar.docHash,
    fileName: meta?.fileName ?? `${docHash}.pdf`,
    pageCount: meta?.pageCount ?? 1,
    sidecar,
  };
  return new TextEncoder().encode(JSON.stringify(payload, null, 2));
}

export async function executeExportWithOptions(
  docHash: string,
  pageEntries: PageEntry[],
  sidecar: DocumentSidecar,
  options: PdfExportOptions
): Promise<{ fileName: string; byteLength: number; pageCount: number }> {
  const targetEntries = resolveSelectedPageEntries(pageEntries, sidecar, options);
  const finalFileName = normalizeExportFileName(
    options.fileName,
    options.format,
    targetEntries.length
  );

  if (options.format === 'sidecar-json') {
    const jsonBytes = buildSidecarBackupBytes(docHash, sidecar, options.meta);
    await saveExportedFile(jsonBytes, finalFileName, {
      mimeType: 'application/json',
      filterName: 'Folio Notes Backup',
      extensions: ['json'],
    });
    return {
      fileName: finalFileName,
      byteLength: jsonBytes.byteLength,
      pageCount: pageEntries.length,
    };
  }

  if (options.format === 'png-zip') {
    if (targetEntries.length === 0) {
      throw new Error('No pages matched the selected export range.');
    }
    if (targetEntries.length === 1) {
      const png = await renderEntryToPngBytes(docHash, targetEntries[0], 1, 1, sidecar, options);
      await saveExportedFile(png, finalFileName, {
        mimeType: 'image/png',
        filterName: 'PNG Image',
        extensions: ['png'],
      });
      return { fileName: finalFileName, byteLength: png.byteLength, pageCount: 1 };
    }

    const scratchPdfCanvas =
      typeof document !== 'undefined' ? document.createElement('canvas') : undefined;
    const scratchOutCanvas =
      typeof document !== 'undefined' ? document.createElement('canvas') : undefined;
    const zipEntries: { name: string; bytes: Uint8Array }[] = [];
    try {
      for (let i = 0; i < targetEntries.length; i++) {
        const png = await renderEntryToPngBytes(
          docHash,
          targetEntries[i],
          i + 1,
          targetEntries.length,
          sidecar,
          options,
          scratchPdfCanvas,
          scratchOutCanvas
        );
        zipEntries.push({
          name: `page-${String(i + 1).padStart(3, '0')}.png`,
          bytes: png,
        });
      }
    } finally {
      releaseCanvas(scratchPdfCanvas);
      releaseCanvas(scratchOutCanvas);
    }
    const zipBytes = buildZipArchive(zipEntries);
    await saveExportedFile(zipBytes, finalFileName, {
      mimeType: 'application/zip',
      filterName: 'ZIP Archive',
      extensions: ['zip'],
    });
    return {
      fileName: finalFileName,
      byteLength: zipBytes.byteLength,
      pageCount: targetEntries.length,
    };
  }

  const pdfBytes = await buildFlattenedPdfBytes(docHash, pageEntries, sidecar, options);
  await saveExportedFile(pdfBytes, finalFileName, {
    mimeType: 'application/pdf',
    filterName: 'PDF Document',
    extensions: ['pdf'],
  });
  return {
    fileName: finalFileName,
    byteLength: pdfBytes.byteLength,
    pageCount: targetEntries.length,
  };
}

export async function exportFlattenedPdf(
  docHash: string,
  outputFileName: string,
  pageEntries: PageEntry[],
  sidecar: DocumentSidecar,
  options?: Partial<PdfExportOptions>
): Promise<Uint8Array> {
  const pdfBytes = await buildFlattenedPdfBytes(docHash, pageEntries, sidecar, options);
  await saveExportedFile(pdfBytes, outputFileName, {
    mimeType: 'application/pdf',
    filterName: 'PDF Document',
    extensions: ['pdf'],
  });
  return pdfBytes;
}
