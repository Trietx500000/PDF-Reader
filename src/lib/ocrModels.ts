import { isTauriRuntime } from '@/lib/storage';

export interface OcrModelFileSpec {
  name: string;
  url: string;
  expectedBytes: number;
  sha256: string | null;
  required: boolean;
}

export type OcrModelCategory = 'text' | 'math';
export type OcrModelTier = 'light' | 'accurate';

export interface OcrModelSpec {
  id: string;
  displayName: string;
  repoId: string;
  category: OcrModelCategory;
  languageTag: string;
  tier: OcrModelTier;
  description: string;
  recommended: boolean;
  totalBytes: number;
  files: OcrModelFileSpec[];
}

export type OcrModelStatus = 'not_installed' | 'partial' | 'corrupt' | 'installed';

export interface OcrFileStatus {
  name: string;
  exists: boolean;
  sizeBytes: number;
  expectedBytes: number;
  checksumOk: boolean | null;
}

export interface OcrModelInspection {
  modelId: string;
  directory: string;
  status: OcrModelStatus;
  installedBytes: number;
  expectedBytes: number;
  files: OcrFileStatus[];
}

export type OcrDownloadPhase = 'downloading' | 'verifying' | 'done' | 'cancelled' | 'error';

export interface OcrDownloadProgressEvent {
  modelId: string;
  fileName: string;
  fileIndex: number;
  fileCount: number;
  fileDownloadedBytes: number;
  fileTotalBytes: number;
  totalDownloadedBytes: number;
  totalExpectedBytes: number;
  phase: OcrDownloadPhase;
  message: string | null;
}

export interface OcrModelCatalogMeta {
  description: string;
  architecture: string;
  inputSize: string;
  languages: string;
  defaultMaxTokens: number;
  sourceUrl: string;
}

const MIXTEX_BASE_URL =
  'https://huggingface.co/malsuryc/MixTex-ZhEn-Latex-OCR-onnx/resolve/main';

export const MIXTEX_ONNX_SPEC: OcrModelSpec = {
  id: 'mixtex-onnx',
  displayName: 'MixTeX ZhEn LaTeX-OCR (ONNX)',
  repoId: 'malsuryc/MixTex-ZhEn-Latex-OCR-onnx',
  category: 'math',
  languageTag: 'LaTeX + Math (EN/ZH)',
  tier: 'accurate',
  description: 'Converts cropped equations, fractions, and symbols into editable LaTeX.',
  recommended: true,
  totalBytes: 427_835_689,
  files: [
    {
      name: 'encoder_model.onnx',
      url: `${MIXTEX_BASE_URL}/encoder_model.onnx`,
      expectedBytes: 112_644_339,
      sha256: '9aceabb20be04fdfcaa7d90aed06bf0ed8610ec547c46592bc336a647c856910',
      required: true,
    },
    {
      name: 'decoder_model.onnx',
      url: `${MIXTEX_BASE_URL}/decoder_model.onnx`,
      expectedBytes: 312_588_361,
      sha256: '40b092049e3dcd38656751ed748040933ffcf366aab6af43f090c5f76db29588',
      required: true,
    },
    {
      name: 'tokenizer.json',
      url: `${MIXTEX_BASE_URL}/tokenizer.json`,
      expectedBytes: 1_886_241,
      sha256: null,
      required: true,
    },
    {
      name: 'config.json',
      url: `${MIXTEX_BASE_URL}/config.json`,
      expectedBytes: 2_018,
      sha256: null,
      required: true,
    },
    {
      name: 'preprocessor_config.json',
      url: `${MIXTEX_BASE_URL}/preprocessor_config.json`,
      expectedBytes: 351,
      sha256: null,
      required: true,
    },
    {
      name: 'generation_config.json',
      url: `${MIXTEX_BASE_URL}/generation_config.json`,
      expectedBytes: 175,
      sha256: null,
      required: true,
    },
    {
      name: 'tokenizer_config.json',
      url: `${MIXTEX_BASE_URL}/tokenizer_config.json`,
      expectedBytes: 1_245,
      sha256: null,
      required: true,
    },
    {
      name: 'special_tokens_map.json',
      url: `${MIXTEX_BASE_URL}/special_tokens_map.json`,
      expectedBytes: 957,
      sha256: null,
      required: true,
    },
    {
      name: 'added_tokens.json',
      url: `${MIXTEX_BASE_URL}/added_tokens.json`,
      expectedBytes: 20,
      sha256: null,
      required: false,
    },
    {
      name: 'vocab.json',
      url: `${MIXTEX_BASE_URL}/vocab.json`,
      expectedBytes: 441_429,
      sha256: null,
      required: false,
    },
    {
      name: 'merges.txt',
      url: `${MIXTEX_BASE_URL}/merges.txt`,
      expectedBytes: 270_553,
      sha256: null,
      required: false,
    },
  ],
};

