mod pdf_native;
mod search_index;

use pdf_native::{parse_pdfpage_uri, NativePdfRenderer, StubNativeRenderer};
use search_index::{clear_all, delete_doc, index_pages, init_db, search_fts, PageTextInput, SearchHit};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::fs;
#[cfg(desktop)]
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(desktop)]
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

struct LaunchFilesState(Mutex<Vec<PathBuf>>);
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
    path: String,
    file_name: String,
}

fn is_pdf_file_path(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("pdf"))
            .unwrap_or(false)
}

fn parse_launch_arg_to_pdf(arg: &OsString) -> Option<PathBuf> {
    let raw = arg.to_string_lossy();
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return None;
    }
    let path = if let Some(rest) = trimmed.strip_prefix("file://") {
        let normalized = rest.strip_prefix('/').unwrap_or(rest).replace("%20", " ");
        PathBuf::from(normalized)
    } else {
        PathBuf::from(trimmed)
    };
    if is_pdf_file_path(&path) {
        Some(path)
    } else {
        None
    }
}

fn collect_launch_pdfs_from_args<I>(args: I) -> Vec<PathBuf>
where
    I: IntoIterator<Item = OsString>,
{
    args.into_iter()
        .skip(1)
        .filter_map(|arg| parse_launch_arg_to_pdf(&arg))
        .collect()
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
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(_) => return,
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(_) => return,
    };
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let token = format!("{:x}-{:x}", nanos, std::process::id());

    if let Some(parent) = lock_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(lock_json) = serde_json::to_string(&InstanceLockInfo {
        port,
        token: token.clone(),
    }) {
        let _ = fs::write(&lock_path, lock_json);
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
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let mut reader = BufReader::new((&mut stream).take(65_536));
            let mut line = String::new();
            if reader.read_line(&mut line).is_err() {
                continue;
            }
            let msg: ForwardLaunchMessage = match serde_json::from_str(line.trim()) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if msg.token != token {
                continue;
            }

            let valid_paths: Vec<PathBuf> = msg
                .paths
                .into_iter()
                .map(PathBuf::from)
                .filter(|p| is_pdf_file_path(p))
                .collect();

            if !valid_paths.is_empty() {
                let state = app.state::<LaunchFilesState>();
                if let Ok(mut guard) = state.0.lock() {
                    guard.extend(valid_paths);
                };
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

fn search_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("search.db"))
}

#[tauri::command]
fn read_sidecar(app: AppHandle, doc_hash: String) -> Result<Option<String>, String> {
    let path = sidecar_path(&app, &doc_hash)?;
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    Ok(Some(content))
}

#[tauri::command]
fn write_sidecar(app: AppHandle, doc_hash: String, payload: String) -> Result<(), String> {
    let path = sidecar_path(&app, &doc_hash)?;
    fs::write(path, payload).map_err(|e| e.to_string())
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
) -> Result<(), String> {
    let db = search_db_path(&app)?;
    index_pages(&db, &doc_hash, &title, pages)
}

#[tauri::command]
fn search_library_fts(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SearchHit>, String> {
    let db = search_db_path(&app)?;
    search_fts(&db, &query, limit.unwrap_or(40))
}

#[tauri::command]
fn delete_document_index(app: AppHandle, doc_hash: String) -> Result<(), String> {
    let db = search_db_path(&app)?;
    delete_doc(&db, &doc_hash)
}

#[tauri::command]
fn clear_search_index(app: AppHandle) -> Result<(), String> {
    let db = search_db_path(&app)?;
    clear_all(&db)
}

#[tauri::command]
fn take_launch_pdf_paths(state: tauri::State<'_, LaunchFilesState>) -> Vec<LaunchPdfRef> {
    let mut guard = match state.0.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    let paths: Vec<PathBuf> = guard.drain(..).collect();
    paths
        .into_iter()
        .map(|p| {
            let file_name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("Document.pdf")
                .to_string();
            LaunchPdfRef {
                path: p.to_string_lossy().to_string(),
                file_name,
            }
        })
        .collect()
}

#[tauri::command]
async fn read_pdf_file_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let p = PathBuf::from(&path);
        if !is_pdf_file_path(&p) {
            return Err("Target path is not a readable PDF file".to_string());
        }
        fs::read(&p).map_err(|e| format!("Failed to read PDF file: {}", e))
    })
    .await
    .map_err(|e| format!("Failed to join PDF reader task: {}", e))??;

    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
