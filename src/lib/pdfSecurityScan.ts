import { isTauriRuntime, loadDocumentBinary } from '@/lib/storage';
import { SieveCache } from '@/lib/sieveCache';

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
const TAIL_PROBE_BYTES = 64 * 1024;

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
  if (
    prefix.length >= 6 &&
    prefix[0] === 0x52 &&
    prefix[1] === 0x61 &&
    prefix[2] === 0x72 &&
    prefix[3] === 0x21 &&
    prefix[4] === 0x1a &&
    prefix[5] === 0x07
  ) {
    return 'RAR archive header (polyglot)';
  }
  if (prefix.length >= 3 && prefix[0] === 0x23 && prefix[1] === 0x21 && prefix[2] === 0x2f) {
    return 'Shell script shebang before %PDF- header';
  }
  const lower = new TextDecoder('latin1').decode(prefix).toLowerCase();
  if (lower.includes('<script') || lower.includes('<!doctype html') || lower.includes('<html')) {
    return 'HTML/script markup before %PDF- header';
  }
  if (lower.includes('<?php')) {
    return 'PHP script markup before %PDF- header';
  }
  if (lower.startsWith('%!ps-')) {
    return 'PostScript header before %PDF-';
  }
  return null;
}

function findTrailingAfterEof(tail: Uint8Array): {
  hasEof: boolean;
  trailingBytes: number;
  trailingExecReason: string | null;
} {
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
      let firstNonWs = i + marker.length;
      while (firstNonWs < tail.length) {
        const b = tail[firstNonWs];
        if (b === 0 || b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c) {
          firstNonWs += 1;
        } else {
          break;
        }
      }
      const trimmed = tail.subarray(firstNonWs, Math.min(tail.length, firstNonWs + 64));
      const trailingExecReason = trimmed.length >= 4 ? detectPolyglotPrefix(trimmed) : null;
      let nonWs = 0;
      for (let j = i + marker.length; j < tail.length; j += 1) {
        const b = tail[j];
        if (b !== 0 && b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) {
          nonWs += 1;
        }
      }
      return { hasEof: true, trailingBytes: nonWs, trailingExecReason };
    }
  }
  return { hasEof: false, trailingBytes: 0, trailingExecReason: null };
}

function isPdfWs(b: number): boolean {
  return b === 0 || b === 9 || b === 10 || b === 12 || b === 13 || b === 32;
}

function isPdfDelim(b: number): boolean {
  return (
    b === 0x28 || // (
    b === 0x29 || // )
    b === 0x3c || // <
    b === 0x3e || // >
    b === 0x5b || // [
    b === 0x5d || // ]
    b === 0x7b || // {
    b === 0x7d || // }
    b === 0x2f || // /
    b === 0x25 // %
  );
}

function isPdfBoundary(b: number): boolean {
  return isPdfWs(b) || isPdfDelim(b);
}

function isAsciiAlnum(b: number): boolean {
  return (
    (b >= 0x41 && b <= 0x5a) ||
    (b >= 0x61 && b <= 0x7a) ||
    (b >= 0x30 && b <= 0x39)
  );
}

function isHostChar(b: number): boolean {
  return isAsciiAlnum(b) || b === 0x2d || b === 0x2e || b === 0x5f;
}

function matchesUncPath(bytes: Uint8Array, offset: number): boolean {
  let k = offset;
  while (k < bytes.length && bytes[k] === 0x5c && k - offset < 2) {
    k += 1;
  }
  const hostStart = k;
  while (k < bytes.length && isHostChar(bytes[k]) && k - hostStart < 64) {
    k += 1;
  }
  if (k - hostStart < 2 || !isAsciiAlnum(bytes[hostStart])) return false;
  if (k >= bytes.length || bytes[k] !== 0x5c) return false;
  k += 1;
  if (k < bytes.length && bytes[k] === 0x5c) k += 1;
  return k < bytes.length && isAsciiAlnum(bytes[k]);
}

function matchesAsciiExact(bytes: Uint8Array, offset: number, word: number[]): boolean {
  if (offset + word.length > bytes.length) return false;
  for (let k = 0; k < word.length; k += 1) {
    if (bytes[offset + k] !== word[k]) return false;
  }
  return true;
}

const STREAM_WORD = [0x73, 0x74, 0x72, 0x65, 0x61, 0x6d]; // stream
const ENDSTREAM_WORD = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d]; // endstream
const ENDOBJ_WORD = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a]; // endobj
const MAX_OBJSTM_RAW_BYTES = 1024 * 1024;
const MAX_OBJSTM_INFLATED_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_OBJSTM_INFLATED_BYTES = 16 * 1024 * 1024;
const MAX_OBJSTM_STREAMS = 128;
const MAX_MATHML_RAW_BYTES = 64 * 1024;
const MAX_MATHML_INFLATED_BYTES = 256 * 1024;
const MAX_FILESPEC_NAME_BYTES = 80;
const BAD_INNER_EXTS = ['.exe.', '.bat.', '.cmd.', '.ps1.', '.vbs.', '.hta.', '.scr.', '.msi.', '.dll.'];
const FORBIDDEN_MATHML_TOKENS = [
  '<!entity',
  '<!doctype',
  '<script',
  'javascript:',
  'vbscript:',
  '<iframe',
  '<object',
  '<embed',
  'xlink:href',
  'href=',
];
const UNSAFE_FILESPEC_KEYS = new Set(['DOS', 'Unix', 'Mac', 'URL', 'V']);

function isSafeMathmlFilename(name: string): boolean {
  if (name.length < 5 || name.length > MAX_FILESPEC_NAME_BYTES) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.xml$/i.test(name)) return false;
  if (name.includes('..')) return false;
  const lower = name.toLowerCase();
  return !BAD_INNER_EXTS.some((ext) => lower.includes(ext));
}

function isSafeMathmlXmlBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  let text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.trimStart();
  while (text.slice(0, 5).toLowerCase() === '<?xml') {
    const end = text.indexOf('?>');
    if (end < 0) return false;
    text = text.slice(end + 2).trimStart();
  }
  if (!/^<(?:m:)?math[\s>/]/i.test(text)) return false;
  const lower = text.toLowerCase();
  if (!lower.includes('</math>') && !lower.includes('</m:math>')) return false;
  return !FORBIDDEN_MATHML_TOKENS.some((tok) => lower.includes(tok));
}

type InflateResult =
  | { status: 'ok'; bytes: Uint8Array }
  | { status: 'overflow' }
  | { status: 'error' };

async function inflateZlibOnce(data: Uint8Array, maxBytes: number): Promise<InflateResult> {
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const writePromise = writer.write(copy).then(() => writer.close()).catch(() => {});
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { status: 'overflow' };
        }
        chunks.push(value);
      }
    } finally {
      await writePromise;
    }
    if (total === 0) return { status: 'error' };
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return { status: 'ok', bytes: out };
  } catch {
    return { status: 'error' };
  }
}

async function inflateZlibBounded(raw: Uint8Array, maxBytes: number): Promise<InflateResult> {
  if (typeof DecompressionStream === 'undefined' || raw.byteLength === 0) {
    return { status: 'error' };
  }
  // Try exact bytes first (preserves Adler-32 bytes ending in 0x0a/0x0d), then strip PDF EOL before `endstream`.
  const exact = await inflateZlibOnce(raw, maxBytes);
  if (exact.status !== 'error') return exact;
  let end = raw.byteLength;
  if (end >= 2 && raw[end - 2] === 0x0d && raw[end - 1] === 0x0a) end -= 2;
  else if (end >= 1 && (raw[end - 1] === 0x0a || raw[end - 1] === 0x0d)) end -= 1;
  if (end > 0 && end < raw.byteLength) {
    return inflateZlibOnce(raw.subarray(0, end), maxBytes);
  }
  return exact;
}

