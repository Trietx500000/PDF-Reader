import { describe, expect, test } from 'bun:test';
import { computeDocumentFingerprint } from '@/lib/fingerprint';
import {
  computePageFilterStyle,
  DEFAULT_PREFERENCES,
  FOLIO_THEMES,
  getPenSet,
  getThemeById,
} from '@/lib/themes';

describe('document fingerprinting', () => {
  test('is deterministic for identical bytes', async () => {
    const a = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const b = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await computeDocumentFingerprint(a)).toBe(await computeDocumentFingerprint(b));
  });

  test('differentiates files with identical first 64KB but different byte sizes', async () => {
    const prefix = new Uint8Array(65536).fill(42);
    const larger = new Uint8Array(65540).fill(42);
    expect(await computeDocumentFingerprint(prefix)).not.toBe(
      await computeDocumentFingerprint(larger)
    );
  });
});

describe('themes and optical filters', () => {
  test('ships 10 curated themes and valid fallback resolution', () => {
    expect(FOLIO_THEMES.length).toBe(10);
    expect(getThemeById('warm-washi').id).toBe('warm-washi');
    expect(getThemeById('tokyo-midnight').isDark).toBe(true);
    expect(getPenSet('academic').coral).toBe('#C84B31');
  });

  test('computePageFilterStyle produces expected filter modes', () => {
    const original = computePageFilterStyle({
      ...DEFAULT_PREFERENCES,
      syncPageToTheme: false,
      warmth: 0,
      opticalFilter: 'original',
    });
    expect(original.isDarkPage).toBe(false);
    expect(original.filter).toBe('none');

    const dark = computePageFilterStyle({
      ...DEFAULT_PREFERENCES,
      syncPageToTheme: false,
      opticalFilter: 'smartDark',
    });
    expect(dark.isDarkPage).toBe(true);
    expect(dark.filter).toContain('invert(');
  });
});
