import { describe, expect, test } from 'bun:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { DocumentSidecar, PageEntry } from '@/types/folio';
import { createEmptySidecar } from '@/lib/storage';
import {
  buildFlattenedPdfBytes,
  buildSidecarBackupBytes,
  createDefaultExportOptions,
  formatPageNumberLabel,
  interpolateMarkTokens,
  normalizeExportFileName,
  pageHasAnnotations,
  parsePageRange,
  resolveSelectedPageEntries,
} from '@/lib/pdfExporter';

async function makeTwoPageSamplePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('Sample Lecture');
  doc.setAuthor('Prof. Ada');
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([600, 800]);
  p1.drawText('Original Page One', { x: 50, y: 740, size: 18, font });

  const p2 = doc.addPage([800, 600]);
  p2.drawText('Original Page Two', { x: 50, y: 540, size: 18, font });

  return await doc.save();
}

async function readPdfText(bytes: Uint8Array, password?: string): Promise<{
  pageCount: number;
  pageTexts: string[];
  info: Record<string, unknown>;
}> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const doc = await pdfjsLib.getDocument({
    data: copy,
    password,
    useWorkerFetch: false,
    isEvalSupported: false,
  }).promise;

  const pageTexts: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    pageTexts.push(
      tc.items
        .map((it) => ('str' in it ? it.str : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
    );
  }
  const meta = await doc.getMetadata();
  const info = (meta.info ?? {}) as Record<string, unknown>;
  await doc.destroy();
  return { pageCount: doc.numPages, pageTexts, info };
}

describe('pdfExporter helpers', () => {
  test('parsePageRange handles single pages, ranges, reverse ranges, dedupe, and invalid tokens', () => {
    expect(parsePageRange('1-3, 5, 3, 7-6', 8)).toEqual({
      pages: [1, 2, 3, 5, 7, 6],
      invalidTokens: [],
    });
    expect(parsePageRange('1, 99, foo, 2-4', 5)).toEqual({
      pages: [1, 2, 3, 4],
      invalidTokens: ['99', 'foo'],
    });
  });

  test('normalizeExportFileName appends extension matching format', () => {
    expect(normalizeExportFileName('notes.pdf', 'pdf', 3)).toBe('notes.pdf');
    expect(normalizeExportFileName('notes.pdf', 'png-zip', 1)).toBe('notes.png');
    expect(normalizeExportFileName('notes.pdf', 'png-zip', 4)).toBe('notes-pages.zip');
    expect(normalizeExportFileName('notes.pdf', 'sidecar-json', 4)).toBe(
      'notes.folio-notes.json'
    );
  });

  test('interpolateMarkTokens and formatPageNumberLabel resolve dynamic fields', () => {
    expect(
      interpolateMarkTokens('{title} - {page}/{total} ({date})', {
        title: 'CS204',
        date: '2026-12-08',
        page: 2,
        total: 5,
      })
    ).toBe('CS204 - 2/5 (2026-12-08)');

    expect(
      formatPageNumberLabel(
        { enabled: true, format: 'page-x-of-y', position: 'bottom-center', startNumber: 10 },
        2,
        5
      )
    ).toBe('Page 11 of 14');
  });

  test('resolveSelectedPageEntries filters all/current/custom/annotated/inserted/original-pdf', () => {
    const entries: PageEntry[] = [
      { key: 'pdf:0', kind: 'pdf', pdfPageIndex: 0, rotation: 0 },
      {
        key: 'inserted:s1',
        kind: 'inserted',
        insertedPage: { id: 's1', afterPdfPageIndex: 0, template: 'dot', aspectRatio: 0.77 },
        rotation: 0,
      },
      { key: 'pdf:1', kind: 'pdf', pdfPageIndex: 1, rotation: 0 },
    ];
    const sidecar: DocumentSidecar = {
      ...createEmptySidecar('d1'),
      textBoxes: [
        {
          id: 't1',
          pageId: 'inserted:s1',
          x: 0.1,
          y: 0.1,
          width: 0.3,
          text: 'Answer',
          font: 'sans',
          fontSizePt: 14,
          color: '#1E1D1A',
          createdAt: 1,
        },
      ],
    };

    expect(pageHasAnnotations('pdf:0', sidecar)).toBe(false);
    expect(pageHasAnnotations('inserted:s1', sidecar)).toBe(true);

    expect(
      resolveSelectedPageEntries(entries, sidecar, {
        pageScope: 'current',
        customRange: '',
        currentPage: 2,
      }).map((e) => e.key)
    ).toEqual(['inserted:s1']);

    expect(
      resolveSelectedPageEntries(entries, sidecar, {
        pageScope: 'annotated',
        customRange: '',
        currentPage: 1,
      }).map((e) => e.key)
    ).toEqual(['inserted:s1']);

    expect(
      resolveSelectedPageEntries(entries, sidecar, {
        pageScope: 'inserted',
        customRange: '',
        currentPage: 1,
      }).map((e) => e.key)
    ).toEqual(['inserted:s1']);

    expect(
      resolveSelectedPageEntries(entries, sidecar, {
        pageScope: 'original-pdf',
        customRange: '',
        currentPage: 1,
      }).map((e) => e.key)
    ).toEqual(['pdf:0', 'pdf:1']);
  });
});

