export type AppMode = 'read' | 'study' | 'edit';
export type AppScreen = 'desk' | 'reader' | 'settings' | 'ocr-models';

export type ThemeId =
  | 'warm-washi'
  | 'penguin-classic'
  | 'moleskine-ivory'
  | 'swiss-grid'
  | 'kyoto-moss'
  | 'nordic-fjord'
  | 'obsidian-espresso'
  | 'tokyo-midnight'
  | 'kindle-eink'
  | 'cyanotype';

export type OpticalFilterId =
  | 'original'
  | 'warm'
  | 'smartDark'
  | 'cleanScans'
  | 'grayscale';

export type PaperTemplateId = 'dot' | 'grid' | 'ruled' | 'cornell' | 'blank';
export type PenSetId = 'academic' | 'muji' | 'blueprint' | 'graphite';
export type TypographyPairingId = 'technical' | 'literary' | 'classic';
export type CornerGeometryId = 'tactile' | 'chamfer' | 'strict';
export type ReadViewLayout = 'single' | 'continuous' | 'spread';
export type EraserMode = 'whole' | 'precision';

export type StudyToolId = 'fine' | 'coral' | 'highlighter' | 'homework' | 'eraser' | 'select';
export type StrokeScaleId = 'thin' | 'medium' | 'bold';
export type EditToolId =
  | 'select'
  | 'text'
  | 'math'
  | 'ocr-math'
  | 'ocr-text'
  | 'pen'
  | 'stamp'
  | 'whiteout'
  | 'image'
  | 'eraser';

export type StampKind = 'check' | 'cross' | 'circle' | 'box' | 'date';
export type TextFontChoice =
  | 'sans'
  | 'mono'
  | 'serif'
  | 'stix'
  | 'garamond'
  | 'courier'
  | 'patrick'
  | 'caveat'
  | 'shantell';

export type CanvasElementKind =
  | 'text'
  | 'math'
  | 'stamp'
  | 'whiteout'
  | 'image'
  | 'stroke'
  | 'highlight';

export interface SelectedElement {
  kind: CanvasElementKind;
  id: string;
  pageId: string;
}

export type DocumentFormat = 'pdf' | 'epub';
export type EpubFontFamilyId = 'literary' | 'humanist' | 'classic' | 'accessible' | 'mono';
export type EpubTextAlign = 'left' | 'justify';

export interface FolioDocumentMeta {
  docHash: string;
  format?: DocumentFormat; // undefined treated as 'pdf'
  author?: string;
  title: string;
  fileName: string;
  collection: string;
  pageCount: number;
  aspectRatio: number; // width / height of page 1
  fileSize: number;
  lastOpenedAt: number;
  addedAt: number;
  sortOrder?: number;
  currentPage: number; // 1-indexed
  progress: number; // 0..1
  thumbnailDataUrl?: string;
  isSample?: boolean;
  quarantined?: boolean;
}

export interface NormalizedRect {
  x: number; // 0..1
  y: number; // 0..1
  width: number; // 0..1
  height: number; // 0..1
}

export interface HighlightItem {
  id: string;
  pageIndex: number; // 0-indexed PDF page or negative/virtual id handled via pageId
  pageId: string; // e.g. "pdf:0" or "inserted:<id>"
  rects: NormalizedRect[];
  color: 'amber' | 'coral';
  text: string;
  note?: string;
  epubRange?: {
    spineIndex: number;
    startOffset: number;
    endOffset: number;
  };
  createdAt: number;
}

export interface InkStroke {
  id: string;
  pageId: string; // "pdf:0", "inserted:<id>", or "scratch:<docHash>"
  tool: 'fine' | 'coral' | 'highlighter' | 'pen';
  inkRole?: 'fine' | 'coral' | 'highlighter' | 'homework';
  color: string;
  size: number; // normalized base width relative to 1000px page width
  opacity: number;
  multiply: boolean;
  /** Points in normalized [x, y, pressure] 0..1 space */
  points: [number, number, number][];
  createdAt: number;
}

export interface TextBoxItem {
  id: string;
  pageId: string;
  x: number; // 0..1
  y: number; // 0..1
  width: number; // 0..1
  text: string;
  font: TextFontChoice;
  fontSizePt: number; // 10..24
  color: string;
  snappedBaseline?: boolean;
  createdAt: number;
}

export interface MathNodeItem {
  id: string;
  pageId: string;
  x: number; // 0..1
  y: number; // 0..1
  latex: string;
  fontSizePt: number;
  color: string;
  createdAt: number;
}

