pub mod epub_native;
mod ocr_common;
mod ocr_engine;
mod ocr_models;
mod ocr_text;
pub mod pdf_native;
mod pdf_sandbox;
mod pdf_security;
mod pdf_store;
pub mod search_index;
pub mod simd_pixels;
pub mod workspace_db;

pub use pdf_sandbox::maybe_run_pdf_sandbox_worker;

use epub_native::{epub_evict_cache, epub_index_search, epub_inspect_package, epub_read_entry};
use ocr_engine::{
    download_onnx_runtime, get_ocr_runtime_status, recognize_formula_latex, test_ocr_endpoint,
    OcrEngineState,
};
use ocr_text::{recognize_page_text, OcrTextEngineState};
use ocr_models::{
    cancel_ocr_model_download, delete_ocr_model, download_ocr_model, get_ocr_model_catalog,
    inspect_ocr_model, OcrDownloadState,
};
use pdf_store::{
    abort_pdf_ingest, append_pdf_ingest_chunk, begin_pdf_ingest, delete_pdf_file,
    finish_pdf_ingest, get_pdf_disk_info, ingest_launch_pdf_by_id, ingest_picked_uri,
    pick_and_ingest_desktop_pdfs, read_pdf_range, PdfIngestState, MAX_DISK_PDF_BYTES,
};
use workspace_db::{
    delete_doc_ocr, delete_library_doc_sql, get_storage_stats, init_workspace_db,
    list_ocr_page_nums, load_library_doc_sql, load_ocr_page, load_sidecar_sql,
    load_workspace_bootstrap, prune_redundant_pdf_copies, read_binary_asset, save_kv_setting,
    save_ocr_page, save_sidecar_delta_sql, store_binary_asset, upsert_library_doc_sql,
    workspace_db_path, write_bytes_atomic,
};

