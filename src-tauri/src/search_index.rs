use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Deserialize)]
pub struct PageTextInput {
    pub page_num: usize,
    pub body: String,
}

#[derive(Debug, Serialize)]
pub struct SearchHit {
    pub doc_hash: String,
    pub title: String,
    pub page_num: usize,
    pub snippet: String,
}

pub fn init_db(db_path: &Path) -> Result<(), String> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
            doc_hash UNINDEXED,
            page_num UNINDEXED,
            title,
            body,
            tokenize='unicode61'
        );",
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn index_pages(
    db_path: &Path,
    doc_hash: &str,
    title: &str,
    pages: Vec<PageTextInput>,
) -> Result<(), String> {
    init_db(db_path)?;
    let mut conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM pages_fts WHERE doc_hash = ?1", params![doc_hash])
        .map_err(|e| e.to_string())?;
    {
        let mut stmt = tx
            .prepare("INSERT INTO pages_fts (doc_hash, page_num, title, body) VALUES (?1, ?2, ?3, ?4)")
            .map_err(|e| e.to_string())?;
        for page in pages {
            stmt.execute(params![doc_hash, page.page_num as i64, title, page.body])
                .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn search_fts(db_path: &Path, query: &str, limit: usize) -> Result<Vec<SearchHit>, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    init_db(db_path)?;
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;

    // Split on non-word delimiters so punctuation, quotes, parentheses, and FTS operators
    // never cause syntax errors or malformed empty ""* tokens.
    let tokens: Vec<String> = trimmed
        .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
        .map(str::trim)
        .filter(|tok| !tok.is_empty())
        .take(16)
        .map(|tok| format!("\"{}\"*", tok))
        .collect();

    if tokens.is_empty() {
        return Ok(Vec::new());
    }

    let fts_query = tokens.join(" AND ");

    let mut stmt = conn
        .prepare(
            "SELECT doc_hash, title, page_num, snippet(pages_fts, 3, '[[', ']]', '…', 20)
             FROM pages_fts
             WHERE pages_fts MATCH ?1
             ORDER BY rank
             LIMIT ?2",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map(params![fts_query, limit as i64], |row| {
            let page_num: i64 = row.get(2)?;
            Ok(SearchHit {
                doc_hash: row.get(0)?,
                title: row.get(1)?,
                page_num: page_num.max(1) as usize,
                snippet: row.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut hits = Vec::new();
    for item in rows {
        if let Ok(hit) = item {
            hits.push(hit);
        }
    }
    Ok(hits)
}

pub fn delete_doc(db_path: &Path, doc_hash: &str) -> Result<(), String> {
    init_db(db_path)?;
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM pages_fts WHERE doc_hash = ?1", params![doc_hash])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn clear_all(db_path: &Path) -> Result<(), String> {
    init_db(db_path)?;
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM pages_fts", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}
