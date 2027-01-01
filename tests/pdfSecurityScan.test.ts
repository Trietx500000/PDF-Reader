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

  test('resolves benign indirect /OpenAction GoTo destinations and catches shadowing/escalations', () => {
    const stewart = new TextEncoder().encode(
      '%PDF-1.4\n25020 0 obj<</Type/Catalog/OpenAction 25032 0 R/Pages 1570 0 R>>\nendobj\n25032 0 obj<</D[ 25048 0 R/Fit]/S/GoTo>>\nendobj\n%%EOF\n'
    );
    const cleanReport = scanPdfBytesSecurity(stewart);
    expect(cleanReport.riskLevel).toBe('safe');
    expect(
      cleanReport.findings.some((f) => f.code === 'open_action_dest' && f.severity === 'info')
    ).toBe(true);
    expect(cleanReport.findings.some((f) => f.code === 'open_action')).toBe(false);

    const chained = new TextEncoder().encode(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/OpenAction 2 0 R>>endobj\n2 0 obj<</D[ 3 0 R/Fit]/S/GoTo/Next 4 0 R>>endobj\n%%EOF\n'
    );
    expect(scanPdfBytesSecurity(chained).riskLevel).toBe('caution');
    expect(scanPdfBytesSecurity(chained).findings.some((f) => f.code === 'open_action')).toBe(true);

    const shadowed = new TextEncoder().encode(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/OpenAction 2 0 R>>endobj\n2 0 obj<</D[ 3 0 R/Fit]/S/GoTo>>endobj\n2 0 obj<</S/JavaScript/JS(app.alert(1))>>endobj\n%%EOF\n'
    );
    const shadowReport = scanPdfBytesSecurity(shadowed);
    expect(shadowReport.riskLevel).toBe('high');
    expect(shadowReport.findings.some((f) => f.code === 'open_action')).toBe(true);

    const obf = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj << /O#70enAction << /S /GoTo /D [0 /Fit] >> >> endobj\n%%EOF\n'
    );
    const obfReport = scanPdfBytesSecurity(obf);
    expect(obfReport.riskLevel).toBe('high');
    expect(
      obfReport.findings.some((f) => f.code === 'obfuscated_name' && f.severity === 'high')
    ).toBe(true);

    const inlineGoto = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj << /Type /Catalog /OpenAction << /S /GoTo /D [0 /Fit] >> >> endobj\n%%EOF\n'
    );
    const inlineReport = scanPdfBytesSecurity(inlineGoto);
    expect(inlineReport.riskLevel).toBe('safe');
    expect(
      inlineReport.findings.some((f) => f.code === 'open_action_dest' && f.severity === 'info')
    ).toBe(true);
    expect(inlineReport.findings.some((f) => f.code === 'open_action')).toBe(false);

    const jbigClean = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj << /Filter /JBIG2Decode >> endobj\n%%EOF\n'
    );
    const jbigCleanReport = scanPdfBytesSecurity(jbigClean);
    expect(jbigCleanReport.riskLevel).toBe('safe');
    expect(jbigCleanReport.findings.some((f) => f.code === 'jbig2' && f.severity === 'info')).toBe(
      true
    );

    const jbigEvil = new TextEncoder().encode(
      `%PDF-1.7\n1 0 obj << /Filter /JBIG2Decode >> endobj\n%%EOF\n${'X'.repeat(2048)}`
    );
    const jbigEvilReport = scanPdfBytesSecurity(jbigEvil);
    expect(jbigEvilReport.riskLevel).toBe('high');
    expect(
      jbigEvilReport.findings.some(
        (f) => f.code === 'jbig2_suspicious_structure' && f.severity === 'high'
      )
    ).toBe(true);

    const trailExe = new TextEncoder().encode(
      '%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\nMZ\x90\x00\x03\x00\x00\x00'
    );
    const trailExeReport = scanPdfBytesSecurity(trailExe);
    expect(trailExeReport.riskLevel).toBe('high');
    expect(
      trailExeReport.findings.some(
        (f) => f.code === 'trailing_executable_payload' && f.severity === 'high'
      )
    ).toBe(true);
  });

  test('catches non-Flate, chained, indirect, and uncompressed /ObjStm streams in sync and async scans', async () => {
    const enc = new TextEncoder();

    const ascii85ObjStm = enc.encode(
      '%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter /ASCII85Decode /N 1 /First 5 /Length 8 >>\nstream\n<~@:E^~>\nendstream\nendobj\n%%EOF\n'
    );
    expect(scanPdfBytesSecurity(ascii85ObjStm).riskLevel).toBe('high');
    expect(
      scanPdfBytesSecurity(ascii85ObjStm).findings.some((f) => f.code === 'objstm_overflow')
    ).toBe(true);

    const chainedObjStm = enc.encode(
      '%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter [/FlateDecode /ASCII85Decode] /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n'
    );
    expect(scanPdfBytesSecurity(chainedObjStm).riskLevel).toBe('high');

    const dupFlateObjStm = enc.encode(
      '%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter [/FlateDecode /FlateDecode] /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n'
    );
    expect(scanPdfBytesSecurity(dupFlateObjStm).riskLevel).toBe('high');

    const indirectFilter = enc.encode(
      '%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter 12 0 R /DecodeParms << /Filter /FlateDecode >> /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n'
    );
    expect(
      scanPdfBytesSecurity(indirectFilter).findings.some((f) => f.code === 'objstm_overflow')
    ).toBe(true);

    const uncompEvil = enc.encode(
      '%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1 /First 5 /Length 26 >>\nstream\n10 0 << /S /JS /JS (1) >>\nendstream\nendobj\n%%EOF\n'
    );
    const uncompEvilReport = scanPdfBytesSecurity(uncompEvil);
    expect(uncompEvilReport.riskLevel).toBe('high');
    expect(uncompEvilReport.findings.some((f) => f.code === 'javascript')).toBe(true);

    const uncompClean = enc.encode(
      '%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1 /First 5 /Length 20 >>\nstream\n10 0 << /Type /Font >>\nendstream\nendobj\n%%EOF\n'
    );
    expect(scanPdfBytesSecurity(uncompClean).riskLevel).toBe('safe');

    // Async scan inflates /FlateDecode /ObjStm and catches hidden /JS
    const zObjStm = deflateSync(enc.encode('10 0 << /S /JS /JS (alert(1)) >>'));
    const head = enc.encode(
      `%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length ${zObjStm.length} >>\nstream\n`
    );
    const tail = enc.encode('\nendstream\nendobj\n%%EOF\n');
    const flateObjStm = new Uint8Array(head.length + zObjStm.length + tail.length);
    flateObjStm.set(head, 0);
    flateObjStm.set(zObjStm, head.length);
    flateObjStm.set(tail, head.length + zObjStm.length);

    const asyncReport = await scanPdfBytesSecurityAsync(flateObjStm);
    expect(asyncReport.riskLevel).toBe('high');
    expect(asyncReport.findings.some((f) => f.code === 'javascript')).toBe(true);
  });
});
