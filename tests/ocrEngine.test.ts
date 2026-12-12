import { describe, expect, test } from 'bun:test';
import {
  MIXTEX_INPUT_HEIGHT,
  MIXTEX_INPUT_WIDTH,
  recognizeFormulaLatex,
  uint8ToBase64,
} from '@/lib/ocrModels';
import { DEFAULT_PREFERENCES } from '@/lib/themes';
import type { EditToolId } from '@/types/folio';

describe('MixTeX OCR inference client & preprocessing', () => {
  test('MixTeX input dimensions and default runtime preferences match model config', () => {
    expect(MIXTEX_INPUT_WIDTH).toBe(500);
    expect(MIXTEX_INPUT_HEIGHT).toBe(400);
    expect(DEFAULT_PREFERENCES.ocrCustomRuntimePath).toBeNull();
    const scanTool: EditToolId = 'ocr-math';
    expect(scanTool).toBe('ocr-math');
  });

  test('uint8ToBase64 encodes full 500x400 RGBA buffers cleanly across chunks', () => {
    const byteCount = MIXTEX_INPUT_WIDTH * MIXTEX_INPUT_HEIGHT * 4;
    const rgba = new Uint8Array(byteCount);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 255;
      rgba[i + 1] = (i >> 2) & 0xff;
      rgba[i + 2] = 128;
      rgba[i + 3] = 255;
    }

    const encoded = uint8ToBase64(rgba);
    const decoded = Uint8Array.from(Buffer.from(encoded, 'base64'));
    expect(decoded.length).toBe(byteCount);
    expect(decoded[0]).toBe(255);
    expect(decoded[5]).toBe(1);
    expect(decoded[byteCount - 1]).toBe(255);
  });

  test('recognizeFormulaLatex rejects browser inference without endpoint and parses endpoint responses', async () => {
    const samplePrepared = {
      rgbaBase64: uint8ToBase64(new Uint8Array(MIXTEX_INPUT_WIDTH * MIXTEX_INPUT_HEIGHT * 4)),
      pngBase64: 'iVBORw0KGgo=',
      width: MIXTEX_INPUT_WIDTH,
      height: MIXTEX_INPUT_HEIGHT,
    };

    await expect(
      recognizeFormulaLatex({
        prepared: samplePrepared,
        modelId: 'mixtex-onnx',
        endpointUrl: '',
      })
    ).rejects.toThrow('native app');

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ latex: '\\int_0^1 x^2\\,dx = \\frac{1}{3}' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    try {
      const result = await recognizeFormulaLatex({
        prepared: samplePrepared,
        modelId: 'mixtex-onnx',
        endpointUrl: 'http://127.0.0.1:8765/ocr',
        maxTokens: 296,
      });
      expect(result.source).toBe('endpoint');
      expect(result.latex).toBe('\\int_0^1 x^2\\,dx = \\frac{1}{3}');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
