use crate::{
    is_unsafe_unc_or_network_path, random_hex_token, take_approved_path, validate_doc_hash,
    workspace_db::{
        register_pdf_link_cached, register_pdf_links_batch, resolve_linked_pdf_cached,
        workspace_db_path,
    },
    ApprovedLaunchPathsState,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Manager};
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};

/// ~2,000 MiB safe ceiling (< 2^31 bytes so PDF.js 32-bit offsets never wrap).
pub const MAX_DISK_PDF_BYTES: u64 = 2000 * 1024 * 1024;
pub const MAX_RANGE_CHUNK_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_INGEST_SESSIONS: usize = 4;
const STREAM_BUF_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestedPdfInfo {
    pub doc_hash: String,
    pub byte_length: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchIngestedPdf {
    pub doc_hash: String,
    pub file_name: String,
    pub byte_length: u64,
}

pub(crate) struct IngestSession {
    temp_path: PathBuf,
    file: File,
    hasher: Sha256,
    bytes_written: u64,
    total_bytes: u64,
    header_probe: Vec<u8>,
    header_verified: bool,
}

#[derive(Default)]
pub struct PdfIngestState(Mutex<HashMap<String, IngestSession>>);

pub fn has_pdf_header(bytes: &[u8]) -> bool {
    let limit = bytes.len().min(1024);
    bytes[..limit].windows(5).any(|w| w == b"%PDF-")
}

pub fn has_supported_document_header(bytes: &[u8]) -> bool {
    has_pdf_header(bytes) || bytes.starts_with(b"PK\x03\x04")
}

fn pdf_store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("pdfs");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

pub fn pdf_disk_path_in(pdfs_dir: &Path, doc_hash: &str) -> Result<PathBuf, String> {
    validate_doc_hash(doc_hash)?;
    Ok(pdfs_dir.join(format!("{}.pdf", doc_hash)))
}

fn digest_to_hex(hasher: Sha256) -> String {
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

pub fn stream_hash_only_local_pdf(
    src_path: &Path,
    max_bytes: u64,
) -> Result<(IngestedPdfInfo, PathBuf, i64), String> {
    if is_unsafe_unc_or_network_path(src_path) {
        return Err("Network/UNC PDF paths are not permitted".to_string());
    }
    let sym_meta = fs::symlink_metadata(src_path)
        .map_err(|e| format!("Failed to inspect PDF file: {}", e))?;
    if sym_meta.file_type().is_symlink() {
        return Err("Symlink PDF paths are not permitted".to_string());
    }
    let canonical = fs::canonicalize(src_path)
        .map_err(|e| format!("Failed to resolve PDF path: {}", e))?;
    if is_unsafe_unc_or_network_path(&canonical) {
        return Err("Network/UNC PDF paths are not permitted".to_string());
    }
    let mut src = File::open(&canonical).map_err(|e| format!("Failed to open PDF file: {}", e))?;
    let meta = src
        .metadata()
        .map_err(|e| format!("Failed to inspect PDF file: {}", e))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    if meta.len() == 0 {
        return Err("PDF file is empty".to_string());
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "PDF exceeds maximum supported size ({} MB)",
            max_bytes / (1024 * 1024)
        ));
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; STREAM_BUF_BYTES];
    let mut header_probe = Vec::with_capacity(1024);
    let mut header_verified = false;
    let mut total_read: u64 = 0;

    loop {
        let n = src
            .read(&mut buf)
            .map_err(|e| format!("Failed reading PDF stream: {}", e))?;
        if n == 0 {
            break;
        }
        total_read = total_read.saturating_add(n as u64);
        if total_read > max_bytes {
            return Err(format!(
                "PDF exceeds maximum supported size ({} MB)",
                max_bytes / (1024 * 1024)
            ));
        }
        if !header_verified {
            let remaining = 1024usize.saturating_sub(header_probe.len());
            if remaining > 0 {
                header_probe.extend_from_slice(&buf[..n.min(remaining)]);
            }
            if header_probe.len() >= 5 {
                if has_supported_document_header(&header_probe) {
                    header_verified = true;
                    header_probe.clear();
                } else if header_probe.len() >= 1024 {
                    return Err("Invalid document file (missing %PDF- or EPUB signature)".to_string());
                }
            }
        }
        hasher.update(&buf[..n]);
    }

    if total_read == 0 {
        return Err("PDF file is empty".to_string());
    }
    if !header_verified && !has_supported_document_header(&header_probe) {
        return Err("Invalid document file (missing %PDF- or EPUB signature)".to_string());
    }

    Ok((
        IngestedPdfInfo {
            doc_hash: digest_to_hex(hasher),
            byte_length: total_read,
        },
        canonical,
        mtime_ms,
    ))
}

