import type {
  DocumentSidecar,
  HighlightItem,
  InkStroke,
  MathNodeItem,
  NoteBoxItem,
  PastedImageItem,
  StampItem,
  TextBoxItem,
  WhiteoutItem,
} from '@/types/folio';
import { ASSET_URI_PREFIX, dehydrateAssetRefSync } from '@/lib/storage/assetStore';

export interface SqlPageAnnotation {
  pageId: string;
  pageJson: string;
}

export interface SqlSidecarPayload {
  headerJson: string;
  pages: SqlPageAnnotation[];
  updatedAt: number;
}

export interface SidecarViewHeader {
  version: 1;
  docHash: string;
  currentPage: number;
  scrollPageOffset: number;
  zoom: number;
  bookmarks: number[];
  pageOrder: DocumentSidecar['pageOrder'];
  insertedPages: DocumentSidecar['insertedPages'];
  formulaPeeks: DocumentSidecar['formulaPeeks'];
  scratchpadTemplate: DocumentSidecar['scratchpadTemplate'];
  updatedAt: number;
}

interface PageOverlayBucket {
  highlights?: HighlightItem[];
  strokes?: InkStroke[];
  textBoxes?: TextBoxItem[];
  mathNodes?: MathNodeItem[];
  noteBoxes?: NoteBoxItem[];
  stamps?: StampItem[];
  whiteouts?: WhiteoutItem[];
  images?: PastedImageItem[];
}

export interface SidecarOverlayRefs {
  highlights: DocumentSidecar['highlights'];
  strokes: DocumentSidecar['strokes'];
  textBoxes: DocumentSidecar['textBoxes'];
  mathNodes: DocumentSidecar['mathNodes'];
  noteBoxes: DocumentSidecar['noteBoxes'];
  stamps: DocumentSidecar['stamps'];
  whiteouts: DocumentSidecar['whiteouts'];
  images: DocumentSidecar['images'];
  formulaPeeks: DocumentSidecar['formulaPeeks'];
}

export function createEmptySidecar(docHash: string): DocumentSidecar {
  return {
    version: 1,
    docHash,
    currentPage: 1,
    scrollPageOffset: 0,
    zoom: 1,
    bookmarks: [],
    pageOrder: null,
    insertedPages: [],
    highlights: [],
    strokes: [],
    textBoxes: [],
    mathNodes: [],
    noteBoxes: [],
    stamps: [],
    whiteouts: [],
    images: [],
    formulaPeeks: [],
    scratchpadTemplate: 'dot',
    updatedAt: Date.now(),
  };
}

export function partitionSidecarByPage(
  sidecar: DocumentSidecar,
  dehydrateRef: (url: string) => string = dehydrateAssetRefSync
): {
  headerJson: string;
  pages: Map<string, string>;
} {
  const header: SidecarViewHeader = {
    version: 1,
    docHash: sidecar.docHash,
    currentPage: sidecar.currentPage,
    scrollPageOffset: sidecar.scrollPageOffset ?? 0,
    zoom: sidecar.zoom,
    bookmarks: sidecar.bookmarks,
    pageOrder: sidecar.pageOrder,
    insertedPages: sidecar.insertedPages,
    formulaPeeks: sidecar.formulaPeeks.map((fp) => ({
      ...fp,
      dataUrl: dehydrateRef(fp.dataUrl),
    })),
    scratchpadTemplate: sidecar.scratchpadTemplate,
    updatedAt: sidecar.updatedAt,
  };

  const buckets = new Map<string, PageOverlayBucket>();
  const ensure = (pageId: string): PageOverlayBucket => {
    let b = buckets.get(pageId);
    if (!b) {
      b = {};
      buckets.set(pageId, b);
    }
    return b;
  };

  for (const item of sidecar.highlights) {
    const b = ensure(item.pageId);
    (b.highlights ??= []).push(item);
  }
  for (const item of sidecar.strokes) {
    const b = ensure(item.pageId);
    (b.strokes ??= []).push(item);
  }
  for (const item of sidecar.textBoxes) {
    const b = ensure(item.pageId);
    (b.textBoxes ??= []).push(item);
  }
  for (const item of sidecar.mathNodes) {
    const b = ensure(item.pageId);
    (b.mathNodes ??= []).push(item);
  }
  for (const item of sidecar.noteBoxes) {
    const b = ensure(item.pageId);
    (b.noteBoxes ??= []).push(item);
  }
  for (const item of sidecar.stamps) {
    const b = ensure(item.pageId);
    (b.stamps ??= []).push(item);
  }
  for (const item of sidecar.whiteouts) {
    const b = ensure(item.pageId);
    (b.whiteouts ??= []).push(item);
  }
  for (const item of sidecar.images) {
    const b = ensure(item.pageId);
    (b.images ??= []).push({ ...item, dataUrl: dehydrateRef(item.dataUrl) });
  }

  const pages = new Map<string, string>();
  for (const [pageId, bucket] of buckets.entries()) {
    pages.set(pageId, JSON.stringify(bucket));
  }

  return { headerJson: JSON.stringify(header), pages };
}

