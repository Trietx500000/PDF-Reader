import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Download,
  HardDrive,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  AppPreferences,
  CornerGeometryId,
  EraserMode,
  OpticalFilterId,
  PaperTemplateId,
  PenSetId,
  ReadViewLayout,
  ThemeId,
  TypographyPairingId,
} from '@/types/folio';
import {
  CORNER_GEOMETRIES,
  DEFAULT_PREFERENCES,
  FOLIO_THEMES,
  PAPER_TEMPLATES,
  PEN_SETS,
  TYPOGRAPHY_PAIRINGS,
} from '@/lib/themes';
import {
  clearSearchStorage,
  fetchStorageStats,
  isTauriRuntime,
  pruneRedundantPdfCopies,
  type StorageBreakdown,
} from '@/lib/storage';
import { formatModelBytes } from '@/lib/ocrModels';
import { getPdfSandboxStatus, type PdfSandboxStatus } from '@/lib/pdfSecurityScan';
import { SHORTCUT_GROUPS } from '@/lib/shortcuts';
import { exportWorkspaceBackupZip, restoreWorkspaceBackupBytes } from '@/lib/workspaceBackup';
import { ensureSampleLibrary } from '@/lib/samplePdfs';
import { usePlatform } from '@/lib/platform';
import { useFolioStore } from '@/store/useFolioStore';
import { WindowControls } from '@/components/WindowControls';