/// Stream-copies an arbitrary readable source (local `File`, Android `content://`
/// ContentResolver descriptor, etc.) into a `.tmp` file in `pdfs_dir`, computing its
/// SHA-256 hash and validating `%PDF-` / EPUB `PK\x03\x04` headers in bounded buffer memory.
pub fn stream_reader_and_hash_to_store<R: Read>(
    src: &mut R,
    pdfs_dir: &Path,
    max_bytes: u64,
) -> Result<IngestedPdfInfo, String> {
    fs::create_dir_all(pdfs_dir).map_err(|e| format!("Failed to prepare pdf store: {}", e))?;

    let tmp_name = format!(".ingest-{}.tmp", random_hex_token(12)?);
    let tmp_path = pdfs_dir.join(tmp_name);
    let copy_result = (|| -> Result<IngestedPdfInfo, String> {
        let mut dst = File::create(&tmp_path)
            .map_err(|e| format!("Failed to create disk cache file: {}", e))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; STREAM_BUF_BYTES];
        let mut header_probe = Vec::with_capacity(1024);
        let mut header_verified = false;
        let mut total_written: u64 = 0;

        loop {
            let n = src
                .read(&mut buf)
                .map_err(|e| format!("Failed reading PDF stream: {}", e))?;
            if n == 0 {
                break;
            }
            total_written = total_written.saturating_add(n as u64);
            if total_written > max_bytes {
                return Err(format!(
                    "PDF exceeds maximum supported size ({} MB)",
                    max_bytes / (1024 * 1024)
                ));
            }
            if !header_verified {
                let remaining = 1024usize.saturating_sub(header_probe.len());
                if remaining > 0 {
                    header_probe.extend_from_slice(&buf[..n.min(remaining)]);
                }
                if header_probe.len() >= 5 {
                    if has_supported_document_header(&header_probe) {
                        header_verified = true;
                        header_probe.clear();
                    } else if header_probe.len() >= 1024 {
                        return Err("Invalid document file (missing %PDF- or EPUB signature)".to_string());
                    }
                }
            }

            hasher.update(&buf[..n]);
            dst.write_all(&buf[..n])
                .map_err(|e| format!("Failed writing PDF disk cache: {}", e))?;
        }

        if total_written == 0 {
            return Err("PDF file is empty".to_string());
        }
        if !header_verified && !has_supported_document_header(&header_probe) {
            return Err("Invalid document file (missing %PDF- or EPUB signature)".to_string());
        }
        dst.flush()
            .map_err(|e| format!("Failed flushing PDF disk cache: {}", e))?;
        drop(dst);

        let doc_hash = digest_to_hex(hasher);
        let final_path = pdf_disk_path_in(pdfs_dir, &doc_hash)?;
        if final_path.exists() {
            let _ = fs::remove_file(&tmp_path);
        } else {
            fs::rename(&tmp_path, &final_path)
                .map_err(|e| format!("Failed finalizing PDF disk cache: {}", e))?;
        }

        Ok(IngestedPdfInfo {
            doc_hash,
            byte_length: total_written,
        })
    })();

    if copy_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    copy_result
}

pub fn stream_copy_and_hash_to_store(
    src_path: &Path,
    pdfs_dir: &Path,
    max_bytes: u64,
) -> Result<IngestedPdfInfo, String> {
    if is_unsafe_unc_or_network_path(src_path) {
        return Err("Network/UNC PDF paths are not permitted".to_string());
    }
    let sym_meta = fs::symlink_metadata(src_path)
        .map_err(|e| format!("Failed to inspect PDF file: {}", e))?;
    if sym_meta.file_type().is_symlink() {
        return Err("Symlink PDF paths are not permitted".to_string());
    }
    let canonical = fs::canonicalize(src_path)
        .map_err(|e| format!("Failed to resolve PDF path: {}", e))?;
    if is_unsafe_unc_or_network_path(&canonical) {
        return Err("Network/UNC PDF paths are not permitted".to_string());
    }

    let mut src = File::open(&canonical).map_err(|e| format!("Failed to open PDF file: {}", e))?;
    let meta = src
        .metadata()
        .map_err(|e| format!("Failed to inspect PDF file: {}", e))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    if meta.len() == 0 {
        return Err("PDF file is empty".to_string());
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "PDF exceeds maximum supported size ({} MB)",
            max_bytes / (1024 * 1024)
        ));
    }

    stream_reader_and_hash_to_store(&mut src, pdfs_dir, max_bytes)
}

