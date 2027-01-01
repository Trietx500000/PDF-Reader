import type { StateCreator } from 'zustand';
import type {
  AppMode,
  AppPreferences,
  AppScreen,
  DocumentSidecar,
  EditToolId,
  FolioDocumentMeta,
  FormulaPeekItem,
  HighlightItem,
  InkStroke,
  MathNodeItem,
  NoteBoxItem,
  PageEntry,
  PaperTemplateId,
  PastedImageItem,
  SelectedElement,
  StampItem,
  StampKind,
  StudyToolId,
  TextBoxItem,
  TextFontChoice,
  WhiteoutItem,
} from '@/types/folio';
import type { PdfSecurityReport } from '@/lib/pdfSecurityScan';

export const MAX_HISTORY = 40;

export interface SidecarHistory {
  past: DocumentSidecar[];
  future: DocumentSidecar[];
}

export interface ToastMessage {
  id: number;
  text: string;
  action?: { label: string; onClick: () => void };
}

export interface ScreenshotDraft {
  docHash: string;
  pageId: string;
  visualNum: number;
  entry: PageEntry;
  rectNorm: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface LibrarySlice {
  library: FolioDocumentMeta[];
  collections: string[];
  activeCollection: string;
  openTabs: string[];
  activeDocHash: string | null;

  setActiveCollection: (collection: string) => void;
  setCollections: (collections: string[]) => void;
  addCollection: (name: string) => void;
  renameCollection: (oldName: string, newName: string) => void;
  deleteCollection: (name: string) => void;
  moveDocumentToCollection: (docHash: string, collection: string) => void;
  reorderLibraryDoc: (dragDocHash: string, targetDocHash: string) => void;
  setLibrary: (docs: FolioDocumentMeta[]) => void;
  upsertLibraryDoc: (doc: FolioDocumentMeta) => void;
  replaceMigratedDoc: (oldDocHash: string, migratedDoc: FolioDocumentMeta) => void;
  removeLibraryDoc: (docHash: string) => Promise<void>;

  openDocument: (docHash: string, targetPage?: number) => Promise<void>;
  closeTab: (docHash: string) => void;
  goToDesk: () => void;
}

export interface SidecarSlice {
  sidecars: Record<string, DocumentSidecar>;
  history: Record<string, SidecarHistory>;
  draftTextSnapshots: Record<string, DocumentSidecar>;

  getActiveSidecar: () => DocumentSidecar | null;
  mutateSidecar: (
    docHash: string,
    updater: (prev: DocumentSidecar) => DocumentSidecar,
    recordHistory?: boolean
  ) => void;
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;

  setCurrentPage: (
    docHash: string,
    pageNum: number,
    totalPages?: number,
    scrollPageOffset?: number
  ) => void;
  setScrollPageOffset: (docHash: string, scrollPageOffset: number) => void;
  setZoom: (docHash: string, zoom: number) => void;
  adjustZoom: (docHash: string, delta: number) => void;
  toggleBookmark: (docHash: string, pdfPageNum: number) => void;

  addHighlight: (docHash: string, item: HighlightItem) => void;
  removeHighlight: (docHash: string, id: string, record?: boolean) => void;
  addStroke: (docHash: string, stroke: InkStroke) => void;
  removeStroke: (docHash: string, id: string, record?: boolean) => void;
  removeStrokes: (docHash: string, ids: string[], record?: boolean) => void;
  replacePageStrokes: (
    docHash: string,
    pageId: string,
    strokes: InkStroke[],
    record?: boolean
  ) => void;

  recordHistorySnapshot: (docHash: string) => void;
  createDraftTextBox: (docHash: string, item: TextBoxItem) => void;
  discardIfEmptyTextBox: (docHash: string, id: string) => void;
  addTextBox: (docHash: string, item: TextBoxItem) => void;
  updateTextBox: (
    docHash: string,
    id: string,
    patch: Partial<TextBoxItem>,
    record?: boolean
  ) => void;
  removeTextBox: (docHash: string, id: string, record?: boolean) => void;

  addMathNode: (docHash: string, item: MathNodeItem) => void;
  updateMathNode: (
    docHash: string,
    id: string,
    patch: Partial<MathNodeItem>,
    record?: boolean
  ) => void;
  removeMathNode: (docHash: string, id: string, record?: boolean) => void;

  addNoteBox: (docHash: string, item: NoteBoxItem) => void;
  updateNoteBox: (
    docHash: string,
    id: string,
    patch: Partial<NoteBoxItem>,
    record?: boolean
  ) => void;
  removeNoteBox: (docHash: string, id: string, record?: boolean) => void;

  addStamp: (docHash: string, item: StampItem) => void;
  updateStamp: (
    docHash: string,
    id: string,
    patch: Partial<StampItem>,
    record?: boolean
  ) => void;
  removeStamp: (docHash: string, id: string, record?: boolean) => void;

  addWhiteout: (docHash: string, item: WhiteoutItem) => void;
  updateWhiteout: (
    docHash: string,
    id: string,
    patch: Partial<WhiteoutItem>,
    record?: boolean
  ) => void;
  removeWhiteout: (docHash: string, id: string, record?: boolean) => void;

