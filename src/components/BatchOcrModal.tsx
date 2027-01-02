import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  FileSearch,
  Loader2,
  ScanText,
  Square,
  X,
} from 'lucide-react';
import { useFolioStore } from '@/store/useFolioStore';
import { pdfEngine } from '@/lib/pdfEngine';
import {
  FALLBACK_OCR_MODELS,
  parseOcrPageRange,
  preparePageTextImagePayload,
  recognizePageText,
} from '@/lib/ocrModels';
import { listOcrPageNums, saveOcrPage, saveSearchPages } from '@/lib/storage';

interface BatchOcrModalProps {
  open: boolean;
  docHash: string;
  docTitle: string;
  collection: string;
  pageCount: number;
  currentPage: number;
  onClose: () => void;
}

type OcrScopeMode = 'current' | 'range' | 'unscanned';

export const BatchOcrModal: React.FC<BatchOcrModalProps> = ({
  open,
  docHash,
  docTitle,
  collection,
  pageCount,
  currentPage,
  onClose,
}) => {
  const preferences = useFolioStore((s) => s.preferences);
  const setScreen = useFolioStore((s) => s.setScreen);
  const showToast = useFolioStore((s) => s.showToast);

  const [scope, setScope] = useState<OcrScopeMode>('current');
  const [rangeInput, setRangeInput] = useState<string>(
    `1-${Math.min(Math.max(1, pageCount), 20)}`
  );
  const [running, setRunning] = useState(false);
  const [progressDone, setProgressDone] = useState(0);
  const [progressTotal, setProgressTotal] = useState(0);
  const [activePageNum, setActivePageNum] = useState<number | null>(null);
  const [extractedText, setExtractedText] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const cancelRef = useRef(false);

  useEffect(() => {
    if (!open) {
      cancelRef.current = true;
      setRunning(false);
    } else {
      setErrorMsg(null);
      setCopied(false);
      setRangeInput(`1-${Math.min(Math.max(1, pageCount), 20)}`);
    }
  }, [open, pageCount]);

  const activeModelId = preferences.activeTextOcrModelId ?? 'ppocr-en-lite';
  const activeModelSpec = useMemo(
    () => FALLBACK_OCR_MODELS.find((m) => m.id === activeModelId),
    [activeModelId]
  );

  if (!open) return null;

  const handleStop = () => {
    cancelRef.current = true;
  };

  const handleStartScan = async () => {
    if (running) return;
    cancelRef.current = false;
    setErrorMsg(null);
    setExtractedText('');
    setRunning(true);

    try {
      let targetPages: number[] = [];
      if (scope === 'current') {
        targetPages = [Math.max(1, Math.min(pageCount, currentPage))];
      } else if (scope === 'range') {
        targetPages = parseOcrPageRange(rangeInput, pageCount);
      } else {
        const alreadyOcr = new Set(await listOcrPageNums(docHash));
        for (let p = 1; p <= pageCount; p += 1) {
          if (cancelRef.current) break;
          if (alreadyOcr.has(p)) continue;
          const nativeText = await pdfEngine.getTextItems(docHash, p).catch(() => []);
          if (nativeText.length === 0) {
            targetPages.push(p);
          }
        }
      }

      if (targetPages.length === 0) {
        showToast('No image-only pages needed OCR in that selection');
        setRunning(false);
        return;
      }

      setProgressDone(0);
      setProgressTotal(targetPages.length);

      const offscreen = document.createElement('canvas');
      const collectedSections: string[] = [];

      try {
        for (let i = 0; i < targetPages.length; i += 1) {
          if (cancelRef.current) break;
          const pageNum = targetPages[i];
          setActivePageNum(pageNum);

          await pdfEngine.renderPageToCanvas(docHash, pageNum, offscreen, 1280, 0);
          const prepared = preparePageTextImagePayload(offscreen, 1280);
          const res = await recognizePageText({
            prepared,
            modelId: activeModelId,
            customModelDir: preferences.ocrCustomModelPath,
            customRuntimePath: preferences.ocrCustomRuntimePath,
            endpointUrl: preferences.ocrLocalEndpointUrl,
          });

          await saveOcrPage(docHash, pageNum, res.spans, res.plainText);
          if (res.plainText.trim()) {
            await saveSearchPages(
              docHash,
              docTitle,
              [
                {
                  docHash,
                  title: docTitle,
                  collection,
                  pageNum,
                  body: res.plainText,
                },
              ],
              { replaceExisting: false }
            );
            collectedSections.push(
              targetPages.length > 1 ? `--- Page ${pageNum} ---\n${res.plainText}` : res.plainText
            );
            setExtractedText(collectedSections.join('\n\n'));
          }

          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('folio://ocr-page-updated', {
                detail: { docHash, pageNum },
              })
            );
          }

          setProgressDone(i + 1);
        }
      } finally {
        offscreen.width = 0;
        offscreen.height = 0;
      }

      if (cancelRef.current) {
        showToast('Book OCR paused');
      } else {
        showToast(
          `Scanned ${targetPages.length} ${targetPages.length === 1 ? 'page' : 'pages'} — text & search updated`
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      setActivePageNum(null);
    }
  };

  const handleCopyText = async () => {
    if (!extractedText) return;
    try {
      await navigator.clipboard.writeText(extractedText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      showToast('Clipboard access unavailable');
    }
  };

  const pct =
    progressTotal > 0 ? Math.min(100, Math.round((progressDone / progressTotal) * 100)) : 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 folio-scrim"
      onClick={() => !running && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Scan Book Text OCR"
        className="w-full max-w-xl max-h-[88dvh] flex flex-col folio-radius-ui border folio-tray-shadow overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="px-4 sm:px-5 py-4 border-b flex items-center justify-between shrink-0"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <ScanText size={18} style={{ color: 'var(--accent)' }} />
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-semibold truncate">
                Scan Book & Image PDF Text (OCR)
              </h2>
              <p className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                Extracts selectable text & updates full-book search for scanned pages
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="folio-hover w-7 h-7 flex items-center justify-center folio-radius-pill cursor-pointer disabled:opacity-40"
            style={{ color: 'var(--text-muted)' }}
            aria-label="Close Book OCR modal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
          {/* Active Model Banner */}
          <div
            className="rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
            }}
          >
            <div className="min-w-0">
              <span style={{ color: 'var(--text-muted)' }}>Active Book OCR: </span>
              <span className="font-medium truncate">
                {activeModelSpec?.displayName ?? activeModelId}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                setScreen('ocr-models');
              }}
              className="font-medium underline shrink-0 cursor-pointer hover:opacity-80"
              style={{ color: 'var(--accent)' }}
            >
              Change / Download →
            </button>
          </div>

          {/* Page Scope */}
          <div className="space-y-2">
            <label className="text-xs font-medium block" style={{ color: 'var(--text-muted)' }}>
              Pages to Scan
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {(
                [
                  { id: 'current', label: `Current (p.${currentPage})` },
                  { id: 'range', label: 'Page Range' },
                  { id: 'unscanned', label: 'All Image Pages' },
                ] as const
              ).map((opt) => {
                const active = scope === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={running}
                    onClick={() => setScope(opt.id)}
                    className="px-3 py-2 rounded-xl border text-xs font-medium cursor-pointer transition-colors disabled:opacity-60"
                    style={{
                      backgroundColor: active ? 'var(--accent)' : 'var(--bg-paper)',
                      borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                      color: active ? '#ffffff' : 'var(--text-ink)',
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {scope === 'range' && (
              <input
                type="text"
                disabled={running}
                value={rangeInput}
                onChange={(e) => setRangeInput(e.target.value)}
                placeholder="e.g. 1-10, 15, 22-30"
                className="w-full px-3 py-2 rounded-lg border text-xs font-mono focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-ink)',
                }}
              />
            )}
          </div>

          {/* Progress */}
          {(running || progressTotal > 0) && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs" style={{ color: 'var(--text-muted)' }}>
                <span className="flex items-center gap-1.5">
                  {running && <Loader2 size={12} className="animate-spin" />}
                  <span>
                    {running && activePageNum
                      ? `Scanning page ${activePageNum}…`
                      : `Completed ${progressDone} / ${progressTotal} pages`}
                  </span>
                </span>
                <span className="font-mono">
                  {progressDone} / {progressTotal} ({pct}%)
                </span>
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
                  style={{ width: `${pct}%`, backgroundColor: 'var(--accent)' }}
                />
              </div>
            </div>
          )}

          {errorMsg && (
            <div
              className="rounded-xl border p-3 text-xs space-y-1"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'rgba(239, 68, 68, 0.45)',
              }}
            >
              <p className="text-red-500 break-words">{errorMsg}</p>
              {(errorMsg.toLowerCase().includes('manager') ||
                errorMsg.toLowerCase().includes('not installed') ||
                errorMsg.toLowerCase().includes('not found')) && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    setScreen('ocr-models');
                  }}
                  className="font-medium underline cursor-pointer"
                  style={{ color: 'var(--accent)' }}
                >
                  Open OCR Model Manager →
                </button>
              )}
            </div>
          )}

          {/* Extracted Text Preview */}
          {extractedText && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
                  Extracted Book Text
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyText()}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-medium cursor-pointer hover:opacity-85"
                  style={{
                    backgroundColor: 'var(--bg-paper)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-ink)',
                  }}
                >
                  {copied ? <Check size={11} className="text-emerald-500" /> : <Copy size={11} />}
                  <span>{copied ? 'Copied' : 'Copy All'}</span>
                </button>
              </div>
              <textarea
                value={extractedText}
                readOnly
                rows={6}
                className="w-full px-3 py-2 rounded-xl border text-xs leading-relaxed resize-none focus:outline-none"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-ink)',
                }}
              />
            </div>
          )}
        </div>

        <div
          className="px-4 sm:px-5 py-3.5 border-t flex items-center justify-end gap-2 shrink-0"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="px-3.5 py-2 rounded-lg border text-xs font-medium cursor-pointer disabled:opacity-40"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            Close
          </button>
          {running ? (
            <button
              type="button"
              onClick={handleStop}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border text-xs font-medium cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'rgba(239, 68, 68, 0.5)',
                color: '#ef4444',
              }}
            >
              <Square size={12} fill="currentColor" />
              <span>Stop Scan</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStartScan()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border text-xs font-medium cursor-pointer hover:opacity-90"
              style={{
                backgroundColor: 'var(--accent)',
                borderColor: 'var(--accent)',
                color: '#ffffff',
              }}
            >
              <FileSearch size={14} />
              <span>Start Book OCR</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