export function computeSidecarDelta(
  prevSnapshots: ReadonlyMap<string, string> | undefined,
  nextPages: ReadonlyMap<string, string>
): {
  upsertedPages: SqlPageAnnotation[];
  deletedPageIds: string[];
} {
  const upsertedPages: SqlPageAnnotation[] = [];
  const deletedPageIds: string[] = [];

  for (const [pageId, pageJson] of nextPages.entries()) {
    if (!prevSnapshots || prevSnapshots.get(pageId) !== pageJson) {
      upsertedPages.push({ pageId, pageJson });
    }
  }

  if (prevSnapshots) {
    for (const oldPageId of prevSnapshots.keys()) {
      if (!nextPages.has(oldPageId)) {
        deletedPageIds.push(oldPageId);
      }
    }
  }

  return { upsertedPages, deletedPageIds };
}

const SAFE_SIDECAR_DOC_HASH_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_SIDECAR_ASSET_RE = /^[a-f0-9]{64}\.(png|jpg|webp|bin)$/i;
const SAFE_SIDECAR_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;

function isSafeSidecarMediaUrl(val: unknown): val is string {
  if (typeof val !== 'string' || !val) return false;
  if (val.startsWith(ASSET_URI_PREFIX)) {
    return SAFE_SIDECAR_ASSET_RE.test(val.slice(ASSET_URI_PREFIX.length));
  }
  if (val.startsWith('blob:')) return true;
  return SAFE_SIDECAR_DATA_IMAGE_RE.test(val);
}

export function normalizeSidecar(docHash: string, raw: unknown): DocumentSidecar {
  const base = createEmptySidecar(docHash);
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Partial<DocumentSidecar>;
  const safeNum = (val: unknown, fallback: number, min: number, max: number): number =>
    typeof val === 'number' && Number.isFinite(val)
      ? Math.max(min, Math.min(max, val))
      : fallback;

  return {
    version: 1,
    docHash:
      typeof r.docHash === 'string' && SAFE_SIDECAR_DOC_HASH_RE.test(r.docHash)
        ? r.docHash
        : docHash,
    currentPage: Math.round(safeNum(r.currentPage, 1, 1, 100_000)),
    scrollPageOffset: Number(safeNum(r.scrollPageOffset, 0, 0, 1).toFixed(3)),
    zoom: Number(safeNum(r.zoom, 1, 0.5, 4).toFixed(2)),
    bookmarks: Array.isArray(r.bookmarks)
      ? r.bookmarks.filter(
          (b): b is number => typeof b === 'number' && Number.isFinite(b) && b >= 1
        )
      : [],
    pageOrder: Array.isArray(r.pageOrder) ? r.pageOrder : null,
    insertedPages: Array.isArray(r.insertedPages) ? r.insertedPages : [],
    highlights: Array.isArray(r.highlights) ? r.highlights : [],
    strokes: Array.isArray(r.strokes) ? r.strokes : [],
    textBoxes: Array.isArray(r.textBoxes) ? r.textBoxes : [],
    mathNodes: Array.isArray(r.mathNodes) ? r.mathNodes : [],
    noteBoxes: Array.isArray(r.noteBoxes) ? r.noteBoxes : [],
    stamps: Array.isArray(r.stamps) ? r.stamps : [],
    whiteouts: Array.isArray(r.whiteouts) ? r.whiteouts : [],
    images: Array.isArray(r.images)
      ? r.images.filter(
          (im) => Boolean(im) && typeof im === 'object' && isSafeSidecarMediaUrl(im.dataUrl)
        )
      : [],
    formulaPeeks: Array.isArray(r.formulaPeeks)
      ? r.formulaPeeks.filter(
          (fp) =>
            Boolean(fp) &&
            typeof fp === 'object' &&
            (fp.dataUrl === undefined || isSafeSidecarMediaUrl(fp.dataUrl))
        )
      : [],
    scratchpadTemplate:
      r.scratchpadTemplate === 'dot' ||
      r.scratchpadTemplate === 'grid' ||
      r.scratchpadTemplate === 'ruled' ||
      r.scratchpadTemplate === 'cornell' ||
      r.scratchpadTemplate === 'blank'
        ? r.scratchpadTemplate
        : 'dot',
    updatedAt: safeNum(r.updatedAt, Date.now(), 0, Number.MAX_SAFE_INTEGER),
  };
}

