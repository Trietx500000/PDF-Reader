import { describe, expect, test } from 'bun:test';
import { scanPdfBytesSecurity } from '@/lib/pdfSecurityScan';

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
});
