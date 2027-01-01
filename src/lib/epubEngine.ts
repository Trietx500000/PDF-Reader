import { isTauriRuntime, loadDocumentBinary } from '@/lib/storage';
import {
  parseZipArchive,
  parseZipDirectory,
  readZipEntry,
  type ZipDirectoryEntry,
} from '@/lib/zipBuilder';
import { SieveCache } from '@/lib/sieveCache';
import type { PdfSecurityFinding, PdfSecurityReport, PdfSecurityRiskLevel } from '@/lib/pdfSecurityScan';

export interface EpubSpineItem {
  id: string;
  href: string;
  mediaType: string;
  linear: boolean;
}

export interface EpubTocEntry {
  title: string;
  href: string;
  spineIndex: number;
  fragment?: string | null;
  level: number;
}

export interface EpubPackageInfo {
  title: string;
  author: string;
  language: string;
  direction: 'ltr' | 'rtl';
  coverPath?: string | null;
  spine: EpubSpineItem[];
  toc: EpubTocEntry[];
}

export interface SanitizedEpubNode {
  kind: 'element' | 'text';
  tag?: string;
  text?: string;
  attrs?: Record<string, string>;
  internalLink?: {
    spineIndex: number;
    fragment?: string;
  };
  externalHref?: string;
  children?: SanitizedEpubNode[];
}

export interface SanitizedEpubChapter {
  spineIndex: number;
  href: string;
  title: string;
  nodes: SanitizedEpubNode[];
  plainText: string;
  blobUrls: string[];
}

const ALLOWED_HTML_TAGS = new Set([
  'article',
  'section',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'code',
  'kbd',
  'samp',
  'var',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'figure',
  'figcaption',
  'hr',
  'br',
  'span',
  'em',
  'strong',
  'b',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'abbr',
  'cite',
  'q',
  'dfn',
  'time',
  'ruby',
  'rt',
  'rp',
  'bdi',
  'bdo',
  'img',
  'a',
]);

const STRIP_WITH_CONTENT_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'noscript',
  'template',
  'head',
  'title',
  'meta',
  'link',
  'base',
  'audio',
  'video',
  'canvas',
  'svg',
]);

const ALLOWED_ATTRS_BY_TAG: Record<string, Set<string>> = {
  '*': new Set(['id', 'lang', 'dir', 'role', 'aria-label', 'aria-describedby', 'title']),
  img: new Set(['alt', 'width', 'height']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  td: new Set(['colspan', 'rowspan']),
  ol: new Set(['start', 'type', 'reversed']),
  abbr: new Set(['title']),
  q: new Set(['cite']),
  blockquote: new Set(['cite']),
};

export function isZipEpubBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const startsZip =
    bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (!startsZip) return false;
  // Reject PDF-ZIP polyglots (ZIP header with %PDF- inside first 1 KiB)
  const limit = Math.min(bytes.byteLength, 1024) - 5;
  for (let i = 0; i <= limit; i++) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d
    ) {
      return false;
    }
  }
  return true;
}

export function isSafeEpubPath(name: string): boolean {
  if (!name || name.length > 512) return false;
  if (name.includes('\0') || name.includes('\\') || name.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(name)) return false;
  return !name.split('/').some((seg) => seg === '..' || seg === '.');
}

function dirOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(0, idx) : '';
}

function percentDecodeSafe(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

export function resolveRelativeEpubPath(baseDir: string, rawHref: string): string | null {
  const withoutFrag = rawHref.split('#')[0] ?? rawHref;
  const withoutQuery = (withoutFrag.split('?')[0] ?? withoutFrag).trim();
  if (!withoutQuery) return null;
  const decoded = percentDecodeSafe(withoutQuery);
  if (decoded.includes('\0') || decoded.includes('\\')) return null;

  const stack: string[] = [];
  if (!decoded.startsWith('/')) {
    for (const seg of baseDir.split('/')) {
      if (seg && seg !== '.') stack.push(seg);
    }
  }
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  const joined = stack.join('/');
  return isSafeEpubPath(joined) ? joined : null;
}

function guessImageMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'image/png';
}

function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed);
}

/**
 * Pure-TS pre-parse EPUB security scanner used in Web/PWA or when bytes are in memory.
 */
function stripCodeAndPreBlocks(lowerText: string): string {
  return lowerText
    .replace(/<(?:code|pre)\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/gi, ' ')
    .replace(/<(code|pre)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi, ' ');
}

function hasActiveScriptOrJsUri(lowerText: string): boolean {
  const withoutCode = stripCodeAndPreBlocks(lowerText);
  if (/<script(?:[\s/>]|$)/i.test(withoutCode)) return true;
  return /\b(?:href|src|action|xlink:href|formaction)\s*=\s*["']?\s*javascript:/i.test(
    withoutCode
  );
}

