import {
  BlendMode,
  PDFDocument,
  StandardFonts,
  degrees,
  rgb,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import type { DocumentSidecar, PageEntry } from '@/types/folio';
import { loadDocumentBinary } from '@/lib/storage';
import { applyPdfEncryption, clearUnusedInfoForStrip } from '@/lib/pdfEncrypt';
import {
  createDefaultExportOptions,
  formatPageNumberLabel,
  interpolateMarkTokens,
  resolveSelectedPageEntries,
  type PdfExportOptions,
} from '@/lib/export/types';
import {
  ExportScratchPool,
  computeTargetDimensions,
  drawTemplateOnPdfPage,
  drawTextSafe,
  embedImageFromDataUrl,
  getRasterScaleForQuality,
  hexToRgb01,
  rasterizeStrokesPng,
  renderFilteredPdfPagePng,
  renderHtmlSnippetToPng,
  resolvePaperLookColors,
  safeFinite,
  stripNonWinAnsi,
} from '@/lib/export/helpers';

function groupByPage<T extends { pageId: string }>(items: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let list = map.get(item.pageId);
    if (!list) {
      list = [];
      map.set(item.pageId, list);
    }
    list.push(item);
  }
  return map;
}

export async function buildFlattenedPdfBytes(
  docHash: string,
  pageEntries: PageEntry[],
  sidecar: DocumentSidecar,
  partialOptions?: Partial<PdfExportOptions>
): Promise<Uint8Array> {
  const originalBytes =
    partialOptions?.sourceBytes ?? (await loadDocumentBinary(docHash));
  if (!originalBytes) {
    throw new Error('Original PDF binary missing');
  }

  const defaults = createDefaultExportOptions({ sidecar });
  const options: PdfExportOptions = {
    ...defaults,
    ...partialOptions,
    layers: { ...defaults.layers, ...partialOptions?.layers },
    watermark: { ...defaults.watermark, ...partialOptions?.watermark },
    headerFooter: { ...defaults.headerFooter, ...partialOptions?.headerFooter },
    pageNumbers: { ...defaults.pageNumbers, ...partialOptions?.pageNumbers },
    metadata: { ...defaults.metadata, ...partialOptions?.metadata },
    security: {
      ...defaults.security,
      ...partialOptions?.security,
      permissions: {
        ...defaults.security.permissions,
        ...partialOptions?.security?.permissions,
      },
    },
  };

  const targetEntries = resolveSelectedPageEntries(pageEntries, sidecar, options);
  if (targetEntries.length === 0) {
    throw new Error('No pages matched the selected export range.');
  }

  const srcDoc = await PDFDocument.load(originalBytes, { ignoreEncryption: true });
  const srcPageCount = srcDoc.getPageCount();
  const outDoc = await PDFDocument.create();
  outDoc.registerFontkit(fontkit);

  const fontSans = await outDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await outDoc.embedFont(StandardFonts.HelveticaBold);
  const fontSerif = await outDoc.embedFont(StandardFonts.TimesRoman);
  const fontMono = await outDoc.embedFont(StandardFonts.Courier);

  const rasterScale = getRasterScaleForQuality(options.quality);
  const paperColors = resolvePaperLookColors(options.paperLook, options.preferences);
  const exportDateStr = new Date().toISOString().slice(0, 10);
  const markTitle = options.metadata.title || options.meta?.title || 'Document';
  const totalOutPages = targetEntries.length;

  const whiteoutsByPage = options.layers.whiteouts ? groupByPage(sidecar.whiteouts) : null;
  const highlightsByPage = options.layers.highlights ? groupByPage(sidecar.highlights) : null;
  const imagesByPage = options.layers.images ? groupByPage(sidecar.images) : null;
  const strokesByPage = options.layers.strokes ? groupByPage(sidecar.strokes) : null;
  const stampsByPage = options.layers.stamps ? groupByPage(sidecar.stamps) : null;
  const textBoxesByPage = options.layers.textBoxes ? groupByPage(sidecar.textBoxes) : null;
  const mathNodesByPage = options.layers.mathNodes ? groupByPage(sidecar.mathNodes) : null;
  const noteBoxesByPage = options.layers.noteBoxes ? groupByPage(sidecar.noteBoxes) : null;

  let mathRenderMod: typeof import('@/lib/mathRender') | null = null;
  const getMathRender = async () => {
    if (!mathRenderMod) {
      if (typeof document !== 'undefined') {
        // @ts-expect-error Vite bundles CSS side-effect import
        void import('katex/dist/katex.min.css').catch(() => undefined);
      }
      mathRenderMod = await import('@/lib/mathRender');
    }
    return mathRenderMod;
  };

  const scratchPool = new ExportScratchPool();
  try {
    for (let outIdx = 0; outIdx < targetEntries.length; outIdx++) {
      const entry = targetEntries[outIdx];
      const visualNum = outIdx + 1;

      let outPage: ReturnType<PDFDocument['addPage']>;
      let drawX = 0;
      let drawY = 0;
      let drawW = 612;
      let drawH = 792;

      if (entry.kind === 'pdf' && entry.pdfPageIndex !== undefined) {
        const idx = Math.max(0, Math.min(srcPageCount - 1, entry.pdfPageIndex));
        const srcPage = srcDoc.getPage(idx);
        const srcSize = srcPage.getSize();
        const srcRot = ((srcPage.getRotation().angle + entry.rotation) % 360 + 360) % 360;
        const isQuarterTurn = entry.rotation === 90 || entry.rotation === 270;
        const visSrcW = isQuarterTurn ? srcSize.height : srcSize.width;
        const visSrcH = isQuarterTurn ? srcSize.width : srcSize.height;

        const { outW, outH } = computeTargetDimensions(
          visSrcW,
          visSrcH,
          options.pageSize,
          options.orientation
        );

        const useDirectCopy =
          options.pageSize === 'original' &&
          options.orientation === 'keep' &&
          !paperColors.needsRasterFilter;

        if (useDirectCopy) {
          const [copied] = await outDoc.copyPages(srcDoc, [idx]);
          outPage = outDoc.addPage(copied);
          if (entry.rotation !== 0) {
            outPage.setRotation(degrees(srcRot));
          }
          const sz = outPage.getSize();
          drawX = 0;
          drawY = 0;
          drawW = sz.width;
          drawH = sz.height;

          if (paperColors.tintRgb) {
            outPage.drawRectangle({
              x: 0,
              y: 0,
              width: sz.width,
              height: sz.height,
              color: rgb(paperColors.tintRgb.r, paperColors.tintRgb.g, paperColors.tintRgb.b),
              opacity: 0.35,
              blendMode: BlendMode.Multiply,
            });
          }
        } else {
          outPage = outDoc.addPage([outW, outH]);
          const bgRgb = hexToRgb01(
            paperColors.needsRasterFilter ? paperColors.bgHex : '#FFFFFF'
          );
          outPage.drawRectangle({
            x: 0,
            y: 0,
            width: outW,
            height: outH,
            color: rgb(bgRgb.r, bgRgb.g, bgRgb.b),
          });

          const fitScale = Math.min(outW / visSrcW, outH / visSrcH);
          drawW = visSrcW * fitScale;
          drawH = visSrcH * fitScale;
          drawX = (outW - drawW) / 2;
          drawY = (outH - drawH) / 2;

          let drewRaster = false;
          if (paperColors.needsRasterFilter) {
            const filteredPng = await renderFilteredPdfPagePng(
              docHash,
              idx + 1,
              srcSize.width,
              srcSize.height,
              paperColors.canvasFilter,
              Math.min(rasterScale, 2.2),
              scratchPool
            );
            if (filteredPng) {
              const img = await outDoc.embedPng(filteredPng);
              if (entry.rotation === 0) {
                outPage.drawImage(img, { x: drawX, y: drawY, width: drawW, height: drawH });
              } else if (entry.rotation === 90) {
                outPage.drawImage(img, {
                  x: drawX,
                  y: drawY + drawH,
                  width: drawH,
                  height: drawW,
                  rotate: degrees(-90),
                });
              } else if (entry.rotation === 180) {
                outPage.drawImage(img, {
                  x: drawX + drawW,
                  y: drawY + drawH,
                  width: drawW,
                  height: drawH,
                  rotate: degrees(180),
                });
              } else {
                outPage.drawImage(img, {
                  x: drawX + drawW,
                  y: drawY,
                  width: drawH,
                  height: drawW,
                  rotate: degrees(90),
                });
              }
              drewRaster = true;
            }
          }

          if (!drewRaster) {
            const embedded = await outDoc.embedPage(srcPage);
            if (entry.rotation === 0) {
              outPage.drawPage(embedded, { x: drawX, y: drawY, width: drawW, height: drawH });
            } else if (entry.rotation === 90) {
              outPage.drawPage(embedded, {
                x: drawX,
                y: drawY + drawH,
                width: drawH,
                height: drawW,
                rotate: degrees(-90),
              });
            } else if (entry.rotation === 180) {
              outPage.drawPage(embedded, {
                x: drawX + drawW,
                y: drawY + drawH,
                width: drawW,
                height: drawH,
                rotate: degrees(180),
              });
            } else {
              outPage.drawPage(embedded, {
                x: drawX + drawW,
                y: drawY,
                width: drawH,
                height: drawW,
                rotate: degrees(90),
              });
            }

            if (paperColors.tintRgb) {
              outPage.drawRectangle({
                x: drawX,
                y: drawY,
                width: drawW,
                height: drawH,
                color: rgb(paperColors.tintRgb.r, paperColors.tintRgb.g, paperColors.tintRgb.b),
                opacity: 0.35,
                blendMode: BlendMode.Multiply,
              });
            }
          }
        }
      } else {
        const ins = entry.insertedPage;
        const baseW = 612;
        const baseH = Math.round(baseW / (ins?.aspectRatio || 0.772));
        const { outW, outH } = computeTargetDimensions(
          baseW,
          baseH,
          options.pageSize,
          options.orientation
        );
        outPage = outDoc.addPage([outW, outH]);
        drawX = 0;
        drawY = 0;
        drawW = outW;
        drawH = outH;
        drawTemplateOnPdfPage(
          outPage,
          ins?.template ?? 'dot',
          outW,
          outH,
          paperColors.bgHex,
          paperColors.ruleHex,
          paperColors.accentRuleHex
        );
      }

      const pageId = entry.key;

      // 1. Whiteouts
      if (whiteoutsByPage) {
        for (const wo of whiteoutsByPage.get(pageId) ?? []) {
          const c = hexToRgb01(wo.color);
          const rw = safeFinite(wo.width, 0.1, 0.005, 1) * drawW;
          const rh = safeFinite(wo.height, 0.05, 0.005, 1) * drawH;
          const wx = safeFinite(wo.x, 0, 0, 1);
          const wy = safeFinite(wo.y, 0, 0, 1);
          outPage.drawRectangle({
            x: drawX + wx * drawW,
            y: drawY + drawH - wy * drawH - rh,
            width: rw,
            height: rh,
            color: rgb(c.r, c.g, c.b),
          });
        }
      }

      // 2. Highlights
      if (highlightsByPage) {
        for (const hi of highlightsByPage.get(pageId) ?? []) {
          const hiColor =
            hi.color === 'coral' ? rgb(0.88, 0.48, 0.37) : rgb(0.95, 0.78, 0.42);
          for (const r of hi.rects) {
            const rw = safeFinite(r.width, 0.1, 0.001, 1) * drawW;
            const rh = safeFinite(r.height, 0.02, 0.001, 1) * drawH;
            const rx = safeFinite(r.x, 0, 0, 1);
            const ry = safeFinite(r.y, 0, 0, 1);
            outPage.drawRectangle({
              x: drawX + rx * drawW,
              y: drawY + drawH - ry * drawH - rh,
              width: rw,
              height: rh,
              color: hiColor,
              opacity: 0.34,
            });
          }
        }
      }

      // 3. Pasted Images
      if (imagesByPage) {
        for (const im of imagesByPage.get(pageId) ?? []) {
          try {
            const embedded = await embedImageFromDataUrl(
              outDoc,
              im.dataUrl,
              options.quality === 'compact',
              scratchPool
            );
            if (!embedded) continue;
            const rw = safeFinite(im.width, 0.25, 0.01, 1) * drawW;
            const rh = safeFinite(im.height, 0.25, 0.01, 1) * drawH;
            const ix = safeFinite(im.x, 0.1, 0, 1);
            const iy = safeFinite(im.y, 0.1, 0, 1);
            outPage.drawImage(embedded, {
              x: drawX + ix * drawW,
              y: drawY + drawH - iy * drawH - rh,
              width: rw,
              height: rh,
            });
          } catch {
            // skip corrupt image
          }
        }
      }

      // 4. Ink Strokes
      if (strokesByPage) {
        const pageStrokes = strokesByPage.get(pageId) ?? [];
        const inkPng = await rasterizeStrokesPng(
          pageStrokes,
          drawW,
          drawH,
          rasterScale,
          scratchPool
        );
        if (inkPng) {
          const img = await outDoc.embedPng(inkPng);
          outPage.drawImage(img, { x: drawX, y: drawY, width: drawW, height: drawH });
        }
      }

      // 5. Stamps
      if (stampsByPage) {
        for (const st of stampsByPage.get(pageId) ?? []) {
          const c = hexToRgb01(st.color);
          const col = rgb(c.r, c.g, c.b);
          const cx = drawX + st.x * drawW;
          const cy = drawY + drawH - st.y * drawH;
          const sz = Math.max(14, st.size * drawW);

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
              st.label ?? exportDateStr,
              {
                x: cx - sz,
                topY: cy + 6,
                size: 10,
                font: fontMono,
                fontKind: 'mono',
                colorHex: st.color,
                maxWidth: 160,
                lineHeight: 13,
                rasterScale: Math.min(rasterScale, 2.5),
                scratchPool,
              }
            );
          }
        }
      }

      // 6. Typed Text Boxes
      if (textBoxesByPage) {
        for (const tb of textBoxesByPage.get(pageId) ?? []) {
          if (!tb.text.trim()) continue;
          const font =
            tb.font === 'mono' || tb.font === 'courier'
              ? fontMono
              : tb.font === 'serif' || tb.font === 'garamond' || tb.font === 'stix'
              ? fontSerif
              : fontSans;
          const sizePt = safeFinite(tb.fontSizePt, 14, 6, 72);
          const x = drawX + safeFinite(tb.x, 0.1, 0, 0.98) * drawW;
          const topY = drawY + drawH - safeFinite(tb.y, 0.1, 0, 0.98) * drawH;
          const maxWidth = Math.max(80, safeFinite(tb.width, 0.3, 0.05, 1) * drawW);
          await drawTextSafe(outDoc, outPage, tb.text, {
            x,
            topY,
            size: sizePt,
            font,
            fontKind: tb.font,
            colorHex: tb.color,
            maxWidth,
            lineHeight: sizePt * 1.32,
            rasterScale: Math.min(rasterScale, 2.5),
            scratchPool,
          });
        }
      }

      // 7. KaTeX Math Nodes
      if (mathNodesByPage) {
        const pageMathNodes = mathNodesByPage.get(pageId) ?? [];
        if (pageMathNodes.length > 0) {
          const { renderLatexOnly } = await getMathRender();
          for (const mn of pageMathNodes) {
            const sizePt = safeFinite(mn.fontSizePt, 14, 8, 64);
            const html = renderLatexOnly(mn.latex, true);
            const rendered = await renderHtmlSnippetToPng(
              html,
              mn.color,
              sizePt,
              360,
              Math.min(rasterScale, 2.5),
              scratchPool
            );
            const x = drawX + safeFinite(mn.x, 0.1, 0, 0.98) * drawW;
            const topY = drawY + drawH - safeFinite(mn.y, 0.1, 0, 0.98) * drawH;
            if (rendered) {
              try {
                const img = await outDoc.embedPng(rendered.png);
                const drawImgW = Math.min(280, rendered.widthPx * 0.72);
                const drawImgH = (rendered.heightPx / rendered.widthPx) * drawImgW;
                outPage.drawImage(img, {
                  x,
                  y: topY - drawImgH,
                  width: drawImgW,
                  height: drawImgH,
                });
                continue;
              } catch {
                // fallback below
              }
            }
            await drawTextSafe(outDoc, outPage, mn.latex, {
              x,
              topY,
              size: sizePt,
              font: fontMono,
              fontKind: 'mono',
              colorHex: mn.color,
              maxWidth: Math.max(120, drawX + drawW - x - 24),
              lineHeight: sizePt * 1.3,
              scratchPool,
            });
          }
        }
      }

      // 8. Inline Study Notes
      if (noteBoxesByPage) {
        const pageNotes = noteBoxesByPage.get(pageId) ?? [];
        if (pageNotes.length > 0) {
          for (const nb of pageNotes) {
            if (!nb.content.trim()) continue;
            const { renderMarkdownWithKatex } = await getMathRender();
            const html = renderMarkdownWithKatex(nb.content);
            const rendered = await renderHtmlSnippetToPng(
              html,
              '#1E1D1A',
              12,
              320,
              Math.min(rasterScale, 2.5),
              scratchPool
            );
            const x = drawX + safeFinite(nb.x, 0.1, 0, 0.98) * drawW;
            const topY = drawY + drawH - safeFinite(nb.y, 0.1, 0, 0.98) * drawH;
            if (rendered) {
              try {
                const img = await outDoc.embedPng(rendered.png);
                const drawImgW = Math.min(240, rendered.widthPx * 0.72);
                const drawImgH = (rendered.heightPx / rendered.widthPx) * drawImgW;
                outPage.drawImage(img, {
                  x,
                  y: topY - drawImgH,
                  width: drawImgW,
                  height: drawImgH,
                });
                continue;
              } catch {
                // fallback below
              }
            }
            await drawTextSafe(outDoc, outPage, nb.content, {
              x,
              topY,
              size: 11,
              font: fontSans,
              fontKind: 'sans',
              colorHex: '#1E1D1A',
              maxWidth: Math.max(90, safeFinite(nb.width, 0.3, 0.08, 1) * drawW),
              lineHeight: 14.5,
              scratchPool,
            });
          }
        }
      }

      // 9. Document Marks (Watermark, Headers/Footers, Page Numbers)
      const { width: pageFullW, height: pageFullH } = outPage.getSize();

      if (options.watermark.enabled && options.watermark.text.trim()) {
        const wmText = stripNonWinAnsi(options.watermark.text.trim());
        const wmRgb = hexToRgb01(options.watermark.color);
        const wmSize = safeFinite(options.watermark.fontSizePt, 42, 10, 120);
        const wmOpacity = safeFinite(options.watermark.opacity, 0.16, 0.04, 0.9);
        const textWidth = fontBold.widthOfTextAtSize(wmText, wmSize);

        if (options.watermark.position === 'diagonal') {
          const angleRad = Math.PI / 4;
          outPage.drawText(wmText, {
            x: pageFullW / 2 - (textWidth / 2) * Math.cos(angleRad),
            y: pageFullH / 2 - (textWidth / 2) * Math.sin(angleRad),
            size: wmSize,
            font: fontBold,
            color: rgb(wmRgb.r, wmRgb.g, wmRgb.b),
            opacity: wmOpacity,
            rotate: degrees(45),
          });
        } else if (options.watermark.position === 'top-right') {
          const sz = Math.min(wmSize, 22);
          const w = fontBold.widthOfTextAtSize(wmText, sz);
          outPage.drawText(wmText, {
            x: Math.max(20, pageFullW - w - 28),
            y: pageFullH - 36,
            size: sz,
            font: fontBold,
            color: rgb(wmRgb.r, wmRgb.g, wmRgb.b),
            opacity: wmOpacity,
          });
        } else {
          const sz = Math.min(wmSize, 20);
          const w = fontBold.widthOfTextAtSize(wmText, sz);
          outPage.drawText(wmText, {
            x: Math.max(20, (pageFullW - w) / 2),
            y: 26,
            size: sz,
            font: fontBold,
            color: rgb(wmRgb.r, wmRgb.g, wmRgb.b),
            opacity: wmOpacity,
          });
        }
      }

      const tokenCtx = {
        title: markTitle,
        date: exportDateStr,
        page: options.pageNumbers.startNumber - 1 + visualNum,
        total: options.pageNumbers.startNumber - 1 + totalOutPages,
      };

      if (options.headerFooter.enabled) {
        const hfColor = rgb(0.42, 0.4, 0.36);
        const hfSize = 9;
        const margin = 28;
        const hY = pageFullH - 20;
        const fY = 14;

        const drawSlot = (raw: string, align: 'left' | 'center' | 'right', y: number) => {
          const resolved = stripNonWinAnsi(interpolateMarkTokens(raw, tokenCtx)).trim();
          if (!resolved) return;
          const tw = fontSans.widthOfTextAtSize(resolved, hfSize);
          const x =
            align === 'left'
              ? margin
              : align === 'center'
              ? Math.max(margin, (pageFullW - tw) / 2)
              : Math.max(margin, pageFullW - margin - tw);
          outPage.drawText(resolved, {
            x,
            y,
            size: hfSize,
            font: fontSans,
            color: hfColor,
          });
        };

        drawSlot(options.headerFooter.headerLeft, 'left', hY);
        drawSlot(options.headerFooter.headerCenter, 'center', hY);
        drawSlot(options.headerFooter.headerRight, 'right', hY);
        drawSlot(options.headerFooter.footerLeft, 'left', fY);
        drawSlot(options.headerFooter.footerCenter, 'center', fY);
        drawSlot(options.headerFooter.footerRight, 'right', fY);
      }

      if (options.pageNumbers.enabled) {
        const label = formatPageNumberLabel(options.pageNumbers, visualNum, totalOutPages);
        const sz = 9.5;
        const tw = fontSans.widthOfTextAtSize(label, sz);
        const margin = 28;
        const pos = options.pageNumbers.position;
        const x =
          pos === 'bottom-left'
            ? margin
            : pos === 'bottom-center'
            ? Math.max(margin, (pageFullW - tw) / 2)
            : Math.max(margin, pageFullW - margin - tw);
        const y = pos === 'top-right' ? pageFullH - 22 : 16;
        outPage.drawText(label, {
          x,
          y,
          size: sz,
          font: fontSans,
          color: rgb(0.35, 0.33, 0.3),
        });
      }
    }
  } finally {
    scratchPool.releaseAll();
  }

  // 10. Metadata handling
  if (options.metadata.mode === 'strip') {
    outDoc.setTitle('');
    outDoc.setAuthor('');
    outDoc.setSubject('');
    outDoc.setKeywords([]);
    outDoc.setProducer('');
    outDoc.setCreator('');
    clearUnusedInfoForStrip(outDoc);
  } else if (options.metadata.mode === 'keep') {
    if (srcDoc.getTitle()) outDoc.setTitle(srcDoc.getTitle()!);
    if (srcDoc.getAuthor()) outDoc.setAuthor(srcDoc.getAuthor()!);
    if (srcDoc.getSubject()) outDoc.setSubject(srcDoc.getSubject()!);
    const kws = srcDoc.getKeywords();
    if (kws) outDoc.setKeywords(kws.split(/[,\s]+/).filter(Boolean));
  } else {
    if (options.metadata.title.trim()) outDoc.setTitle(options.metadata.title.trim());
    if (options.metadata.author.trim()) outDoc.setAuthor(options.metadata.author.trim());
    if (options.metadata.subject.trim()) outDoc.setSubject(options.metadata.subject.trim());
    if (options.metadata.keywords.trim()) {
      outDoc.setKeywords(
        options.metadata.keywords
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );
    }
  }

  // 11. Encryption / Password Security
  if (options.security.enabled) {
    applyPdfEncryption(outDoc, options.security);
    return await outDoc.save({ useObjectStreams: false });
  }

  return await outDoc.save({
    useObjectStreams: options.useObjectStreams,
  });
}