const MAX_SENSITIVE_HEX_BYTES = 512;
const MAX_EMBED_PROBE_BYTES = 512;
const JAVASCRIPT_SCHEME = [0x6a, 0x61, 0x76, 0x61, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74, 0x3a]; // javascript:
const VBSCRIPT_SCHEME = [0x76, 0x62, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74, 0x3a]; // vbscript:
const DATA_HTML_SCHEME = [0x64, 0x61, 0x74, 0x61, 0x3a, 0x74, 0x65, 0x78, 0x74, 0x2f, 0x68, 0x74, 0x6d, 0x6c]; // data:text/html
const MHTML_SCHEME = [0x6d, 0x68, 0x74, 0x6d, 0x6c, 0x3a]; // mhtml:
const MS_MSDT_SCHEME = [0x6d, 0x73, 0x2d, 0x6d, 0x73, 0x64, 0x74, 0x3a]; // ms-msdt:
const SEARCH_MS_SCHEME = [0x73, 0x65, 0x61, 0x72, 0x63, 0x68, 0x2d, 0x6d, 0x73, 0x3a]; // search-ms:
const MS_OFFICECMD_SCHEME = [0x6d, 0x73, 0x2d, 0x6f, 0x66, 0x66, 0x69, 0x63, 0x65, 0x63, 0x6d, 0x64, 0x3a]; // ms-officecmd:
const MS_WORD_SCHEME = [0x6d, 0x73, 0x2d, 0x77, 0x6f, 0x72, 0x64, 0x3a]; // ms-word:
const MS_EXCEL_SCHEME = [0x6d, 0x73, 0x2d, 0x65, 0x78, 0x63, 0x65, 0x6c, 0x3a]; // ms-excel:
const SMB_SCHEME = [0x73, 0x6d, 0x62, 0x3a, 0x2f, 0x2f]; // smb://
const DAV_SCHEME = [0x64, 0x61, 0x76, 0x3a, 0x2f, 0x2f]; // dav://
const DAVS_SCHEME = [0x64, 0x61, 0x76, 0x73, 0x3a, 0x2f, 0x2f]; // davs://
const FILE_REF_KEYS = new Set(['F', 'UF', 'DOS', 'Unix', 'Mac', 'EmbeddedFile']);
type StringContext = 'none' | 'uri' | 'file_ref';

function isLocalFileUriRest(bytes: Uint8Array, restIdx: number): boolean {
  if (restIdx >= bytes.length) return true;
  const first = bytes[restIdx];
  // Reject quadruple-slash or slash+backslash UNC forms after file:// (Windows SMB/NTLM bypasses)
  if (first === 0x2f) {
    const second = restIdx + 1 < bytes.length ? bytes[restIdx + 1] : 0;
    return second !== 0x2f && second !== 0x5c;
  }
  if (first === 0x5c) return false;
  if (!isAsciiAlnum(first)) return true;
  if (!matchesAsciiLower(bytes, restIdx, LOCALHOST_BYTES)) return false;
  const after = restIdx + 9 < bytes.length ? bytes[restIdx + 9] : 0;
  return restIdx + 9 >= bytes.length || after === 0x2f || after === 0x5c || isPdfBoundary(after);
}

function isDangerousUriSchemeAt(bytes: Uint8Array, offset: number): boolean {
  return (
    matchesAsciiLower(bytes, offset, JAVASCRIPT_SCHEME) ||
    matchesAsciiLower(bytes, offset, VBSCRIPT_SCHEME) ||
    matchesAsciiLower(bytes, offset, DATA_HTML_SCHEME) ||
    matchesAsciiLower(bytes, offset, MHTML_SCHEME) ||
    matchesAsciiLower(bytes, offset, MS_MSDT_SCHEME) ||
    matchesAsciiLower(bytes, offset, SEARCH_MS_SCHEME) ||
    matchesAsciiLower(bytes, offset, MS_OFFICECMD_SCHEME) ||
    matchesAsciiLower(bytes, offset, MS_WORD_SCHEME) ||
    matchesAsciiLower(bytes, offset, MS_EXCEL_SCHEME)
  );
}

function isExecutableOrScriptPayload(probe: Uint8Array): boolean {
  if (probe.length < 4) return false;
  if (probe[0] === 0x4d && probe[1] === 0x5a) {
    let peSig = false;
    if (probe.length >= 0x40) {
      const off =
        probe[0x3c] | (probe[0x3d] << 8) | (probe[0x3e] << 16) | (probe[0x3f] << 24);
      if (off >= 0 && off + 4 <= probe.length) {
        peSig =
          probe[off] === 0x50 &&
          probe[off + 1] === 0x45 &&
          probe[off + 2] === 0x00 &&
          probe[off + 3] === 0x00;
      }
    }
    if (peSig || probe[2] < 0x20 || probe[2] >= 0x7f || probe[3] === 0) return true;
  }
  // ELF, Mach-O, LNK, CAB
  if (
    (probe[0] === 0x7f && probe[1] === 0x45 && probe[2] === 0x4c && probe[3] === 0x46) ||
    (probe[0] === 0xfe && probe[1] === 0xed && probe[2] === 0xfa && (probe[3] === 0xce || probe[3] === 0xcf)) ||
    ((probe[0] === 0xce || probe[0] === 0xcf) && probe[1] === 0xfa && probe[2] === 0xed && probe[3] === 0xfe) ||
    (probe.length >= 8 &&
      probe[0] === 0x4c &&
      probe[1] === 0x00 &&
      probe[2] === 0x00 &&
      probe[3] === 0x00 &&
      probe[4] === 0x01 &&
      probe[5] === 0x14 &&
      probe[6] === 0x02 &&
      probe[7] === 0x00) ||
    (probe.length >= 8 &&
      probe[0] === 0x4d &&
      probe[1] === 0x53 &&
      probe[2] === 0x43 &&
      probe[3] === 0x46 &&
      probe[4] === 0x00 &&
      probe[5] === 0x00 &&
      probe[6] === 0x00 &&
      probe[7] === 0x00)
  ) {
    return true;
  }
  let s = 0;
  if (probe.length >= 3 && probe[0] === 0xef && probe[1] === 0xbb && probe[2] === 0xbf) s = 3;
  while (s < probe.length && isPdfWs(probe[s])) s += 1;
  if (s + 3 <= probe.length && probe[s] === 0x23 && probe[s + 1] === 0x21 && probe[s + 2] === 0x2f) {
    return true;
  }
  const head = new TextDecoder('latin1').decode(probe.subarray(s, Math.min(probe.length, s + 32))).toLowerCase();
  return head.startsWith('<script') || head.startsWith('<?php');
}

interface PdfScanState {
  counts: Map<string, number>;
  pendingFlateMathml: Uint8Array[];
  pendingFlateObjstm: Uint8Array[];
  openActionRefs: string[];
  objBenignGoto: Map<string, boolean>;
  obfuscatedNames: number;
  riskyExtHits: number;
  uncHits: number;
  objstmStreamsScanned: number;
  totalObjstmInflated: number;
}