describe('buildFlattenedPdfBytes advanced export options', () => {
  test('supports page selection, layer toggles, watermark, headers, page numbers, and metadata edit/strip', async () => {
    const sourceBytes = await makeTwoPageSamplePdf();
    const entries: PageEntry[] = [
      { key: 'pdf:0', kind: 'pdf', pdfPageIndex: 0, rotation: 0 },
      {
        key: 'inserted:s1',
        kind: 'inserted',
        insertedPage: { id: 's1', afterPdfPageIndex: 0, template: 'grid', aspectRatio: 0.77 },
        rotation: 0,
      },
      { key: 'pdf:1', kind: 'pdf', pdfPageIndex: 1, rotation: 90 },
    ];
    const sidecar: DocumentSidecar = {
      ...createEmptySidecar('doc-x'),
      textBoxes: [
        {
          id: 'tb1',
          pageId: 'pdf:0',
          x: 0.1,
          y: 0.2,
          width: 0.4,
          text: 'Included Note Text',
          font: 'sans',
          fontSizePt: 14,
          color: '#1E1D1A',
          createdAt: 1,
        },
        {
          id: 'tb2',
          pageId: 'inserted:s1',
          x: 0.1,
          y: 0.2,
          width: 0.4,
          text: 'Sheet Solution Text',
          font: 'mono',
          fontSizePt: 12,
          color: '#1E3A8A',
          createdAt: 2,
        },
      ],
    };

    // 1. Export all pages with watermark + headers + page numbers + custom metadata
    const fullBytes = await buildFlattenedPdfBytes('doc-x', entries, sidecar, {
      sourceBytes,
      pageSize: 'a4',
      orientation: 'keep',
      watermark: {
        enabled: true,
        text: 'CONFIDENTIAL',
        position: 'diagonal',
        fontSizePt: 40,
        opacity: 0.2,
        color: '#C84B31',
      },
      headerFooter: {
        enabled: true,
        headerLeft: 'CS204',
        headerCenter: '',
        headerRight: 'Page {page}/{total}',
        footerLeft: 'Folio Export',
        footerCenter: '',
        footerRight: '',
      },
      pageNumbers: {
        enabled: true,
        format: 'page-x-of-y',
        position: 'bottom-center',
        startNumber: 1,
      },
      metadata: {
        mode: 'edit',
        title: 'Custom Export Title',
        author: 'Student Name',
        subject: 'Homework',
        keywords: 'math, folio',
      },
    });

    const parsedFull = await readPdfText(fullBytes);
    expect(parsedFull.pageCount).toBe(3);
    expect(parsedFull.pageTexts[0]).toContain('Original Page One');
    expect(parsedFull.pageTexts[0]).toContain('Included Note Text');
    expect(parsedFull.pageTexts[0]).toContain('CONFIDENTIAL');
    expect(parsedFull.pageTexts[0]).toContain('Page 1 of 3');
    expect(parsedFull.pageTexts[1]).toContain('Sheet Solution Text');
    expect(parsedFull.pageTexts[2]).toContain('Original Page Two');
    expect(parsedFull.info.Title).toBe('Custom Export Title');
    expect(parsedFull.info.Author).toBe('Student Name');

    // Check normalized A4 page sizes
    const checkDoc = await PDFDocument.load(fullBytes);
    const p0Size = checkDoc.getPage(0).getSize();
    expect(Math.round(p0Size.width)).toBe(595);
    expect(Math.round(p0Size.height)).toBe(842);

    // 2. Clean copy (textBoxes disabled) + stripped metadata + custom range "1, 3" + AES-128 password
    const cleanEncrypted = await buildFlattenedPdfBytes('doc-x', entries, sidecar, {
      sourceBytes,
      pageScope: 'custom',
      customRange: '1, 3',
      layers: {
        ...createDefaultExportOptions().layers,
        textBoxes: false,
      },
      metadata: { mode: 'strip', title: '', author: '', subject: '', keywords: '' },
      security: {
        enabled: true,
        userPassword: 'pass',
        ownerPassword: 'owner',
        algorithm: 'aes-128',
        permissions: {
          printing: 'none',
          copying: false,
          modifying: false,
          annotating: false,
          fillingForms: false,
          documentAssembly: false,
        },
      },
    });

    const parsedClean = await readPdfText(cleanEncrypted, 'pass');
    expect(parsedClean.pageCount).toBe(2);
    expect(parsedClean.pageTexts[0]).toContain('Original Page One');
    expect(parsedClean.pageTexts[0]).not.toContain('Included Note Text');
    expect(parsedClean.pageTexts[1]).toContain('Original Page Two');
    expect(parsedClean.info.Title || '').toBe('');
    expect(parsedClean.info.Author || '').toBe('');
  });

  test('buildSidecarBackupBytes exports parseable JSON sidecar payload', () => {
    const sidecar = createEmptySidecar('doc-backup');
    const jsonBytes = buildSidecarBackupBytes('doc-backup', sidecar);
    const parsed = JSON.parse(new TextDecoder().decode(jsonBytes));
    expect(parsed.app).toBe('Folio');
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.docHash).toBe('doc-backup');
    expect(parsed.sidecar.docHash).toBe('doc-backup');
  });
});
