import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  Copy,
  Download,
  ImagePlus,
  Loader2,
  Pin,
  RotateCcw,
  ScanText,
  Sparkles,
  X,
} from 'lucide-react';
import { useFolioStore } from '@/store/useFolioStore';
import {
  buildScreenshotFileName,
  capturePageRegionScreenshot,
  copyPngBlobToClipboard,
  saveScreenshotFile,
  type CaptureScreenshotResult,
} from '@/lib/pdfScreenshot';
import {
  prepareMixTexFromUrl,
  preparePageTextImagePayload,
  recognizeFormulaLatex,
  recognizePageText,
} from '@/lib/ocrModels';

type ScreenshotDraft = NonNullable<ReturnType<typeof useFolioStore.getState>['screenshotDraft']>;

export const ScreenshotModal: React.FC = () => {
  const draft = useFolioStore((s) => s.screenshotDraft);
  const [includeAnnotations, setIncludeAnnotations] = useState(true);
  const [matchPaperLook, setMatchPaperLook] = useState(false);
  const [resolutionScale, setResolutionScale] = useState<2 | 3>(2);

  if (!draft) return null;

  return (
    <ScreenshotModalInner
      draft={draft}
      includeAnnotations={includeAnnotations}
      setIncludeAnnotations={setIncludeAnnotations}
      matchPaperLook={matchPaperLook}
      setMatchPaperLook={setMatchPaperLook}
      resolutionScale={resolutionScale}
      setResolutionScale={setResolutionScale}
    />
  );
};

interface ScreenshotModalInnerProps {
  draft: ScreenshotDraft;
  includeAnnotations: boolean;
  setIncludeAnnotations: React.Dispatch<React.SetStateAction<boolean>>;
  matchPaperLook: boolean;
  setMatchPaperLook: React.Dispatch<React.SetStateAction<boolean>>;
  resolutionScale: 2 | 3;
  setResolutionScale: React.Dispatch<React.SetStateAction<2 | 3>>;
}