pub(crate) fn begin_ingest_in_dir(
    sessions: &Mutex<HashMap<String, IngestSession>>,
    pdfs_dir: &Path,
    total_bytes: u64,
    max_bytes: u64,
) -> Result<String, String> {
    if total_bytes == 0 {
        return Err("Cannot import an empty PDF file (0 bytes).".to_string());
    }
    if total_bytes > max_bytes {
        return Err(format!(
            "PDF exceeds maximum supported size ({} MB)",
            max_bytes / (1024 * 1024)
        ));
    }

    fs::create_dir_all(pdfs_dir).map_err(|e| format!("Failed to prepare pdf store: {}", e))?;
    let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= MAX_INGEST_SESSIONS {
        return Err("Too many concurrent PDF imports in progress".to_string());
    }

    let session_id = random_hex_token(16)?;
    let temp_path = pdfs_dir.join(format!(".ingest-{}.tmp", session_id));
    let file = File::create(&temp_path)
        .map_err(|e| format!("Failed to allocate staging file: {}", e))?;

    guard.insert(
        session_id.clone(),
        IngestSession {
            temp_path,
            file,
            hasher: Sha256::new(),
            bytes_written: 0,
            total_bytes,
            header_probe: Vec::with_capacity(1024),
            header_verified: false,
        },
    );
    Ok(session_id)
}

pub(crate) fn append_ingest_chunk(
    sessions: &Mutex<HashMap<String, IngestSession>>,
    session_id: &str,
    chunk: &[u8],
    max_bytes: u64,
) -> Result<(), String> {
    if chunk.is_empty() {
        return Ok(());
    }
    let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    let session = guard
        .get_mut(session_id)
        .ok_or_else(|| "Unknown or closed PDF ingest session".to_string())?;

    let next_written = session
        .bytes_written
        .checked_add(chunk.len() as u64)
        .ok_or_else(|| "PDF ingest size overflow".to_string())?;
    if next_written > session.total_bytes || next_written > max_bytes {
        let failed = guard.remove(session_id);
        drop(guard);
        if let Some(s) = failed {
            drop(s.file);
            let _ = fs::remove_file(&s.temp_path);
        }
        return Err("PDF upload exceeded declared size limit".to_string());
    }

    if !session.header_verified {
        let remaining = 1024usize.saturating_sub(session.header_probe.len());
        if remaining > 0 {
            session
                .header_probe
                .extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        }
        if session.header_probe.len() >= 5 {
            if has_supported_document_header(&session.header_probe) {
                session.header_verified = true;
                session.header_probe.clear();
            } else if session.header_probe.len() >= 1024 {
                let failed = guard.remove(session_id);
                drop(guard);
                if let Some(s) = failed {
                    drop(s.file);
                    let _ = fs::remove_file(&s.temp_path);
                }
                return Err("Invalid document file (missing %PDF- or EPUB signature)".to_string());
            }
        }
    }

    if let Err(err) = session.file.write_all(chunk) {
        let failed = guard.remove(session_id);
        drop(guard);
        if let Some(s) = failed {
            drop(s.file);
            let _ = fs::remove_file(&s.temp_path);
        }
        return Err(format!("Failed writing PDF chunk: {}", err));
    }
    session.hasher.update(chunk);
    session.bytes_written = next_written;
    Ok(())
}

