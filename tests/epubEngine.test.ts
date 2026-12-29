import { describe, expect, test } from 'bun:test';
import {
  isSafeEpubPath,
  isZipEpubBytes,
  resolveRelativeEpubPath,
  scanEpubBytesSecurityAsync,
  sanitizeEpubXhtmlToNodes,
} from '@/lib/epubEngine';
import { buildZipArchive } from '@/lib/zipBuilder';

const enc = new TextEncoder();

function makeMinimalEpubBytes(extraEntries: { name: string; content: string | Uint8Array }[] = []) {
  const entries = [
    { name: 'mimetype', bytes: enc.encode('application/epub+zip') },
    {
      name: 'META-INF/container.xml',
      bytes: enc.encode(
        `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
      ),
    },
    {
      name: 'OEBPS/content.opf',
      bytes: enc.encode(
        `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Test Minimalist Book</dc:title>
    <dc:creator>Ada Lovelace</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>`
      ),
    },
    {
      name: 'OEBPS/nav.xhtml',
      bytes: enc.encode(
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol><li><a href="text/ch1.xhtml">Chapter One</a></li></ol></nav></body>
</html>`
      ),
    },
    {
      name: 'OEBPS/text/ch1.xhtml',
      bytes: enc.encode(
        `<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Chapter One</title></head>
<body><h1>Chapter One</h1><p>Hello calm reader.</p></body>
</html>`
      ),
    },
    ...extraEntries.map((e) => ({
      name: e.name,
      bytes: typeof e.content === 'string' ? enc.encode(e.content) : e.content,
    })),
  ];
  return buildZipArchive(entries);
}

describe('epubEngine path & signature helpers', () => {
  test('isZipEpubBytes distinguishes EPUB ZIP, PDF, and PDF-ZIP polyglots', () => {
    const epub = makeMinimalEpubBytes();
    expect(isZipEpubBytes(epub)).toBe(true);

    const pdf = enc.encode('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF');
    expect(isZipEpubBytes(pdf)).toBe(false);

    // Polyglot starting with PK\x03\x04 but containing %PDF- in the first 1024 bytes
    const polyglot = new Uint8Array(64);
    polyglot.set([0x50, 0x4b, 0x03, 0x04], 0);
    polyglot.set(enc.encode('%PDF-1.5'), 20);
    expect(isZipEpubBytes(polyglot)).toBe(false);
  });

  test('isSafeEpubPath rejects traversal, absolute, backslash, and null paths', () => {
    expect(isSafeEpubPath('OEBPS/text/chapter1.xhtml')).toBe(true);
    expect(isSafeEpubPath('mimetype')).toBe(true);
    expect(isSafeEpubPath('../secret.txt')).toBe(false);
    expect(isSafeEpubPath('OEBPS/../../etc/passwd')).toBe(false);
    expect(isSafeEpubPath('/etc/passwd')).toBe(false);
    expect(isSafeEpubPath('OEBPS\\text\\ch1.xhtml')).toBe(false);
    expect(isSafeEpubPath('OEBPS/ch1\0.xhtml')).toBe(false);
    expect(isSafeEpubPath(`${'C'}:/system/win.ini`)).toBe(false);
  });

  test('resolveRelativeEpubPath resolves relative hrefs safely', () => {
    expect(resolveRelativeEpubPath('OEBPS/text', '../images/cover.png')).toBe(
      'OEBPS/images/cover.png'
    );
    expect(resolveRelativeEpubPath('OEBPS/text', 'ch2.xhtml#sec1')).toBe(
      'OEBPS/text/ch2.xhtml'
    );
    expect(resolveRelativeEpubPath('OEBPS/text', '../../outside.xhtml')).toBe(
      'outside.xhtml'
    );
    expect(resolveRelativeEpubPath('OEBPS/text', '../../../outside.xhtml')).toBeNull();
    expect(resolveRelativeEpubPath('OEBPS', 'sub/ch%201.xhtml?foo=bar')).toBe(
      'OEBPS/sub/ch 1.xhtml'
    );
  });
});

