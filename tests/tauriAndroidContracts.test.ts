import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { saveDocumentBinary } from '@/lib/storage';
import {
  isForcedPdfJsForDocument,
  setForcePdfJsForDocument,
  switchDocumentToPdfJs,
} from '@/lib/pdfEngine';

interface MockTauriCall {
  cmd: string;
  args: unknown;
  options?: { headers?: Record<string, string> };
}

describe('Tauri Android persistence, fallback, and capability contracts', () => {
  test('saveDocumentBinary streams PDF bytes to Rust disk store when __TAURI_INTERNALS__ is present', async () => {
    const calls: MockTauriCall[] = [];
    const chunks: Uint8Array[] = [];
    const g = globalThis as unknown as {
      window?: Record<string, unknown>;
    };
    const hadWindow = Object.prototype.hasOwnProperty.call(g, 'window');
    const prevWindow = g.window;

    const sampleBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
    const fakeHash = 'a'.repeat(64);

    try {
      const targetWindow: Record<string, unknown> = prevWindow ? { ...prevWindow } : {};
      targetWindow.__TAURI_INTERNALS__ = {
        invoke: async (
          cmd: string,
          args: unknown,
          options?: { headers?: Record<string, string> }
        ) => {
          calls.push({ cmd, args, options });
          if (cmd === 'get_pdf_disk_info') return null;
          if (cmd === 'begin_pdf_ingest') return 'session-test-1';
          if (cmd === 'append_pdf_ingest_chunk') {
            if (args instanceof Uint8Array) {
              chunks.push(args);
            }
            return null;
          }
          if (cmd === 'finish_pdf_ingest') {
            return { docHash: fakeHash, byteLength: sampleBytes.byteLength };
          }
          return null;
        },
      };
      g.window = targetWindow;

      await saveDocumentBinary(fakeHash, sampleBytes);

      const cmdOrder = calls.map((c) => c.cmd);
      expect(cmdOrder).toEqual([
        'get_pdf_disk_info',
        'begin_pdf_ingest',
        'append_pdf_ingest_chunk',
        'finish_pdf_ingest',
      ]);
      expect(calls[2]?.options?.headers?.['x-ingest-session']).toBe('session-test-1');
      expect(chunks[0]?.byteLength).toBe(sampleBytes.byteLength);
    } finally {
      if (hadWindow) {
        g.window = prevWindow;
      } else {
        delete g.window;
      }
    }
  });

  test('switchDocumentToPdfJs marks failing document for PDF.js fallback recovery cleanly', () => {
    const docHash = 'b'.repeat(64);
    setForcePdfJsForDocument(docHash, false);
    expect(isForcedPdfJsForDocument(docHash)).toBe(false);

    switchDocumentToPdfJs(docHash);
    expect(isForcedPdfJsForDocument(docHash)).toBe(true);

    setForcePdfJsForDocument(docHash, false);
    expect(isForcedPdfJsForDocument(docHash)).toBe(false);
  });

  test('Tauri default capabilities grant Android FS read/stat/open/seek/write permissions and scopes', () => {
    const capPath = path.resolve(import.meta.dir, '../src-tauri/capabilities/default.json');
    const parsed = JSON.parse(readFileSync(capPath, 'utf8')) as {
      permissions: Array<string | { identifier: string; allow?: string[] }>;
    };

    for (const perm of [
      'core:default',
      'os:default',
      'dialog:default',
      'fs:default',
      'fs:allow-read-file',
      'fs:allow-stat',
      'fs:allow-open',
      'fs:allow-read',
      'fs:allow-seek',
      'fs:allow-exists',
      'fs:allow-write-file',
    ]) {
      expect(parsed.permissions).toContain(perm);
    }

    const scopeEntry = parsed.permissions.find(
      (entry): entry is { identifier: string; allow?: string[] } =>
        typeof entry === 'object' && entry !== null && entry.identifier === 'fs:scope'
    );
    expect(scopeEntry).toBeDefined();
    expect(scopeEntry?.allow).toEqual(
      expect.arrayContaining(['$APPDATA/**', '$APPCACHE/**', '$DOCUMENT/**', '$DOWNLOAD/**'])
    );
  });

  test('Android permanent ingest, render fallback, CSS viewport, and CI guards remain wired', () => {
    const rootDir = path.resolve(import.meta.dir, '..');
    const fileBridgeSrc = readFileSync(path.join(rootDir, 'src/lib/fileBridge.ts'), 'utf8');
    const pageRenderSrc = readFileSync(
      path.join(rootDir, 'src/components/pageSheet/usePdfPageRender.ts'),
      'utf8'
    );
    const indexCss = readFileSync(path.join(rootDir, 'src/styles/index.css'), 'utf8');
    const ciYml = readFileSync(path.join(rootDir, '.github/workflows/ci.yml'), 'utf8');
    const androidApkYml = readFileSync(
      path.join(rootDir, '.github/workflows/android-apk.yml'),
      'utf8'
    );

    expect(fileBridgeSrc).toContain("'ingest_picked_uri'");
    expect(pageRenderSrc).toContain('switchDocumentToPdfJs');
    expect(indexCss).toContain('100dvh');
    expect(indexCss).toContain('overscroll-behavior: none');
    expect(ciYml).toContain('android-check:');
    expect(ciYml).toContain('bun run build:fdroid');
    expect(ciYml).toContain('aarch64-linux-android');
    expect(androidApkYml).toContain('libc++_shared.so');
  });
});
