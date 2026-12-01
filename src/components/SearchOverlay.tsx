import React, { useEffect, useState } from 'react';
import { BookOpen, Search, X } from 'lucide-react';
import type { SearchMatch } from '@/types/folio';
import { searchLibrary } from '@/lib/searchEngine';
import { useFolioStore } from '@/store/useFolioStore';

export const SearchOverlay: React.FC = () => {
  const open = useFolioStore((s) => s.searchOpen);
  const setOpen = useFolioStore((s) => s.setSearchOpen);
  const globalMode = useFolioStore((s) => s.searchGlobalMode);
  const activeDocHash = useFolioStore((s) => s.activeDocHash);
  const screen = useFolioStore((s) => s.screen);
  const openDocument = useFolioStore((s) => s.openDocument);
  const setCurrentPage = useFolioStore((s) => s.setCurrentPage);
  const setPendingSearchJump = useFolioStore((s) => s.setPendingSearchJump);

  const [query, setQuery] = useState('');
  const [scopeAll, setScopeAll] = useState(true);
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (open) {
      setScopeAll(globalMode || !activeDocHash || screen === 'desk');
    }
  }, [open, globalMode, activeDocHash, screen]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setMatches([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      void searchLibrary(trimmed, {
        onlyDocHash: scopeAll ? null : activeDocHash,
      }).then((res) => {
        if (!cancelled) {
          setMatches(res);
          setLoading(false);
        }
      });
    }, 90);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, scopeAll, activeDocHash, open]);

  if (!open) return null;

  const handleSelectMatch = async (m: SearchMatch) => {
    setPendingSearchJump({
      docHash: m.docHash,
      pageNum: m.pageNum,
      query: query.trim(),
    });
    if (m.docHash !== activeDocHash || screen !== 'reader') {
      await openDocument(m.docHash, m.pageNum);
    } else {
      setCurrentPage(m.docHash, m.pageNum);
    }
    setOpen(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-14 sm:pt-20 px-4 bg-black/35"
      onClick={() => setOpen(false)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl border folio-tray-shadow folio-radius-ui overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-ink)',
        }}
      >
        <div
          className="px-3.5 py-2.5 flex items-center gap-2 border-b"
          style={{ borderColor: 'var(--divider-hairline)' }}
        >
          <Search size={15} style={{ color: 'var(--text-muted)' }} />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              scopeAll
                ? 'Search across all lectures, worksheets & books…'
                : 'Search inside current document…'
            }
            className="flex-1 bg-transparent text-sm outline-none"
          />
          {activeDocHash && screen === 'reader' && (
            <button
              type="button"
              onClick={() => setScopeAll((v) => !v)}
              className="px-2 py-1 text-[11px] border folio-radius-ui cursor-pointer shrink-0"
              style={{
                backgroundColor: 'var(--bg-paper)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--accent)',
              }}
            >
              {scopeAll ? 'All Docs' : 'This Doc'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="w-6 h-6 flex items-center justify-center folio-radius-ui cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={14} />
          </button>
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-2 space-y-1">
          {!query.trim() && (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              Try searching <span className="font-medium">eigenvalues</span>,{' '}
              <span className="font-medium">Bellman</span>, or{' '}
              <span className="font-medium">typography</span>.
            </div>
          )}

          {query.trim() && !loading && matches.length === 0 && (
            <div className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              No matching passages found.
            </div>
          )}

          {matches.map((m, idx) => (
            <button
              key={`${m.docHash}-${m.pageNum}-${idx}`}
              type="button"
              onClick={() => void handleSelectMatch(m)}
              className="w-full text-left p-2.5 folio-radius-ui hover:bg-black/5 transition-colors flex flex-col gap-1 cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium flex items-center gap-1.5 truncate">
                  <BookOpen size={12} style={{ color: 'var(--accent)' }} />
                  {m.title}
                </span>
                <span
                  className="tabular-nums text-[11px] shrink-0"
                  style={{ color: 'var(--accent)' }}
                >
                  Page {m.pageNum}
                </span>
              </div>
              <p className="text-[11px] line-clamp-2" style={{ color: 'var(--text-muted)' }}>
                {m.snippet}
              </p>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
