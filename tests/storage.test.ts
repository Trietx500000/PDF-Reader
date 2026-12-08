import { describe, expect, test } from 'bun:test';
import { createEmptySidecar, normalizeSidecar } from '@/lib/storage';

describe('storage sidecar normalization', () => {
  test('createEmptySidecar creates clean normalized structure', () => {
    const sc = createEmptySidecar('abc123');
    expect(sc.version).toBe(1);
    expect(sc.docHash).toBe('abc123');
    expect(sc.currentPage).toBe(1);
    expect(sc.scrollPageOffset).toBe(0);
    expect(sc.zoom).toBe(1);
    expect(sc.scratchpadTemplate).toBe('dot');
    expect(sc.formulaPeeks).toEqual([]);
    expect(sc.textBoxes).toEqual([]);
  });

  test('normalizeSidecar handles null/corrupt payloads safely', () => {
    const fromNull = normalizeSidecar('doc-1', null);
    expect(fromNull.docHash).toBe('doc-1');
    expect(fromNull.currentPage).toBe(1);

    const fromBad = normalizeSidecar('doc-2', {
      docHash: '   ',
      currentPage: -99,
      zoom: 999,
      bookmarks: [1, -3, 'bad', NaN, 4],
      scratchpadTemplate: 'invalid-template',
      textBoxes: 'not-an-array',
      updatedAt: Number.POSITIVE_INFINITY,
    });
    expect(fromBad.docHash).toBe('doc-2');
    expect(fromBad.currentPage).toBe(1);
    expect(fromBad.zoom).toBe(4);
    expect(fromBad.bookmarks).toEqual([1, 4]);
    expect(fromBad.scratchpadTemplate).toBe('dot');
    expect(fromBad.textBoxes).toEqual([]);
    expect(Number.isFinite(fromBad.updatedAt)).toBe(true);
  });

  test('normalizeSidecar preserves valid overlays, scrollPageOffset, and clamps zoom minimum', () => {
    const out = normalizeSidecar('doc-3', {
      currentPage: 5.7,
      scrollPageOffset: 0.4256,
      zoom: 0.1,
      scratchpadTemplate: 'cornell',
      formulaPeeks: [{ id: 'p1', title: 'Peek' }],
    });
    expect(out.currentPage).toBe(6);
    expect(out.scrollPageOffset).toBe(0.426);
    expect(out.zoom).toBe(0.5);
    expect(out.scratchpadTemplate).toBe('cornell');
    expect(out.formulaPeeks.length).toBe(1);

    const outHi = normalizeSidecar('doc-4', { scrollPageOffset: 3.2 });
    expect(outHi.scrollPageOffset).toBe(1);
    const outLo = normalizeSidecar('doc-5', { scrollPageOffset: -0.4 });
    expect(outLo.scrollPageOffset).toBe(0);
  });
});
