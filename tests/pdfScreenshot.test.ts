import { describe, expect, test } from 'bun:test';
import {
  buildScreenshotFileName,
  clampNormalizedCropRect,
  computeClippedViewportParams,
} from '@/lib/pdfScreenshot';

describe('Region screenshot helpers', () => {
  test('clampNormalizedCropRect bounds coordinates and enforces minimum dimensions', () => {
    expect(
      clampNormalizedCropRect({ x: -0.2, y: 0.5, width: 1.5, height: 0.001 })
    ).toEqual({
      x: 0,
      y: 0.5,
      width: 1,
      height: 0.01,
    });

    expect(
      clampNormalizedCropRect({ x: 0.995, y: 0.995, width: 0.2, height: 0.2 })
    ).toEqual({
      x: 0.99,
      y: 0.99,
      width: 0.01,
      height: 0.01,
    });
  });

  test('buildScreenshotFileName sanitizes unsafe path characters and appends page & format', () => {
    expect(buildScreenshotFileName('Linear Algebra: Chapter 1/2.pdf', 14, 'png')).toBe(
      'Linear_Algebra_Chapter_1_2_p14_snip.png'
    );
    expect(buildScreenshotFileName('..///', 0, 'jpg')).toBe('Document_p1_snip.jpg');
  });

  test('computeClippedViewportParams scales cropped pixel bounds cleanly', () => {
    const res = computeClippedViewportParams(
      600,
      800,
      { x: 0.1, y: 0.25, width: 0.5, height: 0.25 },
      2
    );
    expect(res).toEqual({
      sx: 120,
      sy: 400,
      sw: 600,
      sh: 400,
    });
  });
});
