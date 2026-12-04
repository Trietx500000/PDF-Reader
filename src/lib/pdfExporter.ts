import { PDFDocument, type PDFFont, StandardFonts, degrees, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type {
  DocumentSidecar,
  InkStroke,
  PageEntry,
  PaperTemplateId,
  TextFontChoice,
} from '@/types/folio';
import { loadDocumentBinary } from '@/lib/storage';
import { saveExportedPdf } from '@/lib/fileBridge';
import { renderStrokeSvgPath } from '@/components/InkCanvas';
import { renderLatexOnly, renderMarkdownWithKatex } from '@/lib/mathRender';
import { resolveExportFontFamily, shouldRasterizeStyledFont } from '@/lib/textFonts';

function hexToRgb01(hex: string): { r: number; g: number; b: number } {
  const clean = typeof hex === 'string' ? hex.replace('#', '').trim() : '';
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16) / 255;
    const g = parseInt(clean[1] + clean[1], 16) / 255;
    const b = parseInt(clean[2] + clean[2], 16) / 255;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return { r, g, b };
    }
  }
  if (clean.length >= 6 && /^[0-9a-fA-F]{6}/.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return { r, g, b };
    }
  }
  return { r: 0.12, g: 0.11, b: 0.1 };
}

function safeFinite(val: number, fallback: number, min = -10_000, max = 10_000): number {
  return Number.isFinite(val) ? Math.max(min, Math.min(max, val)) : fallback;
}

function stripNonWinAnsi(text: string): string {
  return text.replace(/[^\x20-\x7E\xA0-\xFF\n\r\t]/g, '?');
}

async function rasterizePlainTextToPng(
  text: string,
  color: string,
  fontSizePt: number,
  fontKind: TextFontChoice,
  maxWidthPt: number
): Promise<{ png: Uint8Array; widthPt: number; heightPt: number } | null> {
  if (typeof document === 'undefined') return null;
  try {
    const widthPx = Math.max(80, Math.round(maxWidthPt));
    const fontFamily = resolveExportFontFamily(fontKind);
    await document.fonts?.load?.(`${fontSizePt}px ${fontFamily}`).catch(() => {});
    const scale = 2;
    const lineHeight = Math.max(12, Math.round(fontSizePt * 1.32));

    const measureCanvas = document.createElement('canvas');
    const mctx = measureCanvas.getContext('2d');
    if (!mctx) return null;
    mctx.font = `${fontSizePt}px ${fontFamily}`;

    const wrappedLines: string[] = [];
    for (const paragraph of text.split(/\r?\n/)) {
      if (paragraph === '') {
        wrappedLines.push('');
        continue;
      }
      let current = '';
      for (const ch of Array.from(paragraph)) {
        const candidate = current + ch;
        if (current && mctx.measureText(candidate).width > widthPx - 8) {
          wrappedLines.push(current);
          current = ch;
        } else {
          current = candidate;
        }
      }
      if (current) wrappedLines.push(current);
    }

    const lines = wrappedLines.length > 0 ? wrappedLines : [''];
    const heightPx = Math.max(lineHeight + 8, lines.length * lineHeight + 8);

    const canvas = document.createElement('canvas');
    canvas.width = widthPx * scale;
    canvas.height = heightPx * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.scale(scale, scale);
    ctx.font = `${fontSizePt}px ${fontFamily}`;
    ctx.fillStyle = color;
    ctx.textBaseline = 'top';
    lines.forEach((line, idx) => {
      ctx.fillText(line, 0, 2 + idx * lineHeight);
    });

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) return null;
    return {
      png: new Uint8Array(await blob.arrayBuffer()),
      widthPt: widthPx,
      heightPt: heightPx,
    };
  } catch {
    return null;
  }
}

