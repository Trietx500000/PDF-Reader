import { describe, expect, test } from 'bun:test';
import { hitTestStrokeNormalized, simplifyStrokePointsRdp } from '@/components/InkCanvas';
import type { InkStroke } from '@/types/folio';

function makeStroke(points: [number, number, number][]): InkStroke {
  return {
    id: 's1',
    pageId: 'pdf:0',
    tool: 'fine',
    color: '#1e1d1a',
    size: 4,
    opacity: 0.96,
    multiply: false,
    points,
    createdAt: 1,
  };
}

describe('InkCanvas normalized hit testing', () => {
  test('hits mid-segment between widely spaced vertices and misses outside radius', () => {
    const stroke = makeStroke([
      [0.1, 0.1, 0.5],
      [0.9, 0.9, 0.5],
    ]);

    // Exactly on the midpoint (0.5, 0.5), far from either vertex
    expect(hitTestStrokeNormalized(stroke, 0.5, 0.5, 0.024)).toBe(true);
    // Repeated call reuses cached bounds consistently
    expect(hitTestStrokeNormalized(stroke, 0.51, 0.49, 0.024)).toBe(true);
    // Far off segment
    expect(hitTestStrokeNormalized(stroke, 0.5, 0.2, 0.024)).toBe(false);
    // Outside AABB
    expect(hitTestStrokeNormalized(stroke, 0.98, 0.98, 0.024)).toBe(false);
  });

  test('handles empty and single-point strokes cleanly', () => {
    expect(hitTestStrokeNormalized(makeStroke([]), 0.5, 0.5, 0.05)).toBe(false);
    const dot = makeStroke([[0.4, 0.4, 0.5]]);
    expect(hitTestStrokeNormalized(dot, 0.41, 0.4, 0.02)).toBe(true);
    expect(hitTestStrokeNormalized(dot, 0.5, 0.5, 0.02)).toBe(false);
  });

  test('simplifyStrokePointsRdp collapses collinear samples while preserving corners and pressure', () => {
    const line: [number, number, number][] = Array.from({ length: 40 }, (_, i) => [
      0.1 + i * 0.01,
      0.2 + i * 0.005,
      0.3 + i * 0.01,
    ]);
    const simplified = simplifyStrokePointsRdp(line, 0.0005);
    expect(simplified.length).toBe(2);
    expect(simplified[0]).toEqual(line[0]);
    expect(simplified[1]).toEqual(line[39]);

    const corner: [number, number, number][] = [
      [0.1, 0.1, 0.4],
      [0.2, 0.1, 0.5],
      [0.3, 0.1, 0.6],
      [0.3, 0.2, 0.7],
      [0.3, 0.3, 0.8],
    ];
    const keptCorner = simplifyStrokePointsRdp(corner, 0.0005);
    expect(keptCorner.length).toBe(3);
    expect(keptCorner[1]).toEqual([0.3, 0.1, 0.6]);

    // Tiny strokes pass through untouched
    const tiny: [number, number, number][] = [
      [0.1, 0.1, 0.5],
      [0.2, 0.2, 0.5],
    ];
    expect(simplifyStrokePointsRdp(tiny, 0.0005)).toEqual(tiny);
  });
});