function hasExternalResourceUrl(lowerText: string): boolean {
  if (/\b(?:href|src|action|xlink:href|formaction)\s*=\s*["']?\s*https?:\/\//i.test(lowerText)) {
    return true;
  }
  return /\burl\s*\(\s*["']?\s*https?:\/\//i.test(lowerText);
}

export function stripXhtmlToPlainText(xhtml: string, maxChars: number): string {
  const cdataBlocks: string[] = [];
  let cleaned = xhtml
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:script|style|head)\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/gi, ' ')
    .replace(/<(script|style|head)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, inner: string) => {
      const idx = cdataBlocks.length;
      cdataBlocks.push(inner);
      return ` \u0000CDATA_${idx}\u0000 `;
    })
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'");
  if (cdataBlocks.length > 0) {
    cleaned = cleaned.replace(
      /\u0000CDATA_(\d+)\u0000/g,
      (_m, n) => cdataBlocks[Number(n)] ?? ''
    );
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

export async function scanEpubBytesSecurityAsync(bytes: Uint8Array): Promise<PdfSecurityReport> {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const findings: PdfSecurityFinding[] = [];
  const push = (
    code: string,
    severity: 'high' | 'warning' | 'info',
    title: string,
    detail: string,
    count: number
  ) => {
    findings.push({ code, severity, title, detail, count });
  };

  let entries: { name: string; bytes: Uint8Array }[] = [];
  try {
    entries = await parseZipArchive(bytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    push(
      'epub_zip_bomb',
      'high',
      'Unsafe or Corrupt EPUB Container',
      msg || 'Archive failed ZIP integrity and size-safety checks.',
      1
    );
    return {
      riskLevel: 'high',
      pdfVersion: 'EPUB',
      hasEof: false,
      leadingBytes: 0,
      trailingBytes: 0,
      isEncrypted: false,
      obfuscatedNames: 0,
      scannedBytes: bytes.byteLength,
      totalBytes: bytes.byteLength,
      elapsedMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started),
      findings,
    };
  }

  let traversalHits = 0;
  let execHits = 0;
  let xxeHits = 0;
  let scriptHits = 0;
  let drmHits = 0;
  let externalUriHits = 0;
  const decoder = new TextDecoder('utf-8', { fatal: false });

  for (const entry of entries) {
    const lowerName = entry.name.toLowerCase();
    if (!isSafeEpubPath(entry.name)) traversalHits += 1;

    if (/\.(exe|dll|bat|cmd|ps1|vbs|hta|scr|msi|sh)$/i.test(lowerName)) {
      execHits += 1;
    } else if (lowerName.endsWith('.js')) {
      scriptHits += 1;
    }

    const isXmlOrHtml = /\.(xhtml|html|htm|xml|opf|ncx)$/i.test(lowerName);
    if (!isXmlOrHtml && entry.bytes.byteLength >= 4) {
      const b = entry.bytes;
      const isPe = b[0] === 0x4d && b[1] === 0x5a && (b[2] < 0x20 || b[2] >= 0x7f || b[3] === 0);
      const isElf = b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46;
      if (isPe || isElf) execHits += 1;
    }

    if (isXmlOrHtml) {
      const sample = decoder.decode(entry.bytes.subarray(0, Math.min(entry.bytes.byteLength, 256 * 1024))).toLowerCase();
      if (sample.includes('<!entity') && (sample.includes('system') || sample.includes('public'))) {
        xxeHits += 1;
      }
      if (hasActiveScriptOrJsUri(sample)) {
        scriptHits += 1;
      }
      if (hasExternalResourceUrl(sample)) {
        externalUriHits += 1;
      }
      if (lowerName === 'meta-inf/encryption.xml') {
        const onlyFontObf =
          sample.includes('idpf.org/2008/embedding') &&
          !sample.includes('.xhtml') &&
          !sample.includes('.html');
        if (!onlyFontObf && sample.includes('<encrypteddata')) drmHits += 1;
      }
    }
  }

  if (traversalHits > 0) {
    push(
      'epub_path_traversal',
      'high',
      'Unsafe Archive Entry Path',
      'EPUB archive contains path-traversal or absolute file paths.',
      traversalHits
    );
  }
  if (xxeHits > 0) {
    push(
      'epub_xxe',
      'high',
      'XML External Entity (XXE)',
      'EPUB XML/XHTML declares external DTD entities that can target local files.',
      xxeHits
    );
  }
  if (execHits > 0) {
    push(
      'embedded_executable_payload',
      'high',
      'Embedded Executable Payload',
      'EPUB container includes executable binaries or unsafe files.',
      execHits
    );
  }
  if (drmHits > 0) {
    push(
      'epub_drm',
      'warning',
      'DRM-Protected Content',
      'EPUB declares encrypted chapter content (META-INF/encryption.xml).',
      drmHits
    );
  }
  if (scriptHits > 0) {
    push(
      'epub_scripts',
      'warning',
      'Embedded Scripts Stripped',
      'EPUB contains <script> tags or JavaScript references. Folio strips all scripts and styles before rendering.',
      scriptHits
    );
  }
  if (externalUriHits > 0) {
    push(
      'external_uri',
      'info',
      'External Hyperlinks',
      'Book chapters reference external web URLs. Remote tracking images are blocked.',
      externalUriHits
    );
  }

  const riskLevel: PdfSecurityRiskLevel = findings.some((f) => f.severity === 'high')
    ? 'high'
    : findings.some((f) => f.severity === 'warning')
      ? 'caution'
      : 'safe';

  return {
    riskLevel,
    pdfVersion: 'EPUB',
    hasEof: true,
    leadingBytes: 0,
    trailingBytes: 0,
    isEncrypted: drmHits > 0,
    obfuscatedNames: 0,
    scannedBytes: bytes.byteLength,
    totalBytes: bytes.byteLength,
    elapsedMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started),
    findings,
  };
}

// ---------------------------------------------------------------------------
// In-Memory Web/Fallback Archive Parser (uses existing parseZipArchive)
// ---------------------------------------------------------------------------

function parseXmlString(xml: string): Document | null {
  if (typeof DOMParser === 'undefined') return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) {
    return parser.parseFromString(xml, 'text/html');
  }
  return doc;
}