async function drawTextSafe(
  outDoc: PDFDocument,
  outPage: ReturnType<PDFDocument['addPage']>,
  text: string,
  opts: {
    x: number;
    topY: number;
    size: number;
    font: PDFFont;
    fontKind: TextFontChoice;
    colorHex: string;
    maxWidth: number;
    lineHeight: number;
  }
) {
  const normalizedText = text.replace(/\r\n/g, '\n');
  let canEncode = true;
  try {
    opts.font.encodeText(normalizedText.replace(/\n/g, ' '));
  } catch {
    canEncode = false;
  }

  const c = hexToRgb01(opts.colorHex);
  if (canEncode && !shouldRasterizeStyledFont(opts.fontKind)) {
    outPage.drawText(normalizedText, {
      x: opts.x,
      y: opts.topY - opts.size,
      size: opts.size,
      font: opts.font,
      color: rgb(c.r, c.g, c.b),
      maxWidth: opts.maxWidth,
      lineHeight: opts.lineHeight,
    });
    return;
  }

  // Non-WinAnsi Unicode or custom web fonts (handwriting, typewriter, EB Garamond, STIX): rasterize 2x PNG onto PDF
  const pngText = await rasterizePlainTextToPng(
    normalizedText,
    opts.colorHex,
    opts.size,
    opts.fontKind,
    opts.maxWidth
  );
  if (pngText) {
    try {
      const img = await outDoc.embedPng(pngText.png);
      outPage.drawImage(img, {
        x: opts.x,
        y: opts.topY - pngText.heightPt,
        width: pngText.widthPt,
        height: pngText.heightPt,
      });
      return;
    } catch {
      // fall through to sanitized text
    }
  }

  outPage.drawText(stripNonWinAnsi(normalizedText), {
    x: opts.x,
    y: opts.topY - opts.size,
    size: opts.size,
    font: opts.font,
    color: rgb(c.r, c.g, c.b),
    maxWidth: opts.maxWidth,
    lineHeight: opts.lineHeight,
  });
}

function drawTemplateOnPdfPage(
  page: ReturnType<PDFDocument['addPage']>,
  template: PaperTemplateId,
  width: number,
  height: number
) {
  page.drawRectangle({
    x: 0,
    y: 0,
    width,
    height,
    color: rgb(0.988, 0.984, 0.973),
  });

  const subtle = rgb(0.84, 0.82, 0.78);
  const redRule = rgb(0.82, 0.45, 0.38);

  if (template === 'dot') {
    const step = 18;
    for (let x = step; x < width; x += step) {
      for (let y = step; y < height; y += step) {
        page.drawCircle({ x, y, size: 0.75, color: subtle });
      }
    }
  } else if (template === 'grid') {
    const step = 20;
    for (let x = step; x < width; x += step) {
      page.drawLine({ start: { x, y: 0 }, end: { x, y: height }, thickness: 0.45, color: subtle });
    }
    for (let y = step; y < height; y += step) {
      page.drawLine({ start: { x: 0, y }, end: { x: width, y }, thickness: 0.45, color: subtle });
    }
  } else if (template === 'ruled') {
    page.drawLine({
      start: { x: 48, y: 0 },
      end: { x: 48, y: height },
      thickness: 0.7,
      color: redRule,
    });
    for (let y = height - 48; y > 32; y -= 22) {
      page.drawLine({ start: { x: 0, y }, end: { x: width, y }, thickness: 0.5, color: subtle });
    }
  } else if (template === 'cornell') {
    const cueX = width * 0.28;
    page.drawLine({
      start: { x: cueX, y: 84 },
      end: { x: cueX, y: height },
      thickness: 0.7,
      color: redRule,
    });
    page.drawLine({
      start: { x: 0, y: 84 },
      end: { x: width, y: 84 },
      thickness: 0.7,
      color: redRule,
    });
    for (let y = height - 42; y > 96; y -= 22) {
      page.drawLine({ start: { x: 0, y }, end: { x: width, y }, thickness: 0.45, color: subtle });
    }
  }
}

async function rasterizeStrokesPng(
  strokes: InkStroke[],
  pageW: number,
  pageH: number
): Promise<Uint8Array | null> {
  if (strokes.length === 0) return null;
  const scale = 2.2;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(pageW * scale));
  canvas.height = Math.max(1, Math.round(pageH * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  for (const st of strokes) {
    const pathStr = renderStrokeSvgPath(st, canvas.width, canvas.height, 65);
    if (!pathStr) continue;
    ctx.save();
    ctx.globalAlpha = st.opacity;
    if (st.multiply) ctx.globalCompositeOperation = 'multiply';
    ctx.fillStyle = st.color;
    const p2d = new Path2D(pathStr);
    ctx.fill(p2d);
    ctx.restore();
  }

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/png')
  );
  if (!blob) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

function loadImageWithTimeout(src: string, timeoutMs = 2500): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => {
      img.onload = null;
      img.onerror = null;
      reject(new Error('Image load timeout'));
    }, timeoutMs);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
    img.src = src;
  });
}

