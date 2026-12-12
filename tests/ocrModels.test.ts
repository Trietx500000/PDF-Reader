import { describe, expect, test } from 'bun:test';
import {
  FALLBACK_OCR_MODELS,
  MIXTEX_ONNX_SPEC,
  formatModelBytes,
  summarizeInspection,
  validateLocalEndpointUrl,
  type OcrModelInspection,
} from '@/lib/ocrModels';
import { DEFAULT_PREFERENCES } from '@/lib/themes';

describe('MixTeX OCR model catalog manifest', () => {
  test('catalog matches MixTeX ONNX byte total and valid Hugging Face URLs', () => {
    expect(FALLBACK_OCR_MODELS.length).toBe(1);
    const sum = MIXTEX_ONNX_SPEC.files.reduce((acc, f) => acc + f.expectedBytes, 0);
    expect(sum).toBe(MIXTEX_ONNX_SPEC.totalBytes);
    expect(MIXTEX_ONNX_SPEC.totalBytes).toBe(427_835_689);

    for (const file of MIXTEX_ONNX_SPEC.files) {
      expect(file.url.startsWith('https://huggingface.co/malsuryc/MixTex-ZhEn-Latex-OCR-onnx/')).toBe(true);
      expect(file.name.includes('/')).toBe(false);
      expect(file.name.includes('..')).toBe(false);
      if (file.sha256 !== null) {
        expect(/^[0-9a-f]{64}$/.test(file.sha256)).toBe(true);
      }
    }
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
    expect(DEFAULT_PREFERENCES.ocrCustomModelPath).toBeNull();
    expect(DEFAULT_PREFERENCES.ocrMaxTokens).toBe(296);
    expect(DEFAULT_PREFERENCES.ocrLocalEndpointUrl).toBe('');
  });
});