export function assembleSidecarFromSql(
  docHash: string,
  payload: SqlSidecarPayload
): DocumentSidecar {
  let parsedHeader: Partial<SidecarViewHeader> = {};
  try {
    parsedHeader = JSON.parse(payload.headerJson) as Partial<SidecarViewHeader>;
  } catch {
    parsedHeader = {};
  }

  const highlights: HighlightItem[] = [];
  const strokes: InkStroke[] = [];
  const textBoxes: TextBoxItem[] = [];
  const mathNodes: MathNodeItem[] = [];
  const noteBoxes: NoteBoxItem[] = [];
  const stamps: StampItem[] = [];
  const whiteouts: WhiteoutItem[] = [];
  const images: PastedImageItem[] = [];

  for (const row of payload.pages) {
    try {
      const bucket = JSON.parse(row.pageJson) as PageOverlayBucket;
      if (Array.isArray(bucket.highlights)) highlights.push(...bucket.highlights);
      if (Array.isArray(bucket.strokes)) strokes.push(...bucket.strokes);
      if (Array.isArray(bucket.textBoxes)) textBoxes.push(...bucket.textBoxes);
      if (Array.isArray(bucket.mathNodes)) mathNodes.push(...bucket.mathNodes);
      if (Array.isArray(bucket.noteBoxes)) noteBoxes.push(...bucket.noteBoxes);
      if (Array.isArray(bucket.stamps)) stamps.push(...bucket.stamps);
      if (Array.isArray(bucket.whiteouts)) whiteouts.push(...bucket.whiteouts);
      if (Array.isArray(bucket.images)) images.push(...bucket.images);
    } catch {
      // Skip malformed row gracefully
    }
  }

  return normalizeSidecar(docHash, {
    ...parsedHeader,
    highlights,
    strokes,
    textBoxes,
    mathNodes,
    noteBoxes,
    stamps,
    whiteouts,
    images,
    updatedAt: payload.updatedAt || parsedHeader.updatedAt,
  });
}

export function captureSidecarOverlayRefs(sidecar: DocumentSidecar): SidecarOverlayRefs {
  return {
    highlights: sidecar.highlights,
    strokes: sidecar.strokes,
    textBoxes: sidecar.textBoxes,
    mathNodes: sidecar.mathNodes,
    noteBoxes: sidecar.noteBoxes,
    stamps: sidecar.stamps,
    whiteouts: sidecar.whiteouts,
    images: sidecar.images,
    formulaPeeks: sidecar.formulaPeeks,
  };
}

export function hasSidecarOverlayChanges(
  prev: SidecarOverlayRefs | undefined,
  next: DocumentSidecar
): boolean {
  if (!prev) return true;
  return (
    prev.highlights !== next.highlights ||
    prev.strokes !== next.strokes ||
    prev.textBoxes !== next.textBoxes ||
    prev.mathNodes !== next.mathNodes ||
    prev.noteBoxes !== next.noteBoxes ||
    prev.stamps !== next.stamps ||
    prev.whiteouts !== next.whiteouts ||
    prev.images !== next.images ||
    prev.formulaPeeks !== next.formulaPeeks
  );
}
