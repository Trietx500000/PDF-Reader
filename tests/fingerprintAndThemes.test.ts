import { describe, expect, test } from 'bun:test';
import {
  computeDocumentFingerprint,
  computeLegacyDocumentFingerprint,
} from '@/lib/fingerprint';
import {
  computePageFilterStyle,
  DEFAULT_PREFERENCES,
  FOLIO_THEMES,
  getPenSet,
  getThemeById,
  resolveStrokeDisplayColor,
} from '@/lib/themes';

function contrastRatio(hexA: string, hexB: string): number {
  const lum = (hex: string) => {
    const c = hex.replace('#', '');
    const ch = [0, 2, 4].map((i) => {
      const v = parseInt(c.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const l1 = lum(hexA);
  const l2 = lum(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('document fingerprinting', () => {
  test('is deterministic for identical bytes', async () => {
    const a = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const b = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await computeDocumentFingerprint(a)).toBe(await computeDocumentFingerprint(b));
  });

  test('differentiates files with identical first 64KB and identical byte sizes when content differs past 64KB', async () => {
    const a = new Uint8Array(72_000).fill(42);
    const b = new Uint8Array(72_000).fill(42);
    b[70_000] = 99;

    // Legacy 64 KB prefix hash would collide on these two distinct payloads
    expect(await computeLegacyDocumentFingerprint(a)).toBe(
      await computeLegacyDocumentFingerprint(b)
    );
    // Full-file SHA-256 strictly separates them
    const fullA = await computeDocumentFingerprint(a);
    const fullB = await computeDocumentFingerprint(b);
    expect(fullA.length).toBe(64);
    expect(fullA).not.toBe(fullB);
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

  test('all 10 themes meet WCAG 2.2 AA (>= 4.5:1) for onAccent, ink, and muted tokens', () => {
    for (const theme of FOLIO_THEMES) {
      const t = theme.tokens;
      expect(contrastRatio(t.onAccent, t.accent)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.ink, t.paper)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.ink, t.surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.muted, t.desk)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.muted, t.surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(t.accent, t.surface)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('resolveStrokeDisplayColor adapts ink across light and dark surfaces', () => {
    const lightInk = resolveStrokeDisplayColor(
      { color: '#1E1D1A', tool: 'fine', inkRole: 'fine' },
      false,
      'warm-washi',
      'academic'
    );
    const darkInk = resolveStrokeDisplayColor(
      { color: '#1E1D1A', tool: 'fine', inkRole: 'fine' },
      true,
      'cyanotype',
      'academic'
    );
    expect(contrastRatio(lightInk, '#FCFBF8')).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(darkInk, '#102030')).toBeGreaterThanOrEqual(7);

    // Legacy stroke without inkRole still flips cleanly
    const legacyOnDark = resolveStrokeDisplayColor(
      { color: '#1E1D1A', tool: 'fine' },
      true,
      'kyoto-moss',
      'academic'
    );
    expect(contrastRatio(legacyOnDark, '#161A18')).toBeGreaterThanOrEqual(7);
  });
});