pub(crate) fn finish_ingest_in_dir(
    sessions: &Mutex<HashMap<String, IngestSession>>,
    pdfs_dir: &Path,
    session_id: &str,
) -> Result<IngestedPdfInfo, String> {
    let mut session = {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .remove(session_id)
            .ok_or_else(|| "Unknown or closed PDF ingest session".to_string())?
    };

    let temp_path = session.temp_path.clone();
    let result = (|| -> Result<IngestedPdfInfo, String> {
        if session.bytes_written == 0 {
            return Err("PDF file is empty".to_string());
        }
        if !session.header_verified && !has_supported_document_header(&session.header_probe) {
            return Err("Invalid document file (missing %PDF- or EPUB signature)".to_string());
        }
        session
            .file
            .flush()
            .map_err(|e| format!("Failed flushing PDF file: {}", e))?;
        drop(session.file);

        let doc_hash = digest_to_hex(session.hasher);
        let final_path = pdf_disk_path_in(pdfs_dir, &doc_hash)?;
        if final_path.exists() {
            let _ = fs::remove_file(&temp_path);
        } else {
            fs::rename(&temp_path, &final_path)
                .map_err(|e| format!("Failed finalizing PDF file: {}", e))?;
        }

        Ok(IngestedPdfInfo {
            doc_hash,
            byte_length: session.bytes_written,
        })
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

pub(crate) fn abort_ingest_session(sessions: &Mutex<HashMap<String, IngestSession>>, session_id: &str) {
    let removed = {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(session_id)
    };
    if let Some(s) = removed {
        drop(s.file);
        let _ = fs::remove_file(&s.temp_path);
    }
}

pub fn read_range_from_file(path: &Path, begin: u64, end: u64) -> Result<Vec<u8>, String> {
    if end <= begin {
        return Err("Invalid byte range".to_string());
    }
    let req_len = end - begin;
    if req_len > MAX_RANGE_CHUNK_BYTES as u64 {
        return Err("Requested byte range exceeds maximum chunk limit".to_string());
    }

    let mut file = File::open(path).map_err(|e| format!("Failed to open PDF cache: {}", e))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to stat PDF cache: {}", e))?;
    let file_len = meta.len();
    if begin >= file_len {
        return Err("Range start past end of file".to_string());
    }

    let actual_end = end.min(file_len);
    let to_read = (actual_end - begin) as usize;
    file.seek(SeekFrom::Start(begin))
        .map_err(|e| format!("Failed to seek PDF cache: {}", e))?;

    let mut buf = vec![0u8; to_read];
    file.read_exact(&mut buf)
        .map_err(|e| format!("Failed to read PDF range: {}", e))?;
    Ok(buf)
}

#[tauri::command]
pub fn begin_pdf_ingest(
    app: AppHandle,
    total_bytes: u64,
    state: tauri::State<'_, PdfIngestState>,
) -> Result<String, String> {
    let dir = pdf_store_dir(&app)?;
    begin_ingest_in_dir(&state.0, &dir, total_bytes, MAX_DISK_PDF_BYTES)
}

#[tauri::command]
pub fn append_pdf_ingest_chunk(
    request: tauri::ipc::Request<'_>,
    state: tauri::State<'_, PdfIngestState>,
) -> Result<(), String> {
    let session_id = request
        .headers()
        .get("x-ingest-session")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "Missing ingest session header".to_string())?;
    let tauri::ipc::InvokeBody::Raw(chunk) = request.body() else {
        return Err("Expected raw binary chunk payload".to_string());
    };
    append_ingest_chunk(&state.0, session_id, chunk, MAX_DISK_PDF_BYTES)
}

#[tauri::command]
pub async fn finish_pdf_ingest(
    app: AppHandle,
    session_id: String,
    state: tauri::State<'_, PdfIngestState>,
) -> Result<IngestedPdfInfo, String> {
    let dir = pdf_store_dir(&app)?;
    finish_ingest_in_dir(&state.0, &dir, &session_id)
}

#[tauri::command]
pub fn abort_pdf_ingest(session_id: String, state: tauri::State<'_, PdfIngestState>) {
    abort_ingest_session(&state.0, &session_id);
}

#[tauri::command]
pub async fn ingest_launch_pdf_by_id(
    app: AppHandle,
    id: String,
    copy_to_store: Option<bool>,
    approved_state: tauri::State<'_, ApprovedLaunchPathsState>,
) -> Result<LaunchIngestedPdf, String> {
    let path = {
        let mut guard = match approved_state.0.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        take_approved_path(&id, &mut guard)?
    };

    ingest_local_pdf_path(&app, path, copy_to_store.unwrap_or(false)).await
}

async fn ingest_local_pdf_path(
    app: &AppHandle,
    path: PathBuf,
    copy_to_store: bool,
) -> Result<LaunchIngestedPdf, String> {
    let dir = pdf_store_dir(app)?;
    let db = workspace_db_path(app)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Document.pdf")
        .to_string();

    let info = tauri::async_runtime::spawn_blocking(move || -> Result<IngestedPdfInfo, String> {
        if copy_to_store {
            return stream_copy_and_hash_to_store(&path, &dir, MAX_DISK_PDF_BYTES);
        }
        let (info, canonical, mtime_ms) = stream_hash_only_local_pdf(&path, MAX_DISK_PDF_BYTES)?;
        register_pdf_link_cached(&db, &info.doc_hash, &canonical, info.byte_length, mtime_ms)?;
        Ok(info)
    })
    .await
    .map_err(|e| format!("Failed to join PDF ingest task: {}", e))??;

    Ok(LaunchIngestedPdf {
        doc_hash: info.doc_hash,
        file_name,
        byte_length: info.byte_length,
    })
}

/// Validates and streams any picker-returned URI or local path (including Android SAF
/// `content://` URIs) directly into `app_data_dir/pdfs/{docHash}.pdf` in Rust without
/// loading the entire file into WebView memory.
#[tauri::command]
pub async fn ingest_picked_uri(
    app: AppHandle,
    uri_or_path: String,
) -> Result<IngestedPdfInfo, String> {
    let trimmed = uri_or_path.trim();
    if trimmed.is_empty() {
        return Err("Document URI or path cannot be empty".to_string());
    }

    let fp = FilePath::from_str(trimmed)
        .map_err(|e| format!("Invalid document path or URI: {}", e))?;
    match fp {
        FilePath::Path(ref p) => {
            if is_unsafe_unc_or_network_path(p) {
                return Err("Network/UNC PDF paths are not permitted".to_string());
            }
            if let Ok(sym_meta) = fs::symlink_metadata(p) {
                if sym_meta.file_type().is_symlink() {
                    return Err("Symlink PDF paths are not permitted".to_string());
                }
            }
        }
        FilePath::Url(ref url) => {
            let scheme = url.scheme();
            if scheme != "content" && scheme != "file" {
                return Err(format!("Unsupported document URI scheme: {}", scheme));
            }
            if scheme == "file" {
                if let Ok(local_path) = url.to_file_path() {
                    if is_unsafe_unc_or_network_path(&local_path) {
                        return Err("Network/UNC PDF paths are not permitted".to_string());
                    }
                    if let Ok(sym_meta) = fs::symlink_metadata(&local_path) {
                        if sym_meta.file_type().is_symlink() {
                            return Err("Symlink PDF paths are not permitted".to_string());
                        }
                    }
                }
            }
        }
    }

    let dir = pdf_store_dir(&app)?;
    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let opts = OpenOptions::new().read(true).to_owned();
        let mut file = app_handle
            .fs()
            .open(fp, opts)
            .map_err(|e| format!("Failed to open picked document stream: {}", e))?;
        stream_reader_and_hash_to_store(&mut file, &dir, MAX_DISK_PDF_BYTES)
    })
    .await
    .map_err(|e| format!("Failed to join URI ingest task: {}", e))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedPdfOutcome {
    pub ok: Option<LaunchIngestedPdf>,
    pub error: Option<String>,
}

#[cfg(any(desktop, test))]
type IngestSlotOutcome = Result<(LaunchIngestedPdf, Option<(PathBuf, i64)>), String>;

#[cfg(any(desktop, test))]
fn ingest_picked_paths_parallel(
    paths: &[PathBuf],
    dir: &Path,
    db: &Path,
    copy: bool,
    use_db_cache: bool,
) -> Result<Vec<PickedPdfOutcome>, String> {
    let total = paths.len();
    let slots: Vec<Mutex<Option<IngestSlotOutcome>>> =
        (0..total).map(|_| Mutex::new(None)).collect();
    let next_idx = AtomicUsize::new(0);
    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 4))
        .unwrap_or(4)
        .min(total);

    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| loop {
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                if idx >= total {
                    break;
                }
                let path = &paths[idx];
                let file_name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("Document.pdf")
                    .to_string();
                let res = if copy {
                    stream_copy_and_hash_to_store(path, dir, MAX_DISK_PDF_BYTES).map(|info| {
                        (
                            LaunchIngestedPdf {
                                doc_hash: info.doc_hash,
                                file_name,
                                byte_length: info.byte_length,
                            },
                            None,
                        )
                    })
                } else {
                    stream_hash_only_local_pdf(path, MAX_DISK_PDF_BYTES).map(
                        |(info, canonical, mtime_ms)| {
                            (
                                LaunchIngestedPdf {
                                    doc_hash: info.doc_hash,
                                    file_name,
                                    byte_length: info.byte_length,
                                },
                                Some((canonical, mtime_ms)),
                            )
                        },
                    )
                };
                *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(res);
            });
        }
    });

    let mut results = Vec::with_capacity(total);
    let mut pending_links: Vec<(String, PathBuf, u64, i64)> = Vec::new();
    for slot in slots {
        let entry = slot
            .into_inner()
            .unwrap_or_else(|e| e.into_inner())
            .unwrap_or_else(|| Err("Worker did not process picked file".to_string()));
        match entry {
            Ok((item, link_info)) => {
                if let Some((canonical, mtime_ms)) = link_info {
                    pending_links.push((
                        item.doc_hash.clone(),
                        canonical,
                        item.byte_length,
                        mtime_ms,
                    ));
                }
                results.push(PickedPdfOutcome {
                    ok: Some(item),
                    error: None,
                });
            }
            Err(err) => {
                results.push(PickedPdfOutcome {
                    ok: None,
                    error: Some(err),
                });
            }
        }
    }

    if !pending_links.is_empty() {
        let link_refs: Vec<(&str, &Path, u64, i64)> = pending_links
            .iter()
            .map(|(h, p, len, mt)| (h.as_str(), p.as_path(), *len, *mt))
            .collect();
        register_pdf_links_batch(db, &link_refs, use_db_cache)?;
    }

    Ok(results)
}