const PADDLE_BASE_URL = 'https://huggingface.co/monkt/paddleocr-onnx/resolve/main';
const DET_V3 = {
  path: 'detection/v3/det.onnx',
  bytes: 2_429_873,
  sha256: 'ee40e80071ba3a320d4efda75f3e22047a7d049e9bf7bcaaf9daea23fc21b935',
};
const DET_V5 = {
  path: 'detection/v5/det.onnx',
  bytes: 88_030_804,
  sha256: '61824840edf6e74581898930b8091b1b2318f4b2705a2e8a40ad3de7ac480133',
};

function makePaddleSpec(opts: {
  id: string;
  displayName: string;
  languageTag: string;
  tier: OcrModelTier;
  description: string;
  recommended?: boolean;
  det: typeof DET_V3;
  langFolder: string;
  recBytes: number;
  recSha256: string;
  dictBytes: number;
}): OcrModelSpec {
  const files: OcrModelFileSpec[] = [
    {
      name: 'det.onnx',
      url: `${PADDLE_BASE_URL}/${opts.det.path}`,
      expectedBytes: opts.det.bytes,
      sha256: opts.det.sha256,
      required: true,
    },
    {
      name: 'rec.onnx',
      url: `${PADDLE_BASE_URL}/languages/${opts.langFolder}/rec.onnx`,
      expectedBytes: opts.recBytes,
      sha256: opts.recSha256,
      required: true,
    },
    {
      name: 'dict.txt',
      url: `${PADDLE_BASE_URL}/languages/${opts.langFolder}/dict.txt`,
      expectedBytes: opts.dictBytes,
      sha256: null,
      required: true,
    },
  ];
  return {
    id: opts.id,
    displayName: opts.displayName,
    repoId: 'monkt/paddleocr-onnx',
    category: 'text',
    languageTag: opts.languageTag,
    tier: opts.tier,
    description: opts.description,
    recommended: Boolean(opts.recommended),
    totalBytes: files.reduce((acc, f) => acc + f.expectedBytes, 0),
    files,
  };
}

