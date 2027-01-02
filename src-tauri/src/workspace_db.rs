use crate::{is_unsafe_unc_or_network_path, random_hex_token, validate_doc_hash};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

static INIT_GUARD: Mutex<()> = Mutex::new(());
static INITIALIZED_DBS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
static CONN_CACHE: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<Connection>>>>> = OnceLock::new();
const MAX_CACHED_CONNS: usize = 8;
const MAX_ASSET_BYTES: usize = 24 * 1024 * 1024;
const MAX_SIDECAR_HEADER_BYTES: usize = 8 * 1024 * 1024;
const MAX_SIDECAR_DELTA_PAGES: usize = 2_000;
const MAX_SIDECAR_DELTA_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_OCR_SPANS_JSON_BYTES: usize = 4 * 1024 * 1024;
const MAX_OCR_PLAIN_TEXT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlPageAnnotation {
    pub page_id: String,
    pub page_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlSidecarPayload {
    pub header_json: String,
    pub pages: Vec<SqlPageAnnotation>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBootstrap {
    pub preferences_json: Option<String>,
    pub collections_json: Option<String>,
    pub library_docs_json: Vec<String>,
    pub migration_done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageBreakdown {
    pub data_dir: String,
    pub managed_pdfs_bytes: u64,
    pub managed_pdfs_count: usize,
    pub linked_pdfs_count: usize,
    pub notes_and_assets_bytes: u64,
    pub search_db_bytes: u64,
    pub ocr_models_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneResult {
    pub freed_bytes: u64,
    pub removed_files: usize,
}

pub(crate) fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let ext = format!("tmp-{}", random_hex_token(8)?);
    let tmp = target.with_extension(ext);
    {
        let mut f = File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_data().map_err(|e| e.to_string())?;
    }
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(err.to_string());
    }
    Ok(())
}

pub(crate) fn workspace_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("workspace.db"))
}