async function renderHtmlSnippetToPng(
  html: string,
  color: string,
  fontSizePt: number,
  maxWidthPx = 420
): Promise<{ png: Uint8Array; widthPx: number; heightPx: number } | null> {
  try {
    const svgWidth = maxWidthPx;
    const svgHeight = Math.max(56, Math.round(fontSizePt * 4.5));
    const xhtml = `<div xmlns="http://www.w3.org/1999/xhtml" style="font-family: 'Times New Roman', serif; font-size: ${fontSizePt}px; color: ${color}; line-height: 1.35; padding: 4px;">${html}</div>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${svgWidth}" height="${svgHeight}"><foreignObject width="100%" height="100%">${xhtml}</foreignObject></svg>`;
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

    const img = await loadImageWithTimeout(url);

    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = svgWidth * scale;
    canvas.height = svgHeight * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/png')
    );
    if (!blob) return null;
    return {
      png: new Uint8Array(await blob.arrayBuffer()),
      widthPx: svgWidth,
      heightPx: svgHeight,
    };
  } catch {
    return null;
  }
}

async function embedImageFromDataUrl(
  outDoc: PDFDocument,
  dataUrl: string
): Promise<Awaited<ReturnType<PDFDocument['embedPng']>> | null> {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  if (dataUrl.startsWith('data:image/png')) {
    const res = await fetch(dataUrl);
    const bytes = new Uint8Array(await res.arrayBuffer());
    return await outDoc.embedPng(bytes);
  }
  if (dataUrl.startsWith('data:image/jpeg') || dataUrl.startsWith('data:image/jpg')) {
    const res = await fetch(dataUrl);
    const bytes = new Uint8Array(await res.arrayBuffer());
    return await outDoc.embedJpg(bytes);
  }
  // Transcode WebP / SVG / GIF / other browser-decodable image formats to PNG
  if (typeof document === 'undefined') return null;
  const img = await loadImageWithTimeout(dataUrl);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, img.naturalWidth || img.width || 128);
  canvas.height = Math.max(1, img.naturalHeight || img.height || 128);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/png')
  );
  if (!blob) return null;
  const pngBytes = new Uint8Array(await blob.arrayBuffer());
  return await outDoc.embedPng(pngBytes);
}