export const FALLBACK_OCR_MODELS: OcrModelSpec[] = [
  makePaddleSpec({
    id: 'ppocr-en-lite',
    displayName: 'English Book & Document OCR (Lite)',
    languageTag: 'English',
    tier: 'light',
    description: 'Default fast offline scanner for English printed books, handouts, and phone photos.',
    recommended: true,
    det: DET_V3,
    langFolder: 'english',
    recBytes: 7_830_888,
    recSha256: '4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7',
    dictBytes: 1_416,
  }),
  makePaddleSpec({
    id: 'ppocr-en-v5',
    displayName: 'English Book & Document OCR (High Accuracy)',
    languageTag: 'English',
    tier: 'accurate',
    description: 'PP-OCRv5 detector for dense two-column textbooks, small footnotes, and skewed scans.',
    det: DET_V5,
    langFolder: 'english',
    recBytes: 7_830_888,
    recSha256: '4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7',
    dictBytes: 1_416,
  }),
  makePaddleSpec({
    id: 'ppocr-latin-lite',
    displayName: 'Latin & European Languages OCR (Lite)',
    languageTag: 'Latin / European',
    tier: 'light',
    description: 'Supports accented Latin scripts (French, German, Spanish, Portuguese, Vietnamese, etc.).',
    det: DET_V3,
    langFolder: 'latin',
    recBytes: 7_862_832,
    recSha256: '614ffc2d6d3902d360fad7f1b0dd455ee45e877069d14c4e51a99dc4ef144409',
    dictBytes: 1_634,
  }),
  makePaddleSpec({
    id: 'ppocr-cjk-v5',
    displayName: 'Chinese + English Book OCR (High Accuracy)',
    languageTag: 'Chinese + English',
    tier: 'accurate',
    description: 'Bilingual Chinese and English document recognition with PP-OCRv5 detector.',
    det: DET_V5,
    langFolder: 'chinese',
    recBytes: 84_468_836,
    recSha256: '26fa4f47060f58e25962b9af6beaee05c8182b90e026c4ecc6db165d9dfdc38a',
    dictBytes: 74_012,
  }),
  makePaddleSpec({
    id: 'ppocr-korean-lite',
    displayName: 'Korean + English Book OCR (Lite)',
    languageTag: 'Korean + English',
    tier: 'light',
    description: 'Lightweight Hangul and English recognition for scanned Korean books and notes.',
    det: DET_V3,
    langFolder: 'korean',
    recBytes: 13_401_252,
    recSha256: '322f140154c820fcb83c3d24cfe42c9ec70dd1a1834163306a7338136e4f1eaa',
    dictBytes: 47_451,
  }),
  makePaddleSpec({
    id: 'ppocr-eslav-lite',
    displayName: 'Cyrillic / East Slavic OCR (Lite)',
    languageTag: 'Cyrillic / Slavic',
    tier: 'light',
    description: 'Lightweight Cyrillic book and document OCR.',
    det: DET_V3,
    langFolder: 'eslav',
    recBytes: 7_870_092,
    recSha256: 'dc6bf0e855247decce214ba6dae5bc135fa0ad725a5918a7fcfb59fad6c9cdee',
    dictBytes: 1_663,
  }),
  makePaddleSpec({
    id: 'ppocr-arabic-lite',
    displayName: 'Arabic Script OCR (Lite)',
    languageTag: 'Arabic',
    tier: 'light',
    description: 'Lightweight Arabic script recognition for scanned texts.',
    det: DET_V3,
    langFolder: 'arabic',
    recBytes: 8_978_664,
    recSha256: '7982d371612785238fd99080cff36354deaec84fdc6ff7da9c82af4243fa0c9a',
    dictBytes: 405,
  }),
  makePaddleSpec({
    id: 'ppocr-greek-lite',
    displayName: 'Greek Script OCR (Lite)',
    languageTag: 'Greek',
    tier: 'light',
    description: 'Lightweight Greek document and academic text recognition.',
    det: DET_V3,
    langFolder: 'greek',
    recBytes: 7_791_200,
    recSha256: '13373f736dbb229e96945fc41c2573403d91503b0775c7b7294839e0c5f3a7a3',
    dictBytes: 1_103,
  }),
  makePaddleSpec({
    id: 'ppocr-hindi-lite',
    displayName: 'Hindi / Devanagari OCR (Lite)',
    languageTag: 'Hindi / Devanagari',
    tier: 'light',
    description: 'Lightweight Devanagari text recognition for scanned books.',
    det: DET_V3,
    langFolder: 'hindi',
    recBytes: 8_980_224,
    recSha256: '43df175fa3c877fbf7bcc4e5bd1e203e24ec450cd3ea96c9e802c86e39a4d4cf',
    dictBytes: 508,
  }),
  MIXTEX_ONNX_SPEC,
];

export function filterOcrCatalog(
  catalog: OcrModelSpec[],
  opts: {
    category: 'all' | OcrModelCategory;
    query: string;
    installedOnly?: boolean;
    inspectionById?: Record<string, OcrModelInspection>;
  }
): OcrModelSpec[] {
  const q = opts.query.trim().toLowerCase();
  return catalog.filter((spec) => {
    if (opts.category !== 'all' && spec.category !== opts.category) {
      return false;
    }
    if (opts.installedOnly && opts.inspectionById) {
      if (opts.inspectionById[spec.id]?.status !== 'installed') {
        return false;
      }
    }
    if (!q) return true;
    return (
      spec.displayName.toLowerCase().includes(q) ||
      spec.languageTag.toLowerCase().includes(q) ||
      spec.description.toLowerCase().includes(q) ||
      spec.id.toLowerCase().includes(q) ||
      spec.repoId.toLowerCase().includes(q)
    );
  });
}