fn assets_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("assets");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn initialized_dbs() -> &'static Mutex<HashSet<PathBuf>> {
    INITIALIZED_DBS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn conn_cache() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<Connection>>>> {
    CONN_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn db_file_ready(db_path: &Path) -> bool {
    fs::metadata(db_path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

fn canonical_cache_key(db_path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(db_path) {
        return canon;
    }
    if let (Some(parent), Some(name)) = (db_path.parent(), db_path.file_name())
        && let Ok(canon_parent) = fs::canonicalize(parent) {
            return canon_parent.join(name);
        }
    db_path.to_path_buf()
}

fn open_conn(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(Duration::from_millis(10_000))
        .map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;")
        .map_err(|e| e.to_string())?;
    conn.set_prepared_statement_cache_capacity(32);
    Ok(conn)
}

pub fn init_workspace_db(db_path: &Path) -> Result<(), String> {
    if db_file_ready(db_path) {
        let cache = initialized_dbs().lock().unwrap_or_else(|e| e.into_inner());
        if cache.contains(db_path) {
            return Ok(());
        }
    }
    let _guard = INIT_GUARD.lock().unwrap_or_else(|e| e.into_inner());
    if db_file_ready(db_path) {
        let cache = initialized_dbs().lock().unwrap_or_else(|e| e.into_inner());
        if cache.contains(db_path) {
            return Ok(());
        }
    } else {
        let mut cache = initialized_dbs().lock().unwrap_or_else(|e| e.into_inner());
        cache.remove(db_path);
        let key = canonical_cache_key(db_path);
        cache.remove(&key);
        let mut conns = conn_cache().lock().unwrap_or_else(|e| e.into_inner());
        conns.remove(&key);
        conns.remove(db_path);
    }
    let conn = open_conn(db_path)?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE IF NOT EXISTS kv_settings (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS library_docs (
            doc_hash TEXT PRIMARY KEY,
            meta_json TEXT NOT NULL,
            last_opened_at INTEGER NOT NULL,
            sort_order REAL
         );
         CREATE TABLE IF NOT EXISTS pdf_links (
            doc_hash TEXT PRIMARY KEY,
            source_path TEXT NOT NULL,
            file_size INTEGER NOT NULL,
            mtime_ms INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS doc_view_state (
            doc_hash TEXT PRIMARY KEY,
            header_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS doc_page_annotations (
            doc_hash TEXT NOT NULL,
            page_id TEXT NOT NULL,
            page_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (doc_hash, page_id)
         );
         CREATE TABLE IF NOT EXISTS doc_ocr_pages (
            doc_hash TEXT NOT NULL,
            page_num INTEGER NOT NULL,
            spans_json TEXT NOT NULL,
            plain_text TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (doc_hash, page_num)
         );",
    )
    .map_err(|e| e.to_string())?;
    let mut cache = initialized_dbs().lock().unwrap_or_else(|e| e.into_inner());
    cache.insert(db_path.to_path_buf());
    Ok(())
}

fn with_workspace_conn<T, F>(db_path: &Path, use_cache: bool, f: F) -> Result<T, String>
where
    F: FnOnce(&mut Connection) -> Result<T, String>,
{
    init_workspace_db(db_path)?;
    if !use_cache {
        let mut conn = open_conn(db_path)?;
        return f(&mut conn);
    }

    let key = canonical_cache_key(db_path);
    let conn_arc = {
        let mut cache = conn_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = cache.get(&key) {
            Arc::clone(existing)
        } else {
            if cache.len() >= MAX_CACHED_CONNS
                && let Some(evict_key) = cache.keys().next().cloned() {
                    cache.remove(&evict_key);
                }
            let conn = open_conn(db_path)?;
            let arc = Arc::new(Mutex::new(conn));
            cache.insert(key, Arc::clone(&arc));
            arc
        }
    };
    let mut conn = conn_arc.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut conn)
}

/// Scoped persistent WAL connection for batched workspace DB operations without retaining global handles.
pub struct WorkspaceDbConn {
    conn: Connection,
}

impl WorkspaceDbConn {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        init_workspace_db(db_path)?;
        Ok(Self {
            conn: open_conn(db_path)?,
        })
    }

    pub fn load_bootstrap(&mut self) -> Result<WorkspaceBootstrap, String> {
        load_bootstrap_on_conn(&mut self.conn)
    }

    pub fn save_kv(&mut self, key: &str, value_json: &str) -> Result<(), String> {
        save_kv_on_conn(&mut self.conn, key, value_json)
    }

    pub fn load_library_doc(&mut self, doc_hash: &str) -> Result<Option<String>, String> {
        load_library_doc_on_conn(&mut self.conn, doc_hash)
    }

    pub fn upsert_library_doc(
        &mut self,
        doc_hash: &str,
        meta_json: &str,
        last_opened_at: i64,
        sort_order: Option<f64>,
    ) -> Result<(), String> {
        upsert_library_doc_on_conn(&mut self.conn, doc_hash, meta_json, last_opened_at, sort_order)
    }

    pub fn delete_library_doc(&mut self, doc_hash: &str) -> Result<(), String> {
        delete_library_doc_on_conn(&mut self.conn, doc_hash)
    }

    pub fn load_sidecar(&mut self, doc_hash: &str) -> Result<Option<SqlSidecarPayload>, String> {
        load_sidecar_on_conn(&mut self.conn, doc_hash)
    }

    pub fn save_sidecar_delta(
        &mut self,
        doc_hash: &str,
        header_json: &str,
        upserted_pages: &[SqlPageAnnotation],
        deleted_page_ids: &[String],
        updated_at: i64,
    ) -> Result<(), String> {
        save_sidecar_delta_on_conn(
            &mut self.conn,
            doc_hash,
            header_json,
            upserted_pages,
            deleted_page_ids,
            updated_at,
        )
    }
}

fn validate_kv_key(key: &str) -> Result<(), String> {
    if key.is_empty()
        || key.len() > 64
        || !key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        return Err("Invalid workspace setting key".to_string());
    }
    Ok(())
}

fn validate_asset_id(asset_id: &str) -> Result<(), String> {
    let Some((hash, ext)) = asset_id.split_once('.') else {
        return Err("Invalid asset identifier".to_string());
    };
    if hash.len() != 64 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid asset digest".to_string());
    }
    if !matches!(ext, "png" | "jpg" | "webp" | "bin") {
        return Err("Unsupported asset extension".to_string());
    }
    Ok(())
}

fn load_bootstrap_on_conn(conn: &mut Connection) -> Result<WorkspaceBootstrap, String> {
    let preferences_json: Option<String> = conn
        .prepare_cached("SELECT value_json FROM kv_settings WHERE key = 'user_prefs'")
        .map_err(|e| e.to_string())?
        .query_row([], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;

    let collections_json: Option<String> = conn
        .prepare_cached("SELECT value_json FROM kv_settings WHERE key = 'user_collections'")
        .map_err(|e| e.to_string())?
        .query_row([], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;

    let migration_done: bool = conn
        .prepare_cached("SELECT 1 FROM kv_settings WHERE key = 'migration_v2_done'")
        .map_err(|e| e.to_string())?
        .query_row([], |_| Ok(true))
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or(false);

    let mut stmt = conn
        .prepare_cached(
            "SELECT meta_json FROM library_docs
             ORDER BY CASE WHEN sort_order IS NOT NULL THEN 0 ELSE 1 END,
                      sort_order ASC,
                      last_opened_at DESC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut docs = Vec::new();
    for json in rows.flatten() {
        docs.push(json);
    }

    Ok(WorkspaceBootstrap {
        preferences_json,
        collections_json,
        library_docs_json: docs,
        migration_done,
    })
}

pub fn load_bootstrap_in(db_path: &Path) -> Result<WorkspaceBootstrap, String> {
    with_workspace_conn(db_path, false, load_bootstrap_on_conn)
}

fn save_kv_on_conn(conn: &mut Connection, key: &str, value_json: &str) -> Result<(), String> {
    validate_kv_key(key)?;
    let mut stmt = conn
        .prepare_cached(
            "INSERT INTO kv_settings (key, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        )
        .map_err(|e| e.to_string())?;
    stmt.execute(params![key, value_json, now_ms()])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn save_kv_in(db_path: &Path, key: &str, value_json: &str) -> Result<(), String> {
    with_workspace_conn(db_path, false, |conn| save_kv_on_conn(conn, key, value_json))
}

fn load_library_doc_on_conn(conn: &mut Connection, doc_hash: &str) -> Result<Option<String>, String> {
    validate_doc_hash(doc_hash)?;
    let mut stmt = conn
        .prepare_cached("SELECT meta_json FROM library_docs WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?;
    stmt.query_row(params![doc_hash], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())
}

pub fn load_library_doc_in(db_path: &Path, doc_hash: &str) -> Result<Option<String>, String> {
    validate_doc_hash(doc_hash)?;
    with_workspace_conn(db_path, false, |conn| {
        load_library_doc_on_conn(conn, doc_hash)
    })
}

fn upsert_library_doc_on_conn(
    conn: &mut Connection,
    doc_hash: &str,
    meta_json: &str,
    last_opened_at: i64,
    sort_order: Option<f64>,
) -> Result<(), String> {
    validate_doc_hash(doc_hash)?;
    let mut stmt = conn
        .prepare_cached(
            "INSERT INTO library_docs (doc_hash, meta_json, last_opened_at, sort_order)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(doc_hash) DO UPDATE SET
                meta_json = excluded.meta_json,
                last_opened_at = excluded.last_opened_at,
                sort_order = excluded.sort_order",
        )
        .map_err(|e| e.to_string())?;
    stmt.execute(params![doc_hash, meta_json, last_opened_at, sort_order])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn upsert_library_doc_in(
    db_path: &Path,
    doc_hash: &str,
    meta_json: &str,
    last_opened_at: i64,
    sort_order: Option<f64>,
) -> Result<(), String> {
    with_workspace_conn(db_path, false, |conn| {
        upsert_library_doc_on_conn(conn, doc_hash, meta_json, last_opened_at, sort_order)
    })
}

fn delete_library_doc_on_conn(conn: &mut Connection, doc_hash: &str) -> Result<(), String> {
    validate_doc_hash(doc_hash)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    tx.prepare_cached("DELETE FROM library_docs WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?
        .execute(params![doc_hash])
        .map_err(|e| e.to_string())?;
    tx.prepare_cached("DELETE FROM pdf_links WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?
        .execute(params![doc_hash])
        .map_err(|e| e.to_string())?;
    tx.prepare_cached("DELETE FROM doc_view_state WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?
        .execute(params![doc_hash])
        .map_err(|e| e.to_string())?;
    tx.prepare_cached("DELETE FROM doc_page_annotations WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?
        .execute(params![doc_hash])
        .map_err(|e| e.to_string())?;
    tx.prepare_cached("DELETE FROM doc_ocr_pages WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?
        .execute(params![doc_hash])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_library_doc_in(db_path: &Path, doc_hash: &str) -> Result<(), String> {
    with_workspace_conn(db_path, false, |conn| {
        delete_library_doc_on_conn(conn, doc_hash)
    })
}

fn load_sidecar_on_conn(
    conn: &mut Connection,
    doc_hash: &str,
) -> Result<Option<SqlSidecarPayload>, String> {
    validate_doc_hash(doc_hash)?;
    let view: Option<(String, i64)> = conn
        .prepare_cached("SELECT header_json, updated_at FROM doc_view_state WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?
        .query_row(params![doc_hash], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((header_json, updated_at)) = view else {
        return Ok(None);
    };

    let mut stmt = conn
        .prepare_cached("SELECT page_id, page_json FROM doc_page_annotations WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![doc_hash], |r| {
            Ok(SqlPageAnnotation {
                page_id: r.get(0)?,
                page_json: r.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut pages = Vec::new();
    for p in rows.flatten() {
        pages.push(p);
    }

    Ok(Some(SqlSidecarPayload {
        header_json,
        pages,
        updated_at,
    }))
}

pub fn load_sidecar_in(db_path: &Path, doc_hash: &str) -> Result<Option<SqlSidecarPayload>, String> {
    with_workspace_conn(db_path, false, |conn| load_sidecar_on_conn(conn, doc_hash))
}

fn save_sidecar_delta_on_conn(
    conn: &mut Connection,
    doc_hash: &str,
    header_json: &str,
    upserted_pages: &[SqlPageAnnotation],
    deleted_page_ids: &[String],
    updated_at: i64,
) -> Result<(), String> {
    validate_doc_hash(doc_hash)?;
    if header_json.len() > MAX_SIDECAR_HEADER_BYTES {
        return Err("Sidecar header exceeds maximum allowed size".to_string());
    }
    if upserted_pages.len() > MAX_SIDECAR_DELTA_PAGES
        || deleted_page_ids.len() > MAX_SIDECAR_DELTA_PAGES
    {
        return Err("Sidecar delta page count exceeds safety limit".to_string());
    }
    let total_page_bytes: usize = upserted_pages.iter().map(|p| p.page_json.len()).sum();
    if total_page_bytes > MAX_SIDECAR_DELTA_TOTAL_BYTES {
        return Err("Sidecar delta payload exceeds maximum allowed size".to_string());
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;

    tx.prepare_cached(
        "INSERT INTO doc_view_state (doc_hash, header_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(doc_hash) DO UPDATE SET
            header_json = excluded.header_json,
            updated_at = excluded.updated_at",
    )
    .map_err(|e| e.to_string())?
    .execute(params![doc_hash, header_json, updated_at])
    .map_err(|e| e.to_string())?;

    if !deleted_page_ids.is_empty() {
        let mut del = tx
            .prepare_cached(
                "DELETE FROM doc_page_annotations WHERE doc_hash = ?1 AND page_id = ?2",
            )
            .map_err(|e| e.to_string())?;
        for pid in deleted_page_ids {
            del.execute(params![doc_hash, pid])
                .map_err(|e| e.to_string())?;
        }
    }

    if !upserted_pages.is_empty() {
        let mut ins = tx
            .prepare_cached(
                "INSERT INTO doc_page_annotations (doc_hash, page_id, page_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(doc_hash, page_id) DO UPDATE SET
                    page_json = excluded.page_json,
                    updated_at = excluded.updated_at",
            )
            .map_err(|e| e.to_string())?;
        for page in upserted_pages {
            ins.execute(params![doc_hash, page.page_id, page.page_json, updated_at])
                .map_err(|e| e.to_string())?;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn save_sidecar_delta_in(
    db_path: &Path,
    doc_hash: &str,
    header_json: &str,
    upserted_pages: &[SqlPageAnnotation],
    deleted_page_ids: &[String],
    updated_at: i64,
) -> Result<(), String> {
    with_workspace_conn(db_path, false, |conn| {
        save_sidecar_delta_on_conn(
            conn,
            doc_hash,
            header_json,
            upserted_pages,
            deleted_page_ids,
            updated_at,
        )
    })
}

fn register_pdf_link_on_conn(
    conn: &mut Connection,
    doc_hash: &str,
    source_path: &Path,
    file_size: u64,
    mtime_ms: i64,
) -> Result<(), String> {
    validate_doc_hash(doc_hash)?;
    if is_unsafe_unc_or_network_path(source_path) {
        return Err("Network/UNC paths cannot be linked".to_string());
    }
    let mut stmt = conn
        .prepare_cached(
            "INSERT INTO pdf_links (doc_hash, source_path, file_size, mtime_ms)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(doc_hash) DO UPDATE SET
                source_path = excluded.source_path,
                file_size = excluded.file_size,
                mtime_ms = excluded.mtime_ms",
        )
        .map_err(|e| e.to_string())?;
    stmt.execute(params![
        doc_hash,
        source_path.to_string_lossy().as_ref(),
        file_size as i64,
        mtime_ms
    ])
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn register_pdf_link_in(
    db_path: &Path,
    doc_hash: &str,
    source_path: &Path,
    file_size: u64,
    mtime_ms: i64,
) -> Result<(), String> {
    with_workspace_conn(db_path, false, |conn| {
        register_pdf_link_on_conn(conn, doc_hash, source_path, file_size, mtime_ms)
    })
}

pub(crate) fn register_pdf_link_cached(
    db_path: &Path,
    doc_hash: &str,
    source_path: &Path,
    file_size: u64,
    mtime_ms: i64,
) -> Result<(), String> {
    with_workspace_conn(db_path, true, |conn| {
        register_pdf_link_on_conn(conn, doc_hash, source_path, file_size, mtime_ms)
    })
}

#[cfg(any(desktop, test))]
pub(crate) fn register_pdf_links_batch(
    db_path: &Path,
    links: &[(&str, &Path, u64, i64)],
    use_cache: bool,
) -> Result<(), String> {
    if links.is_empty() {
        return Ok(());
    }
    for (doc_hash, source_path, _, _) in links {
        validate_doc_hash(doc_hash)?;
        if is_unsafe_unc_or_network_path(source_path) {
            return Err("Network/UNC paths cannot be linked".to_string());
        }
    }
    with_workspace_conn(db_path, use_cache, |conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare_cached(
                    "INSERT INTO pdf_links (doc_hash, source_path, file_size, mtime_ms)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(doc_hash) DO UPDATE SET
                        source_path = excluded.source_path,
                        file_size = excluded.file_size,
                        mtime_ms = excluded.mtime_ms",
                )
                .map_err(|e| e.to_string())?;
            for &(doc_hash, source_path, file_size, mtime_ms) in links {
                stmt.execute(params![
                    doc_hash,
                    source_path.to_string_lossy().as_ref(),
                    file_size as i64,
                    mtime_ms
                ])
                .map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    })
}

fn resolve_linked_pdf_on_conn(
    conn: &mut Connection,
    doc_hash: &str,
) -> Result<Option<(PathBuf, u64)>, String> {
    validate_doc_hash(doc_hash)?;
    let row: Option<(String, i64, i64)> = conn
        .prepare_cached("SELECT source_path, file_size, mtime_ms FROM pdf_links WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?
        .query_row(params![doc_hash], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((raw_path, expected_size, expected_mtime)) = row else {
        return Ok(None);
    };
    let path = PathBuf::from(&raw_path);
    if is_unsafe_unc_or_network_path(&path) {
        return Ok(None);
    }
    let Ok(sym_meta) = fs::symlink_metadata(&path) else {
        return Ok(None);
    };
    if sym_meta.file_type().is_symlink() {
        return Ok(None);
    }
    // Re-canonicalize at open time so post-import symlink/junction swaps to UNC/network shares are rejected
    let Ok(canonical) = fs::canonicalize(&path) else {
        return Ok(None);
    };
    if is_unsafe_unc_or_network_path(&canonical) {
        return Ok(None);
    }
    let Ok(meta) = fs::metadata(&canonical) else {
        return Ok(None);
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() != expected_size.max(0) as u64 {
        return Ok(None);
    }
    if expected_mtime > 1_000_000_000_000 {
        let actual_mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if (actual_mtime - expected_mtime).abs() > 2_000 {
            return Ok(None);
        }
    }
    // Verify %PDF- header (within first 1 KB) or EPUB ZIP magic (PK\x03\x04) so swapped files are rejected
    let Ok(mut f) = fs::File::open(&canonical) else {
        return Ok(None);
    };
    let mut probe = [0u8; 1024];
    let n = std::io::Read::read(&mut f, &mut probe).unwrap_or(0);
    let is_pdf = n >= 5 && probe[..n].windows(5).any(|w| w == b"%PDF-");
    let is_zip_epub = n >= 4 && probe[..n].starts_with(b"PK\x03\x04");
    if !is_pdf && !is_zip_epub {
        return Ok(None);
    }
    Ok(Some((canonical, meta.len())))
}

pub fn resolve_linked_pdf_in(db_path: &Path, doc_hash: &str) -> Result<Option<(PathBuf, u64)>, String> {
    with_workspace_conn(db_path, false, |conn| {
        resolve_linked_pdf_on_conn(conn, doc_hash)
    })
}

pub(crate) fn resolve_linked_pdf_cached(
    db_path: &Path,
    doc_hash: &str,
) -> Result<Option<(PathBuf, u64)>, String> {
    with_workspace_conn(db_path, true, |conn| {
        resolve_linked_pdf_on_conn(conn, doc_hash)
    })
}

pub fn store_binary_asset_in(dir: &Path, bytes: &[u8], ext: &str) -> Result<String, String> {
    if bytes.is_empty() || bytes.len() > MAX_ASSET_BYTES {
        return Err("Asset size out of bounds".to_string());
    }
    let safe_ext = match ext {
        "png" | "jpg" | "webp" => ext,
        _ => "bin",
    };
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    let asset_id = format!("{}.{}", hex, safe_ext);
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let target = dir.join(&asset_id);
    if !target.exists() {
        write_bytes_atomic(&target, bytes)?;
    }
    Ok(asset_id)
}

fn dir_size_and_count(root: &Path) -> (u64, usize) {
    let mut total_bytes = 0u64;
    let mut count = 0usize;
    let Ok(entries) = fs::read_dir(root) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_dir() {
                let (sub_b, sub_c) = dir_size_and_count(&path);
                total_bytes = total_bytes.saturating_add(sub_b);
                count = count.saturating_add(sub_c);
            } else if meta.is_file() {
                total_bytes = total_bytes.saturating_add(meta.len());
                count = count.saturating_add(1);
            }
        }
    }
    (total_bytes, count)
}

fn compute_storage_stats_impl(app_dir: &Path, use_cache: bool) -> Result<StorageBreakdown, String> {
    let db_path = app_dir.join("workspace.db");
    init_workspace_db(&db_path)?;

    let (managed_pdfs_bytes, managed_pdfs_count) = dir_size_and_count(&app_dir.join("pdfs"));
    let (assets_bytes, _) = dir_size_and_count(&app_dir.join("assets"));
    let (sidecars_bytes, _) = dir_size_and_count(&app_dir.join("sidecars"));
    let (ocr_models_bytes, _) = dir_size_and_count(&app_dir.join("models"));

    let file_len = |p: PathBuf| fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    let workspace_db_bytes = file_len(app_dir.join("workspace.db"))
        .saturating_add(file_len(app_dir.join("workspace.db-wal")));
    let search_db_bytes = file_len(app_dir.join("search.db"))
        .saturating_add(file_len(app_dir.join("search.db-wal")));

    let linked_pdfs_count = with_workspace_conn(&db_path, use_cache, |conn| {
        Ok(conn
            .prepare_cached("SELECT COUNT(*) FROM pdf_links")
            .map_err(|e| e.to_string())?
            .query_row([], |r| r.get::<_, i64>(0))
            .unwrap_or(0)
            .max(0) as usize)
    })?;

    Ok(StorageBreakdown {
        data_dir: app_dir.to_string_lossy().into_owned(),
        managed_pdfs_bytes,
        managed_pdfs_count,
        linked_pdfs_count,
        notes_and_assets_bytes: workspace_db_bytes
            .saturating_add(assets_bytes)
            .saturating_add(sidecars_bytes),
        search_db_bytes,
        ocr_models_bytes,
    })
}

pub fn compute_storage_stats_in(app_dir: &Path) -> Result<StorageBreakdown, String> {
    compute_storage_stats_impl(app_dir, false)
}

fn prune_redundant_pdfs_impl(app_dir: &Path, use_cache: bool) -> Result<PruneResult, String> {
    let db_path = app_dir.join("workspace.db");
    init_workspace_db(&db_path)?;
    let pdfs_dir = app_dir.join("pdfs");
    let Ok(entries) = fs::read_dir(&pdfs_dir) else {
        return Ok(PruneResult {
            freed_bytes: 0,
            removed_files: 0,
        });
    };

    let mut freed = 0u64;
    let mut removed = 0usize;

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".ingest-") && name.ends_with(".tmp") {
            let len = meta.len();
            if fs::remove_file(&path).is_ok() {
                freed = freed.saturating_add(len);
                removed += 1;
            }
            continue;
        }
        let Some(doc_hash) = name.strip_suffix(".pdf") else {
            continue;
        };
        if validate_doc_hash(doc_hash).is_err() {
            continue;
        }

        let (in_library, has_valid_link) = with_workspace_conn(&db_path, use_cache, |conn| {
            let in_lib = conn
                .prepare_cached("SELECT 1 FROM library_docs WHERE doc_hash = ?1")
                .map_err(|e| e.to_string())?
                .query_row(params![doc_hash], |_| Ok(true))
                .optional()
                .unwrap_or(None)
                .unwrap_or(false);
            let linked = resolve_linked_pdf_on_conn(conn, doc_hash)?.is_some();
            Ok((in_lib, linked))
        })?;

        if !in_library || has_valid_link {
            crate::epub_native::evict_epub_archive_cache(doc_hash);
            let len = meta.len();
            if fs::remove_file(&path).is_ok() {
                freed = freed.saturating_add(len);
                removed += 1;
            }
        }
    }

    Ok(PruneResult {
        freed_bytes: freed,
        removed_files: removed,
    })
}

pub fn prune_redundant_pdfs_in(app_dir: &Path) -> Result<PruneResult, String> {
    prune_redundant_pdfs_impl(app_dir, false)
}

#[tauri::command]
pub async fn load_workspace_bootstrap(app: AppHandle) -> Result<WorkspaceBootstrap, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<WorkspaceBootstrap, String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, load_bootstrap_on_conn)
    })
    .await
    .map_err(|e| format!("Workspace bootstrap task failed: {}", e))?
}

#[tauri::command]
pub async fn save_kv_setting(
    app: AppHandle,
    key: String,
    value_json: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| save_kv_on_conn(conn, &key, &value_json))
    })
    .await
    .map_err(|e| format!("Save setting task failed: {}", e))?
}

#[tauri::command]
pub async fn load_library_doc_sql(
    app: AppHandle,
    doc_hash: String,
) -> Result<Option<String>, String> {
    validate_doc_hash(&doc_hash)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| load_library_doc_on_conn(conn, &doc_hash))
    })
    .await
    .map_err(|e| format!("Load document task failed: {}", e))?
}

#[tauri::command]
pub async fn upsert_library_doc_sql(
    app: AppHandle,
    doc_hash: String,
    meta_json: String,
    last_opened_at: i64,
    sort_order: Option<f64>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| {
            upsert_library_doc_on_conn(conn, &doc_hash, &meta_json, last_opened_at, sort_order)
        })
    })
    .await
    .map_err(|e| format!("Upsert document task failed: {}", e))?
}

#[tauri::command]
pub async fn delete_library_doc_sql(app: AppHandle, doc_hash: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        crate::epub_native::evict_epub_archive_cache(&doc_hash);
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| delete_library_doc_on_conn(conn, &doc_hash))
    })
    .await
    .map_err(|e| format!("Delete document task failed: {}", e))?
}

#[tauri::command]
pub async fn load_sidecar_sql(
    app: AppHandle,
    doc_hash: String,
) -> Result<Option<SqlSidecarPayload>, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<SqlSidecarPayload>, String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| load_sidecar_on_conn(conn, &doc_hash))
    })
    .await
    .map_err(|e| format!("Load sidecar task failed: {}", e))?
}

#[tauri::command]
pub async fn save_sidecar_delta_sql(
    app: AppHandle,
    doc_hash: String,
    header_json: String,
    upserted_pages: Vec<SqlPageAnnotation>,
    deleted_page_ids: Vec<String>,
    updated_at: i64,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| {
            save_sidecar_delta_on_conn(
                conn,
                &doc_hash,
                &header_json,
                &upserted_pages,
                &deleted_page_ids,
                updated_at,
            )
        })
    })
    .await
    .map_err(|e| format!("Save sidecar task failed: {}", e))?
}

