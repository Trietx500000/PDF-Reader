import katex from 'katex';

const MAX_RENDER_INPUT = 50_000;
const MAX_KATEX_CACHE = 256;
const KATEX_SAFE_OPTS = {
  throwOnError: false,
  trust: false,
  maxExpand: 100,
  maxSize: 20,
} as const;

const markdownKatexCache = new Map<string, string>();
const latexOnlyCache = new Map<string, string>();

function getCached(cache: Map<string, string>, key: string): string | undefined {
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function setCached(cache: Map<string, string>, key: string, value: string): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_KATEX_CACHE) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, value);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Renders safe inline Markdown + KaTeX ($...$ and $$...$$) into HTML string.
 */
export function renderMarkdownWithKatex(rawInput: string): string {
  const input =
    rawInput.length > MAX_RENDER_INPUT ? rawInput.slice(0, MAX_RENDER_INPUT) : rawInput;
  const cached = getCached(markdownKatexCache, input);
  if (cached !== undefined) return cached;
  const tokens: { type: 'text' | 'inline-math' | 'block-math'; value: string }[] = [];
  let i = 0;

  while (i < input.length) {
    if (input[i] === '$' && input[i + 1] === '$') {
      const end = input.indexOf('$$', i + 2);
      if (end !== -1) {
        tokens.push({ type: 'block-math', value: input.slice(i + 2, end).trim() });
        i = end + 2;
        continue;
      }
      // Unclosed $$ — consume both characters as plain text so it doesn't fall through as empty inline math
      tokens.push({ type: 'text', value: '$$' });
      i += 2;
      continue;
    }
    if (input[i] === '$') {
      const end = input.indexOf('$', i + 1);
      if (end !== -1 && !input.slice(i + 1, end).includes('\n')) {
        tokens.push({ type: 'inline-math', value: input.slice(i + 1, end).trim() });
        i = end + 1;
        continue;
      }
    }
    const nextDollar = input.indexOf('$', i + 1);
    const end = nextDollar === -1 ? input.length : nextDollar;
    tokens.push({ type: 'text', value: input.slice(i, end) });
    i = end;
  }

  const html = tokens
    .map((tok) => {
      if (tok.type === 'block-math') {
        try {
          return `<div class="my-1.5 overflow-x-auto">${katex.renderToString(tok.value || '\\;', {
            displayMode: true,
            ...KATEX_SAFE_OPTS,
          })}</div>`;
        } catch {
          return `<code>${escapeHtml(tok.value)}</code>`;
        }
      }
      if (tok.type === 'inline-math') {
        try {
          return katex.renderToString(tok.value || '\\;', {
            displayMode: false,
            ...KATEX_SAFE_OPTS,
          });
        } catch {
          return `<code>${escapeHtml(tok.value)}</code>`;
        }
      }
      // Protect inline code spans before applying **bold** / *italic* so `a * b * c` stays intact
      const codeSpans: string[] = [];
      let html = escapeHtml(tok.value).replace(/`([^`]+)`/g, (_m, code) => {
        const idx = codeSpans.length;
        codeSpans.push(`<code class="px-1 py-0.5 rounded bg-black/5 text-[0.9em]">${code}</code>`);
        return `\u0000CODE_${idx}\u0000`;
      });
      html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      html = html.replace(/\n/g, '<br/>');
      html = html.replace(/\u0000CODE_(\d+)\u0000/g, (_m, n) => codeSpans[Number(n)] ?? '');
      return html;
    })
    .join('');
  setCached(markdownKatexCache, input, html);
  return html;
}

export function renderLatexOnly(latex: string, displayMode = true): string {
  const capped = latex.length > MAX_RENDER_INPUT ? latex.slice(0, MAX_RENDER_INPUT) : latex;
  const cacheKey = `${displayMode ? '1' : '0'}:${capped}`;
  const cached = getCached(latexOnlyCache, cacheKey);
  if (cached !== undefined) return cached;
  let rendered: string;
  try {
    rendered = katex.renderToString(capped.trim() || '\\;', {
      displayMode,
      ...KATEX_SAFE_OPTS,
    });
  } catch {
    rendered = escapeHtml(capped);
  }
  setCached(latexOnlyCache, cacheKey, rendered);
  return rendered;
}
