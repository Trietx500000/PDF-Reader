import { isTauriRuntime } from '@/lib/storage';

export interface OcrModelFileSpec {
  name: string;
  url: string;
  expectedBytes: number;
  sha256: string | null;
  required: boolean;
}

export interface OcrModelSpec {
  id: string;
  displayName: string;
  repoId: string;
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

export const FALLBACK_OCR_MODELS: OcrModelSpec[] = [MIXTEX_ONNX_SPEC];

export const OCR_MODEL_METADATA: Record<string, OcrModelCatalogMeta> = {
  'mixtex-onnx': {
    description:
      'Lightweight formula-to-LaTeX ONNX model supporting inline math, display equations, and mixed English/Chinese academic text.',
    architecture: 'Swin Vision Encoder + Transformer Decoder (ONNX)',
    inputSize: '400 x 500 px',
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

export async function downloadOcrModel(modelId: string): Promise<OcrModelInspection> {
  if (!isTauriRuntime()) {
    throw new Error('Model downloads require the native Folio desktop or Android app.');
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<OcrModelInspection>('download_ocr_model', { modelId });
}

export async function cancelOcrModelDownload(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const { invoke } = await import('@tauri-apps/api/core');
  return await invoke<boolean>('cancel_ocr_model_download');
}

export async function deleteOcrModel(modelId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('delete_ocr_model', { modelId });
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

export const MIXTEX_INPUT_WIDTH = 500;
export const MIXTEX_INPUT_HEIGHT = 400;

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
 * Renders a cropped formula canvas or image onto an opaque white 500x400 RGB surface
 * matching MixTeX's ViTImageProcessor input dimensions without aspect-ratio squashing.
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