export const OCR_MODEL_METADATA: Record<string, OcrModelCatalogMeta> = {
  'mixtex-onnx': {
    description:
      'Lightweight formula-to-LaTeX ONNX model supporting inline math, display equations, and mixed English/Chinese academic text.',
    architecture: 'Swin Vision Encoder + Transformer Decoder (ONNX)',
    inputSize: '448 x 448 px',
    languages: 'LaTeX Math, English, Chinese',
    defaultMaxTokens: 296,
    sourceUrl: 'https://huggingface.co/malsuryc/MixTex-ZhEn-Latex-OCR-onnx',
  },
};

export function formatModelBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(1)} MiB`;
  return `${(mib / 1024).toFixed(2)} GiB`;
}

export interface EndpointValidationResult {
  valid: boolean;
  normalized: string;
  isLoopback: boolean;
  error?: string;
  warning?: string;
}

export function validateLocalEndpointUrl(raw: string): EndpointValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, normalized: '', isLoopback: true };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      normalized: trimmed,
      isLoopback: false,
      error: 'Enter a valid URL (for example http://127.0.0.1:8765/ocr).',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      normalized: trimmed,
      isLoopback: false,
      error: 'Only http:// and https:// endpoints are supported.',
    };
  }

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalized: trimmed,
      isLoopback: false,
      error: 'Remove embedded username or password credentials from the URL.',
    };
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';

  return {
    valid: true,
    normalized: parsed.toString().replace(/\/+$/, ''),
    isLoopback,
    warning: isLoopback
      ? undefined
      : 'Non-loopback host: formula crops will be sent over the network to this server.',
  };
}

export function summarizeInspection(
  spec: OcrModelSpec,
  inspection: OcrModelInspection | null
): {
  progressPct: number;
  presentRequiredCount: number;
  totalRequiredCount: number;
  corruptCount: number;
} {
  const totalRequiredCount = spec.files.filter((f) => f.required).length;
  if (!inspection) {
    return {
      progressPct: 0,
      presentRequiredCount: 0,
      totalRequiredCount,
      corruptCount: 0,
    };
  }

  const statusByName = new Map(inspection.files.map((f) => [f.name, f]));
  let presentRequiredCount = 0;
  let corruptCount = 0;

  for (const fileSpec of spec.files) {
    const fileStatus = statusByName.get(fileSpec.name);
    if (!fileStatus) continue;
    if (fileSpec.required && fileStatus.exists && fileStatus.sizeBytes === fileSpec.expectedBytes) {
      presentRequiredCount += 1;
    }
    if (fileStatus.checksumOk === false) {
      corruptCount += 1;
    }
  }

  const denom = Math.max(1, inspection.expectedBytes || spec.totalBytes);
  const progressPct = Math.min(100, Math.round((inspection.installedBytes / denom) * 100));
  return {
    progressPct,
    presentRequiredCount,
    totalRequiredCount,
    corruptCount,
  };
}

export async function fetchOcrModelCatalog(): Promise<OcrModelSpec[]> {
  if (!isTauriRuntime()) return FALLBACK_OCR_MODELS;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<OcrModelSpec[]>('get_ocr_model_catalog');
}

export async function inspectOcrModel(params: {
  modelId: string;
  customDir?: string | null;
  verifyChecksums?: boolean;
}): Promise<OcrModelInspection | null> {
  if (!isTauriRuntime()) return null;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<OcrModelInspection>('inspect_ocr_model', {
    modelId: params.modelId,
    customDir: params.customDir ?? null,
    verifyChecksums: params.verifyChecksums ?? false,
  });
}

export async function downloadOcrModel(
  modelId: string,
  customDir?: string | null
): Promise<OcrModelInspection> {
  if (!isTauriRuntime()) {
    throw new Error('Model downloads require the native Folio desktop or Android app.');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<OcrModelInspection>('download_ocr_model', {
    modelId,
    customDir: customDir ?? null,
  });
}

export async function cancelOcrModelDownload(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<boolean>('cancel_ocr_model_download');
}

export async function deleteOcrModel(
  modelId: string,
  customDir?: string | null
): Promise<void> {
  if (!isTauriRuntime()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('delete_ocr_model', {
    modelId,
    customDir: customDir ?? null,
  });
}

export async function listenOcrDownloadProgress(
  handler: (event: OcrDownloadProgressEvent) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  return await listen<OcrDownloadProgressEvent>('folio://ocr-download-progress', (ev) => {
    handler(ev.payload);
  });
}

export async function pickLocalModelFolder(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    directory: true,
    multiple: false,
    title: 'Select MixTeX ONNX Model Folder',
  });
  return typeof selected === 'string' ? selected : null;
}

export const MIXTEX_INPUT_WIDTH = 448;
export const MIXTEX_INPUT_HEIGHT = 448;

export interface OcrRuntimeStatus {
  runtimeFound: boolean;
  runtimePath: string | null;
  modelReady: boolean;
  modelDir: string | null;
  canDownloadRuntime: boolean;
}

export interface OcrRuntimeDownloadProgressEvent {
  phase: 'downloading' | 'extracting' | 'done' | 'error';
  downloadedBytes: number;
  totalBytes: number;
  message?: string | null;
}

export interface OcrRecognitionResult {
  latex: string;
  source: string;
  elapsedMs: number;
  tokenCount: number;
}

export interface MixTexPreparedImage {
  rgbaBase64: string;
  pngBase64: string;
  width: number;
  height: number;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Renders a cropped formula canvas or image onto an opaque white 448x448 RGB surface
 * (multiple of Swin stride 32 * window_size 7 = 224) without aspect-ratio squashing.
 */
export function prepareMixTexImagePayload(
  source: HTMLCanvasElement | HTMLImageElement
): MixTexPreparedImage {
  const srcWidth =
    source instanceof HTMLImageElement ? source.naturalWidth || source.width : source.width;
  const srcHeight =
    source instanceof HTMLImageElement ? source.naturalHeight || source.height : source.height;
  if (srcWidth <= 0 || srcHeight <= 0) {
    throw new Error('Cannot run formula OCR on an empty image crop.');
  }

  const canvas = document.createElement('canvas');
  try {
    canvas.width = MIXTEX_INPUT_WIDTH;
    canvas.height = MIXTEX_INPUT_HEIGHT;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not acquire 2D canvas context for formula OCR preprocessing.');
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, MIXTEX_INPUT_WIDTH, MIXTEX_INPUT_HEIGHT);

    const scale = Math.min(
      MIXTEX_INPUT_WIDTH / srcWidth,
      MIXTEX_INPUT_HEIGHT / srcHeight,
      2.5
    );
    const drawW = Math.max(1, Math.round(srcWidth * scale));
    const drawH = Math.max(1, Math.round(srcHeight * scale));
    const offsetX = Math.floor((MIXTEX_INPUT_WIDTH - drawW) / 2);
    const offsetY = Math.floor((MIXTEX_INPUT_HEIGHT - drawH) / 2);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, offsetX, offsetY, drawW, drawH);

    const imageData = ctx.getImageData(0, 0, MIXTEX_INPUT_WIDTH, MIXTEX_INPUT_HEIGHT);
    const rgbaBase64 = uint8ToBase64(new Uint8Array(imageData.data.buffer));
    const dataUrl = canvas.toDataURL('image/png');
    const commaIdx = dataUrl.indexOf(',');
    const pngBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';

    return {
      rgbaBase64,
      pngBase64,
      width: MIXTEX_INPUT_WIDTH,
      height: MIXTEX_INPUT_HEIGHT,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function prepareMixTexFromUrl(imageUrl: string): Promise<MixTexPreparedImage> {
  const img = new Image();
  img.decoding = 'sync';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Failed loading formula snapshot for OCR.'));
    img.src = imageUrl;
  });
  return prepareMixTexImagePayload(img);
}

export async function getOcrRuntimeStatus(params: {
  modelId: string;
  customModelDir?: string | null;
  customRuntimePath?: string | null;
}): Promise<OcrRuntimeStatus | null> {
  if (!isTauriRuntime()) return null;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<OcrRuntimeStatus>('get_ocr_runtime_status', {
    modelId: params.modelId,
    customModelDir: params.customModelDir ?? null,
    customRuntimePath: params.customRuntimePath ?? null,
  });
}

export async function downloadOnnxRuntime(): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('Downloading ONNX Runtime requires the Folio desktop app.');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<string>('download_onnx_runtime');
}

export async function listenOcrRuntimeProgress(
  handler: (event: OcrRuntimeDownloadProgressEvent) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  return await listen<OcrRuntimeDownloadProgressEvent>('folio://ocr-runtime-progress', (ev) => {
    handler(ev.payload);
  });
}

export async function pickCustomRuntimeFile(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    directory: false,
    multiple: false,
    title: 'Locate ONNX Runtime Library (onnxruntime.dll / .so / .dylib)',
    filters: [
      {
        name: 'ONNX Runtime Library',
        extensions: ['dll', 'so', 'dylib'],
      },
    ],
  });
  return typeof selected === 'string' ? selected : null;
}

export async function testOcrEndpointViaHost(endpointUrl: string): Promise<number> {
  if (!isTauriRuntime()) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch(endpointUrl, { method: 'GET', signal: controller.signal });
      return res.status;
    } finally {
      window.clearTimeout(timer);
    }
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<number>('test_ocr_endpoint', { endpointUrl });
}

export async function recognizeFormulaLatex(params: {
  prepared: MixTexPreparedImage;
  modelId: string;
  customModelDir?: string | null;
  customRuntimePath?: string | null;
  endpointUrl?: string | null;
  maxTokens?: number;
}): Promise<OcrRecognitionResult> {
  const endpoint = (params.endpointUrl ?? '').trim();
  if (!isTauriRuntime()) {
    if (!endpoint) {
      throw new Error(
        'On-device MixTeX ONNX inference runs in the Folio desktop/native app. Configure a local HTTP endpoint in OCR Model Manager to test in browser preview.'
      );
    }
    const validation = validateLocalEndpointUrl(endpoint);
    if (!validation.valid || !validation.normalized) {
      throw new Error(validation.error ?? 'Invalid OCR endpoint URL.');
    }
    const started = performance.now();
    const res = await fetch(validation.normalized, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image: `data:image/png;base64,${params.prepared.pngBase64}`,
        max_tokens: params.maxTokens ?? 296,
        model: params.modelId,
      }),
    });
    if (!res.ok) {
      throw new Error(`OCR endpoint returned HTTP ${res.status}`);
    }
    const text = await res.text();
    let latex = text.trim();
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const candidate =
        parsed.latex ??
        parsed.text ??
        parsed.formula ??
        (Array.isArray(parsed.results) ? parsed.results[0] : undefined);
      if (typeof candidate === 'string') {
        latex = candidate.trim();
      }
    } catch {
      // Plain-text response
    }
    if (!latex) {
      throw new Error('OCR endpoint returned an empty formula.');
    }
    return {
      latex,
      source: 'endpoint',
      elapsedMs: Math.round(performance.now() - started),
      tokenCount: 0,
    };
  }

  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<OcrRecognitionResult>('recognize_formula_latex', {
    req: {
      rgbaBase64: params.prepared.rgbaBase64,
      width: params.prepared.width,
      height: params.prepared.height,
      pngBase64: params.prepared.pngBase64,
      modelId: params.modelId,
      customModelDir: params.customModelDir ?? null,
      customRuntimePath: params.customRuntimePath ?? null,
      endpointUrl: endpoint || null,
      maxTokens: params.maxTokens ?? 296,
    },
  });
}

export interface TextOcrSpan {
  text: string;
  confidence: number;
  xPct: number;
  yPct: number;
  widthPct: number;
  heightPct: number;
}

export function ocrSpansToTextLayerSpans(spans: TextOcrSpan[]): {
  str: string;
  xPct: number;
  yPct: number;
  widthPct: number;
  heightPct: number;
  fontSizePct: number;
  angleDeg: number;
}[] {
  return spans.map((sp) => ({
    str: sp.text,
    xPct: sp.xPct,
    yPct: sp.yPct,
    widthPct: sp.widthPct,
    heightPct: sp.heightPct,
    fontSizePct: Math.max(1.2, sp.heightPct * 0.85),
    angleDeg: 0,
  }));
}

export function parseOcrPageRange(raw: string, maxPages: number): number[] {
  if (maxPages < 1) return [];
  const pages = new Set<number>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const dash = trimmed.indexOf('-');
    if (dash > 0) {
      const start = parseInt(trimmed.slice(0, dash).trim(), 10);
      const end = parseInt(trimmed.slice(dash + 1).trim(), 10);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        const lo = Math.max(1, Math.min(start, end));
        const hi = Math.min(maxPages, Math.max(start, end));
        for (let p = lo; p <= hi; p += 1) {
          pages.add(p);
        }
      }
    } else {
      const single = parseInt(trimmed, 10);
      if (Number.isFinite(single) && single >= 1 && single <= maxPages) {
        pages.add(single);
      }
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export interface PageTextOcrResult {
  spans: TextOcrSpan[];
  plainText: string;
  source: string;
  elapsedMs: number;
}

export interface PreparedPageTextImage {
  rgbaBase64: string;
  pngBase64: string;
  width: number;
  height: number;
}

/**
 * Scales a full-page or cropped book-photo canvas cleanly (max 1280px longest edge)
 * onto an opaque white background for PP-OCR detection and recognition.
 */
export function preparePageTextImagePayload(
  source: HTMLCanvasElement,
  maxEdge = 1280
): PreparedPageTextImage {
  if (source.width <= 0 || source.height <= 0) {
    throw new Error('Cannot run text OCR on an empty page canvas.');
  }
  const scale = Math.min(1, maxEdge / Math.max(source.width, source.height));
  const width = Math.max(32, Math.round(source.width * scale));
  const height = Math.max(32, Math.round(source.height * scale));

  const canvas = document.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not acquire 2D canvas context for text OCR.');
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);

    const imageData = ctx.getImageData(0, 0, width, height);
    const rgbaBase64 = uint8ToBase64(new Uint8Array(imageData.data.buffer));
    const dataUrl = canvas.toDataURL('image/png');
    const commaIdx = dataUrl.indexOf(',');
    const pngBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : '';

    return { rgbaBase64, pngBase64, width, height };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function recognizePageText(params: {
  prepared: PreparedPageTextImage;
  modelId: string;
  customModelDir?: string | null;
  customRuntimePath?: string | null;
  endpointUrl?: string | null;
}): Promise<PageTextOcrResult> {
  const endpoint = (params.endpointUrl ?? '').trim();
  if (!isTauriRuntime()) {
    if (!endpoint) {
      throw new Error(
        'Offline Book Text OCR runs in the Folio desktop/native app. Configure a local HTTP endpoint in OCR Model Manager to test in browser preview.'
      );
    }
    const validation = validateLocalEndpointUrl(endpoint);
    if (!validation.valid || !validation.normalized) {
      throw new Error(validation.error ?? 'Invalid OCR endpoint URL.');
    }
    const started = performance.now();
    const res = await fetch(validation.normalized, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image: `data:image/png;base64,${params.prepared.pngBase64}`,
        mode: 'document_text',
        model: params.modelId,
      }),
    });
    if (!res.ok) {
      throw new Error(`OCR endpoint returned HTTP ${res.status}`);
    }
    const raw = await res.text();
    let plainText = raw.trim();
    let spans: TextOcrSpan[] = [];
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.plainText === 'string') plainText = parsed.plainText.trim();
      else if (typeof parsed.text === 'string') plainText = parsed.text.trim();
      if (Array.isArray(parsed.spans)) {
        spans = parsed.spans as TextOcrSpan[];
      }
    } catch {
      // Plain text response
    }
    if (!plainText && spans.length === 0) {
      throw new Error('OCR endpoint returned no recognizable text.');
    }
    if (spans.length === 0 && plainText) {
      spans = [{ text: plainText, confidence: 1, xPct: 5, yPct: 5, widthPct: 90, heightPct: 6 }];
    }
    return {
      spans,
      plainText: plainText || spans.map((s) => s.text).join('\n'),
      source: 'endpoint',
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<PageTextOcrResult>('recognize_page_text', {
    req: {
      rgbaBase64: params.prepared.rgbaBase64,
      width: params.prepared.width,
      height: params.prepared.height,
      pngBase64: params.prepared.pngBase64,
      modelId: params.modelId,
      customModelDir: params.customModelDir ?? null,
      customRuntimePath: params.customRuntimePath ?? null,
      endpointUrl: endpoint || null,
    },
  });
}
