import { PDFDocument, type PDFFont, rgb } from 'pdf-lib';
import type {
  AppPreferences,
  InkStroke,
  PaperTemplateId,
  TextFontChoice,
} from '@/types/folio';
import { pdfEngine } from '@/lib/pdfEngine';
import { renderStrokeSvgPath } from '@/components/InkCanvas';
import { resolveExportFontFamily, shouldRasterizeStyledFont } from '@/lib/textFonts';
import { computePageFilterStyle, getThemeById } from '@/lib/themes';
import type {
  PdfExportOrientation,
  PdfExportPageSize,
  PdfExportPaperLook,
  PdfExportQuality,
} from '@/lib/export/types';

export function hexToRgb01(hex: string): { r: number; g: number; b: number } {
  const clean = typeof hex === 'string' ? hex.replace('#', '').trim() : '';
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16) / 255;
    const g = parseInt(clean[1] + clean[1], 16) / 255;
    const b = parseInt(clean[2] + clean[2], 16) / 255;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return { r, g, b };
    }
  }
  if (clean.length >= 6 && /^[0-9a-fA-F]{6}/.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return { r, g, b };
    }
  }
  return { r: 0.12, g: 0.11, b: 0.1 };
}

export function safeFinite(val: number, fallback: number, min = -10_000, max = 10_000): number {
  return Number.isFinite(val) ? Math.max(min, Math.min(max, val)) : fallback;
}

export function stripNonWinAnsi(text: string): string {
  return text.replace(/[^\x20-\x7E\xA0-\xFF\n\r\t]/g, '?');
}

export function getRasterScaleForQuality(quality: PdfExportQuality): number {
  if (quality === 'high') return 3.0;
  if (quality === 'compact') return 1.35;
  return 2.2;
}

export function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

export class ExportScratchPool {
  private canvases = new Map<string, HTMLCanvasElement>();

  get(slot: string): HTMLCanvasElement {
    let canvas = this.canvases.get(slot);
    if (!canvas) {
      canvas = document.createElement('canvas');
      this.canvases.set(slot, canvas);
    }
    return canvas;
  }

  releaseAll(): void {
    for (const canvas of this.canvases.values()) {
      releaseCanvas(canvas);
    }
    this.canvases.clear();
  }
}

export async function rasterizePlainTextToPng(
  text: string,
  color: string,
  fontSizePt: number,
  fontKind: TextFontChoice,
  maxWidthPt: number,
  scale = 2,
  scratchPool?: ExportScratchPool
): Promise<{ png: Uint8Array; widthPt: number; heightPt: number } | null> {
  if (typeof document === 'undefined') return null;
  try {
    const widthPx = Math.max(80, Math.round(maxWidthPt));
    const fontFamily = resolveExportFontFamily(fontKind);
    await document.fonts?.load?.(`${fontSizePt}px ${fontFamily}`).catch(() => {});
    const lineHeight = Math.max(12, Math.round(fontSizePt * 1.32));

    const measureCanvas = scratchPool
      ? scratchPool.get('text-measure')
      : document.createElement('canvas');
    let canvas: HTMLCanvasElement | null = null;
    try {
      const mctx = measureCanvas.getContext('2d');
      if (!mctx) return null;
      mctx.font = `${fontSizePt}px ${fontFamily}`;

      const wrappedLines: string[] = [];
      for (const paragraph of text.split(/\r?\n/)) {
        if (paragraph === '') {
          wrappedLines.push('');
          continue;
        }
        let current = '';
        for (const ch of Array.from(paragraph)) {
          const candidate = current + ch;
          if (current && mctx.measureText(candidate).width > widthPx - 8) {
            wrappedLines.push(current);
            current = ch;
          } else {
            current = candidate;
          }
        }
        if (current) wrappedLines.push(current);
      }

      const lines = wrappedLines.length > 0 ? wrappedLines : [''];
      const heightPx = Math.max(lineHeight + 8, lines.length * lineHeight + 8);

      canvas = scratchPool ? scratchPool.get('text-draw') : document.createElement('canvas');
      canvas.width = widthPx * scale;
      canvas.height = heightPx * scale;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.scale(scale, scale);
      ctx.font = `${fontSizePt}px ${fontFamily}`;
      ctx.fillStyle = color;
      ctx.textBaseline = 'top';
      lines.forEach((line, idx) => {
        ctx.fillText(line, 0, 2 + idx * lineHeight);
      });

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas!.toBlob((b) => resolve(b), 'image/png')
      );
      if (!blob) return null;
      return {
        png: new Uint8Array(await blob.arrayBuffer()),
        widthPt: widthPx,
        heightPt: heightPx,
      };
    } finally {
      if (!scratchPool) {
        releaseCanvas(measureCanvas);
        releaseCanvas(canvas);
      }
    }
  } catch {
    return null;
  }
}

