import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useFolioStore } from '@/store/useFolioStore';
import { isTauriRuntime } from '@/lib/storage';
import {
  FALLBACK_OCR_MODELS,
  OCR_MODEL_METADATA,
  cancelOcrModelDownload,
  deleteOcrModel,
  downloadOcrModel,
  downloadOnnxRuntime,
  fetchOcrModelCatalog,
  filterOcrCatalog,
  formatModelBytes,
  getOcrRuntimeStatus,
  inspectOcrModel,
  listenOcrDownloadProgress,
  listenOcrRuntimeProgress,
  pickCustomRuntimeFile,
  pickLocalModelFolder,
  summarizeInspection,
  testOcrEndpointViaHost,
  validateLocalEndpointUrl,
  type OcrDownloadProgressEvent,
  type OcrModelInspection,
  type OcrModelSpec,
  type OcrModelStatus,
  type OcrRuntimeDownloadProgressEvent,
  type OcrRuntimeStatus,
} from '@/lib/ocrModels';
import { WindowControls } from '@/components/WindowControls';

const STATUS_META: Record<
  OcrModelStatus,
  { label: string; dotColor: string; pillBorder: string }
> = {
  installed: {
    label: 'Ready',
    dotColor: '#10b981',
    pillBorder: 'rgba(16, 185, 129, 0.45)',
  },
  partial: {
    label: 'Incomplete',
    dotColor: '#f59e0b',
    pillBorder: 'rgba(245, 158, 11, 0.45)',
  },
  corrupt: {
    label: 'Checksum Mismatch',
    dotColor: '#ef4444',
    pillBorder: 'rgba(239, 68, 68, 0.5)',
  },
  not_installed: {
    label: 'Not Downloaded',
    dotColor: 'var(--text-muted)',
    pillBorder: 'var(--border-subtle)',
  },
};

