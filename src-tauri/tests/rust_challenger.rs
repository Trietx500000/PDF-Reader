//! Gate 2 Challenger probes for workspace_db, search_index, and epub_native.
//! Covers concurrency, FTS5 query/filter edge cases, Windows temp-DB cleanup,
//! and tricky XML / missing-entry edge cases in EPUB parsing & indexing.

use folio_lib::epub_native::{
    index_epub_file_search, inspect_epub_file, is_safe_epub_entry_path, read_epub_entry_from_file,
    resolve_relative_zip_path, strip_markup_to_plain_text,
};
use folio_lib::search_index::{
    build_fts_query, clear_all, delete_doc, index_pages, init_db, search_fts, search_fts_filtered,
    PageTextInput, SearchIndexConn,
};
use folio_lib::workspace_db::{
    delete_library_doc_in, init_workspace_db, load_bootstrap_in, load_library_doc_in,
    load_sidecar_in, save_kv_in, save_sidecar_delta_in, upsert_library_doc_in, SqlPageAnnotation,
    WorkspaceDbConn,
};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

static SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "folio_challenger_{}_{}_{}_{}",
        tag,
        std::process::id(),
        nanos,
        n
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn build_custom_epub(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut buf = Vec::new();
    {
        let mut w = ZipWriter::new(std::io::Cursor::new(&mut buf));
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (idx, (name, bytes)) in files.iter().enumerate() {
            let opts = if idx == 0 && *name == "mimetype" {
                stored
            } else {
                deflated
            };
            w.start_file(*name, opts).unwrap();
            w.write_all(bytes).unwrap();
        }
        w.finish().unwrap();
    }
    buf
}

