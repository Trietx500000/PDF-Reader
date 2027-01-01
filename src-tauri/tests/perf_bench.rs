//! Reproducible Rust / Native Performance Benchmark Harness (SPEC.md §4).
//!
//! Run in release mode with:
//!   cargo test --manifest-path src-tauri/Cargo.toml --test perf_bench --release --features pdfium -- --ignored --nocapture

use folio_lib::epub_native::{
    index_epub_file_search, inspect_epub_file, read_epub_entry_from_file,
};
use folio_lib::search_index::{
    init_db, search_fts, search_fts_filtered, PageTextInput, SearchIndexConn,
};
use folio_lib::workspace_db::{
    init_workspace_db, load_library_doc_in, save_sidecar_delta_in, upsert_library_doc_in,
    SqlPageAnnotation, WorkspaceDbConn,
};
use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::time::Instant;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn temp_bench_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("folio_perf_bench_{}_{}", tag, std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp bench dir");
    dir
}

#[test]
#[ignore]
fn bench_pub_validate_doc_hash() {
    let valid = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let invalid = "../evil\\path";
    let iters = 100_000usize;

    let t0 = Instant::now();
    let mut ok_count = 0usize;
    for i in 0..iters {
        let input = if i % 10 == 0 { invalid } else { valid };
        if folio_lib::validate_doc_hash(input).is_ok() {
            ok_count += 1;
        }
    }
    let elapsed = t0.elapsed();
    assert_eq!(ok_count, 90_000);
    println!(
        "[R-PUB] validate_doc_hash x{}: {:.3} ms ({:.1} ns/call)",
        iters,
        elapsed.as_secs_f64() * 1000.0,
        elapsed.as_nanos() as f64 / iters as f64
    );
}

