import { describe, expect, test } from 'bun:test';
import {
  PDF_MAX_IMAGE_PIXELS,
  PDF_RANGE_CHUNK_BYTES,
  PdfPriorityScheduler,
  buildPdfRangeInitParams,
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
});