function createScanState(): PdfScanState {
  return {
    counts: new Map<string, number>(),
    pendingFlateMathml: [],
    pendingFlateObjstm: [],
    openActionRefs: [],
    objBenignGoto: new Map<string, boolean>(),
    obfuscatedNames: 0,
    riskyExtHits: 0,
    uncHits: 0,
    objstmStreamsScanned: 0,
    totalObjstmInflated: 0,
  };
}

function bumpScanCount(state: PdfScanState, key: string, delta = 1): void {
  state.counts.set(key, (state.counts.get(key) ?? 0) + delta);
}

function recordObjGotoVerdictInState(
  state: PdfScanState,
  id: string,
  isBenign: boolean
): void {
  const existing = state.objBenignGoto.get(id);
  if (existing !== undefined) {
    if (!isBenign) state.objBenignGoto.set(id, false);
    return;
  }
  if (state.objBenignGoto.size < MAX_OBJ_GOTO_MAP_ENTRIES) {
    state.objBenignGoto.set(id, isBenign);
  }
}

function mergeNestedScanState(parent: PdfScanState, nested: PdfScanState): void {
  for (const [k, v] of nested.counts.entries()) {
    bumpScanCount(parent, k, v);
  }
  parent.obfuscatedNames += nested.obfuscatedNames;
  parent.riskyExtHits += nested.riskyExtHits;
  parent.uncHits += nested.uncHits;
  for (const refId of nested.openActionRefs) {
    if (parent.openActionRefs.length >= MAX_OPEN_ACTION_REFS) break;
    parent.openActionRefs.push(refId);
  }
  for (const [id, benign] of nested.objBenignGoto.entries()) {
    recordObjGotoVerdictInState(parent, id, benign);
  }
}

const MAX_OPEN_ACTION_REFS = 16;
const MAX_OBJ_GOTO_MAP_ENTRIES = 65_536;
const BENIGN_DEST_MODES = new Set([
  'Fit',
  'FitH',
  'FitV',
  'FitR',
  'FitB',
  'FitBH',
  'FitBV',
  'XYZ',
]);

function parsePdfIndirectRef(bytes: Uint8Array, start: number): string | null {
  const len = bytes.length;
  let p = start;
  while (p < len && isPdfWs(bytes[p])) p += 1;
  const objStart = p;
  let objNum = 0;
  while (p < len && bytes[p] >= 0x30 && bytes[p] <= 0x39 && p - objStart < 9) {
    objNum = objNum * 10 + (bytes[p] - 0x30);
    p += 1;
  }
  if (p === objStart || p >= len || !isPdfWs(bytes[p])) return null;
  while (p < len && isPdfWs(bytes[p])) p += 1;
  const genStart = p;
  let genNum = 0;
  while (p < len && bytes[p] >= 0x30 && bytes[p] <= 0x39 && p - genStart < 5) {
    genNum = genNum * 10 + (bytes[p] - 0x30);
    p += 1;
  }
  if (p === genStart || p >= len || !isPdfWs(bytes[p])) return null;
  while (p < len && isPdfWs(bytes[p])) p += 1;
  if (p < len && bytes[p] === 0x52 && (p + 1 === len || isPdfBoundary(bytes[p + 1]))) {
    return `${objNum}:${genNum}`;
  }
  return null;
}

function parsePdfObjHeader(
  bytes: Uint8Array,
  start: number
): { id: string; endIdx: number } | null {
  const len = bytes.length;
  let p = start;
  const objStart = p;
  let objNum = 0;
  while (p < len && bytes[p] >= 0x30 && bytes[p] <= 0x39 && p - objStart < 9) {
    objNum = objNum * 10 + (bytes[p] - 0x30);
    p += 1;
  }
  if (p === objStart || p >= len || !isPdfWs(bytes[p])) return null;
  while (p < len && isPdfWs(bytes[p])) p += 1;
  const genStart = p;
  let genNum = 0;
  while (p < len && bytes[p] >= 0x30 && bytes[p] <= 0x39 && p - genStart < 5) {
    genNum = genNum * 10 + (bytes[p] - 0x30);
    p += 1;
  }
  if (p === genStart || p >= len || !isPdfWs(bytes[p])) return null;
  while (p < len && isPdfWs(bytes[p])) p += 1;
  if (
    p + 3 <= len &&
    bytes[p] === 0x6f &&
    bytes[p + 1] === 0x62 &&
    bytes[p + 2] === 0x6a &&
    (p + 3 === len || isPdfBoundary(bytes[p + 3]))
  ) {
    return { id: `${objNum}:${genNum}`, endIdx: p + 3 };
  }
  return null;
}

function isInlineBenignGotoDict(bytes: Uint8Array, start: number): boolean {
  const len = bytes.length;
  if (start + 2 > len || bytes[start] !== 0x3c || bytes[start + 1] !== 0x3c) return false;
  const limit = Math.min(len, start + 512);
  let i = start + 2;
  let bracketDepth = 0;
  let parenDepth = 0;
  let escaped = false;
  let expectS = false;
  let expectType = false;
  let hasGotoS = false;
  let hasDestD = false;

  while (i < limit) {
    const b = bytes[i];
    if (parenDepth > 0) {
      if (escaped) escaped = false;
      else if (b === 0x5c) escaped = true;
      else if (b === 0x28) parenDepth += 1;
      else if (b === 0x29) parenDepth -= 1;
      i += 1;
      continue;
    }
    if (b === 0x28) {
      parenDepth = 1;
      escaped = false;
      expectS = false;
      expectType = false;
      i += 1;
      continue;
    }
    if (b === 0x3c && i + 1 < limit && bytes[i + 1] === 0x3c) return false;
    if (b === 0x3e && i + 1 < limit && bytes[i + 1] === 0x3e) {
      return bracketDepth === 0 && hasGotoS && hasDestD;
    }
    if (b === 0x5b) {
      bracketDepth += 1;
      expectS = false;
      expectType = false;
      i += 1;
      continue;
    }
    if (b === 0x5d) {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
      i += 1;
      continue;
    }
    if (b === 0x2f) {
      let j = i + 1;
      let name = '';
      while (j < limit && name.length < 32) {
        const c = bytes[j];
        if (c === 0x23) return false;
        if (isAsciiAlnum(c) || c === 0x5f || c === 0x2d || c === 0x2e || c === 0x2b) {
          name += String.fromCharCode(c);
          j += 1;
        } else {
          break;
        }
      }
      if (!name) return false;
      if (expectS) {
        expectS = false;
        if (name === 'GoTo') hasGotoS = true;
        else return false;
      } else if (expectType) {
        expectType = false;
        if (name !== 'Action') return false;
      } else if (bracketDepth === 0) {
        if (name === 'S') expectS = true;
        else if (name === 'Type') expectType = true;
        else if (name === 'D') hasDestD = true;
        else return false;
      } else if (!BENIGN_DEST_MODES.has(name)) {
        return false;
      }
      i = j;
      continue;
    }
    if (!isPdfWs(b)) {
      expectS = false;
      expectType = false;
    }
    i += 1;
  }
  return false;
}

const ASYNC_SCAN_YIELD_BYTES = 2 * 1024 * 1024;