use pdf_native::{
    pdf_native_doc_info, pdf_native_evict, pdf_native_extract_pages_range,
    pdf_native_index_search, pdf_native_outline, pdf_native_page_meta, pdf_native_prune,
    pdf_native_render_rgba, pdf_native_status, pdf_native_text_spans, pdf_sandbox_status,
};
use pdf_security::scan_pdf_security;
use search_index::{
    clear_all_cached, delete_doc_cached, index_pages_cached, init_db, search_fts_filtered_cached,
    PageTextInput, SearchHit,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::Read;
#[cfg(desktop)]
use std::io::{BufRead, BufReader, Write};
#[cfg(desktop)]
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const MAX_PDF_FILE_BYTES: u64 = 250 * 1024 * 1024;
const MAX_PENDING_LAUNCHES: usize = 32;
const MAX_APPROVED_HANDLES: usize = 64;
#[cfg(desktop)]
const MAX_FORWARD_PATHS: usize = 16;

#[derive(Debug, Clone)]
struct QueuedLaunchPdf {
    id: String,
    path: PathBuf,
    file_name: String,
}

struct LaunchFilesState(Mutex<Vec<QueuedLaunchPdf>>);
struct ApprovedLaunchPathsState(Mutex<HashMap<String, PathBuf>>);
struct CloseFlushState(AtomicBool);

#[cfg(desktop)]
struct InstanceLockPathState(Mutex<Option<PathBuf>>);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InstanceLockInfo {
    port: u16,
    token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ForwardLaunchMessage {
    token: String,
    paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LaunchPdfRef {
    id: String,
    file_name: String,
}

pub(crate) fn random_hex_token(byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG error: {}", e))?;
    let mut hex = String::with_capacity(byte_len * 2);
    for b in buf {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    Ok(hex)
}

#[cfg(desktop)]
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) fn is_unsafe_unc_or_network_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    if raw.starts_with("//") {
        return true;
    }
    if raw.starts_with("\\\\") && !raw.starts_with("\\\\?\\") {
        return true;
    }
    if raw
        .get(..8)
        .map(|s| s.eq_ignore_ascii_case("\\\\?\\UNC\\"))
        .unwrap_or(false)
    {
        return true;
    }
    for comp in path.components() {
        if let Component::Prefix(prefix) = comp {
            if matches!(
                prefix.kind(),
                Prefix::UNC(..) | Prefix::VerbatimUNC(..) | Prefix::DeviceNS(..)
            ) {
                return true;
            }
        }
    }
    false
}

fn validate_local_pdf_path_with_cap(path: &Path, max_bytes: u64) -> Option<PathBuf> {
    if is_unsafe_unc_or_network_path(path) {
        return None;
    }
    let has_doc_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("pdf") || e.eq_ignore_ascii_case("epub"))
        .unwrap_or(false);
    if !has_doc_ext {
        return None;
    }

    let sym_meta = fs::symlink_metadata(path).ok()?;
    if sym_meta.file_type().is_symlink() {
        return None;
    }
    let canonical = fs::canonicalize(path).ok()?;
    if is_unsafe_unc_or_network_path(&canonical) {
        return None;
    }
    let meta = fs::metadata(&canonical).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes {
        return None;
    }
    Some(canonical)
}

fn validate_local_pdf_path(path: &Path) -> Option<PathBuf> {
    validate_local_pdf_path_with_cap(path, MAX_DISK_PDF_BYTES)
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_launch_arg_to_pdf(arg: &OsString) -> Option<PathBuf> {
    let raw = arg.to_string_lossy();
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return None;
    }
    let path = if let Some(rest) = trimmed.strip_prefix("file://") {
        // Require empty authority (local triple-slash file URI) and reject network host URIs
        if !rest.starts_with('/') {
            return None;
        }
        let decoded = percent_decode_utf8(rest);
        let normalized = if cfg!(windows) {
            decoded.trim_start_matches('/').to_string()
        } else {
            decoded
        };
        PathBuf::from(normalized)
    } else {
        PathBuf::from(trimmed)
    };
    validate_local_pdf_path(&path)
}

fn collect_launch_pdfs_from_args<I>(args: I) -> Vec<PathBuf>
where
    I: IntoIterator<Item = OsString>,
{
    args.into_iter()
        .skip(1)
        .filter_map(|arg| parse_launch_arg_to_pdf(&arg))
        .take(MAX_PENDING_LAUNCHES)
        .collect()
}

fn make_queued_launches(paths: Vec<PathBuf>) -> Vec<QueuedLaunchPdf> {
    paths
        .into_iter()
        .filter_map(|p| {
            let canonical = validate_local_pdf_path(&p)?;
            let id = random_hex_token(16).ok()?;
            let file_name = canonical
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Document.pdf")
                .to_string();
            Some(QueuedLaunchPdf {
                id,
                path: canonical,
                file_name,
            })
        })
        .collect()
}

fn enqueue_launch_paths(state: &LaunchFilesState, paths: Vec<PathBuf>) -> usize {
    let queued = make_queued_launches(paths);
    if queued.is_empty() {
        return 0;
    }
    let mut guard = match state.0.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    let available = MAX_PENDING_LAUNCHES.saturating_sub(guard.len());
    let added = queued.len().min(available);
    guard.extend(queued.into_iter().take(added));
    added
}

fn read_bounded_local_pdf(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    if is_unsafe_unc_or_network_path(path) {
        return Err("Network/UNC PDF paths are not permitted".to_string());
    }
    let sym_meta = fs::symlink_metadata(path)
        .map_err(|e| format!("Failed to inspect PDF file: {}", e))?;
    if sym_meta.file_type().is_symlink() {
        return Err("Symlink PDF paths are not permitted".to_string());
    }
    let canonical = fs::canonicalize(path)
        .map_err(|e| format!("Failed to resolve PDF path: {}", e))?;
    if is_unsafe_unc_or_network_path(&canonical) {
        return Err("Network/UNC PDF paths are not permitted".to_string());
    }
    let file = File::open(&canonical).map_err(|e| format!("Failed to open PDF file: {}", e))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to inspect PDF file: {}", e))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file".to_string());
    }
    if meta.len() == 0 {
        return Err("PDF file is empty".to_string());
    }
    if meta.len() > max_bytes {
        return Err(format!("PDF exceeds maximum allowed size ({} MB)", max_bytes / (1024 * 1024)));
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(16 * 1024 * 1024));
    file.take(max_bytes + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read PDF file: {}", e))?;
    if (buf.len() as u64) > max_bytes {
        return Err(format!("PDF exceeds maximum allowed size ({} MB)", max_bytes / (1024 * 1024)));
    }
    Ok(buf)
}

