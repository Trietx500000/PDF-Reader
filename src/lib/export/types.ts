import type {
  AppPreferences,
  DocumentSidecar,
  FolioDocumentMeta,
  PageEntry,
} from '@/types/folio';
import {
  DEFAULT_PDF_PERMISSIONS,
  DEFAULT_PDF_SECURITY,
  type PdfSecurityOptions,
} from '@/lib/pdfEncrypt';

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
    params?.selectedPageKeys && params?.selectedPageKeys.length > 0
      ? ''
      : `1-${Math.max(1, params?.meta?.pageCount ?? 1)}`;

  return {
    format: 'pdf',
    fileName: `${baseName}-folio-edited.pdf`,
    pageScope:
      params?.selectedPageKeys && params?.selectedPageKeys.length > 0 ? 'custom' : 'all',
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
