import { beforeEach, describe, expect, it, mock } from 'bun:test';

const calls: { cmd: string; args: Record<string, unknown> | undefined }[] = [];

mock.module('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args?: Record<string, unknown>, options?: unknown) => {
    calls.push({ cmd, args });
    if (cmd === 'pdf_native_doc_info') {
      return {
        numPages: 3,
        pageAspects: [0.75, 1.3333, 0.8],
        firstPageWidthPt: 600,
        firstPageHeightPt: 800,
      };
    }
    if (cmd === 'pdf_native_index_search') {
      return 3;
    }
    if (cmd === 'pdf_native_page_meta') {
      return {
        pageNumber: (args?.pageNumber as number) ?? 1,
        widthPt: 600,
        heightPt: 800,
        aspectRatio: 0.75,
      };
    }
    if (cmd === 'pdf_native_text_spans') {
      return [
        {
          str: 'Hello World',
          xPct: 10,
          yPct: 12,
          widthPct: 20,
          heightPct: 3,
          fontSizePct: 2.5,
          angleDeg: (args?.rotationDeg as number) ?? 0,
        },
      ];
    }
    if (cmd === 'pdf_native_outline') {
      return [{ title: 'Chapter 1', pageNumber: 1 }];
    }
    if (cmd === 'pdf_native_extract_pages_range') {
      const start = (args?.startPage as number) ?? 1;
      const end = (args?.endPage as number) ?? start;
      const out: { pageNum: number; body: string }[] = [];
      for (let p = start; p <= end; p++) {
        out.push({ pageNum: p, body: `page ${p} body` });
      }
      return out;
    }
    if (cmd === 'pdf_native_render_rgba') {
      const buf = new ArrayBuffer(8 + 16 * 16 * 4);
      const dv = new DataView(buf);
      dv.setUint32(0, 16, true);
      dv.setUint32(4, 16, true);
      return buf;
    }
    const internals = (
      globalThis as unknown as {
        window?: {
          __TAURI_INTERNALS__?: {
            invoke?: (c: string, a?: unknown, o?: unknown) => Promise<unknown>;
          };
        };
      }
    ).window?.__TAURI_INTERNALS__;
    if (internals?.invoke) {
      return internals.invoke(cmd, args, options);
    }
    return null;
  },
}));

const { NativePdfiumEngine } = await import('@/lib/pdfNativeEngine');
const { buildVirtualStackLayout } = await import('@/lib/pdfVirtualLayout');

describe('NativePdfiumEngine Stage 1 & 2 IPC', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('caches text spans keyed by rotation and clears them on evictDocument', async () => {
    const engine = new NativePdfiumEngine();
    const first = await engine.getTextItems('docA', 1, 0);
    const second = await engine.getTextItems('docA', 1, 0);
    expect(first).toEqual(second);
    expect(calls.filter((c) => c.cmd === 'pdf_native_text_spans').length).toBe(1);

    const rot90 = await engine.getTextItems('docA', 1, 90);
    expect(rot90[0].angleDeg).toBe(90);
    expect(calls.filter((c) => c.cmd === 'pdf_native_text_spans').length).toBe(2);

    engine.evictDocument('docA');
    await engine.getTextItems('docA', 1, 0);
    expect(calls.filter((c) => c.cmd === 'pdf_native_text_spans').length).toBe(3);
  });

  it('fetches outline and extracts Lane-2 pages only for loaded docs', async () => {
    const engine = new NativePdfiumEngine();
    const outline = await engine.getOutline('docB');
    expect(outline).toEqual([{ title: 'Chapter 1', pageNumber: 1 }]);

    const skipped = await engine.extractPagesTextRange('docB', 1, 2);
    expect(skipped).toEqual([]);

    await engine.loadDocument('docB');
    const extracted = await engine.extractAllPagesText('docB');
    expect(extracted.length).toBe(3);
    expect(extracted[2]).toEqual({ pageNum: 3, body: 'page 3 body' });
  });

  it('forwards clamped maxPixels override for high-res exports', async () => {
    const engine = new NativePdfiumEngine();
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({ putImageData: () => {} }),
    } as unknown as HTMLCanvasElement;
    const origWindow = (globalThis as { window?: unknown }).window;
    const origImageData = (globalThis as { ImageData?: unknown }).ImageData;
    (globalThis as { window?: unknown }).window = { devicePixelRatio: 1 };
    (globalThis as { ImageData?: unknown }).ImageData = class {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    };
    try {
      await engine.renderPageToCanvas('docC', 1, fakeCanvas, 2000, 0, 25_000_000, {
        isBackgroundNeighbor: true,
      });
    } finally {
      (globalThis as { window?: unknown }).window = origWindow;
      (globalThis as { ImageData?: unknown }).ImageData = origImageData;
    }
    const renderCall = calls.find((c) => c.cmd === 'pdf_native_render_rgba');
    expect(renderCall?.args?.maxPixels).toBe(16_000_000);
  });

  it('clears cached text spans when pruneInactiveDocuments evicts a document', async () => {
    const engine = new NativePdfiumEngine();
    await engine.loadDocument('docKeep');
    await engine.loadDocument('docDrop');
    await engine.getTextItems('docDrop', 1, 0);
    await engine.getTextItems('docKeep', 1, 0);
    const evicted = engine.pruneInactiveDocuments(['docKeep'], 1);
    expect(evicted).toEqual(['docDrop']);

    const beforeCount = calls.filter((c) => c.cmd === 'pdf_native_text_spans').length;
    await engine.getTextItems('docKeep', 1, 0);
    expect(calls.filter((c) => c.cmd === 'pdf_native_text_spans').length).toBe(beforeCount);
    await engine.getTextItems('docDrop', 1, 0);
    expect(calls.filter((c) => c.cmd === 'pdf_native_text_spans').length).toBe(beforeCount + 1);
  });

  it('preloads all page aspects on open, feeds buildVirtualStackLayout, and indexes FTS natively', async () => {
    const engine = new NativePdfiumEngine();
    await engine.loadDocument('docFast');
    const aspects = engine.getPreloadedPageAspects('docFast');
    expect(aspects).not.toBeNull();
    expect(aspects?.length).toBe(3);
    expect(Math.abs((aspects?.[1] ?? 0) - 1.3333)).toBeLessThan(0.001);

    // Page 1 meta was seeded directly from doc_info without a separate pdf_native_page_meta IPC
    const meta1 = await engine.getPageMeta('docFast', 1);
    expect(meta1.widthPt).toBe(600);
    expect(calls.filter((c) => c.cmd === 'pdf_native_page_meta').length).toBe(0);

    // Virtual layout uses entryAspects per page (mixed portrait + landscape)
    const layout = buildVirtualStackLayout({
      keys: ['p0', 'p1', 'p2'],
      defaultAspectRatio: 0.75,
      pageWidthPx: 600,
      entryAspects: aspects,
    });
    expect(layout.heights[0]).toBe(800);
    expect(layout.heights[1]).toBe(450);
    expect(layout.heights[2]).toBe(750);

    const indexed = await engine.indexDocumentSearchNative('docFast', 'Fast Book', 500);
    expect(indexed).toBe(true);
    expect(calls.some((c) => c.cmd === 'pdf_native_index_search')).toBe(true);

    engine.evictDocument('docFast');
    expect(engine.getPreloadedPageAspects('docFast')).toBeNull();
  });
});