export async function drawTextSafe(
  outDoc: PDFDocument,
  outPage: ReturnType<PDFDocument['addPage']>,
  text: string,
  opts: {
    x: number;
    topY: number;
    size: number;
    font: PDFFont;
    fontKind: TextFontChoice;
    colorHex: string;
    maxWidth: number;
    lineHeight: number;
    rasterScale?: number;
    scratchPool?: ExportScratchPool;
  }
) {
  const normalizedText = text.replace(/\r\n/g, '\n');
  let canEncode = true;
  try {
    opts.font.encodeText(normalizedText.replace(/\n/g, ' '));
  } catch {
    canEncode = false;
  }

  const c = hexToRgb01(opts.colorHex);
  if (canEncode && !shouldRasterizeStyledFont(opts.fontKind)) {
    outPage.drawText(normalizedText, {
      x: opts.x,
      y: opts.topY - opts.size,
      size: opts.size,
      font: opts.font,
      color: rgb(c.r, c.g, c.b),
      maxWidth: opts.maxWidth,
      lineHeight: opts.lineHeight,
    });
    return;
  }

  const pngText = await rasterizePlainTextToPng(
    normalizedText,
    opts.colorHex,
    opts.size,
    opts.fontKind,
    opts.maxWidth,
    opts.rasterScale ?? 2,
    opts.scratchPool
  );
  if (pngText) {
    try {
      const img = await outDoc.embedPng(pngText.png);
      outPage.drawImage(img, {
        x: opts.x,
        y: opts.topY - pngText.heightPt,
        width: pngText.widthPt,
        height: pngText.heightPt,
      });
      return;
    } catch {
      // fall through
    }
  }

  outPage.drawText(stripNonWinAnsi(normalizedText), {
    x: opts.x,
    y: opts.topY - opts.size,
    size: opts.size,
    font: opts.font,
    color: rgb(c.r, c.g, c.b),
    maxWidth: opts.maxWidth,
    lineHeight: opts.lineHeight,
  });
}

export function resolvePaperLookColors(
  paperLook: PdfExportPaperLook,
  preferences?: AppPreferences
): {
  bgHex: string;
  ruleHex: string;
  accentRuleHex: string;
  needsRasterFilter: boolean;
  canvasFilter: string;
  tintRgb: { r: number; g: number; b: number } | null;
} {
  if (paperLook === 'warm-cream') {
    return {
      bgHex: '#F7F3E3',
      ruleHex: '#D5CEBA',
      accentRuleHex: '#C96D59',
      needsRasterFilter: false,
      canvasFilter: 'sepia(0.08)',
      tintRgb: hexToRgb01('#F8F2DE'),
    };
  }
  if (paperLook === 'grayscale') {
    return {
      bgHex: '#F4F4F4',
      ruleHex: '#CFCFCF',
      accentRuleHex: '#7A7A7A',
      needsRasterFilter: true,
      canvasFilter: 'grayscale(1) contrast(1.04)',
      tintRgb: null,
    };
  }
  if (paperLook === 'active-theme' && preferences) {
    const theme = getThemeById(preferences.themeId);
    const style = computePageFilterStyle(preferences);
    return {
      bgHex: theme.tokens.paper,
      ruleHex: theme.tokens.border,
      accentRuleHex: theme.tokens.correction,
      needsRasterFilter: style.isDarkPage || style.filter !== 'none',
      canvasFilter: style.filter === 'none' ? 'none' : style.filter,
      tintRgb: theme.isDark ? null : hexToRgb01(theme.tokens.paper),
    };
  }
  return {
    bgHex: '#FCFBF8',
    ruleHex: '#D6D1C7',
    accentRuleHex: '#D17361',
    needsRasterFilter: false,
    canvasFilter: 'none',
    tintRgb: null,
  };
}