#[cfg(desktop)]
fn try_forward_to_existing_instance(lock_path: &Path, pdf_paths: &[PathBuf]) -> bool {
    let raw = match fs::read_to_string(lock_path) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let lock: InstanceLockInfo = match serde_json::from_str(&raw) {
        Ok(l) => l,
        Err(_) => return false,
    };
    let addr = SocketAddr::from(([127, 0, 0, 1], lock.port));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(200)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));

    let payload = ForwardLaunchMessage {
        token: lock.token,
        paths: pdf_paths
            .iter()
            .take(MAX_FORWARD_PATHS)
            .map(|p| p.to_string_lossy().to_string())
            .collect(),
    };
    let mut line = match serde_json::to_string(&payload) {
        Ok(s) => s,
        Err(_) => return false,
    };
    line.push('\n');
    if stream.write_all(line.as_bytes()).is_err() || stream.flush().is_err() {
        return false;
    }

    let mut ack = [0u8; 8];
    match stream.read(&mut ack) {
        Ok(n) if n >= 2 => ack[..n].starts_with(b"OK"),
        _ => false,
    }
}

#[cfg(desktop)]
fn start_single_instance_server(app: AppHandle, lock_path: PathBuf) {
    let token = match random_hex_token(32) {
        Ok(t) => t,
        Err(_) => return,
    };
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(_) => return,
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(_) => return,
    };

    if let Some(parent) = lock_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(lock_json) = serde_json::to_string(&InstanceLockInfo {
        port,
        token: token.clone(),
    }) {
        if fs::write(&lock_path, lock_json).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600));
            }
        }
    }
    if let Some(lock_state) = app.try_state::<InstanceLockPathState>() {
        if let Ok(mut guard) = lock_state.0.lock() {
            *guard = Some(lock_path);
        }
    }

    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let mut stream = match conn {
                Ok(s) => s,
                Err(_) => continue,
            };
            let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
            let mut reader = BufReader::new((&mut stream).take(65_536));
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let msg: ForwardLaunchMessage = match serde_json::from_str(line.trim()) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if !constant_time_eq(msg.token.as_bytes(), token.as_bytes()) {
                continue;
            }

            let valid_paths: Vec<PathBuf> = msg
                .paths
                .into_iter()
                .take(MAX_FORWARD_PATHS)
                .map(PathBuf::from)
                .filter_map(|p| validate_local_pdf_path(&p))
                .collect();

            if !valid_paths.is_empty() {
                let state = app.state::<LaunchFilesState>();
                enqueue_launch_paths(&state, valid_paths);
            }

            let _ = stream.write_all(b"OK\n");
            let _ = stream.flush();

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
            let _ = app.emit("folio://launch-pdfs", ());
        }
    });
}

fn is_windows_reserved_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn validate_doc_hash(doc_hash: &str) -> Result<(), String> {
    if doc_hash.is_empty()
        || doc_hash.len() > 128
        || !doc_hash
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        || is_windows_reserved_name(doc_hash)
    {
        return Err("Invalid document fingerprint".to_string());
    }
    Ok(())
}

fn sidecar_path(app: &AppHandle, doc_hash: &str) -> Result<PathBuf, String> {
    validate_doc_hash(doc_hash)?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("sidecars");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{}.notes.json", doc_hash)))
}

pub(crate) fn search_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("search.db"))
}

const MAX_SIDECAR_FILE_BYTES: usize = 32 * 1024 * 1024;
const MAX_INDEX_PAGES_PER_CALL: usize = 2_000;
const MAX_INDEX_PAGE_BODY_BYTES: usize = 2 * 1024 * 1024;

#[tauri::command]
fn read_sidecar(app: AppHandle, doc_hash: String) -> Result<Option<String>, String> {
    let path = sidecar_path(&app, &doc_hash)?;
    if !path.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_SIDECAR_FILE_BYTES as u64 {
        return Err("Sidecar file exceeds maximum allowed size".to_string());
    }
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    Ok(Some(content))
}

#[tauri::command]
fn write_sidecar(app: AppHandle, doc_hash: String, payload: String) -> Result<(), String> {
    if payload.len() > MAX_SIDECAR_FILE_BYTES {
        return Err("Sidecar payload exceeds maximum allowed size".to_string());
    }
    let path = sidecar_path(&app, &doc_hash)?;
    write_bytes_atomic(&path, payload.as_bytes())
}

