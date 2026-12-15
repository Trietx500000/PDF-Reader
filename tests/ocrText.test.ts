import { describe, expect, test } from 'bun:test';
import {
  ocrSpansToTextLayerSpans,
  parseOcrPageRange,
  recognizePageText,
  uint8ToBase64,
} from '@/lib/ocrModels';
import type { EditToolId } from '@/types/folio';

describe('Book & Scanned PDF Text OCR helpers', () => {
  test('parseOcrPageRange parses ranges, singles, reversed bounds, and clamps to maxPages', () => {
    expect(parseOcrPageRange('1-3, 5, 10-8, 999', 12)).toEqual([1, 2, 3, 5, 8, 9, 10]);
    expect(parseOcrPageRange('0, -2, abc', 10)).toEqual([]);
    expect(parseOcrPageRange('1-5', 0)).toEqual([]);
    const tool: EditToolId = 'ocr-text';
    expect(tool).toBe('ocr-text');
  });

  test('ocrSpansToTextLayerSpans maps normalized OCR boxes onto PdfPageSheet text spans', () => {
    const mapped = ocrSpansToTextLayerSpans([
      {
        text: 'Chapter 1: Foundations',
        confidence: 0.96,
        xPct: 12.5,
        yPct: 8.0,
        widthPct: 60.0,
        heightPct: 2.5,
      },
    ]);
    expect(mapped).toHaveLength(1);
    expect(mapped[0].str).toBe('Chapter 1: Foundations');
    expect(mapped[0].xPct).toBe(12.5);
    expect(mapped[0].fontSizePct).toBeGreaterThanOrEqual(1.2);
    expect(mapped[0].angleDeg).toBe(0);
  });

  test('recognizePageText enforces native runtime without endpoint and parses endpoint JSON', async () => {
    const prepared = {
      rgbaBase64: uint8ToBase64(new Uint8Array(32 * 32 * 4)),
      pngBase64: 'iVBORw0KGgo=',
      width: 32,
      height: 32,
    };

    await expect(
      recognizePageText({
        prepared,
        modelId: 'ppocr-en-lite',
        endpointUrl: '',
      })
    ).rejects.toThrow('native app');

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          plainText: 'Hello scanned book',
          spans: [
            {
              text: 'Hello scanned book',
              confidence: 0.98,
              xPct: 10,
              yPct: 15,
              widthPct: 50,
              heightPct: 3,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as unknown as typeof fetch;

    try {
      const res = await recognizePageText({
        prepared,
        modelId: 'ppocr-en-lite',
        endpointUrl: 'http://127.0.0.1:8765/ocr',
      });
      expect(res.source).toBe('endpoint');
      expect(res.plainText).toBe('Hello scanned book');
      expect(res.spans).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
