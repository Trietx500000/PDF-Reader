import { isTauriRuntime, loadDocumentBinary } from '@/lib/storage';

export type PdfSecuritySeverity = 'high' | 'warning' | 'info';
export type PdfSecurityRiskLevel = 'safe' | 'caution' | 'high';

export interface PdfSecurityFinding {
  code: string;
  severity: PdfSecuritySeverity;
  title: string;
  detail: string;
  count: number;
}

export interface PdfSecurityReport {
  riskLevel: PdfSecurityRiskLevel;
  pdfVersion: string | null;
  hasEof: boolean;
  leadingBytes: number;
  trailingBytes: number;
  isEncrypted: boolean;
  obfuscatedNames: number;
  scannedBytes: number;
  totalBytes: number;
  elapsedMs: number;
  findings: PdfSecurityFinding[];
}

const HEADER_PROBE_BYTES = 1024;
const TAIL_PROBE_BYTES = 4096;

const FILE_SCHEME_BYTES = [0x66, 0x69, 0x6c, 0x65, 0x3a, 0x2f, 0x2f]; // file://
const LOCALHOST_BYTES = [0x6c, 0x6f, 0x63, 0x61, 0x6c, 0x68, 0x6f, 0x73, 0x74]; // localhost
const RISKY_EXT_BYTES: Record<number, number[]> = {
  0x65: [0x2e, 0x65, 0x78, 0x65], // .exe
  0x62: [0x2e, 0x62, 0x61, 0x74], // .bat
  0x63: [0x2e, 0x63, 0x6d, 0x64], // .cmd
  0x70: [0x2e, 0x70, 0x73, 0x31], // .ps1
  0x76: [0x2e, 0x76, 0x62, 0x73], // .vbs
  0x68: [0x2e, 0x68, 0x74, 0x61], // .hta
  0x73: [0x2e, 0x73, 0x63, 0x72], // .scr
  0x6d: [0x2e, 0x6d, 0x73, 0x69], // .msi
  0x64: [0x2e, 0x64, 0x6c, 0x6c], // .dll
};

function matchesAsciiLower(bytes: Uint8Array, offset: number, lower: number[]): boolean {
  if (offset + lower.length > bytes.length) return false;
  for (let k = 0; k < lower.length; k += 1) {
    let b = bytes[offset + k];
    if (b >= 0x41 && b <= 0x5a) b += 0x20;
    if (b !== lower[k]) return false;
  }
  return true;
}

function hexVal(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  return -1;
}

function findHeaderOffset(bytes: Uint8Array): { offset: number; version: string | null } {
  const limit = Math.min(bytes.length, HEADER_PROBE_BYTES) - 5;
  for (let i = 0; i <= limit; i += 1) {
    if (
      bytes[i] === 0x25 && // '%'
      bytes[i + 1] === 0x50 && // 'P'
      bytes[i + 2] === 0x44 && // 'D'
      bytes[i + 3] === 0x46 && // 'F'
      bytes[i + 4] === 0x2d // '-'
    ) {
      let ver = '';
      for (let j = i + 5; j < Math.min(bytes.length, i + 8); j += 1) {
        const ch = bytes[j];
        if ((ch >= 0x30 && ch <= 0x39) || ch === 0x2e) {
          ver += String.fromCharCode(ch);
        } else {
          break;
        }
      }
      return { offset: i, version: ver || null };
    }
  }
  return { offset: 0, version: null };
}

