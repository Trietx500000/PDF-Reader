import { describe, expect, test } from 'bun:test';
import {
  FALLBACK_OCR_MODELS,
  MIXTEX_ONNX_SPEC,
  filterOcrCatalog,
  formatModelBytes,
  summarizeInspection,
  validateLocalEndpointUrl,
  type OcrModelInspection,
} from '@/lib/ocrModels';
import { DEFAULT_PREFERENCES } from '@/lib/themes';

describe('OCR model catalog manifest & browser filtering', () => {
  test('catalog includes English default book OCR, language packs, and MixTeX ONNX with valid URLs', () => {
    expect(FALLBACK_OCR_MODELS.length).toBeGreaterThanOrEqual(10);
    const enLite = FALLBACK_OCR_MODELS.find((m) => m.id === 'ppocr-en-lite');
    expect(enLite).toBeDefined();
    expect(enLite?.category).toBe('text');
    expect(enLite?.recommended).toBe(true);

    const sum = MIXTEX_ONNX_SPEC.files.reduce((acc, f) => acc + f.expectedBytes, 0);
    expect(sum).toBe(MIXTEX_ONNX_SPEC.totalBytes);
    expect(MIXTEX_ONNX_SPEC.totalBytes).toBe(427_835_689);

    for (const model of FALLBACK_OCR_MODELS) {
      for (const file of model.files) {
        expect(file.url.startsWith('https://huggingface.co/')).toBe(true);
        expect(file.name.includes('/')).toBe(false);
        expect(file.name.includes('..')).toBe(false);
        if (file.sha256 !== null) {
          expect(/^[0-9a-f]{64}$/.test(file.sha256)).toBe(true);
        }
      }
    }
  });

  test('filterOcrCatalog filters by category, search query, and installed status', () => {
    const mathOnly = filterOcrCatalog(FALLBACK_OCR_MODELS, { category: 'math', query: '' });
    expect(mathOnly.map((m) => m.id)).toEqual(['mixtex-onnx']);

    const english = filterOcrCatalog(FALLBACK_OCR_MODELS, { category: 'text', query: 'english' });
    expect(english.some((m) => m.id === 'ppocr-en-lite')).toBe(true);
    expect(english.some((m) => m.id === 'ppocr-en-v5')).toBe(true);

    const installed = filterOcrCatalog(FALLBACK_OCR_MODELS, {
      category: 'all',
      query: '',
      installedOnly: true,
      inspectionById: {
        'ppocr-en-lite': {
          modelId: 'ppocr-en-lite',
          directory: '/models/ppocr-en-lite',
          status: 'installed',
          installedBytes: 10_262_177,
          expectedBytes: 10_262_177,
          files: [],
        },
      },
    });
    expect(installed.map((m) => m.id)).toEqual(['ppocr-en-lite']);
  });

  test('formatModelBytes renders binary units consistently', () => {
    expect(formatModelBytes(0)).toBe('0 B');
    expect(formatModelBytes(512)).toBe('512 B');
    expect(formatModelBytes(2048)).toBe('2.0 KiB');
    expect(formatModelBytes(427_835_709)).toBe('408.0 MiB');
  });

  test('validateLocalEndpointUrl enforces http(s), forbids credentials, and warns on non-loopback', () => {
    expect(validateLocalEndpointUrl('   ')).toEqual({
      valid: true,
      normalized: '',
      isLoopback: true,
    });

    const loopback = validateLocalEndpointUrl('http://127.0.0.1:8765/ocr/');
    expect(loopback.valid).toBe(true);
    expect(loopback.isLoopback).toBe(true);
    expect(loopback.normalized).toBe('http://127.0.0.1:8765/ocr');
    expect(loopback.warning).toBeUndefined();

    const remote = validateLocalEndpointUrl('https://ocr.internal.lab/api');
    expect(remote.valid).toBe(true);
    expect(remote.isLoopback).toBe(false);
    expect(remote.warning).toBeDefined();

    expect(validateLocalEndpointUrl('javascript:alert(1)').valid).toBe(false);
    expect(validateLocalEndpointUrl('http://user:pass@127.0.0.1:8765/ocr').valid).toBe(false);
    expect(validateLocalEndpointUrl('not-a-url').valid).toBe(false);
  });

  test('summarizeInspection counts required ready files and checksum mismatches', () => {
    const emptySummary = summarizeInspection(MIXTEX_ONNX_SPEC, null);
    expect(emptySummary.progressPct).toBe(0);
    expect(emptySummary.presentRequiredCount).toBe(0);
    expect(emptySummary.totalRequiredCount).toBe(8);

    const partialInspection: OcrModelInspection = {
      modelId: 'mixtex-onnx',
      directory: '/folio-storage/models/mixtex-onnx',
      status: 'corrupt',
      installedBytes: 112_644_339,
      expectedBytes: MIXTEX_ONNX_SPEC.totalBytes,
      files: [
        {
          name: 'encoder_model.onnx',
          exists: true,
          sizeBytes: 112_644_339,
          expectedBytes: 112_644_339,
          checksumOk: true,
        },
        {
          name: 'decoder_model.onnx',
          exists: true,
          sizeBytes: 100,
          expectedBytes: 312_588_361,
          checksumOk: false,
        },
      ],
    };

    const partial = summarizeInspection(MIXTEX_ONNX_SPEC, partialInspection);
    expect(partial.presentRequiredCount).toBe(1);
    expect(partial.corruptCount).toBe(1);
    expect(partial.progressPct).toBe(26);
  });

  test('DEFAULT_PREFERENCES includes valid OCR defaults', () => {
    expect(DEFAULT_PREFERENCES.activeOcrModelId).toBe('mixtex-onnx');
    expect(DEFAULT_PREFERENCES.activeTextOcrModelId).toBe('ppocr-en-lite');
    expect(DEFAULT_PREFERENCES.ocrCustomModelPath).toBeNull();
    expect(DEFAULT_PREFERENCES.ocrMaxTokens).toBe(296);
    expect(DEFAULT_PREFERENCES.ocrLocalEndpointUrl).toBe('');
  });
});