export interface NoteBoxItem {
  id: string;
  pageId: string;
  x: number; // 0..1
  y: number; // 0..1
  width: number; // 0..1
  content: string; // Markdown + KaTeX $...$ / $$...$$
  createdAt: number;
}

export interface StampItem {
  id: string;
  pageId: string;
  kind: StampKind;
  x: number; // 0..1 center
  y: number; // 0..1 center
  size: number; // normalized 0..1 width
  color: string;
  label?: string;
  createdAt: number;
}

export interface WhiteoutItem {
  id: string;
  pageId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string; // hex sampled from underlying PDF canvas
  createdAt: number;
}

export interface PastedImageItem {
  id: string;
  pageId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  dataUrl: string;
  createdAt: number;
}

export interface FormulaPeekItem {
  id: string;
  sourcePageIndex: number;
  title: string;
  dataUrl: string;
  xPx: number;
  yPx: number;
  widthPx: number;
  heightPx: number;
  collapsed: boolean;
}

export interface InsertedPageItem {
  id: string;
  afterPdfPageIndex: number; // -1 means before page 0, 0 means after page 1, etc.
  template: PaperTemplateId;
  aspectRatio: number; // width / height
}

export interface PageEntry {
  key: string; // "pdf:0" or "inserted:<id>"
  kind: 'pdf' | 'inserted';
  pdfPageIndex?: number; // 0-indexed original page
  insertedPage?: InsertedPageItem;
  rotation: 0 | 90 | 180 | 270;
}

export interface DocumentSidecar {
  version: 1;
  docHash: string;
  currentPage: number; // 1-indexed visual page
  scrollPageOffset?: number; // 0..1 fractional vertical scroll offset within currentPage
  zoom: number; // 0.5..4.0
  bookmarks: number[]; // 1-indexed pdf pages
  pageOrder: PageEntry[] | null; // null = natural order + inserted pages
  insertedPages: InsertedPageItem[];
  highlights: HighlightItem[];
  strokes: InkStroke[];
  textBoxes: TextBoxItem[];
  mathNodes: MathNodeItem[];
  noteBoxes: NoteBoxItem[];
  stamps: StampItem[];
  whiteouts: WhiteoutItem[];
  images: PastedImageItem[];
  formulaPeeks: FormulaPeekItem[];
  scratchpadTemplate: PaperTemplateId;
  updatedAt: number;
}

export interface AppPreferences {
  themeId: ThemeId;
  syncPageToTheme: boolean;
  opticalFilter: OpticalFilterId;
  warmth: number; // 0..100
  cleanScans: boolean;
  scanThreshold: number; // 0..100
  warmAtNight: boolean;
  stylusOnly: boolean; // "Finger scrolls, pen writes"
  eraserMode: EraserMode;
  twoFingerTapUndo: boolean;
  penSmoothing: number; // 0..100
  strokeScale?: StrokeScaleId;
  paperTemplate: PaperTemplateId;
  penSet: PenSetId;
  typography: TypographyPairingId;
  cornerGeometry: CornerGeometryId;
  scratchpadSplitRatio: 50 | 60 | 70;
  autoOpenScratchpadForSlides: boolean;
  readLayout: ReadViewLayout;
  readMarginsPx: number; // 0..80
  readingRuler: boolean;
  readingRulerLines: 1 | 2 | 3;
  autoHideTopBarInRead: boolean;
  autoHideBottomToolbar: boolean;
  epubFontFamily: EpubFontFamilyId;
  epubFontSizePx: number; // 14..28
  epubLineHeight: number; // 1.4..2.2
  epubMeasureCh: number; // 48..84
  epubParagraphSpacingEm: number; // 0.5..1.6
  epubLetterSpacingEm: number; // 0..0.12
  epubTextAlign: EpubTextAlign;
  activeOcrModelId: string | null;
  activeTextOcrModelId: string | null;
  ocrCustomModelPath: string | null;
  ocrCustomRuntimePath: string | null;
  ocrMaxTokens: number;
  ocrLocalEndpointUrl: string;
  copyImportedPdfs: boolean;
}

export interface IndexedPageText {
  docHash: string;
  title: string;
  collection: string;
  pageNum: number; // 1-indexed
  body: string;
}

export interface SearchMatch {
  docHash: string;
  title: string;
  fileName?: string;
  collection: string;
  pageNum: number;
  snippet: string;
  isTitleMatch?: boolean;
}
