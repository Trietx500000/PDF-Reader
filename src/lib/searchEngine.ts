import type { FolioDocumentMeta, SearchMatch } from '@/types/folio';
import * as storageMod from '@/lib/storage';
import { isTauriRuntime, loadAllSearchPages } from '@/lib/storage';

interface TauriSearchHit {
  doc_hash: string;
  title: string;
  page_num: number;
  snippet: string;
}

type StoredSearchPage = Awaited<ReturnType<typeof loadAllSearchPages>>[number];

interface IndexedSearchPageEntry {
  docHash: string;
  title: string;
  collection: string;
  pageNum: number;
  body: string;
  lowerBody: string;
  hay: string;
}

interface WebSearchIndex {
  version: number;
  pages: IndexedSearchPageEntry[];
  docPageIndices: Map<string, number[]>;
  asciiTrigrams: Map<number, number[]>;
  unicodeTrigrams: Map<string, number[]>;
}

let cachedWebSearchIndex: WebSearchIndex | null = null;

function readSearchIndexVersion(): number | null {
  const fn = (storageMod as { getSearchIndexVersion?: () => number }).getSearchIndexVersion;
  return typeof fn === 'function' ? fn() : null;
}

function addPosting(listMap: Map<number, number[]>, key: number, pageIdx: number): void {
  const list = listMap.get(key);
  if (!list) {
    listMap.set(key, [pageIdx]);
  } else if (list[list.length - 1] !== pageIdx) {
    list.push(pageIdx);
  }
}

function addUnicodePosting(listMap: Map<string, number[]>, key: string, pageIdx: number): void {
  const list = listMap.get(key);
  if (!list) {
    listMap.set(key, [pageIdx]);
  } else if (list[list.length - 1] !== pageIdx) {
    list.push(pageIdx);
  }
}

function buildWebSearchIndex(version: number, rawPages: StoredSearchPage[]): WebSearchIndex {
  const pages: IndexedSearchPageEntry[] = new Array(rawPages.length);
  const docPageIndices = new Map<string, number[]>();
  const asciiTrigrams = new Map<number, number[]>();
  const unicodeTrigrams = new Map<string, number[]>();

  for (let pageIdx = 0; pageIdx < rawPages.length; pageIdx++) {
    const page = rawPages[pageIdx];
    const lowerBody = page.body.toLowerCase();
    const hay = `${page.title.toLowerCase()} ${lowerBody}`;
    pages[pageIdx] = {
      docHash: page.docHash,
      title: page.title,
      collection: page.collection,
      pageNum: page.pageNum,
      body: page.body,
      lowerBody,
      hay,
    };

    let docList = docPageIndices.get(page.docHash);
    if (!docList) {
      docList = [];
      docPageIndices.set(page.docHash, docList);
    }
    docList.push(pageIdx);

    const hayLen = hay.length;
    for (let i = 0; i <= hayLen - 3; i++) {
      const c2 = hay.charCodeAt(i + 2);
      if (c2 <= 32) {
        i += 2;
        continue;
      }
      const c1 = hay.charCodeAt(i + 1);
      if (c1 <= 32) {
        i += 1;
        continue;
      }
      const c0 = hay.charCodeAt(i);
      if (c0 <= 32) {
        continue;
      }
      if (c0 < 1024 && c1 < 1024 && c2 < 1024) {
        addPosting(asciiTrigrams, (c0 << 20) | (c1 << 10) | c2, pageIdx);
      } else {
        addUnicodePosting(unicodeTrigrams, hay.slice(i, i + 3), pageIdx);
      }
    }
  }

  return {
    version,
    pages,
    docPageIndices,
    asciiTrigrams,
    unicodeTrigrams,
  };
}

function lookupTrigramPostings(index: WebSearchIndex, tri: string): number[] | undefined {
  const c0 = tri.charCodeAt(0);
  const c1 = tri.charCodeAt(1);
  const c2 = tri.charCodeAt(2);
  if (c0 <= 32 || c1 <= 32 || c2 <= 32) return undefined;
  if (c0 < 1024 && c1 < 1024 && c2 < 1024) {
    return index.asciiTrigrams.get((c0 << 20) | (c1 << 10) | c2);
  }
  return index.unicodeTrigrams.get(tri);
}

