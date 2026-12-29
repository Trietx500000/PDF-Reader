import type {
  AppPreferences,
  CornerGeometryId,
  OpticalFilterId,
  PaperTemplateId,
  PenSetId,
  ThemeId,
  TypographyPairingId,
} from '@/types/folio';

export interface FolioTheme {
  id: ThemeId;
  name: string;
  category: 'Daylight & Archival' | 'Low-Glare Dark' | 'Specialized';
  isDark: boolean;
  defaultOpticalFilter: OpticalFilterId;
  tokens: {
    desk: string;
    surface: string;
    paper: string;
    border: string;
    ink: string;
    muted: string;
    accent: string;
    correction: string;
    homework: string;
  };
}

export const FOLIO_THEMES: FolioTheme[] = [
  {
    id: 'warm-washi',
    name: 'Warm Washi',
    category: 'Daylight & Archival',
    isDark: false,
    defaultOpticalFilter: 'warm',
    tokens: {
      desk: '#EAE5D9',
      surface: '#F5F2EA',
      paper: '#FCFBF8',
      border: '#D5CFC2',
      ink: '#1E1D1A',
      muted: '#6E6A61',
      accent: '#2B5B4E',
      correction: '#C84B31',
      homework: '#1E3A8A',
    },
  },
  {
    id: 'penguin-classic',
    name: 'Penguin Classic',
    category: 'Daylight & Archival',
    isDark: false,
    defaultOpticalFilter: 'warm',
    tokens: {
      desk: '#E6DFD3',
      surface: '#F4EFE6',
      paper: '#FAF6EE',
      border: '#CFC6B8',
      ink: '#221F1D',
      muted: '#736B62',
      accent: '#D95D24',
      correction: '#B83227',
      homework: '#1E3A8A',
    },
  },
  {
    id: 'moleskine-ivory',
    name: 'Moleskine Ivory',
    category: 'Daylight & Archival',
    isDark: false,
    defaultOpticalFilter: 'warm',
    tokens: {
      desk: '#E3DEC9',
      surface: '#F2EEDB',
      paper: '#F7F3E3',
      border: '#CBC4AE',
      ink: '#26241E',
      muted: '#757060',
      accent: '#3B4D6B',
      correction: '#C44536',
      homework: '#1E3A8A',
    },
  },
  {
    id: 'swiss-grid',
    name: 'Swiss Grid',
    category: 'Daylight & Archival',
    isDark: false,
    defaultOpticalFilter: 'original',
    tokens: {
      desk: '#E5E7EB',
      surface: '#F8F9FA',
      paper: '#FFFFFF',
      border: '#CBD0D6',
      ink: '#111315',
      muted: '#5C636A',
      accent: '#0055FF',
      correction: '#E02424',
      homework: '#1E3A8A',
    },
  },
  {
    id: 'kyoto-moss',
    name: 'Kyoto Moss',
    category: 'Low-Glare Dark',
    isDark: true,
    defaultOpticalFilter: 'smartDark',
    tokens: {
      desk: '#121614',
      surface: '#1A201D',
      paper: '#161A18',
      border: '#2B3530',
      ink: '#D8DFD9',
      muted: '#7E8F85',
      accent: '#7FA38B',
      correction: '#E06C53',
      homework: '#7AA2F7',
    },
  },
  {
    id: 'nordic-fjord',
    name: 'Nordic Fjord',
    category: 'Low-Glare Dark',
    isDark: true,
    defaultOpticalFilter: 'smartDark',
    tokens: {
      desk: '#11161D',
      surface: '#18202A',
      paper: '#141B24',
      border: '#283444',
      ink: '#DCE4EC',
      muted: '#7A8B9E',
      accent: '#689DC9',
      correction: '#E07A5F',
      homework: '#7DCFFF',
    },
  },
  {
    id: 'obsidian-espresso',
    name: 'Obsidian Espresso',
    category: 'Low-Glare Dark',
    isDark: true,
    defaultOpticalFilter: 'smartDark',
    tokens: {
      desk: '#161311',
      surface: '#201C19',
      paper: '#1B1714',
      border: '#332C27',
      ink: '#E6DFD5',
      muted: '#8C8175',
      accent: '#D99B26',
      correction: '#D95B43',
      homework: '#82AAFF',
    },
  },
  {
    id: 'tokyo-midnight',
    name: 'Tokyo Midnight (OLED)',
    category: 'Low-Glare Dark',
    isDark: true,
    defaultOpticalFilter: 'smartDark',
    tokens: {
      desk: '#000000',
      surface: '#0D0E10',
      paper: '#070809',
      border: '#22252A',
      ink: '#E2E4E8',
      muted: '#6E737D',
      accent: '#5E9EFF',
      correction: '#FF5A5F',
      homework: '#7EB6FF',
    },
  },
  {
    id: 'kindle-eink',
    name: 'Kindle E-Ink',
    category: 'Specialized',
    isDark: false,
    defaultOpticalFilter: 'grayscale',
    tokens: {
      desk: '#D4D6D3',
      surface: '#E5E7E4',
      paper: '#ECEEEB',
      border: '#B5B8B4',
      ink: '#181918',
      muted: '#595C58',
      accent: '#2E302E',
      correction: '#181918',
      homework: '#181918',
    },
  },
  {
    id: 'cyanotype',
    name: 'Cyanotype',
    category: 'Specialized',
    isDark: true,
    defaultOpticalFilter: 'smartDark',
    tokens: {
      desk: '#0D1B2A',
      surface: '#13263A',
      paper: '#102030',
      border: '#234160',
      ink: '#E0F0FF',
      muted: '#789EC2',
      accent: '#4CC9F0',
      correction: '#FFB703',
      homework: '#90E0EF',
    },
  },
];

