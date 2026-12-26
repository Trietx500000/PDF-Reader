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

  test('normalizeSidecar sanitizes docHash and drops unsafe media URLs', () => {
    const validAsset = `folio-asset://${'a'.repeat(64)}.png`;
    const validPng = 'data:image/png;base64,iVBORw0KGgo=';
    const out = normalizeSidecar('safe-doc_1', {
      docHash: '../evil/path',
      images: [
        { id: 'ok1', dataUrl: validAsset },
        { id: 'ok2', dataUrl: validPng },
        { id: 'ok3', dataUrl: 'blob:http://localhost/123' },
        { id: 'bad1', dataUrl: 'javascript:alert(1)' },
        { id: 'bad2', dataUrl: 'https://evil.example/tracker.png' },
        { id: 'bad3', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
        { id: 'bad4', dataUrl: 'folio-asset://../secret.bin' },
      ],
      formulaPeeks: [
        { id: 'fp-ok', dataUrl: validPng },
        { id: 'fp-bad', dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' },
      ],
    });
    expect(out.docHash).toBe('safe-doc_1');
    expect(out.images.map((im) => im.id)).toEqual(['ok1', 'ok2', 'ok3']);
    expect(out.formulaPeeks.map((fp) => fp.id)).toEqual(['fp-ok']);
  });
});