export const OcrModelManagerView: React.FC = () => {
  const preferences = useFolioStore((s) => s.preferences);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const setScreen = useFolioStore((s) => s.setScreen);
  const updatePreference = useFolioStore((s) => s.updatePreference);
  const showToast = useFolioStore((s) => s.showToast);

  const isNative = isTauriRuntime();
  const [catalog, setCatalog] = useState<OcrModelSpec[]>(FALLBACK_OCR_MODELS);
  const [inspectionById, setInspectionById] = useState<Record<string, OcrModelInspection>>({});
  const [loadingInspect, setLoadingInspect] = useState<boolean>(false);
  const [verifyingChecksums, setVerifyingChecksums] = useState<boolean>(false);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);
  const [progress, setProgress] = useState<OcrDownloadProgressEvent | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [expandedManifests, setExpandedManifests] = useState<Record<string, boolean>>({});
  const [categoryFilter, setCategoryFilter] = useState<'all' | 'text' | 'math'>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [installedOnly, setInstalledOnly] = useState<boolean>(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<OcrRuntimeStatus | null>(null);
  const [installingRuntime, setInstallingRuntime] = useState<boolean>(false);
  const [runtimeProgress, setRuntimeProgress] = useState<OcrRuntimeDownloadProgressEvent | null>(
    null
  );

  const [endpointDraft, setEndpointDraft] = useState<string>(preferences.ocrLocalEndpointUrl ?? '');
  const [pingState, setPingState] = useState<{
    status: 'idle' | 'testing' | 'ok' | 'error';
    message?: string;
  }>({ status: 'idle' });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setEndpointDraft(preferences.ocrLocalEndpointUrl ?? '');
  }, [preferences.ocrLocalEndpointUrl]);

  const refreshInspection = useCallback(
    async (modelId: string, verifyChecksums = false) => {
      if (!isNative) return;
      if (verifyChecksums) setVerifyingChecksums(true);
      else setLoadingInspect(true);
      setActionError(null);
      try {
        const result = await inspectOcrModel({
          modelId,
          customDir: preferences.ocrCustomModelPath,
          verifyChecksums,
        });
        if (result && mountedRef.current) {
          setInspectionById((prev) => ({ ...prev, [modelId]: result }));
          if (verifyChecksums) {
            showToast(
              result.status === 'installed'
                ? 'SHA-256 verification passed'
                : result.status === 'corrupt'
                  ? 'Checksum mismatch detected — re-download recommended'
                  : 'Verification finished: some files are missing'
            );
          }
        }
      } catch (err) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setLoadingInspect(false);
          setVerifyingChecksums(false);
        }
      }
    },
    [isNative, preferences.ocrCustomModelPath, showToast]
  );

  const refreshRuntimeStatus = useCallback(async () => {
    if (!isNative) return;
    try {
      const status = await getOcrRuntimeStatus({
        modelId: preferences.activeOcrModelId ?? 'mixtex-onnx',
        customModelDir: preferences.ocrCustomModelPath,
        customRuntimePath: preferences.ocrCustomRuntimePath,
      });
      if (status && mountedRef.current) {
        setRuntimeStatus(status);
      }
    } catch {
      // Non-fatal
    }
  }, [
    isNative,
    preferences.activeOcrModelId,
    preferences.ocrCustomModelPath,
    preferences.ocrCustomRuntimePath,
  ]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const specs = await fetchOcrModelCatalog();
        if (!cancelled && mountedRef.current && specs.length > 0) {
          setCatalog(specs);
          for (const spec of specs) {
            void refreshInspection(spec.id, false);
          }
        }
      } catch {
        // Keep FALLBACK_OCR_MODELS in browser/offline fallback
      }
    })();
    void refreshRuntimeStatus();
    return () => {
      cancelled = true;
    };
  }, [refreshInspection, refreshRuntimeStatus]);

  useEffect(() => {
    if (!isNative) return;
    let unlisten: (() => void) | null = null;
    let unlistenRuntime: (() => void) | null = null;
    void listenOcrDownloadProgress((ev) => {
      if (!mountedRef.current) return;
      setProgress(ev);
      if (ev.phase === 'done' || ev.phase === 'cancelled' || ev.phase === 'error') {
        setDownloadingModelId(null);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    void listenOcrRuntimeProgress((ev) => {
      if (!mountedRef.current) return;
      setRuntimeProgress(ev);
      if (ev.phase === 'done' || ev.phase === 'error') {
        setInstallingRuntime(false);
      }
    }).then((fn) => {
      unlistenRuntime = fn;
    });
    return () => {
      if (unlisten) unlisten();
      if (unlistenRuntime) unlistenRuntime();
    };
  }, [isNative]);

  const handleDownload = async (modelId: string) => {
    if (!isNative) {
      showToast('Model download requires the Folio desktop or Android app');
      return;
    }
    setActionError(null);
    setConfirmDeleteId(null);
    setDownloadingModelId(modelId);
    setProgress(null);
    try {
      const updated = await downloadOcrModel(modelId, preferences.ocrCustomModelPath);
      if (mountedRef.current) {
        setInspectionById((prev) => ({ ...prev, [modelId]: updated }));
        const spec = catalog.find((c) => c.id === modelId);
        if (spec?.category === 'text') {
          updatePreference('activeTextOcrModelId', modelId);
        } else {
          updatePreference('activeOcrModelId', modelId);
        }
        showToast(`${spec?.displayName ?? 'OCR model'} downloaded and verified`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (mountedRef.current) {
        if (!message.toLowerCase().includes('cancel')) {
          setActionError(message);
        } else {
          showToast('Download cancelled — partial files kept for resume');
        }
        void refreshInspection(modelId, false);
      }
    } finally {
      if (mountedRef.current) {
        setDownloadingModelId(null);
      }
    }
  };

  const handleCancelDownload = async () => {
    try {
      await cancelOcrModelDownload();
    } catch {
      // Ignore if download already finished
    }
  };

  const handlePickLocalFolder = async (modelId: string) => {
    try {
      const folder = await pickLocalModelFolder();
      if (!folder) return;
      updatePreference('ocrCustomModelPath', folder);
      const spec = catalog.find((c) => c.id === modelId);
      if (spec?.category === 'text') {
        updatePreference('activeTextOcrModelId', modelId);
      } else {
        updatePreference('activeOcrModelId', modelId);
      }
      showToast('Custom model folder selected');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSetActiveModel = (spec: OcrModelSpec) => {
    if (spec.category === 'text') {
      updatePreference('activeTextOcrModelId', spec.id);
      showToast(`Active Book Text OCR set to ${spec.displayName}`);
    } else {
      updatePreference('activeOcrModelId', spec.id);
      showToast(`Active Math OCR set to ${spec.displayName}`);
    }
  };

  const filteredCatalog = useMemo(
    () =>
      filterOcrCatalog(catalog, {
        category: categoryFilter,
        query: searchQuery,
        installedOnly,
        inspectionById,
      }),
    [catalog, categoryFilter, searchQuery, installedOnly, inspectionById]
  );

  const textModelCount = useMemo(
    () => catalog.filter((m) => m.category === 'text').length,
    [catalog]
  );
  const mathModelCount = useMemo(
    () => catalog.filter((m) => m.category === 'math').length,
    [catalog]
  );

  const handleClearCustomFolder = () => {
    updatePreference('ocrCustomModelPath', null);
    showToast('Switched back to Folio managed model folder');
  };

  const handleDeleteModel = async (modelId: string) => {
    setActionError(null);
    try {
      await deleteOcrModel(modelId, preferences.ocrCustomModelPath);
      setConfirmDeleteId(null);
      setProgress(null);
      await refreshInspection(modelId, false);
      showToast('Deleted downloaded model files');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const endpointValidation = useMemo(
    () => validateLocalEndpointUrl(endpointDraft),
    [endpointDraft]
  );

  const handleSaveEndpoint = () => {
    if (!endpointValidation.valid) return;
    updatePreference('ocrLocalEndpointUrl', endpointValidation.normalized);
    setEndpointDraft(endpointValidation.normalized);
    setPingState({ status: 'idle' });
    showToast(
      endpointValidation.normalized ? 'OCR endpoint saved' : 'Local OCR endpoint cleared'
    );
  };

  const handleTestEndpoint = async () => {
    if (!endpointValidation.valid || !endpointValidation.normalized) return;
    setPingState({ status: 'testing' });
    try {
      const status = await testOcrEndpointViaHost(endpointValidation.normalized);
      if (mountedRef.current) {
        setPingState({
          status: 'ok',
          message: `Reachable (HTTP ${status})`,
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        const raw = err instanceof Error ? err.message : String(err);
        setPingState({
          status: 'error',
          message:
            err instanceof Error && err.name === 'AbortError'
              ? 'Timed out after 3.5s'
              : raw || 'Could not reach endpoint (check server status)',
        });
      }
    }
  };

  const handleInstallRuntime = async () => {
    if (!isNative) {
      showToast('ONNX Runtime installation requires the native Folio app');
      return;
    }
    setActionError(null);
    setInstallingRuntime(true);
    setRuntimeProgress(null);
    try {
      await downloadOnnxRuntime();
      await refreshRuntimeStatus();
      if (mountedRef.current) {
        showToast('ONNX Runtime v1.20.1 installed and ready');
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setInstallingRuntime(false);
      }
    }
  };

  const handlePickRuntimeFile = async () => {
    try {
      const selected = await pickCustomRuntimeFile();
      if (!selected) return;
      updatePreference('ocrCustomRuntimePath', selected);
      showToast('Custom ONNX Runtime library selected');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearCustomRuntime = () => {
    updatePreference('ocrCustomRuntimePath', null);
    showToast('Cleared custom ONNX Runtime path');
  };

  return (
    <div
      className="h-full w-full overflow-y-auto flex flex-col"
      style={{ backgroundColor: 'var(--bg-desk)', color: 'var(--text-ink)' }}
    >
      {/* Top Bar aligned with content rail */}
      <header
        data-tauri-drag-region
        className="sticky top-0 z-20 border-b"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--divider-hairline)',
          paddingTop: 'var(--safe-top)',
        }}
      >
        <div
          data-tauri-drag-region
          className="w-full max-w-4xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-3"
        >
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setScreen(activeDocHash ? 'reader' : 'settings')}
              className="folio-hover flex items-center gap-1.5 px-2.5 py-1.5 folio-radius-control text-[13px] font-medium transition-colors cursor-pointer shrink-0"
              style={{ color: 'var(--text-muted)' }}
            >
              <ArrowLeft size={15} />
              <span>{activeDocHash ? 'Document' : 'Settings'}</span>
            </button>

            <div className="min-w-0">
              <h1 className="text-base font-semibold tracking-tight truncate">
                OCR Model Manager
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <WindowControls />
          </div>
        </div>
      </header>

      <main
        className="w-full max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-7 space-y-5"
        style={{ paddingBottom: 'calc(2.5rem + var(--safe-bottom))' }}
      >
        {!isNative && (
          <div
            className="folio-radius-ui px-4 py-3 flex items-start gap-3"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--bg-surface) 80%, transparent)',
            }}
          >
            <AlertTriangle size={17} className="shrink-0 mt-0.5" style={{ color: 'var(--status-warning)' }} />
            <div className="text-[13px] space-y-0.5">
              <p className="font-medium">Browser Preview Mode</p>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Downloading and inspecting local ONNX model weights runs inside the native Folio
                desktop or Android app.
              </p>
            </div>
          </div>
        )}

        {actionError && (
          <div
            className="folio-radius-ui border px-4 py-3 flex items-start gap-3"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'color-mix(in srgb, var(--status-danger) 45%, transparent)',
            }}
          >
            <XCircle size={17} className="shrink-0 mt-0.5" style={{ color: 'var(--status-danger)' }} />
            <div className="text-[13px] flex-1 min-w-0">
              <p className="font-medium" style={{ color: 'var(--status-danger)' }}>Operation failed</p>
              <p className="text-xs break-words mt-0.5 select-text" style={{ color: 'var(--text-ink)' }}>
                {actionError}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="folio-hover text-xs px-2 py-1 folio-radius-control cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Open, Unboxed Search & Category Filter Row */}
        <section className="space-y-3 pb-1">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            <div className="relative flex-1">
              <Search
                size={15}
                className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                style={{ color: 'var(--text-muted)' }}
              />
              <input
                type="text"
                aria-label="Search OCR models"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search by language, task, or size…"
                className="w-full pl-9 pr-3 py-2 folio-radius-control text-[13px] focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-ink)',
                }}
              />
            </div>

            <label
              className="inline-flex items-center gap-2 px-3 py-2 folio-radius-control text-xs font-medium cursor-pointer shrink-0 select-none"
              style={{
                backgroundColor: installedOnly ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-surface))' : 'var(--bg-surface)',
                color: installedOnly ? 'var(--accent)' : 'var(--text-ink)',
              }}
            >
              <input
                type="checkbox"
                checked={installedOnly}
                onChange={(e) => setInstalledOnly(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>Installed only</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { id: 'all', label: `All Models (${catalog.length})` },
                { id: 'text', label: `Book & Document Text (${textModelCount})` },
                { id: 'math', label: `Math & Formulas (${mathModelCount})` },
              ] as const
            ).map((tab) => {
              const selected = categoryFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setCategoryFilter(tab.id)}
                  className="px-3 py-1.5 rounded-full text-xs font-medium border cursor-pointer transition-colors"
                  style={{
                    backgroundColor: selected ? 'var(--accent)' : 'var(--bg-paper)',
                    borderColor: selected ? 'var(--accent)' : 'var(--border-subtle)',
                    color: selected ? '#ffffff' : 'var(--text-ink)',
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* Model Catalog Cards */}
        {filteredCatalog.length === 0 && (
          <div
            className="rounded-2xl border p-8 text-center text-sm"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
          >
            No OCR models match your current filter.
          </div>
        )}

        {filteredCatalog.map((spec) => {
          const meta = OCR_MODEL_METADATA[spec.id];
          const inspection = inspectionById[spec.id] ?? null;
          const status: OcrModelStatus = inspection?.status ?? 'not_installed';
          const statusMeta = STATUS_META[status];
          const summary = summarizeInspection(spec, inspection);
          const isDownloadingThis = downloadingModelId === spec.id;
          const isActive =
            spec.category === 'text'
              ? preferences.activeTextOcrModelId === spec.id
              : preferences.activeOcrModelId === spec.id;
          const hasCustomFolder = Boolean(preferences.ocrCustomModelPath);
          const isManifestOpen = Boolean(expandedManifests[spec.id]) || isDownloadingThis;

          const livePct =
            isDownloadingThis && progress && progress.totalExpectedBytes > 0
              ? Math.min(
                  100,
                  Math.round((progress.totalDownloadedBytes / progress.totalExpectedBytes) * 100)
                )
              : summary.progressPct;

          return (
            <section
              key={spec.id}
              className="folio-radius-ui overflow-hidden"
              style={{
                backgroundColor: 'var(--bg-surface)',
                boxShadow: isActive && status === 'installed'
                  ? 'inset 3px 0 0 var(--accent)'
                  : undefined,
              }}
            >
              {/* De-Boxed Compact Card Header */}
              <div className="p-4 sm:p-5 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Cpu size={16} style={{ color: 'var(--accent)' }} />
                      <h2 className="text-[15px] font-semibold tracking-tight">
                        {spec.displayName}
                      </h2>
                      {isActive && status === 'installed' && (
                        <span
                          className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 folio-radius-pill"
                          style={{
                            color: 'var(--accent)',
                            backgroundColor: 'color-mix(in srgb, var(--accent) 13%, transparent)',
                          }}
                        >
                          <Sparkles size={11} />
                          Active
                        </span>
                      )}
                      {spec.recommended && (
                        <span
                          className="text-[11px] font-medium px-2 py-0.5 folio-radius-pill"
                          style={{
                            color: 'var(--text-muted)',
                            backgroundColor: 'color-mix(in srgb, var(--bg-desk) 75%, transparent)',
                          }}
                        >
                          Recommended
                        </span>
                      )}
                    </div>

                    {/* Single clean metadata line instead of 4 bordered stat boxes */}
                    <p className="text-xs flex flex-wrap items-center gap-x-2 gap-y-0.5" style={{ color: 'var(--text-muted)' }}>
                      <span>{formatModelBytes(spec.totalBytes)}</span>
                      <span>·</span>
                      <span>{spec.languageTag || meta?.languages || 'Math + LaTeX'}</span>
                      <span>·</span>
                      <span>{summary.presentRequiredCount}/{summary.totalRequiredCount} files</span>
                      <span>·</span>
                      <span>{spec.tier === 'light' ? 'Lightweight' : 'High Accuracy'}</span>
                    </p>

                    <p
                      className="text-[13px] leading-relaxed pt-0.5"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {spec.description || meta?.description}
                    </p>
                  </div>

                  {/* Minimal status indicator */}
                  <div
                    className="inline-flex items-center gap-1.5 text-xs font-medium shrink-0 self-start pt-0.5"
                    style={{ color: 'var(--text-ink)' }}
                  >
                    <span
                      className="w-2 h-2 rounded-full"
                      style={{ backgroundColor: statusMeta.dotColor }}
                    />
                    <span>{statusMeta.label}</span>
                  </div>
                </div>

                {/* Directory & Progress Bar (progress shown ONLY while downloading or partial) */}
                {(isDownloadingThis || status === 'partial' || status === 'corrupt') && (
                  <div className="space-y-1.5 pt-0.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <HardDrive size={12.5} style={{ color: 'var(--text-muted)' }} />
                        <span className="truncate font-mono" style={{ color: 'var(--text-muted)' }}>
                          {preferences.ocrCustomModelPath ||
                            inspection?.directory ||
                            `Managed storage (models/${spec.id})`}
                        </span>
                      </div>
                      <span className="font-mono shrink-0" style={{ color: 'var(--text-muted)' }}>
                        {isDownloadingThis && progress
                          ? `${formatModelBytes(progress.totalDownloadedBytes)} / ${formatModelBytes(progress.totalExpectedBytes)} (${livePct}%)`
                          : inspection
                            ? `${formatModelBytes(inspection.installedBytes)} / ${formatModelBytes(inspection.expectedBytes)} (${livePct}%)`
                            : `${formatModelBytes(spec.totalBytes)}`}
                      </span>
                    </div>

                    <div
                      role="progressbar"
                      aria-valuenow={livePct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      className="h-1.5 w-full folio-radius-pill overflow-hidden"
                      style={{
                        backgroundColor: 'color-mix(in srgb, var(--bg-desk) 88%, transparent)',
                      }}
                    >
                      <div
                        className="h-full transition-all duration-200"
                        style={{
                          width: `${livePct}%`,
                          backgroundColor:
                            status === 'corrupt' && !isDownloadingThis
                              ? 'var(--status-danger)'
                              : 'var(--accent)',
                        }}
                      />
                    </div>
                  </div>
                )}

                {isDownloadingThis && progress && (
                  <div
                    className="flex items-center justify-between text-xs"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span className="flex items-center gap-1.5 truncate">
                      <Loader2 size={12} className="animate-spin shrink-0" />
                      <span className="truncate">
                        {progress.phase === 'verifying' ? 'Verifying SHA-256:' : 'Downloading'}{' '}
                        <span className="font-mono">{progress.fileName}</span> (
                        {progress.fileIndex}/{progress.fileCount})
                      </span>
                    </span>
                    {progress.fileTotalBytes > 0 && (
                      <span className="font-mono shrink-0">
                        {formatModelBytes(progress.fileDownloadedBytes)} /{' '}
                        {formatModelBytes(progress.fileTotalBytes)}
                      </span>
                    )}
                  </div>
                )}

                {/* Streamlined Actions Row */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {isDownloadingThis ? (
                    <button
                      type="button"
                      onClick={() => void handleCancelDownload()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 folio-radius-control text-xs font-medium cursor-pointer transition-opacity hover:opacity-85"
                      style={{
                        backgroundColor: 'color-mix(in srgb, var(--status-danger) 12%, transparent)',
                        color: 'var(--status-danger)',
                      }}
                    >
                      <XCircle size={14} />
                      <span>Cancel Download</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!isNative || loadingInspect || verifyingChecksums}
                      onClick={() => void handleDownload(spec.id)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 folio-radius-control text-xs font-semibold cursor-pointer disabled:cursor-not-allowed transition-opacity hover:opacity-90"
                      style={
                        !isNative || loadingInspect || verifyingChecksums
                          ? {
                              backgroundColor: 'color-mix(in srgb, var(--bg-desk) 82%, transparent)',
                              color: 'var(--text-muted)',
                              border: '1px solid var(--border-subtle)',
                            }
                          : {
                              backgroundColor: 'var(--accent)',
                              color: 'var(--on-accent)',
                            }
                      }
                    >
                      <Download size={14} />
                      <span>
                        {status === 'installed'
                          ? 'Repair / Re-download'
                          : status === 'partial'
                            ? 'Resume Download'
                            : status === 'corrupt'
                              ? 'Re-download'
                              : 'Download Model'}
                      </span>
                    </button>
                  )}

                  {!isActive && status === 'installed' && (
                    <button
                      type="button"
                      onClick={() => handleSetActiveModel(spec)}
                      className="folio-hover inline-flex items-center gap-1.5 px-3 py-1.5 folio-radius-control text-xs font-medium cursor-pointer"
                      style={{
                        backgroundColor: 'var(--bg-paper)',
                        color: 'var(--text-ink)',
                      }}
                    >
                      <CheckCircle2 size={14} style={{ color: 'var(--accent)' }} />
                      <span>Use This Model</span>
                    </button>
                  )}

                  {inspection && inspection.installedBytes > 0 && (
                    <button
                      type="button"
                      disabled={!isNative || isDownloadingThis || verifyingChecksums}
                      onClick={() => void refreshInspection(spec.id, true)}
                      className="folio-hover inline-flex items-center gap-1.5 px-3 py-1.5 folio-radius-control text-xs font-medium cursor-pointer disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--bg-paper)',
                        color: 'var(--text-ink)',
                      }}
                    >
                      {verifyingChecksums ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <ShieldCheck size={13} />
                      )}
                      <span>Verify</span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={!isNative || isDownloadingThis}
                    onClick={() => void handlePickLocalFolder(spec.id)}
                    className="folio-hover inline-flex items-center gap-1.5 px-2.5 py-1.5 folio-radius-control text-xs font-medium cursor-pointer disabled:opacity-50"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <FolderOpen size={13} />
                    <span>Local Folder…</span>
                  </button>

                  {hasCustomFolder && (
                    <button
                      type="button"
                      disabled={isDownloadingThis}
                      onClick={handleClearCustomFolder}
                      className="folio-hover inline-flex items-center gap-1.5 px-2.5 py-1.5 folio-radius-control text-xs font-medium cursor-pointer"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <RotateCcw size={13} />
                      <span>Managed</span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={!isNative || isDownloadingThis}
                    onClick={() => void refreshInspection(spec.id, false)}
                    aria-label={`Refresh status for ${spec.displayName}`}
                    className="folio-hover inline-flex items-center justify-center w-7 h-7 folio-radius-control cursor-pointer disabled:opacity-50"
                    style={{ color: 'var(--text-muted)' }}
                    title="Refresh disk status"
                  >
                    <RefreshCw size={13} className={loadingInspect ? 'animate-spin' : ''} />
                  </button>

                  {inspection &&
                    inspection.installedBytes > 0 &&
                    !isDownloadingThis &&
                    (confirmDeleteId === spec.id ? (
                      <div className="inline-flex items-center gap-1.5 ml-auto">
                        <button
                          type="button"
                          onClick={() => void handleDeleteModel(spec.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 folio-radius-control text-xs font-medium cursor-pointer"
                          style={{
                            backgroundColor: 'var(--status-danger)',
                            color: '#ffffff',
                          }}
                        >
                          Confirm Delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="folio-hover px-2.5 py-1.5 folio-radius-control text-xs font-medium cursor-pointer"
                          style={{
                            backgroundColor: 'var(--bg-paper)',
                            color: 'var(--text-ink)',
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(spec.id)}
                        className="folio-hover inline-flex items-center gap-1.5 px-2.5 py-1.5 folio-radius-control text-xs font-medium cursor-pointer ml-auto"
                        style={{ color: 'var(--status-danger)' }}
                      >
                        <Trash2 size={13} />
                        <span>Delete</span>
                      </button>
                    ))}
                </div>
              </div>

              {/* Expandable File Manifest */}
              <div className="border-t" style={{ borderColor: 'var(--divider-hairline)' }}>
                <button
                  type="button"
                  aria-expanded={isManifestOpen}
                  onClick={() =>
                    setExpandedManifests((prev) => ({
                      ...prev,
                      [spec.id]: !isManifestOpen,
                    }))
                  }
                  className="w-full px-5 sm:px-6 py-3 flex items-center justify-between text-xs font-medium cursor-pointer transition-opacity hover:opacity-85"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <span>Model File Manifest ({spec.files.length} files)</span>
                  {isManifestOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>

                {isManifestOpen && (
                  <div
                    className="border-t divide-y"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {spec.files.map((fileSpec) => {
                      const fileState = inspection?.files.find((f) => f.name === fileSpec.name);
                      const exactMatch =
                        Boolean(fileState?.exists) &&
                        fileState?.sizeBytes === fileSpec.expectedBytes;
                      const badHash = fileState?.checksumOk === false;

                      return (
                        <div
                          key={fileSpec.name}
                          className="px-5 sm:px-6 py-2.5 flex items-center justify-between gap-3 text-xs"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            {badHash ? (
                              <XCircle size={14} className="shrink-0 text-red-500" />
                            ) : exactMatch ? (
                              <CheckCircle2 size={14} className="shrink-0 text-emerald-500" />
                            ) : (
                              <span
                                className="w-3.5 h-3.5 rounded-full border shrink-0"
                                style={{ borderColor: 'var(--border-subtle)' }}
                              />
                            )}
                            <span className="font-mono truncate">{fileSpec.name}</span>
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded border shrink-0"
                              style={{
                                borderColor: 'var(--border-subtle)',
                                color: 'var(--text-muted)',
                                backgroundColor: 'var(--bg-paper)',
                              }}
                            >
                              {fileSpec.required ? 'Required' : 'Optional'}
                            </span>
                          </div>

                          <div
                            className="flex items-center gap-3 shrink-0 font-mono"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {fileState?.checksumOk === true && (
                              <span className="text-emerald-500 text-[11px]">SHA-256 OK</span>
                            )}
                            {badHash && (
                              <span className="text-red-500 text-[11px]">SHA-256 MISMATCH</span>
                            )}
                            <span>
                              {fileState && fileState.exists
                                ? `${formatModelBytes(fileState.sizeBytes)} / ${formatModelBytes(fileSpec.expectedBytes)}`
                                : formatModelBytes(fileSpec.expectedBytes)}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          );
        })}

        {/* ONNX Runtime Execution Engine */}
        <section
          className="rounded-2xl border p-5 sm:p-6 space-y-4"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: runtimeStatus?.runtimeFound ? 'rgba(16, 185, 129, 0.45)' : 'var(--border-subtle)',
          }}
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold tracking-tight flex items-center gap-2">
                <Cpu size={16} style={{ color: 'var(--accent)' }} />
                <span>ONNX Runtime Execution Library</span>
              </h2>
              <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                Required to execute downloaded MixTeX ONNX weights directly offline on CPU.
              </p>
            </div>
            <span
              className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full border shrink-0 self-start sm:self-center"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: runtimeStatus?.runtimeFound
                  ? 'rgba(16, 185, 129, 0.45)'
                  : 'var(--border-subtle)',
              }}
            >
              <span
                className="w-2 h-2 rounded-full"
                style={{
                  backgroundColor: runtimeStatus?.runtimeFound ? '#10b981' : 'var(--text-muted)',
                }}
              />
              {runtimeStatus?.runtimeFound ? 'Runtime Ready' : 'Not Installed'}
            </span>
          </div>

          <div
            className="rounded-lg border px-3 py-2 text-xs font-mono truncate"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
            title={runtimeStatus?.runtimePath ?? undefined}
          >
            {runtimeStatus?.runtimePath ||
              'No ONNX Runtime library found in app directory or ORT_DYLIB_PATH'}
          </div>

          {installingRuntime && runtimeProgress && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs" style={{ color: 'var(--text-muted)' }}>
                <span className="flex items-center gap-1.5">
                  <Loader2 size={12} className="animate-spin" />
                  <span>
                    {runtimeProgress.phase === 'extracting'
                      ? 'Extracting shared library…'
                      : 'Downloading ONNX Runtime v1.20.1…'}
                  </span>
                </span>
                {runtimeProgress.totalBytes > 0 && (
                  <span className="font-mono">
                    {formatModelBytes(runtimeProgress.downloadedBytes)} /{' '}
                    {formatModelBytes(runtimeProgress.totalBytes)}
                  </span>
                )}
              </div>
              <div
                className="h-2 w-full rounded-full overflow-hidden border"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                <div
                  className="h-full transition-all duration-200"
                  style={{
                    backgroundColor: 'var(--accent)',
                    width: `${
                      runtimeProgress.totalBytes > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (runtimeProgress.downloadedBytes / runtimeProgress.totalBytes) * 100
                            )
                          )
                        : 50
                    }%`,
                  }}
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5">
            {isNative && runtimeStatus?.canDownloadRuntime && !runtimeStatus.runtimeFound && (
              <button
                type="button"
                disabled={installingRuntime}
                onClick={() => void handleInstallRuntime()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs sm:text-sm font-medium border cursor-pointer disabled:opacity-50 hover:opacity-90"
                style={{
                  backgroundColor: 'var(--accent)',
                  borderColor: 'var(--accent)',
                  color: '#ffffff',
                }}
              >
                <Download size={14} />
                <span>{installingRuntime ? 'Installing…' : 'Install ONNX Runtime (v1.20.1)'}</span>
              </button>
            )}

            <button
              type="button"
              disabled={!isNative || installingRuntime}
              onClick={() => void handlePickRuntimeFile()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs sm:text-sm font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-ink)',
              }}
            >
              <FolderOpen size={14} />
              <span>Locate Library…</span>
            </button>

            {preferences.ocrCustomRuntimePath && (
              <button
                type="button"
                onClick={handleClearCustomRuntime}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs sm:text-sm font-medium border cursor-pointer hover:opacity-85"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-ink)',
                }}
              >
                <RotateCcw size={14} />
                <span>Reset Custom Path</span>
              </button>
            )}

            <button
              type="button"
              disabled={!isNative || installingRuntime}
              onClick={() => void refreshRuntimeStatus()}
              className="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-muted)',
              }}
              title="Re-scan ONNX Runtime path"
            >
              <RefreshCw size={13} />
            </button>
          </div>
        </section>

        {/* Inference & Decoding Settings */}
        <section
          className="rounded-2xl border p-5 sm:p-6 space-y-5"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <div>
            <h2 className="text-base font-semibold tracking-tight">Decoding & Local Endpoint</h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
              Configure token limits for MixTeX ONNX or attach an optional local HTTP OCR sidecar.
            </p>
          </div>

          <div className="space-y-4">
            {/* Max tokens */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <label htmlFor="ocr-max-tokens" className="text-sm font-medium block">
                  Max LaTeX Output Tokens
                </label>
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Local MixTeX ONNX decoding caps at 296 tokens; 384 applies to HTTP inference sidecars.
                </p>
              </div>
              <select
                id="ocr-max-tokens"
                value={preferences.ocrMaxTokens}
                onChange={(e) => updatePreference('ocrMaxTokens', Number(e.target.value))}
                className="px-3 py-1.5 rounded-lg border text-sm cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-ink)',
                }}
              >
                <option value={128}>128 tokens (Fast inline)</option>
                <option value={296}>296 tokens (MixTeX default)</option>
                <option value={384}>384 tokens (Long display math)</option>
              </select>
            </div>

            {/* Optional Local Endpoint */}
            <div
              className="pt-4 border-t space-y-2.5"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-center gap-1.5">
                <Link2 size={14} style={{ color: 'var(--text-muted)' }} />
                <label htmlFor="ocr-local-endpoint" className="text-sm font-medium">
                  Local / Self-Hosted Inference Endpoint (Optional)
                </label>
              </div>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Leave blank to run purely with local MixTeX ONNX model weights. You can point to a
                loopback server (for example <code className="font-mono">http://127.0.0.1:8765/ocr</code>
                ).
              </p>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  id="ocr-local-endpoint"
                  type="url"
                  value={endpointDraft}
                  onChange={(e) => {
                    setEndpointDraft(e.target.value);
                    setPingState({ status: 'idle' });
                  }}
                  placeholder="http://127.0.0.1:8765/ocr"
                  className="flex-1 px-3 py-2 rounded-lg border text-sm font-mono focus:outline-none"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: endpointValidation.valid
                      ? 'var(--border-subtle)'
                      : '#ef4444',
                    color: 'var(--text-ink)',
                  }}
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={!endpointValidation.valid}
                    onClick={handleSaveEndpoint}
                    className="px-3.5 py-2 rounded-lg text-xs sm:text-sm font-medium border cursor-pointer disabled:opacity-50 hover:opacity-90"
                    style={{
                      backgroundColor: 'var(--accent)',
                      borderColor: 'var(--accent)',
                      color: '#ffffff',
                    }}
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    disabled={
                      !endpointValidation.valid ||
                      !endpointValidation.normalized ||
                      pingState.status === 'testing'
                    }
                    onClick={() => void handleTestEndpoint()}
                    className="px-3 py-2 rounded-lg text-xs sm:text-sm font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
                    style={{
                      backgroundColor: 'var(--bg-paper)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-ink)',
                    }}
                  >
                    {pingState.status === 'testing' ? 'Testing…' : 'Test Ping'}
                  </button>
                </div>
              </div>

              {endpointValidation.error && (
                <p className="text-xs text-red-500">{endpointValidation.error}</p>
              )}
              {!endpointValidation.error && endpointValidation.warning && (
                <p className="text-xs text-amber-500">{endpointValidation.warning}</p>
              )}
              {pingState.message && (
                <p
                  className={`text-xs ${
                    pingState.status === 'ok' ? 'text-emerald-500' : 'text-red-500'
                  }`}
                >
                  {pingState.message}
                </p>
              )}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
};