export const PAPER_TEMPLATES: { id: PaperTemplateId; label: string; short: string }[] = [
  { id: 'dot', label: '5mm Engineering Dot', short: '5mm Dot' },
  { id: 'grid', label: 'Graph Grid', short: 'Grid' },
  { id: 'ruled', label: 'College Ruled (7.1mm)', short: 'Ruled' },
  { id: 'cornell', label: 'Cornell Note Sheet', short: 'Cornell' },
  { id: 'blank', label: 'Blank Archival', short: 'Blank' },
];

export interface PenSetConfig {
  id: PenSetId;
  name: string;
  fine: string;
  coral: string;
  highlighter: string;
  fourth: string;
}

export const PEN_SETS: PenSetConfig[] = [
  {
    id: 'academic',
    name: 'Academic Standard',
    fine: '#1E1D1A',
    coral: '#C84B31',
    highlighter: '#F3C86A',
    fourth: '#1E3A8A',
  },
  {
    id: 'muji',
    name: 'Muji Gel',
    fine: '#232322',
    coral: '#D45B47',
    highlighter: '#F5D07A',
    fourth: '#264E86',
  },
  {
    id: 'blueprint',
    name: 'Blueprint Technical',
    fine: '#1D3557',
    coral: '#E63946',
    highlighter: '#90E0EF',
    fourth: '#457B9D',
  },
  {
    id: 'graphite',
    name: 'Monochrome Graphite',
    fine: '#2D2E2C',
    coral: '#595C58',
    highlighter: '#C9CCC8',
    fourth: '#181918',
  },
];

export const TYPOGRAPHY_PAIRINGS: {
  id: TypographyPairingId;
  name: string;
  subtitle: string;
  uiFont: string;
  readingFont: string;
  monoFont: string;
}[] = [
  {
    id: 'technical',
    name: 'Technical Studio',
    subtitle: 'IBM Plex Sans · JetBrains Mono · KaTeX',
    uiFont: "'IBM Plex Sans', system-ui, -apple-system, sans-serif",
    readingFont: "'IBM Plex Sans', system-ui, sans-serif",
    monoFont: "'JetBrains Mono', ui-monospace, monospace",
  },
  {
    id: 'literary',
    name: 'Literary Book',
    subtitle: 'Inter · Literata',
    uiFont: "'Inter', system-ui, -apple-system, sans-serif",
    readingFont: "'Literata', Georgia, serif",
    monoFont: "'JetBrains Mono', ui-monospace, monospace",
  },
  {
    id: 'classic',
    name: 'Classic Academic',
    subtitle: 'Source Sans 3 · STIX Two Text',
    uiFont: "'Source Sans 3', system-ui, -apple-system, sans-serif",
    readingFont: "'STIX Two Text', Georgia, serif",
    monoFont: "'JetBrains Mono', ui-monospace, monospace",
  },
];

export const CORNER_GEOMETRIES: {
  id: CornerGeometryId;
  name: string;
  uiRadius: string;
  paperRadius: string;
}[] = [
  { id: 'tactile', name: 'Tactile (6–8px)', uiRadius: '7px', paperRadius: '2px' },
  { id: 'chamfer', name: 'Micro-Chamfer (2px)', uiRadius: '2px', paperRadius: '2px' },
  { id: 'strict', name: 'Strict Architectural (0px)', uiRadius: '0px', paperRadius: '0px' },
];

export const DEFAULT_PREFERENCES: AppPreferences = {
  themeId: 'warm-washi',
  syncPageToTheme: true,
  opticalFilter: 'warm',
  warmth: 30,
  cleanScans: false,
  scanThreshold: 40,
  warmAtNight: false,
  stylusOnly: false,
  eraserMode: 'whole',
  twoFingerTapUndo: true,
  penSmoothing: 65,
  paperTemplate: 'dot',
  penSet: 'academic',
  typography: 'technical',
  cornerGeometry: 'tactile',
  scratchpadSplitRatio: 50,
  autoOpenScratchpadForSlides: false,
  readLayout: 'continuous',
  readMarginsPx: 32,
  readingRuler: false,
  readingRulerLines: 2,
  autoHideTopBarInRead: true,
  autoHideBottomToolbar: true,
  epubFontFamily: 'literary',
  epubFontSizePx: 18,
  epubLineHeight: 1.72,
  epubMeasureCh: 66,
  epubParagraphSpacingEm: 0.95,
  epubLetterSpacingEm: 0,
  epubTextAlign: 'left',
  activeOcrModelId: 'mixtex-onnx',
  activeTextOcrModelId: 'ppocr-en-lite',
  ocrCustomModelPath: null,
  ocrCustomRuntimePath: null,
  ocrMaxTokens: 296,
  ocrLocalEndpointUrl: '',
  copyImportedPdfs: false,
};