fn confirm_window_close(window: tauri::WebviewWindow) {
    let _ = window.destroy();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_launch_pdfs = collect_launch_pdfs_from_args(std::env::args_os());

    let builder = tauri::Builder::default()
        .manage(LaunchFilesState(Mutex::new(initial_launch_pdfs.clone())))
        .manage(CloseFlushState(AtomicBool::new(false)));

    #[cfg(desktop)]
    let builder = builder.manage(InstanceLockPathState(Mutex::new(None)));

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_os::init())
        .register_uri_scheme_protocol("pdfpage", |_ctx, request| {
            let path = request.uri().path();
            let renderer = StubNativeRenderer;
            if let Some(parsed) = parse_pdfpage_uri(path) {
                match renderer.render_page_rgba(&parsed.doc_hash, parsed.page_num, 1200) {
                    Ok(bytes) => tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", "application/octet-stream")
                        .header("Access-Control-Allow-Origin", "*")
                        .body(bytes)
                        .unwrap(),
                    Err(msg) => tauri::http::Response::builder()
                        .status(404)
                        .header("Content-Type", "text/plain")
                        .header("Access-Control-Allow-Origin", "*")
                        .body(msg.into_bytes())
                        .unwrap(),
                }
            } else {
                tauri::http::Response::builder()
                    .status(400)
                    .header("Content-Type", "text/plain")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(b"Invalid pdfpage URI".to_vec())
                    .unwrap()
            }
        })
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
                tauri::WebviewWindowBuilder::new(
                    app,
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .title("Folio")
                .inner_size(1360.0, 860.0)
                .min_inner_size(360.0, 640.0)
                .decorations(false)
                .resizable(true)
                .fullscreen(false)
                .build()?;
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
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                let _ = webview.eval(
                    r#"
                    (function () {
                      try {
                        if (!('serviceWorker' in navigator)) return;
                        navigator.serviceWorker.getRegistrations().then(function (regs) {
                          if (!regs || regs.length === 0) return;
                          Promise.all(regs.map(function (r) { return r.unregister(); })).then(function () {
                            if (typeof caches !== 'undefined') {
                              return caches.keys().then(function (keys) {
                                return Promise.all(keys.map(function (k) { return caches.delete(k); }));
                              });
                            }
                          }).finally(function () {
                            try {
                              if (!sessionStorage.getItem('folio_sw_uninstalled')) {
                                sessionStorage.setItem('folio_sw_uninstalled', '1');
                                window.location.reload();
                              }
                            } catch (e) {}
                          });
                        });
                      } catch (e) {}
                    })();
                    "#,
                );
            }
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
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
            read_pdf_file_bytes,
            confirm_window_close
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
        if let tauri::RunEvent::Opened { urls } = event {
            let mut new_paths: Vec<PathBuf> = Vec::new();
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    if is_pdf_file_path(&path) {
                        new_paths.push(path);
                    }
                }
            }
            if !new_paths.is_empty() {
                let state = app_handle.state::<LaunchFilesState>();
                if let Ok(mut guard) = state.0.lock() {
                    guard.extend(new_paths);
                };
                let _ = app_handle.emit("folio://launch-pdfs", ());
            }
        }
        let _ = (app_handle, event);
    });
}

#[cfg(test)]
mod tests {
    use super::validate_doc_hash;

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
    fn launch_args_filter_only_existing_pdf_files() {
        let dir = std::env::temp_dir().join(format!("folio_launch_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let pdf_path = dir.join("Sample Lecture.PDF");
        let txt_path = dir.join("notes.txt");
        std::fs::write(&pdf_path, b"%PDF-1.4\n").unwrap();
        std::fs::write(&txt_path, b"hello").unwrap();

        let args = vec![
            std::ffi::OsString::from("folio.exe"),
            std::ffi::OsString::from("--some-flag"),
            txt_path.as_os_str().to_os_string(),
            dir.join("missing.pdf").as_os_str().to_os_string(),
            pdf_path.as_os_str().to_os_string(),
        ];
        let found = super::collect_launch_pdfs_from_args(args);
        assert_eq!(found, vec![pdf_path.clone()]);

        let _ = std::fs::remove_file(&pdf_path);
        let _ = std::fs::remove_file(&txt_path);
        let _ = std::fs::remove_dir(&dir);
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
        let token = "secret-token-123".to_string();
        std::fs::write(
            &lock_path,
            serde_json::to_string(&super::InstanceLockInfo {
                port,
                token: token.clone(),
            })
            .unwrap(),
        )
        .unwrap();

        let server = std::thread::spawn(move || {
            use std::io::{BufRead, BufReader, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let parsed: super::ForwardLaunchMessage = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(parsed.token, token);
            assert_eq!(parsed.paths.len(), 1);
            stream.write_all(b"OK\n").unwrap();
            stream.flush().unwrap();
            parsed.paths
        });

        let forwarded = super::try_forward_to_existing_instance(&lock_path, &[pdf_path.clone()]);
        assert!(forwarded);
        let received = server.join().unwrap();
        assert_eq!(received, vec![pdf_path.to_string_lossy().to_string()]);

        let _ = std::fs::remove_file(&lock_path);
        let _ = std::fs::remove_file(&pdf_path);
        let _ = std::fs::remove_dir(&dir);
    }
}