#[test]
#[ignore]
fn bench_r_b1_workspace_db_and_search_index() {
    let dir = temp_bench_dir("rb1_folio_lib");
    let wdb_path = dir.join("workspace.db");
    let sdb_path = dir.join("search.db");

    init_workspace_db(&wdb_path).expect("init workspace db");
    init_db(&sdb_path).expect("init search db");

    // Seed 1,000 pages across 20 docs using SearchIndexConn
    {
        let mut sconn = SearchIndexConn::open(&sdb_path).expect("open search conn");
        for d in 0..20 {
            let doc_hash = format!("bench_doc_{:02}", d);
            let title = format!("Academic Monograph Volume {}", d + 1);
            let mut pages = Vec::with_capacity(50);
            for p in 1..=50 {
                let rare = if p == 50 { " cayley_hamilton" } else { "" };
                let body = format!(
                    "Section {}.{}: eigenvalue decomposition hamiltonian symplectic manifold spectral convergence{}.",
                    d, p, rare
                );
                pages.push(PageTextInput { page_num: p, body });
            }
            sconn
                .index_pages(&doc_hash, &title, pages, true)
                .expect("index pages");
        }
    }

    let sample_header = r#"{"version":1,"docHash":"bench_doc_00","currentPage":1}"#;
    let sample_page_json = r##"{"strokes":[{"id":"s1","pageId":"pdf:0","tool":"fine","color":"#1b1d21","size":2,"opacity":1,"multiply":false,"points":[[0.1,0.2,0.5],[0.3,0.4,0.6]],"createdAt":1700000000000}]}"##;

    // 1. Per-call temp-DB path (`*_in` & `search_fts*` which open fresh connection for temp paths)
    let t_per_write0 = Instant::now();
    for i in 0..200 {
        let upserts = vec![SqlPageAnnotation {
            page_id: format!("pdf:{}", i % 50),
            page_json: sample_page_json.to_string(),
        }];
        save_sidecar_delta_in(&wdb_path, "bench_doc_00", sample_header, &upserts, &[], 1700000000 + i as i64)
            .expect("save_sidecar_delta_in");
        upsert_library_doc_in(
            &wdb_path,
            &format!("bench_doc_{:02}", i % 20),
            &format!(r#"{{"docHash":"bench_doc_{:02}","title":"Doc {}"}}"#, i % 20, i % 20),
            1700000000 + i as i64,
            Some((i % 20) as f64),
        )
        .expect("upsert_library_doc_in");
    }
    let per_write_ms = t_per_write0.elapsed().as_secs_f64() * 1000.0;

    let t_per_read0 = Instant::now();
    let mut loaded_doc_ok = 0usize;
    for i in 0..100 {
        if load_library_doc_in(&wdb_path, &format!("bench_doc_{:02}", i % 20))
            .expect("load_library_doc_in")
            .is_some()
        {
            loaded_doc_ok += 1;
        }
    }
    let per_doc_read_ms = t_per_read0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(loaded_doc_ok, 100);

    let t_per_fts0 = Instant::now();
    let mut per_fts_hits = 0usize;
    for i in 0..100 {
        let hits = if i % 2 == 0 {
            search_fts(&sdb_path, "cayley_hamilton", 40).expect("search_fts")
        } else {
            search_fts_filtered(&sdb_path, "eigenvalue hamiltonian", 40, Some("bench_doc_07"))
                .expect("search_fts_filtered")
        };
        per_fts_hits += hits.len();
    }
    let per_fts_ms = t_per_fts0.elapsed().as_secs_f64() * 1000.0;

    // 2. Pooled WAL + prepare_cached path (`WorkspaceDbConn` & `SearchIndexConn` used in production)
    let mut wconn = WorkspaceDbConn::open(&wdb_path).expect("WorkspaceDbConn::open");
    let t_pool_write0 = Instant::now();
    for i in 0..200 {
        let upserts = vec![SqlPageAnnotation {
            page_id: format!("pdf:{}", i % 50),
            page_json: sample_page_json.to_string(),
        }];
        wconn
            .save_sidecar_delta("bench_doc_01", sample_header, &upserts, &[], 1700000000 + i as i64)
            .expect("wconn save_sidecar_delta");
        wconn
            .upsert_library_doc(
                &format!("bench_doc_{:02}", i % 20),
                &format!(r#"{{"docHash":"bench_doc_{:02}","title":"Doc {}"}}"#, i % 20, i % 20),
                1700000000 + i as i64,
                Some((i % 20) as f64),
            )
            .expect("wconn upsert_library_doc");
    }
    let pool_write_ms = t_pool_write0.elapsed().as_secs_f64() * 1000.0;

    let t_pool_read0 = Instant::now();
    for i in 0..100 {
        assert!(wconn
            .load_library_doc(&format!("bench_doc_{:02}", i % 20))
            .expect("wconn load_library_doc")
            .is_some());
    }
    let pool_doc_read_ms = t_pool_read0.elapsed().as_secs_f64() * 1000.0;
    drop(wconn);

    let mut sconn = SearchIndexConn::open(&sdb_path).expect("SearchIndexConn::open");
    let t_pool_fts0 = Instant::now();
    let mut pool_fts_hits = 0usize;
    for i in 0..100 {
        let hits = if i % 2 == 0 {
            sconn.search_fts("cayley_hamilton", 40).expect("sconn search_fts")
        } else {
            sconn
                .search_fts_filtered("eigenvalue hamiltonian", 40, Some("bench_doc_07"))
                .expect("sconn search_fts_filtered")
        };
        pool_fts_hits += hits.len();
    }
    let pool_fts_ms = t_pool_fts0.elapsed().as_secs_f64() * 1000.0;
    drop(sconn);

    assert_eq!(per_fts_hits, pool_fts_hits);
    println!(
        "[R-B1] workspace_db 200x(delta+upsert): per-call={:.2} ms vs WorkspaceDbConn(WAL+cached)={:.2} ms ({:.2}x)",
        per_write_ms,
        pool_write_ms,
        per_write_ms / pool_write_ms.max(0.001)
    );
    println!(
        "[R-B1] workspace_db 100x load_library_doc: per-call={:.2} ms vs WorkspaceDbConn={:.2} ms ({:.2}x)",
        per_doc_read_ms,
        pool_doc_read_ms,
        per_doc_read_ms / pool_doc_read_ms.max(0.001)
    );
    println!(
        "[R-B1] search_index 100x FTS5 global+filtered ({} hits): per-call={:.2} ms vs SearchIndexConn={:.2} ms ({:.2}x)",
        pool_fts_hits,
        per_fts_ms,
        pool_fts_ms,
        per_fts_ms / pool_fts_ms.max(0.001)
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(feature = "pdfium")]
#[test]
#[ignore]
fn bench_r_b2_simd_optical_filter() {
    use folio_lib::pdf_native::{apply_optical_filter_rgba_in_place, NativeOpticalPaint};

    // 4 MP (2048 x 2048 = 16 MB RGBA buffer)
    let mut rgba = vec![0xB4u8; 2048 * 2048 * 4];
    let smart_dark = NativeOpticalPaint {
        filter: Some("invert(0.91) hue-rotate(180deg) contrast(1.06)".to_string()),
        tint_overlay: None,
        tint_blend: None,
    };
    let warm = NativeOpticalPaint {
        filter: Some("sepia(0.18) brightness(0.98)".to_string()),
        tint_overlay: Some("rgba(255, 244, 218, 0.22)".to_string()),
        tint_blend: Some("multiply".to_string()),
    };

    let t_dark0 = Instant::now();
    for _ in 0..20 {
        apply_optical_filter_rgba_in_place(&mut rgba, &smart_dark);
    }
    let dark_ms = t_dark0.elapsed().as_secs_f64() * 1000.0;

    let t_warm0 = Instant::now();
    for _ in 0..20 {
        apply_optical_filter_rgba_in_place(&mut rgba, &warm);
    }
    let warm_ms = t_warm0.elapsed().as_secs_f64() * 1000.0;

    let mp_total = 4.0 * 20.0;
    println!(
        "[R-B2] simd_pixels 20x4MP (16MB) smartDark: {:.2} ms ({:.2} ms/frame, {:.1} MP/s)",
        dark_ms,
        dark_ms / 20.0,
        (mp_total * 1000.0) / dark_ms.max(0.001)
    );
    println!(
        "[R-B2] simd_pixels 20x4MP (16MB) warm+multiply: {:.2} ms ({:.2} ms/frame, {:.1} MP/s)",
        warm_ms,
        warm_ms / 20.0,
        (mp_total * 1000.0) / warm_ms.max(0.001)
    );
}

#[test]
#[ignore]
fn bench_r_b3_epub_native_streaming() {
    let dir = temp_bench_dir("rb3_epub_native");
    let epub_path = dir.join("bench_5mb.epub");
    let search_db_path = dir.join("epub_search.db");

    {
        let file = File::create(&epub_path).expect("create epub");
        let mut writer = ZipWriter::new(file);
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        writer.start_file("mimetype", stored).unwrap();
        writer.write_all(b"application/epub+zip").unwrap();

        writer.start_file("META-INF/container.xml", deflated).unwrap();
        writer
            .write_all(br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#)
            .unwrap();

        let mut manifest = String::from(
            r#"<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>"#,
        );
        let mut spine = String::new();
        let mut nav_items = String::new();

        let chapter_body = "<p>Spectral geometry and numerical linear algebra.</p>\n".repeat(400);
        for c in 0..20 {
            let fname = format!("ch{:02}.xhtml", c + 1);
            manifest.push_str(&format!(
                r#"<item id="ch{}" href="{}" media-type="application/xhtml+xml"/>"#,
                c, fname
            ));
            spine.push_str(&format!(r#"<itemref idref="ch{}"/>"#, c));
            nav_items.push_str(&format!(r#"<li><a href="{}">Chapter {}</a></li>"#, fname, c + 1));

            writer.start_file(format!("OEBPS/{}", fname), deflated).unwrap();
            writer
                .write_all(
                    format!(
                        r#"<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter {}</title></head><body><h1>Chapter {}</h1>{}</body></html>"#,
                        c + 1,
                        c + 1,
                        chapter_body
                    )
                    .as_bytes(),
                )
                .unwrap();
        }

        let img_buf = vec![0xA5u8; 480 * 1024];
        for im in 0..10 {
            let fname = format!("images/fig{:02}.png", im);
            manifest.push_str(&format!(
                r#"<item id="img{}" href="{}" media-type="image/png"/>"#,
                im, fname
            ));
            writer.start_file(format!("OEBPS/{}", fname), stored).unwrap();
            writer.write_all(&img_buf).unwrap();
        }

        writer.start_file("OEBPS/nav.xhtml", deflated).unwrap();
        writer
            .write_all(
                format!(
                    r#"<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>{}</ol></nav></body></html>"#,
                    nav_items
                )
                .as_bytes(),
            )
            .unwrap();

        writer.start_file("OEBPS/content.opf", deflated).unwrap();
        writer
            .write_all(
                format!(
                    r#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Synthetic 5MB Book</dc:title><dc:creator>Folio Bench</dc:creator><dc:language>en</dc:language></metadata><manifest>{}</manifest><spine>{}</spine></package>"#,
                    manifest, spine
                )
                .as_bytes(),
            )
            .unwrap();
        writer.finish().unwrap();
    }

    let t_insp0 = Instant::now();
    let pkg = inspect_epub_file(&epub_path).expect("inspect_epub_file");
    let inspect_ms = t_insp0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(pkg.spine.len(), 20);

    let t_read0 = Instant::now();
    let ch0 = read_epub_entry_from_file(&epub_path, "OEBPS/ch01.xhtml")
        .expect("read_epub_entry_from_file");
    let read_ch0_ms = t_read0.elapsed().as_secs_f64() * 1000.0;

    let t_idx0 = Instant::now();
    let indexed = index_epub_file_search(
        &epub_path,
        &search_db_path,
        "bench_epub_native_0",
        "Synthetic 5MB Book",
    )
    .expect("index_epub_file_search");
    let index_ms = t_idx0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(indexed, 20);

    println!(
        "[R-B3] epub_native 5MB EPUB (20ch + 10img): inspect_package={:.3} ms, read_entry(ch0, {} B)={:.3} ms, index_search(20ch)={:.3} ms",
        inspect_ms,
        ch0.len(),
        read_ch0_ms,
        index_ms
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(feature = "pdfium")]
fn build_synthetic_pdf(num_pages: usize) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(b"%PDF-1.4\n");
    let mut offsets: Vec<usize> = vec![0]; // obj 0 dummy

    // obj 1: Catalog
    offsets.push(buf.len());
    buf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    // obj 2: Pages
    offsets.push(buf.len());
    let kids: Vec<String> = (0..num_pages).map(|i| format!("{} 0 R", 4 + i * 2)).collect();
    buf.extend_from_slice(
        format!(
            "2 0 obj\n<< /Type /Pages /Count {} /Kids [{}] >>\nendobj\n",
            num_pages,
            kids.join(" ")
        )
        .as_bytes(),
    );

    // obj 3: Standard Type1 Font
    offsets.push(buf.len());
    buf.extend_from_slice(
        b"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    );

    // Page + Content pairs: obj (4 + 2*i), (5 + 2*i)
    for i in 0..num_pages {
        let page_id = 4 + i * 2;
        let content_id = 5 + i * 2;
        offsets.push(buf.len());
        buf.extend_from_slice(
            format!(
                "{} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >>\nendobj\n",
                page_id, content_id
            )
            .as_bytes(),
        );

        let stream = format!(
            "BT /F1 14 Tf 72 720 Td (Page {} - Spectral geometry and eigenvalue decomposition) Tj 0 -24 Td (Folio native PDFium benchmark synthetic text line.) Tj ET\n",
            i + 1
        );
        offsets.push(buf.len());
        buf.extend_from_slice(
            format!(
                "{} 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n",
                content_id,
                stream.len(),
                stream
            )
            .as_bytes(),
        );
    }

    let xref_offset = buf.len();
    buf.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len()).as_bytes());
    for off in offsets.iter().skip(1) {
        buf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
    }
    buf.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
            offsets.len(),
            xref_offset
        )
        .as_bytes(),
    );
    buf
}

#[cfg(feature = "pdfium")]
#[test]
#[ignore]
fn bench_r_b4_pdf_native_render_and_text() {
    use folio_lib::pdf_native::worker::{get_worker, RenderRgbaRequest};
    use folio_lib::pdf_native::NativeOpticalPaint;

    let dir = temp_bench_dir("rb4_pdfium");
    let pdf_path = dir.join("bench_10pages.pdf");
    let pdf_bytes = build_synthetic_pdf(10);
    fs::write(&pdf_path, &pdf_bytes).expect("write synthetic pdf");

    let worker = match get_worker(None) {
        Ok(w) => w,
        Err(err) => {
            println!("[R-B4] SKIPPED (PDFium unavailable: {})", err);
            let _ = fs::remove_dir_all(&dir);
            return;
        }
    };

    let doc_hash = "bench_pdfium_10p".to_string();
    let t_info0 = Instant::now();
    let info = worker
        .doc_info(doc_hash.clone(), pdf_path.clone(), false)
        .expect("pdfium doc_info");
    let doc_info_ms = t_info0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(info.num_pages, 10);

    let t_render0 = Instant::now();
    let mut total_bytes = 0usize;
    for page_num in 1..=10 {
        let bmp = worker
            .render_rgba(RenderRgbaRequest {
                doc_hash: doc_hash.clone(),
                path: pdf_path.clone(),
                page_num,
                target_width_px: 1200,
                rotation_deg: 0,
                clip: None,
                optical: Some(NativeOpticalPaint {
                    filter: Some("invert(0.91) hue-rotate(180deg)".to_string()),
                    tint_overlay: None,
                    tint_blend: None,
                }),
                max_pixels: None,
                safe_mode: false,
            })
            .expect("pdfium render_rgba");
        total_bytes += bmp.len();
    }
    let render_10p_ms = t_render0.elapsed().as_secs_f64() * 1000.0;

    let t_text0 = Instant::now();
    let mut total_spans = 0usize;
    for page_num in 1..=10 {
        let spans = worker
            .text_spans(doc_hash.clone(), pdf_path.clone(), page_num, 0)
            .expect("pdfium text_spans");
        total_spans += spans.len();
    }
    let text_10p_ms = t_text0.elapsed().as_secs_f64() * 1000.0;

    worker.evict(doc_hash);
    println!(
        "[R-B4] pdf_native (10p @ 1200px + optical filter): doc_info={:.2} ms, render_10p={:.2} ms ({:.2} ms/p, {} bytes), text_spans_10p={:.2} ms ({} spans)",
        doc_info_ms,
        render_10p_ms,
        render_10p_ms / 10.0,
        total_bytes,
        text_10p_ms,
        total_spans
    );

    let _ = fs::remove_dir_all(&dir);
}
