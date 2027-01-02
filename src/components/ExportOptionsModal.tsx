import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Layers,
  Lock,
  RotateCcw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { DocumentSidecar, PageEntry } from '@/types/folio';
import { useFolioStore } from '@/store/useFolioStore';
import type { PdfEncryptionAlgorithm, PdfPrintPermission } from '@/lib/pdfEncrypt';
import {
  createDefaultExportOptions,
  DEFAULT_EXPORT_LAYERS,
  executeExportWithOptions,
  normalizeExportFileName,
  pageHasAnnotations,
  parsePageRange,
  resolveSelectedPageEntries,
  type ExportFormat,
  type PageNumberFormat,
  type PageNumberPosition,
  type PdfExportLayers,
  type PdfExportOptions,
  type PdfExportOrientation,
  type PdfExportPageScope,
  type PdfExportPageSize,
  type PdfExportPaperLook,
  type PdfExportQuality,
  type PdfMetadataMode,
  type WatermarkPosition,
} from '@/lib/pdfExporter';

interface ExportOptionsModalProps {
  docHash: string;
  pageEntries: PageEntry[];
  sidecar: DocumentSidecar;
}

type ExportTab = 'pages' | 'security' | 'layers' | 'marks';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function keysToPageRangeString(pageEntries: PageEntry[], keys: string[]): string {
  const keySet = new Set(keys);
  const nums: number[] = [];
  pageEntries.forEach((entry, idx) => {
    if (keySet.has(entry.key)) nums.push(idx + 1);
  });
  if (nums.length === 0) return '';
  const ranges: string[] = [];
  let start = nums[0];
  let end = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === end + 1) {
      end = nums[i];
    } else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = nums[i];
      end = nums[i];
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`);
  return ranges.join(', ');
}

const WATERMARK_COLORS = ['#6E6A61', '#C84B31', '#1E3A8A', '#2B5B4E', '#1E1D1A'];

export const ExportOptionsModal: React.FC<ExportOptionsModalProps> = ({
  docHash,
  pageEntries,
  sidecar,
}) => {
  const open = useFolioStore((s) => s.exportModalOpen);
  const selectedKeys = useFolioStore((s) => s.exportSelectedKeys);
  const setOpen = useFolioStore((s) => s.setExportModalOpen);
  const preferences = useFolioStore((s) => s.preferences);
  const meta = useFolioStore((s) => s.library.find((d) => d.docHash === docHash));
  const showToast = useFolioStore((s) => s.showToast);

  const [tab, setTab] = useState<ExportTab>('pages');
  const [options, setOptions] = useState<PdfExportOptions>(() =>
    createDefaultExportOptions({ meta, sidecar, preferences })
  );
  const [exporting, setExporting] = useState(false);
  const [showUserPwd, setShowUserPwd] = useState(false);
  const [showOwnerPwd, setShowOwnerPwd] = useState(false);

  // Re-initialize smart defaults whenever modal opens or doc changes
  useEffect(() => {
    if (!open) return;
    const base = createDefaultExportOptions({
      meta,
      sidecar,
      preferences,
      selectedPageKeys: selectedKeys ?? undefined,
    });
    if (selectedKeys && selectedKeys.length > 0) {
      base.pageScope = 'custom';
      base.customRange = keysToPageRangeString(pageEntries, selectedKeys);
    } else {
      base.pageScope = 'all';
      base.customRange = `1-${Math.max(1, pageEntries.length)}`;
    }
    base.currentPage = sidecar.currentPage ?? 1;
    setOptions(base);
    setTab('pages');
    setShowUserPwd(false);
    setShowOwnerPwd(false);
  }, [open, docHash]);

  const parsedCustomRange = useMemo(
    () => parsePageRange(options.customRange, pageEntries.length),
    [options.customRange, pageEntries.length]
  );

  const selectedPages = useMemo(
    () => resolveSelectedPageEntries(pageEntries, sidecar, options),
    [pageEntries, sidecar, options]
  );

  const annotatedCount = useMemo(
    () => pageEntries.filter((e) => pageHasAnnotations(e.key, sidecar)).length,
    [pageEntries, sidecar]
  );
  const insertedCount = useMemo(
    () => pageEntries.filter((e) => e.kind === 'inserted').length,
    [pageEntries]
  );
  const originalPdfCount = useMemo(
    () => pageEntries.filter((e) => e.kind === 'pdf').length,
    [pageEntries]
  );

  const enabledLayerCount = Object.values(options.layers).filter(Boolean).length;
  const resolvedFileName = normalizeExportFileName(
    options.fileName,
    options.format,
    selectedPages.length
  );

  if (!open) return null;

  const inputStyle: React.CSSProperties = {
    backgroundColor: 'var(--bg-paper)',
    borderColor: 'var(--border-subtle)',
    color: 'var(--text-ink)',
  };

  const layerItems: { key: keyof PdfExportLayers; label: string; count: number }[] = [
    { key: 'strokes', label: 'Ink Strokes', count: sidecar.strokes.length },
    { key: 'highlights', label: 'Highlights', count: sidecar.highlights.length },
    { key: 'textBoxes', label: 'Text Boxes', count: sidecar.textBoxes.length },
    { key: 'mathNodes', label: 'KaTeX Math', count: sidecar.mathNodes.length },
    { key: 'noteBoxes', label: 'Study Notes', count: sidecar.noteBoxes.length },
    { key: 'stamps', label: 'Stamps', count: sidecar.stamps.length },
    { key: 'whiteouts', label: 'Whiteouts', count: sidecar.whiteouts.length },
    { key: 'images', label: 'Pasted Images', count: sidecar.images.length },
  ];

  const handleReset = () => {
    const fresh = createDefaultExportOptions({ meta, sidecar, preferences });
    fresh.customRange = `1-${Math.max(1, pageEntries.length)}`;
    setOptions(fresh);
  };

  const canExport =
    !exporting &&
    (options.format === 'sidecar-json' || selectedPages.length > 0) &&
    !(
      options.format === 'pdf' &&
      options.security.enabled &&
      !options.security.userPassword &&
      !options.security.ownerPassword
    );

  const handleRunExport = async () => {
    if (!canExport) return;
    setExporting(true);
    try {
      const result = await executeExportWithOptions(docHash, pageEntries, sidecar, options);
      showToast(
        `Exported ${result.fileName} (${result.pageCount}p, ${formatBytes(result.byteLength)})`
      );
      setOpen(false);
    } catch (err) {
      showToast(`Export failed: ${String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const tabItems: { id: ExportTab; label: string; icon: React.ReactNode; badge?: string }[] = [
    { id: 'pages', label: 'Format & Pages', icon: <FileText size={13} /> },
    {
      id: 'security',
      label: 'Security',
      icon: <Lock size={13} />,
      badge: options.security.enabled && options.format === 'pdf' ? 'ON' : undefined,
    },
    {
      id: 'layers',
      label: 'Layers & Look',
      icon: <Layers size={13} />,
      badge: `${enabledLayerCount}/8`,
    },
    {
      id: 'marks',
      label: 'Marks & Quality',
      icon: <SlidersHorizontal size={13} />,
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 folio-scrim"
      onClick={() => {
        if (!exporting) setOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Export PDF Options"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl max-h-[90dvh] flex flex-col border folio-tray-shadow folio-radius-ui overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        {/* Header */}
        <div
          className="px-5 py-3.5 flex items-center justify-between border-b shrink-0"
          style={{ borderColor: 'var(--divider-hairline)' }}
        >
          <div className="min-w-0">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <Download size={15} style={{ color: 'var(--accent)' }} />
              <span>Export Studio</span>
            </h2>
            <p className="text-[11px] truncate mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {meta?.title ?? 'Document'} · {pageEntries.length} total visual pages
            </p>
          </div>
          <button
            type="button"
            disabled={exporting}
            onClick={() => setOpen(false)}
            className="w-8 h-8 flex items-center justify-center folio-radius-ui cursor-pointer folio-hover"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Close Export Studio"
          >
            <X size={16} />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div
          role="tablist"
          aria-label="Export settings"
          className="px-4 py-2 flex flex-wrap gap-1 border-b shrink-0"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--bg-desk) 70%, transparent)',
            borderColor: 'var(--divider-hairline)',
          }}
        >
          {tabItems.map((t) => {
            const active = tab === t.id;
            const disabledTab = options.format === 'sidecar-json' && t.id !== 'pages';
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={disabledTab}
                onClick={() => setTab(t.id)}
                className="folio-hover h-8 px-3 flex items-center gap-1.5 text-xs font-medium folio-radius-control cursor-pointer transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
                style={{
                  backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                  color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                  boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                }}
              >
                <span style={{ color: active ? 'var(--accent)' : 'var(--text-muted)' }}>
                  {t.icon}
                </span>
                <span>{t.label}</span>
                {t.badge && (
                  <span
                    className="px-1.5 py-0.5 text-[10px] font-semibold folio-radius-pill"
                    style={{
                      backgroundColor:
                        t.badge === 'ON' ? 'var(--accent)' : 'var(--bg-paper)',
                      color: t.badge === 'ON' ? 'var(--on-accent)' : 'var(--text-muted)',
                    }}
                  >
                    {t.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {/* TAB 1: FORMAT & PAGES */}
          {tab === 'pages' && (
            <>
              <section className="space-y-2">
                <label className="block text-xs font-semibold">Output Format</label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {(
                    [
                      {
                        id: 'pdf',
                        title: 'PDF Document',
                        desc: 'Flattened, encrypted or standardized PDF',
                        icon: <FileText size={15} />,
                      },
                      {
                        id: 'png-zip',
                        title: 'PNG / ZIP Images',
                        desc: 'Single PNG or zipped page images',
                        icon: <ImageIcon size={15} />,
                      },
                      {
                        id: 'sidecar-json',
                        title: 'Notes Backup (.json)',
                        desc: 'Portable editable annotations archive',
                        icon: <FileCode2 size={15} />,
                      },
                    ] as {
                      id: ExportFormat;
                      title: string;
                      desc: string;
                      icon: React.ReactNode;
                    }[]
                  ).map((fmt) => {
                    const active = options.format === fmt.id;
                    return (
                      <button
                        key={fmt.id}
                        type="button"
                        onClick={() =>
                          setOptions((prev) => ({ ...prev, format: fmt.id }))
                        }
                        className="folio-hover p-3 text-left folio-radius-ui cursor-pointer transition-all"
                        style={{
                          backgroundColor: active
                            ? 'var(--bg-paper)'
                            : 'color-mix(in srgb, var(--bg-desk) 55%, transparent)',
                          boxShadow: active ? 'inset 0 0 0 1.5px var(--accent)' : 'none',
                        }}
                      >
                        <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                          <span className="flex items-center gap-1.5">
                            <span style={{ color: 'var(--accent)' }}>{fmt.icon}</span>
                            <span>{fmt.title}</span>
                          </span>
                          {active && <Check size={13} style={{ color: 'var(--accent)' }} />}
                        </div>
                        <p className="text-[11px] mt-1" style={{ color: 'var(--text-muted)' }}>
                          {fmt.desc}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className="space-y-1.5">
                <label className="block text-xs font-semibold">Output File Name</label>
                <div
                  className="flex items-center h-9 px-3 folio-radius-ui border"
                  style={inputStyle}
                >
                  <input
                    type="text"
                    aria-label="Output file name"
                    value={options.fileName.replace(/\.(pdf|zip|png|json)$/i, '')}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        fileName: e.target.value.replace(/\.(pdf|zip|png|json)$/i, ''),
                      }))
                    }
                    className="flex-1 bg-transparent text-xs outline-none min-w-0"
                    placeholder="document-folio-edited"
                  />
                  <span
                    className="text-xs font-mono pl-2 shrink-0 select-none"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    .{resolvedFileName.split('.').pop()}
                  </span>
                </div>
              </section>

              {options.format !== 'sidecar-json' && (
                <>
                  <section className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-semibold">Pages to Export</label>
                      <span
                        className="text-[11px] tabular-nums"
                        style={{
                          color:
                            selectedPages.length > 0
                              ? 'var(--accent)'
                              : 'var(--ink-correct)',
                        }}
                      >
                        {selectedPages.length} of {pageEntries.length} selected
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {(
                        [
                          { id: 'all', label: `All (${pageEntries.length})`, count: pageEntries.length },
                          { id: 'current', label: `Current (#${options.currentPage})`, count: 1 },
                          { id: 'custom', label: 'Custom Range', count: 1 },
                          { id: 'annotated', label: `Annotated (${annotatedCount})`, count: annotatedCount },
                          { id: 'inserted', label: `Study Sheets (${insertedCount})`, count: insertedCount },
                          { id: 'original-pdf', label: `PDF Pages (${originalPdfCount})`, count: originalPdfCount },
                        ] as { id: PdfExportPageScope; label: string; count: number }[]
                      ).map((sc) => {
                        const active = options.pageScope === sc.id;
                        const empty = sc.count === 0;
                        return (
                          <button
                            key={sc.id}
                            type="button"
                            disabled={empty}
                            aria-pressed={active}
                            onClick={() =>
                              setOptions((prev) => ({ ...prev, pageScope: sc.id }))
                            }
                            className="folio-hover h-8 px-3 text-xs font-medium folio-radius-pill cursor-pointer whitespace-nowrap disabled:opacity-35 disabled:cursor-not-allowed transition-colors"
                            style={{
                              backgroundColor: active
                                ? 'var(--accent)'
                                : 'color-mix(in srgb, var(--bg-desk) 75%, transparent)',
                              color: active ? 'var(--on-accent)' : 'var(--text-ink)',
                            }}
                          >
                            {sc.label}
                          </button>
                        );
                      })}
                    </div>

                    {selectedPages.length > 500 && (
                      <p
                        className="text-[11px] px-2.5 py-2 rounded border"
                        style={{
                          backgroundColor: 'var(--bg-paper)',
                          borderColor: 'rgba(245, 158, 11, 0.5)',
                          color: '#d97706',
                        }}
                      >
                        Exporting {selectedPages.length.toLocaleString()} pages in-memory can consume
                        heavy RAM. Consider selecting a Custom Range (for example 1–200) or Annotated
                        Pages Only.
                      </p>
                    )}

                    {options.pageScope === 'custom' && (
                      <div className="pt-1 space-y-1">
                        <input
                          type="text"
                          value={options.customRange}
                          onChange={(e) =>
                            setOptions((prev) => ({
                              ...prev,
                              customRange: e.target.value,
                            }))
                          }
                          placeholder="e.g. 1-3, 5, 8-10"
                          className="w-full h-9 px-3 text-xs border folio-radius-ui outline-none tabular-nums"
                          style={inputStyle}
                        />
                        {parsedCustomRange.invalidTokens.length > 0 && (
                          <p className="text-[11px]" style={{ color: 'var(--ink-correct)' }}>
                            Out-of-range or invalid tokens ignored:{' '}
                            {parsedCustomRange.invalidTokens.join(', ')} (valid: 1–
                            {pageEntries.length})
                          </p>
                        )}
                      </div>
                    )}
                  </section>

                  <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label className="block text-xs font-semibold">Page Size</label>
                      <select
                        value={options.pageSize}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            pageSize: e.target.value as PdfExportPageSize,
                          }))
                        }
                        className="w-full h-9 px-2.5 text-xs border folio-radius-ui outline-none"
                        style={inputStyle}
                      >
                        <option value="original" style={inputStyle}>
                          Keep Original Page Size
                        </option>
                        <option value="a4" style={inputStyle}>
                          Standard A4 (210 × 297 mm)
                        </option>
                        <option value="letter" style={inputStyle}>
                          US Letter (8.5 × 11 in)
                        </option>
                      </select>
                    </div>

                    <div className="space-y-1.5">
                      <label className="block text-xs font-semibold">Orientation</label>
                      <select
                        value={options.orientation}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            orientation: e.target.value as PdfExportOrientation,
                          }))
                        }
                        className="w-full h-9 px-2.5 text-xs border folio-radius-ui outline-none"
                        style={inputStyle}
                      >
                        <option value="keep" style={inputStyle}>
                          Keep Per-Page Orientation
                        </option>
                        <option value="portrait" style={inputStyle}>
                          Force Portrait
                        </option>
                        <option value="landscape" style={inputStyle}>
                          Force Landscape
                        </option>
                      </select>
                    </div>
                  </section>
                </>
              )}
            </>
          )}

          {/* TAB 2: SECURITY & ENCRYPTION */}
          {tab === 'security' && (
            <>
              {options.format !== 'pdf' && (
                <div
                  className="p-3 border folio-radius-ui flex items-center justify-between gap-2 text-xs"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--border-subtle)',
                  }}
                >
                  <span>
                    PDF password encryption is available when exporting as a{' '}
                    <strong>PDF Document</strong>.
                  </span>
                  <button
                    type="button"
                    onClick={() => setOptions((prev) => ({ ...prev, format: 'pdf' }))}
                    className="px-2.5 h-7 text-xs font-medium folio-radius-ui cursor-pointer shrink-0"
                    style={{ backgroundColor: 'var(--accent)', color: 'var(--on-accent)' }}
                  >
                    Switch to PDF
                  </button>
                </div>
              )}

              <label
                className="flex items-center justify-between p-3 border folio-radius-ui cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: options.security.enabled
                    ? 'var(--accent)'
                    : 'var(--border-subtle)',
                }}
              >
                <div>
                  <div className="text-xs font-semibold">
                    Password Protection &amp; Encryption
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Encrypt document contents and lock printing, copying, or editing permissions
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={options.security.enabled}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      security: { ...prev.security, enabled: e.target.checked },
                    }))
                  }
                  className="w-4 h-4 accent-current cursor-pointer"
                />
              </label>

              {options.security.enabled && (
                <div className="space-y-4">
                  <section className="space-y-1.5">
                    <label className="block text-xs font-semibold">
                      Encryption Algorithm
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {(
                        [
                          {
                            id: 'aes-256',
                            label: 'AES-256 (PDF 2.0)',
                            sub: 'Strongest modern standard',
                          },
                          {
                            id: 'aes-128',
                            label: 'AES-128 (PDF 1.6)',
                            sub: 'Fast & broadly supported',
                          },
                          {
                            id: 'rc4-128',
                            label: 'RC4-128 (Legacy)',
                            sub: 'Maximum older viewer compat',
                          },
                        ] as { id: PdfEncryptionAlgorithm; label: string; sub: string }[]
                      ).map((alg) => {
                        const active = options.security.algorithm === alg.id;
                        return (
                          <button
                            key={alg.id}
                            type="button"
                            onClick={() =>
                              setOptions((prev) => ({
                                ...prev,
                                security: { ...prev.security, algorithm: alg.id },
                              }))
                            }
                            className="p-2.5 border text-left folio-radius-ui cursor-pointer"
                            style={{
                              backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                              borderColor: active
                                ? 'var(--accent)'
                                : 'var(--border-subtle)',
                            }}
                          >
                            <div className="text-xs font-semibold">{alg.label}</div>
                            <div
                              className="text-[11px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {alg.sub}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  <section className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-xs font-semibold">
                        Open Password (User)
                      </label>
                      <div className="relative">
                        <input
                          type={showUserPwd ? 'text' : 'password'}
                          value={options.security.userPassword}
                          onChange={(e) =>
                            setOptions((prev) => ({
                              ...prev,
                              security: {
                                ...prev.security,
                                userPassword: e.target.value,
                              },
                            }))
                          }
                          placeholder="Leave empty for no open prompt"
                          className="w-full h-9 pl-3 pr-9 text-xs border folio-radius-ui outline-none"
                          style={inputStyle}
                        />
                        <button
                          type="button"
                          onClick={() => setShowUserPwd((v) => !v)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 cursor-pointer"
                          style={{ color: 'var(--text-muted)' }}
                          aria-label="Toggle open password visibility"
                        >
                          {showUserPwd ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      </div>
                      <p className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        Required by viewers to open and read the PDF.
                      </p>
                    </div>

                    <div className="space-y-1">
                      <label className="block text-xs font-semibold">
                        Permissions Password (Owner)
                      </label>
                      <div className="relative">
                        <input
                          type={showOwnerPwd ? 'text' : 'password'}
                          value={options.security.ownerPassword}
                          onChange={(e) =>
                            setOptions((prev) => ({
                              ...prev,
                              security: {
                                ...prev.security,
                                ownerPassword: e.target.value,
                              },
                            }))
                          }
                          placeholder="Auto-generated if left blank"
                          className="w-full h-9 pl-3 pr-9 text-xs border folio-radius-ui outline-none"
                          style={inputStyle}
                        />
                        <button
                          type="button"
                          onClick={() => setShowOwnerPwd((v) => !v)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 cursor-pointer"
                          style={{ color: 'var(--text-muted)' }}
                          aria-label="Toggle permissions password visibility"
                        >
                          {showOwnerPwd ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      </div>
                      <p className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        Overrides restrictions in Adobe/PDF editors.
                      </p>
                    </div>
                  </section>

                  {!options.security.userPassword && !options.security.ownerPassword && (
                    <p className="text-[11px]" style={{ color: 'var(--ink-correct)' }}>
                      Enter at least an Open Password or a Permissions Password to encrypt.
                    </p>
                  )}

                  <section className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-semibold">
                        Document Permissions
                      </label>
                      <select
                        value={options.security.permissions.printing}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            security: {
                              ...prev.security,
                              permissions: {
                                ...prev.security.permissions,
                                printing: e.target.value as PdfPrintPermission,
                              },
                            },
                          }))
                        }
                        className="h-7 px-2 text-xs border folio-radius-ui outline-none"
                        style={inputStyle}
                      >
                        <option value="high" style={inputStyle}>
                          Printing: High Resolution
                        </option>
                        <option value="low" style={inputStyle}>
                          Printing: Low Resolution
                        </option>
                        <option value="none" style={inputStyle}>
                          Printing: Disabled
                        </option>
                      </select>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {(
                        [
                          { key: 'copying', label: 'Allow Copying Text & Images' },
                          { key: 'modifying', label: 'Allow Modifying Document' },
                          { key: 'annotating', label: 'Allow Annotations & Comments' },
                          { key: 'fillingForms', label: 'Allow Filling Form Fields' },
                          {
                            key: 'documentAssembly',
                            label: 'Allow Page Extract / Assembly',
                          },
                        ] as {
                          key:
                            | 'copying'
                            | 'modifying'
                            | 'annotating'
                            | 'fillingForms'
                            | 'documentAssembly';
                          label: string;
                        }[]
                      ).map((perm) => (
                        <label
                          key={perm.key}
                          className="flex items-center gap-2 p-2 border folio-radius-ui cursor-pointer text-xs"
                          style={inputStyle}
                        >
                          <input
                            type="checkbox"
                            checked={options.security.permissions[perm.key]}
                            onChange={(e) =>
                              setOptions((prev) => ({
                                ...prev,
                                security: {
                                  ...prev.security,
                                  permissions: {
                                    ...prev.security.permissions,
                                    [perm.key]: e.target.checked,
                                  },
                                },
                              }))
                            }
                            className="cursor-pointer"
                          />
                          <span>{perm.label}</span>
                        </label>
                      ))}
                    </div>
                  </section>
                </div>
              )}
            </>
          )}

          {/* TAB 3: LAYERS & LOOK */}
          {tab === 'layers' && (
            <>
              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-semibold">Annotation Layers</label>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setOptions((prev) => ({
                          ...prev,
                          layers: { ...DEFAULT_EXPORT_LAYERS },
                        }))
                      }
                      className="h-6 px-2 text-[11px] border folio-radius-ui cursor-pointer"
                      style={inputStyle}
                    >
                      All On
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setOptions((prev) => ({
                          ...prev,
                          layers: {
                            strokes: false,
                            highlights: false,
                            textBoxes: false,
                            mathNodes: false,
                            noteBoxes: false,
                            stamps: false,
                            whiteouts: false,
                            images: false,
                          },
                        }))
                      }
                      className="h-6 px-2 text-[11px] border folio-radius-ui cursor-pointer"
                      style={inputStyle}
                    >
                      Clean Copy (None)
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setOptions((prev) => ({
                          ...prev,
                          layers: {
                            strokes: true,
                            highlights: true,
                            textBoxes: false,
                            mathNodes: true,
                            noteBoxes: true,
                            stamps: false,
                            whiteouts: false,
                            images: false,
                          },
                        }))
                      }
                      className="h-6 px-2 text-[11px] border folio-radius-ui cursor-pointer"
                      style={inputStyle}
                    >
                      Study Only
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {layerItems.map((item) => {
                    const checked = options.layers[item.key];
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() =>
                          setOptions((prev) => ({
                            ...prev,
                            layers: {
                              ...prev.layers,
                              [item.key]: !prev.layers[item.key],
                            },
                          }))
                        }
                        className="p-2 border text-left folio-radius-ui cursor-pointer flex items-center justify-between gap-1.5"
                        style={{
                          backgroundColor: checked ? 'var(--bg-paper)' : 'transparent',
                          borderColor: checked
                            ? 'var(--accent)'
                            : 'var(--border-subtle)',
                        }}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium truncate">{item.label}</div>
                          <div
                            className="text-[10px] tabular-nums"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {item.count} items
                          </div>
                        </div>
                        <span
                          className="w-4 h-4 rounded-sm flex items-center justify-center shrink-0 border"
                          style={{
                            backgroundColor: checked ? 'var(--accent)' : 'transparent',
                            borderColor: checked
                              ? 'var(--accent)'
                              : 'var(--border-subtle)',
                            color: 'var(--on-accent)',
                          }}
                        >
                          {checked && <Check size={11} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className="space-y-2">
                <label className="block text-xs font-semibold">
                  Paper Look / Theme Bake-In
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(
                    [
                      { id: 'original', label: 'Original PDF', sub: 'Crisp vector pages' },
                      {
                        id: 'warm-cream',
                        label: 'Warm Cream',
                        sub: 'Archival cream tint',
                      },
                      {
                        id: 'grayscale',
                        label: 'Grayscale',
                        sub: 'Printer ink-saver mode',
                      },
                      {
                        id: 'active-theme',
                        label: 'Active Theme',
                        sub: 'Bake Studio look',
                      },
                    ] as { id: PdfExportPaperLook; label: string; sub: string }[]
                  ).map((look) => {
                    const active = options.paperLook === look.id;
                    return (
                      <button
                        key={look.id}
                        type="button"
                        onClick={() =>
                          setOptions((prev) => ({ ...prev, paperLook: look.id }))
                        }
                        className="p-2.5 border text-left folio-radius-ui cursor-pointer"
                        style={{
                          backgroundColor: active ? 'var(--bg-paper)' : 'transparent',
                          borderColor: active
                            ? 'var(--accent)'
                            : 'var(--border-subtle)',
                        }}
                      >
                        <div className="text-xs font-semibold">{look.label}</div>
                        <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          {look.sub}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            </>
          )}

          {/* TAB 4: MARKS, QUALITY & METADATA */}
          {tab === 'marks' && (
            <>
              {/* Watermark */}
              <section
                className="p-3 border folio-radius-ui space-y-3"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <label className="flex items-center justify-between cursor-pointer">
                  <span className="text-xs font-semibold">Watermark Stamp</span>
                  <input
                    type="checkbox"
                    checked={options.watermark.enabled}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        watermark: { ...prev.watermark, enabled: e.target.checked },
                      }))
                    }
                    className="cursor-pointer"
                  />
                </label>

                {options.watermark.enabled && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <input
                      type="text"
                      value={options.watermark.text}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          watermark: { ...prev.watermark, text: e.target.value },
                        }))
                      }
                      placeholder="CONFIDENTIAL"
                      className="h-8 px-2.5 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    />
                    <select
                      value={options.watermark.position}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          watermark: {
                            ...prev.watermark,
                            position: e.target.value as WatermarkPosition,
                          },
                        }))
                      }
                      className="h-8 px-2.5 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    >
                      <option value="diagonal" style={inputStyle}>
                        Diagonal Center
                      </option>
                      <option value="top-right" style={inputStyle}>
                        Top Right Stamp
                      </option>
                      <option value="bottom-center" style={inputStyle}>
                        Bottom Center
                      </option>
                    </select>

                    <div className="flex items-center gap-2 text-xs">
                      <span style={{ color: 'var(--text-muted)' }}>Opacity</span>
                      <input
                        type="range"
                        min={5}
                        max={60}
                        value={Math.round(options.watermark.opacity * 100)}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            watermark: {
                              ...prev.watermark,
                              opacity: Number(e.target.value) / 100,
                            },
                          }))
                        }
                        className="flex-1 cursor-pointer"
                      />
                      <span className="tabular-nums w-8 text-right">
                        {Math.round(options.watermark.opacity * 100)}%
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-1.5">
                        {WATERMARK_COLORS.map((col) => (
                          <button
                            key={col}
                            type="button"
                            onClick={() =>
                              setOptions((prev) => ({
                                ...prev,
                                watermark: { ...prev.watermark, color: col },
                              }))
                            }
                            className="w-5 h-5 rounded-full border cursor-pointer"
                            style={{
                              backgroundColor: col,
                              borderColor:
                                options.watermark.color === col
                                  ? 'var(--text-ink)'
                                  : 'var(--border-subtle)',
                            }}
                            aria-label={`Watermark color ${col}`}
                          />
                        ))}
                      </div>
                      <input
                        type="number"
                        min={12}
                        max={96}
                        value={options.watermark.fontSizePt}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            watermark: {
                              ...prev.watermark,
                              fontSizePt: Number(e.target.value) || 40,
                            },
                          }))
                        }
                        className="w-16 h-7 px-2 text-xs border folio-radius-ui tabular-nums"
                        style={inputStyle}
                        title="Watermark Font Size (pt)"
                      />
                    </div>
                  </div>
                )}
              </section>

              {/* Page Numbers */}
              <section
                className="p-3 border folio-radius-ui space-y-3"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <label className="flex items-center justify-between cursor-pointer">
                  <span className="text-xs font-semibold">Page Numbers</span>
                  <input
                    type="checkbox"
                    checked={options.pageNumbers.enabled}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        pageNumbers: { ...prev.pageNumbers, enabled: e.target.checked },
                      }))
                    }
                    className="cursor-pointer"
                  />
                </label>

                {options.pageNumbers.enabled && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                    <select
                      value={options.pageNumbers.format}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          pageNumbers: {
                            ...prev.pageNumbers,
                            format: e.target.value as PageNumberFormat,
                          },
                        }))
                      }
                      className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    >
                      <option value="page-x-of-y" style={inputStyle}>
                        Page 1 of N
                      </option>
                      <option value="x-of-y" style={inputStyle}>
                        1 / N
                      </option>
                      <option value="x" style={inputStyle}>
                        1
                      </option>
                    </select>

                    <select
                      value={options.pageNumbers.position}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          pageNumbers: {
                            ...prev.pageNumbers,
                            position: e.target.value as PageNumberPosition,
                          },
                        }))
                      }
                      className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    >
                      <option value="bottom-center" style={inputStyle}>
                        Bottom Center
                      </option>
                      <option value="bottom-right" style={inputStyle}>
                        Bottom Right
                      </option>
                      <option value="bottom-left" style={inputStyle}>
                        Bottom Left
                      </option>
                      <option value="top-right" style={inputStyle}>
                        Top Right
                      </option>
                    </select>

                    <div className="flex items-center gap-1.5 text-xs">
                      <span style={{ color: 'var(--text-muted)' }}>Start #</span>
                      <input
                        type="number"
                        min={1}
                        value={options.pageNumbers.startNumber}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            pageNumbers: {
                              ...prev.pageNumbers,
                              startNumber: Math.max(1, Number(e.target.value) || 1),
                            },
                          }))
                        }
                        className="w-full h-8 px-2 text-xs border folio-radius-ui tabular-nums"
                        style={inputStyle}
                      />
                    </div>
                  </div>
                )}
              </section>

              {/* Headers & Footers */}
              <section
                className="p-3 border folio-radius-ui space-y-2.5"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <label className="flex items-center justify-between cursor-pointer">
                  <div>
                    <span className="text-xs font-semibold">Headers &amp; Footers</span>
                    <span className="ml-2 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                      Tokens: {'{title}'}, {'{date}'}, {'{page}'}, {'{total}'}
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={options.headerFooter.enabled}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        headerFooter: {
                          ...prev.headerFooter,
                          enabled: e.target.checked,
                        },
                      }))
                    }
                    className="cursor-pointer"
                  />
                </label>

                {options.headerFooter.enabled && (
                  <div className="grid grid-cols-3 gap-2 pt-1">
                    <input
                      type="text"
                      value={options.headerFooter.headerLeft}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          headerFooter: {
                            ...prev.headerFooter,
                            headerLeft: e.target.value,
                          },
                        }))
                      }
                      placeholder="Header Left"
                      className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    />
                    <input
                      type="text"
                      value={options.headerFooter.headerCenter}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          headerFooter: {
                            ...prev.headerFooter,
                            headerCenter: e.target.value,
                          },
                        }))
                      }
                      placeholder="Header Center"
                      className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    />
                    <input
                      type="text"
                      value={options.headerFooter.headerRight}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          headerFooter: {
                            ...prev.headerFooter,
                            headerRight: e.target.value,
                          },
                        }))
                      }
                      placeholder="Header Right"
                      className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    />
                    <input
                      type="text"
                      value={options.headerFooter.footerLeft}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          headerFooter: {
                            ...prev.headerFooter,
                            footerLeft: e.target.value,
                          },
                        }))
                      }
                      placeholder="Footer Left"
                      className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    />
                    <input
                      type="text"
                      value={options.headerFooter.footerCenter}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          headerFooter: {
                            ...prev.headerFooter,
                            footerCenter: e.target.value,
                          },
                        }))
                      }
                      placeholder="Footer Center"
                      className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    />
                    <input
                      type="text"
                      value={options.headerFooter.footerRight}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          headerFooter: {
                            ...prev.headerFooter,
                            footerRight: e.target.value,
                          },
                        }))
                      }
                      placeholder="Footer Right"
                      className="h-8 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    />
                  </div>
                )}
              </section>

              {/* Quality, Compression & Metadata */}
              <section className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div
                  className="p-3 border folio-radius-ui space-y-2.5"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <label className="block text-xs font-semibold">
                    Quality &amp; File Size
                  </label>
                  <select
                    value={options.quality}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        quality: e.target.value as PdfExportQuality,
                      }))
                    }
                    className="w-full h-8 px-2 text-xs border folio-radius-ui outline-none"
                    style={inputStyle}
                  >
                    <option value="high" style={inputStyle}>
                      High Print Quality (3× DPI)
                    </option>
                    <option value="standard" style={inputStyle}>
                      Standard Balanced (2.2× DPI)
                    </option>
                    <option value="compact" style={inputStyle}>
                      Compact / Smaller File (1.35× + JPEG)
                    </option>
                  </select>
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={options.security.enabled}
                      checked={options.security.enabled ? false : options.useObjectStreams}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          useObjectStreams: e.target.checked,
                        }))
                      }
                    />
                    <span style={{ color: 'var(--text-muted)' }}>
                      Compress PDF object streams
                      {options.security.enabled ? ' (auto-off when encrypted)' : ''}
                    </span>
                  </label>
                </div>

                <div
                  className="p-3 border folio-radius-ui space-y-2"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-semibold">Document Metadata</label>
                    <select
                      value={options.metadata.mode}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          metadata: {
                            ...prev.metadata,
                            mode: e.target.value as PdfMetadataMode,
                          },
                        }))
                      }
                      className="h-7 px-2 text-xs border folio-radius-ui outline-none"
                      style={inputStyle}
                    >
                      <option value="edit" style={inputStyle}>
                        Custom / Edit
                      </option>
                      <option value="keep" style={inputStyle}>
                        Keep Original
                      </option>
                      <option value="strip" style={inputStyle}>
                        Strip All Metadata
                      </option>
                    </select>
                  </div>

                  {options.metadata.mode === 'edit' && (
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        type="text"
                        value={options.metadata.title}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            metadata: { ...prev.metadata, title: e.target.value },
                          }))
                        }
                        placeholder="Title"
                        className="h-7 px-2 text-xs border folio-radius-ui outline-none"
                        style={inputStyle}
                      />
                      <input
                        type="text"
                        value={options.metadata.author}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            metadata: { ...prev.metadata, author: e.target.value },
                          }))
                        }
                        placeholder="Author"
                        className="h-7 px-2 text-xs border folio-radius-ui outline-none"
                        style={inputStyle}
                      />
                      <input
                        type="text"
                        value={options.metadata.subject}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            metadata: { ...prev.metadata, subject: e.target.value },
                          }))
                        }
                        placeholder="Subject"
                        className="h-7 px-2 text-xs border folio-radius-ui outline-none"
                        style={inputStyle}
                      />
                      <input
                        type="text"
                        value={options.metadata.keywords}
                        onChange={(e) =>
                          setOptions((prev) => ({
                            ...prev,
                            metadata: { ...prev.metadata, keywords: e.target.value },
                          }))
                        }
                        placeholder="Keywords (comma)"
                        className="h-7 px-2 text-xs border folio-radius-ui outline-none"
                        style={inputStyle}
                      />
                    </div>
                  )}

                  {options.metadata.mode === 'strip' && (
                    <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      Removes Title, Author, Subject, Keywords, Creator, Producer, and XMP streams for privacy.
                    </p>
                  )}
                </div>
              </section>
            </>
          )}
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex flex-wrap items-center justify-between gap-2 shrink-0"
          style={{
            backgroundColor: 'var(--bg-desk)',
            borderColor: 'var(--divider-hairline)',
          }}
        >
          <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <span className="tabular-nums">
              {options.format === 'sidecar-json'
                ? 'Full notes backup'
                : `${selectedPages.length}p · ${enabledLayerCount} layers`}
            </span>
            {options.format === 'pdf' && options.security.enabled && (
              <span
                className="px-1.5 py-0.5 text-[10px] font-medium border folio-radius-ui"
                style={{
                  borderColor: 'var(--accent)',
                  color: 'var(--accent)',
                  backgroundColor: 'var(--bg-paper)',
                }}
              >
                {options.security.algorithm.toUpperCase()} Protected
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={exporting}
              onClick={handleReset}
              className="h-8 px-2.5 flex items-center gap-1 text-xs border folio-radius-ui cursor-pointer"
              style={inputStyle}
              title="Reset export options to defaults"
            >
              <RotateCcw size={12} />
              <span className="hidden sm:inline">Reset</span>
            </button>

            <button
              type="button"
              disabled={exporting}
              onClick={() => setOpen(false)}
              className="h-8 px-3 text-xs border folio-radius-ui cursor-pointer"
              style={inputStyle}
            >
              Cancel
            </button>

            <button
              type="button"
              disabled={!canExport}
              onClick={() => void handleRunExport()}
              className="h-8 px-3.5 flex items-center gap-1.5 text-xs font-semibold folio-radius-control cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--on-accent)',
              }}
            >
              <Download size={13} />
              <span>
                {exporting
                  ? 'Exporting…'
                  : options.format === 'png-zip'
                  ? selectedPages.length <= 1
                    ? 'Export PNG'
                    : 'Export ZIP'
                  : options.format === 'sidecar-json'
                  ? 'Export Notes JSON'
                  : 'Export PDF'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