function yieldToEventLoop(): Promise<void> {
  const g = globalThis as { scheduler?: { yield?: () => Promise<void> } };
  if (typeof g.scheduler?.yield === 'function') {
    return g.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function decodeSmallAscii(buf: Uint8Array, start: number, len: number): string {
  switch (len) {
    case 0:
      return '';
    case 1:
      return String.fromCharCode(buf[start]);
    case 2:
      return String.fromCharCode(buf[start], buf[start + 1]);
    case 3:
      return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2]);
    case 4:
      return String.fromCharCode(buf[start], buf[start + 1], buf[start + 2], buf[start + 3]);
    case 5:
      return String.fromCharCode(
        buf[start],
        buf[start + 1],
        buf[start + 2],
        buf[start + 3],
        buf[start + 4]
      );
    case 6:
      return String.fromCharCode(
        buf[start],
        buf[start + 1],
        buf[start + 2],
        buf[start + 3],
        buf[start + 4],
        buf[start + 5]
      );
    default: {
      let s = '';
      const end = start + len;
      for (let k = start; k < end; k += 1) {
        s += String.fromCharCode(buf[k]);
      }
      return s;
    }
  }
}

function* scanPdfTokensStepped(
  bytes: Uint8Array,
  state: PdfScanState,
  disableObjstmInflate: boolean,
  collectFlate: boolean,
  yieldEveryBytes: number
): Generator<void, void, void> {
  const bump = (key: string) => bumpScanCount(state, key);

  const len = bytes.length;
  let nextYield = yieldEveryBytes;
  const hexBuf = new Uint8Array(MAX_SENSITIVE_HEX_BYTES);
  let hexLen = 0;
  const nameBuf = new Uint8Array(32);
  const filespecBuf = new Uint8Array(MAX_FILESPEC_NAME_BYTES);
  let filespecLen = 0;

  let inStream = false;
  let parenDepth = 0;
  let escapedInString = false;
  let prevByte = 0;
  let pendingStringCtx: StringContext = 'none';
  let activeStringCtx: StringContext = 'none';
  let stringOffset = 0;
  let inHexString = false;
  let hexHighNibble = -1;
  let inFilterArray = false;
  let filterChainLen = 0;
  let filterArrayDepth = 0;
  let objHasFilter = false;
  let expectFilterValue = false;
  let objFilterCount = 0;
  let objHasNonFlateFilter = false;
  let containerDepth = 0;
  let inEmbedProbe = false;
  let embedProbeStart = 0;
  let isObjstmDict = false;
  let isFlateDict = false;
  let inObjstmStream = false;
  let objstmIsFlate = false;
  let objstmStart = 0;
  let inMathmlStream = false;
  let mathmlIsFlate = false;
  let mathmlStart = 0;
  let objHasEmbeddedFile = false;
  let objHasMathmlSubtype = false;
  let objHasFilespec = false;
  let objHasSupplementRel = false;
  let objHasUnsafeFilespecKey = false;
  let objFilespecNameCount = 0;
  let objFilespecHasUnsafeName = false;
  let expectSubtypeValue = false;
  let expectAfRelValue = false;
  let expectFilespecNameStr = false;
  let capturingFilespecName = false;
  let filespecNameOverflowed = false;
  let currentObjId: string | null = null;
  let objHasDict = false;
  let objTopIsArray = false;
  let objHasGotoS = false;
  let objHasDestD = false;
  let objHasNonGotoToken = false;
  let expectActionS = false;
  let expectActionType = false;

  const markUnexpectedFilterToken = () => {
    if (expectFilterValue) {
      expectFilterValue = false;
      objHasNonFlateFilter = true;
    } else if (inFilterArray) {
      objHasNonFlateFilter = true;
    }
  };

  const finalizeFilespecObj = () => {
    if (!objHasFilespec) return;
    if (
      objHasSupplementRel &&
      objFilespecNameCount > 0 &&
      !objFilespecHasUnsafeName &&
      !objHasUnsafeFilespecKey
    ) {
      bump('embedded_mathml');
    } else {
      bump('embedded_file');
    }
  };

  const inspectSensitiveBytes = (decoded: Uint8Array, ctx: StringContext) => {
    if (ctx === 'none' || decoded.length === 0) return;
    let start = 0;
    while (start < decoded.length && isPdfWs(decoded[start])) start += 1;
    if (ctx === 'uri' && isDangerousUriSchemeAt(decoded, start)) {
      bump('dangerous_uri_scheme');
    }
    if (
      matchesAsciiLower(decoded, start, SMB_SCHEME) ||
      matchesAsciiLower(decoded, start, DAV_SCHEME) ||
      matchesAsciiLower(decoded, start, DAVS_SCHEME)
    ) {
      state.uncHits += 1;
    }
    for (let k = 0; k < decoded.length; k += 1) {
      const b = decoded[k];
      if (b === 0x5c && k + 3 < decoded.length && decoded[k + 1] === 0x5c) {
        const atStart = k === 0 || isPdfWs(decoded[k - 1]);
        if (atStart && matchesUncPath(decoded, k + 2)) {
          state.uncHits += 1;
          k += 1;
          continue;
        }
      }
      if ((b === 0x66 || b === 0x46) && matchesAsciiLower(decoded, k, FILE_SCHEME_BYTES)) {
        if (!isLocalFileUriRest(decoded, k + 7)) state.uncHits += 1;
        k += 6;
        continue;
      }
      if (b === 0x2e && k + 4 <= decoded.length) {
        let first = decoded[k + 1];
        if (first >= 0x41 && first <= 0x5a) first += 0x20;
        const extBytes = RISKY_EXT_BYTES[first];
        if (extBytes && matchesAsciiLower(decoded, k, extBytes)) {
          const afterIdx = k + extBytes.length;
          const after = afterIdx < decoded.length ? decoded[afterIdx] : 0;
          if (!isAsciiAlnum(after)) state.riskyExtHits += 1;
        }
      }
    }
  };

  const resetObjTracking = () => {
    pendingStringCtx = 'none';
    activeStringCtx = 'none';
    stringOffset = 0;
    inHexString = false;
    hexHighNibble = -1;
    hexLen = 0;
    inFilterArray = false;
    filterChainLen = 0;
    filterArrayDepth = 0;
    objHasFilter = false;
    expectFilterValue = false;
    objFilterCount = 0;
    objHasNonFlateFilter = false;
    containerDepth = 0;
    isObjstmDict = false;
    isFlateDict = false;
    objHasEmbeddedFile = false;
    objHasMathmlSubtype = false;
    objHasFilespec = false;
    objHasSupplementRel = false;
    objHasUnsafeFilespecKey = false;
    objFilespecNameCount = 0;
    objFilespecHasUnsafeName = false;
    expectSubtypeValue = false;
    expectAfRelValue = false;
    expectFilespecNameStr = false;
    capturingFilespecName = false;
    filespecLen = 0;
    filespecNameOverflowed = false;
    currentObjId = null;
    objHasDict = false;
    objTopIsArray = false;
    objHasGotoS = false;
    objHasDestD = false;
    objHasNonGotoToken = false;
    expectActionS = false;
    expectActionType = false;
  };

  const finalizeCurrentObj = () => {
    if (currentObjId !== null) {
      const isBenign =
        !objHasNonGotoToken &&
        ((objHasDict && objHasGotoS && objHasDestD) || (objTopIsArray && !objHasDict));
      recordObjGotoVerdictInState(state, currentObjId, isBenign);
    }
    if (inObjstmStream) {
      inObjstmStream = false;
      objstmIsFlate = false;
      bump('objstm_overflow');
    }
    if (inMathmlStream) {
      inMathmlStream = false;
      bump('embedded_file');
    }
    if (objHasEmbeddedFile) bump('embedded_file');
    finalizeFilespecObj();
    resetObjTracking();
  };

  for (let i = 0; i < len; ) {
    if (i >= nextYield) {
      nextYield = i + yieldEveryBytes;
      yield;
    }

    if (inStream) {
      const eIdx = bytes.indexOf(0x65, i);
      if (eIdx < 0) {
        i = len;
        break;
      }
      const prev = eIdx === i ? prevByte : bytes[eIdx - 1];
      if (
        (prev === 0 || isPdfWs(prev)) &&
        matchesAsciiExact(bytes, eIdx, ENDSTREAM_WORD) &&
        (eIdx + 9 === len || isPdfBoundary(bytes[eIdx + 9]))
      ) {
        i = eIdx;
        inStream = false;
        if (inMathmlStream) {
          inMathmlStream = false;
          const rawLen = i - mathmlStart;
          if (rawLen <= 0 || rawLen > MAX_MATHML_RAW_BYTES) {
            bump('embedded_file');
          } else {
            const raw = bytes.subarray(mathmlStart, i);
            if (mathmlIsFlate) {
              if (collectFlate) {
                state.pendingFlateMathml.push(raw);
              } else {
                bump('embedded_file');
              }
            } else if (isSafeMathmlXmlBytes(raw)) {
              bump('embedded_mathml');
            } else {
              bump('embedded_file');
            }
          }
          mathmlIsFlate = false;
        }
        if (inEmbedProbe) {
          inEmbedProbe = false;
          const probeEnd = Math.min(i, embedProbeStart + MAX_EMBED_PROBE_BYTES);
          if (probeEnd > embedProbeStart) {
            if (isExecutableOrScriptPayload(bytes.subarray(embedProbeStart, probeEnd))) {
              bump('embedded_executable_payload');
            }
          }
        }
        resetObjTracking();
        if (inObjstmStream) {
          inObjstmStream = false;
          const wasFlate = objstmIsFlate;
          objstmIsFlate = false;
          const rawLen = i - objstmStart;
          if (rawLen > MAX_OBJSTM_RAW_BYTES) {
            bump('objstm_overflow');
          } else if (rawLen > 0 && !disableObjstmInflate) {
            const raw = bytes.subarray(objstmStart, i);
            if (!wasFlate) {
              if (
                state.objstmStreamsScanned >= MAX_OBJSTM_STREAMS ||
                state.totalObjstmInflated + rawLen > MAX_TOTAL_OBJSTM_INFLATED_BYTES
              ) {
                bump('objstm_budget_capped');
              } else {
                state.objstmStreamsScanned += 1;
                state.totalObjstmInflated += rawLen;
                const nestedState = createScanState();
                scanPdfTokens(raw, nestedState, true, false);
                mergeNestedScanState(state, nestedState);
              }
            } else if (collectFlate) {
              state.pendingFlateObjstm.push(raw);
            }
          }
        }
        prevByte = 0x6d;
        i += 9;
        continue;
      }
      prevByte = 0x65;
      i = eIdx + 1;
      continue;
    }

    const cur = bytes[i];

    if (inHexString) {
      if (cur === 0x3e) {
        if (hexHighNibble >= 0 && hexLen < MAX_SENSITIVE_HEX_BYTES) {
          hexBuf[hexLen++] = hexHighNibble << 4;
        }
        const ctx = activeStringCtx;
        const decodedLen = hexLen;
        inHexString = false;
        activeStringCtx = 'none';
        hexHighNibble = -1;
        hexLen = 0;
        if (decodedLen > 0) {
          inspectSensitiveBytes(hexBuf.subarray(0, decodedLen), ctx);
        }
      } else {
        const v = hexVal(cur);
        if (v >= 0) {
          if (hexHighNibble >= 0) {
            if (hexLen < MAX_SENSITIVE_HEX_BYTES) {
              hexBuf[hexLen++] = (hexHighNibble << 4) | v;
            }
            hexHighNibble = -1;
          } else {
            hexHighNibble = v;
          }
        }
      }
      prevByte = cur;
      i += 1;
      continue;
    }

    if (parenDepth > 0) {
      if (escapedInString) {
        escapedInString = false;
        if (capturingFilespecName) filespecNameOverflowed = true;
        stringOffset += 1;
        prevByte = cur;
        i += 1;
        continue;
      }
      if (cur === 0x5c) {
        if (capturingFilespecName) filespecNameOverflowed = true;
        const atUncPos = stringOffset === 0 || isPdfWs(prevByte);
        if (
          activeStringCtx !== 'none' &&
          atUncPos &&
          i + 5 < len &&
          bytes[i + 1] === 0x5c &&
          matchesUncPath(bytes, i + 2)
        ) {
          state.uncHits += 1;
          stringOffset += 2;
          prevByte = 0x5c;
          i += 2;
          continue;
        }
        escapedInString = true;
        stringOffset += 1;
        prevByte = cur;
        i += 1;
        continue;
      }
      if (cur === 0x28) {
        if (capturingFilespecName) filespecNameOverflowed = true;
        parenDepth += 1;
        stringOffset += 1;
        prevByte = cur;
        i += 1;
        continue;
      }
      if (cur === 0x29) {
        parenDepth = Math.max(0, parenDepth - 1);
        if (parenDepth === 0) {
          activeStringCtx = 'none';
          stringOffset = 0;
          if (capturingFilespecName) {
            capturingFilespecName = false;
            objFilespecNameCount += 1;
            if (filespecNameOverflowed) {
              objFilespecHasUnsafeName = true;
            } else {
              const decodedName = decodeSmallAscii(filespecBuf, 0, filespecLen);
              if (!isSafeMathmlFilename(decodedName)) {
                objFilespecHasUnsafeName = true;
              }
            }
            filespecLen = 0;
            filespecNameOverflowed = false;
          }
        }
        prevByte = cur;
        i += 1;
        continue;
      }
      if (capturingFilespecName && parenDepth === 1) {
        if (filespecLen < MAX_FILESPEC_NAME_BYTES) {
          filespecBuf[filespecLen++] = cur;
        } else {
          filespecNameOverflowed = true;
        }
      }
      if (activeStringCtx !== 'none' && stringOffset === 0 && !isPdfWs(cur)) {
        if (activeStringCtx === 'uri' && isDangerousUriSchemeAt(bytes, i)) {
          bump('dangerous_uri_scheme');
        }
        if (
          matchesAsciiLower(bytes, i, SMB_SCHEME) ||
          matchesAsciiLower(bytes, i, DAV_SCHEME) ||
          matchesAsciiLower(bytes, i, DAVS_SCHEME)
        ) {
          state.uncHits += 1;
        }
      }
      if (activeStringCtx !== 'none') {
        if ((cur === 0x66 || cur === 0x46) && matchesAsciiLower(bytes, i, FILE_SCHEME_BYTES)) {
          if (!isLocalFileUriRest(bytes, i + 7)) state.uncHits += 1;
          stringOffset += 7;
          prevByte = 0x2f;
          i += 7;
          continue;
        }
        if (cur === 0x2e && i + 4 <= len) {
          let first = bytes[i + 1];
          if (first >= 0x41 && first <= 0x5a) first += 0x20;
          const extBytes = RISKY_EXT_BYTES[first];
          if (extBytes && matchesAsciiLower(bytes, i, extBytes)) {
            const afterIdx = i + extBytes.length;
            const after = afterIdx < len ? bytes[afterIdx] : 0;
            if (!isAsciiAlnum(after)) state.riskyExtHits += 1;
          }
        }
      }
      stringOffset += 1;
      prevByte = cur;
      i += 1;
      continue;
    }

    if (cur === 0x25) {
      while (i < len && bytes[i] !== 0x0a && bytes[i] !== 0x0d) {
        prevByte = bytes[i];
        i += 1;
      }
      continue;
    }
    if (cur === 0x3c && i + 1 < len && bytes[i + 1] === 0x3c) {
      markUnexpectedFilterToken();
      objHasDict = true;
      containerDepth += 1;
      if (containerDepth === 97) bump('nesting_bomb');
      prevByte = 0x3c;
      i += 2;
      continue;
    }
    if (cur === 0x3e && i + 1 < len && bytes[i + 1] === 0x3e) {
      markUnexpectedFilterToken();
      containerDepth = Math.max(0, containerDepth - 1);
      prevByte = 0x3e;
      i += 2;
      continue;
    }
    if (cur === 0x5b) {
      if (inFilterArray) {
        filterArrayDepth += 1;
        objHasNonFlateFilter = true;
      } else if (expectFilterValue) {
        expectFilterValue = false;
        inFilterArray = true;
        filterArrayDepth = 1;
        filterChainLen = 0;
      }
      if (containerDepth === 0 && !objHasDict) objTopIsArray = true;
      containerDepth += 1;
      if (containerDepth === 97) bump('nesting_bomb');
    }
    if (cur === 0x5d) {
      containerDepth = Math.max(0, containerDepth - 1);
      if (expectFilterValue) {
        expectFilterValue = false;
        objHasNonFlateFilter = true;
      } else if (inFilterArray) {
        filterArrayDepth = Math.max(0, filterArrayDepth - 1);
        if (filterArrayDepth === 0) {
          if (filterChainLen >= 5) bump('filter_chain_bomb');
          inFilterArray = false;
          filterChainLen = 0;
        }
      }
    }
    if (cur === 0x3c && pendingStringCtx !== 'none' && (i + 1 >= len || bytes[i + 1] !== 0x3c)) {
      markUnexpectedFilterToken();
      inHexString = true;
      activeStringCtx = pendingStringCtx;
      pendingStringCtx = 'none';
      hexHighNibble = -1;
      hexLen = 0;
      prevByte = cur;
      i += 1;
      continue;
    }
    if (cur === 0x28) {
      markUnexpectedFilterToken();
      parenDepth = 1;
      escapedInString = false;
      activeStringCtx = pendingStringCtx;
      pendingStringCtx = 'none';
      stringOffset = 0;
      expectSubtypeValue = false;
      expectAfRelValue = false;
      if (expectFilespecNameStr) {
        expectFilespecNameStr = false;
        capturingFilespecName = true;
        filespecLen = 0;
        filespecNameOverflowed = false;
      }
      prevByte = cur;
      i += 1;
      continue;
    }
    if (!isPdfWs(cur)) {
      expectFilespecNameStr = false;
      if (cur !== 0x2f) {
        expectSubtypeValue = false;
        expectAfRelValue = false;
        expectActionS = false;
        expectActionType = false;
        pendingStringCtx = 'none';
        if (cur !== 0x5b && cur !== 0x5d) {
          markUnexpectedFilterToken();
        }
      }
    }
    if (
      cur >= 0x30 &&
      cur <= 0x39 &&
      containerDepth === 0 &&
      (prevByte === 0 || isPdfBoundary(prevByte))
    ) {
      const objHdr = parsePdfObjHeader(bytes, i);
      if (objHdr) {
        finalizeCurrentObj();
        currentObjId = objHdr.id;
        prevByte = 0x6a;
        i = objHdr.endIdx;
        continue;
      }
    }
    if (
      cur === 0x65 &&
      i + 6 <= len &&
      matchesAsciiExact(bytes, i, ENDOBJ_WORD) &&
      (prevByte === 0 || isPdfBoundary(prevByte)) &&
      (i + 6 === len || isPdfBoundary(bytes[i + 6]))
    ) {
      finalizeCurrentObj();
      prevByte = 0x6a;
      i += 6;
      continue;
    }
    if (
      cur === 0x73 &&
      i + 7 <= len &&
      matchesAsciiExact(bytes, i, STREAM_WORD) &&
      (prevByte === 0 || isPdfBoundary(prevByte)) &&
      (bytes[i + 6] === 0x0d || bytes[i + 6] === 0x0a)
    ) {
      let nextI = i + 6;
      if (nextI < len && bytes[nextI] === 0x0d) nextI += 1;
      if (nextI < len && bytes[nextI] === 0x0a) nextI += 1;
      inStream = true;
      const plainFlateObjstm =
        objHasFilter && isFlateDict && !objHasNonFlateFilter && objFilterCount === 1;
      if (!disableObjstmInflate && isObjstmDict) {
        if (plainFlateObjstm) {
          inObjstmStream = true;
          objstmIsFlate = true;
          objstmStart = nextI;
        } else if (objHasFilter) {
          inObjstmStream = false;
          objstmIsFlate = false;
          bump('objstm_overflow');
        } else {
          inObjstmStream = true;
          objstmIsFlate = false;
          objstmStart = nextI;
        }
      } else {
        inObjstmStream = false;
        objstmIsFlate = false;
      }
      if (objHasEmbeddedFile) {
        if (objHasMathmlSubtype && !disableObjstmInflate) {
          inMathmlStream = true;
          mathmlIsFlate = isFlateDict;
          mathmlStart = nextI;
        } else {
          bump('embedded_file');
          inEmbedProbe = true;
          embedProbeStart = nextI;
        }
      }
      if (currentObjId !== null) {
        recordObjGotoVerdictInState(state, currentObjId, false);
      }
      finalizeFilespecObj();
      resetObjTracking();
      prevByte = 0x0a;
      i = nextI;
      continue;
    }

    if (cur === 0x2f) {
      const prevExpectSubtype = expectSubtypeValue;
      const prevExpectAfRel = expectAfRelValue;
      const prevExpectActionS = expectActionS;
      const prevExpectActionType = expectActionType;
      const prevExpectFilter = expectFilterValue;
      expectSubtypeValue = false;
      expectAfRelValue = false;
      expectActionS = false;
      expectActionType = false;
      expectFilterValue = false;
      // '/' PDF name token with #XX hex-escape decoding
      const start = i + 1;
      let j = start;
      let nameLen = 0;
      let hadEscape = false;
      while (j < len && nameLen < 32) {
        const b = bytes[j];
        if (b === 0x23 && j + 2 < len) {
          const hi = hexVal(bytes[j + 1]);
          const lo = hexVal(bytes[j + 2]);
          if (hi >= 0 && lo >= 0) {
            nameBuf[nameLen++] = (hi << 4) | lo;
            hadEscape = true;
            j += 3;
            continue;
          }
        }
        if (isAsciiAlnum(b) || b === 0x5f || b === 0x2d || b === 0x2e || b === 0x2b) {
          nameBuf[nameLen++] = b;
          j += 1;
        } else {
          break;
        }
      }
      const name = hadEscape
        ? decodeSmallAscii(nameBuf, 0, nameLen)
        : decodeSmallAscii(bytes, start, nameLen);

      if (currentObjId !== null && name.length > 0) {
        if (hadEscape) {
          objHasNonGotoToken = true;
        } else if (prevExpectActionS) {
          if (name === 'GoTo') objHasGotoS = true;
          else objHasNonGotoToken = true;
        } else if (prevExpectActionType) {
          if (name !== 'Action') objHasNonGotoToken = true;
        } else if (containerDepth <= 1 && objHasDict) {
          if (name === 'S') expectActionS = true;
          else if (name === 'Type') expectActionType = true;
          else if (name === 'D') objHasDestD = true;
          else objHasNonGotoToken = true;
        } else if (!BENIGN_DEST_MODES.has(name)) {
          objHasNonGotoToken = true;
        }
      }

      if (name === 'Filter') {
        objHasFilter = true;
        expectFilterValue = true;
      } else if (prevExpectFilter) {
        objFilterCount += 1;
        if (name !== 'FlateDecode') objHasNonFlateFilter = true;
      } else if (inFilterArray) {
        filterChainLen += 1;
        objFilterCount += 1;
        if (name !== 'FlateDecode') objHasNonFlateFilter = true;
      }
      if (!disableObjstmInflate) {
        if (name === 'ObjStm') isObjstmDict = true;
        else if (name === 'FlateDecode') isFlateDict = true;
      }
      if (prevExpectSubtype && name === 'application/mathml+xml') objHasMathmlSubtype = true;
      if (prevExpectAfRel && name === 'Supplement') objHasSupplementRel = true;
      pendingStringCtx = name === 'URI' ? 'uri' : FILE_REF_KEYS.has(name) ? 'file_ref' : 'none';
      if (name === 'Subtype') expectSubtypeValue = true;
      else if (name === 'AFRelationship') expectAfRelValue = true;
      else if (name === 'F' || name === 'UF') expectFilespecNameStr = true;
      else if (name === 'EmbeddedFile') objHasEmbeddedFile = true;
      else if (name === 'Filespec') objHasFilespec = true;
      else if (UNSAFE_FILESPEC_KEYS.has(name)) objHasUnsafeFilespecKey = true;

      let canonical: string | null = null;
      if (name === 'JavaScript' || name === 'JS') canonical = 'javascript';
      else if (name === 'Launch') canonical = 'launch';
      else if (name === 'OpenAction') {
        let p = j;
        while (p < len && isPdfWs(bytes[p])) p += 1;
        if (p < len && bytes[p] === 0x5b) {
          canonical = 'open_action_dest';
        } else if (!hadEscape && isInlineBenignGotoDict(bytes, p)) {
          canonical = 'open_action_dest';
        } else if (!hadEscape && state.openActionRefs.length < MAX_OPEN_ACTION_REFS) {
          const refId = parsePdfIndirectRef(bytes, p);
          if (refId) state.openActionRefs.push(refId);
          else canonical = 'open_action';
        } else {
          canonical = 'open_action';
        }
      } else if (name === 'AA') canonical = 'additional_actions';
      else if (name === 'XFA') canonical = 'xfa';
      else if (name === 'SubmitForm' || name === 'ImportData') canonical = 'submit_form';
      else if (name === 'GoToR' || name === 'GoToE') canonical = 'remote_goto';
      else if (
        name === 'RichMedia' ||
        name === 'Movie' ||
        name === 'Sound' ||
        name === 'Rendition' ||
        name === 'U3D' ||
        name === 'PRC' ||
        name === 'GoTo3DView'
      ) {
        canonical = 'rich_media';
      } else if (name === 'JBIG2Decode') canonical = 'jbig2';
      else if (name === 'Encrypt') canonical = 'encrypted';
      else if (name === 'AcroForm') canonical = 'acro_form';
      else if (name === 'URI') canonical = 'external_uri';

      if (canonical) {
        bump(canonical);
        if (hadEscape && canonical !== 'open_action_dest') state.obfuscatedNames += 1;
      }
      const next = Math.max(start, j);
      prevByte = bytes[Math.max(0, next - 1)];
      i = next;
      continue;
    }

    prevByte = cur;
    i += 1;
  }
  finalizeCurrentObj();
}

