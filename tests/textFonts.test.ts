import { describe, expect, test } from 'bun:test';
import {
  resolveExportFontFamily,
  resolveTextFontFamily,
  shouldRasterizeStyledFont,
  TEXT_FONT_OPTIONS,
} from '@/lib/textFonts';

describe('textFonts registry', () => {
  test('contains 9 unique fonts across Core, Academic & Form, and Handwriting groups', () => {
    expect(TEXT_FONT_OPTIONS.length).toBe(9);
    const ids = new Set(TEXT_FONT_OPTIONS.map((o) => o.id));
    expect(ids.size).toBe(9);

    const groups = new Set(TEXT_FONT_OPTIONS.map((o) => o.group));
    expect(groups.has('Core')).toBe(true);
    expect(groups.has('Academic & Form')).toBe(true);
    expect(groups.has('Handwriting')).toBe(true);
  });

  test('resolves viewport and export families cleanly with safe fallback', () => {
    expect(resolveTextFontFamily('patrick')).toContain('Patrick Hand');
    expect(resolveExportFontFamily('patrick')).toContain('Patrick Hand');
    expect(resolveTextFontFamily('garamond')).toContain('EB Garamond');
    expect(resolveTextFontFamily('caveat')).toContain('Caveat');
    expect(resolveTextFontFamily('shantell')).toContain('Shantell Sans');
    expect(resolveTextFontFamily('courier')).toContain('Courier Prime');
    expect(resolveTextFontFamily('stix')).toContain('STIX Two Text');

    expect(resolveTextFontFamily('unknown-legacy-font')).toBe('var(--font-ui)');
    expect(resolveTextFontFamily(undefined)).toBe('var(--font-ui)');
  });

  test('marks custom web fonts for glyph-preserving PDF rasterization', () => {
    expect(shouldRasterizeStyledFont('sans')).toBe(false);
    expect(shouldRasterizeStyledFont('serif')).toBe(false);
    expect(shouldRasterizeStyledFont('mono')).toBe(false);

    for (const styled of ['patrick', 'caveat', 'shantell', 'courier', 'garamond', 'stix']) {
      expect(shouldRasterizeStyledFont(styled)).toBe(true);
    }
  });
});
