import { describe, expect, test } from 'bun:test';
import {
  assembleSidecarFromSql,
  captureSidecarOverlayRefs,
  computeSidecarDelta,
  createEmptySidecar,
  hasSidecarOverlayChanges,
  partitionSidecarByPage,
} from '@/lib/storage';

describe('per-page sidecar delta partitioning and SQLite assembly', () => {
  test('emits only changed and deleted pages during incremental sidecar saves', () => {
    const base = createEmptySidecar('doc_delta_1');
    base.currentPage = 42;
    base.strokes = [
      {
        id: 's1',
        pageId: 'pdf:9',
        tool: 'pen',
        color: '#000',
        size: 2,
        opacity: 1,
        points: [[0.1, 0.1, 0.5]],
      },
      {
        id: 's2',
        pageId: 'pdf:41',
        tool: 'pen',
        color: '#000',
        size: 2,
        opacity: 1,
        points: [[0.2, 0.2, 0.5]],
      },
    ];
    base.highlights = [
      {
        id: 'h1',
        pageId: 'pdf:0',
        pageIndex: 0,
        color: 'gold',
        text: 'key theorem',
        rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.02 }],
        createdAt: 100,
      },
    ];

    const snap1 = partitionSidecarByPage(base);
    const initialDelta = computeSidecarDelta(undefined, snap1.pages);
    expect(initialDelta.upsertedPages.length).toBe(3);
    expect(initialDelta.deletedPageIds.length).toBe(0);

    // Simulate adding one stroke on page pdf:41 while erasing all strokes on pdf:9
    const updated = {
      ...base,
      currentPage: 42,
      strokes: [
        base.strokes[1],
        {
          id: 's3',
          pageId: 'pdf:41',
          tool: 'pen' as const,
          color: '#1E3A8A',
          size: 3,
          opacity: 1,
          points: [[0.3, 0.3, 0.5] as [number, number, number]],
        },
      ],
    };

    const snap2 = partitionSidecarByPage(updated);
    const delta = computeSidecarDelta(snap1.pages, snap2.pages);

    expect(delta.upsertedPages.map((p) => p.pageId)).toEqual(['pdf:41']);
    expect(delta.deletedPageIds).toEqual(['pdf:9']);

    const reassembled = assembleSidecarFromSql('doc_delta_1', {
      headerJson: snap2.headerJson,
      pages: Array.from(snap2.pages.entries()).map(([pageId, pageJson]) => ({ pageId, pageJson })),
      updatedAt: 9999,
    });
    expect(reassembled.currentPage).toBe(42);
    expect(reassembled.highlights.length).toBe(1);
    expect(reassembled.strokes.length).toBe(2);
    expect(reassembled.updatedAt).toBe(9999);
  });

  test('hasSidecarOverlayChanges ignores scroll/zoom-only updates and detects overlay mutations', () => {
    const base = createEmptySidecar('doc_refs_1');
    const refs = captureSidecarOverlayRefs(base);

    const scrolled = { ...base, currentPage: 5, scrollPageOffset: 0.42, zoom: 1.5 };
    expect(hasSidecarOverlayChanges(refs, scrolled)).toBe(false);

    const withHighlight = {
      ...scrolled,
      highlights: [
        {
          id: 'h1',
          pageId: 'pdf:4',
          pageIndex: 4,
          color: 'gold' as const,
          text: 'test',
          rects: [],
          createdAt: 1,
        },
      ],
    };
    expect(hasSidecarOverlayChanges(refs, withHighlight)).toBe(true);
    expect(hasSidecarOverlayChanges(undefined, base)).toBe(true);
  });
});
