import { describe, expect, test } from 'bun:test';
import { getContextMenuCategory, type ContextMenuState } from '@/components/CanvasContextMenu';

describe('Context-aware right-click quick actions', () => {
  test('getContextMenuCategory classifies text selection, elements, and empty page targets', () => {
    const sel: ContextMenuState = {
      kind: 'selection',
      x: 100,
      y: 120,
      pageId: 'pdf:0',
      pdfPageIndex: 0,
      visualPageNum: 1,
      text: 'Theorem 1',
      rects: [],
    };
    expect(getContextMenuCategory(sel)).toBe('selection');

    const imgEl: ContextMenuState = {
      kind: 'element',
      x: 50,
      y: 60,
      element: { kind: 'image', id: 'img-1', pageId: 'pdf:0' },
      pageId: 'pdf:0',
      visualPageNum: 1,
    };
    expect(getContextMenuCategory(imgEl)).toBe('element:image');

    const mathEl: ContextMenuState = {
      kind: 'element',
      x: 50,
      y: 60,
      element: { kind: 'math', id: 'math-1', pageId: 'pdf:0' },
      pageId: 'pdf:0',
      visualPageNum: 1,
    };
    expect(getContextMenuCategory(mathEl)).toBe('element:math');

    const emptyPdf: ContextMenuState = {
      kind: 'empty',
      x: 10,
      y: 20,
      pageId: 'pdf:0',
      pdfPageIndex: 0,
      visualPageNum: 1,
      entry: { key: 'pdf:0', kind: 'pdf', pdfPageIndex: 0, rotation: 0 },
      normX: 0.2,
      normY: 0.3,
    };
    expect(getContextMenuCategory(emptyPdf)).toBe('empty:pdf');
  });
});
