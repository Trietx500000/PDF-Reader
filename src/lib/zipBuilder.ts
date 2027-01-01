export interface ZipEntryInput {
  name: string;
  bytes: Uint8Array;
}

const CRC32_TABLES = (() => {
  const tables = new Uint32Array(8 * 256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tables[i] = c >>> 0;
  }
  for (let t = 1; t < 8; t++) {
    const prevBase = (t - 1) * 256;
    const curBase = t * 256;
    for (let i = 0; i < 256; i++) {
      const c = tables[prevBase + i];
      tables[curBase + i] = (tables[c & 0xff] ^ (c >>> 8)) >>> 0;
    }
  }
  return tables;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  let i = 0;
  const len = data.length;
  const t = CRC32_TABLES;
  const limit8 = len - 7;
  while (i < limit8) {
    crc ^= data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    crc =
      t[7 * 256 + (crc & 0xff)] ^
      t[6 * 256 + ((crc >>> 8) & 0xff)] ^
      t[5 * 256 + ((crc >>> 16) & 0xff)] ^
      t[4 * 256 + (crc >>> 24)] ^
      t[3 * 256 + data[i + 4]] ^
      t[2 * 256 + data[i + 5]] ^
      t[1 * 256 + data[i + 6]] ^
      t[data[i + 7]];
    i += 8;
  }
  while (i < len) {
    crc = t[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
    i++;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a valid uncompressed (STORE, method 0) ZIP archive with CRC-32 checksums.
 * Used for multi-page PNG bundle exports (PNG images are already deflate-compressed).
 */
export function buildZipArchive(entries: ZipEntryInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    ((Math.max(1980, now.getFullYear()) - 1980) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const sum = crc32(entry.bytes);
    const size = entry.bytes.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Compression method 0 (STORE)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra length
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    cv.setUint16(10, 0, true); // Compression method 0 (STORE)
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, entry.bytes);
    centralParts.push(centralHeader);
    offset += localHeader.length + entry.bytes.length;
  }

  let centralSize = 0;
  for (const c of centralParts) centralSize += c.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // End of central directory signature
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalSize = offset + centralSize + eocd.length;
  const result = new Uint8Array(totalSize);
  let pos = 0;
  for (const part of localParts) {
    result.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    result.set(part, pos);
    pos += part.length;
  }
  result.set(eocd, pos);
  return result;
}

const MAX_ZIP_ENTRIES = 10_000;
const MAX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;

function isSafeZipEntryName(name: string): boolean {
  if (!name || name.length > 512) return false;
  if (name.includes('\0') || name.includes('\\')) return false;
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false;
  return !name.split('/').some((seg) => seg === '..' || seg === '.');
}

async function inflateRawBytes(
  compressed: Uint8Array,
  expectedSize: number,
  maxAllowedBytes: number
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Deflate-compressed ZIP entries are not supported in this runtime');
  }
  if (!Number.isFinite(expectedSize) || expectedSize < 0) {
    throw new Error('Invalid expected Deflate output size in ZIP archive');
  }
  const limit = Math.min(expectedSize, maxAllowedBytes);
  const slice = compressed.buffer.slice(
    compressed.byteOffset,
    compressed.byteOffset + compressed.byteLength
  ) as ArrayBuffer;
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  // Write and read concurrently so backpressure cannot deadlock, and catch abort rejections
  const writePromise = writer
    .write(slice)
    .then(() => writer.close())
    .catch(() => {});

  const chunks: Uint8Array[] = [];
  let actualTotal = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      actualTotal += value.byteLength;
      if (actualTotal > limit) {
        void reader.cancel().catch(() => {});
        void writer.abort().catch(() => {});
        throw new Error('ZIP entry expanded beyond maximum allowed size');
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if stream already closed/cancelled
    }
    await writePromise;
  }

  if (actualTotal !== expectedSize) {
    throw new Error('Deflate output size mismatch in ZIP archive');
  }

  const out = new Uint8Array(actualTotal);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export interface ZipDirectoryEntry {
  name: string;
  method: number;
  expectedCrc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export function parseZipDirectory(zipBytes: Uint8Array): ZipDirectoryEntry[] {
  if (zipBytes.byteLength < 22) {
    throw new Error('Invalid ZIP archive (file too small)');
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const searchStart = Math.max(0, zipBytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive (missing End of Central Directory)');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error('ZIP archive exceeds maximum supported entry count');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Corrupt ZIP Central Directory bounds');
  }

  const decoder = new TextDecoder();
  const entries: ZipDirectoryEntry[] = [];
  let cursor = cdOffset;
  let declaredTotal = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > eocdOffset || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('Corrupt ZIP Central Directory entry');
    }
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameBytes = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = decoder.decode(nameBytes);
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;
    if (!isSafeZipEntryName(name)) {
      throw new Error(`Unsafe ZIP entry path rejected: ${name}`);
    }

    if (declaredTotal + uncompressedSize > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('ZIP archive exceeds maximum supported extracted size (128 MB)');
    }
    declaredTotal += uncompressedSize;

    entries.push({
      name,
      method,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  return entries;
}

export async function readZipEntry(
  zipBytes: Uint8Array,
  entry: ZipDirectoryEntry,
  maxAllowedBytes = MAX_ZIP_TOTAL_BYTES
): Promise<Uint8Array> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const { name, method, expectedCrc, compressedSize, uncompressedSize, localHeaderOffset } = entry;

  if (
    localHeaderOffset + 30 > zipBytes.byteLength ||
    view.getUint32(localHeaderOffset, true) !== 0x04034b50
  ) {
    throw new Error(`Corrupt local header for ZIP entry: ${name}`);
  }
  const localNameLen = view.getUint16(localHeaderOffset + 26, true);
  const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > zipBytes.byteLength) {
    throw new Error(`Truncated payload for ZIP entry: ${name}`);
  }

  const rawSlice = zipBytes.subarray(dataStart, dataEnd);
  let extracted: Uint8Array;
  if (method === 0) {
    if (compressedSize !== uncompressedSize) {
      throw new Error(`Stored ZIP entry size mismatch for ${name}`);
    }
    if (compressedSize > maxAllowedBytes) {
      throw new Error('ZIP archive exceeds maximum supported extracted size (128 MB)');
    }
    extracted = new Uint8Array(rawSlice);
  } else if (method === 8) {
    if (uncompressedSize > maxAllowedBytes) {
      throw new Error('ZIP archive exceeds maximum supported extracted size (128 MB)');
    }
    extracted = await inflateRawBytes(rawSlice, uncompressedSize, maxAllowedBytes);
  } else {
    throw new Error(`Unsupported ZIP compression method (${method}) for ${name}`);
  }

  if (crc32(extracted) !== expectedCrc) {
    throw new Error(`CRC-32 checksum mismatch for ZIP entry: ${name}`);
  }
  return extracted;
}

export async function parseZipArchive(zipBytes: Uint8Array): Promise<ZipEntryInput[]> {
  const directory = parseZipDirectory(zipBytes);
  const entries: ZipEntryInput[] = [];
  let totalExtracted = 0;

  for (const dirEntry of directory) {
    const remainingBudget = MAX_ZIP_TOTAL_BYTES - totalExtracted;
    const extracted = await readZipEntry(zipBytes, dirEntry, remainingBudget);
    totalExtracted += extracted.byteLength;
    if (totalExtracted > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('ZIP archive exceeds maximum supported extracted size (128 MB)');
    }
    entries.push({ name: dirEntry.name, bytes: extracted });
  }

  return entries;
}
