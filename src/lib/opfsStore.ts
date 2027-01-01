const OPFS_PDF_DIR = 'folio-pdfs';
const OPFS_WRITE_CHUNK_BYTES = 2 * 1024 * 1024;

export function hasOpfsSupport(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage !== 'undefined' &&
    typeof navigator.storage.getDirectory === 'function'
  );
}

async function getOpfsPdfDir(create = false): Promise<FileSystemDirectoryHandle | null> {
  if (!hasOpfsSupport()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_PDF_DIR, { create });
  } catch {
    return null;
  }
}

function safeDocBase(docHash: string): string {
  return docHash.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function safeDocFileName(docHash: string, format: 'pdf' | 'epub' = 'pdf'): string {
  const ext = format === 'epub' ? 'epub' : 'pdf';
  return `${safeDocBase(docHash)}.${ext}`;
}

function candidateDocFileNames(docHash: string): string[] {
  const safe = safeDocBase(docHash);
  return [`${safe}.pdf`, `${safe}.epub`, safe];
}

async function findExistingOpfsFileHandle(
  dir: FileSystemDirectoryHandle,
  docHash: string
): Promise<FileSystemFileHandle | null> {
  for (const name of candidateDocFileNames(docHash)) {
    try {
      return await dir.getFileHandle(name, { create: false });
    } catch {
      // Probe next candidate
    }
  }
  return null;
}

export async function writeBlobToOpfs(
  docHash: string,
  blob: Blob,
  format: 'pdf' | 'epub' = 'pdf'
): Promise<number> {
  const dir = await getOpfsPdfDir(true);
  if (!dir) {
    throw new Error('Origin Private File System unavailable');
  }
  const fileHandle = await dir.getFileHandle(safeDocFileName(docHash, format), { create: true });
  const writable = await fileHandle.createWritable();
  try {
    for (let off = 0; off < blob.size; off += OPFS_WRITE_CHUNK_BYTES) {
      const slice = blob.slice(off, Math.min(blob.size, off + OPFS_WRITE_CHUNK_BYTES));
      await writable.write(await slice.arrayBuffer());
    }
    await writable.close();
    return blob.size;
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

export async function getOpfsPdfLength(docHash: string): Promise<number | null> {
  const dir = await getOpfsPdfDir(false);
  if (!dir) return null;
  const fileHandle = await findExistingOpfsFileHandle(dir, docHash);
  if (!fileHandle) return null;
  try {
    const file = await fileHandle.getFile();
    return file.size > 0 ? file.size : null;
  } catch {
    return null;
  }
}

export async function readOpfsPdfRange(
  docHash: string,
  begin: number,
  end: number
): Promise<Uint8Array> {
  const dir = await getOpfsPdfDir(false);
  if (!dir) {
    throw new Error('OPFS PDF storage unavailable');
  }
  const fileHandle = await findExistingOpfsFileHandle(dir, docHash);
  if (!fileHandle) {
    throw new Error('OPFS PDF file not found');
  }
  const file = await fileHandle.getFile();
  const safeBegin = Math.max(0, begin);
  const safeEnd = Math.min(file.size, end);
  if (safeEnd <= safeBegin) return new Uint8Array(0);
  const slice = file.slice(safeBegin, safeEnd);
  return new Uint8Array(await slice.arrayBuffer());
}

export async function loadOpfsPdfBytes(docHash: string): Promise<Uint8Array | null> {
  const dir = await getOpfsPdfDir(false);
  if (!dir) return null;
  const fileHandle = await findExistingOpfsFileHandle(dir, docHash);
  if (!fileHandle) return null;
  try {
    const file = await fileHandle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

export async function deleteOpfsPdf(docHash: string): Promise<void> {
  const dir = await getOpfsPdfDir(false);
  if (!dir) return;
  for (const name of candidateDocFileNames(docHash)) {
    try {
      await dir.removeEntry(name);
    } catch {
      // Ignore when already removed
    }
  }
}