export async function buildFlattenedPdfBytes(
  docHash: string,
  pageEntries: PageEntry[],
  sidecar: DocumentSidecar
): Promise<Uint8Array> {
  if (!pageEntries || pageEntries.length === 0) {
    throw new Error('Cannot export an empty page selection.');
  }

  const originalBytes = await loadDocumentBinary(docHash);
  if (!originalBytes) {
    throw new Error('Source PDF binary could not be loaded for export.');
  }

  const srcDoc = await PDFDocument.load(originalBytes, { ignoreEncryption: true });
  const srcPageCount = srcDoc.getPageCount();
  const outDoc = await PDFDocument.create();
  outDoc.registerFontkit(fontkit);

  const fontSans = await outDoc.embedFont(StandardFonts.Helvetica);
  const fontMono = await outDoc.embedFont(StandardFonts.Courier);
  const fontSerif = await outDoc.embedFont(StandardFonts.TimesRoman);

  const firstSrcPage = srcDoc.getPages()[0];
  const defaultSize = firstSrcPage ? firstSrcPage.getSize() : { width: 612, height: 792 };

  for (const entry of pageEntries) {
    let outPage: ReturnType<PDFDocument['addPage']>;

    if (entry.kind === 'pdf' && entry.pdfPageIndex !== undefined) {
      if (entry.pdfPageIndex < 0 || entry.pdfPageIndex >= srcPageCount) continue;
      const [copied] = await outDoc.copyPages(srcDoc, [entry.pdfPageIndex]);
      outPage = outDoc.addPage(copied);
      if (entry.rotation !== 0) {
        const currentRot = outPage.getRotation().angle;
        outPage.setRotation(degrees((currentRot + entry.rotation) % 360));
      }
    } else {
      const ins = entry.insertedPage;
      const w = defaultSize.width;
      const ar = ins ? safeFinite(ins.aspectRatio, 0.77, 0.35, 3) : 0.77;
      const h = ins ? w / ar : defaultSize.height;
      outPage = outDoc.addPage([w, h]);
      drawTemplateOnPdfPage(outPage, ins?.template ?? 'dot', w, h);
    }

    const { width: pageW, height: pageH } = outPage.getSize();
    const pageId = entry.key;

    // 1. Whiteouts
    for (const wo of sidecar.whiteouts.filter((w) => w.pageId === pageId)) {
      const c = hexToRgb01(wo.color);
      const rw = safeFinite(wo.width, 0.1, 0.005, 1) * pageW;
      const rh = safeFinite(wo.height, 0.05, 0.005, 1) * pageH;
      const wx = safeFinite(wo.x, 0, 0, 1);
      const wy = safeFinite(wo.y, 0, 0, 1);
      outPage.drawRectangle({
        x: wx * pageW,
        y: pageH - wy * pageH - rh,
        width: rw,
        height: rh,
        color: rgb(c.r, c.g, c.b),
      });
    }

    // 2. Highlights
    for (const hi of sidecar.highlights.filter((h) => h.pageId === pageId)) {
      const hiColor =
        hi.color === 'coral' ? rgb(0.88, 0.48, 0.37) : rgb(0.95, 0.78, 0.42);
      for (const r of hi.rects) {
        const rw = safeFinite(r.width, 0.1, 0.001, 1) * pageW;
        const rh = safeFinite(r.height, 0.02, 0.001, 1) * pageH;
        const rx = safeFinite(r.x, 0, 0, 1);
        const ry = safeFinite(r.y, 0, 0, 1);
        outPage.drawRectangle({
          x: rx * pageW,
          y: pageH - ry * pageH - rh,
          width: rw,
          height: rh,
          color: hiColor,
          opacity: 0.34,
        });
      }
    }

    // 3. Pasted Images (PNG, JPEG, WebP, SVG)
    for (const im of sidecar.images.filter((i) => i.pageId === pageId)) {
      try {
        const embedded = await embedImageFromDataUrl(outDoc, im.dataUrl);
        if (!embedded) continue;
        const rw = safeFinite(im.width, 0.25, 0.01, 1) * pageW;
        const rh = safeFinite(im.height, 0.25, 0.01, 1) * pageH;
        const ix = safeFinite(im.x, 0.1, 0, 1);
        const iy = safeFinite(im.y, 0.1, 0, 1);
        outPage.drawImage(embedded, {
          x: ix * pageW,
          y: pageH - iy * pageH - rh,
          width: rw,
          height: rh,
        });
      } catch {
        // skip unsupported/corrupt image
      }
    }

    // 4. Ink Strokes (rasterized at high DPI for faithful curves & multiply blending)
    const pageStrokes = sidecar.strokes.filter((s) => s.pageId === pageId);
    const inkPng = await rasterizeStrokesPng(pageStrokes, pageW, pageH);
    if (inkPng) {
      const img = await outDoc.embedPng(inkPng);
      outPage.drawImage(img, { x: 0, y: 0, width: pageW, height: pageH });
    }

    // 5. Stamps
    for (const st of sidecar.stamps.filter((s) => s.pageId === pageId)) {
      const c = hexToRgb01(st.color);
      const col = rgb(c.r, c.g, c.b);
      const cx = st.x * pageW;
      const cy = pageH - st.y * pageH;
      const sz = Math.max(14, st.size * pageW);

      if (st.kind === 'check') {
        outPage.drawLine({
          start: { x: cx - sz * 0.4, y: cy },
          end: { x: cx - sz * 0.1, y: cy - sz * 0.32 },
          thickness: 2.2,
          color: col,
        });
        outPage.drawLine({
          start: { x: cx - sz * 0.1, y: cy - sz * 0.32 },
          end: { x: cx + sz * 0.45, y: cy + sz * 0.38 },
          thickness: 2.2,
          color: col,
        });
      } else if (st.kind === 'cross') {
        outPage.drawLine({
          start: { x: cx - sz * 0.35, y: cy - sz * 0.35 },
          end: { x: cx + sz * 0.35, y: cy + sz * 0.35 },
          thickness: 2.2,
          color: col,
        });
        outPage.drawLine({
          start: { x: cx - sz * 0.35, y: cy + sz * 0.35 },
          end: { x: cx + sz * 0.35, y: cy - sz * 0.35 },
          thickness: 2.2,
          color: col,
        });
      } else if (st.kind === 'circle') {
        outPage.drawCircle({
          x: cx,
          y: cy,
          size: sz * 0.45,
          borderColor: col,
          borderWidth: 1.8,
        });
      } else if (st.kind === 'box') {
        outPage.drawRectangle({
          x: cx - sz * 0.45,
          y: cy - sz * 0.45,
          width: sz * 0.9,
          height: sz * 0.9,
          borderColor: col,
          borderWidth: 1.8,
        });
      } else if (st.kind === 'date') {
        await drawTextSafe(
          outDoc,
          outPage,
          st.label ?? new Date().toISOString().slice(0, 10),
          {
            x: cx - sz,
            topY: cy + 6,
            size: 10,
            font: fontMono,
            fontKind: 'mono',
            colorHex: st.color,
            maxWidth: 160,
            lineHeight: 13,
          }
        );
      }
    }

    // 6. Typed Text Boxes (Unicode-safe + custom styled font support)
    for (const tb of sidecar.textBoxes.filter((t) => t.pageId === pageId)) {
      if (!tb.text.trim()) continue;
      const font =
        tb.font === 'mono' || tb.font === 'courier'
          ? fontMono
          : tb.font === 'serif' || tb.font === 'garamond' || tb.font === 'stix'
          ? fontSerif
          : fontSans;
      const sizePt = safeFinite(tb.fontSizePt, 14, 6, 72);
      const x = safeFinite(tb.x, 0.1, 0, 0.98) * pageW;
      const topY = pageH - safeFinite(tb.y, 0.1, 0, 0.98) * pageH;
      const maxWidth = Math.max(80, safeFinite(tb.width, 0.3, 0.05, 1) * pageW);
      await drawTextSafe(outDoc, outPage, tb.text, {
        x,
        topY,
        size: sizePt,
        font,
        fontKind: tb.font,
        colorHex: tb.color,
        maxWidth,
        lineHeight: sizePt * 1.32,
      });
    }

    // 7. KaTeX Math Nodes
    for (const mn of sidecar.mathNodes.filter((m) => m.pageId === pageId)) {
      const sizePt = safeFinite(mn.fontSizePt, 14, 8, 64);
      const html = renderLatexOnly(mn.latex, true);
      const rendered = await renderHtmlSnippetToPng(html, mn.color, sizePt, 360);
      const x = safeFinite(mn.x, 0.1, 0, 0.98) * pageW;
      const topY = pageH - safeFinite(mn.y, 0.1, 0, 0.98) * pageH;
      if (rendered) {
        try {
          const img = await outDoc.embedPng(rendered.png);
          const drawW = Math.min(280, rendered.widthPx * 0.72);
          const drawH = (rendered.heightPx / rendered.widthPx) * drawW;
          outPage.drawImage(img, {
            x,
            y: topY - drawH,
            width: drawW,
            height: drawH,
          });
          continue;
        } catch {
          // fallback to text below
        }
      }
      await drawTextSafe(outDoc, outPage, mn.latex, {
        x,
        topY,
        size: sizePt,
        font: fontMono,
        fontKind: 'mono',
        colorHex: mn.color,
        maxWidth: Math.max(120, pageW - x - 24),
        lineHeight: sizePt * 1.3,
      });
    }

    // 8. Inline Study Notes
    for (const nb of sidecar.noteBoxes.filter((n) => n.pageId === pageId)) {
      if (!nb.content.trim()) continue;
      const html = renderMarkdownWithKatex(nb.content);
      const rendered = await renderHtmlSnippetToPng(html, '#1E1D1A', 12, 320);
      const x = safeFinite(nb.x, 0.1, 0, 0.98) * pageW;
      const topY = pageH - safeFinite(nb.y, 0.1, 0, 0.98) * pageH;
      if (rendered) {
        try {
          const img = await outDoc.embedPng(rendered.png);
          const drawW = Math.min(240, rendered.widthPx * 0.72);
          const drawH = (rendered.heightPx / rendered.widthPx) * drawW;
          outPage.drawImage(img, { x, y: topY - drawH, width: drawW, height: drawH });
          continue;
        } catch {
          // fallback
        }
      }
      await drawTextSafe(outDoc, outPage, nb.content, {
        x,
        topY,
        size: 11,
        font: fontSans,
        fontKind: 'sans',
        colorHex: '#1E1D1A',
        maxWidth: Math.max(90, safeFinite(nb.width, 0.3, 0.08, 1) * pageW),
        lineHeight: 14.5,
      });
    }
  }

  return await outDoc.save();
}

export async function exportFlattenedPdf(
  docHash: string,
  outputFileName: string,
  pageEntries: PageEntry[],
  sidecar: DocumentSidecar
): Promise<Uint8Array> {
  const pdfBytes = await buildFlattenedPdfBytes(docHash, pageEntries, sidecar);
  await saveExportedPdf(pdfBytes, outputFileName);
  return pdfBytes;
}