const ScreenshotModalInner: React.FC<ScreenshotModalInnerProps> = ({
  draft,
  includeAnnotations,
  setIncludeAnnotations,
  matchPaperLook,
  setMatchPaperLook,
  resolutionScale,
  setResolutionScale,
}) => {
  const setScreenshotDraft = useFolioStore((s) => s.setScreenshotDraft);
  const setScreenshotMode = useFolioStore((s) => s.setScreenshotMode);
  const sidecar = useFolioStore((s) => s.sidecars[draft.docHash]);
  const docTitle = useFolioStore(
    (s) => s.library.find((d) => d.docHash === draft.docHash)?.title || 'Document'
  );
  const preferences = useFolioStore((s) => s.preferences);
  const addFormulaPeek = useFolioStore((s) => s.addFormulaPeek);
  const addPastedImage = useFolioStore((s) => s.addPastedImage);
  const addMathNode = useFolioStore((s) => s.addMathNode);
  const setSelectedElement = useFolioStore((s) => s.setSelectedElement);
  const showToast = useFolioStore((s) => s.showToast);

  const [capture, setCapture] = useState<CaptureScreenshotResult | null>(null);
  const [rendering, setRendering] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [ocrBusy, setOcrBusy] = useState<'math' | 'text' | null>(null);

  const autoCopiedDraftKeyRef = useRef<string | null>(null);

  const draftKey = `${draft.docHash}:${draft.pageId}:${draft.rectNorm.x.toFixed(4)}:${draft.rectNorm.y.toFixed(4)}:${draft.rectNorm.width.toFixed(4)}:${draft.rectNorm.height.toFixed(4)}`;

  const releaseCaptureCanvas = (item: CaptureScreenshotResult | null) => {
    if (item?.canvas) {
      item.canvas.width = 0;
      item.canvas.height = 0;
    }
  };

  useEffect(() => {
    return () => {
      setCapture((prev) => {
        releaseCaptureCanvas(prev);
        return null;
      });
    };
  }, []);

  useEffect(() => {
    if (!sidecar) return;

    let cancelled = false;
    setRendering(true);
    setErrorMsg(null);
    setCopied(false);

    void capturePageRegionScreenshot({
      docHash: draft.docHash,
      entry: draft.entry,
      visualNum: draft.visualNum,
      totalPages: Math.max(1, sidecar.pageOrder?.length ?? 1),
      sidecar,
      preferences,
      rectNorm: draft.rectNorm,
      includeAnnotations,
      matchPaperLook,
      resolutionScale,
      format: 'png',
    })
      .then((res) => {
        if (cancelled) {
          releaseCaptureCanvas(res);
          return;
        }
        setCapture((prev) => {
          if (prev && prev !== res) releaseCaptureCanvas(prev);
          return res;
        });
        if (autoCopiedDraftKeyRef.current !== draftKey) {
          autoCopiedDraftKeyRef.current = draftKey;
          void copyPngBlobToClipboard(res.blob)
            .then(() => {
              if (!cancelled) {
                setCopied(true);
                showToast('Screenshot copied to clipboard');
              }
            })
            .catch(() => {
              // WebView blocked async auto-copy; Copy button remains clickable
            });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setRendering(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    draft,
    draftKey,
    sidecar,
    preferences,
    includeAnnotations,
    matchPaperLook,
    resolutionScale,
    showToast,
  ]);

  const handleCopy = async () => {
    if (!capture) return;
    try {
      await copyPngBlobToClipboard(capture.blob);
      setCopied(true);
      showToast('Screenshot copied to clipboard');
      window.setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Clipboard copy unavailable');
    }
  };

  const handleSave = async (format: 'png' | 'jpg') => {
    if (!sidecar) return;
    try {
      const target =
        format === 'png' && capture
          ? capture
          : await capturePageRegionScreenshot({
              docHash: draft.docHash,
              entry: draft.entry,
              visualNum: draft.visualNum,
              totalPages: Math.max(1, sidecar.pageOrder?.length ?? 1),
              sidecar,
              preferences,
              rectNorm: draft.rectNorm,
              includeAnnotations,
              matchPaperLook,
              resolutionScale,
              format,
            });
      const fileName = buildScreenshotFileName(docTitle, draft.visualNum, format);
      await saveScreenshotFile(target.bytes, fileName, format);
      showToast(`Saved ${fileName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : `Failed saving ${format.toUpperCase()}`);
    }
  };

  const handlePinPeek = () => {
    if (!capture) return;
    addFormulaPeek(draft.docHash, {
      id: `peek-${Date.now()}`,
      sourcePageIndex: draft.entry.pdfPageIndex ?? 0,
      title: `Snip · p.${draft.visualNum}`,
      dataUrl: capture.dataUrl,
      xPx: Math.max(24, window.innerWidth - 340),
      yPx: 76,
      widthPx: 300,
      heightPx: Math.min(240, Math.max(120, Math.round((300 * capture.height) / Math.max(1, capture.width)))),
      collapsed: false,
    });
    setScreenshotDraft(null);
    showToast('Pinned screenshot as Formula Peek');
  };

  const handlePasteOnPage = () => {
    if (!capture) return;
    const id = `img-${Date.now()}`;
    const widthNorm = Math.min(0.45, Math.max(0.18, draft.rectNorm.width));
    const aspect = capture.width / Math.max(1, capture.height);
    const heightNorm = Math.min(0.45, widthNorm / Math.max(0.25, aspect));
    addPastedImage(draft.docHash, {
      id,
      pageId: draft.pageId,
      x: Math.min(0.75, draft.rectNorm.x + 0.03),
      y: Math.min(0.75, draft.rectNorm.y + 0.03),
      width: widthNorm,
      height: heightNorm,
      dataUrl: capture.dataUrl,
      createdAt: Date.now(),
    });
    setSelectedElement({ kind: 'image', id, pageId: draft.pageId });
    setScreenshotDraft(null);
    showToast('Inserted screenshot onto page');
  };

  const handleScanMath = async () => {
    if (!capture || ocrBusy) return;
    setOcrBusy('math');
    try {
      const prepared = await prepareMixTexFromUrl(capture.dataUrl);
      const res = await recognizeFormulaLatex({
        prepared,
        modelId: preferences.activeOcrModelId ?? 'mixtex-onnx',
        customModelDir: preferences.ocrCustomModelPath,
        customRuntimePath: preferences.ocrCustomRuntimePath,
        endpointUrl: preferences.ocrLocalEndpointUrl,
        maxTokens: preferences.ocrMaxTokens,
      });
      const id = `math-${Date.now()}`;
      const inkColor = useFolioStore.getState().getActiveInkColor('pen');
      addMathNode(draft.docHash, {
        id,
        pageId: draft.pageId,
        x: Math.min(0.8, draft.rectNorm.x),
        y: Math.min(0.88, draft.rectNorm.y),
        latex: res.latex,
        fontSizePt: 16,
        color: inkColor,
        createdAt: Date.now(),
      });
      setSelectedElement({ kind: 'math', id, pageId: draft.pageId });
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        void navigator.clipboard.writeText(res.latex).catch(() => {});
      }
      setScreenshotDraft(null);
      showToast(`Formula scanned (${res.elapsedMs}ms) — LaTeX copied`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Math OCR failed');
    } finally {
      setOcrBusy(null);
    }
  };

  const handleScanText = async () => {
    if (!capture || ocrBusy) return;
    setOcrBusy('text');
    try {
      const prepared = preparePageTextImagePayload(capture.canvas, 1280);
      const res = await recognizePageText({
        prepared,
        modelId: preferences.activeTextOcrModelId ?? 'ppocr-en-lite',
        customModelDir: preferences.ocrCustomModelPath,
        customRuntimePath: preferences.ocrCustomRuntimePath,
        endpointUrl: preferences.ocrLocalEndpointUrl,
      });
      if (!res.plainText.trim()) {
        showToast('No recognizable text found in selection');
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(res.plainText);
      }
      showToast(`Extracted ${res.spans.length} lines — copied to clipboard`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Text OCR failed');
    } finally {
      setOcrBusy(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 folio-scrim"
      onClick={() => setScreenshotDraft(null)}
    >
      <div
        className="w-full max-w-2xl max-h-[90dvh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="px-4 sm:px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Camera size={17} style={{ color: 'var(--accent)' }} />
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-semibold truncate">
                Region Screenshot · Page {draft.visualNum}
              </h2>
              <p className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                {capture ? `${capture.width} × ${capture.height} px` : 'Rendering high-DPI crop…'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setScreenshotDraft(null);
                setScreenshotMode(true);
                showToast('Drag a box on any page to screenshot');
              }}
              className="px-2.5 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1 cursor-pointer hover:opacity-85"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-ink)',
              }}
            >
              <RotateCcw size={12} />
              <span>Retake</span>
            </button>
            <button
              type="button"
              onClick={() => setScreenshotDraft(null)}
              className="folio-hover w-7 h-7 flex items-center justify-center folio-radius-pill cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
              aria-label="Close Screenshot Preview"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Scrollable Preview & Options Body */}
        <div className="flex-1 min-h-0 overflow-y-auto">
        {/* Preview Canvas */}
        <div
          className="p-4 flex items-center justify-center min-h-[160px] max-h-[42dvh] overflow-auto"
          style={{ backgroundColor: 'var(--bg-desk)' }}
        >
          {rendering && !capture ? (
            <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
              <Loader2 size={16} className="animate-spin" />
              <span>Rendering crisp crop…</span>
            </div>
          ) : errorMsg ? (
            <p className="text-xs text-red-500">{errorMsg}</p>
          ) : capture ? (
            <img
              src={capture.dataUrl}
              alt="Screenshot preview"
              className="max-w-full max-h-[42vh] object-contain folio-radius-paper border shadow-md"
              style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-paper)' }}
            />
          ) : null}
        </div>

        {/* Options Row */}
        <div
          className="px-5 py-2.5 border-t border-b flex flex-wrap items-center gap-4 text-xs"
          style={{
            backgroundColor: 'var(--bg-paper)',
            borderColor: 'var(--border-subtle)',
          }}
        >
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeAnnotations}
              onChange={(e) => setIncludeAnnotations(e.target.checked)}
              className="accent-current"
            />
            <span>Include Annotations</span>
          </label>

          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={matchPaperLook}
              onChange={(e) => setMatchPaperLook(e.target.checked)}
              className="accent-current"
            />
            <span>Bake Paper Look</span>
          </label>

          <div className="inline-flex items-center gap-1.5 ml-auto">
            <span style={{ color: 'var(--text-muted)' }}>Resolution:</span>
            {([2, 3] as const).map((scale) => (
              <button
                key={scale}
                type="button"
                onClick={() => setResolutionScale(scale)}
                className="px-2 py-0.5 rounded border text-[11px] font-medium cursor-pointer"
                style={{
                  backgroundColor: resolutionScale === scale ? 'var(--accent)' : 'var(--bg-surface)',
                  borderColor: resolutionScale === scale ? 'var(--accent)' : 'var(--border-subtle)',
                  color: resolutionScale === scale ? 'var(--on-accent)' : 'var(--text-ink)',
                }}
              >
                {scale}x
              </button>
            ))}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="px-4 sm:px-5 py-3.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!capture || rendering}
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium border cursor-pointer disabled:opacity-50 hover:opacity-90"
            style={{
              backgroundColor: 'var(--accent)',
              borderColor: 'var(--accent)',
              color: 'var(--on-accent)',
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? 'Copied' : 'Copy Image'}</span>
          </button>

          <button
            type="button"
            disabled={!capture || rendering}
            onClick={() => void handleSave('png')}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            <Download size={14} />
            <span>Save PNG</span>
          </button>

          <button
            type="button"
            disabled={!capture || rendering}
            onClick={() => void handleSave('jpg')}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            <Download size={14} />
            <span>Save JPG</span>
          </button>

          <button
            type="button"
            disabled={!capture || rendering}
            onClick={handlePinPeek}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            <Pin size={14} />
            <span>Pin Peek</span>
          </button>

          <button
            type="button"
            disabled={!capture || rendering}
            onClick={handlePasteOnPage}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            <ImagePlus size={14} />
            <span>Paste on Page</span>
          </button>

          <button
            type="button"
            disabled={!capture || rendering || ocrBusy !== null}
            onClick={() => void handleScanMath()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            {ocrBusy === 'math' ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
            <span>Scan Math</span>
          </button>

          <button
            type="button"
            disabled={!capture || rendering || ocrBusy !== null}
            onClick={() => void handleScanText()}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border cursor-pointer disabled:opacity-50 hover:opacity-85"
            style={{
              backgroundColor: 'var(--bg-paper)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-ink)',
            }}
          >
            {ocrBusy === 'text' ? <Loader2 size={14} className="animate-spin" /> : <ScanText size={14} />}
            <span>Scan Text</span>
          </button>
        </div>
        </div>
      </div>
    </div>
  );
};
