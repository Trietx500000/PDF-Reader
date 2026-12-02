import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = process.cwd();
const TAURI_ICONS = path.join(ROOT, 'src-tauri', 'icons');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PUBLIC_ICONS = path.join(PUBLIC_DIR, 'icons');

fs.mkdirSync(TAURI_ICONS, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_ICONS, { recursive: true });

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, Buffer.from(data), crcBuf]);
}

function createPng(size: number, opts?: { maskable?: boolean; warmWashiBg?: boolean }): Buffer {
  const maskable = opts?.maskable ?? false;
  const warmWashiBg = opts?.warmWashiBg ?? false;
  const u = size / 128;
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      let nx = x / u;
      let ny = y / u;
      if (maskable) {
        // Scale glyph to ~72% centered inside Android adaptive icon safe zone
        nx = (nx - 64) / 0.72 + 64;
        ny = (ny - 64) / 0.72 + 64;
      }

      const inCard = nx >= 22 && nx <= 106 && ny >= 16 && ny <= 112;
      const inSpine = nx >= 22 && nx <= 32 && ny >= 16 && ny <= 112;
      const inRibbon = nx >= 82 && nx <= 96 && ny >= 16 && ny <= 60;
      const inLine1 = nx >= 44 && nx <= 92 && ny >= 48 && ny <= 54;
      const inLine2 = nx >= 44 && nx <= 80 && ny >= 66 && ny <= 72;
      const inLine3 = nx >= 44 && nx <= 86 && ny >= 84 && ny <= 90;

      if (inRibbon) {
        raw[idx] = 0xc8;
        raw[idx + 1] = 0x4b;
        raw[idx + 2] = 0x31;
        raw[idx + 3] = 0xff;
      } else if (inSpine) {
        raw[idx] = 0x2b;
        raw[idx + 1] = 0x5b;
        raw[idx + 2] = 0x4e;
        raw[idx + 3] = 0xff;
      } else if (inLine1 || inLine2 || inLine3) {
        raw[idx] = 0x6e;
        raw[idx + 1] = 0x6a;
        raw[idx + 2] = 0x61;
        raw[idx + 3] = 0xff;
      } else if (inCard) {
        raw[idx] = 0xfc;
        raw[idx + 1] = 0xfb;
        raw[idx + 2] = 0xf8;
        raw[idx + 3] = 0xff;
      } else if (warmWashiBg) {
        // Warm Washi #F5F2EA
        raw[idx] = 0xf5;
        raw[idx + 1] = 0xf2;
        raw[idx + 2] = 0xea;
        raw[idx + 3] = 0xff;
      } else {
        raw[idx] = 0xea;
        raw[idx + 1] = 0xe5;
        raw[idx + 2] = 0xd9;
        raw[idx + 3] = 0xff;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createIcoFromPng(png: Buffer, size: number): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12);

  return Buffer.concat([header, entry, png]);
}

function createIcnsFromPngs(entries: { type: string; png: Buffer }[]): Buffer {
  const blocks = entries.map(({ type, png }) => {
    const hdr = Buffer.alloc(8);
    hdr.write(type, 0, 4, 'ascii');
    hdr.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([hdr, png]);
  });
  const totalSize = 8 + blocks.reduce((sum, b) => sum + b.length, 0);
  const fileHdr = Buffer.alloc(8);
  fileHdr.write('icns', 0, 4, 'ascii');
  fileHdr.writeUInt32BE(totalSize, 4);
  return Buffer.concat([fileHdr, ...blocks]);
}

const png32 = createPng(32);
const png128 = createPng(128);
const png256 = createPng(256);
const png512 = createPng(512);

fs.writeFileSync(path.join(TAURI_ICONS, '32x32.png'), png32);
fs.writeFileSync(path.join(TAURI_ICONS, '128x128.png'), png128);
fs.writeFileSync(path.join(TAURI_ICONS, '128x128@2x.png'), png256);
fs.writeFileSync(path.join(TAURI_ICONS, 'icon.png'), png512);
fs.writeFileSync(path.join(TAURI_ICONS, 'icon.ico'), createIcoFromPng(png256, 256));
fs.writeFileSync(
  path.join(TAURI_ICONS, 'icon.icns'),
  createIcnsFromPngs([
    { type: 'ic07', png: png128 },
    { type: 'ic08', png: png256 },
    { type: 'ic09', png: png512 },
  ])
);

// Warm Washi (#F5F2EA) PWA icons for Android/iOS Add to Home Screen
fs.writeFileSync(
  path.join(PUBLIC_ICONS, 'pwa-192x192.png'),
  createPng(192, { warmWashiBg: true })
);
fs.writeFileSync(
  path.join(PUBLIC_ICONS, 'pwa-512x512.png'),
  createPng(512, { warmWashiBg: true })
);
fs.writeFileSync(
  path.join(PUBLIC_ICONS, 'pwa-maskable-512x512.png'),
  createPng(512, { maskable: true, warmWashiBg: true })
);
fs.writeFileSync(
  path.join(PUBLIC_ICONS, 'apple-touch-icon.png'),
  createPng(180, { warmWashiBg: true })
);

const svgFavicon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="6" fill="#EAE5D9"/>
  <rect x="6" y="4" width="20" height="24" rx="2" fill="#FCFBF8" stroke="#D5CFC2" stroke-width="1"/>
  <rect x="6" y="4" width="3.5" height="24" rx="1" fill="#2B5B4E"/>
  <path d="M19 4h4v9l-2-1.5L19 13V4z" fill="#C84B31"/>
  <line x1="12" y1="12" x2="17" y2="12" stroke="#6E6A61" stroke-width="1.5" stroke-linecap="round"/>
  <line x1="12" y1="16.5" x2="22" y2="16.5" stroke="#6E6A61" stroke-width="1.5" stroke-linecap="round"/>
  <line x1="12" y1="21" x2="20" y2="21" stroke="#6E6A61" stroke-width="1.5" stroke-linecap="round"/>
</svg>`;
fs.writeFileSync(path.join(PUBLIC_DIR, 'favicon.svg'), svgFavicon);
console.log('Generated Tauri icons, Warm Washi PWA icons (180, 192, 512, maskable), and favicon.svg');
