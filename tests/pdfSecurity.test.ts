import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { DocumentSidecar, FolioDocumentMeta } from '@/types/folio';
import {
  computeDocumentFingerprint,
  computeLegacyDocumentFingerprint,
} from '@/lib/fingerprint';
import { buildPdfDocumentInitParams, PDF_MAX_IMAGE_PIXELS } from '@/lib/pdfEngine';
import { createEmptySidecar } from '@/lib/storage';
import {
  hasPdfHeader,
  importPdfBytes,
  MAX_IMPORT_PDF_BYTES,
  tryMigrateLegacyDocumentRecords,
  type LegacyMigrationStorage,
} from '@/lib/samplePdfs';

describe('PDF opening security hardening', () => {
  test('buildPdfDocumentInitParams disables eval, disables XFA, bounds image pixels, and clones buffer', () => {
    const src = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const params = buildPdfDocumentInitParams(src);

    expect(params.isEvalSupported).toBe(false);
    expect(params.enableXfa).toBe(false);
    expect(params.maxImageSize).toBe(PDF_MAX_IMAGE_PIXELS);
    expect(params.data).not.toBe(src);
    expect(Array.from(params.data)).toEqual(Array.from(src));
  });

  test('hasPdfHeader accepts %PDF- within first 1024 bytes and rejects non-PDF payloads', () => {
    const valid = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n');
    const validWithPreamble = new Uint8Array(200);
    validWithPreamble.set(new TextEncoder().encode('%PDF-1.4'), 32);
    const invalidHtml = new TextEncoder().encode('<html><script>alert(1)</script></html>');

    expect(hasPdfHeader(valid)).toBe(true);
    expect(hasPdfHeader(validWithPreamble)).toBe(true);
    expect(hasPdfHeader(invalidHtml)).toBe(false);
    expect(hasPdfHeader(new Uint8Array(0))).toBe(false);
  });

  test('importPdfBytes rejects empty, non-PDF, and oversized payloads before storage/parsing', async () => {
    await expect(
      importPdfBytes(new Uint8Array(0), { fileName: 'empty.pdf' })
    ).rejects.toThrow();

    await expect(
      importPdfBytes(new TextEncoder().encode('not-a-pdf-payload'), {
        fileName: 'fake.pdf',
      })
    ).rejects.toThrow(/missing %PDF-/i);

    const fakeOversized = { byteLength: MAX_IMPORT_PDF_BYTES + 1 } as Uint8Array;
    await expect(
      importPdfBytes(fakeOversized, { fileName: 'huge.pdf' })
    ).rejects.toThrow(/maximum supported size/i);
  });

  test('tryMigrateLegacyDocumentRecords migrates identical bytes cleanly and ignores collisions', async () => {
    const original = new Uint8Array(70_000).fill(7);
    original.set(new TextEncoder().encode('%PDF-1.6'), 0);
    const colliding = new Uint8Array(original);
    colliding[68_500] = 99;

    const legacyHash = await computeLegacyDocumentFingerprint(original);
    const fullOriginal = await computeDocumentFingerprint(original);
    const fullColliding = await computeDocumentFingerprint(colliding);
    expect(legacyHash).not.toBe(fullOriginal);
    expect(fullOriginal).not.toBe(fullColliding);

    const metas = new Map<string, FolioDocumentMeta>();
    const binaries = new Map<string, Uint8Array>();
    const sidecars = new Map<string, DocumentSidecar>();
    const deleted: string[] = [];

    metas.set(legacyHash, {
      docHash: legacyHash,
      title: 'Original Notes',
      fileName: 'notes.pdf',
      collection: 'Lectures',
      pageCount: 2,
      aspectRatio: 0.77,
      fileSize: original.byteLength,
      lastOpenedAt: 1000,
      addedAt: 900,
      currentPage: 2,
      progress: 1,
    });
    binaries.set(legacyHash, original);
    const sc = createEmptySidecar(legacyHash);
    sc.bookmarks = [2];
    sidecars.set(legacyHash, sc);

    const store: LegacyMigrationStorage = {
      loadDocumentMeta: async (h) => metas.get(h) ?? null,
      loadDocumentBinary: async (h) => binaries.get(h) ?? null,
      hasSidecar: async (h) => sidecars.has(h),
      loadSidecar: async (h) => sidecars.get(h) ?? createEmptySidecar(h),
      saveDocumentBinary: async (h, b) => {
        binaries.set(h, b);
      },
      saveSidecar: async (s) => {
        sidecars.set(s.docHash, s);
      },
      saveDocumentMeta: async (m) => {
        metas.set(m.docHash, m);
      },
      deleteDocumentCompletely: async (h) => {
        deleted.push(h);
        metas.delete(h);
        binaries.delete(h);
        sidecars.delete(h);
      },
    };

    // Colliding file must NOT migrate or touch existing legacyHash notes
    const collisionAttempt = await tryMigrateLegacyDocumentRecords(
      fullColliding,
      legacyHash,
      colliding,
      false,
      store
    );
    expect(collisionAttempt).toBeNull();
    expect(metas.has(legacyHash)).toBe(true);
    expect(sidecars.get(legacyHash)?.bookmarks).toEqual([2]);

    // Byte-identical file DOES migrate sidecar + meta + binary to full SHA-256 hash
    const migrated = await tryMigrateLegacyDocumentRecords(
      fullOriginal,
      legacyHash,
      original,
      false,
      store
    );
    expect(migrated).not.toBeNull();
    expect(migrated?.docHash).toBe(fullOriginal);
    expect(sidecars.get(fullOriginal)?.docHash).toBe(fullOriginal);
    expect(sidecars.get(fullOriginal)?.bookmarks).toEqual([2]);
    expect(binaries.get(fullOriginal)).toBe(original);
    expect(deleted).toContain(legacyHash);
  });

  test('Tauri CSP and index.html forbid unsafe-eval and inline scripts', () => {
    const tauriConfRaw = fs.readFileSync(
      path.resolve(process.cwd(), 'src-tauri', 'tauri.conf.json'),
      'utf8'
    );
    const tauriConf = JSON.parse(tauriConfRaw) as {
      app?: { security?: { csp?: string | null } };
    };
    const csp = tauriConf.app?.security?.csp;
    expect(typeof csp).toBe('string');
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);

    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    expect(indexHtml).not.toMatch(/\sonload\s*=/i);
  });
});