function getElementsByLocalName(root: Document | Element, localName: string): Element[] {
  const target = localName.toLowerCase();
  const out: Element[] = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    const name = (el.localName || el.tagName.split(':').pop() || '').toLowerCase();
    if (name === target) out.push(el);
  }
  return out;
}

function findEntryCaseInsensitive<T>(
  entries: Map<string, T>,
  target: string
): { path: string; value: T } | null {
  const direct = entries.get(target);
  if (direct !== undefined) return { path: target, value: direct };
  const lower = target.toLowerCase();
  for (const [k, v] of entries.entries()) {
    if (k.toLowerCase() === lower) return { path: k, value: v };
  }
  return null;
}

interface ParsedOpfData {
  title: string;
  author: string;
  language: string;
  direction: 'ltr' | 'rtl';
  coverPath: string | null;
  spine: EpubSpineItem[];
  spineIdxByPath: Map<string, number>;
  navPath: string | null;
  ncxPath: string | null;
}

function parseContainerOpfPath(containerBytes: Uint8Array, decoder: TextDecoder): string {
  const cDoc = parseXmlString(decoder.decode(containerBytes));
  const rootfile = cDoc ? getElementsByLocalName(cDoc, 'rootfile')[0] : null;
  const opfRaw = rootfile?.getAttribute('full-path');
  if (!opfRaw) throw new Error('Invalid EPUB: missing rootfile full-path');
  const opfDecoded = percentDecodeSafe(opfRaw.trim());
  if (!isSafeEpubPath(opfDecoded)) throw new Error('Invalid EPUB: unsafe OPF path');
  return opfDecoded;
}

