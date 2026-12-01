import katex from 'katex';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Renders safe inline Markdown + KaTeX ($...$ and $$...$$) into HTML string.
 */
export function renderMarkdownWithKatex(input: string): string {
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

  return tokens
    .map((tok) => {
      if (tok.type === 'block-math') {
        try {
          return `<div class="my-1.5 overflow-x-auto">${katex.renderToString(tok.value, {
            displayMode: true,
            throwOnError: false,
          })}</div>`;
        } catch {
          return `<code>${escapeHtml(tok.value)}</code>`;
        }
      }
      if (tok.type === 'inline-math') {
        try {
          return katex.renderToString(tok.value, {
            displayMode: false,
            throwOnError: false,
          });
        } catch {
          return `<code>${escapeHtml(tok.value)}</code>`;
        }
      }
      // Minimal bold, italic, inline code, linebreaks
      let html = escapeHtml(tok.value);
      html = html.replace(/`([^`]+)`/g, '<code class="px-1 py-0.5 rounded bg-black/5 text-[0.9em]">$1</code>');
      html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      html = html.replace(/\n/g, '<br/>');
      return html;
    })
    .join('');
}

export function renderLatexOnly(latex: string, displayMode = true): string {
  try {
    return katex.renderToString(latex.trim() || '\\;', {
      displayMode,
      throwOnError: false,
    });
  } catch {
    return escapeHtml(latex);
  }
}