function buildMatchFromEntry(entry: IndexedSearchPageEntry, firstTerm: string): SearchMatch {
  const firstIdx = entry.lowerBody.indexOf(firstTerm);
  let snippet = '';
  if (firstIdx >= 0) {
    const start = Math.max(0, firstIdx - 42);
    const end = Math.min(entry.body.length, firstIdx + 95);
    snippet =
      (start > 0 ? '…' : '') +
      entry.body.slice(start, end).trim() +
      (end < entry.body.length ? '…' : '');
  } else {
    snippet = entry.body.slice(0, 110);
  }

  return {
    docHash: entry.docHash,
    title: entry.title,
    collection: entry.collection,
    pageNum: entry.pageNum,
    snippet,
  };
}

function queryWebSearchIndex(
  index: WebSearchIndex,
  terms: string[],
  onlyDocHash: string | null | undefined,
  limit: number
): SearchMatch[] {
  if (terms.length === 0 || limit <= 0 || index.pages.length === 0) return [];

  let candidateList: number[] | null = null;
  if (onlyDocHash) {
    const docList = index.docPageIndices.get(onlyDocHash);
    if (!docList || docList.length === 0) return [];
    candidateList = docList;
  }

  for (const term of terms) {
    if (term.length < 3) continue;
    const mid = Math.floor((term.length - 3) / 2);
    const offsets =
      term.length === 3 ? [0] : term.length <= 5 ? [0, term.length - 3] : [0, mid, term.length - 3];
    for (const off of offsets) {
      const tri = term.slice(off, off + 3);
      const postings = lookupTrigramPostings(index, tri);
      if (!postings || postings.length === 0) return [];
      if (!candidateList || postings.length < candidateList.length) {
        candidateList = postings;
      }
    }
  }

  const results: SearchMatch[] = [];
  const firstTerm = terms[0];

  if (candidateList) {
    for (let i = 0; i < candidateList.length; i++) {
      const entry = index.pages[candidateList[i]];
      if (onlyDocHash && entry.docHash !== onlyDocHash) continue;
      let matchesAll = true;
      for (let t = 0; t < terms.length; t++) {
        if (!entry.hay.includes(terms[t])) {
          matchesAll = false;
          break;
        }
      }
      if (!matchesAll) continue;
      results.push(buildMatchFromEntry(entry, firstTerm));
      if (results.length >= limit) break;
    }
    return results;
  }

  for (let i = 0; i < index.pages.length; i++) {
    const entry = index.pages[i];
    if (onlyDocHash && entry.docHash !== onlyDocHash) continue;
    let matchesAll = true;
    for (let t = 0; t < terms.length; t++) {
      if (!entry.hay.includes(terms[t])) {
        matchesAll = false;
        break;
      }
    }
    if (!matchesAll) continue;
    results.push(buildMatchFromEntry(entry, firstTerm));
    if (results.length >= limit) break;
  }
  return results;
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

  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const hits = await invoke<TauriSearchHit[]>('search_library_fts', {
        query: trimmed,
        limit,
        docHash: opts?.onlyDocHash ?? null,
      });
      const mapped: SearchMatch[] = [];
      for (const h of hits) {
        if (opts?.onlyDocHash && h.doc_hash !== opts.onlyDocHash) continue;
        mapped.push({
          docHash: h.doc_hash,
          title: h.title,
          collection: '',
          pageNum: h.page_num,
          snippet: h.snippet.replace(/\[\[|\]\]/g, ''),
        });
        if (mapped.length >= limit) break;
      }
      return mapped;
    } catch {
      // fall through to JS index
    }
  }

  const terms = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];

  const version = readSearchIndexVersion();
  if (version !== null) {
    let index = cachedWebSearchIndex;
    if (!index || index.version !== version) {
      const allPages = await loadAllSearchPages();
      index = buildWebSearchIndex(version, allPages);
      if (readSearchIndexVersion() === version) {
        cachedWebSearchIndex = index;
      }
    }
    return queryWebSearchIndex(index, terms, opts?.onlyDocHash, limit);
  }

  const allPages = await loadAllSearchPages();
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