#[cfg(desktop)]
#[tauri::command]
pub async fn pick_and_ingest_desktop_pdfs(
    app: AppHandle,
    copy_to_store: Option<bool>,
) -> Result<Vec<PickedPdfOutcome>, String> {
    let app_clone = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app_clone
            .dialog()
            .file()
            .add_filter("PDF & EPUB Documents", &["pdf", "epub"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| format!("Failed to launch file picker: {}", e))?;

    let Some(file_paths) = picked else {
        return Ok(Vec::new());
    };

    let paths: Vec<PathBuf> = file_paths
        .into_iter()
        .filter_map(|fp| fp.into_path().ok())
        .collect();
    if paths.is_empty() {
        return Ok(Vec::new());
    }

    let copy = copy_to_store.unwrap_or(false);
    if paths.len() == 1 {
        let path = paths.into_iter().next().unwrap();
        let outcome = match ingest_local_pdf_path(&app, path, copy).await {
            Ok(item) => PickedPdfOutcome {
                ok: Some(item),
                error: None,
            },
            Err(err) => PickedPdfOutcome {
                ok: None,
                error: Some(err),
            },
        };
        return Ok(vec![outcome]);
    }

    let dir = pdf_store_dir(&app)?;
    let db = workspace_db_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        ingest_picked_paths_parallel(&paths, &dir, &db, copy, true)
    })
    .await
    .map_err(|e| format!("Failed joining parallel PDF ingest task: {}", e))?
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn pick_and_ingest_desktop_pdfs(
    _app: AppHandle,
    _copy_to_store: Option<bool>,
) -> Result<Vec<PickedPdfOutcome>, String> {
    Err("Desktop zero-copy picker unavailable on mobile".to_string())
}

