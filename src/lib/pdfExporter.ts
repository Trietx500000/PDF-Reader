import {
  BlendMode,
  PDFDocument,
  type PDFFont,
  StandardFonts,
  degrees,
  rgb,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type {
  AppPreferences,
  DocumentSidecar,
  FolioDocumentMeta,
  InkStroke,
  PageEntry,
  PaperTemplateId,
  TextFontChoice,
} from '@/types/folio';
import { loadDocumentBinary } from '@/lib/storage';
import { saveExportedFile } from '@/lib/fileBridge';
import { renderStrokeSvgPath } from '@/components/InkCanvas';
import { renderLatexOnly, renderMarkdownWithKatex } from '@/lib/mathRender';
import { resolveExportFontFamily, shouldRasterizeStyledFont } from '@/lib/textFonts';
import { computePageFilterStyle, getThemeById } from '@/lib/themes';
import {
  applyPdfEncryption,
  clearUnusedInfoForStrip,
  DEFAULT_PDF_PERMISSIONS,
  DEFAULT_PDF_SECURITY,
  type PdfSecurityOptions,
} from '@/lib/pdfEncrypt';
import { buildZipArchive } from '@/lib/zipBuilder';

export type ExportFormat = 'pdf' | 'png-zip' | 'sidecar-json';
export type PdfExportPageScope =
  | 'all'
  | 'current'
  | 'custom'
  | 'annotated'
  | 'inserted'
  | 'original-pdf';
export type PdfExportPageSize = 'original' | 'a4' | 'letter';
export type PdfExportOrientation = 'keep' | 'portrait' | 'landscape';
export type PdfExportPaperLook = 'original' | 'warm-cream' | 'grayscale' | 'active-theme';
export type PdfExportQuality = 'high' | 'standard' | 'compact';
export type PdfMetadataMode = 'edit' | 'keep' | 'strip';
export type WatermarkPosition = 'diagonal' | 'top-right' | 'bottom-center';
export type PageNumberFormat = 'page-x-of-y' | 'x-of-y' | 'x';
export type PageNumberPosition =
  | 'bottom-center'
  | 'bottom-right'
  | 'bottom-left'
  | 'top-right';

export interface PdfExportLayers {
  strokes: boolean;
  highlights: boolean;
  textBoxes: boolean;
  mathNodes: boolean;
  noteBoxes: boolean;
  stamps: boolean;
  whiteouts: boolean;
  images: boolean;
}

export interface PdfWatermarkOptions {
  enabled: boolean;
  text: string;
  position: WatermarkPosition;
  fontSizePt: number;
  opacity: number;
  color: string;
}

export interface PdfHeaderFooterOptions {
  enabled: boolean;
  headerLeft: string;
  headerCenter: string;
  headerRight: string;
  footerLeft: string;
  footerCenter: string;
  footerRight: string;
}

export interface PdfPageNumberOptions {
  enabled: boolean;
  format: PageNumberFormat;
  position: PageNumberPosition;
  startNumber: number;
}

export interface PdfMetadataOptions {
  mode: PdfMetadataMode;
  title: string;
  author: string;
  subject: string;
  keywords: string;
}

export interface PdfExportOptions {
  format: ExportFormat;
  fileName: string;
  pageScope: PdfExportPageScope;
  customRange: string;
  currentPage: number;
  selectedPageKeys?: string[];
  pageSize: PdfExportPageSize;
  orientation: PdfExportOrientation;
  layers: PdfExportLayers;
  paperLook: PdfExportPaperLook;
  watermark: PdfWatermarkOptions;
  headerFooter: PdfHeaderFooterOptions;
  pageNumbers: PdfPageNumberOptions;
  quality: PdfExportQuality;
  useObjectStreams: boolean;
  metadata: PdfMetadataOptions;
  security: PdfSecurityOptions;
  preferences?: AppPreferences;
  meta?: FolioDocumentMeta;
  sourceBytes?: Uint8Array;
}

export const DEFAULT_EXPORT_LAYERS: PdfExportLayers = {
  strokes: true,
  highlights: true,
  textBoxes: true,
  mathNodes: true,
  noteBoxes: true,
  stamps: true,
  whiteouts: true,
  images: true,
};

export function createDefaultExportOptions(params?: {
  meta?: FolioDocumentMeta;
  sidecar?: DocumentSidecar;
  preferences?: AppPreferences;
  selectedPageKeys?: string[];
}): PdfExportOptions {
  const baseName = params?.meta?.fileName?.replace(/\.pdf$/i, '') || 'document';
  const currentPage = params?.sidecar?.currentPage ?? 1;
  const customRange =
    params?.selectedPageKeys && params.selectedPageKeys.length > 0
      ? ''
      : `1-${Math.max(1, params?.meta?.pageCount ?? 1)}`;

  return {
    format: 'pdf',
    fileName: `${baseName}-folio-edited.pdf`,
    pageScope:
      params?.selectedPageKeys && params.selectedPageKeys.length > 0 ? 'custom' : 'all',
    customRange,
    currentPage,
    selectedPageKeys: params?.selectedPageKeys,
    pageSize: 'original',
    orientation: 'keep',
    layers: { ...DEFAULT_EXPORT_LAYERS },
    paperLook: 'original',
    watermark: {
      enabled: false,
      text: 'CONFIDENTIAL',
      position: 'diagonal',
      fontSizePt: 44,
      opacity: 0.16,
      color: '#6E6A61',
    },
    headerFooter: {
      enabled: false,
      headerLeft: '{title}',
      headerCenter: '',
      headerRight: '{date}',
      footerLeft: '',
      footerCenter: '',
      footerRight: '',
    },
    pageNumbers: {
      enabled: false,
      format: 'page-x-of-y',
      position: 'bottom-center',
      startNumber: 1,
    },
    quality: 'standard',
    useObjectStreams: true,
    metadata: {
      mode: 'edit',
      title: params?.meta?.title ?? baseName,
      author: '',
      subject: '',
      keywords: '',
    },
    security: {
      ...DEFAULT_PDF_SECURITY,
      permissions: { ...DEFAULT_PDF_PERMISSIONS },
    },
    preferences: params?.preferences,
    meta: params?.meta,
  };
}

export function normalizeExportFileName(
  rawName: string,
  format: ExportFormat,
  pageCount = 1
): string {
  const trimmed = rawName.trim() || 'folio-export';
  const stem =
    trimmed.replace(/\.(pdf|png|zip|json|folio-notes\.json)$/i, '').trim() ||
    'folio-export';
  if (format === 'sidecar-json') return `${stem}.folio-notes.json`;
  if (format === 'png-zip') return pageCount <= 1 ? `${stem}.png` : `${stem}-pages.zip`;
  return `${stem}.pdf`;
}

export function parsePageRange(
  input: string,
  totalPages: number
): { pages: number[]; invalidTokens: string[] } {
  const maxPage = Math.max(0, totalPages);
  if (maxPage === 0) return { pages: [], invalidTokens: [] };

  const tokens = input
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return { pages: [], invalidTokens: [] };

  const seen = new Set<number>();
  const pages: number[] = [];
  const invalidTokens: string[] = [];

  for (const tok of tokens) {
    const singleMatch = /^(\d+)$/.exec(tok);
    if (singleMatch) {
      const p = Number(singleMatch[1]);
      if (p >= 1 && p <= maxPage) {
        if (!seen.has(p)) {
          seen.add(p);
          pages.push(p);
        }
      } else {
        invalidTokens.push(tok);
      }
      continue;
    }

    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(tok);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (a < 1 || b < 1 || a > maxPage || b > maxPage) {
        invalidTokens.push(tok);
        continue;
      }
      const step = a <= b ? 1 : -1;
      for (let p = a; step > 0 ? p <= b : p >= b; p += step) {
        if (!seen.has(p)) {
          seen.add(p);
          pages.push(p);
        }
      }
      continue;
    }

    invalidTokens.push(tok);
  }

  return { pages, invalidTokens };
}

