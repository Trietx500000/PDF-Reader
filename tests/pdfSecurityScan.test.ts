import { describe, expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { scanPdfBytesSecurity, scanPdfBytesSecurityAsync } from '@/lib/pdfSecurityScan';

describe('Deep PDF security scanner', () => {
  test('reports clean academic PDFs with standard URIs as safe', () => {
    const bytes = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /URI (https://arxiv.org/abs/1706.03762) >>\nendobj\n%%EOF\n'
    );
    const report = scanPdfBytesSecurity(bytes);
    expect(report.riskLevel).toBe('safe');
    expect(report.pdfVersion).toBe('1.7');
    expect(report.hasEof).toBe(true);
    expect(report.trailingBytes).toBe(0);
    expect(report.findings.some((f) => f.code === 'external_uri' && f.severity === 'info')).toBe(
      true
    );
  });

  test('detects hex-obfuscated PDF keywords like /J#61vaScript and /L#61unch', () => {
    const bytes = new TextEncoder().encode(
      '%PDF-1.7\n<< /J#61vaScript 1 0 R /O#70enAction 2 0 R /L#61unch 3 0 R /XFA 4 0 R >>\n%%EOF'
    );
    const report = scanPdfBytesSecurity(bytes);
    expect(report.riskLevel).toBe('high');
    expect(report.obfuscatedNames).toBe(3);
    expect(report.findings.some((f) => f.code === 'javascript')).toBe(true);
    expect(report.findings.some((f) => f.code === 'open_action')).toBe(true);
    expect(report.findings.some((f) => f.code === 'launch')).toBe(true);
    expect(report.findings.some((f) => f.code === 'xfa')).toBe(true);
  });

  test('detects polyglot header, remote file:// link, executable attachment, and trailing data', () => {
    const prefix = new TextEncoder().encode(
      'MZ\x90\x00%PDF-1.5\n<< /URI (file://attacker/share/doc.pdf) /EmbeddedFile (payload.exe) >>\n%%EOF\n'
    );
    const trailing = new Uint8Array(1500).fill(0x58);
    const combined = new Uint8Array(prefix.length + trailing.length);
    combined.set(prefix, 0);
    combined.set(trailing, prefix.length);

    const report = scanPdfBytesSecurity(combined);
    expect(report.riskLevel).toBe('high');
    expect(report.findings.some((f) => f.code === 'polyglot_prefix')).toBe(true);
    expect(report.findings.some((f) => f.code === 'unc_or_file_uri')).toBe(true);
    expect(report.findings.some((f) => f.code === 'risky_embedded_ext')).toBe(true);
    expect(report.findings.some((f) => f.code === 'trailing_payload')).toBe(true);
  });

  test('flags missing %%EOF trailer as caution', () => {
    const bytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n');
    const report = scanPdfBytesSecurity(bytes);
    expect(report.riskLevel).toBe('caution');
    expect(report.hasEof).toBe(false);
    expect(report.findings.some((f) => f.code === 'missing_eof')).toBe(true);
  });

  test('ignores binary stream noise, URL paths, prose .exe mentions, and benign /OpenAction arrays', () => {
    const sample =
      '%PDF-1.7\n' +
      '1 0 obj\n<< /Type /Catalog /OpenAction [0 /Fit] /URI (https://example.com/JS/guide) >>\nendobj\n' +
      '2 0 obj\n<< /Length 120 >>\nstream\n' +
      '\\\\random123\\noise /JS /AA /J#61vaScript /Launch file://fake.host/x payload.exe\n' +
      'endstream\nendobj\n' +
      '3 0 obj\n<< >>\nstream\n(Executable (.exe) AB \\ CD)\nendstream\nendobj\n%%EOF\n';
    const report = scanPdfBytesSecurity(new TextEncoder().encode(sample));
    expect(report.riskLevel).toBe('safe');
    expect(report.findings.some((f) => f.severity === 'high' || f.severity === 'warning')).toBe(
      false
    );
    expect(
      report.findings.some((f) => f.code === 'open_action_dest' && f.severity === 'info')
    ).toBe(true);
  });

  test('allows verified Word MathML supplements and flags spoofed or XXE streams', async () => {
    const mathXml = new TextEncoder().encode(
      '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>'
    );
    const mathZ = deflateSync(mathXml);
    const head = new TextEncoder().encode(
      `%PDF-1.7\n1 0 obj\n<</Type/EmbeddedFile/Subtype/application#2Fmathml+xml/Filter/FlateDecode/Length ${mathZ.length}>>\nstream\n`
    );
    const tail = new TextEncoder().encode(
      '\nendstream\nendobj\n2 0 obj\n<</Type/Filespec/F(equation-1.xml) /UF(equation-1.xml) /EF<</F 1 0 R>>/AFRelationship/Supplement>>\nendobj\n%%EOF\n'
    );
    const clean = new Uint8Array(head.length + mathZ.length + tail.length);
    clean.set(head, 0);
    clean.set(mathZ, head.length);
    clean.set(tail, head.length + mathZ.length);

    const cleanReport = await scanPdfBytesSecurityAsync(clean);
    expect(cleanReport.riskLevel).toBe('safe');
    expect(cleanReport.findings.some((f) => f.code === 'embedded_mathml' && f.severity === 'info')).toBe(
      true
    );
    expect(cleanReport.findings.some((f) => f.code === 'embedded_file')).toBe(false);

    const spoofed = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj\n<</Type/EmbeddedFile/Subtype/application#2Fmathml+xml/Length 4>>\nstream\nMZ\x90\x00\nendstream\nendobj\n%%EOF\n'
    );
    const spoofReport = await scanPdfBytesSecurityAsync(spoofed);
    expect(spoofReport.riskLevel).toBe('caution');
    expect(spoofReport.findings.some((f) => f.code === 'embedded_file')).toBe(true);
  });

  test('catches hex-encoded URIs, dangerous schemes, and avoids prose false positives', () => {
    const hexAttack = new TextEncoder().encode(
      '%PDF-1.7\n<< /URI <66696c653a2f2f61747461636b65722f78> >>\n%%EOF'
    );
    const hexReport = scanPdfBytesSecurity(hexAttack);
    expect(hexReport.riskLevel).toBe('high');
    expect(hexReport.findings.some((f) => f.code === 'unc_or_file_uri')).toBe(true);

    const jsUri = new TextEncoder().encode('%PDF-1.7\n<< /URI (javascript:alert(1)) >>\n%%EOF');
    const jsUriReport = scanPdfBytesSecurity(jsUri);
    expect(jsUriReport.riskLevel).toBe('high');
    expect(jsUriReport.findings.some((f) => f.code === 'dangerous_uri_scheme')).toBe(true);

    const hexJsUri = new TextEncoder().encode(
      '%PDF-1.7\n<< /URI <6a6176617363726970743a616c657274283129> >>\n%%EOF'
    );
    expect(
      scanPdfBytesSecurity(hexJsUri).findings.some((f) => f.code === 'dangerous_uri_scheme')
    ).toBe(true);

    const cleanBook = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj\n<< /Title (a\\\\row\\\\col and notepad.exe guide file://example.com) /Type /EmbeddedFile >>\nendobj\n%%EOF'
    );
    const cleanReport = scanPdfBytesSecurity(cleanBook);
    expect(cleanReport.findings.some((f) => f.severity === 'high')).toBe(false);
    expect(cleanReport.findings.some((f) => f.code === 'unc_or_file_uri')).toBe(false);
    expect(cleanReport.findings.some((f) => f.code === 'risky_embedded_ext')).toBe(false);

    const polyglot = new TextEncoder().encode('#!/bin/sh\n%PDF-1.7\n%%EOF');
    const polyReport = scanPdfBytesSecurity(polyglot);
    expect(polyReport.riskLevel).toBe('high');
    expect(polyReport.findings.some((f) => f.code === 'polyglot_prefix')).toBe(true);

    // Windows SMB/NTLM URI bypasses and weaponized Windows schemes
    const smbBypass = new TextEncoder().encode(
      `%PDF-1.7\n<< /URI (${'file://'}//evil.host/share) >>\n%%EOF`
    );
    expect(scanPdfBytesSecurity(smbBypass).riskLevel).toBe('high');
    expect(
      scanPdfBytesSecurity(smbBypass).findings.some((f) => f.code === 'unc_or_file_uri')
    ).toBe(true);

    const msdt = new TextEncoder().encode(
      '%PDF-1.7\n<< /URI (ms-msdt:/id PCWDiagnostic) >>\n%%EOF'
    );
    expect(scanPdfBytesSecurity(msdt).riskLevel).toBe('high');
    expect(
      scanPdfBytesSecurity(msdt).findings.some((f) => f.code === 'dangerous_uri_scheme')
    ).toBe(true);

    // Nesting depth bomb & chained filter bomb & disguised PE inside EmbeddedFile
    const deep = `%PDF-1.7\n1 0 obj\n${'<< '.repeat(100)}${'>> '.repeat(100)}\nendobj\n%%EOF`;
    expect(
      scanPdfBytesSecurity(new TextEncoder().encode(deep)).findings.some(
        (f) => f.code === 'nesting_bomb' && f.severity === 'high'
      )
    ).toBe(true);

    const chained =
      '%PDF-1.7\n1 0 obj\n<< /Filter [/FlateDecode /FlateDecode /FlateDecode /FlateDecode /FlateDecode] >>\nendobj\n%%EOF';
    expect(
      scanPdfBytesSecurity(new TextEncoder().encode(chained)).findings.some(
        (f) => f.code === 'filter_chain_bomb' && f.severity === 'high'
      )
    ).toBe(true);

    const disguisedExe = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj\n<< /Type /EmbeddedFile /Length 8 >>\nstream\nMZ\x90\x00\x03\x00\x00\x00\nendstream\nendobj\n%%EOF'
    );
    expect(
      scanPdfBytesSecurity(disguisedExe).findings.some(
        (f) => f.code === 'embedded_executable_payload' && f.severity === 'high'
      )
    ).toBe(true);
  });
});
