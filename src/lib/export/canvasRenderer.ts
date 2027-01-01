import type { DocumentSidecar, PageEntry } from '@/types/folio';
import { pdfEngine } from '@/lib/pdfEngine';
import { renderStrokeSvgPath } from '@/components/InkCanvas';
import { resolveExportFontFamily } from '@/lib/textFonts';
import {
  formatPageNumberLabel,
  interpolateMarkTokens,
  type PdfExportOptions,
} from '@/lib/export/types';
import {
  computeTargetDimensions,
  getRasterScaleForQuality,
  loadImageWithTimeout,
  releaseCanvas,
  resolvePaperLookColors,
} from '@/lib/export/helpers';

export async function renderEntryToCanvas(
  docHash: string,
  entry: PageEntry,
  visualNum: number,
  totalOutPages: number,
  sidecar: DocumentSidecar,
  options: PdfExportOptions,
  scaleOverride?: number,
  scratchPdfCanvas?: HTMLCanvasElement,
  targetOutCanvas?: HTMLCanvasElement
): Promise<HTMLCanvasElement> {
  if (typeof document === 'undefined') {
    throw new Error('PNG export requires a browser canvas environment.');
  }

  const paperColors = resolvePaperLookColors(options.paperLook, options.preferences);
  const scale = scaleOverride ?? getRasterScaleForQuality(options.quality);

  let baseW = 612;
  let baseH = 792;
  let pdfCanvas: HTMLCanvasElement | null = null;
  const ownsPdfCanvas = !scratchPdfCanvas;

  if (entry.kind === 'pdf' && entry.pdfPageIndex !== undefined) {
    const pageNum1 = entry.pdfPageIndex + 1;
    const rot = entry.rotation || 0;
    const meta = await pdfEngine.getPageMeta(docHash, pageNum1);
    const rotated = Math.abs(rot % 180) === 90;
    baseW = rotated ? meta.heightPt : meta.widthPt;
    baseH = rotated ? meta.widthPt : meta.heightPt;

    const { outW, outH } = computeTargetDimensions(
      baseW,
      baseH,
      options.pageSize,
      options.orientation
    );
    const fitScale = Math.min(outW / Math.max(1, baseW), outH / Math.max(1, baseH));
    const renderWidthPx = Math.max(16, Math.round(baseW * fitScale * scale));

    pdfCanvas = scratchPdfCanvas ?? document.createElement('canvas');
    // isBackgroundNeighbor=true fixes effective DPR to 1 so renderWidthPx matches exact export pixels
    await pdfEngine.renderPageToCanvas(
      docHash,
      pageNum1,
      pdfCanvas,
      renderWidthPx,
      rot,
      16_000_000,
      { isBackgroundNeighbor: true }
    );
    baseW = outW;
    baseH = outH;
  } else {
    const rawW = 612;
    const rawH = Math.round(rawW / (entry.insertedPage?.aspectRatio || 0.772));
    const dims = computeTargetDimensions(rawW, rawH, options.pageSize, options.orientation);
    baseW = dims.outW;
    baseH = dims.outH;
  }

  const outCanvas = targetOutCanvas ?? document.createElement('canvas');
  const outW = Math.max(1, Math.round(baseW * scale));
  const outH = Math.max(1, Math.round(baseH * scale));
  if (outCanvas.width !== outW || outCanvas.height !== outH) {
    outCanvas.width = outW;
    outCanvas.height = outH;
  }
  const ctx = outCanvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = paperColors.bgHex;
  ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);

  if (pdfCanvas) {
    const dx = Math.round((outCanvas.width - pdfCanvas.width) / 2);
    const dy = Math.round((outCanvas.height - pdfCanvas.height) / 2);
    ctx.save();
    if (paperColors.canvasFilter && paperColors.canvasFilter !== 'none') {
      ctx.filter = paperColors.canvasFilter;
    }
    ctx.drawImage(pdfCanvas, dx, dy);
    ctx.restore();
    if (ownsPdfCanvas) {
      releaseCanvas(pdfCanvas);
    }
    pdfCanvas = null;
    if (options.paperLook === 'warm-cream') {
      ctx.save();
      ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = 'rgba(246, 241, 227, 0.35)';
      ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);
      ctx.restore();
    }
  } else {
    const tpl = entry.insertedPage?.template ?? 'dot';
    ctx.fillStyle = paperColors.ruleHex;
    ctx.strokeStyle = paperColors.ruleHex;
    if (tpl === 'dot') {
      const step = 18 * scale;
      for (let x = step; x < outCanvas.width; x += step) {
        for (let y = step; y < outCanvas.height; y += step) {
          ctx.beginPath();
          ctx.arc(x, y, 0.9 * scale, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else if (tpl === 'grid') {
      const step = 20 * scale;
      ctx.lineWidth = Math.max(1, 0.5 * scale);
      for (let x = step; x < outCanvas.width; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, outCanvas.height);
        ctx.stroke();
      }
      for (let y = step; y < outCanvas.height; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(outCanvas.width, y);
        ctx.stroke();
      }
    } else if (tpl === 'ruled') {
      ctx.strokeStyle = paperColors.accentRuleHex;
      ctx.lineWidth = Math.max(1, 0.8 * scale);
      ctx.beginPath();
      ctx.moveTo(48 * scale, 0);
      ctx.lineTo(48 * scale, outCanvas.height);
      ctx.stroke();
      ctx.strokeStyle = paperColors.ruleHex;
      ctx.lineWidth = Math.max(1, 0.5 * scale);
      for (let y = 48 * scale; y < outCanvas.height - 32 * scale; y += 22 * scale) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(outCanvas.width, y);
        ctx.stroke();
      }
    }
  }

  const pageId = entry.key;
  const w = outCanvas.width;
  const h = outCanvas.height;
  const layers = options.layers;
  const exportDateStr = new Date().toISOString().slice(0, 10);

  if (layers.whiteouts) {
    for (const wo of sidecar.whiteouts) {
      if (wo.pageId !== pageId) continue;
      ctx.fillStyle = wo.color;
      ctx.fillRect(wo.x * w, wo.y * h, wo.width * w, wo.height * h);
    }
  }

  if (layers.highlights) {
    for (const hi of sidecar.highlights) {
      if (hi.pageId !== pageId) continue;
      ctx.save();
      ctx.globalAlpha = 0.34;
      ctx.fillStyle = hi.color === 'coral' ? '#E07A5F' : '#F3C86A';
      for (const r of hi.rects) {
        ctx.fillRect(r.x * w, r.y * h, r.width * w, r.height * h);
      }
      ctx.restore();
    }
  }

  if (layers.images) {
    for (const im of sidecar.images) {
      if (im.pageId !== pageId) continue;
      try {
        const img = await loadImageWithTimeout(im.dataUrl);
        ctx.drawImage(img, im.x * w, im.y * h, im.width * w, im.height * h);
      } catch {
        // skip
      }
    }
  }

  if (layers.strokes) {
    for (const st of sidecar.strokes) {
      if (st.pageId !== pageId) continue;
      const pathStr = renderStrokeSvgPath(st, w, h, 65);
      if (!pathStr) continue;
      ctx.save();
      ctx.globalAlpha = st.opacity;
      if (st.multiply) ctx.globalCompositeOperation = 'multiply';
      ctx.fillStyle = st.color;
      ctx.fill(new Path2D(pathStr));
      ctx.restore();
    }
  }

  if (layers.stamps) {
    for (const st of sidecar.stamps) {
      if (st.pageId !== pageId) continue;
      const cx = st.x * w;
      const cy = st.y * h;
      const sz = Math.max(14 * scale, st.size * w);
      ctx.save();
      ctx.strokeStyle = st.color;
      ctx.fillStyle = st.color;
      ctx.lineWidth = Math.max(1.5, 2.2 * scale);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (st.kind === 'check') {
        ctx.beginPath();
        ctx.moveTo(cx - sz * 0.4, cy);
        ctx.lineTo(cx - sz * 0.1, cy + sz * 0.32);
        ctx.lineTo(cx + sz * 0.45, cy - sz * 0.38);
        ctx.stroke();
      } else if (st.kind === 'cross') {
        ctx.beginPath();
        ctx.moveTo(cx - sz * 0.35, cy - sz * 0.35);
        ctx.lineTo(cx + sz * 0.35, cy + sz * 0.35);
        ctx.moveTo(cx - sz * 0.35, cy + sz * 0.35);
        ctx.lineTo(cx + sz * 0.35, cy - sz * 0.35);
        ctx.stroke();
      } else if (st.kind === 'circle') {
        ctx.beginPath();
        ctx.arc(cx, cy, sz * 0.45, 0, Math.PI * 2);
        ctx.stroke();
      } else if (st.kind === 'box') {
        ctx.strokeRect(cx - sz * 0.45, cy - sz * 0.45, sz * 0.9, sz * 0.9);
      } else if (st.kind === 'date') {
        ctx.font = `${10 * scale}px monospace`;
        ctx.fillText(st.label ?? exportDateStr, cx - sz, cy);
      }
      ctx.restore();
    }
  }

  if (layers.textBoxes) {
    for (const tb of sidecar.textBoxes) {
      if (tb.pageId !== pageId || !tb.text.trim()) continue;
      const fontFamily = resolveExportFontFamily(tb.font);
      const px = tb.fontSizePt * scale;
      ctx.save();
      ctx.fillStyle = tb.color;
      ctx.font = `${px}px ${fontFamily}`;
      ctx.textBaseline = 'top';
      tb.text.split(/\r?\n/).forEach((line, idx) => {
        ctx.fillText(line, tb.x * w, tb.y * h + idx * px * 1.32, Math.max(80, tb.width * w));
      });
      ctx.restore();
    }
  }

  if (layers.mathNodes) {
    for (const mn of sidecar.mathNodes) {
      if (mn.pageId !== pageId) continue;
      ctx.save();
      ctx.fillStyle = mn.color;
      ctx.font = `${mn.fontSizePt * scale}px 'JetBrains Mono', monospace`;
      ctx.textBaseline = 'top';
      ctx.fillText(mn.latex, mn.x * w, mn.y * h);
      ctx.restore();
    }
  }

  if (layers.noteBoxes) {
    for (const nb of sidecar.noteBoxes) {
      if (nb.pageId !== pageId || !nb.content.trim()) continue;
      ctx.save();
      ctx.fillStyle = '#1E1D1A';
      ctx.font = `${11 * scale}px sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillText(nb.content, nb.x * w, nb.y * h, Math.max(80, nb.width * w));
      ctx.restore();
    }
  }

  if (options.watermark.enabled && options.watermark.text.trim()) {
    ctx.save();
    ctx.globalAlpha = options.watermark.opacity;
    ctx.fillStyle = options.watermark.color;
    const wmPx = options.watermark.fontSizePt * scale;
    ctx.font = `bold ${wmPx}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (options.watermark.position === 'diagonal') {
      ctx.translate(w / 2, h / 2);
      ctx.rotate(-Math.PI / 4);
      ctx.fillText(options.watermark.text.trim(), 0, 0);
    } else if (options.watermark.position === 'top-right') {
      ctx.textAlign = 'right';
      ctx.fillText(options.watermark.text.trim(), w - 24 * scale, 28 * scale);
    } else {
      ctx.fillText(options.watermark.text.trim(), w / 2, h - 24 * scale);
    }
    ctx.restore();
  }

  if (options.headerFooter.enabled) {
    const tokenCtx = {
      title: options.metadata.title || options.meta?.title || 'Document',
      date: exportDateStr,
      page: options.pageNumbers.startNumber - 1 + visualNum,
      total: options.pageNumbers.startNumber - 1 + totalOutPages,
    };
    ctx.save();
    ctx.fillStyle = '#6B665D';
    ctx.font = `${9 * scale}px sans-serif`;
    const margin = 28 * scale;
    const drawPngSlot = (raw: string, align: CanvasTextAlign, x: number, y: number) => {
      const val = interpolateMarkTokens(raw, tokenCtx).trim();
      if (!val) return;
      ctx.textAlign = align;
      ctx.fillText(val, x, y);
    };
    drawPngSlot(options.headerFooter.headerLeft, 'left', margin, 18 * scale);
    drawPngSlot(options.headerFooter.headerCenter, 'center', w / 2, 18 * scale);
    drawPngSlot(options.headerFooter.headerRight, 'right', w - margin, 18 * scale);
    drawPngSlot(options.headerFooter.footerLeft, 'left', margin, h - 14 * scale);
    drawPngSlot(options.headerFooter.footerCenter, 'center', w / 2, h - 14 * scale);
    drawPngSlot(options.headerFooter.footerRight, 'right', w - margin, h - 14 * scale);
    ctx.restore();
  }

  if (options.pageNumbers.enabled) {
    const label = formatPageNumberLabel(options.pageNumbers, visualNum, totalOutPages);
    ctx.save();
    ctx.fillStyle = '#59554D';
    ctx.font = `${10 * scale}px sans-serif`;
    const pos = options.pageNumbers.position;
    ctx.textAlign =
      pos === 'bottom-left' ? 'left' : pos === 'bottom-center' ? 'center' : 'right';
    const x =
      pos === 'bottom-left' ? 28 * scale : pos === 'bottom-center' ? w / 2 : w - 28 * scale;
    const y = pos === 'top-right' ? 22 * scale : h - 18 * scale;
    ctx.fillText(label, x, y);
    ctx.restore();
  }

  return outCanvas;
}

export async function renderEntryToPngBytes(
  docHash: string,
  entry: PageEntry,
  visualNum: number,
  totalOutPages: number,
  sidecar: DocumentSidecar,
  options: PdfExportOptions,
  scratchPdfCanvas?: HTMLCanvasElement,
  targetOutCanvas?: HTMLCanvasElement
): Promise<Uint8Array> {
  const outCanvas = await renderEntryToCanvas(
    docHash,
    entry,
    visualNum,
    totalOutPages,
    sidecar,
    options,
    undefined,
    scratchPdfCanvas,
    targetOutCanvas
  );
  try {
    const blob = await new Promise<Blob | null>((resolve) =>
      outCanvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) throw new Error('Failed to encode PNG image');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    if (!targetOutCanvas) {
      releaseCanvas(outCanvas);
    }
  }
}
