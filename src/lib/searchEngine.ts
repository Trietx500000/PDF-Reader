import type { FolioDocumentMeta, SearchMatch } from '@/types/folio';
import { isTauriRuntime, loadAllSearchPages } from '@/lib/storage';

interface TauriSearchHit {
  doc_hash: string;
  title: string;
  page_num: number;
  snippet: string;
}

function normalizeForSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[_\-./\\]+/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Matches PDF titles, raw filenames (with or without .pdf), and collections directly
 * from the active library—independent of whether the full-text page index is populated.
 */
export function searchLibraryMetadata(
  library: FolioDocumentMeta[],
  query: string,
  opts?: { onlyDocHash?: string | null; limit?: number }
): SearchMatch[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const limit = opts?.limit ?? 12;

  const rawLower = trimmed.toLowerCase();
  const normTerms = normalizeForSearch(trimmed).split(' ').filter(Boolean);
  if (normTerms.length === 0) return [];

  const scored: { score: number; match: SearchMatch }[] = [];

  for (const doc of library) {
    if (opts?.onlyDocHash && doc.docHash !== opts.onlyDocHash) continue;

    const rawHay = `${doc.title} ${doc.fileName} ${doc.collection}`.toLowerCase();
    const normTitle = normalizeForSearch(doc.title);
    const normFile = normalizeForSearch(doc.fileName);
    const normCol = normalizeForSearch(doc.collection);
    const combinedNorm = `${normTitle} ${normFile} ${normCol}`;

    const matches =
      normTerms.every((t) => combinedNorm.includes(t)) || rawHay.includes(rawLower);
    if (!matches) continue;

    let score = 1;
    if (
      normTitle === normTerms.join(' ') ||
      doc.fileName.toLowerCase() === rawLower ||
      normFile === normTerms.join(' ')
    ) {
      score = 100;
    } else if (
      normTitle.startsWith(normTerms[0]) ||
      normFile.startsWith(normTerms[0]) ||
      doc.fileName.toLowerCase().startsWith(rawLower)
    ) {
      score = 50;
    }

    const colLabel = doc.collection ? ` · ${doc.collection}` : '';
    const unit = doc.format === 'epub' ? 'chapter' : 'page';
    scored.push({
      score,
      match: {
        docHash: doc.docHash,
        title: doc.title,
        fileName: doc.fileName,
        collection: doc.collection,
        pageNum: Math.max(1, doc.currentPage || 1),
        snippet: `${doc.fileName}${colLabel} · ${doc.pageCount} ${unit}${doc.pageCount === 1 ? '' : 's'}`,
        isTitleMatch: true,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.match);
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