function parseOpfDocument(opfPath: string, opfBytes: Uint8Array, decoder: TextDecoder): ParsedOpfData {
  const opfDir = dirOf(opfPath);
  const opfDoc = parseXmlString(decoder.decode(opfBytes));
  if (!opfDoc) throw new Error('Invalid EPUB: failed to parse OPF package XML');

  const title =
    getElementsByLocalName(opfDoc, 'title')[0]?.textContent?.trim() || 'Untitled Book';
  const author =
    getElementsByLocalName(opfDoc, 'creator')[0]?.textContent?.trim() || '';
  const language =
    getElementsByLocalName(opfDoc, 'language')[0]?.textContent?.trim() || 'en';

  let coverMetaId: string | null = null;
  for (const meta of getElementsByLocalName(opfDoc, 'meta')) {
    if (meta.getAttribute('name')?.toLowerCase() === 'cover') {
      coverMetaId = meta.getAttribute('content');
      break;
    }
  }

  const manifest = new Map<string, { id: string; href: string; mediaType: string; properties: string }>();
  let navPath: string | null = null;
  let coverPath: string | null = null;
  let ncxFallbackId: string | null = null;

  for (const item of getElementsByLocalName(opfDoc, 'item')) {
    const id = item.getAttribute('id') ?? '';
    const rawHref = item.getAttribute('href') ?? '';
    const resolved = id && rawHref ? resolveRelativeEpubPath(opfDir, rawHref) : null;
    if (!resolved) continue;
    const mediaType = item.getAttribute('media-type') ?? '';
    const properties = item.getAttribute('properties') ?? '';
    const props = properties.split(/\s+/).filter(Boolean);
    if (props.includes('nav') && !navPath) navPath = resolved;
    if (props.includes('cover-image') && !coverPath) coverPath = resolved;
    if (mediaType.toLowerCase() === 'application/x-dtbncx+xml' && !ncxFallbackId) {
      ncxFallbackId = id;
    }
    manifest.set(id, { id, href: resolved, mediaType, properties });
  }

  if (!coverPath && coverMetaId) {
    const cItem = manifest.get(coverMetaId);
    if (cItem && cItem.mediaType.startsWith('image/')) coverPath = cItem.href;
  }

  const spineEl = getElementsByLocalName(opfDoc, 'spine')[0];
  const direction: 'ltr' | 'rtl' =
    spineEl?.getAttribute('page-progression-direction')?.toLowerCase() === 'rtl' ? 'rtl' : 'ltr';
  const spineTocId = spineEl?.getAttribute('toc') || ncxFallbackId;

  const spine: EpubSpineItem[] = [];
  const seen = new Set<string>();
  for (const itemref of getElementsByLocalName(opfDoc, 'itemref')) {
    const idref = itemref.getAttribute('idref') ?? '';
    const linear = itemref.getAttribute('linear')?.toLowerCase() !== 'no';
    const item = manifest.get(idref);
    if (!item || seen.has(item.id) || item.properties.includes('nav')) continue;
    seen.add(item.id);
    spine.push({
      id: item.id,
      href: item.href,
      mediaType: item.mediaType,
      linear,
    });
  }
  if (spine.length === 0) {
    for (const item of manifest.values()) {
      if (item.mediaType.includes('html')) {
        spine.push({ id: item.id, href: item.href, mediaType: item.mediaType, linear: true });
      }
    }
  }
  if (spine.length === 0) throw new Error('Invalid EPUB: contains zero readable chapters');

  const spineIdxByPath = new Map<string, number>();
  spine.forEach((s, i) => spineIdxByPath.set(s.href, i));
  const ncxPath = spineTocId ? (manifest.get(spineTocId)?.href ?? null) : null;

  return {
    title,
    author,
    language,
    direction,
    coverPath,
    spine,
    spineIdxByPath,
    navPath,
    ncxPath,
  };
}

function parseNavTocFromBytes(
  navPath: string,
  navBytes: Uint8Array,
  spineIdxByPath: Map<string, number>,
  decoder: TextDecoder
): EpubTocEntry[] {
  const toc: EpubTocEntry[] = [];
  const navDoc = parseXmlString(decoder.decode(navBytes));
  if (!navDoc) return toc;
  const navs = getElementsByLocalName(navDoc, 'nav');
  const tocNav =
    navs.find((n) => (n.getAttribute('epub:type') ?? n.getAttribute('type') ?? '').includes('toc')) ??
    navs[0];
  if (!tocNav) return toc;

  const navDir = dirOf(navPath);
  const walkList = (listEl: Element, level: number) => {
    for (let i = 0; i < listEl.children.length; i++) {
      const child = listEl.children[i];
      if (child.tagName.toLowerCase().endsWith('li')) {
        const anchor = Array.from(child.children).find((c) =>
          c.tagName.toLowerCase().endsWith('a')
        );
        if (anchor) {
          const href = anchor.getAttribute('href') ?? '';
          const [filePart, frag] = href.split('#');
          const resolved = resolveRelativeEpubPath(navDir, filePart ?? '');
          const label = anchor.textContent?.trim() ?? '';
          if (resolved && label) {
            toc.push({
              title: label,
              href: resolved,
              spineIndex: spineIdxByPath.get(resolved) ?? 0,
              fragment: frag ? percentDecodeSafe(frag) : null,
              level: Math.min(4, level),
            });
          }
        }
        const subOl = Array.from(child.children).find((c) =>
          c.tagName.toLowerCase().endsWith('ol')
        );
        if (subOl) walkList(subOl, level + 1);
      }
    }
  };
  const topOl = Array.from(tocNav.children).find((c) =>
    c.tagName.toLowerCase().endsWith('ol')
  );
  if (topOl) walkList(topOl, 0);
  return toc;
}

