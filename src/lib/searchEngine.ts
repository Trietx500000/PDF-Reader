import type { SearchMatch } from '@/types/folio';
import { isTauriRuntime, loadAllSearchPages } from '@/lib/storage';

interface TauriSearchHit {
  doc_hash: string;
  title: string;
  page_num: number;
  snippet: string;
}

export async function searchLibrary(
  query: string,
  opts?: { onlyDocHash?: string | null; limit?: number }
): Promise<SearchMatch[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const limit = opts?.limit ?? 40;

  if (isTauriRuntime() && !opts?.onlyDocHash) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const hits = await invoke<TauriSearchHit[]>('search_library_fts', {
        query: trimmed,
        limit,
      });
      return hits.map((h) => ({
        docHash: h.doc_hash,
        title: h.title,
        collection: '',
        pageNum: h.page_num,
        snippet: h.snippet.replace(/\[\[|\]\]/g, ''),
      }));
    } catch {
      // fall through to JS index
    }
  }

  const allPages = await loadAllSearchPages();
  const terms = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  const results: SearchMatch[] = [];

  for (const page of allPages) {
    if (opts?.onlyDocHash && page.docHash !== opts.onlyDocHash) continue;
    const hay = `${page.title} ${page.body}`.toLowerCase();
    const matchesAll = terms.every((t) => hay.includes(t));
    if (!matchesAll) continue;

    const lowerBody = page.body.toLowerCase();
    const firstIdx = lowerBody.indexOf(terms[0]);
    let snippet = '';
    if (firstIdx >= 0) {
      const start = Math.max(0, firstIdx - 42);
      const end = Math.min(page.body.length, firstIdx + 95);
      snippet =
        (start > 0 ? '…' : '') +
        page.body.slice(start, end).trim() +
        (end < page.body.length ? '…' : '');
    } else {
      snippet = page.body.slice(0, 110);
    }

    results.push({
      docHash: page.docHash,
      title: page.title,
      collection: page.collection,
      pageNum: page.pageNum,
      snippet,
    });
    if (results.length >= limit) break;
  }

  return results;
}
