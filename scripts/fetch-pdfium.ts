import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PDFIUM_TAG = 'chromium/8179';

type PdfiumPlatform = 'win-x64' | 'linux-x64' | 'android-arm64';

interface PlatformSpec {
  archiveName: string;
  archiveSha256: string;
  memberPath: string;
  libSha256: string;
  destRelativePath: string;
}

const PLATFORM_SPECS: Record<PdfiumPlatform, PlatformSpec> = {
  'win-x64': {
    archiveName: 'pdfium-win-x64.tgz',
    archiveSha256: '836a77c9053f624839c66010cddea7b675628a36b8831d2330178bb169d241b6',
    memberPath: 'bin/pdfium.dll',
    libSha256: 'b9324fe77556753e24443b8ff1d03b39a3aa01ccd6e56e7debb82922438e8965',
    destRelativePath: path.join('src-tauri', 'resources', 'pdfium.dll'),
  },
  'linux-x64': {
    archiveName: 'pdfium-linux-x64.tgz',
    archiveSha256: 'b4766a6bf2856efbcc6c3cc7d6ae9022bdc6bb36ddc1acdd92d1f1873f773f4b',
    memberPath: 'lib/libpdfium.so',
    libSha256: '2132a56ef078b6f27ba38849ac7ea13cac80f808e9f054dc5a8450075397a393',
    destRelativePath: path.join('src-tauri', 'resources', 'libpdfium.so'),
  },
  'android-arm64': {
    archiveName: 'pdfium-android-arm64.tgz',
    archiveSha256: 'e74f8d3deb968dcf7e09a15152f19393df932ffc4e519149e61e8e0ee15c9753',
    memberPath: 'lib/libpdfium.so',
    libSha256: '431b02bffe3a75aa931c235f4ce75aae0417ec46ec20a31903e1f04b842312fa',
    destRelativePath: path.join(
      'src-tauri',
      'gen',
      'android',
      'app',
      'src',
      'main',
      'jniLibs',
      'arm64-v8a',
      'libpdfium.so'
    ),
  },
  // NOTE: darwin-arm64 / darwin-x64 (pdfium-mac-arm64.tgz / pdfium-mac-x64.tgz -> lib/libpdfium.dylib)
  // are intentionally omitted here until verified chromium/8179 SHA-256 checksums for both the archive
  // and extracted libpdfium.dylib are fetched and pinned. Never add unverified placeholder checksums.
};

function detectHostPlatform(): PdfiumPlatform {
  if (process.platform === 'win32' && process.arch === 'x64') return 'win-x64';
  if (process.platform === 'linux' && process.arch === 'x64') return 'linux-x64';
  if (process.platform === 'darwin') {
    throw new Error(
      `macOS (${process.arch}) PDFium auto-fetch is disabled until verified chromium/8179 SHA-256 checksums are pinned in scripts/fetch-pdfium.ts; build without --features pdfium for PDF.js fallback or supply a verified libpdfium.dylib manually.`
    );
  }
  throw new Error(
    `Unsupported host platform (${process.platform}/${process.arch}). Pass --platform win-x64|linux-x64|android-arm64.`
  );
}

function parsePlatformArg(argv: string[]): PdfiumPlatform {
  const idx = argv.indexOf('--platform');
  if (idx >= 0) {
    const raw = argv[idx + 1] as PdfiumPlatform | undefined;
    if (raw && raw in PLATFORM_SPECS) return raw;
    throw new Error(
      `Invalid --platform "${raw ?? ''}". Expected one of: ${Object.keys(PLATFORM_SPECS).join(', ')}`
    );
  }
  return detectHostPlatform();
}

function sha256Hex(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

async function main() {
  const platform = parsePlatformArg(process.argv.slice(2));
  const spec = PLATFORM_SPECS[platform];
  const root = path.resolve(import.meta.dir, '..');
  const destPath = path.join(root, spec.destRelativePath);
  const workDir = path.join(root, 'src-tauri', 'resources');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  // Fast skip if the pinned library is already installed and verified
  if (fs.existsSync(destPath) && sha256Hex(destPath) === spec.libSha256) {
    console.log(`PDFium ${PDFIUM_TAG} (${platform}) already verified at ${destPath}`);
    return;
  }

  const url = `https://github.com/bblanchon/pdfium-binaries/releases/download/${PDFIUM_TAG}/${spec.archiveName}`;
  const archivePath = path.join(workDir, spec.archiveName);
  const extractDir = path.join(workDir, `_extract_tmp_${platform}`);

  console.log(`Downloading PDFium ${PDFIUM_TAG} (${platform})...`);
  const resp = await fetch(url, { headers: { 'User-Agent': 'Folio-Build' } });
  if (!resp.ok) {
    throw new Error(`Download failed: HTTP ${resp.status} ${resp.statusText}`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  fs.writeFileSync(archivePath, bytes);

  const actualArchiveSha = sha256Hex(archivePath);
  if (actualArchiveSha !== spec.archiveSha256) {
    fs.rmSync(archivePath, { force: true });
    throw new Error(
      `SHA-256 mismatch for ${spec.archiveName} (expected ${spec.archiveSha256}, got ${actualArchiveSha})`
    );
  }
  console.log(`Verified archive SHA-256: ${actualArchiveSha}`);

  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  try {
    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir, spec.memberPath], {
      stdio: 'inherit',
    });
    const extractedLib = path.join(extractDir, spec.memberPath);
    if (!fs.existsSync(extractedLib)) {
      throw new Error(`${spec.memberPath} not found inside ${spec.archiveName}`);
    }
    const actualLibSha = sha256Hex(extractedLib);
    if (actualLibSha !== spec.libSha256) {
      throw new Error(
        `SHA-256 mismatch for ${spec.memberPath} (expected ${spec.libSha256}, got ${actualLibSha})`
      );
    }
    fs.copyFileSync(extractedLib, destPath);
    const libBytes = fs.statSync(destPath).size;
    console.log(`Extracted: ${destPath} (${(libBytes / (1024 * 1024)).toFixed(2)} MB)`);
    console.log(`Verified library SHA-256: ${actualLibSha}`);
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