export function pageHasAnnotations(pageId: string, sidecar: DocumentSidecar): boolean {
  return (
    sidecar.strokes.some((s) => s.pageId === pageId) ||
    sidecar.highlights.some((h) => h.pageId === pageId) ||
    sidecar.textBoxes.some((t) => t.pageId === pageId && t.text.trim().length > 0) ||
    sidecar.mathNodes.some((m) => m.pageId === pageId) ||
    sidecar.noteBoxes.some((n) => n.pageId === pageId && n.content.trim().length > 0) ||
    sidecar.stamps.some((s) => s.pageId === pageId) ||
    sidecar.whiteouts.some((w) => w.pageId === pageId) ||
    sidecar.images.some((i) => i.pageId === pageId)
  );
}

export function resolveSelectedPageEntries(
  pageEntries: PageEntry[],
  sidecar: DocumentSidecar,
  options: Pick<
    PdfExportOptions,
    'pageScope' | 'customRange' | 'currentPage' | 'selectedPageKeys'
  >
): PageEntry[] {
  if (pageEntries.length === 0) return [];

  if (
    options.selectedPageKeys &&
    options.selectedPageKeys.length > 0 &&
    options.pageScope === 'custom' &&
    !options.customRange.trim()
  ) {
    const keySet = new Set(options.selectedPageKeys);
    return pageEntries.filter((e) => keySet.has(e.key));
  }

  switch (options.pageScope) {
    case 'all':
      return pageEntries;
    case 'current': {
      const idx = Math.max(0, Math.min(pageEntries.length - 1, (options.currentPage || 1) - 1));
      return [pageEntries[idx]];
    }
    case 'custom': {
      const { pages } = parsePageRange(options.customRange, pageEntries.length);
      return pages.map((p) => pageEntries[p - 1]).filter(Boolean);
    }
    case 'annotated':
      return pageEntries.filter((e) => pageHasAnnotations(e.key, sidecar));
    case 'inserted':
      return pageEntries.filter((e) => e.kind === 'inserted');
    case 'original-pdf':
      return pageEntries.filter((e) => e.kind === 'pdf');
  }
}

export function interpolateMarkTokens(
  template: string,
  ctx: { title: string; date: string; page: number; total: number }
): string {
  if (!template) return '';
  return template
    .replace(/\{title\}/gi, ctx.title)
    .replace(/\{date\}/gi, ctx.date)
    .replace(/\{page\}/gi, String(ctx.page))
    .replace(/\{total\}/gi, String(ctx.total));
}

export function formatPageNumberLabel(
  opts: PdfPageNumberOptions,
  visualNum: number,
  totalCount: number
): string {
  const num = opts.startNumber - 1 + visualNum;
  const total = opts.startNumber - 1 + totalCount;
  if (opts.format === 'x') return String(num);
  if (opts.format === 'x-of-y') return `${num} / ${total}`;
  return `Page ${num} of ${total}`;
}

function hexToRgb01(hex: string): { r: number; g: number; b: number } {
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

function safeFinite(val: number, fallback: number, min = -10_000, max = 10_000): number {
  return Number.isFinite(val) ? Math.max(min, Math.min(max, val)) : fallback;
}

function stripNonWinAnsi(text: string): string {
  return text.replace(/[^\x20-\x7E\xA0-\xFF\n\r\t]/g, '?');
}

function getRasterScaleForQuality(quality: PdfExportQuality): number {
  if (quality === 'high') return 3.0;
  if (quality === 'compact') return 1.35;
  return 2.2;
}

function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

async function rasterizePlainTextToPng(
  text: string,
  color: string,
  fontSizePt: number,
  fontKind: TextFontChoice,
  maxWidthPt: number,
  scale = 2
): Promise<{ png: Uint8Array; widthPt: number; heightPt: number } | null> {
  if (typeof document === 'undefined') return null;
  try {
    const widthPx = Math.max(80, Math.round(maxWidthPt));
    const fontFamily = resolveExportFontFamily(fontKind);
    await document.fonts?.load?.(`${fontSizePt}px ${fontFamily}`).catch(() => {});
    const lineHeight = Math.max(12, Math.round(fontSizePt * 1.32));

    const measureCanvas = document.createElement('canvas');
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

      canvas = document.createElement('canvas');
      canvas.width = widthPx * scale;
      canvas.height = heightPx * scale;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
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
      releaseCanvas(measureCanvas);
      releaseCanvas(canvas);
    }
  } catch {
    return null;
  }
}