#[tauri::command]
pub fn store_binary_asset(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let ext = request
        .headers()
        .get("x-asset-ext")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("png");
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected raw binary asset payload".to_string());
    };
    if bytes.is_empty() || bytes.len() > MAX_ASSET_BYTES {
        return Err("Asset size out of bounds".to_string());
    }
    let dir = assets_dir(&app)?;
    store_binary_asset_in(&dir, bytes, ext)
}

#[tauri::command]
pub async fn read_binary_asset(
    app: AppHandle,
    asset_id: String,
) -> Result<tauri::ipc::Response, String> {
    validate_asset_id(&asset_id)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let dir = assets_dir(&app)?;
        let path = dir.join(&asset_id);
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("Failed inspecting asset: {}", e))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("Asset path must be a regular file".to_string());
        }
        if meta.len() > MAX_ASSET_BYTES as u64 {
            return Err("Asset exceeds maximum allowed size".to_string());
        }
        fs::read(path).map_err(|e| format!("Failed reading asset: {}", e))
    })
    .await
    .map_err(|e| format!("Read asset task failed: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn get_storage_stats(app: AppHandle) -> Result<StorageBreakdown, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<StorageBreakdown, String> {
        let app_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        compute_storage_stats_impl(&app_dir, true)
    })
    .await
    .map_err(|e| format!("Storage stats task failed: {}", e))?
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrPageRecord {
    pub page_num: u32,
    pub spans_json: String,
    pub plain_text: String,
    pub updated_at: i64,
}