export function getThemeById(id: ThemeId): FolioTheme {
  return FOLIO_THEMES.find((t) => t.id === id) ?? FOLIO_THEMES[0];
}

export function getPenSet(id: PenSetId): PenSetConfig {
  return PEN_SETS.find((p) => p.id === id) ?? PEN_SETS[0];
}

export function isNightHour(): boolean {
  const hour = new Date().getHours();
  return hour >= 21 || hour < 6;
}

export function resolveEffectiveOpticalFilter(prefs: AppPreferences): OpticalFilterId {
  const theme = getThemeById(prefs.themeId);
  if (prefs.cleanScans) return 'cleanScans';
  if (prefs.syncPageToTheme) {
    return theme.defaultOpticalFilter;
  }
  return prefs.opticalFilter;
}

export function computePageFilterStyle(prefs: AppPreferences): {
  filter: string;
  tintOverlay: string | null;
  tintBlend: 'multiply' | 'normal';
  isDarkPage: boolean;
} {
  const effective = resolveEffectiveOpticalFilter(prefs);
  const extraNightWarmth = prefs.warmAtNight && isNightHour() ? 22 : 0;
  const warmthTotal = Math.min(100, prefs.warmth + extraNightWarmth);

  let filter = 'none';
  let tintOverlay: string | null = null;
  let tintBlend: 'multiply' | 'normal' = 'multiply';
  let isDarkPage = false;

  switch (effective) {
    case 'original': {
      if (warmthTotal > 5) {
        const sepiaAmt = ((warmthTotal - 5) / 100) * 0.14;
        filter = `sepia(${sepiaAmt.toFixed(3)})`;
      }
      break;
    }
    case 'warm': {
      const sepiaAmt = 0.04 + (warmthTotal / 100) * 0.16;
      filter = `sepia(${sepiaAmt.toFixed(3)}) contrast(0.98)`;
      const alpha = 0.15 + (warmthTotal / 100) * 0.35;
      tintOverlay = `rgba(246, 241, 227, ${alpha.toFixed(2)})`;
      tintBlend = 'multiply';
      break;
    }
    case 'smartDark': {
      isDarkPage = true;
      const sepiaAmt = (warmthTotal / 100) * 0.12;
      filter = `invert(0.91) hue-rotate(180deg) contrast(0.94) brightness(0.96) sepia(${sepiaAmt.toFixed(3)})`;
      break;
    }
    case 'cleanScans': {
      const boost = 1.18 + (prefs.scanThreshold / 100) * 0.45;
      const bright = 1.04 + (prefs.scanThreshold / 100) * 0.12;
      filter = `grayscale(0.85) brightness(${bright.toFixed(2)}) contrast(${boost.toFixed(2)})`;
      if (warmthTotal > 10) {
        tintOverlay = `rgba(246, 241, 227, ${(warmthTotal / 280).toFixed(2)})`;
      }
      break;
    }
    case 'grayscale': {
      filter = 'grayscale(1) contrast(1.04)';
      break;
    }
  }

  return { filter, tintOverlay, tintBlend, isDarkPage };
}

export function applyThemeToDocument(prefs: AppPreferences): void {
  const root = document.documentElement;
  const theme = getThemeById(prefs.themeId);
  const typo =
    TYPOGRAPHY_PAIRINGS.find((t) => t.id === prefs.typography) ?? TYPOGRAPHY_PAIRINGS[0];
  const corner =
    CORNER_GEOMETRIES.find((c) => c.id === prefs.cornerGeometry) ?? CORNER_GEOMETRIES[0];

  root.style.setProperty('--bg-desk', theme.tokens.desk);
  root.style.setProperty('--bg-surface', theme.tokens.surface);
  root.style.setProperty('--bg-paper', theme.tokens.paper);
  root.style.setProperty('--border-subtle', theme.tokens.border);
  root.style.setProperty('--text-ink', theme.tokens.ink);
  root.style.setProperty('--text-muted', theme.tokens.muted);
  root.style.setProperty('--accent', theme.tokens.accent);
  root.style.setProperty('--ink-correct', theme.tokens.correction);
  root.style.setProperty('--ink-homework', theme.tokens.homework);

  root.style.setProperty('--font-ui', typo.uiFont);
  root.style.setProperty('--font-reading', typo.readingFont);
  root.style.setProperty('--font-mono', typo.monoFont);

  root.style.setProperty('--radius-ui', corner.uiRadius);
  root.style.setProperty('--radius-paper', corner.paperRadius);
  root.dataset.theme = theme.id;
  root.dataset.dark = theme.isDark ? 'true' : 'false';
  root.style.colorScheme = theme.isDark ? 'dark' : 'light';
}