async function drawTextSafe(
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
    opts.rasterScale ?? 2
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

function resolvePaperLookColors(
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

function drawTemplateOnPdfPage(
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

async function rasterizeStrokesPng(
  strokes: InkStroke[],
  pageW: number,
  pageH: number,
  scale = 2.2
): Promise<Uint8Array | null> {
  if (strokes.length === 0 || typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  try {
    canvas.width = Math.max(1, Math.round(pageW * scale));
    canvas.height = Math.max(1, Math.round(pageH * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    for (const st of strokes) {
      const pathStr = renderStrokeSvgPath(st, canvas.width, canvas.height, 65);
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
    releaseCanvas(canvas);
  }
}

function loadImageWithTimeout(src: string, timeoutMs = 2500): Promise<HTMLImageElement> {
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

async function renderHtmlSnippetToPng(
  html: string,
  color: string,
  fontSizePt: number,
  maxWidthPx = 420,
  scale = 2
): Promise<{ png: Uint8Array; widthPx: number; heightPx: number } | null> {
  if (typeof document === 'undefined') return null;
  try {
    const svgWidth = maxWidthPx;
    const svgHeight = Math.max(56, Math.round(fontSizePt * 4.5));
    const xhtml = `<div xmlns="http://www.w3.org/1999/xhtml" style="font-family: 'Times New Roman', serif; font-size: ${fontSizePt}px; color: ${color}; line-height: 1.35; padding: 4px;">${html}</div>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${svgWidth}" height="${svgHeight}"><foreignObject width="100%" height="100%">${xhtml}</foreignObject></svg>`;
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

    const img = await loadImageWithTimeout(url);

    const canvas = document.createElement('canvas');
    try {
      canvas.width = svgWidth * scale;
      canvas.height = svgHeight * scale;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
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
      releaseCanvas(canvas);
    }
  } catch {
    return null;
  }
}

async function embedImageFromDataUrl(
  outDoc: PDFDocument,
  dataUrl: string,
  compactMode = false
): Promise<Awaited<ReturnType<PDFDocument['embedPng']>> | null> {
  if (!dataUrl || typeof dataUrl !== 'string') return null;

  if (!compactMode) {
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
  const canvas = document.createElement('canvas');
  try {
    canvas.width = Math.max(1, Math.round(natW * downScale));
    canvas.height = Math.max(1, Math.round(natH * downScale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    if (compactMode) {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.78)
      );
      if (!blob) return null;
      return await outDoc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
    }

    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) return null;
    return await outDoc.embedPng(new Uint8Array(await blob.arrayBuffer()));
  } finally {
    releaseCanvas(canvas);
  }
}

function computeTargetDimensions(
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

async function renderFilteredPdfPagePng(
  docHash: string,
  pageNum1: number,
  targetW: number,
  targetH: number,
  filterCss: string,
  scale: number
): Promise<Uint8Array | null> {
  if (typeof document === 'undefined') return null;
  let rawCanvas: HTMLCanvasElement | null = null;
  let outCanvas: HTMLCanvasElement | null = null;
  try {
    const { pdfEngine } = await import('@/lib/pdfEngine');
    const meta = await pdfEngine.getPageMeta(docHash, pageNum1);
    const renderCssW = Math.max(16, Math.round(Math.max(meta.widthPt, targetW) * scale));
    rawCanvas = document.createElement('canvas');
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

    outCanvas = document.createElement('canvas');
    outCanvas.width = Math.max(1, Math.round(targetW * scale));
    outCanvas.height = Math.max(1, Math.round(targetH * scale));
    const oCtx = outCanvas.getContext('2d');
    if (!oCtx) return null;
    oCtx.fillStyle = '#FFFFFF';
    oCtx.fillRect(0, 0, outCanvas.width, outCanvas.height);
    if (filterCss && filterCss !== 'none') {
      oCtx.filter = filterCss;
    }
    oCtx.drawImage(rawCanvas, 0, 0, outCanvas.width, outCanvas.height);

    const blob = await new Promise<Blob | null>((resolve) =>
      outCanvas!.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    return null;
  } finally {
    releaseCanvas(rawCanvas);
    releaseCanvas(outCanvas);
  }
}

export async function buildFlattenedPdfBytes(
  docHash: string,
  pageEntries: PageEntry[],
  sidecar: DocumentSidecar,
  partialOptions?: Partial<PdfExportOptions>
): Promise<Uint8Array> {
  const originalBytes =
    partialOptions?.sourceBytes ?? (await loadDocumentBinary(docHash));
  if (!originalBytes) {
    throw new Error('Original PDF binary missing');
  }

  const defaults = createDefaultExportOptions({ sidecar });
  const options: PdfExportOptions = {
    ...defaults,
    ...partialOptions,
    layers: { ...defaults.layers, ...partialOptions?.layers },
    watermark: { ...defaults.watermark, ...partialOptions?.watermark },
    headerFooter: { ...defaults.headerFooter, ...partialOptions?.headerFooter },
    pageNumbers: { ...defaults.pageNumbers, ...partialOptions?.pageNumbers },
    metadata: { ...defaults.metadata, ...partialOptions?.metadata },
    security: {
      ...defaults.security,
      ...partialOptions?.security,
      permissions: {
        ...defaults.security.permissions,
        ...partialOptions?.security?.permissions,
      },
    },
  };

  const targetEntries = resolveSelectedPageEntries(pageEntries, sidecar, options);
  if (targetEntries.length === 0) {
    throw new Error('No pages matched the selected export range.');
  }

  const srcDoc = await PDFDocument.load(originalBytes, { ignoreEncryption: true });
  const srcPageCount = srcDoc.getPageCount();
  const outDoc = await PDFDocument.create();
  outDoc.registerFontkit(fontkit);

  const fontSans = await outDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await outDoc.embedFont(StandardFonts.HelveticaBold);
  const fontSerif = await outDoc.embedFont(StandardFonts.TimesRoman);
  const fontMono = await outDoc.embedFont(StandardFonts.Courier);

  const rasterScale = getRasterScaleForQuality(options.quality);
  const paperColors = resolvePaperLookColors(options.paperLook, options.preferences);
  const exportDateStr = new Date().toISOString().slice(0, 10);
  const markTitle = options.metadata.title || options.meta?.title || 'Document';
  const totalOutPages = targetEntries.length;

  for (let outIdx = 0; outIdx < targetEntries.length; outIdx++) {
    const entry = targetEntries[outIdx];
    const visualNum = outIdx + 1;

    let outPage: ReturnType<PDFDocument['addPage']>;
    let drawX = 0;
    let drawY = 0;
    let drawW = 612;
    let drawH = 792;

    if (entry.kind === 'pdf' && entry.pdfPageIndex !== undefined) {
      const idx = Math.max(0, Math.min(srcPageCount - 1, entry.pdfPageIndex));
      const srcPage = srcDoc.getPage(idx);
      const srcSize = srcPage.getSize();
      const srcRot = ((srcPage.getRotation().angle + entry.rotation) % 360 + 360) % 360;
      const isQuarterTurn = entry.rotation === 90 || entry.rotation === 270;
      const visSrcW = isQuarterTurn ? srcSize.height : srcSize.width;
      const visSrcH = isQuarterTurn ? srcSize.width : srcSize.height;

      const { outW, outH } = computeTargetDimensions(
        visSrcW,
        visSrcH,
        options.pageSize,
        options.orientation
      );

      const useDirectCopy =
        options.pageSize === 'original' &&
        options.orientation === 'keep' &&
        !paperColors.needsRasterFilter;

      if (useDirectCopy) {
        const [copied] = await outDoc.copyPages(srcDoc, [idx]);
        outPage = outDoc.addPage(copied);
        if (entry.rotation !== 0) {
          outPage.setRotation(degrees(srcRot));
        }
        const sz = outPage.getSize();
        drawX = 0;
        drawY = 0;
        drawW = sz.width;
        drawH = sz.height;

        if (paperColors.tintRgb) {
          outPage.drawRectangle({
            x: 0,
            y: 0,
            width: sz.width,
            height: sz.height,
            color: rgb(paperColors.tintRgb.r, paperColors.tintRgb.g, paperColors.tintRgb.b),
            opacity: 0.35,
            blendMode: BlendMode.Multiply,
          });
        }
      } else {
        outPage = outDoc.addPage([outW, outH]);
        const bgRgb = hexToRgb01(
          paperColors.needsRasterFilter ? paperColors.bgHex : '#FFFFFF'
        );
        outPage.drawRectangle({
          x: 0,
          y: 0,
          width: outW,
          height: outH,
          color: rgb(bgRgb.r, bgRgb.g, bgRgb.b),
        });

        const fitScale = Math.min(outW / visSrcW, outH / visSrcH);
        drawW = visSrcW * fitScale;
        drawH = visSrcH * fitScale;
        drawX = (outW - drawW) / 2;
        drawY = (outH - drawH) / 2;

        let drewRaster = false;
        if (paperColors.needsRasterFilter) {
          const filteredPng = await renderFilteredPdfPagePng(
            docHash,
            idx + 1,
            srcSize.width,
            srcSize.height,
            paperColors.canvasFilter,
            Math.min(rasterScale, 2.2)
          );
          if (filteredPng) {
            const img = await outDoc.embedPng(filteredPng);
            if (entry.rotation === 0) {
              outPage.drawImage(img, { x: drawX, y: drawY, width: drawW, height: drawH });
            } else if (entry.rotation === 90) {
              outPage.drawImage(img, {
                x: drawX,
                y: drawY + drawH,
                width: drawH,
                height: drawW,
                rotate: degrees(-90),
              });
            } else if (entry.rotation === 180) {
              outPage.drawImage(img, {
                x: drawX + drawW,
                y: drawY + drawH,
                width: drawW,
                height: drawH,
                rotate: degrees(180),
              });
            } else {
              outPage.drawImage(img, {
                x: drawX + drawW,
                y: drawY,
                width: drawH,
                height: drawW,
                rotate: degrees(90),
              });
            }
            drewRaster = true;
          }
        }

        if (!drewRaster) {
          const embedded = await outDoc.embedPage(srcPage);
          if (entry.rotation === 0) {
            outPage.drawPage(embedded, { x: drawX, y: drawY, width: drawW, height: drawH });
          } else if (entry.rotation === 90) {
            outPage.drawPage(embedded, {
              x: drawX,
              y: drawY + drawH,
              width: drawH,
              height: drawW,
              rotate: degrees(-90),
            });
          } else if (entry.rotation === 180) {
            outPage.drawPage(embedded, {
              x: drawX + drawW,
              y: drawY + drawH,
              width: drawW,
              height: drawH,
              rotate: degrees(180),
            });
          } else {
            outPage.drawPage(embedded, {
              x: drawX + drawW,
              y: drawY,
              width: drawH,
              height: drawW,
              rotate: degrees(90),
            });
          }

          if (paperColors.tintRgb) {
            outPage.drawRectangle({
              x: drawX,
              y: drawY,
              width: drawW,
              height: drawH,
              color: rgb(paperColors.tintRgb.r, paperColors.tintRgb.g, paperColors.tintRgb.b),
              opacity: 0.35,
              blendMode: BlendMode.Multiply,
            });
          }
        }
      }
    } else {
      const ins = entry.insertedPage;
      const baseW = 612;
      const baseH = Math.round(baseW / (ins?.aspectRatio || 0.772));
      const { outW, outH } = computeTargetDimensions(
        baseW,
        baseH,
        options.pageSize,
        options.orientation
      );
      outPage = outDoc.addPage([outW, outH]);
      drawX = 0;
      drawY = 0;
      drawW = outW;
      drawH = outH;
      drawTemplateOnPdfPage(
        outPage,
        ins?.template ?? 'dot',
        outW,
        outH,
        paperColors.bgHex,
        paperColors.ruleHex,
        paperColors.accentRuleHex
      );
    }

    const pageId = entry.key;
    const layers = options.layers;

    // 1. Whiteouts
    if (layers.whiteouts) {
      for (const wo of sidecar.whiteouts.filter((w) => w.pageId === pageId)) {
        const c = hexToRgb01(wo.color);
        const rw = safeFinite(wo.width, 0.1, 0.005, 1) * drawW;
        const rh = safeFinite(wo.height, 0.05, 0.005, 1) * drawH;
        const wx = safeFinite(wo.x, 0, 0, 1);
        const wy = safeFinite(wo.y, 0, 0, 1);
        outPage.drawRectangle({
          x: drawX + wx * drawW,
          y: drawY + drawH - wy * drawH - rh,
          width: rw,
          height: rh,
          color: rgb(c.r, c.g, c.b),
        });
      }
    }

    // 2. Highlights
    if (layers.highlights) {
      for (const hi of sidecar.highlights.filter((h) => h.pageId === pageId)) {
        const hiColor =
          hi.color === 'coral' ? rgb(0.88, 0.48, 0.37) : rgb(0.95, 0.78, 0.42);
        for (const r of hi.rects) {
          const rw = safeFinite(r.width, 0.1, 0.001, 1) * drawW;
          const rh = safeFinite(r.height, 0.02, 0.001, 1) * drawH;
          const rx = safeFinite(r.x, 0, 0, 1);
          const ry = safeFinite(r.y, 0, 0, 1);
          outPage.drawRectangle({
            x: drawX + rx * drawW,
            y: drawY + drawH - ry * drawH - rh,
            width: rw,
            height: rh,
            color: hiColor,
            opacity: 0.34,
          });
        }
      }
    }

    // 3. Pasted Images
    if (layers.images) {
      for (const im of sidecar.images.filter((i) => i.pageId === pageId)) {
        try {
          const embedded = await embedImageFromDataUrl(
            outDoc,
            im.dataUrl,
            options.quality === 'compact'
          );
          if (!embedded) continue;
          const rw = safeFinite(im.width, 0.25, 0.01, 1) * drawW;
          const rh = safeFinite(im.height, 0.25, 0.01, 1) * drawH;
          const ix = safeFinite(im.x, 0.1, 0, 1);
          const iy = safeFinite(im.y, 0.1, 0, 1);
          outPage.drawImage(embedded, {
            x: drawX + ix * drawW,
            y: drawY + drawH - iy * drawH - rh,
            width: rw,
            height: rh,
          });
        } catch {
          // skip corrupt image
        }
      }
    }

    // 4. Ink Strokes
    if (layers.strokes) {
      const pageStrokes = sidecar.strokes.filter((s) => s.pageId === pageId);
      const inkPng = await rasterizeStrokesPng(pageStrokes, drawW, drawH, rasterScale);
      if (inkPng) {
        const img = await outDoc.embedPng(inkPng);
        outPage.drawImage(img, { x: drawX, y: drawY, width: drawW, height: drawH });
      }
    }

    // 5. Stamps
    if (layers.stamps) {
      for (const st of sidecar.stamps.filter((s) => s.pageId === pageId)) {
        const c = hexToRgb01(st.color);
        const col = rgb(c.r, c.g, c.b);
        const cx = drawX + st.x * drawW;
        const cy = drawY + drawH - st.y * drawH;
        const sz = Math.max(14, st.size * drawW);

        if (st.kind === 'check') {
          outPage.drawLine({
            start: { x: cx - sz * 0.4, y: cy },
            end: { x: cx - sz * 0.1, y: cy - sz * 0.32 },
            thickness: 2.2,
            color: col,
          });
          outPage.drawLine({
            start: { x: cx - sz * 0.1, y: cy - sz * 0.32 },
            end: { x: cx + sz * 0.45, y: cy + sz * 0.38 },
            thickness: 2.2,
            color: col,
          });
        } else if (st.kind === 'cross') {
          outPage.drawLine({
            start: { x: cx - sz * 0.35, y: cy - sz * 0.35 },
            end: { x: cx + sz * 0.35, y: cy + sz * 0.35 },
            thickness: 2.2,
            color: col,
          });
          outPage.drawLine({
            start: { x: cx - sz * 0.35, y: cy + sz * 0.35 },
            end: { x: cx + sz * 0.35, y: cy - sz * 0.35 },
            thickness: 2.2,
            color: col,
          });
        } else if (st.kind === 'circle') {
          outPage.drawCircle({
            x: cx,
            y: cy,
            size: sz * 0.45,
            borderColor: col,
            borderWidth: 1.8,
          });
        } else if (st.kind === 'box') {
          outPage.drawRectangle({
            x: cx - sz * 0.45,
            y: cy - sz * 0.45,
            width: sz * 0.9,
            height: sz * 0.9,
            borderColor: col,
            borderWidth: 1.8,
          });
        } else if (st.kind === 'date') {
          await drawTextSafe(
            outDoc,
            outPage,
            st.label ?? exportDateStr,
            {
              x: cx - sz,
              topY: cy + 6,
              size: 10,
              font: fontMono,
              fontKind: 'mono',
              colorHex: st.color,
              maxWidth: 160,
              lineHeight: 13,
              rasterScale: Math.min(rasterScale, 2.5),
            }
          );
        }
      }
    }

    // 6. Typed Text Boxes
    if (layers.textBoxes) {
      for (const tb of sidecar.textBoxes.filter((t) => t.pageId === pageId)) {
        if (!tb.text.trim()) continue;
        const font =
          tb.font === 'mono' || tb.font === 'courier'
            ? fontMono
            : tb.font === 'serif' || tb.font === 'garamond' || tb.font === 'stix'
            ? fontSerif
            : fontSans;
        const sizePt = safeFinite(tb.fontSizePt, 14, 6, 72);
        const x = drawX + safeFinite(tb.x, 0.1, 0, 0.98) * drawW;
        const topY = drawY + drawH - safeFinite(tb.y, 0.1, 0, 0.98) * drawH;
        const maxWidth = Math.max(80, safeFinite(tb.width, 0.3, 0.05, 1) * drawW);
        await drawTextSafe(outDoc, outPage, tb.text, {
          x,
          topY,
          size: sizePt,
          font,
          fontKind: tb.font,
          colorHex: tb.color,
          maxWidth,
          lineHeight: sizePt * 1.32,
          rasterScale: Math.min(rasterScale, 2.5),
        });
      }
    }

    // 7. KaTeX Math Nodes
    if (layers.mathNodes) {
      for (const mn of sidecar.mathNodes.filter((m) => m.pageId === pageId)) {
        const sizePt = safeFinite(mn.fontSizePt, 14, 8, 64);
        const html = renderLatexOnly(mn.latex, true);
        const rendered = await renderHtmlSnippetToPng(
          html,
          mn.color,
          sizePt,
          360,
          Math.min(rasterScale, 2.5)
        );
        const x = drawX + safeFinite(mn.x, 0.1, 0, 0.98) * drawW;
        const topY = drawY + drawH - safeFinite(mn.y, 0.1, 0, 0.98) * drawH;
        if (rendered) {
          try {
            const img = await outDoc.embedPng(rendered.png);
            const drawImgW = Math.min(280, rendered.widthPx * 0.72);
            const drawImgH = (rendered.heightPx / rendered.widthPx) * drawImgW;
            outPage.drawImage(img, {
              x,
              y: topY - drawImgH,
              width: drawImgW,
              height: drawImgH,
            });
            continue;
          } catch {
            // fallback below
          }
        }
        await drawTextSafe(outDoc, outPage, mn.latex, {
          x,
          topY,
          size: sizePt,
          font: fontMono,
          fontKind: 'mono',
          colorHex: mn.color,
          maxWidth: Math.max(120, drawX + drawW - x - 24),
          lineHeight: sizePt * 1.3,
        });
      }
    }

    // 8. Inline Study Notes
    if (layers.noteBoxes) {
      for (const nb of sidecar.noteBoxes.filter((n) => n.pageId === pageId)) {
        if (!nb.content.trim()) continue;
        const html = renderMarkdownWithKatex(nb.content);
        const rendered = await renderHtmlSnippetToPng(
          html,
          '#1E1D1A',
          12,
          320,
          Math.min(rasterScale, 2.5)
        );
        const x = drawX + safeFinite(nb.x, 0.1, 0, 0.98) * drawW;
        const topY = drawY + drawH - safeFinite(nb.y, 0.1, 0, 0.98) * drawH;
        if (rendered) {
          try {
            const img = await outDoc.embedPng(rendered.png);
            const drawImgW = Math.min(240, rendered.widthPx * 0.72);
            const drawImgH = (rendered.heightPx / rendered.widthPx) * drawImgW;
            outPage.drawImage(img, {
              x,
              y: topY - drawImgH,
              width: drawImgW,
              height: drawImgH,
            });
            continue;
          } catch {
            // fallback below
          }
        }
        await drawTextSafe(outDoc, outPage, nb.content, {
          x,
          topY,
          size: 11,
          font: fontSans,
          fontKind: 'sans',
          colorHex: '#1E1D1A',
          maxWidth: Math.max(90, safeFinite(nb.width, 0.3, 0.08, 1) * drawW),
          lineHeight: 14.5,
        });
      }
    }

    // 9. Document Marks (Watermark, Headers/Footers, Page Numbers)
    const { width: pageFullW, height: pageFullH } = outPage.getSize();

    if (options.watermark.enabled && options.watermark.text.trim()) {
      const wmText = stripNonWinAnsi(options.watermark.text.trim());
      const wmRgb = hexToRgb01(options.watermark.color);
      const wmSize = safeFinite(options.watermark.fontSizePt, 42, 10, 120);
      const wmOpacity = safeFinite(options.watermark.opacity, 0.16, 0.04, 0.9);
      const textWidth = fontBold.widthOfTextAtSize(wmText, wmSize);

      if (options.watermark.position === 'diagonal') {
        const angleRad = Math.PI / 4;
        outPage.drawText(wmText, {
          x: pageFullW / 2 - (textWidth / 2) * Math.cos(angleRad),
          y: pageFullH / 2 - (textWidth / 2) * Math.sin(angleRad),
          size: wmSize,
          font: fontBold,
          color: rgb(wmRgb.r, wmRgb.g, wmRgb.b),
          opacity: wmOpacity,
          rotate: degrees(45),
        });
      } else if (options.watermark.position === 'top-right') {
        const sz = Math.min(wmSize, 22);
        const w = fontBold.widthOfTextAtSize(wmText, sz);
        outPage.drawText(wmText, {
          x: Math.max(20, pageFullW - w - 28),
          y: pageFullH - 36,
          size: sz,
          font: fontBold,
          color: rgb(wmRgb.r, wmRgb.g, wmRgb.b),
          opacity: wmOpacity,
        });
      } else {
        const sz = Math.min(wmSize, 20);
        const w = fontBold.widthOfTextAtSize(wmText, sz);
        outPage.drawText(wmText, {
          x: Math.max(20, (pageFullW - w) / 2),
          y: 26,
          size: sz,
          font: fontBold,
          color: rgb(wmRgb.r, wmRgb.g, wmRgb.b),
          opacity: wmOpacity,
        });
      }
    }

    const tokenCtx = {
      title: markTitle,
      date: exportDateStr,
      page: options.pageNumbers.startNumber - 1 + visualNum,
      total: options.pageNumbers.startNumber - 1 + totalOutPages,
    };

    if (options.headerFooter.enabled) {
      const hfColor = rgb(0.42, 0.4, 0.36);
      const hfSize = 9;
      const margin = 28;
      const hY = pageFullH - 20;
      const fY = 14;

      const drawSlot = (raw: string, align: 'left' | 'center' | 'right', y: number) => {
        const resolved = stripNonWinAnsi(interpolateMarkTokens(raw, tokenCtx)).trim();
        if (!resolved) return;
        const tw = fontSans.widthOfTextAtSize(resolved, hfSize);
        const x =
          align === 'left'
            ? margin
            : align === 'center'
            ? Math.max(margin, (pageFullW - tw) / 2)
            : Math.max(margin, pageFullW - margin - tw);
        outPage.drawText(resolved, {
          x,
          y,
          size: hfSize,
          font: fontSans,
          color: hfColor,
        });
      };

      drawSlot(options.headerFooter.headerLeft, 'left', hY);
      drawSlot(options.headerFooter.headerCenter, 'center', hY);
      drawSlot(options.headerFooter.headerRight, 'right', hY);
      drawSlot(options.headerFooter.footerLeft, 'left', fY);
      drawSlot(options.headerFooter.footerCenter, 'center', fY);
      drawSlot(options.headerFooter.footerRight, 'right', fY);
    }

    if (options.pageNumbers.enabled) {
      const label = formatPageNumberLabel(options.pageNumbers, visualNum, totalOutPages);
      const sz = 9.5;
      const tw = fontSans.widthOfTextAtSize(label, sz);
      const margin = 28;
      const pos = options.pageNumbers.position;
      const x =
        pos === 'bottom-left'
          ? margin
          : pos === 'bottom-center'
          ? Math.max(margin, (pageFullW - tw) / 2)
          : Math.max(margin, pageFullW - margin - tw);
      const y = pos === 'top-right' ? pageFullH - 22 : 16;
      outPage.drawText(label, {
        x,
        y,
        size: sz,
        font: fontSans,
        color: rgb(0.35, 0.33, 0.3),
      });
    }
  }

  // 10. Metadata handling
  if (options.metadata.mode === 'strip') {
    outDoc.setTitle('');
    outDoc.setAuthor('');
    outDoc.setSubject('');
    outDoc.setKeywords([]);
    outDoc.setProducer('');
    outDoc.setCreator('');
    clearUnusedInfoForStrip(outDoc);
  } else if (options.metadata.mode === 'keep') {
    if (srcDoc.getTitle()) outDoc.setTitle(srcDoc.getTitle()!);
    if (srcDoc.getAuthor()) outDoc.setAuthor(srcDoc.getAuthor()!);
    if (srcDoc.getSubject()) outDoc.setSubject(srcDoc.getSubject()!);
    const kws = srcDoc.getKeywords();
    if (kws) outDoc.setKeywords(kws.split(/[,\s]+/).filter(Boolean));
  } else {
    if (options.metadata.title.trim()) outDoc.setTitle(options.metadata.title.trim());
    if (options.metadata.author.trim()) outDoc.setAuthor(options.metadata.author.trim());
    if (options.metadata.subject.trim()) outDoc.setSubject(options.metadata.subject.trim());
    if (options.metadata.keywords.trim()) {
      outDoc.setKeywords(
        options.metadata.keywords
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );
    }
  }

  // 11. Encryption / Password Security
  if (options.security.enabled) {
    applyPdfEncryption(outDoc, options.security);
    return await outDoc.save({ useObjectStreams: false });
  }

  return await outDoc.save({
    useObjectStreams: options.useObjectStreams,
  });
}

export async function renderEntryToCanvas(
  docHash: string,
  entry: PageEntry,
  visualNum: number,
  totalOutPages: number,
  sidecar: DocumentSidecar,
  options: PdfExportOptions,
  scaleOverride?: number
): Promise<HTMLCanvasElement> {
  if (typeof document === 'undefined') {
    throw new Error('PNG export requires a browser canvas environment.');
  }

  const paperColors = resolvePaperLookColors(options.paperLook, options.preferences);
  const scale = scaleOverride ?? getRasterScaleForQuality(options.quality);

  let baseW = 612;
  let baseH = 792;
  let pdfCanvas: HTMLCanvasElement | null = null;

  if (entry.kind === 'pdf' && entry.pdfPageIndex !== undefined) {
    const { pdfEngine } = await import('@/lib/pdfEngine');
    const pageNum1 = entry.pdfPageIndex + 1;
    const rot = entry.rotation || 0;
    const meta = await pdfEngine.getPageMeta(docHash, pageNum1);
    const rotated = Math.abs(rot % 180) === 90;
    baseW = rotated ? meta.heightPt : meta.widthPt;
    baseH = rotated ? meta.widthPt : meta.heightPt;

    const { outW, outH } = computeTargetDimensions(
      baseW,
      baseH,
      options.pageSize,
      options.orientation
    );
    const fitScale = Math.min(outW / Math.max(1, baseW), outH / Math.max(1, baseH));
    const renderWidthPx = Math.max(16, Math.round(baseW * fitScale * scale));

    pdfCanvas = document.createElement('canvas');
    // isBackgroundNeighbor=true fixes effective DPR to 1 so renderWidthPx matches exact export pixels
    await pdfEngine.renderPageToCanvas(
      docHash,
      pageNum1,
      pdfCanvas,
      renderWidthPx,
      rot,
      16_000_000,
      { isBackgroundNeighbor: true }
    );
    baseW = outW;
    baseH = outH;
  } else {
    const rawW = 612;
    const rawH = Math.round(rawW / (entry.insertedPage?.aspectRatio || 0.772));
    const dims = computeTargetDimensions(rawW, rawH, options.pageSize, options.orientation);
    baseW = dims.outW;
    baseH = dims.outH;
  }

  const outCanvas = document.createElement('canvas');
  outCanvas.width = Math.max(1, Math.round(baseW * scale));
  outCanvas.height = Math.max(1, Math.round(baseH * scale));
  const ctx = outCanvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  ctx.fillStyle = paperColors.bgHex;
  ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);

  if (pdfCanvas) {
    const dx = Math.round((outCanvas.width - pdfCanvas.width) / 2);
    const dy = Math.round((outCanvas.height - pdfCanvas.height) / 2);
    ctx.save();
    if (paperColors.canvasFilter && paperColors.canvasFilter !== 'none') {
      ctx.filter = paperColors.canvasFilter;
    }
    ctx.drawImage(pdfCanvas, dx, dy);
    ctx.restore();
    releaseCanvas(pdfCanvas);
    pdfCanvas = null;
    if (options.paperLook === 'warm-cream') {
      ctx.save();
      ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = 'rgba(246, 241, 227, 0.35)';
      ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);
      ctx.restore();
    }
  } else {
    const tpl = entry.insertedPage?.template ?? 'dot';
    ctx.fillStyle = paperColors.ruleHex;
    ctx.strokeStyle = paperColors.ruleHex;
    if (tpl === 'dot') {
      const step = 18 * scale;
      for (let x = step; x < outCanvas.width; x += step) {
        for (let y = step; y < outCanvas.height; y += step) {
          ctx.beginPath();
          ctx.arc(x, y, 0.9 * scale, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else if (tpl === 'grid') {
      const step = 20 * scale;
      ctx.lineWidth = Math.max(1, 0.5 * scale);
      for (let x = step; x < outCanvas.width; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, outCanvas.height);
        ctx.stroke();
      }
      for (let y = step; y < outCanvas.height; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(outCanvas.width, y);
        ctx.stroke();
      }
    } else if (tpl === 'ruled') {
      ctx.strokeStyle = paperColors.accentRuleHex;
      ctx.lineWidth = Math.max(1, 0.8 * scale);
      ctx.beginPath();
      ctx.moveTo(48 * scale, 0);
      ctx.lineTo(48 * scale, outCanvas.height);
      ctx.stroke();
      ctx.strokeStyle = paperColors.ruleHex;
      ctx.lineWidth = Math.max(1, 0.5 * scale);
      for (let y = 48 * scale; y < outCanvas.height - 32 * scale; y += 22 * scale) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(outCanvas.width, y);
        ctx.stroke();
      }
    }
  }

  const pageId = entry.key;
  const w = outCanvas.width;
  const h = outCanvas.height;
  const layers = options.layers;
  const exportDateStr = new Date().toISOString().slice(0, 10);

  if (layers.whiteouts) {
    for (const wo of sidecar.whiteouts.filter((it) => it.pageId === pageId)) {
      ctx.fillStyle = wo.color;
      ctx.fillRect(wo.x * w, wo.y * h, wo.width * w, wo.height * h);
    }
  }

  if (layers.highlights) {
    for (const hi of sidecar.highlights.filter((it) => it.pageId === pageId)) {
      ctx.save();
      ctx.globalAlpha = 0.34;
      ctx.fillStyle = hi.color === 'coral' ? '#E07A5F' : '#F3C86A';
      for (const r of hi.rects) {
        ctx.fillRect(r.x * w, r.y * h, r.width * w, r.height * h);
      }
      ctx.restore();
    }
  }

  if (layers.images) {
    for (const im of sidecar.images.filter((it) => it.pageId === pageId)) {
      try {
        const img = await loadImageWithTimeout(im.dataUrl);
        ctx.drawImage(img, im.x * w, im.y * h, im.width * w, im.height * h);
      } catch {
        // skip
      }
    }
  }

  if (layers.strokes) {
    for (const st of sidecar.strokes.filter((s) => s.pageId === pageId)) {
      const pathStr = renderStrokeSvgPath(st, w, h, 65);
      if (!pathStr) continue;
      ctx.save();
      ctx.globalAlpha = st.opacity;
      if (st.multiply) ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = st.color;
      ctx.fill(new Path2D(pathStr));
      ctx.restore();
    }
  }

  if (layers.stamps) {
    for (const st of sidecar.stamps.filter((s) => s.pageId === pageId)) {
      const cx = st.x * w;
      const cy = st.y * h;
      const sz = Math.max(14 * scale, st.size * w);
      ctx.save();
      ctx.strokeStyle = st.color;
      ctx.fillStyle = st.color;
      ctx.lineWidth = Math.max(1.5, 2.2 * scale);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (st.kind === 'check') {
        ctx.beginPath();
        ctx.moveTo(cx - sz * 0.4, cy);
        ctx.lineTo(cx - sz * 0.1, cy + sz * 0.32);
        ctx.lineTo(cx + sz * 0.45, cy - sz * 0.38);
        ctx.stroke();
      } else if (st.kind === 'cross') {
        ctx.beginPath();
        ctx.moveTo(cx - sz * 0.35, cy - sz * 0.35);
        ctx.lineTo(cx + sz * 0.35, cy + sz * 0.35);
        ctx.moveTo(cx - sz * 0.35, cy + sz * 0.35);
        ctx.lineTo(cx + sz * 0.35, cy - sz * 0.35);
        ctx.stroke();
      } else if (st.kind === 'circle') {
        ctx.beginPath();
        ctx.arc(cx, cy, sz * 0.45, 0, Math.PI * 2);
        ctx.stroke();
      } else if (st.kind === 'box') {
        ctx.strokeRect(cx - sz * 0.45, cy - sz * 0.45, sz * 0.9, sz * 0.9);
      } else if (st.kind === 'date') {
        ctx.font = `${10 * scale}px monospace`;
        ctx.fillText(st.label ?? exportDateStr, cx - sz, cy);
      }
      ctx.restore();
    }
  }

  if (layers.textBoxes) {
    for (const tb of sidecar.textBoxes.filter((t) => t.pageId === pageId)) {
      if (!tb.text.trim()) continue;
      const fontFamily = resolveExportFontFamily(tb.font);
      const px = tb.fontSizePt * scale;
      ctx.save();
      ctx.fillStyle = tb.color;
      ctx.font = `${px}px ${fontFamily}`;
      ctx.textBaseline = 'top';
      tb.text.split(/\r?\n/).forEach((line, idx) => {
        ctx.fillText(line, tb.x * w, tb.y * h + idx * px * 1.32, Math.max(80, tb.width * w));
      });
      ctx.restore();
    }
  }

  if (layers.mathNodes) {
    for (const mn of sidecar.mathNodes.filter((m) => m.pageId === pageId)) {
      ctx.save();
      ctx.fillStyle = mn.color;
      ctx.font = `${mn.fontSizePt * scale}px 'JetBrains Mono', monospace`;
      ctx.textBaseline = 'top';
      ctx.fillText(mn.latex, mn.x * w, mn.y * h);
      ctx.restore();
    }
  }

  if (layers.noteBoxes) {
    for (const nb of sidecar.noteBoxes.filter((n) => n.pageId === pageId)) {
      if (!nb.content.trim()) continue;
      ctx.save();
      ctx.fillStyle = '#1E1D1A';
      ctx.font = `${11 * scale}px sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillText(nb.content, nb.x * w, nb.y * h, Math.max(80, nb.width * w));
      ctx.restore();
    }
  }

  if (options.watermark.enabled && options.watermark.text.trim()) {
    ctx.save();
    ctx.globalAlpha = options.watermark.opacity;
    ctx.fillStyle = options.watermark.color;
    const wmPx = options.watermark.fontSizePt * scale;
    ctx.font = `bold ${wmPx}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (options.watermark.position === 'diagonal') {
      ctx.translate(w / 2, h / 2);
      ctx.rotate(-Math.PI / 4);
      ctx.fillText(options.watermark.text.trim(), 0, 0);
    } else if (options.watermark.position === 'top-right') {
      ctx.textAlign = 'right';
      ctx.fillText(options.watermark.text.trim(), w - 24 * scale, 28 * scale);
    } else {
      ctx.fillText(options.watermark.text.trim(), w / 2, h - 24 * scale);
    }
    ctx.restore();
  }

  if (options.headerFooter.enabled) {
    const tokenCtx = {
      title: options.metadata.title || options.meta?.title || 'Document',
      date: exportDateStr,
      page: options.pageNumbers.startNumber - 1 + visualNum,
      total: options.pageNumbers.startNumber - 1 + totalOutPages,
    };
    ctx.save();
    ctx.fillStyle = '#6B665D';
    ctx.font = `${9 * scale}px sans-serif`;
    const margin = 28 * scale;
    const drawPngSlot = (raw: string, align: CanvasTextAlign, x: number, y: number) => {
      const val = interpolateMarkTokens(raw, tokenCtx).trim();
      if (!val) return;
      ctx.textAlign = align;
      ctx.fillText(val, x, y);
    };
    drawPngSlot(options.headerFooter.headerLeft, 'left', margin, 18 * scale);
    drawPngSlot(options.headerFooter.headerCenter, 'center', w / 2, 18 * scale);
    drawPngSlot(options.headerFooter.headerRight, 'right', w - margin, 18 * scale);
    drawPngSlot(options.headerFooter.footerLeft, 'left', margin, h - 14 * scale);
    drawPngSlot(options.headerFooter.footerCenter, 'center', w / 2, h - 14 * scale);
    drawPngSlot(options.headerFooter.footerRight, 'right', w - margin, h - 14 * scale);
    ctx.restore();
  }

  if (options.pageNumbers.enabled) {
    const label = formatPageNumberLabel(options.pageNumbers, visualNum, totalOutPages);
    ctx.save();
    ctx.fillStyle = '#59554D';
    ctx.font = `${10 * scale}px sans-serif`;
    const pos = options.pageNumbers.position;
    ctx.textAlign =
      pos === 'bottom-left' ? 'left' : pos === 'bottom-center' ? 'center' : 'right';
    const x =
      pos === 'bottom-left' ? 28 * scale : pos === 'bottom-center' ? w / 2 : w - 28 * scale;
    const y = pos === 'top-right' ? 22 * scale : h - 18 * scale;
    ctx.fillText(label, x, y);
    ctx.restore();
  }

  return outCanvas;
}

async function renderEntryToPngBytes(
  docHash: string,
  entry: PageEntry,
  visualNum: number,
  totalOutPages: number,
  sidecar: DocumentSidecar,
  options: PdfExportOptions
): Promise<Uint8Array> {
  const outCanvas = await renderEntryToCanvas(
    docHash,
    entry,
    visualNum,
    totalOutPages,
    sidecar,
    options
  );
  try {
    const blob = await new Promise<Blob | null>((resolve) =>
      outCanvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) throw new Error('Failed to encode PNG image');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    releaseCanvas(outCanvas);
  }
}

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

    const zipEntries: { name: string; bytes: Uint8Array }[] = [];
    for (let i = 0; i < targetEntries.length; i++) {
      const png = await renderEntryToPngBytes(
        docHash,
        targetEntries[i],
        i + 1,
        targetEntries.length,
        sidecar,
        options
      );
      zipEntries.push({
        name: `page-${String(i + 1).padStart(3, '0')}.png`,
        bytes: png,
      });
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
