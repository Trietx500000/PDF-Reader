import { describe, expect, test } from 'bun:test';
import { renderLatexOnly, renderMarkdownWithKatex } from '@/lib/mathRender';

describe('mathRender XSS safety and formatting', () => {
  test('escapes raw HTML tags in prose and code spans while formatting markdown', () => {
    const out = renderMarkdownWithKatex(
      'Check <img src=x onerror="alert(1)"> and **bold** and `a * b`'
    );
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img');
    expect(out).toContain('<strong>bold</strong>');
    expect(out).toContain('a * b</code>');
  });

  test('renders inline and block KaTeX cleanly and caps extreme inputs', () => {
    const inlineOut = renderMarkdownWithKatex('Energy $E = mc^2$');
    expect(inlineOut).toContain('katex');

    const blockOut = renderMarkdownWithKatex('$$\\int_0^1 x\\,dx$$');
    expect(blockOut).toContain('katex-display');

    const latexOut = renderLatexOnly('\\frac{a}{b}', true);
    expect(latexOut).toContain('katex');

    // Oversized input is bounded without crashing
    const huge = 'x'.repeat(60_000);
    expect(renderMarkdownWithKatex(huge).length).toBeLessThan(60_000);
  });

  test('caches repeated renders while differentiating displayMode', () => {
    const inline1 = renderLatexOnly('\\alpha + \\beta', false);
    const inline2 = renderLatexOnly('\\alpha + \\beta', false);
    const block = renderLatexOnly('\\alpha + \\beta', true);
    expect(inline2).toBe(inline1);
    expect(block).toContain('katex-display');
    expect(inline1).not.toContain('katex-display');

    const md1 = renderMarkdownWithKatex('Test $a^2 + b^2 = c^2$');
    const md2 = renderMarkdownWithKatex('Test $a^2 + b^2 = c^2$');
    expect(md2).toBe(md1);
  });
});