  addPastedImage: (docHash: string, item: PastedImageItem) => void;
  updatePastedImage: (
    docHash: string,
    id: string,
    patch: Partial<PastedImageItem>,
    record?: boolean
  ) => void;
  removePastedImage: (docHash: string, id: string) => void;

  translateStroke: (
    docHash: string,
    id: string,
    dx: number,
    dy: number,
    record?: boolean
  ) => void;
  deleteElement: (docHash: string, el: SelectedElement) => void;
  duplicateElement: (docHash: string, el: SelectedElement) => void;
  reorderElement: (docHash: string, el: SelectedElement, dir: 'front' | 'back') => void;
  nudgeSelectedElement: (dxNorm: number, dyNorm: number) => void;

  insertScratchPage: (
    docHash: string,
    afterPdfPageIndex: number,
    template?: PaperTemplateId
  ) => void;
  setPageOrder: (docHash: string, order: PageEntry[]) => void;
  addFormulaPeek: (docHash: string, peek: FormulaPeekItem) => void;
  updateFormulaPeek: (
    docHash: string,
    id: string,
    patch: Partial<FormulaPeekItem>
  ) => void;
  removeFormulaPeek: (docHash: string, id: string) => void;
  setScratchpadTemplate: (docHash: string, template: PaperTemplateId) => void;
}

export interface UiSlice {
  initialized: boolean;
  screen: AppScreen;
  mode: AppMode;
  preferences: AppPreferences;

  studyTool: StudyToolId;
  editTool: EditToolId;
  activeStamp: StampKind;
  defaultTextFont: TextFontChoice;
  defaultTextSizePt: number;
  defaultTextColor: string | null;
  scratchpadOpen: boolean;
  tocOpen: boolean;
  comfortOpen: boolean;
  appearanceStudioOpen: boolean;
  searchOpen: boolean;
  searchGlobalMode: boolean;
  searchInitialQuery: string;
  lastDarkThemeId: AppPreferences['themeId'];
  lastLightThemeId: AppPreferences['themeId'];
  commandPaletteOpen: boolean;
  shortcutsModalOpen: boolean;
  pageOrganizerOpen: boolean;
  exportModalOpen: boolean;
  exportSelectedKeys: string[] | null;
  bookZenMode: boolean;
  hudVisible: boolean;
  screenshotMode: boolean;
  screenshotDraft: ScreenshotDraft | null;
  selectedTextBoxId: string | null;
  selectedElement: SelectedElement | null;
  pendingSearchJump: { docHash: string; pageNum: number; query: string } | null;
  scrollRestoreNonce: number;
  toast: ToastMessage | null;

  setInitialized: (val: boolean) => void;
  setScreen: (screen: AppScreen) => void;
  setMode: (mode: AppMode) => void;

  loadInitialPreferences: () => Promise<void>;
  updatePreference: <K extends keyof AppPreferences>(
    key: K,
    value: AppPreferences[K]
  ) => void;
  resetPreference: <K extends keyof AppPreferences>(key: K) => void;
  resetAllPreferences: () => void;

  setStudyTool: (tool: StudyToolId) => void;
  setEditTool: (tool: EditToolId) => void;
  setActiveStamp: (stamp: StampKind) => void;
  setDefaultTextStyle: (patch: {
    font?: TextFontChoice;
    fontSizePt?: number;
    color?: string | null;
  }) => void;
  setScratchpadOpen: (open: boolean) => void;
  setTocOpen: (open: boolean) => void;
  setComfortOpen: (open: boolean) => void;
  setAppearanceStudioOpen: (open: boolean) => void;
  openSearch: (globalMode: boolean, initialQuery?: string) => void;
  setSearchOpen: (open: boolean) => void;
  setSearchInitialQuery: (q: string) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setShortcutsModalOpen: (open: boolean) => void;
  setPageOrganizerOpen: (open: boolean) => void;
  openExportModal: (selectedKeys?: string[] | null) => void;
  setExportModalOpen: (open: boolean) => void;
  setBookZenMode: (zen: boolean) => void;
  setHudVisible: (visible: boolean) => void;
  setScreenshotMode: (active: boolean) => void;
  setScreenshotDraft: (draft: ScreenshotDraft | null) => void;
  setSelectedTextBoxId: (id: string | null) => void;
  setSelectedElement: (el: SelectedElement | null) => void;
  setPendingSearchJump: (
    jump: { docHash: string; pageNum: number; query: string } | null
  ) => void;
  showToast: (text: string, action?: { label: string; onClick: () => void }) => void;
  getActiveInkColor: (
    tool?: 'fine' | 'coral' | 'highlighter' | 'homework' | 'pen'
  ) => string;
}

export interface SecuritySlice {
  securityReports: Record<string, PdfSecurityReport>;
  dismissedSecurityBanners: Record<string, boolean>;
  quarantinedDocs: Record<string, boolean>;
  safeModeDocs: Record<string, boolean>;

  dismissSecurityBanner: (docHash: string) => void;
  approveSafeViewOpen: (docHash: string) => Promise<void>;
  rejectQuarantinedDocument: (docHash: string) => Promise<void>;
}

export type FolioState = LibrarySlice & SidecarSlice & UiSlice & SecuritySlice;

export type FolioSliceCreator<T> = StateCreator<FolioState, [], [], T>;
