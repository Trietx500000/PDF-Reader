import { saveDocumentMeta } from '@/lib/storage';
import { pdfEngine, setForcePdfJsForDocument } from '@/lib/pdfEngine';
import { getPdfSandboxStatus } from '@/lib/pdfSecurityScan';
import { cancelPendingMetaSave } from '@/store/saveScheduler';
import type { FolioSliceCreator, SecuritySlice } from '@/store/types';

export const createSecuritySlice: FolioSliceCreator<SecuritySlice> = (set, get) => ({
  securityReports: {},
  dismissedSecurityBanners: {},
  quarantinedDocs: {},
  safeModeDocs: {},

  dismissSecurityBanner: (docHash) =>
    set((s) => ({
      dismissedSecurityBanners: { ...s.dismissedSecurityBanners, [docHash]: true },
    })),

  approveSafeViewOpen: async (docHash) => {
    const state = get();
    const meta = state.library.find((d) => d.docHash === docHash);
    const isEpub = meta?.format === 'epub';
    let updatedMeta = meta;

    if (isEpub) {
      if (meta && meta.pageCount < 1) {
        try {
          const { epubEngine } = await import('@/lib/epubEngine');
          const pkg = await epubEngine.loadPackage(docHash);
          if (!pkg || pkg.spine.length < 1) {
            epubEngine.evictDocument(docHash);
            get().showToast('Could not open EPUB: book contains zero readable chapters.');
            return;
          }
          updatedMeta = {
            ...meta,
            title: pkg.title || meta.title,
            author: pkg.author || meta.author,
            pageCount: pkg.spine.length,
            progress: Number((1 / Math.max(1, pkg.spine.length)).toFixed(2)),
            lastOpenedAt: Date.now(),
          };
          cancelPendingMetaSave(docHash);
          await saveDocumentMeta(updatedMeta);
        } catch (err) {
          get().showToast(`Could not open EPUB in Safe View: ${String(err)}`);
          return;
        }
      }
    } else {
      // Fail-closed: if desktop native PDFium fell back to in-process, route Safe View
      // through the memory-safe PDF.js Web Worker inside WebView2's sandbox instead.
      const sandboxStatus = await getPdfSandboxStatus().catch(() => null);
      if (sandboxStatus && sandboxStatus.mode === 'in-process-fallback') {
        setForcePdfJsForDocument(docHash, true);
        get().showToast(
          'OS PDF sandbox unavailable — routing Safe View through WebView2 PDF.js isolation.'
        );
      }

      // Hydrate page count & aspect ratio on demand if pre-parse quarantine skipped initial load
      if (meta && meta.pageCount < 1) {
        try {
          const doc = await pdfEngine.loadDocument(docHash, undefined, meta.fileSize, {
            safeMode: true,
          });
          if (!doc || doc.numPages < 1) {
            pdfEngine.evictDocument(docHash);
            get().showToast('Could not open PDF: file contains zero readable pages.');
            return;
          }
          const firstPage = await pdfEngine.getPageMeta(docHash, 1);
          updatedMeta = {
            ...meta,
            pageCount: doc.numPages,
            aspectRatio: firstPage.aspectRatio,
            progress: Number((1 / Math.max(1, doc.numPages)).toFixed(2)),
            lastOpenedAt: Date.now(),
          };
          cancelPendingMetaSave(docHash);
          await saveDocumentMeta(updatedMeta);
        } catch (err) {
          pdfEngine.evictDocument(docHash);
          get().showToast(`Could not open PDF in Safe View: ${String(err)}`);
          return;
        }
      }
    }

    set((s) => {
      const nextQuarantined = { ...s.quarantinedDocs };
      delete nextQuarantined[docHash];
      return {
        quarantinedDocs: nextQuarantined,
        safeModeDocs: { ...s.safeModeDocs, [docHash]: true },
        library: updatedMeta
          ? s.library.map((d) => (d.docHash === docHash ? updatedMeta! : d))
          : s.library,
        scrollRestoreNonce: s.scrollRestoreNonce + 1,
      };
    });
  },

  rejectQuarantinedDocument: async (docHash) => {
    await get().removeLibraryDoc(docHash);
    get().showToast('Removed high-risk document without opening it');
  },
});
