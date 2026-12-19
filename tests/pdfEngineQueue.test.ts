import { describe, expect, test } from 'bun:test';
import {
  PDF_MAX_IMAGE_PIXELS,
  PDF_RANGE_CHUNK_BYTES,
  PdfPriorityScheduler,
  buildPdfRangeInitParams,
  pdfEngine,
} from '@/lib/pdfEngine';

describe('PDF priority render scheduler & range params', () => {
  test('bounds concurrent foreground renders, prioritizes closest pages, and pauses background queue', async () => {
    const scheduler = new PdfPriorityScheduler(2, 1);
    let active = 0;
    let maxObservedActive = 0;
    const order: string[] = [];

    const gates: (() => void)[] = [];
    const makeFgTask = (label: string, dist: number) =>
      scheduler.scheduleForeground(
        () => dist,
        async () => {
          active += 1;
          maxObservedActive = Math.max(maxObservedActive, active);
          order.push(label);
          await new Promise<void>((r) => gates.push(r));
          active -= 1;
          return label;
        }
      );

    // First 2 start immediately; remaining queue up and wait
    const pFar = makeFgTask('far-500', 500);
    const pMid = makeFgTask('mid-50', 50);
    const pNear = makeFgTask('near-1', 1);
    const pBg = scheduler.scheduleBackground(
      () => 0,
      async () => {
        order.push('bg-thumb');
        return 'bg';
      }
    );

    // First 2 start immediately; remaining queue up and wait
    expect(order).toEqual(['far-500', 'mid-50']);
    expect(maxObservedActive).toBe(2);

    let allDone = false;
    const allPromise = Promise.all([pFar, pMid, pNear, pBg]).finally(() => {
      allDone = true;
    });
    while (!allDone) {
      while (gates.length > 0) {
        const release = gates.shift()!;
        release();
      }
      await new Promise((r) => setTimeout(r, 1));
    }
    await allPromise;
    expect(maxObservedActive).toBe(2);
    expect(order[2]).toBe('near-1');
    expect(order[3]).toBe('bg-thumb');
  });

  test('skips cancelled foreground tasks without running them', async () => {
    const scheduler = new PdfPriorityScheduler(1, 1);
    let ranCancelled = false;
    let releaseBlocker!: () => void;
    const blocker = scheduler.scheduleForeground(
      () => 0,
      () => new Promise<void>((r) => (releaseBlocker = r))
    );

    const cancelledTask = scheduler.scheduleForeground(
      () => 5,
      async () => {
        ranCancelled = true;
      },
      () => true
    );

    releaseBlocker();
    await blocker;
    await expect(cancelledTask).rejects.toThrow('RenderingCancelledException');
    expect(ranCancelled).toBe(false);
  });

  test('buildPdfRangeInitParams enforces range security & auto-fetch disable rules', () => {
    const mockTransport = {} as never;
    const params = buildPdfRangeInitParams(500_000_000, mockTransport);
    expect(params.length).toBe(500_000_000);
    expect(params.rangeChunkSize).toBe(PDF_RANGE_CHUNK_BYTES);
    expect(params.disableAutoFetch).toBe(true);
    expect(params.disableStream).toBe(true);
    expect(params.isEvalSupported).toBe(false);
    expect(params.enableXfa).toBe(false);
    expect(params.maxImageSize).toBe(PDF_MAX_IMAGE_PIXELS);
  });

  test('pruneInactiveDocuments destroys evicted docs and clears per-doc caches', async () => {
    const destroyed: string[] = [];
    const internal = pdfEngine as unknown as {
      docCache: Map<string, Promise<{ destroy: () => Promise<void> }>>;
      metaCache: Map<string, unknown>;
      thumbCache: Map<string, string>;
      textCache: Map<string, unknown[]>;
      focusPageByDoc: Map<string, number>;
    };

    const seedDoc = (hash: string) => {
      internal.docCache.set(
        hash,
        Promise.resolve({
          destroy: async () => {
            destroyed.push(hash);
          },
        })
      );
      internal.metaCache.set(`${hash}:1`, { pageNumber: 1 });
      internal.thumbCache.set(`${hash}:thumb:1:130`, 'data:image/webp;base64,x');
      internal.textCache.set(`${hash}:txt:1`, []);
      internal.focusPageByDoc.set(hash, 3);
    };

    seedDoc('doc-a');
    seedDoc('doc-b');
    seedDoc('doc-c');

    const evicted = pdfEngine.pruneInactiveDocuments(['doc-c', 'doc-a'], 2);
    await new Promise((r) => setTimeout(r, 5));

    expect(evicted).toEqual(['doc-b']);
    expect(destroyed).toEqual(['doc-b']);
    expect(pdfEngine.hasLoadedDocument('doc-a')).toBe(true);
    expect(pdfEngine.hasLoadedDocument('doc-c')).toBe(true);
    expect(pdfEngine.hasLoadedDocument('doc-b')).toBe(false);
    expect(internal.metaCache.has('doc-b:1')).toBe(false);
    expect(internal.thumbCache.has('doc-b:thumb:1:130')).toBe(false);
    expect(internal.textCache.has('doc-b:txt:1')).toBe(false);
    expect(internal.focusPageByDoc.has('doc-b')).toBe(false);

    // Clean up test entries
    pdfEngine.pruneInactiveDocuments([], 0);
    await new Promise((r) => setTimeout(r, 5));
    expect(pdfEngine.hasLoadedDocument('doc-a')).toBe(false);
    expect(pdfEngine.hasLoadedDocument('doc-c')).toBe(false);
  });

  test('cleanupDocument invokes doc.cleanup with keepLoadedFonts flag and ignores missing docs', async () => {
    const calls: Array<{ hash: string; keepLoadedFonts?: boolean }> = [];
    const internal = pdfEngine as unknown as {
      docCache: Map<string, Promise<{ cleanup: (keepLoadedFonts?: boolean) => Promise<void>; destroy: () => Promise<void> }>>;
    };

    internal.docCache.set(
      'doc-clean',
      Promise.resolve({
        cleanup: async (keepLoadedFonts?: boolean) => {
          calls.push({ hash: 'doc-clean', keepLoadedFonts });
        },
        destroy: async () => {},
      })
    );

    pdfEngine.cleanupDocument('missing-doc', false);
    pdfEngine.cleanupDocument('doc-clean', true);
    pdfEngine.cleanupDocument(undefined, false);
    await new Promise((r) => setTimeout(r, 5));

    expect(calls).toEqual([
      { hash: 'doc-clean', keepLoadedFonts: true },
      { hash: 'doc-clean', keepLoadedFonts: false },
    ]);

    pdfEngine.pruneInactiveDocuments([], 0);
    await new Promise((r) => setTimeout(r, 5));
  });
});