#[tauri::command]
fn delete_sidecar(app: AppHandle, doc_hash: String) -> Result<(), String> {
    let path = sidecar_path(&app, &doc_hash)?;
    if path.exists() {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn index_document_pages(
    app: AppHandle,
    doc_hash: String,
    title: String,
    pages: Vec<PageTextInput>,
    replace_existing: Option<bool>,
) -> Result<(), String> {
    validate_doc_hash(&doc_hash)?;
    if pages.len() > MAX_INDEX_PAGES_PER_CALL {
        return Err("Search index batch exceeds maximum page limit".to_string());
    }
    if pages.iter().any(|p| p.body.len() > MAX_INDEX_PAGE_BODY_BYTES) {
        return Err("Search index page body exceeds maximum size".to_string());
    }
    let db = search_db_path(&app)?;
    index_pages_cached(&db, &doc_hash, &title, pages, replace_existing.unwrap_or(true))
}

#[tauri::command]
fn search_library_fts(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
    doc_hash: Option<String>,
) -> Result<Vec<SearchHit>, String> {
    let filtered_hash = doc_hash
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(h) = filtered_hash {
        validate_doc_hash(h)?;
    }
    let db = search_db_path(&app)?;
    search_fts_filtered_cached(&db, &query, limit.unwrap_or(40), filtered_hash)
}

#[tauri::command]
fn delete_document_index(app: AppHandle, doc_hash: String) -> Result<(), String> {
    validate_doc_hash(&doc_hash)?;
    let db = search_db_path(&app)?;
    delete_doc_cached(&db, &doc_hash)
}

#[tauri::command]
fn clear_search_index(app: AppHandle) -> Result<(), String> {
    let db = search_db_path(&app)?;
    clear_all_cached(&db)
}

fn drain_launches_into_approved(
    launch_guard: &mut Vec<QueuedLaunchPdf>,
    approved_guard: &mut HashMap<String, PathBuf>,
) -> Vec<LaunchPdfRef> {
    let queued: Vec<QueuedLaunchPdf> = std::mem::take(launch_guard);
    if approved_guard.len() + queued.len() > MAX_APPROVED_HANDLES {
        approved_guard.clear();
    }
    let mut refs = Vec::with_capacity(queued.len());
    for item in queued {
        approved_guard.insert(item.id.clone(), item.path);
        refs.push(LaunchPdfRef {
            id: item.id,
            file_name: item.file_name,
        });
    }
    refs
}

pub(crate) fn take_approved_path(
    id: &str,
    approved_guard: &mut HashMap<String, PathBuf>,
) -> Result<PathBuf, String> {
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid launch handle".to_string());
    }
    approved_guard
        .remove(id)
        .ok_or_else(|| "Unknown or already-consumed launch handle".to_string())
}

#[tauri::command]
fn take_launch_pdf_paths(
    launch_state: tauri::State<'_, LaunchFilesState>,
    approved_state: tauri::State<'_, ApprovedLaunchPathsState>,
) -> Vec<LaunchPdfRef> {
    let mut launch_guard = match launch_state.0.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    let mut approved_guard = match approved_state.0.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    drain_launches_into_approved(&mut launch_guard, &mut approved_guard)
}

#[tauri::command]
async fn read_launch_pdf_bytes(
    id: String,
    approved_state: tauri::State<'_, ApprovedLaunchPathsState>,
) -> Result<tauri::ipc::Response, String> {
    let path = {
        let mut guard = match approved_state.0.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        take_approved_path(&id, &mut guard)?
    };

    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_bounded_local_pdf(&path, MAX_PDF_FILE_BYTES)
    })
    .await
    .map_err(|e| format!("Failed to join PDF reader task: {}", e))??;

    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(target_os = "windows")]
