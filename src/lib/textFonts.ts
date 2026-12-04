import type { TextFontChoice } from '@/types/folio';

export interface TextFontOption {
  id: TextFontChoice;
  label: string;
  group: 'Core' | 'Academic & Form' | 'Handwriting';
  fontFamily: string;
  exportFamily: string;
  rasterizeOnExport: boolean;
}

/**
 * Canonical registry of fonts available in homework / PDF annotation text boxes.
 * Shared across TextMiniToolbar, PdfPageSheet, and pdfExporter to prevent drift.
 */
export const TEXT_FONT_OPTIONS: readonly TextFontOption[] = [
  {
    id: 'sans',
    label: 'Sans',
    group: 'Core',
    fontFamily: 'var(--font-ui)',
    exportFamily: "'IBM Plex Sans', 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif",
    rasterizeOnExport: false,
  },
  {
    id: 'serif',
    label: 'Literata Serif',
    group: 'Core',
    fontFamily: "'Literata', Georgia, serif",
    exportFamily: "'Literata', Georgia, 'Times New Roman', serif",
    rasterizeOnExport: false,
  },
  {
    id: 'mono',
    label: 'JetBrains Mono',
    group: 'Core',
    fontFamily: 'var(--font-mono)',
    exportFamily: "'JetBrains Mono', ui-monospace, monospace",
    rasterizeOnExport: false,
  },
  {
    id: 'garamond',
    label: 'EB Garamond',
    group: 'Academic & Form',
    fontFamily: "'EB Garamond', Georgia, serif",
    exportFamily: "'EB Garamond', Georgia, serif",
    rasterizeOnExport: true,
  },
  {
    id: 'stix',
    label: 'STIX Math',
    group: 'Academic & Form',
    fontFamily: "'STIX Two Text', Georgia, serif",
    exportFamily: "'STIX Two Text', Georgia, serif",
    rasterizeOnExport: true,
  },
  {
    id: 'courier',
    label: 'Courier Prime',
    group: 'Academic & Form',
    fontFamily: "'Courier Prime', ui-monospace, monospace",
    exportFamily: "'Courier Prime', ui-monospace, monospace",
    rasterizeOnExport: true,
  },
  {
    id: 'patrick',
    label: 'Patrick Hand',
    group: 'Handwriting',
    fontFamily: "'Patrick Hand', cursive, sans-serif",
    exportFamily: "'Patrick Hand', cursive, sans-serif",
    rasterizeOnExport: true,
  },
  {
    id: 'caveat',
    label: 'Caveat Script',
    group: 'Handwriting',
    fontFamily: "'Caveat', cursive, sans-serif",
    exportFamily: "'Caveat', cursive, sans-serif",
    rasterizeOnExport: true,
  },
  {
    id: 'shantell',
    label: 'Shantell Sans',
    group: 'Handwriting',
    fontFamily: "'Shantell Sans', cursive, sans-serif",
    exportFamily: "'Shantell Sans', cursive, sans-serif",
    rasterizeOnExport: true,
  },
] as const;

const FONT_MAP = new Map<string, TextFontOption>(
  TEXT_FONT_OPTIONS.map((opt) => [opt.id, opt])
);

export const TEXT_FONT_SIZES = [10, 11, 12, 14, 16, 18, 20, 24] as const;

export const TEXT_INK_DOTS: readonly { label: string; color: string }[] = [
  { label: 'Charcoal', color: '#1E1D1A' },
  { label: 'Homework Blue', color: '#1E3A8A' },
  { label: 'Coral', color: '#C84B31' },
];

/** Resolves CSS font-family for live text box rendering in the viewport. */
export function resolveTextFontFamily(choice: TextFontChoice | string | undefined): string {
  return FONT_MAP.get(choice ?? 'sans')?.fontFamily ?? 'var(--font-ui)';
}

/** Resolves concrete CSS font-family for offscreen export canvas rendering. */
export function resolveExportFontFamily(choice: TextFontChoice | string | undefined): string {
  return (
    FONT_MAP.get(choice ?? 'sans')?.exportFamily ??
    "'IBM Plex Sans', system-ui, -apple-system, 'Segoe UI', sans-serif"
  );
}

/** Returns true when flattened PDF export must preserve styled glyphs via 2x PNG rasterization. */
export function shouldRasterizeStyledFont(choice: TextFontChoice | string | undefined): boolean {
  return FONT_MAP.get(choice ?? 'sans')?.rasterizeOnExport ?? false;
}
