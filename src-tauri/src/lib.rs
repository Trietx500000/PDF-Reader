mod pdf_native;
mod search_index;

use pdf_native::{parse_pdfpage_uri, NativePdfRenderer, StubNativeRenderer};
use search_index::{clear_all, delete_doc, index_pages, init_db, search_fts, PageTextInput, SearchHit};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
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
        .setup(|app| {
            if let Ok(db) = search_db_path(app.handle()) {
                let _ = init_db(&db);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_sidecar,
            write_sidecar,
            delete_sidecar,
            index_document_pages,
            search_library_fts,
            delete_document_index,
            clear_search_index
        ])
        .run(tauri::generate_context!())
        .expect("error while running Folio");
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
}