fn apply_webview_memory_level(window: &tauri::WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows_core::Interface;

    let _ = window.with_webview(move |wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                let level = if low {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                } else {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                };
                let _ = wv19.SetMemoryUsageTargetLevel(level);
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn apply_webview_memory_level(_window: &tauri::WebviewWindow, _low: bool) {}

#[tauri::command]
fn set_webview_memory_level(window: tauri::WebviewWindow, low: bool) {
    apply_webview_memory_level(&window, low);
}

#[tauri::command]
fn confirm_window_close(window: tauri::WebviewWindow) {
    let _ = window.destroy();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_launch_pdfs = collect_launch_pdfs_from_args(std::env::args_os());
    let queued_initial = make_queued_launches(initial_launch_pdfs.clone());

    let builder = tauri::Builder::default()
        .manage(LaunchFilesState(Mutex::new(queued_initial)))
        .manage(ApprovedLaunchPathsState(Mutex::new(HashMap::new())))
        .manage(CloseFlushState(AtomicBool::new(false)))
        .manage(OcrDownloadState::default())
        .manage(OcrEngineState::default())
        .manage(OcrTextEngineState::default())
        .manage(PdfIngestState::default());

    #[cfg(desktop)]
    let builder = builder.manage(InstanceLockPathState(Mutex::new(None)));

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_os::init())
        .setup(move |app| {
            #[cfg(desktop)]
            {
                if let Ok(data_dir) = app.path().app_data_dir() {
                    let lock_path = data_dir.join("folio.instance.json");
                    if try_forward_to_existing_instance(&lock_path, &initial_launch_pdfs) {
                        std::process::exit(0);
                    }
                    start_single_instance_server(app.handle().clone(), lock_path);
                }
                let win_builder = tauri::WebviewWindowBuilder::new(
                    app,
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .title("Folio")
                .inner_size(1360.0, 860.0)
                .min_inner_size(360.0, 640.0)
                .resizable(true)
                .fullscreen(false);
                #[cfg(target_os = "macos")]
                let win_builder = win_builder.decorations(true);
                #[cfg(not(target_os = "macos"))]
                let win_builder = win_builder.decorations(false);
                win_builder.build()?;
            }
            #[cfg(not(desktop))]
            {
                tauri::WebviewWindowBuilder::new(
                    app,
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .build()?;
            }

            if let Ok(db) = search_db_path(app.handle()) {
                let _ = init_db(&db);
            }
            if let Ok(wdb) = workspace_db_path(app.handle()) {
                let _ = init_workspace_db(&wdb);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<CloseFlushState>();
                    if state
                        .0
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                    {
                        api.prevent_close();
                        let _ = window.emit("folio://flush-before-close", ());
                        let win_clone = window.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(Duration::from_millis(450));
                            let _ = win_clone.destroy();
                        });
                    }
                }
                #[cfg(target_os = "windows")]
                if let tauri::WindowEvent::Focused(true) = event {
                    if let Some(wv_win) = window.app_handle().get_webview_window(window.label()) {
                        apply_webview_memory_level(&wv_win, false);
                    }
                }
                #[cfg(target_os = "windows")]
                if let tauri::WindowEvent::Resized(_) = event {
                    if let Some(wv_win) = window.app_handle().get_webview_window(window.label()) {
                        let minimized = wv_win.is_minimized().unwrap_or(false);
                        apply_webview_memory_level(&wv_win, minimized);
                    }
                }
            }
            let _ = (window, event);
        })
        .invoke_handler(tauri::generate_handler![
            read_sidecar,
            write_sidecar,
            delete_sidecar,
            index_document_pages,
            search_library_fts,
            delete_document_index,
            clear_search_index,
            take_launch_pdf_paths,
            read_launch_pdf_bytes,
            confirm_window_close,
            set_webview_memory_level,
            pdf_native_status,
            pdf_sandbox_status,
            pdf_native_doc_info,
            pdf_native_page_meta,
            pdf_native_render_rgba,
            pdf_native_text_spans,
            pdf_native_outline,
            pdf_native_extract_pages_range,
            pdf_native_index_search,
            pdf_native_evict,
            pdf_native_prune,
            get_ocr_model_catalog,
            inspect_ocr_model,
            delete_ocr_model,
            cancel_ocr_model_download,
            download_ocr_model,
            get_ocr_runtime_status,
            download_onnx_runtime,
            test_ocr_endpoint,
            recognize_formula_latex,
            recognize_page_text,
            save_ocr_page,
            load_ocr_page,
            list_ocr_page_nums,
            delete_doc_ocr,
            scan_pdf_security,
            epub_inspect_package,
            epub_read_entry,
            epub_evict_cache,
            epub_index_search,
            begin_pdf_ingest,
            append_pdf_ingest_chunk,
            finish_pdf_ingest,
            abort_pdf_ingest,
            ingest_launch_pdf_by_id,
            ingest_picked_uri,
            pick_and_ingest_desktop_pdfs,
            get_pdf_disk_info,
            read_pdf_range,
            delete_pdf_file,
            load_workspace_bootstrap,
            save_kv_setting,
            load_library_doc_sql,
            upsert_library_doc_sql,
            delete_library_doc_sql,
            load_sidecar_sql,
            save_sidecar_delta_sql,
            store_binary_asset,
            read_binary_asset,
            get_storage_stats,
            prune_redundant_pdf_copies
        ])
        .build(tauri::generate_context!())
        .expect("error while building Folio");

    app.run(|app_handle, event| {
        #[cfg(desktop)]
        if let tauri::RunEvent::Exit = event {
            if let Some(lock_state) = app_handle.try_state::<InstanceLockPathState>() {
                if let Ok(mut guard) = lock_state.0.lock() {
                    if let Some(path) = guard.take() {
                        let _ = fs::remove_file(path);
                    }
                }
            }
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let tauri::RunEvent::Opened { ref urls } = event {
            let new_paths: Vec<PathBuf> = urls
                .iter()
                .filter_map(|url| url.to_file_path().ok())
                .filter_map(|path| validate_local_pdf_path(&path))
                .collect();
            if !new_paths.is_empty() {
                let state = app_handle.state::<LaunchFilesState>();
                if enqueue_launch_paths(&state, new_paths) > 0 {
                    let _ = app_handle.emit("folio://launch-pdfs", ());
                }
            }
        }
        let _ = (app_handle, event);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn doc_hash_validation_blocks_traversal_and_reserved_names() {
        assert!(validate_doc_hash("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855").is_ok());
        assert!(validate_doc_hash("doc-sample_01").is_ok());

        for bad in [
            "",
            "../secret",
            "foo\\bar",
            "foo/bar",
            "abc\0def",
            "CON",
            "con",
            "NUL",
            "PRN",
            "AUX",
            "COM1",
            "lpt9",
            "a.b",
            &"x".repeat(129),
        ] {
            assert!(validate_doc_hash(bad).is_err(), "Expected rejection for {:?}", bad);
        }
    }

    #[test]
    fn unc_and_network_uris_are_rejected() {
        for bad in [
            "\\\\attacker-host\\share\\trap.pdf",
            "//attacker-host/share/trap.pdf",
            "\\\\?\\UNC\\attacker-host\\share\\trap.pdf",
            "\\\\.\\PhysicalDrive0\\trap.pdf",
        ] {
            assert!(
                is_unsafe_unc_or_network_path(Path::new(bad)),
                "Expected UNC/network rejection for {:?}",
                bad
            );
            assert!(validate_local_pdf_path(Path::new(bad)).is_none());
        }

        assert!(
            parse_launch_arg_to_pdf(&OsString::from("file://attacker/share/doc.pdf")).is_none()
        );
    }

    #[test]
    fn launch_args_filter_only_existing_non_empty_local_pdfs() {
        let dir = std::env::temp_dir().join(format!("folio_launch_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let pdf_path = dir.join("Sample Lecture.PDF");
        let empty_pdf = dir.join("Empty.pdf");
        let txt_path = dir.join("notes.txt");
        std::fs::write(&pdf_path, b"%PDF-1.4\n").unwrap();
        std::fs::write(&empty_pdf, b"").unwrap();
        std::fs::write(&txt_path, b"hello").unwrap();

        let args = vec![
            OsString::from("folio.exe"),
            OsString::from("--some-flag"),
            txt_path.as_os_str().to_os_string(),
            empty_pdf.as_os_str().to_os_string(),
            dir.join("missing.pdf").as_os_str().to_os_string(),
            pdf_path.as_os_str().to_os_string(),
        ];
        let found = collect_launch_pdfs_from_args(args);
        assert_eq!(found, vec![fs::canonicalize(&pdf_path).unwrap()]);

        let _ = std::fs::remove_file(&pdf_path);
        let _ = std::fs::remove_file(&empty_pdf);
        let _ = std::fs::remove_file(&txt_path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn launch_handle_allowlist_reads_once_and_rejects_arbitrary_or_oversized_files() {
        let dir = std::env::temp_dir().join(format!("folio_handle_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let pdf_path = dir.join("Allowed.pdf");
        std::fs::write(&pdf_path, b"%PDF-1.7\nhello").unwrap();

        let launch_state = LaunchFilesState(Mutex::new(Vec::new()));
        let approved_state = ApprovedLaunchPathsState(Mutex::new(HashMap::new()));
        assert_eq!(enqueue_launch_paths(&launch_state, vec![pdf_path.clone()]), 1);

        let refs = {
            let mut lg = launch_state.0.lock().unwrap();
            let mut ag = approved_state.0.lock().unwrap();
            drain_launches_into_approved(&mut lg, &mut ag)
        };
        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0].file_name, "Allowed.pdf");

        let resolved = {
            let mut ag = approved_state.0.lock().unwrap();
            take_approved_path(&refs[0].id, &mut ag).expect("first consume succeeds")
        };
        let bytes = read_bounded_local_pdf(&resolved, 1024).unwrap();
        assert!(bytes.starts_with(b"%PDF-1.7"));

        // Replaying consumed handle or passing forged/invalid handle must fail
        {
            let mut ag = approved_state.0.lock().unwrap();
            assert!(take_approved_path(&refs[0].id, &mut ag).is_err());
            assert!(take_approved_path("../secret.pdf", &mut ag).is_err());
        }

        // Size cap enforcement
        assert!(read_bounded_local_pdf(&resolved, 4).is_err());

        let _ = std::fs::remove_file(&pdf_path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn random_tokens_are_unique_and_constant_time_eq_checks_bytes() {
        let t1 = random_hex_token(32).unwrap();
        let t2 = random_hex_token(32).unwrap();
        assert_eq!(t1.len(), 64);
        assert_ne!(t1, t2);
        assert!(constant_time_eq(t1.as_bytes(), t1.as_bytes()));
        assert!(!constant_time_eq(t1.as_bytes(), t2.as_bytes()));
        assert!(!constant_time_eq(b"abc", b"abcd"));
    }

    #[cfg(desktop)]
    #[test]
    fn single_instance_forwarder_validates_token_and_transfers_pdfs() {
        let dir = std::env::temp_dir().join(format!("folio_inst_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let pdf_path = dir.join("Forwarded.pdf");
        std::fs::write(&pdf_path, b"%PDF-1.4\n").unwrap();
        let lock_path = dir.join("folio.instance.json");

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = random_hex_token(32).unwrap();
        std::fs::write(
            &lock_path,
            serde_json::to_string(&InstanceLockInfo {
                port,
                token: token.clone(),
            })
            .unwrap(),
        )
        .unwrap();

        let expected_token = token.clone();
        let server = std::thread::spawn(move || {
            use std::io::{BufRead, BufReader, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let parsed: ForwardLaunchMessage = serde_json::from_str(line.trim()).unwrap();
            assert!(constant_time_eq(parsed.token.as_bytes(), expected_token.as_bytes()));
            assert_eq!(parsed.paths.len(), 1);
            stream.write_all(b"OK\n").unwrap();
            stream.flush().unwrap();
            parsed.paths
        });

        let forwarded = try_forward_to_existing_instance(&lock_path, std::slice::from_ref(&pdf_path));
        assert!(forwarded);
        let received = server.join().unwrap();
        assert_eq!(received, vec![pdf_path.to_string_lossy().to_string()]);

        let _ = std::fs::remove_file(&lock_path);
        let _ = std::fs::remove_file(&pdf_path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn launch_validation_and_bounded_read_reject_symlinks() {
        let dir = std::env::temp_dir().join(format!("folio_sym_lib_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("Target.pdf");
        let link = dir.join("Link.pdf");
        std::fs::write(&target, b"%PDF-1.7\n").unwrap();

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
                let _ = std::fs::remove_dir_all(&dir);
                return;
            }
            panic!("Unexpected symlink creation error: {}", e);
        }

        assert!(validate_local_pdf_path(&link).is_none());
        let err = read_bounded_local_pdf(&link, 1024).unwrap_err();
        assert!(err.contains("Symlink"), "unexpected error: {}", err);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