#[test]
fn workspace_db_and_search_index_concurrent_stress_and_windows_cleanup() {
    let root = temp_dir("ws_fts_conc");
    let wdb = root.join("workspace.db");
    let sdb = root.join("search.db");
    init_workspace_db(&wdb).unwrap();
    init_db(&sdb).unwrap();

    let mut handles = Vec::new();
    for tid in 0..8 {
        let wdb_c = wdb.clone();
        let sdb_c = sdb.clone();
        handles.push(thread::spawn(move || {
            let mut wconn = WorkspaceDbConn::open(&wdb_c).expect("WorkspaceDbConn::open");
            let mut sconn = SearchIndexConn::open(&sdb_c).expect("SearchIndexConn::open");
            for iter in 0..10 {
                let doc_hash = format!("conc_doc_{}_{}", tid, iter % 3);
                wconn
                    .save_kv(&format!("pref_{}", tid), &format!(r#"{{"iter":{}}}"#, iter))
                    .expect("save_kv");
                wconn
                    .upsert_library_doc(
                        &doc_hash,
                        &format!(r#"{{"title":"Doc {}"}}"#, tid),
                        1_700_000_000 + iter as i64,
                        Some(tid as f64),
                    )
                    .expect("upsert_library_doc");
                wconn
                    .save_sidecar_delta(
                        &doc_hash,
                        r#"{"currentPage":1}"#,
                        &[SqlPageAnnotation {
                            page_id: format!("pdf:{}", iter % 4),
                            page_json: format!(r#"{{"strokes":[{}]}}"#, iter),
                        }],
                        &[],
                        1_700_000_000 + iter as i64,
                    )
                    .expect("save_sidecar_delta");
                assert!(wconn.load_library_doc(&doc_hash).unwrap().is_some());
                assert!(wconn.load_sidecar(&doc_hash).unwrap().is_some());
                let _ = wconn.load_bootstrap().unwrap();

                sconn
                    .index_pages(
                        &doc_hash,
                        &format!("Title {}", tid),
                        vec![PageTextInput {
                            page_num: (iter % 4) + 1,
                            body: format!("Thread {} spectral harmonic {}", tid, iter),
                        }],
                        iter == 0,
                    )
                    .expect("sconn index_pages");
                let hits = sconn
                    .search_fts_filtered("spectral", 20, Some(&doc_hash))
                    .expect("sconn filtered search");
                assert!(!hits.is_empty());
            }
        }));
    }

    for h in handles {
        h.join().expect("worker thread panicked");
    }

    // Per-call *_in helpers concurrently on the same DB files
    let mut per_handles = Vec::new();
    for tid in 0..4 {
        let wdb_c = wdb.clone();
        let sdb_c = sdb.clone();
        per_handles.push(thread::spawn(move || {
            let doc_hash = format!("per_doc_{}", tid);
            save_kv_in(&wdb_c, "shared_key", r#"{"ok":true}"#).unwrap();
            upsert_library_doc_in(&wdb_c, &doc_hash, r#"{"title":"Per"}"#, 10, None).unwrap();
            save_sidecar_delta_in(
                &wdb_c,
                &doc_hash,
                "{}",
                &[SqlPageAnnotation {
                    page_id: "pdf:0".to_string(),
                    page_json: "{}".to_string(),
                }],
                &[],
                10,
            )
            .unwrap();
            assert!(load_library_doc_in(&wdb_c, &doc_hash).unwrap().is_some());
            assert!(load_sidecar_in(&wdb_c, &doc_hash).unwrap().is_some());
            let _ = load_bootstrap_in(&wdb_c).unwrap();
            delete_library_doc_in(&wdb_c, &doc_hash).unwrap();

            index_pages(
                &sdb_c,
                &doc_hash,
                "Per",
                vec![PageTextInput {
                    page_num: 1,
                    body: "Banach fixed point".to_string(),
                }],
                true,
            )
            .unwrap();
            let _ = search_fts_filtered(&sdb_c, "Banach", 10, Some(&doc_hash)).unwrap();
            delete_doc(&sdb_c, &doc_hash).unwrap();
        }));
    }
    for h in per_handles {
        h.join().expect("per-call thread panicked");
    }

    // Verify Windows temp-DB cleanup succeeds immediately (no leaked handles in CONN_CACHE)
    fs::remove_dir_all(&root).expect("Windows temp-DB directory removal must not be locked");
}

#[test]
fn workspace_db_recreate_at_same_path_reinitializes_schema() {
    let root = temp_dir("recreate");
    let wdb = root.join("workspace.db");
    let sdb = root.join("search.db");

    upsert_library_doc_in(&wdb, "doc_one", r#"{"title":"One"}"#, 1, None).unwrap();
    index_pages(
        &sdb,
        "doc_one",
        "One",
        vec![PageTextInput {
            page_num: 1,
            body: "Fourier".to_string(),
        }],
        true,
    )
    .unwrap();

    // Remove DB files and recreate at exact same PathBuf
    fs::remove_file(&wdb).unwrap();
    let _ = fs::remove_file(format!("{}-wal", wdb.display()));
    let _ = fs::remove_file(format!("{}-shm", wdb.display()));
    fs::remove_file(&sdb).unwrap();
    let _ = fs::remove_file(format!("{}-wal", sdb.display()));
    let _ = fs::remove_file(format!("{}-shm", sdb.display()));

    assert!(load_library_doc_in(&wdb, "doc_one").unwrap().is_none());
    assert!(search_fts(&sdb, "Fourier", 10).unwrap().is_empty());

    upsert_library_doc_in(&wdb, "doc_two", r#"{"title":"Two"}"#, 2, None).unwrap();
    assert_eq!(
        load_library_doc_in(&wdb, "doc_two").unwrap().as_deref(),
        Some(r#"{"title":"Two"}"#)
    );

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn fts5_query_edge_cases_and_doc_hash_filters() {
    let root = temp_dir("fts_edges");
    let sdb = root.join("search.db");

    index_pages(
        &sdb,
        "hash_alpha",
        "Alpha Book",
        vec![PageTextInput {
            page_num: 1,
            body: "Quantum electrodynamics and Lagrange multipliers".to_string(),
        }],
        true,
    )
    .unwrap();
    index_pages(
        &sdb,
        "hash_beta",
        "Beta Book",
        vec![PageTextInput {
            page_num: 2,
            body: "Quantum chromodynamics and Hamiltonians".to_string(),
        }],
        true,
    )
    .unwrap();

    // Pure punctuation / empty queries return None from build_fts_query and empty results without SQL errors
    for empty_or_punct in [
        "",
        "   \t\n ",
        "\"",
        "\"\"\"",
        "-",
        "---",
        "*",
        "***",
        "\" - * \"",
        ":::",
        "^",
        "{}",
        "()",
        "...",
    ] {
        assert_eq!(build_fts_query(empty_or_punct), None, "query={empty_or_punct:?}");
        assert!(search_fts_filtered(&sdb, empty_or_punct, 20, None)
            .unwrap()
            .is_empty());
        assert!(search_fts_filtered(&sdb, empty_or_punct, 20, Some("hash_alpha"))
            .unwrap()
            .is_empty());
    }

    // Embedded quotes, dashes, stars, FTS operators around valid tokens never error
    for tricky in [
        "\"Quantum\"",
        "Quantum*",
        "-Quantum",
        "Quantum-electrodynamics",
        "title:Quantum",
        "Quantum NOT Hamiltonians",
        "Quantum OR nonexistent_xyz",
        "\"Lagrange\" * \"multipliers\"",
    ] {
        let res = search_fts_filtered(&sdb, tricky, 20, None);
        assert!(res.is_ok(), "Tricky query {tricky:?} failed: {:?}", res.err());
    }

    // doc_hash filter variants: None, Some(""), Some("   "), Some(valid), Some(missing)
    let all_none = search_fts_filtered(&sdb, "Quantum", 20, None).unwrap();
    let all_empty = search_fts_filtered(&sdb, "Quantum", 20, Some("")).unwrap();
    let all_ws = search_fts_filtered(&sdb, "Quantum", 20, Some("   \t ")).unwrap();
    assert_eq!(all_none.len(), 2);
    assert_eq!(all_empty.len(), 2);
    assert_eq!(all_ws.len(), 2);

    let only_alpha = search_fts_filtered(&sdb, "Quantum", 20, Some("hash_alpha")).unwrap();
    assert_eq!(only_alpha.len(), 1);
    assert_eq!(only_alpha[0].doc_hash, "hash_alpha");
    assert_eq!(only_alpha[0].page_num, 1);

    let only_beta = search_fts_filtered(&sdb, "  hash_beta ", 20, Some("  hash_beta ")).unwrap_or_default();
    let _ = only_beta;
    let only_beta_q = search_fts_filtered(&sdb, "Quantum", 20, Some("  hash_beta ")).unwrap();
    assert_eq!(only_beta_q.len(), 1);
    assert_eq!(only_beta_q[0].doc_hash, "hash_beta");

    let missing = search_fts_filtered(&sdb, "Quantum", 20, Some("hash_missing")).unwrap();
    assert!(missing.is_empty());

    clear_all(&sdb).unwrap();
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn epub_xml_entities_missing_entries_and_traversal_edge_cases() {
    let root = temp_dir("epub_edge");
    let epub_bytes = build_custom_epub(&[
        ("mimetype", b"application/epub+zip"),
        (
            "META-INF/container.xml",
            br#"<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
        ),
        (
            "OEBPS/content.opf",
            br#"<package version="3.0">
                <metadata>
                    <dc:title>Tom &amp; Jerry&#39;s &#x26; Guide &#x1F680;</dc:title>
                    <dc:creator>A &lt; B &gt; C &quot;Author&quot; &apos;X&apos;</dc:creator>
                    <dc:language>en</dc:language>
                </metadata>
                <manifest>
                    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
                    <item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
                    <item id="c_missing" href="text/missing.xhtml" media-type="application/xhtml+xml"/>
                    <item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
                </manifest>
                <spine>
                    <itemref idref="c1"/>
                    <itemref idref="c_missing"/>
                    <itemref idref="c2"/>
                </spine>
            </package>"#,
        ),
        (
            "OEBPS/nav.xhtml",
            br#"<html><body><nav epub:type="toc"><ol>
                <li><a href="text/ch1.xhtml?foo=1&amp;bar=2#sec1">Ch 1 &amp; Entities</a></li>
                <li><a href="text/ch2.xhtml">Ch 2</a></li>
            </ol></nav></body></html>"#,
        ),
        (
            "OEBPS/text/ch1.xhtml",
            br#"<html><body><p>Alpha &amp; Beta &nbsp; &#60;gamma&#62; &#x3B1; &unknown; &#999999999; &#xD800; &#x; &amp;lt;</p></body></html>"#,
        ),
        (
            "OEBPS/text/ch2.xhtml",
            br#"<html><body><p>Second valid chapter</p></body></html>"#,
        ),
    ]);

    let epub_path = root.join("entities.epub");
    fs::write(&epub_path, &epub_bytes).unwrap();

    let pkg = inspect_epub_file(&epub_path).unwrap();
    assert_eq!(pkg.title, "Tom & Jerry's & Guide 🚀");
    assert_eq!(pkg.author, "A < B > C \"Author\" 'X'");
    assert_eq!(pkg.spine.len(), 3);
    assert_eq!(pkg.toc[0].title, "Ch 1 & Entities");
    assert_eq!(pkg.toc[0].href, "OEBPS/text/ch1.xhtml");
    assert_eq!(pkg.toc[0].fragment.as_deref(), Some("sec1"));

    // Case-insensitive lookup + missing entry + traversal rejection
    let ch1 = read_epub_entry_from_file(&epub_path, "oebps/TEXT/CH1.XHTML").unwrap();
    assert!(!ch1.is_empty());
    assert!(read_epub_entry_from_file(&epub_path, "OEBPS/text/missing.xhtml").is_err());
    assert!(read_epub_entry_from_file(&epub_path, "../etc/passwd").is_err());
    assert!(read_epub_entry_from_file(&epub_path, "/OEBPS/text/ch1.xhtml").is_err());
    assert!(read_epub_entry_from_file(&epub_path, "C:secret.txt").is_err());
    assert!(!is_safe_epub_entry_path("OEBPS\\text\\ch1.xhtml"));
    assert!(resolve_relative_zip_path("OEBPS/text", "../../../escape.xml").is_none());

    // Indexing skips missing spine chapter cleanly and preserves decoded entities
    let sdb = root.join("search.db");
    let count = index_epub_file_search(&epub_path, &sdb, "epub_ent_1", &pkg.title).unwrap();
    assert_eq!(count, 2);
    let hits = search_fts(&sdb, "Second", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].page_num, 3); // ch2 is spine index 2 -> page_num 3

    let plain = strip_markup_to_plain_text(
        &String::from_utf8_lossy(&ch1),
        10_000,
    );
    assert!(plain.contains("Alpha & Beta <gamma> α"), "got: {plain}");
    assert!(plain.contains("&lt;"), "double-encoded entity should decode once: {plain}");

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn epub_self_closing_head_or_script_preserves_chapter_content() {
    // Self-closing <head/> and <script .../> in XHTML (valid EPUB XHTML!)
    let self_closing_xhtml = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head/>
<body>
  <script src="helper.js"/>
  <h1>Real Chapter Heading</h1>
  <p>Important prose after self-closing script.</p>
</body>
</html>"#;
    let extracted = strip_markup_to_plain_text(self_closing_xhtml, 4096);
    assert!(
        extracted.contains("Real Chapter Heading")
            && extracted.contains("Important prose after self-closing script."),
        "Self-closing <head/> or <script/> truncated chapter text: {:?}",
        extracted
    );
}

#[test]
fn epub_cdata_sections_preserve_metadata_and_chapter_content() {
    let root = temp_dir("epub_cdata");

    // XML CDATA sections in metadata and chapter body
    let cdata_epub = build_custom_epub(&[
        ("mimetype", b"application/epub+zip"),
        (
            "META-INF/container.xml",
            br#"<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
        ),
        (
            "OEBPS/content.opf",
            br#"<package version="3.0">
                <metadata>
                    <dc:title><![CDATA[Calculus & Analysis <Vol. 1>]]></dc:title>
                    <dc:creator><![CDATA[Euler]]></dc:creator>
                    <dc:language>en</dc:language>
                </metadata>
                <manifest>
                    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
                </manifest>
                <spine><itemref idref="c1"/></spine>
            </package>"#,
        ),
        (
            "OEBPS/ch1.xhtml",
            br#"<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p><![CDATA[Condition: a < b && c > d]]></p></body></html>"#,
        ),
    ]);
    let p = root.join("cdata.epub");
    fs::write(&p, &cdata_epub).unwrap();
    let pkg = inspect_epub_file(&p).unwrap();
    assert_eq!(pkg.title, "Calculus & Analysis <Vol. 1>");
    assert_eq!(pkg.author, "Euler");

    let sdb = root.join("search.db");
    let indexed = index_epub_file_search(&p, &sdb, "epub_cdata_1", &pkg.title).unwrap();
    assert_eq!(indexed, 1);
    let hits = search_fts(&sdb, "Condition", 10).unwrap();
    assert_eq!(hits.len(), 1);

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn epub_reindexing_with_all_missing_chapters_clears_stale_fts_entries() {
    let root = temp_dir("epub_stale_fts");
    let sdb = root.join("search.db");

    let good_epub = build_custom_epub(&[
        ("mimetype", b"application/epub+zip"),
        (
            "META-INF/container.xml",
            br#"<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
        ),
        (
            "content.opf",
            br#"<package version="3.0"><metadata><dc:title>Book</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>"#,
        ),
        (
            "ch1.xhtml",
            br#"<html><body><p>UniquePhantomToken123</p></body></html>"#,
        ),
    ]);
    let broken_epub = build_custom_epub(&[
        ("mimetype", b"application/epub+zip"),
        (
            "META-INF/container.xml",
            br#"<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
        ),
        (
            "content.opf",
            br#"<package version="3.0"><metadata><dc:title>Book</dc:title></metadata><manifest><item id="c1" href="missing.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>"#,
        ),
    ]);

    let p = root.join("book.epub");
    fs::write(&p, &good_epub).unwrap();
    assert_eq!(
        index_epub_file_search(&p, &sdb, "same_epub_hash", "Book").unwrap(),
        1
    );
    assert_eq!(search_fts(&sdb, "UniquePhantomToken123", 10).unwrap().len(), 1);

    // Re-index same doc_hash when spine files are missing/empty: stale FTS rows must be cleared
    fs::write(&p, &broken_epub).unwrap();
    assert_eq!(
        index_epub_file_search(&p, &sdb, "same_epub_hash", "Book").unwrap(),
        0
    );
    assert!(
        search_fts(&sdb, "UniquePhantomToken123", 10)
            .unwrap()
            .is_empty(),
        "Stale FTS5 entries remained after re-indexing EPUB with 0 readable chapters"
    );

    fs::remove_dir_all(&root).unwrap();
}