function scanPdfTokens(
  bytes: Uint8Array,
  state: PdfScanState,
  disableObjstmInflate: boolean,
  collectFlate: boolean
): void {
  const gen = scanPdfTokensStepped(bytes, state, disableObjstmInflate, collectFlate, Infinity);
  gen.next();
}

async function scanPdfTokensAsync(
  bytes: Uint8Array,
  state: PdfScanState,
  disableObjstmInflate: boolean,
  collectFlate: boolean
): Promise<void> {
  const gen = scanPdfTokensStepped(
    bytes,
    state,
    disableObjstmInflate,
    collectFlate,
    ASYNC_SCAN_YIELD_BYTES
  );
  while (!gen.next().done) {
    await yieldToEventLoop();
  }
}

function buildSecurityReport(
  bytes: Uint8Array,
  started: number,
  state: PdfScanState
): PdfSecurityReport {
  const totalBytes = bytes.byteLength;
  const header = findHeaderOffset(bytes);
  const polyglotReason =
    header.offset > 0 ? detectPolyglotPrefix(bytes.subarray(0, header.offset)) : null;

  const tailStart = Math.max(0, totalBytes - TAIL_PROBE_BYTES);
  const { hasEof, trailingBytes, trailingExecReason } = findTrailingAfterEof(
    bytes.subarray(tailStart)
  );

  for (const refId of state.openActionRefs) {
    if (state.objBenignGoto.get(refId) === true) bumpScanCount(state, 'open_action_dest');
    else bumpScanCount(state, 'open_action');
  }

  const { counts, obfuscatedNames, riskyExtHits, uncHits } = state;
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
  if (trailingExecReason) {
    push(
      'trailing_executable_payload',
      'high',
      'Executable / Archive Appended After %%EOF',
      trailingExecReason,
      trailingBytes
    );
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
  if (counts.has('filter_chain_bomb')) {
    push(
      'filter_chain_bomb',
      'high',
      'Excessive Chained Stream Filters',
      'Stream chains 5 or more compression filters, a pattern used in parser decompression bombs.',
      counts.get('filter_chain_bomb') ?? 1
    );
  }
  if (counts.has('decompression_bomb')) {
    push(
      'decompression_bomb',
      'high',
      'Decompression Bomb Suspected',
      'Compressed object stream expanded more than 100x its raw size (>512 KiB), matching a zip-bomb DoS pattern.',
      counts.get('decompression_bomb') ?? 1
    );
  }
  if (counts.has('nesting_bomb')) {
    push(
      'nesting_bomb',
      'high',
      'Deeply Nested Structure (DoS Risk)',
      'PDF dictionaries/arrays nest deeper than 96 levels, a pattern used to crash recursive parsers.',
      counts.get('nesting_bomb') ?? 1
    );
  }
  if (counts.has('embedded_executable_payload')) {
    push(
      'embedded_executable_payload',
      'high',
      'Embedded Executable / Script Payload',
      'An embedded attachment stream contains executable binary or active script magic headers (PE/ELF/Mach-O/LNK/CAB/script).',
      counts.get('embedded_executable_payload') ?? 1
    );
  }
  if (counts.has('dangerous_uri_scheme')) {
    push(
      'dangerous_uri_scheme',
      'high',
      'Dangerous URI Scheme',
      'Contains hyperlink URI using javascript:, vbscript:, data:text/html, or Windows protocol handlers (ms-msdt:, search-ms:).',
      counts.get('dangerous_uri_scheme') ?? 1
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
      'high',
      'Hex-Obfuscated PDF Keywords',
      'Dangerous dictionary keys use #XX hex encoding, a technique used to evade security scanners.',
      obfuscatedNames
    );
  }
  if (counts.has('jbig2') && (!header.version || !hasEof || trailingBytes > 1024 || obfuscatedNames > 0)) {
    push(
      'jbig2_suspicious_structure',
      'high',
      'JBIG2 Stream with Malformed Structure',
      'Combines /JBIG2Decode compression with structural anomalies (missing header/EOF, trailing payload, or hex-obfuscated keys).',
      counts.get('jbig2') ?? 1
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
  if (counts.has('objstm_overflow')) {
    push(
      'objstm_overflow',
      'high',
      'Unscanned Compressed Object Stream',
      'One or more /ObjStm streams exceeded inflation limits or failed zlib decoding, preventing full inspection.',
      counts.get('objstm_overflow') ?? 1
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
      'info',
      'JBIG2 Image Stream',
      'Uses /JBIG2Decode scanned-page compression (standard in scanned books; rendered inside Folio\'s OS sandbox).',
      counts.get('jbig2') ?? 1
    );
  }
  if (!header.version) {
    push(
      'missing_header',
      'warning',
      'Missing %PDF- Header',
      'File header does not start with a standard %PDF- version signature within the first 1 KB.',
      1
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
  if (counts.has('open_action_dest')) {
    push(
      'open_action_dest',
      'info',
      'Initial View Destination (/OpenAction)',
      'Document opens to a specific page or zoom level (standard viewer destination array).',
      counts.get('open_action_dest') ?? 1
    );
  }
  if (counts.has('embedded_mathml')) {
    push(
      'embedded_mathml',
      'info',
      'MathML Equation Supplements',
      'Contains verified W3C MathML XML accessibility supplements (such as Microsoft Word equations). Folio does not execute attachments.',
      counts.get('embedded_mathml') ?? 1
    );
  }
  if (counts.has('objstm_budget_capped')) {
    push(
      'objstm_budget_capped',
      'info',
      'Large Object Stream Count Capped',
      'Document exceeded the bounded /ObjStm scan budget; remaining streams were skipped for performance.',
      counts.get('objstm_budget_capped') ?? 1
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

/**
 * Pure-TS deep PDF security scanner mirroring `src-tauri/src/pdf_security.rs`.
 * Used automatically on Web/PWA or when raw bytes are inspected in memory.
 */
export function scanPdfBytesSecurity(bytes: Uint8Array): PdfSecurityReport {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const state = createScanState();
  scanPdfTokens(bytes, state, false, false);
  return buildSecurityReport(bytes, started, state);
}

export async function scanPdfBytesSecurityAsync(bytes: Uint8Array): Promise<PdfSecurityReport> {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const state = createScanState();
  await scanPdfTokensAsync(bytes, state, false, true);

  for (const raw of state.pendingFlateMathml) {
    const res = await inflateZlibBounded(raw, MAX_MATHML_INFLATED_BYTES);
    if (res.status === 'ok' && isSafeMathmlXmlBytes(res.bytes)) {
      bumpScanCount(state, 'embedded_mathml');
    } else {
      bumpScanCount(state, 'embedded_file');
    }
  }

  let nestedBytesSinceYield = 0;
  for (const raw of state.pendingFlateObjstm) {
    if (
      state.objstmStreamsScanned >= MAX_OBJSTM_STREAMS ||
      state.totalObjstmInflated >= MAX_TOTAL_OBJSTM_INFLATED_BYTES
    ) {
      bumpScanCount(state, 'objstm_budget_capped');
      continue;
    }
    const remainingBudget = MAX_TOTAL_OBJSTM_INFLATED_BYTES - state.totalObjstmInflated;
    const cap = Math.min(MAX_OBJSTM_INFLATED_BYTES, remainingBudget);
    const res = await inflateZlibBounded(raw, cap);
    if (res.status === 'ok') {
      if (res.bytes.byteLength >= 512 * 1024 && res.bytes.byteLength > raw.byteLength * 100) {
        bumpScanCount(state, 'decompression_bomb');
      }
      state.objstmStreamsScanned += 1;
      state.totalObjstmInflated += res.bytes.byteLength;
      const nestedState = createScanState();
      scanPdfTokens(res.bytes, nestedState, true, false);
      mergeNestedScanState(state, nestedState);
      nestedBytesSinceYield += res.bytes.byteLength;
      if (nestedBytesSinceYield >= ASYNC_SCAN_YIELD_BYTES) {
        nestedBytesSinceYield = 0;
        await yieldToEventLoop();
      }
    } else if (res.status === 'overflow') {
      if (raw.byteLength <= 20 * 1024 && cap >= 512 * 1024) {
        bumpScanCount(state, 'decompression_bomb');
      } else {
        bumpScanCount(state, 'objstm_overflow');
      }
    } else {
      bumpScanCount(state, 'objstm_overflow');
    }
  }

  return buildSecurityReport(bytes, started, state);
}

const MAX_SECURITY_CACHE = 48;
const securityReportCache = new SieveCache<string, PdfSecurityReport>(MAX_SECURITY_CACHE);

export function getCachedSecurityReport(docHash: string): PdfSecurityReport | null {
  return securityReportCache.get(docHash) ?? null;
}

export function setCachedSecurityReport(docHash: string, report: PdfSecurityReport): void {
  securityReportCache.set(docHash, report);
}

export function clearCachedSecurityReport(docHash: string): void {
  securityReportCache.delete(docHash);
}

export interface PdfSandboxStatus {
  active: boolean;
  mode: string;
  details: string[];
}

let cachedSandboxStatus: PdfSandboxStatus | null = null;

export async function getPdfSandboxStatus(): Promise<PdfSandboxStatus> {
  if (cachedSandboxStatus) return cachedSandboxStatus;
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const status = await invoke<PdfSandboxStatus>('pdf_sandbox_status');
      cachedSandboxStatus = status;
      return status;
    } catch {
      // Fall through
    }
  }
  return {
    active: false,
    mode: 'browser-sandbox',
    details: ['Running inside browser sandbox'],
  };
}

export async function scanDocumentSecurity(
  docHash: string,
  opts?: { force?: boolean }
): Promise<PdfSecurityReport | null> {
  if (!opts?.force) {
    const cached = securityReportCache.get(docHash);
    if (cached) return cached;
  }
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const report = await invoke<PdfSecurityReport>('scan_pdf_security', { docHash });
      if (report) setCachedSecurityReport(docHash, report);
      return report;
    } catch {
      // Fall through to in-memory scan if disk entry is absent
    }
  }
  const bytes = await loadDocumentBinary(docHash);
  if (!bytes) return null;
  const isZipEpub =
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04 &&
    !bytes.subarray(0, Math.min(bytes.byteLength, 1024)).some(
      (_, i, a) =>
        i + 4 < a.length &&
        a[i] === 0x25 &&
        a[i + 1] === 0x50 &&
        a[i + 2] === 0x44 &&
        a[i + 3] === 0x46 &&
        a[i + 4] === 0x2d
    );
  const report = isZipEpub
    ? await (await import('@/lib/epubEngine')).scanEpubBytesSecurityAsync(bytes)
    : await scanPdfBytesSecurityAsync(bytes);
  setCachedSecurityReport(docHash, report);
  return report;
}
