import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type {
  DocumentSidecar,
  InkStroke,
  PageEntry,
  PaperTemplateId,
} from '@/types/folio';
import { loadDocumentBinary } from '@/lib/storage';
import { saveExportedPdf } from '@/lib/fileBridge';
import { renderStrokeSvgPath } from '@/components/InkCanvas';
import { renderLatexOnly, renderMarkdownWithKatex } from '@/lib/mathRender';

function hexToRgb01(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16) / 255;
    const g = parseInt(clean[1] + clean[1], 16) / 255;
    const b = parseInt(clean[2] + clean[2], 16) / 255;
    return { r, g, b };
  }
  if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    return { r, g, b };
  }
  return { r: 0.12, g: 0.11, b: 0.1 };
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

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });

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

async function dataUrlToBytes(dataUrl: string): Promise<{ bytes: Uint8Array; isPng: boolean }> {
  const isPng = dataUrl.startsWith('data:image/png');
  const res = await fetch(dataUrl);
  const buf = await res.arrayBuffer();
  return { bytes: new Uint8Array(buf), isPng };
}

export async function exportFlattenedPdf(
  docHash: string,
  outputFileName: string,
  pageEntries: PageEntry[],
  sidecar: DocumentSidecar
): Promise<Uint8Array> {
  const originalBytes = await loadDocumentBinary(docHash);
  if (!originalBytes) {
    throw new Error('Source PDF binary could not be loaded for export.');
  }

  const srcDoc = await PDFDocument.load(originalBytes);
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
      const [copied] = await outDoc.copyPages(srcDoc, [entry.pdfPageIndex]);
      outPage = outDoc.addPage(copied);
      if (entry.rotation !== 0) {
        const currentRot = outPage.getRotation().angle;
        outPage.setRotation(degrees((currentRot + entry.rotation) % 360));
      }
    } else {
      const ins = entry.insertedPage;
      const w = defaultSize.width;
      const h = ins ? w / Math.max(0.4, ins.aspectRatio) : defaultSize.height;
      outPage = outDoc.addPage([w, h]);
      drawTemplateOnPdfPage(outPage, ins?.template ?? 'dot', w, h);
    }

    const { width: pageW, height: pageH } = outPage.getSize();
    const pageId = entry.key;

    // 1. Whiteouts
    for (const wo of sidecar.whiteouts.filter((w) => w.pageId === pageId)) {
      const c = hexToRgb01(wo.color);
      const rw = wo.width * pageW;
      const rh = wo.height * pageH;
      outPage.drawRectangle({
        x: wo.x * pageW,
        y: pageH - wo.y * pageH - rh,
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
        const rw = r.width * pageW;
        const rh = r.height * pageH;
        outPage.drawRectangle({
          x: r.x * pageW,
          y: pageH - r.y * pageH - rh,
          width: rw,
          height: rh,
          color: hiColor,
          opacity: 0.34,
        });
      }
    }

    // 3. Pasted Images
    for (const im of sidecar.images.filter((i) => i.pageId === pageId)) {
      try {
        const { bytes, isPng } = await dataUrlToBytes(im.dataUrl);
        const embedded = isPng
          ? await outDoc.embedPng(bytes)
          : await outDoc.embedJpg(bytes);
        const rw = im.width * pageW;
        const rh = im.height * pageH;
        outPage.drawImage(embedded, {
          x: im.x * pageW,
          y: pageH - im.y * pageH - rh,
          width: rw,
          height: rh,
        });
      } catch {
        // skip unsupported image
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
        outPage.drawText(st.label ?? new Date().toISOString().slice(0, 10), {
          x: cx - sz,
          y: cy - 4,
          size: 10,
          font: fontMono,
          color: col,
        });
      }
    }

    // 6. Typed Text Boxes
    for (const tb of sidecar.textBoxes.filter((t) => t.pageId === pageId)) {
      if (!tb.text.trim()) continue;
      const c = hexToRgb01(tb.color);
      const font =
        tb.font === 'mono' ? fontMono : tb.font === 'serif' ? fontSerif : fontSans;
      const x = tb.x * pageW;
      const topY = pageH - tb.y * pageH;
      outPage.drawText(tb.text, {
        x,
        y: topY - tb.fontSizePt,
        size: tb.fontSizePt,
        font,
        color: rgb(c.r, c.g, c.b),
        maxWidth: Math.max(80, tb.width * pageW),
        lineHeight: tb.fontSizePt * 1.32,
      });
    }

    // 7. KaTeX Math Nodes
    for (const mn of sidecar.mathNodes.filter((m) => m.pageId === pageId)) {
      const html = renderLatexOnly(mn.latex, true);
      const rendered = await renderHtmlSnippetToPng(html, mn.color, mn.fontSizePt, 360);
      const x = mn.x * pageW;
      const topY = pageH - mn.y * pageH;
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
      const c = hexToRgb01(mn.color);
      outPage.drawText(mn.latex, {
        x,
        y: topY - mn.fontSizePt,
        size: mn.fontSizePt,
        font: fontMono,
        color: rgb(c.r, c.g, c.b),
      });
    }

    // 8. Inline Study Notes
    for (const nb of sidecar.noteBoxes.filter((n) => n.pageId === pageId)) {
      if (!nb.content.trim()) continue;
      const html = renderMarkdownWithKatex(nb.content);
      const rendered = await renderHtmlSnippetToPng(html, '#1E1D1A', 12, 320);
      const x = nb.x * pageW;
      const topY = pageH - nb.y * pageH;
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
      outPage.drawText(nb.content, {
        x,
        y: topY - 12,
        size: 11,
        font: fontSans,
        color: rgb(0.12, 0.11, 0.1),
        maxWidth: Math.max(90, nb.width * pageW),
      });
    }
  }

  const pdfBytes = await outDoc.save();
  await saveExportedPdf(pdfBytes, outputFileName);
  return pdfBytes;
}
