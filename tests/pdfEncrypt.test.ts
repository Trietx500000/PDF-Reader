import { describe, expect, test } from 'bun:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  applyPdfEncryption,
  computePermissionsMask,
  DEFAULT_PDF_PERMISSIONS,
  type PdfEncryptionAlgorithm,
} from '@/lib/pdfEncrypt';
import { buildZipArchive, crc32 } from '@/lib/zipBuilder';

async function buildSampleEncryptedBytes(
  algorithm: PdfEncryptionAlgorithm,
  userPassword: string,
  ownerPassword: string,
  perms = DEFAULT_PDF_PERMISSIONS
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('Secret Homework');
  doc.setAuthor('Folio Test');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 300]);
  page.drawText('Encrypted Formula: E = mc^2', { x: 40, y: 200, size: 16, font });

  applyPdfEncryption(doc, {
    enabled: true,
    userPassword,
    ownerPassword,
    algorithm,
    permissions: perms,
  });

  return await doc.save({ useObjectStreams: false });
}

async function openWithPdfJs(bytes: Uint8Array, password?: string) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const task = pdfjsLib.getDocument({
    data: copy,
    password,
    useWorkerFetch: false,
    isEvalSupported: false,
  });
  return await task.promise;
}

describe('pdfEncrypt', () => {
  test('computePermissionsMask encodes ISO 32000 permission bits accurately', () => {
    const restricted = computePermissionsMask({
      printing: 'none',
      copying: false,
      modifying: false,
      annotating: false,
      fillingForms: false,
      documentAssembly: false,
    });
    expect(restricted).toBe(-3904);

    const allAllowed = computePermissionsMask({
      printing: 'high',
      copying: true,
      modifying: true,
      annotating: true,
      fillingForms: true,
      documentAssembly: true,
    });
    expect(allAllowed).toBe(-4);
  });

  for (const algorithm of ['rc4-128', 'aes-128', 'aes-256'] as const) {
    test(`encrypts and decrypts cleanly via pdfjs-dist (${algorithm})`, async () => {
      const pdfBytes = await buildSampleEncryptedBytes(
        algorithm,
        'open-secret',
        'owner-secret',
        {
          printing: 'low',
          copying: false,
          modifying: false,
          annotating: true,
          fillingForms: false,
          documentAssembly: false,
        }
      );

      // Missing or wrong password must fail
      await expect(openWithPdfJs(pdfBytes)).rejects.toThrow();
      await expect(openWithPdfJs(pdfBytes, 'wrong-password')).rejects.toThrow();

      // User password opens document and preserves text + metadata
      const userDoc = await openWithPdfJs(pdfBytes, 'open-secret');
      expect(userDoc.numPages).toBe(1);
      const page = await userDoc.getPage(1);
      const textContent = await page.getTextContent();
      const fullText = textContent.items.map((it) => ('str' in it ? it.str : '')).join(' ');
      expect(fullText).toContain('Encrypted Formula: E = mc^2');

      const meta = await userDoc.getMetadata();
      expect((meta.info as Record<string, unknown>).Title).toBe('Secret Homework');
      expect((meta.info as Record<string, unknown>).Author).toBe('Folio Test');
      await userDoc.destroy();

      // Owner password also opens the document
      const ownerDoc = await openWithPdfJs(pdfBytes, 'owner-secret');
      expect(ownerDoc.numPages).toBe(1);
      await ownerDoc.destroy();
    });
  }

  test('owner-only password opens without user prompt while enforcing permissions', async () => {
    const pdfBytes = await buildSampleEncryptedBytes('aes-128', '', 'owner-only', {
      printing: 'none',
      copying: false,
      modifying: false,
      annotating: false,
      fillingForms: false,
      documentAssembly: false,
    });

    const doc = await openWithPdfJs(pdfBytes);
    expect(doc.numPages).toBe(1);
    const perms = await doc.getPermissions();
    expect(perms).not.toBeNull();
    // Copy & print bits should NOT be present
    expect(perms).not.toContain(4); // PRINT
    expect(perms).not.toContain(16); // COPY
    await doc.destroy();
  });
});

describe('zipBuilder', () => {
  test('produces valid ZIP local headers, CRC32, and EOCD', () => {
    const a = new TextEncoder().encode('hello folio');
    const b = new Uint8Array([1, 2, 3, 4, 5]);
    const zip = buildZipArchive([
      { name: 'page-001.png', bytes: a },
      { name: 'page-002.png', bytes: b },
    ]);
    const dv = new DataView(zip.buffer);
    // Local file header magic PK\x03\x04
    expect(dv.getUint32(0, true)).toBe(0x04034b50);
    expect(dv.getUint32(14, true)).toBe(crc32(a));
    // EOCD magic PK\x05\x06 at tail - 22
    const eocdOffset = zip.length - 22;
    expect(dv.getUint32(eocdOffset, true)).toBe(0x06054b50);
    expect(dv.getUint16(eocdOffset + 8, true)).toBe(2);
    expect(dv.getUint16(eocdOffset + 10, true)).toBe(2);
  });
});
