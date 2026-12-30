import type { AppPreferences, DocumentSidecar, PageEntry } from '@/types/folio';
import { createDefaultExportOptions, renderEntryToCanvas } from '@/lib/pdfExporter';
import { saveExportedFile } from '@/lib/fileBridge';

export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureScreenshotResult {
  blob: Blob;
  bytes: Uint8Array;
  dataUrl: string;
  width: number;
  height: number;
  canvas: HTMLCanvasElement;
}

export function clampNormalizedCropRect(rect: NormalizedCropRect): NormalizedCropRect {
  const x = Math.max(0, Math.min(0.99, rect.x));
  const y = Math.max(0, Math.min(0.99, rect.y));
  const maxW = Number((1 - x).toFixed(6));
  const maxH = Number((1 - y).toFixed(6));
  const width = Math.max(0.01, Math.min(maxW, rect.width));
  const height = Math.max(0.01, Math.min(maxH, rect.height));
  return { x, y, width, height };
}

export function buildScreenshotFileName(
  docTitle: string,
  visualPageNum: number,
  format: 'png' | 'jpg'
): string {
  const safeBase =
    docTitle
      .replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|.\s]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'Document';
  const page = Math.max(1, Math.round(visualPageNum));
  return `${safeBase}_p${page}_snip.${format}`;
}

export function computeClippedViewportParams(
  baseWidth: number,
  baseHeight: number,
  rectNorm: NormalizedCropRect,
  scale: number
): { sx: number; sy: number; sw: number; sh: number } {
  const clamped = clampNormalizedCropRect(rectNorm);
  const fullW = Math.max(1, Math.round(baseWidth * scale));
  const fullH = Math.max(1, Math.round(baseHeight * scale));
  const sx = Math.max(0, Math.min(fullW - 1, Math.round(clamped.x * fullW)));
  const sy = Math.max(0, Math.min(fullH - 1, Math.round(clamped.y * fullH)));
  const sw = Math.max(1, Math.min(fullW - sx, Math.round(clamped.width * fullW)));
  const sh = Math.max(1, Math.min(fullH - sy, Math.round(clamped.height * fullH)));
  return { sx, sy, sw, sh };
}

export async function capturePageRegionScreenshot(params: {
  docHash: string;
  entry: PageEntry;
  visualNum: number;
  totalPages: number;
  sidecar: DocumentSidecar;
  preferences?: AppPreferences;
  rectNorm: NormalizedCropRect;
  includeAnnotations: boolean;
  matchPaperLook: boolean;
  resolutionScale?: 2 | 3;
  format?: 'png' | 'jpg';
}): Promise<CaptureScreenshotResult> {
  const scale = params.resolutionScale ?? 2;
  const format = params.format ?? 'png';
  const clamped = clampNormalizedCropRect(params.rectNorm);

  const defaults = createDefaultExportOptions({
    sidecar: params.sidecar,
    preferences: params.preferences,
  });

  const resolvedPaperLook = params.matchPaperLook
    ? defaults.paperLook
    : 'original';

  const exportOpts = {
    ...defaults,
    pageSize: 'original' as const,
    orientation: 'keep' as const,
    paperLook: resolvedPaperLook,
    layers: params.includeAnnotations
      ? defaults.layers
      : {
          strokes: false,
          highlights: false,
          textBoxes: false,
          mathNodes: false,
          noteBoxes: false,
          stamps: false,
          whiteouts: false,
          images: false,
        },
    watermark: { ...defaults.watermark, enabled: false },
    headerFooter: { ...defaults.headerFooter, enabled: false },
    pageNumbers: { ...defaults.pageNumbers, enabled: false },
  };

  const fullCanvas = await renderEntryToCanvas(
    params.docHash,
    params.entry,
    params.visualNum,
    params.totalPages,
    params.sidecar,
    exportOpts,
    scale
  );

  let sx: number;
  let sy: number;
  let sw: number;
  let sh: number;
  const cropCanvas = document.createElement('canvas');
  try {
    ({ sx, sy, sw, sh } = computeClippedViewportParams(
      fullCanvas.width,
      fullCanvas.height,
      clamped,
      1
    ));
    cropCanvas.width = sw;
    cropCanvas.height = sh;
    const ctx = cropCanvas.getContext('2d');
    if (!ctx) {
      cropCanvas.width = 0;
      cropCanvas.height = 0;
      throw new Error('Could not create screenshot canvas context.');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
  } finally {
    fullCanvas.width = 0;
    fullCanvas.height = 0;
  }

  const mimeType = format === 'jpg' ? 'image/jpeg' : 'image/png';
  const quality = format === 'jpg' ? 0.94 : undefined;

  const blob = await new Promise<Blob | null>((resolve) =>
    cropCanvas.toBlob((b) => resolve(b), mimeType, quality)
  );
  if (!blob) {
    cropCanvas.width = 0;
    cropCanvas.height = 0;
    throw new Error(`Failed encoding screenshot as ${format.toUpperCase()}.`);
  }
  let bytes: Uint8Array;
  let dataUrl: string;
  try {
    bytes = new Uint8Array(await blob.arrayBuffer());
    dataUrl = cropCanvas.toDataURL(mimeType, quality);
  } catch (err) {
    cropCanvas.width = 0;
    cropCanvas.height = 0;
    throw err;
  }

  return {
    blob,
    bytes,
    dataUrl,
    width: sw,
    height: sh,
    canvas: cropCanvas,
  };
}

export async function copyPngBlobToClipboard(blob: Blob): Promise<void> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.clipboard ||
    typeof ClipboardItem === 'undefined'
  ) {
    throw new Error('Image clipboard is unavailable in this environment.');
  }
  await navigator.clipboard.write([
    new ClipboardItem({ [blob.type || 'image/png']: blob }),
  ]);
}

export async function saveScreenshotFile(
  bytes: Uint8Array,
  fileName: string,
  format: 'png' | 'jpg'
): Promise<void> {
  await saveExportedFile(bytes, fileName, {
    mimeType: format === 'jpg' ? 'image/jpeg' : 'image/png',
    filterName: format === 'jpg' ? 'JPEG Image' : 'PNG Image',
    extensions: [format],
  });
}