describe('epubEngine pre-parse security scanner', () => {
  test('marks a clean minimal EPUB with XML namespaces as safe without external_uri noise', async () => {
    const bytes = makeMinimalEpubBytes([
      {
        name: 'OEBPS/text/code.xhtml',
        content: `<html xmlns="http://www.w3.org/1999/xhtml"><body><pre><code><script>console.log(1)</script></code></pre></body></html>`,
      },
    ]);
    const report = await scanEpubBytesSecurityAsync(bytes);
    expect(report.riskLevel).toBe('safe');
    expect(report.pdfVersion).toBe('EPUB');
    expect(report.findings.filter((f) => f.severity === 'high')).toHaveLength(0);
    expect(report.findings.some((f) => f.code === 'external_uri')).toBe(false);
    expect(report.findings.some((f) => f.code === 'epub_scripts')).toBe(false);
  });

  test('flags path traversal entries as high risk', async () => {
    const bytes = makeMinimalEpubBytes([
      { name: '../../evil.txt', content: 'pwned' },
    ]);
    const report = await scanEpubBytesSecurityAsync(bytes);
    expect(report.riskLevel).toBe('high');
    expect(
      report.findings.some(
        (f) => f.code === 'epub_path_traversal' || f.code === 'epub_zip_bomb'
      )
    ).toBe(true);
  });

  test('flags XXE external entities as high risk', async () => {
    const bytes = makeMinimalEpubBytes([
      {
        name: 'OEBPS/text/xxe.xhtml',
        content: `<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "local-resource"> ]><html><body>&xxe;</body></html>`,
      },
    ]);
    const report = await scanEpubBytesSecurityAsync(bytes);
    expect(report.riskLevel).toBe('high');
    expect(report.findings.some((f) => f.code === 'epub_xxe')).toBe(true);
  });

  test('flags embedded executable payloads as high risk', async () => {
    const fakePe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
    const bytes = makeMinimalEpubBytes([
      { name: 'OEBPS/assets/helper.bin', content: fakePe },
    ]);
    const report = await scanEpubBytesSecurityAsync(bytes);
    expect(report.riskLevel).toBe('high');
    expect(report.findings.some((f) => f.code === 'embedded_executable_payload')).toBe(true);
  });

  test('distinguishes benign font obfuscation from chapter DRM', async () => {
    const fontOnly = makeMinimalEpubBytes([
      {
        name: 'META-INF/encryption.xml',
        content: `<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><CipherData><CipherReference URI="OEBPS/fonts/Literata.otf"/></CipherData></EncryptedData></encryption>`,
      },
    ]);
    const fontReport = await scanEpubBytesSecurityAsync(fontOnly);
    expect(fontReport.findings.some((f) => f.code === 'epub_drm')).toBe(false);

    const drmBook = makeMinimalEpubBytes([
      {
        name: 'META-INF/encryption.xml',
        content: `<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><CipherData><CipherReference URI="OEBPS/text/ch1.xhtml"/></CipherData></EncryptedData></encryption>`,
      },
    ]);
    const drmReport = await scanEpubBytesSecurityAsync(drmBook);
    expect(drmReport.findings.some((f) => f.code === 'epub_drm')).toBe(true);
    expect(drmReport.riskLevel).toBe('caution');
  });

  test('flags real external resource URLs while ignoring XML namespaces', async () => {
    const bytes = makeMinimalEpubBytes([
      {
        name: 'OEBPS/text/links.xhtml',
        content: `<html xmlns="http://www.w3.org/1999/xhtml"><body><p><a href="https://example.com">ref</a></p></body></html>`,
      },
    ]);
    const report = await scanEpubBytesSecurityAsync(bytes);
    expect(report.findings.some((f) => f.code === 'external_uri')).toBe(true);
    expect(report.riskLevel).toBe('safe');
  });

  test('flags inline scripts and javascript: links', async () => {
    const bytes = makeMinimalEpubBytes([
      {
        name: 'OEBPS/text/ch2.xhtml',
        content: `<html><body><script>alert(1)</script><p>Hi</p></body></html>`,
      },
    ]);
    const report = await scanEpubBytesSecurityAsync(bytes);
    expect(report.findings.some((f) => f.code === 'epub_scripts')).toBe(true);
  });
});

describe('sanitizeEpubXhtmlToNodes', () => {
  test('strips scripts, remote images, and event handlers when DOMParser is available', async () => {
    if (typeof DOMParser === 'undefined') return;
    const xhtml = `<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1 id="top">Calm Chapter</h1>
  <script>alert('xss')</script>
  <p onclick="alert(1)">Hello <a href="ch2.xhtml#note">next</a> and <a href="javascript:alert(2)">bad</a>.</p>
  <img src="https://example.com/tracker.png" alt="tracker" />
  <img src="../images/fig.png" alt="diagram" />
</body>
</html>`;
    const spineMap = new Map([
      ['OEBPS/text/ch1.xhtml', 0],
      ['OEBPS/text/ch2.xhtml', 1],
    ]);
    const res = await sanitizeEpubXhtmlToNodes(
      xhtml,
      'OEBPS/text/ch1.xhtml',
      spineMap,
      async (p) => (p === 'OEBPS/images/fig.png' ? 'blob:safe-fig' : null),
      'Fallback'
    );
    expect(res.title).toBe('Calm Chapter');
    expect(res.plainText).not.toContain('alert');
    const serialized = JSON.stringify(res.nodes);
    expect(serialized).not.toContain('script');
    expect(serialized).not.toContain('onclick');
    expect(serialized).not.toContain('javascript:');
    expect(serialized).not.toContain('tracker.png');
    expect(serialized).toContain('blob:safe-fig');
    expect(serialized).toContain('"spineIndex":1');
  });

  test('stripXhtmlToPlainText strips markup, scripts, and styles without resolving images', async () => {
    const { stripXhtmlToPlainText } = await import('@/lib/epubEngine');
    const text = stripXhtmlToPlainText(
      `<html><head><style>body{color:red}</style><title>Ignored</title></head><body><h1>Title</h1><script>evil()</script><p>Hello &amp; <strong>world</strong>.</p><img src="../images/cover.png"/></body></html>`,
      120_000
    );
    expect(text).toContain('Title');
    expect(text).toContain('Hello & world');
    expect(text).not.toContain('evil()');
    expect(text).not.toContain('color:red');
  });
});