function parseNcxTocFromBytes(
  ncxPath: string,
  ncxBytes: Uint8Array,
  spineIdxByPath: Map<string, number>,
  decoder: TextDecoder
): EpubTocEntry[] {
  const toc: EpubTocEntry[] = [];
  const ncxDoc = parseXmlString(decoder.decode(ncxBytes));
  const navMap = ncxDoc ? getElementsByLocalName(ncxDoc, 'navmap')[0] : null;
  if (!navMap) return toc;

  const ncxDir = dirOf(ncxPath);
  const walkNavPoints = (parent: Element, level: number) => {
    for (let i = 0; i < parent.children.length; i++) {
      const el = parent.children[i];
      if ((el.localName || el.tagName).toLowerCase() !== 'navpoint') continue;
      const textEl = getElementsByLocalName(el, 'text')[0];
      const contentEl = Array.from(el.children).find(
        (c) => (c.localName || c.tagName).toLowerCase() === 'content'
      );
      const rawSrc = contentEl?.getAttribute('src') ?? '';
      const [filePart, frag] = rawSrc.split('#');
      const resolved = resolveRelativeEpubPath(ncxDir, filePart ?? '');
      if (resolved) {
        toc.push({
          title: textEl?.textContent?.trim() || `Chapter ${(spineIdxByPath.get(resolved) ?? 0) + 1}`,
          href: resolved,
          spineIndex: spineIdxByPath.get(resolved) ?? 0,
          fragment: frag ? percentDecodeSafe(frag) : null,
          level: Math.min(4, level),
        });
      }
      walkNavPoints(el, level + 1);
    }
  };
  walkNavPoints(navMap, 0);
  return toc;
}

function buildFallbackToc(spine: EpubSpineItem[]): EpubTocEntry[] {
  return spine.map((s, idx) => ({
    title: `Chapter ${idx + 1}`,
    href: s.href,
    spineIndex: idx,
    fragment: null,
    level: 0,
  }));
}

function parsePackageFromEntryMap(entries: Map<string, Uint8Array>): EpubPackageInfo {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const container = findEntryCaseInsensitive(entries, 'META-INF/container.xml');
  if (!container) throw new Error('Invalid EPUB: missing META-INF/container.xml');

  const opfDecoded = parseContainerOpfPath(container.value, decoder);
  const opfEntry = findEntryCaseInsensitive(entries, opfDecoded);
  if (!opfEntry) throw new Error(`Invalid EPUB: missing OPF file (${opfDecoded})`);

  const opf = parseOpfDocument(opfEntry.path, opfEntry.value, decoder);
  let toc: EpubTocEntry[] = [];
  if (opf.navPath) {
    const navEntry = findEntryCaseInsensitive(entries, opf.navPath);
    if (navEntry) {
      toc = parseNavTocFromBytes(navEntry.path, navEntry.value, opf.spineIdxByPath, decoder);
    }
  }
  if (toc.length === 0 && opf.ncxPath) {
    const ncxEntry = findEntryCaseInsensitive(entries, opf.ncxPath);
    if (ncxEntry) {
      toc = parseNcxTocFromBytes(ncxEntry.path, ncxEntry.value, opf.spineIdxByPath, decoder);
    }
  }
  if (toc.length === 0) {
    toc = buildFallbackToc(opf.spine);
  }

  return {
    title: opf.title,
    author: opf.author,
    language: opf.language,
    direction: opf.direction,
    coverPath: opf.coverPath,
    spine: opf.spine,
    toc,
  };
}

async function parsePackageFromLazyArchive(
  readByPath: (target: string) => Promise<{ path: string; bytes: Uint8Array } | null>
): Promise<EpubPackageInfo> {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const container = await readByPath('META-INF/container.xml');
  if (!container) throw new Error('Invalid EPUB: missing META-INF/container.xml');

  const opfDecoded = parseContainerOpfPath(container.bytes, decoder);
  const opfEntry = await readByPath(opfDecoded);
  if (!opfEntry) throw new Error(`Invalid EPUB: missing OPF file (${opfDecoded})`);

  const opf = parseOpfDocument(opfEntry.path, opfEntry.bytes, decoder);
  let toc: EpubTocEntry[] = [];
  if (opf.navPath) {
    const navEntry = await readByPath(opf.navPath);
    if (navEntry) {
      toc = parseNavTocFromBytes(navEntry.path, navEntry.bytes, opf.spineIdxByPath, decoder);
    }
  }
  if (toc.length === 0 && opf.ncxPath) {
    const ncxEntry = await readByPath(opf.ncxPath);
    if (ncxEntry) {
      toc = parseNcxTocFromBytes(ncxEntry.path, ncxEntry.bytes, opf.spineIdxByPath, decoder);
    }
  }
  if (toc.length === 0) {
    toc = buildFallbackToc(opf.spine);
  }

  return {
    title: opf.title,
    author: opf.author,
    language: opf.language,
    direction: opf.direction,
    coverPath: opf.coverPath,
    spine: opf.spine,
    toc,
  };
}

