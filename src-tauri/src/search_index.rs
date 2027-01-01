use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

static INIT_GUARD: Mutex<()> = Mutex::new(());
static INITIALIZED_DBS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
static CONN_CACHE: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<Connection>>>>> = OnceLock::new();
const MAX_CACHED_CONNS: usize = 8;

fn initialized_dbs() -> &'static Mutex<HashSet<PathBuf>> {
    INITIALIZED_DBS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn conn_cache() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<Connection>>>> {
    CONN_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn db_file_ready(db_path: &Path) -> bool {
    std::fs::metadata(db_path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

fn canonical_cache_key(db_path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(db_path) {
        return canon;
    }
    if let (Some(parent), Some(name)) = (db_path.parent(), db_path.file_name()) {
        if let Ok(canon_parent) = std::fs::canonicalize(parent) {
            return canon_parent.join(name);
        }
    }
    db_path.to_path_buf()
}

#[derive(Debug, Deserialize)]
pub struct PageTextInput {
    pub page_num: usize,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchHit {
    pub doc_hash: String,
    pub title: String,
    pub page_num: usize,
    pub snippet: String,
}

fn open_conn(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(Duration::from_millis(10_000))
        .map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;")
        .map_err(|e| e.to_string())?;
    conn.set_prepared_statement_cache_capacity(16);
    Ok(conn)
}

pub fn init_db(db_path: &Path) -> Result<(), String> {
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
         PRAGMA synchronous=NORMAL;
         CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
            doc_hash UNINDEXED,
            page_num UNINDEXED,
            title,
            body,
            tokenize='unicode61'
        );",
    )
    .map_err(|e| e.to_string())?;
    let mut cache = initialized_dbs().lock().unwrap_or_else(|e| e.into_inner());
    cache.insert(db_path.to_path_buf());
    Ok(())
}

fn with_search_conn<T, F>(db_path: &Path, use_cache: bool, f: F) -> Result<T, String>
where
    F: FnOnce(&mut Connection) -> Result<T, String>,
{
    init_db(db_path)?;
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
            if cache.len() >= MAX_CACHED_CONNS {
                if let Some(evict_key) = cache.keys().next().cloned() {
                    cache.remove(&evict_key);
                }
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

/// Scoped persistent WAL connection for batched search indexing/querying without retaining global handles.
pub struct SearchIndexConn {
    conn: Connection,
}

impl SearchIndexConn {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        init_db(db_path)?;
        Ok(Self {
            conn: open_conn(db_path)?,
        })
    }

    pub fn index_pages(
        &mut self,
        doc_hash: &str,
        title: &str,
        pages: Vec<PageTextInput>,
        replace_existing: bool,
    ) -> Result<(), String> {
        index_pages_on_conn(&mut self.conn, doc_hash, title, pages, replace_existing)
    }

    pub fn search_fts(&mut self, query: &str, limit: usize) -> Result<Vec<SearchHit>, String> {
        search_fts_on_conn(&mut self.conn, query, limit, None)
    }

    pub fn search_fts_filtered(
        &mut self,
        query: &str,
        limit: usize,
        doc_hash: Option<&str>,
    ) -> Result<Vec<SearchHit>, String> {
        search_fts_on_conn(&mut self.conn, query, limit, doc_hash)
    }

    pub fn delete_doc(&mut self, doc_hash: &str) -> Result<(), String> {
        delete_doc_on_conn(&mut self.conn, doc_hash)
    }

    pub fn clear_all(&mut self) -> Result<(), String> {
        clear_all_on_conn(&mut self.conn)
    }
}

fn index_pages_on_conn(
    conn: &mut Connection,
    doc_hash: &str,
    title: &str,
    pages: Vec<PageTextInput>,
    replace_existing: bool,
) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if replace_existing {
        let mut del = tx
            .prepare_cached("DELETE FROM pages_fts WHERE doc_hash = ?1")
            .map_err(|e| e.to_string())?;
        del.execute(params![doc_hash]).map_err(|e| e.to_string())?;
    }
    {
        let mut stmt = tx
            .prepare_cached(
                "INSERT INTO pages_fts (doc_hash, page_num, title, body) VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(|e| e.to_string())?;
        for page in pages {
            stmt.execute(params![doc_hash, page.page_num as i64, title, page.body])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn search_fts_on_conn(
    conn: &mut Connection,
    query: &str,
    limit: usize,
    doc_hash: Option<&str>,
) -> Result<Vec<SearchHit>, String> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let Some(fts_query) = build_fts_query(query) else {
        return Ok(Vec::new());
    };
    let capped_limit = limit.min(200) as i64;

    let mut hits = Vec::new();
    if let Some(hash) = doc_hash.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn
            .prepare_cached(
                "SELECT doc_hash, title, page_num, snippet(pages_fts, 3, '[[', ']]', '…', 20)
                 FROM pages_fts
                 WHERE pages_fts MATCH ?1 AND doc_hash = ?2
                 ORDER BY bm25(pages_fts, 0.0, 0.0, 10.0, 1.0)
                 LIMIT ?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![fts_query, hash, capped_limit], |row| {
                let page_num: i64 = row.get(2)?;
                Ok(SearchHit {
                    doc_hash: row.get(0)?,
                    title: row.get(1)?,
                    page_num: page_num.max(1) as usize,
                    snippet: row.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for hit in rows.flatten() {
            hits.push(hit);
        }
    } else {
        let mut stmt = conn
            .prepare_cached(
                "SELECT doc_hash, title, page_num, snippet(pages_fts, 3, '[[', ']]', '…', 20)
                 FROM pages_fts
                 WHERE pages_fts MATCH ?1
                 ORDER BY bm25(pages_fts, 0.0, 0.0, 10.0, 1.0)
                 LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![fts_query, capped_limit], |row| {
                let page_num: i64 = row.get(2)?;
                Ok(SearchHit {
                    doc_hash: row.get(0)?,
                    title: row.get(1)?,
                    page_num: page_num.max(1) as usize,
                    snippet: row.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for hit in rows.flatten() {
            hits.push(hit);
        }
    }
    Ok(hits)
}

fn delete_doc_on_conn(conn: &mut Connection, doc_hash: &str) -> Result<(), String> {
    let mut stmt = conn
        .prepare_cached("DELETE FROM pages_fts WHERE doc_hash = ?1")
        .map_err(|e| e.to_string())?;
    stmt.execute(params![doc_hash]).map_err(|e| e.to_string())?;
    Ok(())
}

fn clear_all_on_conn(conn: &mut Connection) -> Result<(), String> {
    conn.execute("DELETE FROM pages_fts", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn index_pages(
    db_path: &Path,
    doc_hash: &str,
    title: &str,
    pages: Vec<PageTextInput>,
    replace_existing: bool,
) -> Result<(), String> {
    with_search_conn(db_path, false, |conn| {
        index_pages_on_conn(conn, doc_hash, title, pages, replace_existing)
    })
}

pub(crate) fn index_pages_cached(
    db_path: &Path,
    doc_hash: &str,
    title: &str,
    pages: Vec<PageTextInput>,
    replace_existing: bool,
) -> Result<(), String> {
    with_search_conn(db_path, true, |conn| {
        index_pages_on_conn(conn, doc_hash, title, pages, replace_existing)
    })
}

pub fn build_fts_query(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Split on anything other than alphanumeric so queries containing '_', '-', or '.'
    // match SQLite FTS5 unicode61 tokens cleanly.
    let tokens: Vec<String> = trimmed
        .split(|c: char| !c.is_alphanumeric())
        .map(str::trim)
        .filter(|tok| !tok.is_empty())
        .take(16)
        .map(|tok| {
            let capped: String = tok.chars().take(64).collect();
            format!("\"{}\"*", capped)
        })
        .collect();

    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

pub fn search_fts(db_path: &Path, query: &str, limit: usize) -> Result<Vec<SearchHit>, String> {
    search_fts_filtered(db_path, query, limit, None)
}

pub fn search_fts_filtered(
    db_path: &Path,
    query: &str,
    limit: usize,
    doc_hash: Option<&str>,
) -> Result<Vec<SearchHit>, String> {
    if limit == 0 || build_fts_query(query).is_none() {
        return Ok(Vec::new());
    }
    with_search_conn(db_path, false, |conn| {
        search_fts_on_conn(conn, query, limit, doc_hash)
    })
}

pub(crate) fn search_fts_filtered_cached(
    db_path: &Path,
    query: &str,
    limit: usize,
    doc_hash: Option<&str>,
) -> Result<Vec<SearchHit>, String> {
    if limit == 0 || build_fts_query(query).is_none() {
        return Ok(Vec::new());
    }
    with_search_conn(db_path, true, |conn| {
        search_fts_on_conn(conn, query, limit, doc_hash)
    })
}

pub fn delete_doc(db_path: &Path, doc_hash: &str) -> Result<(), String> {
    with_search_conn(db_path, false, |conn| delete_doc_on_conn(conn, doc_hash))
}

pub(crate) fn delete_doc_cached(db_path: &Path, doc_hash: &str) -> Result<(), String> {
    with_search_conn(db_path, true, |conn| delete_doc_on_conn(conn, doc_hash))
}

pub fn clear_all(db_path: &Path) -> Result<(), String> {
    with_search_conn(db_path, false, clear_all_on_conn)
}

pub(crate) fn clear_all_cached(db_path: &Path) -> Result<(), String> {
    with_search_conn(db_path, true, clear_all_on_conn)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn temp_db(name: &str) -> PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!(
            "folio_stress_{}_{}_{}.db",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        p
    }

    use std::path::PathBuf;

    #[test]
    fn adversarial_queries_never_fail_fts_syntax() {
        let db = temp_db("adv");
        index_pages(
            &db,
            "doc_alpha_1",
            "Lecture 05 — Toán giải tích & Algorithms",
            vec![PageTextInput {
                page_num: 1,
                body: "Bellman optimality eigen-decomposition Giải tích 線形代数 rocket 🚀".to_string(),
            }],
            true,
        )
        .expect("index should succeed");

        let huge = "algorithm ".repeat(12_000); // >100KB
        let adversarial = [
            "",
            "   \t\n  ",
            "-",
            "---",
            "___",
            "a-b",
            "AND OR NOT",
            "NEAR/5",
            "\"\"\"",
            "((()))",
            "***",
            "a\0b\0c",
            huge.as_str(),
            "Giải tích",
            "線形代数",
            "🚀",
            "eigen-decomposition",
        ];

        for q in adversarial {
            let res = search_fts(&db, q, 40);
            assert!(res.is_ok(), "Query {:?} failed: {:?}", q, res.err());
        }

        // Edge limits
        assert!(search_fts(&db, "Bellman", 0).unwrap().is_empty());
        assert!(!search_fts(&db, "Bellman", usize::MAX).unwrap().is_empty());
        assert!(!search_fts(&db, "Giải", 10).unwrap().is_empty());
        assert!(!search_fts(&db, "eigen-decomposition", 10).unwrap().is_empty());
        assert!(!search_fts(&db, "eigen_decomposition", 10).unwrap().is_empty());

        let _ = std::fs::remove_file(&db);
        let _ = std::fs::remove_file(format!("{}-wal", db.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db.display()));
    }

    #[test]
    fn concurrent_indexing_and_searching_no_sqlite_busy() {
        let db = temp_db("conc");
        init_db(&db).expect("init_db");

        let mut handles = Vec::new();
        for tid in 0..8 {
            let db_clone = db.clone();
            handles.push(thread::spawn(move || {
                for iter in 0..12 {
                    let hash = format!("doc_t{}_{}", tid, iter % 3);
                    index_pages(
                        &db_clone,
                        &hash,
                        &format!("Doc {}", tid),
                        vec![PageTextInput {
                            page_num: 1,
                            body: format!("Concurrent thread {} eigenvalue iteration {}", tid, iter),
                        }],
                        true,
                    )
                    .expect("concurrent index failed");

                    let hits = search_fts(&db_clone, "eigenvalue", 20)
                        .expect("concurrent search failed");
                    assert!(!hits.is_empty());
                }
            }));
        }

        for h in handles {
            h.join().expect("thread panicked");
        }

        clear_all(&db).expect("clear_all");
        assert!(search_fts(&db, "eigenvalue", 20).unwrap().is_empty());

        let _ = std::fs::remove_file(&db);
        let _ = std::fs::remove_file(format!("{}-wal", db.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db.display()));
    }

    #[test]
    fn chunked_append_preserves_prior_batches() {
        let db = temp_db("chunked");
        index_pages(
            &db,
            "doc_big",
            "Massive Textbook",
            vec![PageTextInput {
                page_num: 1,
                body: "First batch Fourier transform".to_string(),
            }],
            true,
        )
        .unwrap();

        index_pages(
            &db,
            "doc_big",
            "Massive Textbook",
            vec![PageTextInput {
                page_num: 5000,
                body: "Second batch Laplace operator".to_string(),
            }],
            false,
        )
        .unwrap();

        assert_eq!(search_fts(&db, "Fourier", 10).unwrap().len(), 1);
        assert_eq!(search_fts(&db, "Laplace", 10).unwrap().len(), 1);

        let _ = std::fs::remove_file(&db);
        let _ = std::fs::remove_file(format!("{}-wal", db.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db.display()));
    }

    #[test]
    fn title_matches_outrank_body_mentions() {
        let db = temp_db("bm25");
        index_pages(
            &db,
            "doc_body",
            "Lecture Notes",
            vec![PageTextInput {
                page_num: 1,
                body: "Brief note about Maxwell equations here.".to_string(),
            }],
            true,
        )
        .unwrap();
        index_pages(
            &db,
            "doc_title",
            "Maxwell Electrodynamics",
            vec![PageTextInput {
                page_num: 1,
                body: "Chapter 1 overview.".to_string(),
            }],
            true,
        )
        .unwrap();

        let hits = search_fts(&db, "Maxwell", 10).unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].doc_hash, "doc_title");

        let _ = std::fs::remove_file(&db);
        let _ = std::fs::remove_file(format!("{}-wal", db.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db.display()));
    }

    #[test]
    fn filtered_fts_and_scoped_conn_work_and_release_handles() {
        let db = temp_db("filtered");
        {
            let mut conn = SearchIndexConn::open(&db).unwrap();
            conn.index_pages(
                "doc_a",
                "Linear Algebra",
                vec![PageTextInput {
                    page_num: 1,
                    body: "Eigenvalues and eigenvectors.".to_string(),
                }],
                true,
            )
            .unwrap();
            conn.index_pages(
                "doc_b",
                "Quantum Mechanics",
                vec![PageTextInput {
                    page_num: 4,
                    body: "Eigenvalues of the Hamiltonian.".to_string(),
                }],
                true,
            )
            .unwrap();

            assert_eq!(conn.search_fts("Eigenvalues", 10).unwrap().len(), 2);
            let only_b = conn
                .search_fts_filtered("Eigenvalues", 10, Some("doc_b"))
                .unwrap();
            assert_eq!(only_b.len(), 1);
            assert_eq!(only_b[0].doc_hash, "doc_b");
            assert_eq!(only_b[0].page_num, 4);
        }

        let only_a = search_fts_filtered(&db, "Eigenvalues", 10, Some("doc_a")).unwrap();
        assert_eq!(only_a.len(), 1);
        assert_eq!(only_a[0].doc_hash, "doc_a");

        std::fs::remove_file(&db).unwrap();
        let _ = std::fs::remove_file(format!("{}-wal", db.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db.display()));
    }
}