pub(crate) fn resolve_pdf_source_path(app: &AppHandle, doc_hash: &str) -> Result<Option<(PathBuf, u64)>, String> {
    let dir = pdf_store_dir(app)?;
    let managed = pdf_disk_path_in(&dir, doc_hash)?;
    if let Ok(meta) = fs::symlink_metadata(&managed) {
        if !meta.file_type().is_symlink() && meta.is_file() && meta.len() > 0 {
            return Ok(Some((managed, meta.len())));
        }
    }
    let db = workspace_db_path(app)?;
    resolve_linked_pdf_cached(&db, doc_hash)
}

#[tauri::command]
pub fn get_pdf_disk_info(app: AppHandle, doc_hash: String) -> Result<Option<u64>, String> {
    Ok(resolve_pdf_source_path(&app, &doc_hash)?.map(|(_, len)| len))
}

#[tauri::command]
pub async fn read_pdf_range(
    app: AppHandle,
    doc_hash: String,
    begin: u64,
    end: u64,
) -> Result<tauri::ipc::Response, String> {
    let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
        return Err("PDF file is missing or unlinked — reopen it to relink.".to_string());
    };
    let bytes = tauri::async_runtime::spawn_blocking(move || read_range_from_file(&path, begin, end))
        .await
        .map_err(|e| format!("Failed to join range reader: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn delete_pdf_file(app: AppHandle, doc_hash: String) -> Result<(), String> {
    validate_doc_hash(&doc_hash)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        crate::epub_native::evict_epub_archive_cache(&doc_hash);
        let dir = pdf_store_dir(&app)?;
        let path = pdf_disk_path_in(&dir, &doc_hash)?;
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| format!("Failed joining delete task: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "folio_pdf_store_{}_{}_{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn stream_copy_and_range_reads_verify_sha256_and_bounds() {
        let root = temp_store_dir("stream");
        let src_path = root.join("sample.pdf");
        let pdf_dir = root.join("pdfs");

        let mut payload = b"%PDF-1.7\n1 0 obj\n".to_vec();
        payload.extend(vec![b'A'; 4096]);
        fs::write(&src_path, &payload).unwrap();

        let expected_hash = {
            let mut h = Sha256::new();
            h.update(&payload);
            digest_to_hex(h)
        };

        let info = stream_copy_and_hash_to_store(&src_path, &pdf_dir, 1024 * 1024).unwrap();
        assert_eq!(info.doc_hash, expected_hash);
        assert_eq!(info.byte_length, payload.len() as u64);

        let stored_path = pdf_disk_path_in(&pdf_dir, &info.doc_hash).unwrap();
        assert_eq!(
            read_range_from_file(&stored_path, 0, 8).unwrap(),
            b"%PDF-1.7"
        );
        assert_eq!(
            read_range_from_file(&stored_path, 4000, 99999)
                .unwrap()
                .len(),
            payload.len() - 4000
        );
        assert!(read_range_from_file(&stored_path, 10, 10).is_err());
        assert!(
            read_range_from_file(&stored_path, 0, (MAX_RANGE_CHUNK_BYTES + 1) as u64).is_err()
        );
        assert!(pdf_disk_path_in(&pdf_dir, "../escape").is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn chunked_ingest_sessions_match_sha256_and_reject_invalid_headers() {
        let root = temp_store_dir("chunks");
        let pdf_dir = root.join("pdfs");
        let sessions = Mutex::new(HashMap::new());

        let data = b"%PDF-1.5\nstream-body-1234567890";
        let sid = begin_ingest_in_dir(&sessions, &pdf_dir, data.len() as u64, 1024 * 1024).unwrap();
        append_ingest_chunk(&sessions, &sid, &data[..4], 1024 * 1024).unwrap();
        append_ingest_chunk(&sessions, &sid, &data[4..], 1024 * 1024).unwrap();
        let info = finish_ingest_in_dir(&sessions, &pdf_dir, &sid).unwrap();
        assert_eq!(info.byte_length, data.len() as u64);

        let stored = fs::read(pdf_disk_path_in(&pdf_dir, &info.doc_hash).unwrap()).unwrap();
        assert_eq!(stored, data);

        // Non-PDF rejection
        let bad_sid = begin_ingest_in_dir(&sessions, &pdf_dir, 64, 1024 * 1024).unwrap();
        append_ingest_chunk(&sessions, &bad_sid, b"<html>not a pdf</html>", 1024 * 1024).unwrap();
        assert!(finish_ingest_in_dir(&sessions, &pdf_dir, &bad_sid).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn symlink_paths_are_rejected_in_stream_hash_and_copy() {
        let root = temp_store_dir("symlinks");
        let target = root.join("real.pdf");
        let link = root.join("alias.pdf");
        let pdf_dir = root.join("pdfs");
        fs::write(&target, b"%PDF-1.7\nhello").unwrap();

        let mk_res = {
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_file(&target, &link)
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&target, &link)
            }
        };
        if let Err(e) = mk_res {
            if e.kind() == std::io::ErrorKind::PermissionDenied {
                let _ = fs::remove_dir_all(&root);
                return;
            }
            panic!("Unexpected symlink creation error: {}", e);
        }

        let err1 = stream_hash_only_local_pdf(&link, 1024 * 1024).unwrap_err();
        assert!(err1.contains("Symlink"), "unexpected error: {}", err1);
        let err2 = stream_copy_and_hash_to_store(&link, &pdf_dir, 1024 * 1024).unwrap_err();
        assert!(err2.contains("Symlink"), "unexpected error: {}", err2);

        let (_info, canonical, _mtime) =
            stream_hash_only_local_pdf(&target, 1024 * 1024).unwrap();
        assert_eq!(canonical, fs::canonicalize(&target).unwrap());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parallel_multi_file_ingest_preserves_order_and_registers_links() {
        let root = temp_store_dir("parallel_ingest");
        let pdf_dir = root.join("pdfs");
        let db = root.join("workspace.db");

        let p1 = root.join("first.pdf");
        let bad = root.join("invalid.pdf");
        let p2 = root.join("second.pdf");
        fs::write(&p1, b"%PDF-1.7\nfirst document").unwrap();
        fs::write(&bad, b"not a pdf").unwrap();
        fs::write(&p2, b"%PDF-1.7\nsecond document").unwrap();

        let outcomes = ingest_picked_paths_parallel(
            &[p1, bad, p2],
            &pdf_dir,
            &db,
            false,
            false,
        )
        .unwrap();
        assert_eq!(outcomes.len(), 3);
        assert_eq!(outcomes[0].ok.as_ref().unwrap().file_name, "first.pdf");
        assert!(outcomes[1].error.is_some());
        assert_eq!(outcomes[2].ok.as_ref().unwrap().file_name, "second.pdf");

        let hash1 = &outcomes[0].ok.as_ref().unwrap().doc_hash;
        let hash2 = &outcomes[2].ok.as_ref().unwrap().doc_hash;
        assert!(crate::workspace_db::resolve_linked_pdf_in(&db, hash1)
            .unwrap()
            .is_some());
        assert!(crate::workspace_db::resolve_linked_pdf_in(&db, hash2)
            .unwrap()
            .is_some());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn stream_reader_handles_cursors_headers_and_limits() {
        let root = temp_store_dir("stream_reader");
        let pdf_dir = root.join("pdfs");

        // Valid PDF cursor
        let pdf_bytes = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n";
        let mut pdf_cursor = std::io::Cursor::new(pdf_bytes.to_vec());
        let pdf_info = stream_reader_and_hash_to_store(&mut pdf_cursor, &pdf_dir, 1024).unwrap();
        assert_eq!(pdf_info.byte_length, pdf_bytes.len() as u64);
        assert!(pdf_disk_path_in(&pdf_dir, &pdf_info.doc_hash).unwrap().exists());

        // Valid EPUB (ZIP PK\x03\x04) cursor
        let epub_bytes = b"PK\x03\x04mock-epub-content";
        let mut epub_cursor = std::io::Cursor::new(epub_bytes.to_vec());
        let epub_info = stream_reader_and_hash_to_store(&mut epub_cursor, &pdf_dir, 1024).unwrap();
        assert_eq!(epub_info.byte_length, epub_bytes.len() as u64);

        // Empty stream fails cleanly
        let mut empty_cursor = std::io::Cursor::new(Vec::<u8>::new());
        let empty_err = stream_reader_and_hash_to_store(&mut empty_cursor, &pdf_dir, 1024).unwrap_err();
        assert!(empty_err.contains("empty"));

        // Invalid signature fails cleanly
        let mut bad_cursor = std::io::Cursor::new(b"<html>not a document</html>".to_vec());
        let bad_err = stream_reader_and_hash_to_store(&mut bad_cursor, &pdf_dir, 1024).unwrap_err();
        assert!(bad_err.contains("Invalid document"));

        // Size overflow aborts cleanly without leaving final files
        let mut oversized_cursor = std::io::Cursor::new(b"%PDF-1.7\n0123456789ABCDEF".to_vec());
        let size_err =
            stream_reader_and_hash_to_store(&mut oversized_cursor, &pdf_dir, 12).unwrap_err();
        assert!(size_err.contains("exceeds maximum"));

        fs::remove_dir_all(&root).unwrap();
    }
}