// ---------------------------------------------------------------------------
// Strict Inert-DOM Sanitizer -> React-Renderable Safe Node Tree
// ---------------------------------------------------------------------------

/**
 * Parses untrusted EPUB XHTML into a strictly allowlisted `SanitizedEpubNode[]` tree
 * using an inert `DOMParser`. No HTML string is ever passed to `innerHTML` or an `<iframe>`.
 */
export function sanitizeEpubXhtmlToNodes(
  rawXhtml: string,
  chapterPath: string,
  spineIndexByPath: Map<string, number>,
  imageSrcResolver: (resolvedPath: string) => Promise<string | null>,
  chapterTitleFallback: string
): Promise<{ title: string; nodes: SanitizedEpubNode[]; plainText: string }> {
  return (async () => {
    const parser = new DOMParser();
    // Try XML first; fall back to inert HTML parser for lenient EPUB 2 markup
    let doc = parser.parseFromString(rawXhtml, 'application/xhtml+xml');
    if (doc.querySelector('parsererror') || !doc.body) {
      doc = parser.parseFromString(rawXhtml, 'text/html');
    }
    const baseDir = dirOf(chapterPath);
    const title =
      doc.querySelector('h1, h2')?.textContent?.trim() ||
      doc.title?.trim() ||
      chapterTitleFallback;
    const textParts: string[] = [];

    const walk = async (node: Node): Promise<SanitizedEpubNode[]> => {
      if (node.nodeType === 3 /* TEXT_NODE */ || node.nodeType === 4 /* CDATA_SECTION_NODE */) {
        const val = node.nodeValue ?? '';
        if (!val) return [];
        textParts.push(val);
        return [{ kind: 'text', text: val }];
      }
      if (node.nodeType !== 1 /* ELEMENT_NODE */) return [];
      const el = node as Element;
      const tag = (el.localName || el.tagName).toLowerCase();
      if (STRIP_WITH_CONTENT_TAGS.has(tag)) return [];

      // Unwrap disallowed wrapper elements while preserving safe child text/blocks
      if (!ALLOWED_HTML_TAGS.has(tag)) {
        const unwrapped: SanitizedEpubNode[] = [];
        for (let i = 0; i < el.childNodes.length; i++) {
          const kids = await walk(el.childNodes[i]);
          unwrapped.push(...kids);
        }
        return unwrapped;
      }

      const attrs: Record<string, string> = {};
      const globalAllowed = ALLOWED_ATTRS_BY_TAG['*'];
      const tagAllowed = ALLOWED_ATTRS_BY_TAG[tag];
      for (let i = 0; i < el.attributes.length; i++) {
        const attr = el.attributes[i];
        const aName = attr.name.toLowerCase();
        if (aName.startsWith('on')) continue;
        if (globalAllowed?.has(aName) || tagAllowed?.has(aName)) {
          attrs[aName] = attr.value;
        }
      }

      if (tag === 'img') {
        const rawSrc = (el.getAttribute('src') ?? el.getAttribute('xlink:href') ?? '').trim();
        if (!rawSrc || /^https?:\/\//i.test(rawSrc) || /^javascript:/i.test(rawSrc)) {
          return [];
        }
        if (rawSrc.startsWith('data:image/')) {
          attrs.src = rawSrc;
        } else {
          const resolved = resolveRelativeEpubPath(baseDir, rawSrc);
          if (!resolved) return [];
          const blobUrl = await imageSrcResolver(resolved);
          if (!blobUrl) return [];
          attrs.src = blobUrl;
        }
        return [{ kind: 'element', tag: 'img', attrs, children: [] }];
      }

      let internalLink: SanitizedEpubNode['internalLink'];
      let externalHref: string | undefined;
      if (tag === 'a') {
        const rawHref = (el.getAttribute('href') ?? '').trim();
        if (rawHref.startsWith('#')) {
          internalLink = {
            spineIndex: spineIndexByPath.get(chapterPath) ?? 0,
            fragment: percentDecodeSafe(rawHref.slice(1)),
          };
        } else if (isSafeExternalUrl(rawHref)) {
          externalHref = rawHref;
        } else if (rawHref && !/^(javascript|vbscript|data|file|smb):/i.test(rawHref)) {
          const [filePart, frag] = rawHref.split('#');
          const resolved = resolveRelativeEpubPath(baseDir, filePart ?? '');
          if (resolved && spineIndexByPath.has(resolved)) {
            internalLink = {
              spineIndex: spineIndexByPath.get(resolved)!,
              fragment: frag ? percentDecodeSafe(frag) : undefined,
            };
          }
        }
      }

      const children: SanitizedEpubNode[] = [];
      for (let i = 0; i < el.childNodes.length; i++) {
        const kids = await walk(el.childNodes[i]);
        children.push(...kids);
      }

      return [
        {
          kind: 'element',
          tag,
          attrs,
          ...(internalLink ? { internalLink } : {}),
          ...(externalHref ? { externalHref } : {}),
          children,
        },
      ];
    };

    const rootEl = doc.body ?? doc.documentElement;
    const nodes: SanitizedEpubNode[] = [];
    if (rootEl) {
      for (let i = 0; i < rootEl.childNodes.length; i++) {
        const kids = await walk(rootEl.childNodes[i]);
        nodes.push(...kids);
      }
    }

    return {
      title,
      nodes,
      plainText: textParts.join(' ').replace(/\s+/g, ' ').trim(),
    };
  })();
}

