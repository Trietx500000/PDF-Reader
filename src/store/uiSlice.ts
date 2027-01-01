import type { AppPreferences } from '@/types/folio';
import {
  applyThemeToDocument,
  DEFAULT_PREFERENCES,
  getPenSet,
  getThemeById,
} from '@/lib/themes';
import {
  loadAllDocumentMetas,
  loadCollections,
  loadPreferences,
  savePreferences,
} from '@/lib/storage';
import type { FolioSliceCreator, UiSlice } from '@/store/types';

let toastCounter = 1;

export const createUiSlice: FolioSliceCreator<UiSlice> = (set, get) => ({
  initialized: false,
  screen: 'desk',
  mode: 'read',
  preferences: DEFAULT_PREFERENCES,

  studyTool: 'fine',
  editTool: 'select',
  activeStamp: 'check',
  defaultTextFont: 'sans',
  defaultTextSizePt: 14,
  defaultTextColor: null,
  scratchpadOpen: false,
  tocOpen: false,
  comfortOpen: false,
  appearanceStudioOpen: false,
  searchOpen: false,
  searchGlobalMode: true,
  searchInitialQuery: '',
  lastDarkThemeId: 'kyoto-moss',
  lastLightThemeId: 'warm-washi',
  commandPaletteOpen: false,
  shortcutsModalOpen: false,
  pageOrganizerOpen: false,
  exportModalOpen: false,
  exportSelectedKeys: null,
  bookZenMode: false,
  hudVisible: true,
  screenshotMode: false,
  screenshotDraft: null,
  selectedTextBoxId: null,
  selectedElement: null,
  pendingSearchJump: null,
  scrollRestoreNonce: 0,
  toast: null,

  setInitialized: (initialized) => set({ initialized }),
  setScreen: (screen) => set({ screen }),
  setMode: (mode) =>
    set((s) => ({
      mode,
      selectedTextBoxId: null,
      selectedElement: null,
      hudVisible: true,
      bookZenMode: mode === 'read' ? s.bookZenMode : false,
    })),

  loadInitialPreferences: async () => {
    const [prefs, docs, storedCollections] = await Promise.all([
      loadPreferences(),
      loadAllDocumentMetas(),
      loadCollections(),
    ]);
    applyThemeToDocument(prefs);
    const loadedTheme = getThemeById(prefs.themeId);
    set({
      preferences: prefs,
      library: docs,
      collections: storedCollections ?? [],
      ...(loadedTheme.isDark
        ? { lastDarkThemeId: loadedTheme.id }
        : { lastLightThemeId: loadedTheme.id }),
    });
  },

  updatePreference: (key, value) => {
    set((s) => {
      const next: AppPreferences = { ...s.preferences, [key]: value };
      let lastDarkThemeId = s.lastDarkThemeId;
      let lastLightThemeId = s.lastLightThemeId;
      if (key === 'themeId') {
        const theme = getThemeById(next.themeId);
        if (theme.isDark) lastDarkThemeId = theme.id;
        else if (theme.id !== 'kindle-eink') lastLightThemeId = theme.id;
        if (next.syncPageToTheme) {
          next.opticalFilter = theme.defaultOpticalFilter;
        }
      }
      applyThemeToDocument(next);
      void savePreferences(next);
      return { preferences: next, lastDarkThemeId, lastLightThemeId };
    });
  },

  resetPreference: (key) => {
    get().updatePreference(key, DEFAULT_PREFERENCES[key]);
  },

  resetAllPreferences: () => {
    applyThemeToDocument(DEFAULT_PREFERENCES);
    void savePreferences(DEFAULT_PREFERENCES);
    set({ preferences: DEFAULT_PREFERENCES });
  },

  setStudyTool: (studyTool) =>
    set({ studyTool, selectedElement: null, selectedTextBoxId: null }),
  setEditTool: (editTool) =>
    set({ editTool, selectedTextBoxId: null, selectedElement: null }),
  setActiveStamp: (activeStamp) => set({ activeStamp }),
  setDefaultTextStyle: (patch) =>
    set((s) => ({
      defaultTextFont: patch.font ?? s.defaultTextFont,
      defaultTextSizePt: patch.fontSizePt ?? s.defaultTextSizePt,
      defaultTextColor:
        patch.color !== undefined ? patch.color : s.defaultTextColor,
    })),
  setScratchpadOpen: (scratchpadOpen) => set({ scratchpadOpen }),
  setTocOpen: (tocOpen) => set({ tocOpen }),
  setComfortOpen: (comfortOpen) => set({ comfortOpen }),
  setAppearanceStudioOpen: (appearanceStudioOpen) =>
    set({ appearanceStudioOpen, comfortOpen: false }),
  openSearch: (globalMode, initialQuery = '') =>
    set({ searchOpen: true, searchGlobalMode: globalMode, searchInitialQuery: initialQuery }),
  setSearchOpen: (searchOpen) =>
    set((s) => ({
      searchOpen,
      searchInitialQuery: searchOpen ? s.searchInitialQuery : '',
    })),
  setSearchInitialQuery: (searchInitialQuery) => set({ searchInitialQuery }),
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
  setShortcutsModalOpen: (shortcutsModalOpen) => set({ shortcutsModalOpen }),
  setPageOrganizerOpen: (pageOrganizerOpen) => set({ pageOrganizerOpen }),
  openExportModal: (selectedKeys = null) =>
    set({
      exportModalOpen: true,
      exportSelectedKeys: selectedKeys && selectedKeys.length > 0 ? selectedKeys : null,
    }),
  setExportModalOpen: (exportModalOpen) =>
    set((s) => ({
      exportModalOpen,
      exportSelectedKeys: exportModalOpen ? s.exportSelectedKeys : null,
    })),
  setBookZenMode: (bookZenMode) => set({ bookZenMode, hudVisible: !bookZenMode }),
  setHudVisible: (hudVisible) => set({ hudVisible }),
  setScreenshotMode: (screenshotMode) =>
    set({
      screenshotMode,
      ...(screenshotMode ? { screenshotDraft: null } : {}),
    }),
  setScreenshotDraft: (screenshotDraft) =>
    set({
      screenshotDraft,
      ...(screenshotDraft ? { screenshotMode: false } : {}),
    }),
  setSelectedTextBoxId: (selectedTextBoxId) => set({ selectedTextBoxId }),
  setSelectedElement: (selectedElement) =>
    set({
      selectedElement,
      selectedTextBoxId:
        selectedElement?.kind === 'text' ? selectedElement.id : null,
    }),
  setPendingSearchJump: (pendingSearchJump) => set({ pendingSearchJump }),
  showToast: (text, action) => {
    const id = ++toastCounter;
    set({ toast: { id, text, action } });
    setTimeout(() => {
      set((s) => (s.toast?.id === id ? { toast: null } : {}));
    }, action ? 5200 : 2400);
  },
  getActiveInkColor: (tool) => {
    const { preferences, studyTool } = get();
    const penSet = getPenSet(preferences.penSet);
    const theme = getThemeById(preferences.themeId);
    const target =
      tool ??
      (studyTool === 'highlighter'
        ? 'highlighter'
        : studyTool === 'coral'
          ? 'coral'
          : studyTool === 'homework'
            ? 'homework'
            : 'fine');
    if (target === 'coral') return theme.isDark ? theme.tokens.correction : penSet.coral;
    if (target === 'highlighter') return penSet.highlighter;
    if (target === 'pen' || target === 'homework')
      return theme.isDark ? theme.tokens.homework : penSet.fourth;
    return theme.isDark ? theme.tokens.ink : penSet.fine;
  },
});