function detectPolyglotPrefix(prefix: Uint8Array): string | null {
  if (prefix.length === 0) return null;
  if (prefix[0] === 0x4d && prefix[1] === 0x5a) {
    return 'Windows PE executable header (MZ)';
  }
  if (
    prefix.length >= 4 &&
    prefix[0] === 0x7f &&
    prefix[1] === 0x45 &&
    prefix[2] === 0x4c &&
    prefix[3] === 0x46
  ) {
    return 'Linux ELF executable header';
  }
  if (
    prefix.length >= 4 &&
    prefix[0] === 0x50 &&
    prefix[1] === 0x4b &&
    (prefix[2] === 0x03 || prefix[2] === 0x05) &&
    (prefix[3] === 0x04 || prefix[3] === 0x06)
  ) {
    return 'ZIP archive header (polyglot)';
  }
  const lower = new TextDecoder('latin1').decode(prefix).toLowerCase();
  if (lower.includes('<script') || lower.includes('<!doctype html') || lower.includes('<html')) {
    return 'HTML/script markup before %PDF- header';
  }
  if (lower.startsWith('%!ps-')) {
    return 'PostScript header before %PDF-';
  }
  return null;
}

function findTrailingAfterEof(tail: Uint8Array): { hasEof: boolean; trailingBytes: number } {
  const marker = [0x25, 0x25, 0x45, 0x4f, 0x46]; // %%EOF
  for (let i = tail.length - marker.length; i >= 0; i -= 1) {
    let matched = true;
    for (let k = 0; k < marker.length; k += 1) {
      if (tail[i + k] !== marker[k]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      let nonWs = 0;
      for (let j = i + marker.length; j < tail.length; j += 1) {
        const b = tail[j];
        if (b !== 0 && b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) {
          nonWs += 1;
        }
      }
      return { hasEof: true, trailingBytes: nonWs };
    }
  }
  return { hasEof: false, trailingBytes: 0 };
}

/**
 * Pure-TS deep PDF security scanner mirroring `src-tauri/src/pdf_security.rs`.
 * Used automatically on Web/PWA or when raw bytes are inspected in memory.
 */
export function scanPdfBytesSecurity(bytes: Uint8Array): PdfSecurityReport {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const totalBytes = bytes.byteLength;
  const header = findHeaderOffset(bytes);
  const polyglotReason =
    header.offset > 0 ? detectPolyglotPrefix(bytes.subarray(0, header.offset)) : null;

  const tailStart = Math.max(0, totalBytes - TAIL_PROBE_BYTES);
  const { hasEof, trailingBytes } = findTrailingAfterEof(bytes.subarray(tailStart));

  const counts = new Map<string, number>();
  let obfuscatedNames = 0;
  let riskyExtHits = 0;
  let uncHits = 0;

  const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

  const len = bytes.length;
  for (let i = 0; i < len; ) {
    const cur = bytes[i];
    if (cur === 0x2f) {
      // '/' PDF name token with #XX hex-escape decoding
      const start = i + 1;
      let j = start;
      let name = '';
      let hadEscape = false;
      while (j < len && name.length < 32) {
        const b = bytes[j];
        if (b === 0x23 && j + 2 < len) {
          const hi = hexVal(bytes[j + 1]);
          const lo = hexVal(bytes[j + 2]);
          if (hi >= 0 && lo >= 0) {
            name += String.fromCharCode((hi << 4) | lo);
            hadEscape = true;
            j += 3;
            continue;
          }
        }
        if (
          (b >= 0x41 && b <= 0x5a) ||
          (b >= 0x61 && b <= 0x7a) ||
          (b >= 0x30 && b <= 0x39) ||
          b === 0x5f ||
          b === 0x2d ||
          b === 0x2e
        ) {
          name += String.fromCharCode(b);
          j += 1;
        } else {
          break;
        }
      }

      let canonical: string | null = null;
      if (name === 'JavaScript' || name === 'JS') canonical = 'javascript';
      else if (name === 'Launch') canonical = 'launch';
      else if (name === 'OpenAction') canonical = 'open_action';
      else if (name === 'AA') canonical = 'additional_actions';
      else if (name === 'XFA') canonical = 'xfa';
      else if (name === 'SubmitForm' || name === 'ImportData') canonical = 'submit_form';
      else if (name === 'GoToR' || name === 'GoToE') canonical = 'remote_goto';
      else if (name === 'EmbeddedFile' || name === 'Filespec') canonical = 'embedded_file';
      else if (name === 'RichMedia' || name === 'Movie' || name === 'Sound') canonical = 'rich_media';
      else if (name === 'JBIG2Decode') canonical = 'jbig2';
      else if (name === 'Encrypt') canonical = 'encrypted';
      else if (name === 'AcroForm') canonical = 'acro_form';
      else if (name === 'URI') canonical = 'external_uri';

      if (canonical) {
        bump(canonical);
        if (hadEscape) obfuscatedNames += 1;
      }
      i = Math.max(start, j);
      continue;
    }

    if ((cur === 0x66 || cur === 0x46) && matchesAsciiLower(bytes, i, FILE_SCHEME_BYTES)) {
      const restIdx = i + 7;
      const isLocal =
        restIdx >= len ||
        bytes[restIdx] === 0x2f ||
        matchesAsciiLower(bytes, restIdx, LOCALHOST_BYTES);
      if (!isLocal) uncHits += 1;
      i += 7;
      continue;
    } else if (cur === 0x5c && i + 4 < len && bytes[i + 1] === 0x5c) {
      const next = bytes[i + 2];
      if (
        (next >= 0x41 && next <= 0x5a) ||
        (next >= 0x61 && next <= 0x7a) ||
        (next >= 0x30 && next <= 0x39)
      ) {
        const end = Math.min(len, i + 48);
        for (let k = i + 2; k < end; k += 1) {
          if (bytes[k] === 0x5c) {
            uncHits += 1;
            break;
          }
        }
        i += 4;
        continue;
      }
    } else if (cur === 0x2e && i + 4 <= len) {
      let first = bytes[i + 1];
      if (first >= 0x41 && first <= 0x5a) first += 0x20;
      const extBytes = RISKY_EXT_BYTES[first];
      if (extBytes && matchesAsciiLower(bytes, i, extBytes)) {
        const afterIdx = i + extBytes.length;
        const after = afterIdx < len ? bytes[afterIdx] : 0;
        const isAlnum =
          (after >= 0x41 && after <= 0x5a) ||
          (after >= 0x61 && after <= 0x7a) ||
          (after >= 0x30 && after <= 0x39);
        if (!isAlnum) riskyExtHits += 1;
      }
    }
    i += 1;
  }

  const findings: PdfSecurityFinding[] = [];
  const push = (
    code: string,
    severity: PdfSecuritySeverity,
    title: string,
    detail: string,
    count: number
  ) => findings.push({ code, severity, title, detail, count });

  if (polyglotReason) {
    push('polyglot_prefix', 'high', 'Polyglot Header Detected', polyglotReason, 1);
  }
  if (counts.has('launch')) {
    push(
      'launch',
      'high',
      'External Launch Action',
      'Contains /Launch actions that can attempt to run external commands or programs.',
      counts.get('launch') ?? 1
    );
  }
  if (counts.has('javascript')) {
    push(
      'javascript',
      'high',
      'Embedded JavaScript',
      'Contains /JavaScript or /JS entries. Folio disables PDF script evaluation.',
      counts.get('javascript') ?? 1
    );
  }
  if (uncHits > 0) {
    push(
      'unc_or_file_uri',
      'high',
      'Remote SMB / file:// Reference',
      'Contains network share or non-local file:// URIs that could leak credentials if opened.',
      uncHits
    );
  }
  if (riskyExtHits > 0 && counts.has('embedded_file')) {
    push(
      'risky_embedded_ext',
      'high',
      'Executable Attachment Name',
      'Embedded file references include a potentially executable extension (.exe, .ps1, .bat, etc.).',
      riskyExtHits
    );
  }
  if (obfuscatedNames > 0) {
    push(
      'obfuscated_name',
      'warning',
      'Hex-Obfuscated PDF Keywords',
      'Dangerous dictionary keys use #XX hex encoding, a technique often used to evade scanners.',
      obfuscatedNames
    );
  }
  if (counts.has('xfa')) {
    push(
      'xfa',
      'warning',
      'XFA Dynamic Form',
      'Contains XML Forms Architecture data. Folio disables XFA rendering for safety.',
      counts.get('xfa') ?? 1
    );
  }
  if (counts.has('open_action')) {
    push(
      'open_action',
      'warning',
      'Automatic OpenAction',
      'Specifies an action to trigger automatically when the PDF is opened.',
      counts.get('open_action') ?? 1
    );
  }
  if (counts.has('additional_actions')) {
    push(
      'additional_actions',
      'warning',
      'Triggered Additional Actions (/AA)',
      'Defines event-triggered actions on page view or document focus.',
      counts.get('additional_actions') ?? 1
    );
  }
  if (counts.has('submit_form')) {
    push(
      'submit_form',
      'warning',
      'Form Data Submission / Import',
      'Contains /SubmitForm or /ImportData actions that can send data externally.',
      counts.get('submit_form') ?? 1
    );
  }
  if (counts.has('remote_goto')) {
    push(
      'remote_goto',
      'warning',
      'Remote / Embedded Navigation',
      'Contains /GoToR or /GoToE references targeting external or embedded documents.',
      counts.get('remote_goto') ?? 1
    );
  }
  if (counts.has('embedded_file')) {
    push(
      'embedded_file',
      'warning',
      'Embedded File Attachments',
      'Contains embedded files or file specifications inside the PDF container.',
      counts.get('embedded_file') ?? 1
    );
  }
  if (counts.has('rich_media')) {
    push(
      'rich_media',
      'warning',
      'Rich Media / Multimedia',
      'Contains legacy /RichMedia, /Movie, or /Sound streams.',
      counts.get('rich_media') ?? 1
    );
  }
  if (counts.has('jbig2')) {
    push(
      'jbig2',
      'warning',
      'JBIG2 Image Stream',
      'Uses /JBIG2Decode compression, which has historically carried parser risks.',
      counts.get('jbig2') ?? 1
    );
  }
  if (!hasEof) {
    push(
      'missing_eof',
      'warning',
      'Missing %%EOF Trailer',
      'File tail lacks a standard %%EOF marker; the PDF may be truncated or malformed.',
      1
    );
  } else if (trailingBytes > 1024) {
    push(
      'trailing_payload',
      'warning',
      'Trailing Data After %%EOF',
      'Significant non-whitespace data appears after the final %%EOF marker.',
      trailingBytes
    );
  }

  const isEncrypted = counts.has('encrypted');
  if (isEncrypted) {
    push(
      'encrypted',
      'info',
      'Encrypted PDF',
      'Document uses PDF encryption / permissions dictionary.',
      counts.get('encrypted') ?? 1
    );
  }
  if (counts.has('acro_form')) {
    push(
      'acro_form',
      'info',
      'Interactive Form (/AcroForm)',
      'Document defines fillable PDF form fields.',
      counts.get('acro_form') ?? 1
    );
  }
  if (counts.has('external_uri')) {
    push(
      'external_uri',
      'info',
      'External Hyperlinks (/URI)',
      'Document contains clickable external web links.',
      counts.get('external_uri') ?? 1
    );
  }

  const riskLevel: PdfSecurityRiskLevel = findings.some((f) => f.severity === 'high')
    ? 'high'
    : findings.some((f) => f.severity === 'warning')
      ? 'caution'
      : 'safe';

  const ended = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    riskLevel,
    pdfVersion: header.version,
    hasEof,
    leadingBytes: header.offset,
    trailingBytes,
    isEncrypted,
    obfuscatedNames,
    scannedBytes: totalBytes,
    totalBytes,
    elapsedMs: Math.round(ended - started),
    findings,
  };
}

export async function scanDocumentSecurity(docHash: string): Promise<PdfSecurityReport | null> {
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<PdfSecurityReport>('scan_pdf_security', { docHash });
    } catch {
      // Fall through to in-memory scan if disk entry is absent
    }
  }
  const bytes = await loadDocumentBinary(docHash);
  if (!bytes) return null;
  return scanPdfBytesSecurity(bytes);
}