// ---------------------------------------------------------------------------
// Unified Singleton Engine (Tauri Disk Streaming + Web/PWA ZIP Fallback)
// ---------------------------------------------------------------------------

function toUint8(raw: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw);
}

interface WebZipArchive {
  bytes: Uint8Array;
  exact: Map<string, ZipDirectoryEntry>;
  lower: Map<string, ZipDirectoryEntry>;
}

const MAX_EPUB_ENTRY_CACHE_ITEMS = 64;
const MAX_EPUB_CACHED_ENTRY_BYTES = 4 * 1024 * 1024;

class EpubEngine {
  private maxKeep = 2;
  private pkgCache = new SieveCache<string, EpubPackageInfo>(this.maxKeep);
  private webZipCache = new SieveCache<string, WebZipArchive>(this.maxKeep);
  private entryCache = new SieveCache<string, Uint8Array>(MAX_EPUB_ENTRY_CACHE_ITEMS);

  private async ensureWebArchive(
    docHash: string,
    rawBytes?: Uint8Array
  ): Promise<WebZipArchive> {
    const cached = this.webZipCache.get(docHash);
    if (cached) return cached;
    const bytes = rawBytes ?? (await loadDocumentBinary(docHash));
    if (!bytes) throw new Error('EPUB binary is missing from local storage');
    const dirEntries = parseZipDirectory(bytes);
    const exact = new Map<string, ZipDirectoryEntry>();
    const lower = new Map<string, ZipDirectoryEntry>();
    for (const entry of dirEntries) {
      exact.set(entry.name, entry);
      const low = entry.name.toLowerCase();
      if (!lower.has(low)) lower.set(low, entry);
    }
    const archive: WebZipArchive = { bytes, exact, lower };
    this.webZipCache.set(docHash, archive);
    return archive;
  }

  private async readWebArchiveEntry(
    docHash: string,
    archive: WebZipArchive,
    target: string
  ): Promise<{ path: string; bytes: Uint8Array } | null> {
    const dirEntry = archive.exact.get(target) ?? archive.lower.get(target.toLowerCase());
    if (!dirEntry) return null;
    const cacheKey = `${docHash}\0${dirEntry.name.toLowerCase()}`;
    const cached = this.entryCache.get(cacheKey);
    if (cached) return { path: dirEntry.name, bytes: cached };
    const bytes = await readZipEntry(archive.bytes, dirEntry);
    if (bytes.byteLength <= MAX_EPUB_CACHED_ENTRY_BYTES) {
      this.entryCache.set(cacheKey, bytes);
    }
    return { path: dirEntry.name, bytes };
  }

