import { beforeEach, describe, expect, test } from 'bun:test';
import { searchLibraryMetadata } from '@/lib/searchEngine';
import { sortLibraryDocs } from '@/lib/storage';
import { useFolioStore } from '@/store/useFolioStore';
import type { FolioDocumentMeta } from '@/types/folio';

function makeDoc(
  docHash: string,
  title: string,
  fileName: string,
  lastOpenedAt: number,
  sortOrder?: number
): FolioDocumentMeta {
  return {
    docHash,
    title,
    fileName,
    collection: 'Algorithms',
    pageCount: 12,
    aspectRatio: 0.77,
    fileSize: 1024,
    lastOpenedAt,
    addedAt: lastOpenedAt,
    sortOrder,
    currentPage: 1,
    progress: 0.25,
  };
}

describe('searchLibraryMetadata PDF name matching', () => {
  const docs = [
    makeDoc('d1', 'Linear Algebra Notes', 'CS204_Week-05.pdf', 100),
    makeDoc('d2', 'Chứng nhận hoàn thành', 'chungnhan_final.pdf', 200),
  ];

  test('matches exact filenames, underscores, extensions, and diacritic-folded names', () => {
    const byFilename = searchLibraryMetadata(docs, 'CS204_Week-05.pdf');
    expect(byFilename.length).toBe(1);
    expect(byFilename[0].docHash).toBe('d1');
    expect(byFilename[0].isTitleMatch).toBe(true);

    const byExtensionQuery = searchLibraryMetadata(docs, 'chungnhan_final.pdf');
    expect(byExtensionQuery.length).toBe(1);
    expect(byExtensionQuery[0].docHash).toBe('d2');

    const byFoldedText = searchLibraryMetadata(docs, 'chung nhan');
    expect(byFoldedText.length).toBe(1);
    expect(byFoldedText[0].docHash).toBe('d2');
  });

  test('filters by onlyDocHash when scoped to current doc', () => {
    const scoped = searchLibraryMetadata(docs, 'pdf', { onlyDocHash: 'd1' });
    expect(scoped.map((m) => m.docHash)).toEqual(['d1']);
  });
});

describe('ReadingDesk manual shelf ordering', () => {
  beforeEach(() => {
    useFolioStore.setState({
      library: [
        makeDoc('a', 'Alpha', 'alpha.pdf', 300),
        makeDoc('b', 'Beta', 'beta.pdf', 200),
        makeDoc('c', 'Gamma', 'gamma.pdf', 100),
      ],
    });
  });

  test('sortLibraryDocs defaults to recent order until custom sortOrder is assigned', () => {
    const initial = sortLibraryDocs(useFolioStore.getState().library);
    expect(initial.map((d) => d.docHash)).toEqual(['a', 'b', 'c']);
  });

  test('reorderLibraryDoc persists custom slot order across upsertLibraryDoc updates', () => {
    useFolioStore.getState().reorderLibraryDoc('c', 'a');
    expect(useFolioStore.getState().library.map((d) => d.docHash)).toEqual([
      'c',
      'a',
      'b',
    ]);

    // Updating lastOpenedAt on 'b' must NOT jump it ahead of custom shelf order
    const bDoc = useFolioStore.getState().library.find((d) => d.docHash === 'b')!;
    useFolioStore.getState().upsertLibraryDoc({ ...bDoc, lastOpenedAt: 999_999 });
    expect(useFolioStore.getState().library.map((d) => d.docHash)).toEqual([
      'c',
      'a',
      'b',
    ]);
  });
});