fn save_ocr_page_on_conn(
    conn: &mut Connection,
    doc_hash: &str,
    page_num: u32,
    spans_json: &str,
    plain_text: &str,
) -> Result<(), String> {
    validate_doc_hash(doc_hash)?;
    if page_num == 0 {
        return Err("Page number must be >= 1".to_string());
    }
    if spans_json.len() > MAX_OCR_SPANS_JSON_BYTES || plain_text.len() > MAX_OCR_PLAIN_TEXT_BYTES {
        return Err("OCR page payload exceeds maximum allowed size".to_string());
    }
    let mut stmt = conn
        .prepare_cached(
            "INSERT INTO doc_ocr_pages (doc_hash, page_num, spans_json, plain_text, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(doc_hash, page_num) DO UPDATE SET
                spans_json = excluded.spans_json,
                plain_text = excluded.plain_text,
                updated_at = excluded.updated_at",
        )
        .map_err(|e| e.to_string())?;
    stmt.execute(params![doc_hash, page_num, spans_json, plain_text, now_ms()])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn save_ocr_page_in(
    db_path: &Path,
    doc_hash: &str,
    page_num: u32,
    spans_json: &str,
    plain_text: &str,
) -> Result<(), String> {
    with_workspace_conn(db_path, false, |conn| {
        save_ocr_page_on_conn(conn, doc_hash, page_num, spans_json, plain_text)
    })
}

fn load_ocr_page_on_conn(
    conn: &mut Connection,
    doc_hash: &str,
    page_num: u32,
) -> Result<Option<OcrPageRecord>, String> {
    validate_doc_hash(doc_hash)?;
    let mut stmt = conn
        .prepare_cached(
            "SELECT page_num, spans_json, plain_text, updated_at
             FROM doc_ocr_pages
             WHERE doc_hash = ?1 AND page_num = ?2",
        )
        .map_err(|e| e.to_string())?;
    stmt.query_row(params![doc_hash, page_num], |row| {
        Ok(OcrPageRecord {
            page_num: row.get(0)?,
            spans_json: row.get(1)?,
            plain_text: row.get(2)?,
            updated_at: row.get(3)?,
        })
    })
    .optional()
    .map_err(|e| e.to_string())
}

pub fn load_ocr_page_in(
    db_path: &Path,
    doc_hash: &str,
    page_num: u32,
) -> Result<Option<OcrPageRecord>, String> {
    with_workspace_conn(db_path, false, |conn| {
        load_ocr_page_on_conn(conn, doc_hash, page_num)
    })
}

fn list_ocr_page_nums_on_conn(conn: &mut Connection, doc_hash: &str) -> Result<Vec<u32>, String> {
    validate_doc_hash(doc_hash)?;
    let mut stmt = conn
        .prepare_cached("SELECT page_num FROM doc_ocr_pages WHERE doc_hash = ?1 ORDER BY page_num ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![doc_hash], |row| row.get::<_, u32>(0))
        .map_err(|e| e.to_string())?;
    let mut nums = Vec::new();
    for p in rows.flatten() {
        nums.push(p);
    }
    Ok(nums)
}

pub fn list_ocr_page_nums_in(db_path: &Path, doc_hash: &str) -> Result<Vec<u32>, String> {
    with_workspace_conn(db_path, false, |conn| {
        list_ocr_page_nums_on_conn(conn, doc_hash)
    })
}

fn delete_doc_ocr_on_conn(conn: &mut Connection, doc_hash: &str) -> Result<(), String> {
    validate_doc_hash(doc_hash)?;
    conn.prepare_cached("DELETE FROM doc_ocr_pages WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?
        .execute(params![doc_hash])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_doc_ocr_in(db_path: &Path, doc_hash: &str) -> Result<(), String> {
    with_workspace_conn(db_path, false, |conn| delete_doc_ocr_on_conn(conn, doc_hash))
}

#[tauri::command]
pub async fn save_ocr_page(
    app: AppHandle,
    doc_hash: String,
    page_num: u32,
    spans_json: String,
    plain_text: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| {
            save_ocr_page_on_conn(conn, &doc_hash, page_num, &spans_json, &plain_text)
        })
    })
    .await
    .map_err(|e| format!("Save OCR page task failed: {}", e))?
}

#[tauri::command]
pub async fn load_ocr_page(
    app: AppHandle,
    doc_hash: String,
    page_num: u32,
) -> Result<Option<OcrPageRecord>, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<OcrPageRecord>, String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| load_ocr_page_on_conn(conn, &doc_hash, page_num))
    })
    .await
    .map_err(|e| format!("Load OCR page task failed: {}", e))?
}

