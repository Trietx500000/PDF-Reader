import { describe, expect, test } from 'bun:test';
import {
  INK_COORD_WIDTH,
  computeInkCoordHeight,
  hitTestStrokeNormalized,
} from '@/components/InkCanvas';
import type { InkStroke } from '@/types/folio';

describe('InkCanvas performance helpers', () => {
  test('computeInkCoordHeight preserves aspect ratio identically across zoom levels', () => {
    // Portrait Letter PDF (8.5 x 11) at 1x, 2x, 3x zoom
    const h1 = computeInkCoordHeight(800, Math.round(800 / 0.77));
    const h2 = computeInkCoordHeight(1600, Math.round(1600 / 0.77));
    const h3 = computeInkCoordHeight(2400, Math.round(2400 / 0.77));
    expect(INK_COORD_WIDTH).toBe(1000);
    expect(Math.abs(h1 - h2)).toBeLessThanOrEqual(1);
    expect(Math.abs(h2 - h3)).toBeLessThanOrEqual(1);

    // Landscape slide (16:9)
    const slideH = computeInkCoordHeight(1280, 720);
    expect(slideH).toBe(563);
  });

  test('hitTestStrokeNormalized rejects out-of-bounds quickly and hits close points', () => {
    const stroke: InkStroke = {
      id: 'st-hit',
      pageId: 'pdf:0',
      tool: 'pen',
      color: '#1e3a8a',
      size: 4,
      opacity: 1,
      points: [
        [0.2, 0.3, 0.5],
        [0.4, 0.5, 0.5],
      ],
    };
    expect(hitTestStrokeNormalized(stroke, 0.21, 0.31, 0.024)).toBe(true);
    // Exact midpoint along the connecting segment hits with point-to-segment testing
    expect(hitTestStrokeNormalized(stroke, 0.3, 0.4, 0.024)).toBe(true);
    expect(hitTestStrokeNormalized(stroke, 0.3, 0.2, 0.024)).toBe(false);
    expect(hitTestStrokeNormalized(stroke, 0.9, 0.9, 0.024)).toBe(false);
  });
});