export const SettingsView: React.FC = () => {
  const preferences = useFolioStore((s) => s.preferences);
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const resetPreference = useFolioStore((s) => s.resetPreference);
  const resetAllPreferences = useFolioStore((s) => s.resetAllPreferences);
  const setScreen = useFolioStore((s) => s.setScreen);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const setLibrary = useFolioStore((s) => s.setLibrary);
  const showToast = useFolioStore((s) => s.showToast);

  const [filter, setFilter] = useState('');
  const [storageStats, setStorageStats] = useState<StorageBreakdown | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [backupBusy, setBackupBusy] = useState<'export' | 'restore' | null>(null);
  const [sandboxStatus, setSandboxStatus] = useState<PdfSandboxStatus | null>(null);
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const { isDesktopTauri } = usePlatform();
  const isNative = isTauriRuntime();
  const loadInitialPreferences = useFolioStore((s) => s.loadInitialPreferences);

  const refreshStorageStats = useCallback(async () => {
    if (!isNative) return;
    setLoadingStats(true);
    try {
      const stats = await fetchStorageStats();
      setStorageStats(stats);
    } finally {
      setLoadingStats(false);
    }
  }, [isNative]);

  useEffect(() => {
    void refreshStorageStats();
  }, [refreshStorageStats]);

  useEffect(() => {
    let cancelled = false;
    void getPdfSandboxStatus()
      .then((st) => {
        if (!cancelled) setSandboxStatus(st);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleRestoreFileBytes = async (zipBytes: Uint8Array) => {
    setBackupBusy('restore');
    try {
      const res = await restoreWorkspaceBackupBytes(zipBytes);
      await loadInitialPreferences();
      await refreshStorageStats();
      showToast(
        `Restored ${res.importedDocs} doc records and ${res.importedSidecars} annotation sets`
      );
    } catch (err) {
      showToast(`Backup restore failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBackupBusy(null);
    }
  };

  const handlePickRestoreZip = async () => {
    if (!isNative) {
      restoreInputRef.current?.click();
      return;
    }
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const { readFile } = await import('@tauri-apps/plugin-fs');
      const picked = await open({
        multiple: false,
        filters: [{ name: 'Folio Workspace Backup', extensions: ['zip'] }],
      });
      if (!picked || typeof picked !== 'string') return;
      const bytes = await readFile(picked);
      await handleRestoreFileBytes(bytes);
    } catch (err) {
      showToast(`Could not open backup: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const dragProps = isDesktopTauri ? { 'data-tauri-drag-region': true } : {};
  const q = filter.trim().toLowerCase();

  const matches = (...keywords: string[]) => {
    if (!q) return true;
    return keywords.some((k) => k.toLowerCase().includes(q));
  };

  const isModified = <K extends keyof AppPreferences>(key: K) =>
    preferences[key] !== DEFAULT_PREFERENCES[key];

  const modifiedCount = useMemo(
    () =>
      (Object.keys(DEFAULT_PREFERENCES) as (keyof AppPreferences)[]).filter(
        (k) => preferences[k] !== DEFAULT_PREFERENCES[k]
      ).length,
    [preferences]
  );

  return (
    <div
      className="h-full w-full flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-desk)', color: 'var(--text-ink)' }}
    >
      {/* Top Bar */}
      <header
        {...dragProps}
        className="min-h-11 px-4 sm:px-8 border-b flex items-center justify-between shrink-0"
        style={{
          backgroundColor: 'var(--bg-chrome)',
          borderColor: 'var(--divider-hairline)',
          paddingTop: 'var(--safe-top)',
          minHeight: 'calc(44px + var(--safe-top))',
        }}
      >
        <div className="flex items-center gap-3" {...dragProps}>
          <button
            type="button"
            onClick={() => setScreen(activeDocHash ? 'reader' : 'desk')}
            className="folio-hover h-8 px-2.5 flex items-center gap-1.5 text-[13px] font-medium folio-radius-control cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <ArrowLeft size={15} />
            <span>Back</span>
          </button>
          <h1 className="text-[15px] font-semibold" {...dragProps}>
            Settings
          </h1>
        </div>

        <div className="flex items-center gap-2">
          {modifiedCount > 0 && (
            <button
              type="button"
              onClick={() => {
                resetAllPreferences();
                showToast('All settings restored to defaults');
              }}
              className="h-7 px-2.5 flex items-center gap-1 text-xs border folio-radius-ui cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-muted)',
              }}
            >
              <RotateCcw size={12} />
              <span>Reset All ({modifiedCount})</span>
            </button>
          )}
          <WindowControls />
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6">
        <div
          className="max-w-3xl mx-auto space-y-8"
          style={{ paddingBottom: 'calc(4rem + var(--safe-bottom))' }}
        >
          {/* Instant Filter Bar */}
          <div
            className="h-10 px-3 flex items-center gap-2 border folio-radius-ui"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <Search size={14} style={{ color: 'var(--text-muted)' }} />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter settings…"
              className="flex-1 bg-transparent text-sm outline-none"
            />
          </div>

          {/* 1. Appearance & Comfort */}
          {matches(
            'appearance',
            'comfort',
            'theme',
            'paper',
            'warmth',
            'scan',
            'night',
            'typography',
            'corner'
          ) && (
            <SettingsSection title="1. Appearance & Comfort">
              <SettingRow
                label="Color Palette"
                description="Choose from 10 warm daylight, dark, or e-ink palettes."
                modified={isModified('themeId')}
                onReset={() => resetPreference('themeId')}
              >
                <select
                  value={preferences.themeId}
                  onChange={(e) => updatePreference('themeId', e.target.value as ThemeId)}
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {FOLIO_THEMES.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </SettingRow>

              <SettingRow
                label="Sync page to theme"
                description="Automatically adapt page paper look to your chosen palette."
                modified={isModified('syncPageToTheme')}
                onReset={() => resetPreference('syncPageToTheme')}
              >
                <Switch
                  checked={preferences.syncPageToTheme}
                  onChange={(v) => updatePreference('syncPageToTheme', v)}
                />
              </SettingRow>

              <SettingRow
                label="Paper Look"
                description="Mix any page look independently when Sync is turned off."
                modified={isModified('opticalFilter')}
                onReset={() => resetPreference('opticalFilter')}
              >
                <select
                  value={preferences.opticalFilter}
                  onChange={(e) => {
                    updatePreference('syncPageToTheme', false);
                    updatePreference('opticalFilter', e.target.value as OpticalFilterId);
                  }}
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <option value="original">Original</option>
                  <option value="warm">Warm Paper</option>
                  <option value="smartDark">Smart Dark</option>
                  <option value="cleanScans">Clean up messy scans</option>
                  <option value="grayscale">Grayscale</option>
                </select>
              </SettingRow>

              <SettingRow
                label="Warmth"
                description="Continuous warm-paper tint strength."
                modified={isModified('warmth')}
                onReset={() => resetPreference('warmth')}
              >
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={preferences.warmth}
                  onChange={(e) => updatePreference('warmth', Number(e.target.value))}
                  className="w-32 accent-[var(--accent)]"
                />
              </SettingRow>

              <SettingRow
                label="Clean up messy scans"
                description="Whiten shadowed yellow/gray scan backgrounds and sharpen faint ink."
                modified={isModified('cleanScans')}
                onReset={() => resetPreference('cleanScans')}
              >
                <Switch
                  checked={preferences.cleanScans}
                  onChange={(v) => updatePreference('cleanScans', v)}
                />
              </SettingRow>

              <SettingRow
                label="Warm up at night"
                description="Automatically add extra evening warmth after 9 PM."
                modified={isModified('warmAtNight')}
                onReset={() => resetPreference('warmAtNight')}
              >
                <Switch
                  checked={preferences.warmAtNight}
                  onChange={(v) => updatePreference('warmAtNight', v)}
                />
              </SettingRow>

              <SettingRow
                label="Typography Pairing"
                description="Font pairing for interface, reading notes, and math."
                modified={isModified('typography')}
                onReset={() => resetPreference('typography')}
              >
                <select
                  value={preferences.typography}
                  onChange={(e) =>
                    updatePreference('typography', e.target.value as TypographyPairingId)
                  }
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {TYPOGRAPHY_PAIRINGS.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </SettingRow>

              <SettingRow
                label="Corner Geometry"
                description="Tactile rounded corners, micro-chamfer, or strict 0px."
                modified={isModified('cornerGeometry')}
                onReset={() => resetPreference('cornerGeometry')}
              >
                <select
                  value={preferences.cornerGeometry}
                  onChange={(e) =>
                    updatePreference('cornerGeometry', e.target.value as CornerGeometryId)
                  }
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {CORNER_GEOMETRIES.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </SettingRow>
            </SettingsSection>
          )}

          {/* 2. Study & Scratchpad */}
          {matches('study', 'scratchpad', 'template', 'split', 'pen', 'slides') && (
            <SettingsSection title="2. Study & Scratchpad">
              <SettingRow
                label="Default Paper Template"
                description="Default stationery ruling for scratchpads and inserted sheets."
                modified={isModified('paperTemplate')}
                onReset={() => resetPreference('paperTemplate')}
              >
                <select
                  value={preferences.paperTemplate}
                  onChange={(e) =>
                    updatePreference('paperTemplate', e.target.value as PaperTemplateId)
                  }
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {PAPER_TEMPLATES.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </SettingRow>

              <SettingRow
                label="Split Ratio"
                description="Default slide vs scratchpad width ratio on desktop."
                modified={isModified('scratchpadSplitRatio')}
                onReset={() => resetPreference('scratchpadSplitRatio')}
              >
                <select
                  value={preferences.scratchpadSplitRatio}
                  onChange={(e) =>
                    updatePreference(
                      'scratchpadSplitRatio',
                      Number(e.target.value) as 50 | 60 | 70
                    )
                  }
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <option value={50}>50 / 50</option>
                  <option value={60}>60 / 40</option>
                  <option value={70}>70 / 30</option>
                </select>
              </SettingRow>

              <SettingRow
                label="4-Pen Ink Set"
                description="Curated palette mapped to hotkeys 1–4."
                modified={isModified('penSet')}
                onReset={() => resetPreference('penSet')}
              >
                <select
                  value={preferences.penSet}
                  onChange={(e) => updatePreference('penSet', e.target.value as PenSetId)}
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  {PEN_SETS.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </SettingRow>

              <SettingRow
                label="Auto-open scratchpad for slide decks"
                description="Slide out the notebook automatically when opening landscape slides."
                modified={isModified('autoOpenScratchpadForSlides')}
                onReset={() => resetPreference('autoOpenScratchpadForSlides')}
              >
                <Switch
                  checked={preferences.autoOpenScratchpadForSlides}
                  onChange={(v) => updatePreference('autoOpenScratchpadForSlides', v)}
                />
              </SettingRow>
            </SettingsSection>
          )}

          {/* 3. Pen, Stylus & Touch */}
          {matches('pen', 'stylus', 'touch', 'finger', 'eraser', 'undo', 'smooth') && (
            <SettingsSection title="3. Pen, Stylus & Touch">
              <SettingRow
                label="Finger scrolls, pen writes"
                description="Prevent accidental finger scribbles when using an active stylus."
                modified={isModified('stylusOnly')}
                onReset={() => resetPreference('stylusOnly')}
              >
                <Switch
                  checked={preferences.stylusOnly}
                  onChange={(v) => updatePreference('stylusOnly', v)}
                />
              </SettingRow>

              <SettingRow
                label="Eraser Mode"
                description="Erase entire ink strokes at once or trim individual segments."
                modified={isModified('eraserMode')}
                onReset={() => resetPreference('eraserMode')}
              >
                <select
                  value={preferences.eraserMode}
                  onChange={(e) => updatePreference('eraserMode', e.target.value as EraserMode)}
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <option value="whole">Whole Stroke</option>
                  <option value="precision">Precision</option>
                </select>
              </SettingRow>

              <SettingRow
                label="Two-finger tap to undo"
                description="Tap anywhere on touchscreens with two fingers to undo."
                modified={isModified('twoFingerTapUndo')}
                onReset={() => resetPreference('twoFingerTapUndo')}
              >
                <Switch
                  checked={preferences.twoFingerTapUndo}
                  onChange={(v) => updatePreference('twoFingerTapUndo', v)}
                />
              </SettingRow>

              <SettingRow
                label="Ink Smoothing"
                description="Smooth out hand jitter in freehand curves."
                modified={isModified('penSmoothing')}
                onReset={() => resetPreference('penSmoothing')}
              >
                <input
                  type="range"
                  min={10}
                  max={100}
                  value={preferences.penSmoothing}
                  onChange={(e) => updatePreference('penSmoothing', Number(e.target.value))}
                  className="w-32 accent-[var(--accent)]"
                />
              </SettingRow>
            </SettingsSection>
          )}

          {/* 4. Book Reading */}
          {matches('book', 'read', 'spread', 'margin', 'ruler', 'hud', 'auto-hide') && (
            <SettingsSection title="4. Book Reading">
              <SettingRow
                label="Page Layout"
                description="Choose Single Page, Continuous Scroll, or Double-Page Book Spread."
                modified={isModified('readLayout')}
                onReset={() => resetPreference('readLayout')}
              >
                <select
                  value={preferences.readLayout}
                  onChange={(e) =>
                    updatePreference('readLayout', e.target.value as ReadViewLayout)
                  }
                  className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <option value="continuous">Continuous Scroll</option>
                  <option value="single">Single Page</option>
                  <option value="spread">Double-Page Spread</option>
                </select>
              </SettingRow>

              <SettingRow
                label="Generous Margins"
                description="Horizontal breathing room around pages in Read mode."
                modified={isModified('readMarginsPx')}
                onReset={() => resetPreference('readMarginsPx')}
              >
                <input
                  type="range"
                  min={0}
                  max={80}
                  step={4}
                  value={preferences.readMarginsPx}
                  onChange={(e) => updatePreference('readMarginsPx', Number(e.target.value))}
                  className="w-32 accent-[var(--accent)]"
                />
              </SettingRow>

              <SettingRow
                label="Reading Ruler"
                description="Soft tinted horizontal band following your pointer while reading."
                modified={isModified('readingRuler')}
                onReset={() => resetPreference('readingRuler')}
              >
                <Switch
                  checked={preferences.readingRuler}
                  onChange={(v) => updatePreference('readingRuler', v)}
                />
              </SettingRow>

              <SettingRow
                label="Auto-hide top bar while reading"
                description="Gently retract chrome on scroll so the page floats peacefully."
                modified={isModified('autoHideTopBarInRead')}
                onReset={() => resetPreference('autoHideTopBarInRead')}
              >
                <Switch
                  checked={preferences.autoHideTopBarInRead}
                  onChange={(v) => updatePreference('autoHideTopBarInRead', v)}
                />
              </SettingRow>

              <SettingRow
                label="Auto-hide bottom toolbars"
                description="Hide Study & Edit bottom toolbars until you hover near the bottom edge."
                modified={isModified('autoHideBottomToolbar')}
                onReset={() => resetPreference('autoHideBottomToolbar')}
              >
                <Switch
                  checked={preferences.autoHideBottomToolbar}
                  onChange={(v) => updatePreference('autoHideBottomToolbar', v)}
                />
              </SettingRow>
            </SettingsSection>
          )}

          {/* 5. Math OCR & Formula Models */}
          {matches('ocr', 'math', 'latex', 'mixtex', 'model', 'formula', 'onnx') && (
            <SettingsSection title="5. Math OCR & Formula Models">
              <SettingRow
                label="OCR Model Manager"
                description={
                  preferences.ocrCustomModelPath
                    ? `Custom local folder: ${preferences.ocrCustomModelPath}`
                    : `Default model: ${preferences.activeOcrModelId ?? 'mixtex-onnx'} (MixTeX ONNX ~408 MiB)`
                }
                modified={
                  preferences.ocrCustomModelPath !== null ||
                  preferences.activeOcrModelId !== 'mixtex-onnx'
                }
                onReset={() => {
                  updatePreference('ocrCustomModelPath', null);
                  updatePreference('activeOcrModelId', 'mixtex-onnx');
                }}
              >
                <button
                  type="button"
                  onClick={() => setScreen('ocr-models')}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-medium border cursor-pointer transition-opacity hover:opacity-85"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-ink)',
                  }}
                >
                  Open Model Manager
                </button>
              </SettingRow>
            </SettingsSection>
          )}

          {/* 6. Library, Storage & Backup */}
          {matches('library', 'search', 'sync', 'original', 'sample', 'index', 'storage', 'backup', 'zip', 'link', 'copy', 'prune') && (
            <SettingsSection title="6. Library, Storage & Backup">
              <div
                className="py-3.5 pl-3 flex items-center justify-between gap-3 border-b"
                style={{ borderColor: 'var(--hairline-settings)' }}
              >
                <div className="flex items-center gap-2.5">
                  <ShieldCheck size={16} style={{ color: 'var(--accent)' }} />
                  <div>
                    <p className="text-xs font-medium">Keep original PDF untouched</p>
                    <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      Always enabled — annotations live in lightweight per-page notes until Export
                      PDF.
                    </p>
                  </div>
                </div>
                <span className="text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                  Active
                </span>
              </div>

              <SettingRow
                label="Copy imported PDFs into Folio storage"
                description={
                  preferences.copyImportedPdfs
                    ? 'Enabled — imported PDFs are copied inside Folio storage (duplicates disk usage on Desktop).'
                    : 'Zero-copy linking on Desktop — local PDFs stream from their original folder without duplicate copies.'
                }
                modified={preferences.copyImportedPdfs !== DEFAULT_PREFERENCES.copyImportedPdfs}
                onReset={() => resetPreference('copyImportedPdfs')}
              >
                <Switch
                  checked={preferences.copyImportedPdfs}
                  onChange={(v) => updatePreference('copyImportedPdfs', v)}
                />
              </SettingRow>

              {isNative && (
                <div
                  className="py-3.5 pl-3 space-y-3 border-b"
                  style={{ borderColor: 'var(--hairline-settings)' }}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <HardDrive size={15} style={{ color: 'var(--text-muted)' }} />
                      <div>
                        <p className="text-xs font-medium">Local Disk Breakdown</p>
                        <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {storageStats
                            ? `${storageStats.linkedPdfsCount} linked · ${storageStats.managedPdfsCount} managed PDFs`
                            : 'Inspecting workspace usage…'}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={loadingStats}
                        onClick={() => void refreshStorageStats()}
                        className="h-7 px-2.5 inline-flex items-center gap-1 text-[11px] border folio-radius-ui cursor-pointer disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--bg-paper)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-ink)',
                        }}
                      >
                        <RefreshCw size={11} className={loadingStats ? 'animate-spin' : ''} />
                        <span>Refresh</span>
                      </button>
                      <button
                        type="button"
                        disabled={pruning}
                        onClick={async () => {
                          setPruning(true);
                          try {
                            const res = await pruneRedundantPdfCopies();
                            await refreshStorageStats();
                            if (res && res.removedFiles > 0) {
                              showToast(
                                `Removed ${res.removedFiles} cached PDF(s), freed ${formatModelBytes(res.freedBytes)}`
                              );
                            } else {
                              showToast('No redundant cached PDFs to prune');
                            }
                          } finally {
                            setPruning(false);
                          }
                        }}
                        className="h-7 px-2.5 inline-flex items-center gap-1 text-[11px] border folio-radius-ui cursor-pointer disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--bg-paper)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-ink)',
                        }}
                      >
                        <Trash2 size={11} />
                        <span>{pruning ? 'Pruning…' : 'Prune Duplicates'}</span>
                      </button>
                    </div>
                  </div>

                  {storageStats && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {[
                        { label: 'Managed PDFs', bytes: storageStats.managedPdfsBytes },
                        { label: 'Notes & Assets', bytes: storageStats.notesAndAssetsBytes },
                        { label: 'Search Index', bytes: storageStats.searchDbBytes },
                        { label: 'OCR Models', bytes: storageStats.ocrModelsBytes },
                      ].map((item) => (
                        <div
                          key={item.label}
                          className="px-2.5 py-2 rounded-lg border"
                          style={{
                            backgroundColor: 'var(--bg-paper)',
                            borderColor: 'var(--border-subtle)',
                          }}
                        >
                          <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                            {item.label}
                          </div>
                          <div className="text-xs font-semibold tabular-nums mt-0.5">
                            {formatModelBytes(item.bytes)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div
                className="py-3.5 pl-3 flex flex-wrap items-center justify-between gap-3 border-b"
                style={{ borderColor: 'var(--hairline-settings)' }}
              >
                <div>
                  <p className="text-xs font-medium">Workspace Backup (.zip)</p>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Export or restore all notes, ink strokes, highlights, pasted images, and settings.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={backupBusy !== null}
                    onClick={async () => {
                      setBackupBusy('export');
                      try {
                        const res = await exportWorkspaceBackupZip();
                        showToast(
                          `Exported backup (${res.docCount} docs, ${res.assetCount} assets)`
                        );
                      } catch (err) {
                        showToast(
                          `Backup export failed: ${err instanceof Error ? err.message : String(err)}`
                        );
                      } finally {
                        setBackupBusy(null);
                      }
                    }}
                    className="h-8 px-3 inline-flex items-center gap-1.5 text-xs border folio-radius-ui cursor-pointer disabled:opacity-50"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-ink)',
                    }}
                  >
                    <Download size={12} />
                    <span>{backupBusy === 'export' ? 'Exporting…' : 'Export Backup'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={backupBusy !== null}
                    onClick={() => void handlePickRestoreZip()}
                    className="h-8 px-3 inline-flex items-center gap-1.5 text-xs border folio-radius-ui cursor-pointer disabled:opacity-50"
                    style={{
                      backgroundColor: 'var(--bg-paper)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-ink)',
                    }}
                  >
                    <Upload size={12} />
                    <span>{backupBusy === 'restore' ? 'Restoring…' : 'Restore…'}</span>
                  </button>
                  <input
                    ref={restoreInputRef}
                    type="file"
                    accept=".zip,application/zip"
                    className="hidden"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      const buf = new Uint8Array(await file.arrayBuffer());
                      await handleRestoreFileBytes(buf);
                    }}
                  />
                </div>
              </div>

              <div
                className="py-3.5 pl-3 flex items-center justify-between gap-3 border-b"
                style={{ borderColor: 'var(--hairline-settings)' }}
              >
                <div>
                  <p className="text-xs font-medium">Clear Search Index</p>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Reset cached full-text search entries.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    await clearSearchStorage();
                    await refreshStorageStats();
                    showToast('Search index cleared');
                  }}
                  className="h-8 px-3 text-xs border folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  Clear Index
                </button>
              </div>

              <div
                className="py-3.5 pl-3 flex flex-wrap items-center justify-between gap-3 border-b"
                style={{ borderColor: 'var(--hairline-settings)' }}
              >
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium flex items-center gap-1.5">
                    <ShieldCheck
                      size={13}
                      style={{
                        color:
                          sandboxStatus?.mode === 'os-sandbox-appcontainer'
                            ? 'var(--status-success)'
                            : sandboxStatus?.mode === 'os-sandbox-low-il' ||
                                sandboxStatus?.mode === 'in-process-fallback'
                              ? 'var(--status-warning)'
                              : 'var(--text-muted)',
                      }}
                    />
                    <span>PDF Sandbox Isolation</span>
                  </p>
                  <p className="text-[11px] mt-0.5 break-words" style={{ color: 'var(--text-muted)' }}>
                    {sandboxStatus
                      ? sandboxStatus.details.find((d) =>
                          d.startsWith('AppContainer fallback:')
                        ) ?? sandboxStatus.details[0] ?? 'Active PDF rendering isolation status.'
                      : 'Checking active PDF renderer isolation…'}
                  </p>
                </div>
                <span
                  className="px-2 py-0.5 text-[11px] font-mono border folio-radius-ui shrink-0"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--border-subtle)',
                    color:
                      sandboxStatus?.mode === 'os-sandbox-appcontainer'
                        ? 'var(--status-success)'
                        : sandboxStatus?.mode === 'os-sandbox-low-il' ||
                            sandboxStatus?.mode === 'in-process-fallback'
                          ? 'var(--status-warning)'
                          : 'var(--text-muted)',
                  }}
                >
                  {sandboxStatus
                    ? sandboxStatus.mode === 'os-sandbox-appcontainer'
                      ? 'AppContainer'
                      : sandboxStatus.mode === 'os-sandbox-low-il'
                        ? 'Low-IL'
                        : sandboxStatus.active
                          ? sandboxStatus.mode
                          : sandboxStatus.mode === 'in-process-fallback'
                            ? 'Fallback (PDF.js Safe View)'
                            : sandboxStatus.mode
                    : '…'}
                </span>
              </div>

              <div className="py-3.5 pl-3 flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-medium">Restore Sample Folios</p>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Recreate the bundled CS204 lecture and typography book samples if removed.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const docs = await ensureSampleLibrary();
                    setLibrary(docs);
                    await refreshStorageStats();
                    showToast('Sample library verified');
                  }}
                  className="h-8 px-3 text-xs border folio-radius-ui cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  Verify Samples
                </button>
              </div>
            </SettingsSection>
          )}

          {/* 7. Keyboard Shortcuts */}
          {matches(
            'keyboard',
            'shortcut',
            'hotkey',
            'command',
            'bookmark',
            'zoom',
            'rotate',
            'print',
            'fullscreen'
          ) && (
            <SettingsSection title="7. Keyboard Shortcuts">
              {SHORTCUT_GROUPS.map((group) => (
                <div key={group.title} className="pt-3 first:pt-1">
                  <p
                    className="pl-3 pb-1 text-[10.5px] font-semibold uppercase tracking-wider"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {group.title}
                  </p>
                  {group.items.map((sc) => (
                    <div
                      key={`${group.title}-${sc.keys}`}
                      className="min-h-[42px] py-2.5 pl-3 flex items-center justify-between gap-4 border-b last:border-b-0"
                      style={{ borderColor: 'var(--hairline-settings)' }}
                    >
                      <span className="text-xs">{sc.desc}</span>
                      <kbd
                        className="px-2 py-0.5 text-[11px] border folio-radius-ui tabular-nums shrink-0"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          borderColor: 'var(--border-subtle)',
                          fontFamily: 'var(--font-mono)',
                        }}
                      >
                        {sc.keys}
                      </kbd>
                    </div>
                  ))}
                </div>
              ))}
            </SettingsSection>
          )}
        </div>
      </div>
    </div>
  );
};