  async loadPackage(docHash: string, rawBytes?: Uint8Array): Promise<EpubPackageInfo> {
    const cached = this.pkgCache.get(docHash);
    if (cached) return cached;

    if (isTauriRuntime() && !rawBytes) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const info = await invoke<EpubPackageInfo>('epub_inspect_package', { docHash });
        this.pkgCache.set(docHash, info);
        return info;
      } catch {
        // Fall through to in-memory lazy ZIP reader if stored only in IndexedDB
      }
    }

    const archive = await this.ensureWebArchive(docHash, rawBytes);
    const info = await parsePackageFromLazyArchive((target) =>
      this.readWebArchiveEntry(docHash, archive, target)
    );
    this.pkgCache.set(docHash, info);
    return info;
  }

  private async readEntryBytes(docHash: string, entryPath: string): Promise<Uint8Array | null> {
    if (!isSafeEpubPath(entryPath)) return null;
    const cacheKey = `${docHash}\0${entryPath.toLowerCase()}`;
    const cachedEntry = this.entryCache.get(cacheKey);
    if (cachedEntry) return cachedEntry;

    if (isTauriRuntime() && !this.webZipCache.has(docHash)) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('epub_read_entry', {
          docHash,
          entryPath,
        });
        const bytes = toUint8(raw);
        if (bytes.byteLength <= MAX_EPUB_CACHED_ENTRY_BYTES) {
          this.entryCache.set(cacheKey, bytes);
        }
        return bytes;
      } catch {
        return null;
      }
    }
    try {
      const archive = await this.ensureWebArchive(docHash);
      const found = await this.readWebArchiveEntry(docHash, archive, entryPath);
      return found?.bytes ?? null;
    } catch {
      return null;
    }
  }

  async loadChapterContent(docHash: string, spineIndex: number): Promise<SanitizedEpubChapter> {
    const pkg = await this.loadPackage(docHash);
    const safeIdx = Math.max(0, Math.min(pkg.spine.length - 1, spineIndex));
    const item = pkg.spine[safeIdx];
    const raw = await this.readEntryBytes(docHash, item.href);
    if (!raw) throw new Error(`Could not read chapter ${safeIdx + 1}`);

    const xhtml = new TextDecoder('utf-8', { fatal: false }).decode(raw);
    const spineIndexByPath = new Map<string, number>();
    pkg.spine.forEach((s, i) => spineIndexByPath.set(s.href, i));

    const blobUrlMap = new Map<string, string>();
    const imageResolver = async (resolvedPath: string): Promise<string | null> => {
      const existing = blobUrlMap.get(resolvedPath);
      if (existing) return existing;
      const imgBytes = await this.readEntryBytes(docHash, resolvedPath);
      if (!imgBytes || imgBytes.byteLength === 0) return null;
      const mime = guessImageMime(resolvedPath);
      const ab = imgBytes.buffer.slice(
        imgBytes.byteOffset,
        imgBytes.byteOffset + imgBytes.byteLength
      ) as ArrayBuffer;
      const url = URL.createObjectURL(new Blob([ab], { type: mime }));
      blobUrlMap.set(resolvedPath, url);
      return url;
    };

    const tocMatch = pkg.toc.find((t) => t.spineIndex === safeIdx)?.title;
    const sanitized = await sanitizeEpubXhtmlToNodes(
      xhtml,
      item.href,
      spineIndexByPath,
      imageResolver,
      tocMatch || `Chapter ${safeIdx + 1}`
    );

    return {
      spineIndex: safeIdx,
      href: item.href,
      title: sanitized.title,
      nodes: sanitized.nodes,
      plainText: sanitized.plainText,
      blobUrls: Array.from(blobUrlMap.values()),
    };
  }

  async extractChapterPlainText(docHash: string, spineIndex: number): Promise<string> {
    const pkg = await this.loadPackage(docHash);
    const safeIdx = Math.max(0, Math.min(pkg.spine.length - 1, spineIndex));
    const item = pkg.spine[safeIdx];
    const raw = await this.readEntryBytes(docHash, item.href);
    if (!raw) return '';
    const xhtml = new TextDecoder('utf-8', { fatal: false }).decode(raw);
    return stripXhtmlToPlainText(xhtml, 120_000);
  }

  async renderCoverThumbnail(docHash: string, targetWidth = 220): Promise<string | undefined> {
    try {
      const pkg = await this.loadPackage(docHash);
      if (!pkg.coverPath) return undefined;
      const bytes = await this.readEntryBytes(docHash, pkg.coverPath);
      if (!bytes || bytes.byteLength === 0) return undefined;
      const mime = guessImageMime(pkg.coverPath);
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const blob = new Blob([ab], { type: mime });
      if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
        return undefined;
      }
      const bmp = await createImageBitmap(blob);
      try {
        const scale = targetWidth / Math.max(1, bmp.width);
        const w = Math.max(1, Math.round(targetWidth));
        const h = Math.max(1, Math.round(bmp.height * scale));
        const canvas = document.createElement('canvas');
        try {
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) return undefined;
          ctx.drawImage(bmp, 0, 0, w, h);
          return canvas.toDataURL('image/webp', 0.82);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      } finally {
        bmp.close();
      }
    } catch {
      return undefined;
    }
  }

  async indexSearchNative(docHash: string, searchableTitle: string): Promise<number | null> {
    if (!isTauriRuntime()) return null;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<number>('epub_index_search', { docHash, searchableTitle });
    } catch {
      return null;
    }
  }

  evictDocument(docHash: string): void {
    this.pkgCache.delete(docHash);
    this.webZipCache.delete(docHash);
    const prefix = `${docHash}\0`;
    this.entryCache.deleteWhere((k) => k.startsWith(prefix));
    if (isTauriRuntime()) {
      void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('epub_evict_cache', { docHash }))
        .catch(() => {});
    }
  }
}

export const epubEngine = new EpubEngine();
export { parsePackageFromEntryMap };
