import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, FileText, Search, X } from 'lucide-react';
import type { SearchMatch } from '@/types/folio';
import { searchLibrary, searchLibraryMetadata } from '@/lib/searchEngine';
import { useFolioStore } from '@/store/useFolioStore';
import { ModalShell } from '@/components/ModalShell';

export const SearchOverlay: React.FC = () => {
  const open = useFolioStore((s) => s.searchOpen);
  const [query, setQuery] = useState('');
  if (!open) return null;
  return <SearchOverlayInner query={query} setQuery={setQuery} />;
};

const SearchOverlayInner: React.FC<{
  query: string;
  setQuery: React.Dispatch<React.SetStateAction<string>>;
}> = ({ query, setQuery }) => {
  const setOpen = useFolioStore((s) => s.setSearchOpen);
  const globalMode = useFolioStore((s) => s.searchGlobalMode);
  const initialQuery = useFolioStore((s) => s.searchInitialQuery);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const library = useFolioStore((s) => s.library);
  const screen = useFolioStore((s) => s.screen);
  const openDocument = useFolioStore((s) => s.openDocument);
  const setCurrentPage = useFolioStore((s) => s.setCurrentPage);
  const setPendingSearchJump = useFolioStore((s) => s.setPendingSearchJump);

  const [scopeAll, setScopeAll] = useState(
    () => globalMode || !activeDocHash || screen === 'desk'
  );
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [loading, setLoading] = useState(false);
  const resultsContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setScopeAll(globalMode || !activeDocHash || screen === 'desk');
    if (initialQuery) setQuery(initialQuery);
    setActiveIdx(0);
  }, [globalMode, activeDocHash, screen, initialQuery, setQuery]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setMatches([]);
      setLoading(false);
      setActiveIdx(0);
      return;
    }
    let cancelled = false;
    const targetDoc = scopeAll ? null : activeDocHash;
    const titleHits = searchLibraryMetadata(library, trimmed, {
      onlyDocHash: targetDoc,
    });
    setMatches(titleHits);
    setActiveIdx(0);
    setLoading(true);
    const timer = setTimeout(() => {
      void searchLibrary(trimmed, {
        onlyDocHash: targetDoc,
      })
        .then((pageHits) => {
          if (cancelled) return;
          const seen = new Set(titleHits.map((m) => `${m.docHash}:${m.pageNum}`));
          const dedupedPages = pageHits.filter(
            (m) => !seen.has(`${m.docHash}:${m.pageNum}`)
          );
          setMatches([...titleHits, ...dedupedPages]);
          setLoading(false);
        })
        .catch(() => {
          if (!cancelled) setLoading(false);
        });
    }, 90);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, scopeAll, activeDocHash, library]);

  useEffect(() => {
    const container = resultsContainerRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-search-idx="${activeIdx}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, matches.length]);

  const handleSelectMatch = async (m: SearchMatch) => {
    if (m.isTitleMatch) {
      setPendingSearchJump(null);
    } else {
      setPendingSearchJump({
        docHash: m.docHash,
        pageNum: m.pageNum,
        query: query.trim(),
      });
    }
    if (m.docHash !== activeDocHash || screen !== 'reader') {
      await openDocument(m.docHash, m.isTitleMatch ? undefined : m.pageNum);
    } else if (!m.isTitleMatch) {
      setCurrentPage(m.docHash, m.pageNum);
    }
    setOpen(false);
  };

  return (
    <ModalShell
      open
      onClose={() => setOpen(false)}
      ariaLabel="Search documents and passages"
      align="top"
      maxWidthClass="max-w-xl"
    >
      <div
        className="px-4 py-3 flex items-center gap-2.5 border-b shrink-0"
        style={{ borderColor: 'var(--divider-hairline)' }}
      >
        <Search size={16} style={{ color: 'var(--text-muted)' }} />
        <input
          autoFocus
          type="text"
          value={query}
          aria-label="Search query"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && matches.length > 0) {
              e.preventDefault();
              setActiveIdx((i) => (i + 1) % matches.length);
            } else if (e.key === 'ArrowUp' && matches.length > 0) {
              e.preventDefault();
              setActiveIdx((i) => (i - 1 + matches.length) % matches.length);
            } else if (e.key === 'Enter' && matches[activeIdx]) {
              e.preventDefault();
              void handleSelectMatch(matches[activeIdx]);
            }
          }}
          placeholder={
            scopeAll
              ? 'Search PDF name or text across all lectures & books…'
              : 'Search in current document…'
          }
          className="flex-1 bg-transparent text-sm outline-none"
        />
        {activeDocHash && screen === 'reader' && (
          <button
            type="button"
            onClick={() => setScopeAll((v) => !v)}
            className="folio-hover px-2.5 py-1 text-xs font-medium folio-radius-control cursor-pointer shrink-0"
            style={{
              backgroundColor: 'var(--bg-paper)',
              color: 'var(--accent)',
            }}
          >
            {scopeAll ? 'All Docs' : 'This Doc'}
          </button>
        )}
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close search"
          className="folio-hover w-7 h-7 flex items-center justify-center folio-radius-pill cursor-pointer"
          style={{ color: 'var(--text-muted)' }}
        >
          <X size={15} />
        </button>
      </div>

      <div ref={resultsContainerRef} className="max-h-[56vh] overflow-y-auto p-2 space-y-1">
        {!query.trim() && (
          <div className="py-8 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
            {library.length > 0
              ? `Search titles or passages across ${library.length} ${library.length === 1 ? 'document' : 'documents'}. Use ↑ / ↓ and Enter.`
              : 'Type a keyword or phrase to search.'}
          </div>
        )}

        {query.trim() && !loading && matches.length === 0 && (
          <div className="py-8 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
            No matching documents or passages found.
          </div>
        )}

        {matches.map((m, idx) => {
          const isActive = idx === activeIdx;
          return (
            <button
              key={`${m.docHash}-${m.isTitleMatch ? 'doc' : m.pageNum}-${idx}`}
              type="button"
              data-search-idx={idx}
              onMouseEnter={() => setActiveIdx(idx)}
              onClick={() => void handleSelectMatch(m)}
              className="folio-hover w-full text-left p-2.5 folio-radius-control transition-colors flex flex-col gap-1 cursor-pointer"
              style={{
                backgroundColor: isActive ? 'var(--surface-hover)' : 'transparent',
              }}
            >
              <div className="flex items-center justify-between gap-2 text-[13px]">
                <span className="font-medium flex items-center gap-1.5 truncate">
                  {m.isTitleMatch ? (
                    <FileText size={13} style={{ color: 'var(--accent)' }} />
                  ) : (
                    <BookOpen size={13} style={{ color: 'var(--accent)' }} />
                  )}
                  {m.title}
                </span>
                <span
                  className="tabular-nums text-xs shrink-0"
                  style={{ color: 'var(--accent)' }}
                >
                  {m.isTitleMatch
                    ? 'Document'
                    : `${library.find((d) => d.docHash === m.docHash)?.format === 'epub' ? 'Chapter' : 'Page'} ${m.pageNum}`}
                </span>
              </div>
              <p
                className="folio-font-reading text-xs line-clamp-2"
                style={{ color: 'var(--text-muted)' }}
              >
                {m.snippet}
              </p>
            </button>
          );
        })}
      </div>
    </ModalShell>
  );
};