const SettingsSection: React.FC<{ title: string; children: React.ReactNode }> = ({
  title,
  children,
}) => (
  <section className="pt-2">
    <h2
      className="text-xs font-semibold tracking-tight pb-2 border-b"
      style={{
        color: 'var(--text-muted)',
        borderColor: 'var(--hairline-settings)',
      }}
    >
      {title}
    </h2>
    <div>{children}</div>
  </section>
);

const SettingRow: React.FC<{
  label: string;
  description: string;
  modified: boolean;
  onReset: () => void;
  children: React.ReactNode;
}> = ({ label, description, modified, onReset, children }) => (
  <div
    className="relative min-h-[54px] py-3.5 pl-3 flex flex-wrap items-center justify-between gap-3 border-b last:border-b-0"
    style={{ borderColor: 'var(--hairline-settings)' }}
  >
    {modified && (
      <span
        className="absolute left-0 top-3 bottom-3 w-[2px]"
        style={{ backgroundColor: 'var(--accent)' }}
      />
    )}
    <div className="min-w-0 flex-1">
      <p className="text-[13px] font-medium">{label}</p>
      <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
        {description}
      </p>
    </div>
    <div className="flex items-center gap-2 shrink-0">
      {modified && (
        <button
          type="button"
          onClick={onReset}
          className="folio-hover text-xs px-2 py-0.5 folio-radius-control cursor-pointer"
          style={{ color: 'var(--accent)' }}
        >
          Reset
        </button>
      )}
      {children}
    </div>
  </div>
);

const Switch: React.FC<{ checked: boolean; onChange: (v: boolean) => void }> = ({
  checked,
  onChange,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    onClick={() => onChange(!checked)}
    className="relative w-9 h-5 rounded-full transition-colors cursor-pointer"
    style={{ backgroundColor: checked ? 'var(--accent)' : 'var(--border-subtle)' }}
  >
    <span
      className="absolute top-0.5 left-0.5 w-4 h-4 rounded-full transition-transform"
      style={{
        backgroundColor: '#FCFBF8',
        transform: checked ? 'translateX(16px)' : 'translateX(0)',
      }}
    />
  </button>
);
