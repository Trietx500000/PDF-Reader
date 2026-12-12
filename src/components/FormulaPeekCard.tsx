import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  GripHorizontal,
  Loader2,
  Pin,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import type { FormulaPeekItem } from '@/types/folio';
import { prepareMixTexFromUrl, recognizeFormulaLatex } from '@/lib/ocrModels';
import { renderLatexOnly } from '@/lib/mathRender';
import { useFolioStore } from '@/store/useFolioStore';

interface FormulaPeekCardProps {
  docHash: string;
  peek: FormulaPeekItem;
}

export const FormulaPeekCard: React.FC<FormulaPeekCardProps> = ({ docHash, peek }) => {
  const updateFormulaPeek = useFolioStore((s) => s.updateFormulaPeek);
  const removeFormulaPeek = useFolioStore((s) => s.removeFormulaPeek);
  const preferences = useFolioStore((s) => s.preferences);
  const sidecars = useFolioStore((s) => s.sidecars);
  const addMathNode = useFolioStore((s) => s.addMathNode);
  const setSelectedElement = useFolioStore((s) => s.setSelectedElement);
  const setScreen = useFolioStore((s) => s.setScreen);
  const showToast = useFolioStore((s) => s.showToast);

  const [scanning, setScanning] = useState(false);
  const [ocrLatex, setOcrLatex] = useState<string | null>(null);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const updateRef = useRef(updateFormulaPeek);
  updateRef.current = updateFormulaPeek;

  useEffect(() => () => cleanupDragRef.current?.(), []);

  const maxVisibleWidth =
    typeof window !== 'undefined' ? Math.min(peek.widthPx, Math.max(220, window.innerWidth - 16)) : peek.widthPx;
  const clampedLeft =
    typeof window !== 'undefined'
      ? Math.max(8, Math.min(peek.xPx, Math.max(8, window.innerWidth - maxVisibleWidth - 8)))
      : peek.xPx;
  const clampedTop =
    typeof window !== 'undefined'
      ? Math.max(48, Math.min(peek.yPx, Math.max(48, window.innerHeight - 44)))
      : peek.yPx;

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    e.stopPropagation();
    cleanupDragRef.current?.();
    const captureTarget = e.currentTarget;
    const pointerId = e.pointerId;
    dragRef.current = {
      sx: e.clientX,
      sy: e.clientY,
      ox: clampedLeft,
      oy: clampedTop,
    };

    const onWindowMove = (ev: PointerEvent) => {
      if (!dragRef.current) return;
      const maxX = Math.max(8, window.innerWidth - 60);
      const maxY = Math.max(48, window.innerHeight - 44);
      updateRef.current(docHash, peek.id, {
        xPx: Math.max(8, Math.min(maxX, dragRef.current.ox + (ev.clientX - dragRef.current.sx))),
        yPx: Math.max(48, Math.min(maxY, dragRef.current.oy + (ev.clientY - dragRef.current.sy))),
      });
    };

    const stopDrag = () => {
      dragRef.current = null;
      try {
        if (captureTarget.hasPointerCapture?.(pointerId)) {
          captureTarget.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if capture already released
      }
      window.removeEventListener('pointermove', onWindowMove);
      window.removeEventListener('pointerup', stopDrag);
      window.removeEventListener('pointercancel', stopDrag);
      cleanupDragRef.current = null;
    };

    cleanupDragRef.current = stopDrag;
    window.addEventListener('pointermove', onWindowMove);
    window.addEventListener('pointerup', stopDrag);
    window.addEventListener('pointercancel', stopDrag);
  };

  const handleExtractLatex = async () => {
    if (scanning) return;
    if (peek.collapsed) {
      updateFormulaPeek(docHash, peek.id, { collapsed: false });
    }
    setScanning(true);
    setOcrError(null);
    setCopied(false);
    try {
      const prepared = await prepareMixTexFromUrl(peek.dataUrl);
      const res = await recognizeFormulaLatex({
        prepared,
        modelId: preferences.activeOcrModelId ?? 'mixtex-onnx',
        customModelDir: preferences.ocrCustomModelPath,
        customRuntimePath: preferences.ocrCustomRuntimePath,
        endpointUrl: preferences.ocrLocalEndpointUrl,
        maxTokens: preferences.ocrMaxTokens,
      });
      setOcrLatex(res.latex);
      showToast(`LaTeX extracted (${res.elapsedMs}ms)`);
    } catch (err) {
      setOcrError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const handleCopyLatex = async () => {
    if (!ocrLatex) return;
    try {
      await navigator.clipboard.writeText(ocrLatex);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      showToast('Clipboard access unavailable');
    }
  };

  const handleInsertMathNote = () => {
    if (!ocrLatex) return;
    const activeSidecar = sidecars[docHash];
    const pageOrder = activeSidecar?.pageOrder ?? [];
    const currentPage = Math.max(1, activeSidecar?.currentPage ?? 1);
    const targetEntry =
      pageOrder[currentPage - 1] ??
      pageOrder.find((p) => p.pdfPageIndex === peek.sourcePageIndex) ??
      pageOrder[0];
    if (!targetEntry) {
      showToast('No target page available in this document');
      return;
    }
    const id = `math-${Date.now()}`;
    const inkColor = useFolioStore.getState().getActiveInkColor('pen');
    addMathNode(docHash, {
      id,
      pageId: targetEntry.key,
      x: 0.14,
      y: 0.18,
      latex: ocrLatex,
      fontSizePt: 16,
      color: inkColor,
      createdAt: Date.now(),
    });
    setSelectedElement({ kind: 'math', id, pageId: targetEntry.key });
    showToast(`Inserted math note onto page ${currentPage}`);
  };

  return (
    <div
      data-canvas-element="peek"
      className="fixed z-40 border folio-tray-shadow folio-radius-ui overflow-hidden select-none"
      style={{
        left: clampedLeft,
        top: clampedTop,
        width: maxVisibleWidth,
        backgroundColor: 'color-mix(in srgb, var(--bg-surface) 94%, transparent)',
        borderColor: 'var(--border-subtle)',
        color: 'var(--text-ink)',
        backdropFilter: 'blur(6px)',
      }}
    >
      <div
        onPointerDown={startDrag}
        className="px-2.5 py-1.5 flex items-center justify-between gap-2 border-b cursor-grab active:cursor-grabbing"
        style={{ borderColor: 'var(--divider-hairline)', touchAction: 'none' }}
      >
        <div className="flex items-center gap-1.5 text-[11px] font-medium truncate">
          <Pin size={11} style={{ color: 'var(--accent)' }} />
          <GripHorizontal size={12} className="opacity-45" />
          <span className="truncate">{peek.title}</span>
        </div>

        <div
          className="flex items-center gap-1 shrink-0"
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            disabled={scanning}
            onClick={() => void handleExtractLatex()}
            className="h-6 px-1.5 flex items-center gap-1 text-[10px] font-medium folio-radius-ui cursor-pointer hover:bg-black/5 transition-colors disabled:opacity-50"
            style={{ color: 'var(--accent)', touchAction: 'manipulation' }}
            aria-label="Extract LaTeX with OCR"
            title="Extract LaTeX with MixTeX OCR"
          >
            {scanning ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
            <span>LaTeX</span>
          </button>
          <button
            type="button"
            onClick={() => updateFormulaPeek(docHash, peek.id, { collapsed: !peek.collapsed })}
            className="w-6 h-6 flex items-center justify-center folio-radius-ui cursor-pointer hover:bg-black/5 transition-colors"
            style={{ color: 'var(--text-muted)', touchAction: 'manipulation' }}
            aria-label={peek.collapsed ? 'Expand Formula Peek' : 'Collapse Formula Peek'}
            title={peek.collapsed ? 'Expand' : 'Collapse'}
          >
            {peek.collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          </button>
          <button
            type="button"
            onClick={() => removeFormulaPeek(docHash, peek.id)}
            className="w-6 h-6 flex items-center justify-center folio-radius-ui cursor-pointer hover:bg-black/5 transition-colors"
            style={{ color: 'var(--text-muted)', touchAction: 'manipulation' }}
            aria-label="Remove Formula Peek"
            title="Remove Formula Peek"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {!peek.collapsed && (
        <div className="divide-y" style={{ borderColor: 'var(--divider-hairline)' }}>
          <div className="p-2 bg-white/80 max-h-[190px] overflow-auto">
            <img
              src={peek.dataUrl}
              alt={peek.title}
              className="w-full h-auto object-contain folio-radius-paper"
              draggable={false}
            />
          </div>

          {(ocrLatex !== null || ocrError) && (
            <div
              className="p-2 space-y-1.5 text-xs"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--divider-hairline)',
              }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              {ocrError ? (
                <div className="space-y-1">
                  <p className="text-[11px] text-red-500 break-words">{ocrError}</p>
                  {(ocrError.toLowerCase().includes('manager') ||
                    ocrError.toLowerCase().includes('not installed') ||
                    ocrError.toLowerCase().includes('not found')) && (
                    <button
                      type="button"
                      onClick={() => setScreen('ocr-models')}
                      className="text-[11px] font-medium underline cursor-pointer"
                      style={{ color: 'var(--accent)' }}
                    >
                      Open OCR Model Manager →
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div
                    className="px-2 py-1.5 rounded border overflow-x-auto"
                    style={{
                      backgroundColor: 'var(--bg-paper)',
                      borderColor: 'var(--border-subtle)',
                    }}
                    dangerouslySetInnerHTML={{
                      __html: renderLatexOnly(ocrLatex ?? ''),
                    }}
                  />
                  <textarea
                    value={ocrLatex ?? ''}
                    onChange={(e) => setOcrLatex(e.target.value)}
                    rows={2}
                    className="w-full px-2 py-1 rounded border font-mono text-[11px] resize-none focus:outline-none"
                    style={{
                      backgroundColor: 'var(--bg-paper)',
                      borderColor: 'var(--border-subtle)',
                      color: 'var(--text-ink)',
                    }}
                    aria-label="Recognized LaTeX formula"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleCopyLatex()}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-medium cursor-pointer hover:opacity-85"
                      style={{
                        backgroundColor: 'var(--bg-paper)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-ink)',
                      }}
                    >
                      {copied ? <Check size={11} className="text-emerald-500" /> : <Copy size={11} />}
                      <span>{copied ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleInsertMathNote}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-medium cursor-pointer hover:opacity-90"
                      style={{
                        backgroundColor: 'var(--accent)',
                        borderColor: 'var(--accent)',
                        color: '#ffffff',
                      }}
                    >
                      <Plus size={11} />
                      <span>Insert Note</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
