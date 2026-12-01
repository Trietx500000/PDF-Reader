import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = process.cwd();
const TAURI_ICONS = path.join(ROOT, 'src-tauri', 'icons');
const PUBLIC_DIR = path.join(ROOT, 'public');

fs.mkdirSync(TAURI_ICONS, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

// Minimal valid 128x128 RGBA PNG generator with warm washi background & forest-green Folio bookmark emblem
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

function createPng(size: number): Buffer {
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      // Warm washi #FCFBF8 base with subtle #2B5B4E page emblem
      const inCard = x >= 22 && x <= size - 22 && y >= 16 && y <= size - 16;
      const inSpine = x >= 22 && x <= 32 && y >= 16 && y <= size - 16;
      const inRibbon = x >= size - 46 && x <= size - 32 && y >= 16 && y <= 60;
      const inLine1 = x >= 44 && x <= size - 36 && y >= 48 && y <= 54;
      const inLine2 = x >= 44 && x <= size - 48 && y >= 66 && y <= 72;
      const inLine3 = x >= 44 && x <= size - 42 && y >= 84 && y <= 90;

      if (inRibbon) {
        // Vermilion ribbon #C84B31
        raw[idx] = 0xc8;
        raw[idx + 1] = 0x4b;
        raw[idx + 2] = 0x31;
        raw[idx + 3] = 0xff;
      } else if (inSpine) {
        // Forest green #2B5B4E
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
  ihdr[8] = 8; // bit depth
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
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(1, 4); // 1 image

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12); // offset

  return Buffer.concat([header, entry, png]);
}

const png128 = createPng(128);
fs.writeFileSync(path.join(TAURI_ICONS, 'icon.png'), png128);
fs.writeFileSync(path.join(TAURI_ICONS, 'icon.ico'), createIcoFromPng(png128, 128));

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
console.log('Generated Tauri icons and public/favicon.svg');
