import type { MathNodeItem, SelectedElement } from '@/types/folio';
import {
  prepareMixTexImagePayload,
  preparePageTextImagePayload,
  recognizeFormulaLatex,
  recognizePageText,
} from '@/lib/ocrModels';
import { useFolioStore } from '@/store/useFolioStore';

export type OcrScanBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

function cropCanvasRegion(
  canvas: HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number
): HTMLCanvasElement | null {
  const sx = Math.max(0, Math.round(x * canvas.width));
  const sy = Math.max(0, Math.round(y * canvas.height));
  const sw = Math.max(20, Math.min(canvas.width - sx, Math.round(w * canvas.width)));
  const sh = Math.max(20, Math.min(canvas.height - sy, Math.round(h * canvas.height)));
  const crop = document.createElement('canvas');
  crop.width = sw;
  crop.height = sh;
  const cctx = crop.getContext('2d');
  if (!cctx) return null;
  cctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return crop;
}

export function runOcrMathCrop(args: {
  canvas: HTMLCanvasElement | null;
  docHash: string;
  pageId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  setOcrScanningBox: (box: OcrScanBox | null) => void;
  addMathNode: (docHash: string, item: MathNodeItem) => void;
  setSelectedElement: (el: SelectedElement | null) => void;
  setEditingMathId: (id: string | null) => void;
  showToast: (message: string) => void;
}): void {
  const {
    canvas,
    docHash,
    pageId,
    x,
    y,
    w,
    h,
    setOcrScanningBox,
    addMathNode,
    setSelectedElement,
    setEditingMathId,
    showToast,
  } = args;

  if (w <= 0.02 || h <= 0.015) {
    showToast('Drag a larger box around the formula');
    return;
  }
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    showToast('Switch to a rendered PDF page to scan a formula');
    return;
  }
  const crop = cropCanvasRegion(canvas, x, y, w, h);
  if (!crop) return;

  try {
    let prepared;
    try {
      prepared = prepareMixTexImagePayload(crop);
    } finally {
      crop.width = 0;
      crop.height = 0;
    }
    setOcrScanningBox({ x, y, width: w, height: h });
    const currentColors = useFolioStore.getState();
    const prefs = currentColors.preferences;
    const inkColor = currentColors.getActiveInkColor('pen');
    void recognizeFormulaLatex({
      prepared,
      modelId: prefs.activeOcrModelId ?? 'mixtex-onnx',
      customModelDir: prefs.ocrCustomModelPath,
      customRuntimePath: prefs.ocrCustomRuntimePath,
      endpointUrl: prefs.ocrLocalEndpointUrl,
      maxTokens: prefs.ocrMaxTokens,
    })
      .then((res) => {
        const id = `math-${Date.now()}`;
        addMathNode(docHash, {
          id,
          pageId,
          x: Math.min(0.8, x),
          y: Math.min(0.88, y),
          latex: res.latex,
          fontSizePt: 16,
          color: inkColor,
          createdAt: Date.now(),
        });
        setSelectedElement({ kind: 'math', id, pageId });
        setEditingMathId(id);
        if (typeof navigator !== 'undefined' && navigator.clipboard) {
          void navigator.clipboard.writeText(res.latex).catch(() => {});
        }
        showToast(`Formula scanned (${res.elapsedMs}ms) — LaTeX copied`);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(msg || 'Formula OCR failed');
      })
      .finally(() => {
        setOcrScanningBox(null);
      });
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Unable to prepare formula crop');
  }
}

export function runOcrTextCrop(args: {
  canvas: HTMLCanvasElement | null;
  x: number;
  y: number;
  w: number;
  h: number;
  setOcrScanningBox: (box: OcrScanBox | null) => void;
  showToast: (message: string) => void;
}): void {
  const { canvas, x, y, w, h, setOcrScanningBox, showToast } = args;

  if (w <= 0.02 || h <= 0.015) {
    showToast('Drag a larger box over the text region');
    return;
  }
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    showToast('Switch to a rendered PDF page to scan text');
    return;
  }
  const crop = cropCanvasRegion(canvas, x, y, w, h);
  if (!crop) return;

  try {
    let prepared;
    try {
      prepared = preparePageTextImagePayload(crop, 1280);
    } finally {
      crop.width = 0;
      crop.height = 0;
    }
    setOcrScanningBox({ x, y, width: w, height: h });
    const prefs = useFolioStore.getState().preferences;
    void recognizePageText({
      prepared,
      modelId: prefs.activeTextOcrModelId ?? 'ppocr-en-lite',
      customModelDir: prefs.ocrCustomModelPath,
      customRuntimePath: prefs.ocrCustomRuntimePath,
      endpointUrl: prefs.ocrLocalEndpointUrl,
    })
      .then((res) => {
        if (!res.plainText.trim()) {
          showToast('No recognizable text found in selection');
          return;
        }
        if (typeof navigator !== 'undefined' && navigator.clipboard) {
          void navigator.clipboard.writeText(res.plainText).catch(() => {});
        }
        showToast(`Extracted ${res.spans.length} lines (${res.elapsedMs}ms) — copied`);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(msg || 'Text OCR failed');
      })
      .finally(() => {
        setOcrScanningBox(null);
      });
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Unable to prepare text crop');
  }
}