export function drawTemplateOnPdfPage(
  page: ReturnType<PDFDocument['addPage']>,
  template: PaperTemplateId,
  width: number,
  height: number,
  bgHex = '#FCFBF8',
  ruleHex = '#D6D1C7',
  accentRuleHex = '#D17361'
) {
  const bg = hexToRgb01(bgHex);
  const subtle = hexToRgb01(ruleHex);
  const redRule = hexToRgb01(accentRuleHex);

  page.drawRectangle({
    x: 0,
    y: 0,
    width,
    height,
    color: rgb(bg.r, bg.g, bg.b),
  });

  if (template === 'dot') {
    const step = 18;
    for (let x = step; x < width; x += step) {
      for (let y = step; y < height; y += step) {
        page.drawCircle({ x, y, size: 0.75, color: rgb(subtle.r, subtle.g, subtle.b) });
      }
    }
  } else if (template === 'grid') {
    const step = 20;
    for (let x = step; x < width; x += step) {
      page.drawLine({
        start: { x, y: 0 },
        end: { x, y: height },
        thickness: 0.45,
        color: rgb(subtle.r, subtle.g, subtle.b),
      });
    }
    for (let y = step; y < height; y += step) {
      page.drawLine({
        start: { x: 0, y },
        end: { x: width, y },
        thickness: 0.45,
        color: rgb(subtle.r, subtle.g, subtle.b),
      });
    }
  } else if (template === 'ruled') {
    page.drawLine({
      start: { x: 48, y: 0 },
      end: { x: 48, y: height },
      thickness: 0.7,
      color: rgb(redRule.r, redRule.g, redRule.b),
    });
    for (let y = height - 48; y > 32; y -= 22) {
      page.drawLine({
        start: { x: 0, y },
        end: { x: width, y },
        thickness: 0.5,
        color: rgb(subtle.r, subtle.g, subtle.b),
      });
    }
  } else if (template === 'cornell') {
    const cueX = width * 0.28;
    page.drawLine({
      start: { x: cueX, y: 84 },
      end: { x: cueX, y: height },
      thickness: 0.7,
      color: rgb(redRule.r, redRule.g, redRule.b),
    });
    page.drawLine({
      start: { x: 0, y: 84 },
      end: { x: width, y: 84 },
      thickness: 0.7,
      color: rgb(redRule.r, redRule.g, redRule.b),
    });
    for (let y = height - 42; y > 96; y -= 22) {
      page.drawLine({
        start: { x: 0, y },
        end: { x: width, y },
        thickness: 0.45,
        color: rgb(subtle.r, subtle.g, subtle.b),
      });
    }
  }
}

export async function rasterizeStrokesPng(
  strokes: InkStroke[],
  pageW: number,
  pageH: number,
  scale = 2.2,
  scratchPool?: ExportScratchPool
): Promise<Uint8Array | null> {
  if (strokes.length === 0 || typeof document === 'undefined') return null;
  const canvas = scratchPool ? scratchPool.get('strokes') : document.createElement('canvas');
  try {
    const targetW = Math.max(1, Math.round(pageW * scale));
    const targetH = Math.max(1, Math.round(pageH * scale));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, targetW, targetH);

    for (const st of strokes) {
      const pathStr = renderStrokeSvgPath(st, targetW, targetH, 65);
      if (!pathStr) continue;
      ctx.save();
      ctx.globalAlpha = st.opacity;
      if (st.multiply) ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = st.color;
      const p2d = new Path2D(pathStr);
      ctx.fill(p2d);
      ctx.restore();
    }

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    if (!scratchPool) releaseCanvas(canvas);
  }
}

export function loadImageWithTimeout(src: string, timeoutMs = 2500): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => {
      img.onload = null;
      img.onerror = null;
      reject(new Error('Image load timeout'));
    }, timeoutMs);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
    img.src = src;
  });
}

