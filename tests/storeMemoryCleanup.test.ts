import { describe, expect, test } from 'bun:test';
import {
  createEmptySidecar,
  dehydrateAssetRefSync,
  pruneUnusedBlobUrls,
  registerCachedBlobUrl,
} from '@/lib/storage';
import { useFolioStore } from '@/store/useFolioStore';

describe('tab close memory cleanup', () => {
  test('closeTab clears history, sidecar, and security report for closed tab while keeping open tabs', () => {
    const prev = useFolioStore.getState();
    const docA = 'mem-test-doc-a';
    const docB = 'mem-test-doc-b';
    const sidecarA = { ...createEmptySidecar(docA), currentPage: 4 };
    const sidecarB = { ...createEmptySidecar(docB), currentPage: 7 };

    useFolioStore.setState({
      screen: 'reader',
      activeDocHash: docA,
      openTabs: [docA, docB],
      sidecars: { [docA]: sidecarA, [docB]: sidecarB },
      history: {
        [docA]: { past: [sidecarA], future: [] },
        [docB]: { past: [sidecarB], future: [] },
      },
      securityReports: {
        [docA]: {
          docHash: docA,
          scannedAt: 1,
          riskLevel: 'safe',
          findings: [],
        } as never,
        [docB]: {
          docHash: docB,
          scannedAt: 1,
          riskLevel: 'safe',
          findings: [],
        } as never,
      },
    });

    try {
      useFolioStore.getState().closeTab(docA);
      const after = useFolioStore.getState();

      expect(after.openTabs).toEqual([docB]);
      expect(after.activeDocHash).toBe(docB);
      expect(after.history[docA]).toBeUndefined();
      expect(after.sidecars[docA]).toBeUndefined();
      expect(after.securityReports[docA]).toBeUndefined();
      expect(after.quarantinedDocs[docA]).toBeUndefined();
      expect(after.safeModeDocs[docA]).toBeUndefined();
      expect(after.history[docB]).toBeDefined();
      expect(after.sidecars[docB]).toBeDefined();
      expect(after.securityReports[docB]).toBeDefined();
    } finally {
      useFolioStore.setState({
        screen: prev.screen,
        activeDocHash: prev.activeDocHash,
        openTabs: prev.openTabs,
        sidecars: prev.sidecars,
        history: prev.history,
        securityReports: prev.securityReports,
      });
    }
  });

  test('pruneUnusedBlobUrls revokes unreferenced blobs while keeping shared and history-referenced assets', () => {
    const revoked: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };

    try {
      const idShared = 'a'.repeat(64) + '.png';
      const idHistory = 'b'.repeat(64) + '.png';
      const idOrphan = 'c'.repeat(64) + '.png';
      const blobShared = 'blob:http://localhost/shared';
      const blobHistory = 'blob:http://localhost/history';
      const blobOrphan = 'blob:http://localhost/orphan';

      registerCachedBlobUrl(idShared, blobShared);
      registerCachedBlobUrl(idHistory, blobHistory);
      registerCachedBlobUrl(idOrphan, blobOrphan);

      const count = pruneUnusedBlobUrls([blobShared, `folio-asset://${idHistory}`]);
      expect(count).toBe(1);
      expect(revoked).toEqual([blobOrphan]);
      expect(dehydrateAssetRefSync(blobShared)).toBe(`folio-asset://${idShared}`);
      expect(dehydrateAssetRefSync(blobHistory)).toBe(`folio-asset://${idHistory}`);
      expect(dehydrateAssetRefSync(blobOrphan)).toBe(blobOrphan);

      // Clean up remaining test entries
      expect(pruneUnusedBlobUrls([])).toBe(2);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });
});