#[tauri::command]
pub async fn list_ocr_page_nums(app: AppHandle, doc_hash: String) -> Result<Vec<u32>, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u32>, String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| list_ocr_page_nums_on_conn(conn, &doc_hash))
    })
    .await
    .map_err(|e| format!("List OCR pages task failed: {}", e))?
}

#[tauri::command]
pub async fn delete_doc_ocr(app: AppHandle, doc_hash: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let db = workspace_db_path(&app)?;
        with_workspace_conn(&db, true, |conn| delete_doc_ocr_on_conn(conn, &doc_hash))
    })
    .await
    .map_err(|e| format!("Delete OCR pages task failed: {}", e))?
}

#[tauri::command]
pub async fn prune_redundant_pdf_copies(app: AppHandle) -> Result<PruneResult, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<PruneResult, String> {
        let app_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        prune_redundant_pdfs_impl(&app_dir, true)
    })
    .await
    .map_err(|e| format!("Prune storage task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "folio_wsdb_{}_{}_{}",
            name,
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sqlite_bootstrap_library_and_delta_sidecars_round_trip() {
        let root = temp_dir("delta");
        let db = root.join("workspace.db");

        save_kv_in(&db, "user_prefs", r#"{"themeId":"warm-daylight"}"#).unwrap();
        save_kv_in(&db, "user_collections", r#"["Books","Lectures"]"#).unwrap();
        upsert_library_doc_in(&db, "doc_abc_1", r#"{"title":"Book A"}"#, 100, Some(1.0)).unwrap();

        save_sidecar_delta_in(
            &db,
            "doc_abc_1",
            r#"{"currentPage":12,"zoom":1.2}"#,
            &[
                SqlPageAnnotation {
                    page_id: "pdf:0".to_string(),
                    page_json: r#"{"strokes":[1]}"#.to_string(),
                },
                SqlPageAnnotation {
                    page_id: "pdf:11".to_string(),
                    page_json: r#"{"strokes":[2]}"#.to_string(),
                },
            ],
            &[],
            500,
        )
        .unwrap();

        // Single-page delta update + page delete leaves pdf:0 untouched
        save_sidecar_delta_in(
            &db,
            "doc_abc_1",
            r#"{"currentPage":13,"zoom":1.2}"#,
            &[SqlPageAnnotation {
                page_id: "pdf:11".to_string(),
                page_json: r#"{"strokes":[2,3]}"#.to_string(),
            }],
            &["pdf:99".to_string()],
            600,
        )
        .unwrap();

        let boot = load_bootstrap_in(&db).unwrap();
        assert_eq!(boot.library_docs_json.len(), 1);
        assert!(boot.preferences_json.unwrap().contains("warm-daylight"));
        assert_eq!(
            load_library_doc_in(&db, "doc_abc_1").unwrap().as_deref(),
            Some(r#"{"title":"Book A"}"#)
        );
        assert!(load_library_doc_in(&db, "missing_doc").unwrap().is_none());

        let sc = load_sidecar_in(&db, "doc_abc_1").unwrap().unwrap();
        assert_eq!(sc.pages.len(), 2);
        assert!(sc
            .pages
            .iter()
            .any(|p| p.page_id == "pdf:11" && p.page_json == r#"{"strokes":[2,3]}"#));

        {
            let mut conn = WorkspaceDbConn::open(&db).unwrap();
            conn.upsert_library_doc("doc_abc_2", r#"{"title":"Book B"}"#, 200, Some(2.0))
                .unwrap();
            assert_eq!(
                conn.load_library_doc("doc_abc_2").unwrap().as_deref(),
                Some(r#"{"title":"Book B"}"#)
            );
            conn.delete_library_doc("doc_abc_2").unwrap();
            assert!(conn.load_library_doc("doc_abc_2").unwrap().is_none());
        }

        delete_library_doc_in(&db, "doc_abc_1").unwrap();
        assert!(load_sidecar_in(&db, "doc_abc_1").unwrap().is_none());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn binary_assets_links_and_prune_work_safely() {
        let root = temp_dir("assets_prune");
        let assets = root.join("assets");
        let pdfs = root.join("pdfs");
        let db = root.join("workspace.db");
        fs::create_dir_all(&pdfs).unwrap();

        let asset_id = store_binary_asset_in(&assets, b"fake-png-bytes", "png").unwrap();
        assert!(validate_asset_id(&asset_id).is_ok());
        assert!(validate_asset_id("../evil.png").is_err());

        // Linked PDF + duplicate copy gets pruned; non-linked doc copy stays intact
        let ext_pdf = root.join("ExternalBook.pdf");
        fs::write(&ext_pdf, b"%PDF-1.7\ncontent").unwrap();
        upsert_library_doc_in(&db, "linkedhash", r#"{"title":"Linked"}"#, 10, None).unwrap();
        upsert_library_doc_in(&db, "managedhash", r#"{"title":"Managed"}"#, 20, None).unwrap();
        register_pdf_link_in(&db, "linkedhash", &ext_pdf, 16, 1).unwrap();
        fs::write(pdfs.join("linkedhash.pdf"), b"%PDF-1.7\ncontent").unwrap();
        fs::write(pdfs.join("managedhash.pdf"), b"%PDF-1.7\nkeep").unwrap();
        fs::write(pdfs.join(".ingest-stale.tmp"), b"12345").unwrap();

        let pruned = prune_redundant_pdfs_in(&root).unwrap();
        assert_eq!(pruned.removed_files, 2);
        assert!(!pdfs.join("linkedhash.pdf").exists());
        assert!(pdfs.join("managedhash.pdf").exists());

        let resolved = resolve_linked_pdf_in(&db, "linkedhash").unwrap().unwrap();
        assert_eq!(resolved.1, 16);

        // Post-import same-size tampering (drifted real mtime) must be rejected
        register_pdf_link_in(&db, "tamperhash", &ext_pdf, 16, 1_700_000_000_000).unwrap();
        assert!(resolve_linked_pdf_in(&db, "tamperhash").unwrap().is_none());

        save_ocr_page_in(&db, "linkedhash", 3, r#"[{"text":"Chapter 1"}]"#, "Chapter 1").unwrap();
        let ocr = load_ocr_page_in(&db, "linkedhash", 3).unwrap().unwrap();
        assert_eq!(ocr.plain_text, "Chapter 1");
        assert_eq!(list_ocr_page_nums_in(&db, "linkedhash").unwrap(), vec![3]);
        delete_doc_ocr_in(&db, "linkedhash").unwrap();
        assert!(load_ocr_page_in(&db, "linkedhash", 3).unwrap().is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ipc_payload_caps_reject_oversized_sidecar_and_ocr_records() {
        let root = temp_dir("ipc_caps");
        let db = root.join("workspace.db");

        let huge_header = "a".repeat(MAX_SIDECAR_HEADER_BYTES + 1);
        assert!(save_sidecar_delta_in(&db, "doc_cap_1", &huge_header, &[], &[], 1).is_err());

        let huge_ocr = "x".repeat(MAX_OCR_PLAIN_TEXT_BYTES + 1);
        assert!(save_ocr_page_in(&db, "doc_cap_1", 1, "[]", &huge_ocr).is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