export async function renderHtmlSnippetToPng(
  html: string,
  color: string,
  fontSizePt: number,
  maxWidthPx = 420,
  scale = 2,
  scratchPool?: ExportScratchPool
): Promise<{ png: Uint8Array; widthPx: number; heightPx: number } | null> {
  if (typeof document === 'undefined') return null;
  try {
    const svgWidth = maxWidthPx;
    const svgHeight = Math.max(56, Math.round(fontSizePt * 4.5));
    const xhtml = `<div xmlns="http://www.w3.org/1999/xhtml" style="font-family: 'Times New Roman', serif; font-size: ${fontSizePt}px; color: ${color}; line-height: 1.35; padding: 4px;">${html}</div>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${svgWidth}" height="${svgHeight}"><foreignObject width="100%" height="100%">${xhtml}</foreignObject></svg>`;
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

    const img = await loadImageWithTimeout(url);

    const canvas = scratchPool ? scratchPool.get('html-snippet') : document.createElement('canvas');
    try {
      const targetW = svgWidth * scale;
      const targetH = svgHeight * scale;
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, targetW, targetH);
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0);

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/png')
      );
      if (!blob) return null;
      return {
        png: new Uint8Array(await blob.arrayBuffer()),
        widthPx: svgWidth,
        heightPx: svgHeight,
      };
    } finally {
      if (!scratchPool) releaseCanvas(canvas);
    }
  } catch {
    return null;
  }
}

function decodeBase64DataUrl(
  dataUrl: string
): { kind: 'png' | 'jpg'; bytes: Uint8Array } | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx <= 0) return null;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  if (!header.includes(';base64')) return null;
  const kind: 'png' | 'jpg' | null = header.startsWith('data:image/png')
    ? 'png'
    : header.startsWith('data:image/jpeg') || header.startsWith('data:image/jpg')
      ? 'jpg'
      : null;
  if (!kind) return null;
  const b64 = dataUrl.slice(commaIdx + 1).trim();
  if (typeof atob === 'function') {
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return { kind, bytes };
    } catch {
      return null;
    }
  }
  return null;
}

export async function embedImageFromDataUrl(
  outDoc: PDFDocument,
  dataUrl: string,
  compactMode = false,
  scratchPool?: ExportScratchPool
): Promise<Awaited<ReturnType<PDFDocument['embedPng']>> | null> {
  if (!dataUrl || typeof dataUrl !== 'string') return null;

  if (!compactMode) {
    const direct = decodeBase64DataUrl(dataUrl);
    if (direct) {
      return direct.kind === 'png'
        ? await outDoc.embedPng(direct.bytes)
        : await outDoc.embedJpg(direct.bytes);
    }
    if (
      dataUrl.startsWith('data:image/png') ||
      dataUrl.startsWith('data:image/jpeg') ||
      dataUrl.startsWith('data:image/jpg') ||
      dataUrl.startsWith('blob:')
    ) {
      const res = await fetch(dataUrl);
      const mime = (res.headers.get('content-type') || '').toLowerCase();
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (dataUrl.startsWith('data:image/png') || mime.includes('png')) {
        return await outDoc.embedPng(bytes);
      }
      if (
        dataUrl.startsWith('data:image/jpeg') ||
        dataUrl.startsWith('data:image/jpg') ||
        mime.includes('jpeg') ||
        mime.includes('jpg')
      ) {
        return await outDoc.embedJpg(bytes);
      }
    }
  }

  if (typeof document === 'undefined') {
    const direct = decodeBase64DataUrl(dataUrl);
    if (direct) {
      return direct.kind === 'png'
        ? await outDoc.embedPng(direct.bytes)
        : await outDoc.embedJpg(direct.bytes);
    }
    if (dataUrl.startsWith('data:image/png')) {
      const res = await fetch(dataUrl);
      return await outDoc.embedPng(new Uint8Array(await res.arrayBuffer()));
    }
    if (dataUrl.startsWith('data:image/jpeg') || dataUrl.startsWith('data:image/jpg')) {
      const res = await fetch(dataUrl);
      return await outDoc.embedJpg(new Uint8Array(await res.arrayBuffer()));
    }
    return null;
  }

  const img = await loadImageWithTimeout(dataUrl);
  const natW = Math.max(1, img.naturalWidth || img.width || 128);
  const natH = Math.max(1, img.naturalHeight || img.height || 128);
  const maxDim = compactMode ? 1280 : 4096;
  const downScale = Math.min(1, maxDim / Math.max(natW, natH));
  const canvas = scratchPool ? scratchPool.get('image-embed') : document.createElement('canvas');
  try {
    const targetW = Math.max(1, Math.round(natW * downScale));
    const targetH = Math.max(1, Math.round(natH * downScale));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, targetW, targetH);

    if (compactMode) {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.78)
      );
      if (!blob) return null;
      return await outDoc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
    }

    ctx.drawImage(img, 0, 0, targetW, targetH);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) return null;
    return await outDoc.embedPng(new Uint8Array(await blob.arrayBuffer()));
  } finally {
    if (!scratchPool) releaseCanvas(canvas);
  }
}

export function computeTargetDimensions(
  srcW: number,
  srcH: number,
  pageSize: PdfExportPageSize,
  orientation: PdfExportOrientation
): { outW: number; outH: number } {
  const isSrcLandscape = srcW > srcH;
  let targetW = srcW;
  let targetH = srcH;

  if (pageSize === 'a4') {
    targetW = isSrcLandscape ? 841.89 : 595.28;
    targetH = isSrcLandscape ? 595.28 : 841.89;
  } else if (pageSize === 'letter') {
    targetW = isSrcLandscape ? 792 : 612;
    targetH = isSrcLandscape ? 612 : 792;
  }

  if (orientation === 'portrait' && targetW > targetH) {
    return { outW: targetH, outH: targetW };
  }
  if (orientation === 'landscape' && targetH > targetW) {
    return { outW: targetH, outH: targetW };
  }
  return { outW: targetW, outH: targetH };
}

export async function renderFilteredPdfPagePng(
  docHash: string,
  pageNum1: number,
  targetW: number,
  targetH: number,
  filterCss: string,
  scale: number,
  scratchPool?: ExportScratchPool
): Promise<Uint8Array | null> {
  if (typeof document === 'undefined') return null;
  let rawCanvas: HTMLCanvasElement | null = null;
  let outCanvas: HTMLCanvasElement | null = null;
  try {
    const meta = await pdfEngine.getPageMeta(docHash, pageNum1);
    const renderCssW = Math.max(16, Math.round(Math.max(meta.widthPt, targetW) * scale));
    rawCanvas = scratchPool ? scratchPool.get('filtered-raw') : document.createElement('canvas');
    // isBackgroundNeighbor=true fixes effective DPR to 1 so renderCssW matches exact export pixels
    await pdfEngine.renderPageToCanvas(
      docHash,
      pageNum1,
      rawCanvas,
      renderCssW,
      0,
      16_000_000,
      { isBackgroundNeighbor: true }
    );
    if (rawCanvas.width <= 0 || rawCanvas.height <= 0) return null;

    outCanvas = scratchPool ? scratchPool.get('filtered-out') : document.createElement('canvas');
    const outW = Math.max(1, Math.round(targetW * scale));
    const outH = Math.max(1, Math.round(targetH * scale));
    if (outCanvas.width !== outW || outCanvas.height !== outH) {
      outCanvas.width = outW;
      outCanvas.height = outH;
    }
    const oCtx = outCanvas.getContext('2d');
    if (!oCtx) return null;
    oCtx.setTransform(1, 0, 0, 1, 0, 0);
    oCtx.fillStyle = '#FFFFFF';
    oCtx.fillRect(0, 0, outW, outH);
    oCtx.filter = filterCss && filterCss !== 'none' ? filterCss : 'none';
    oCtx.drawImage(rawCanvas, 0, 0, outW, outH);
    oCtx.filter = 'none';

    const blob = await new Promise<Blob | null>((resolve) =>
      outCanvas!.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  } finally {
    if (!scratchPool) {
      releaseCanvas(rawCanvas);
      releaseCanvas(outCanvas);
    }
  }
}
