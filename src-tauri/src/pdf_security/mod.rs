mod epub_scan;
mod pdf_tokens;

pub use epub_scan::scan_epub_file_security;

use crate::pdf_store::resolve_pdf_source_path;
use crate::validate_doc_hash;
use pdf_tokens::{
    detect_polyglot_prefix, finalize_current_obj, find_pdf_header_offset,
    find_trailing_bytes_after_eof, resolve_open_action_refs, scan_window_tokens, TokenScanState,
    HEADER_PROBE_BYTES, MAX_FULL_SCAN_BYTES, SCAN_CHUNK_BYTES, SCAN_OVERLAP_BYTES,
    TAIL_PROBE_BYTES,
};
use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Instant;
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PdfSecurityFinding {
    pub code: String,
    pub severity: String, // "high" | "warning" | "info"
    pub title: String,
    pub detail: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfSecurityReport {
    pub risk_level: String, // "safe" | "caution" | "high"
    pub pdf_version: Option<String>,
    pub has_eof: bool,
    pub leading_bytes: usize,
    pub trailing_bytes: u64,
    pub is_encrypted: bool,
    pub obfuscated_names: usize,
    pub scanned_bytes: u64,
    pub total_bytes: u64,
    pub elapsed_ms: u64,
    pub findings: Vec<PdfSecurityFinding>,
}

struct ScanReportInput {
    counts: HashMap<&'static str, usize>,
    pdf_version: Option<String>,
    polyglot_reason: Option<&'static str>,
    has_eof: bool,
    leading_bytes: usize,
    trailing_bytes: u64,
    trailing_exec_reason: Option<&'static str>,
    obfuscated_names: usize,
    risky_ext_hits: usize,
    unc_hits: usize,
    scanned_bytes: u64,
    total_bytes: u64,
    elapsed_ms: u64,
}

fn build_report(input: ScanReportInput) -> PdfSecurityReport {
    let ScanReportInput {
        counts,
        pdf_version,
        polyglot_reason,
        has_eof,
        leading_bytes,
        trailing_bytes,
        trailing_exec_reason,
        obfuscated_names,
        risky_ext_hits,
        unc_hits,
        scanned_bytes,
        total_bytes,
        elapsed_ms,
    } = input;
    let mut findings = Vec::new();
    let mut push = |code: &str, severity: &str, title: &str, detail: &str, count: usize| {
        findings.push(PdfSecurityFinding {
            code: code.to_string(),
            severity: severity.to_string(),
            title: title.to_string(),
            detail: detail.to_string(),
            count,
        });
    };

    if let Some(reason) = polyglot_reason {
        push(
            "polyglot_prefix",
            "high",
            "Polyglot Header Detected",
            reason,
            1,
        );
    }
    if let Some(reason) = trailing_exec_reason {
        push(
            "trailing_executable_payload",
            "high",
            "Executable / Archive Appended After %%EOF",
            reason,
            trailing_bytes as usize,
        );
    }
    if let Some(&c) = counts.get("launch") {
        push(
            "launch",
            "high",
            "External Launch Action",
            "Contains /Launch actions that can attempt to run external commands or programs.",
            c,
        );
    }
    if let Some(&c) = counts.get("javascript") {
        push(
            "javascript",
            "high",
            "Embedded JavaScript",
            "Contains /JavaScript or /JS entries. Folio disables PDF script evaluation.",
            c,
        );
    }
    if let Some(&c) = counts.get("exploit_decode_parms") {
        push(
            "exploit_decode_parms",
            "high",
            "Suspicious Stream Predictor Parameters",
            "Stream /DecodeParms specifies out-of-spec /Colors or /BitsPerComponent values associated with integer-overflow exploits.",
            c,
        );
    }
    if let Some(&c) = counts.get("filter_chain_bomb") {
        push(
            "filter_chain_bomb",
            "high",
            "Excessive Chained Stream Filters",
            "Stream chains 5 or more compression filters, a pattern used in parser decompression bombs.",
            c,
        );
    }
    if let Some(&c) = counts.get("decompression_bomb") {
        push(
            "decompression_bomb",
            "high",
            "Decompression Bomb Suspected",
            "Compressed object stream expanded more than 100x its raw size (>512 KiB), matching a zip-bomb DoS pattern.",
            c,
        );
    }
    if let Some(&c) = counts.get("nesting_bomb") {
        push(
            "nesting_bomb",
            "high",
            "Deeply Nested Structure (DoS Risk)",
            "PDF dictionaries/arrays nest deeper than 96 levels, a pattern used to crash recursive parsers.",
            c,
        );
    }
    if let Some(&c) = counts.get("embedded_executable_payload") {
        push(
            "embedded_executable_payload",
            "high",
            "Embedded Executable / Script Payload",
            "An embedded attachment stream contains executable binary or active script magic headers (PE/ELF/Mach-O/LNK/CAB/script).",
            c,
        );
    }
    if let Some(&c) = counts.get("dangerous_uri_scheme") {
        push(
            "dangerous_uri_scheme",
            "high",
            "Dangerous URI Scheme",
            "Contains hyperlink URI using javascript:, vbscript:, data:text/html, or Windows protocol handlers (ms-msdt:, search-ms:).",
            c,
        );
    }
    if unc_hits > 0 {
        push(
            "unc_or_file_uri",
            "high",
            "Remote SMB / file:// Reference",
            "Contains network share or non-local file:// URIs that could leak credentials if opened.",
            unc_hits,
        );
    }
    if risky_ext_hits > 0 && counts.contains_key("embedded_file") {
        push(
            "risky_embedded_ext",
            "high",
            "Executable Attachment Name",
            "Embedded file references include a potentially executable extension (.exe, .ps1, .bat, etc.).",
            risky_ext_hits,
        );
    }

    if obfuscated_names > 0 {
        push(
            "obfuscated_name",
            "high",
            "Hex-Obfuscated PDF Keywords",
            "Dangerous dictionary keys use #XX hex encoding, a technique used to evade security scanners.",
            obfuscated_names,
        );
    }
    if let Some(&c) = counts.get("jbig2") {
        if pdf_version.is_none() || !has_eof || trailing_bytes > 1024 || obfuscated_names > 0 {
            push(
                "jbig2_suspicious_structure",
                "high",
                "JBIG2 Stream with Malformed Structure",
                "Combines /JBIG2Decode compression with structural anomalies (missing header/EOF, trailing payload, or hex-obfuscated keys).",
                c,
            );
        }
    }
    if let Some(&c) = counts.get("xfa") {
        push(
            "xfa",
            "warning",
            "XFA Dynamic Form",
            "Contains XML Forms Architecture data. Folio disables XFA rendering for safety.",
            c,
        );
    }
    if let Some(&c) = counts.get("open_action") {
        push(
            "open_action",
            "warning",
            "Automatic OpenAction",
            "Specifies an action to trigger automatically when the PDF is opened.",
            c,
        );
    }
    if let Some(&c) = counts.get("additional_actions") {
        push(
            "additional_actions",
            "warning",
            "Triggered Additional Actions (/AA)",
            "Defines event-triggered actions on page view or document focus.",
            c,
        );
    }
    if let Some(&c) = counts.get("submit_form") {
        push(
            "submit_form",
            "warning",
            "Form Data Submission / Import",
            "Contains /SubmitForm or /ImportData actions that can send data externally.",
            c,
        );
    }
    if let Some(&c) = counts.get("remote_goto") {
        push(
            "remote_goto",
            "warning",
            "Remote / Embedded Navigation",
            "Contains /GoToR or /GoToE references targeting external or embedded documents.",
            c,
        );
    }
    if let Some(&c) = counts.get("objstm_overflow") {
        push(
            "objstm_overflow",
            "high",
            "Unscanned Compressed Object Stream",
            "One or more /ObjStm streams exceeded inflation limits or failed zlib decoding, preventing full inspection.",
            c,
        );
    }
    if let Some(&c) = counts.get("embedded_file") {
        push(
            "embedded_file",
            "warning",
            "Embedded File Attachments",
            "Contains embedded files or file specifications inside the PDF container.",
            c,
        );
    }
    if let Some(&c) = counts.get("rich_media") {
        push(
            "rich_media",
            "warning",
            "Rich Media / Multimedia",
            "Contains legacy /RichMedia, /Movie, or /Sound streams.",
            c,
        );
    }
    if let Some(&c) = counts.get("jbig2") {
        push(
            "jbig2",
            "info",
            "JBIG2 Image Stream",
            "Uses /JBIG2Decode scanned-page compression (standard in scanned books; rendered inside Folio's OS sandbox).",
            c,
        );
    }
    if pdf_version.is_none() {
        push(
            "missing_header",
            "warning",
            "Missing %PDF- Header",
            "File header does not start with a standard %PDF- version signature within the first 1 KB.",
            1,
        );
    }
    if !has_eof {
        push(
            "missing_eof",
            "warning",
            "Missing %%EOF Trailer",
            "File tail lacks a standard %%EOF marker; the PDF may be truncated or malformed.",
            1,
        );
    } else if trailing_bytes > 1024 {
        push(
            "trailing_payload",
            "warning",
            "Trailing Data After %%EOF",
            "Significant non-whitespace data appears after the final %%EOF marker.",
            trailing_bytes as usize,
        );
    }

    let is_encrypted = counts.contains_key("encrypted");
    if is_encrypted {
        push(
            "encrypted",
            "info",
            "Encrypted PDF",
            "Document uses PDF encryption / permissions dictionary.",
            counts["encrypted"],
        );
    }
    if let Some(&c) = counts.get("acro_form") {
        push(
            "acro_form",
            "info",
            "Interactive Form (/AcroForm)",
            "Document defines fillable PDF form fields.",
            c,
        );
    }
    if let Some(&c) = counts.get("open_action_dest") {
        push(
            "open_action_dest",
            "info",
            "Initial View Destination (/OpenAction)",
            "Document opens to a specific page or zoom level (standard viewer destination array).",
            c,
        );
    }
    if let Some(&c) = counts.get("embedded_mathml") {
        push(
            "embedded_mathml",
            "info",
            "MathML Equation Supplements",
            "Contains verified W3C MathML XML accessibility supplements (such as Microsoft Word equations). Folio does not execute attachments.",
            c,
        );
    }
    if let Some(&c) = counts.get("objstm_budget_capped") {
        push(
            "objstm_budget_capped",
            "info",
            "Large Object Stream Count Capped",
            "Document exceeded the bounded /ObjStm scan budget; remaining streams were skipped for performance.",
            c,
        );
    }
    if scanned_bytes < total_bytes {
        let scanned_mb = scanned_bytes as f64 / (1024.0 * 1024.0);
        let total_mb = total_bytes as f64 / (1024.0 * 1024.0);
        push(
            "partial_scan",
            "warning",
            "Partial Pre-Parse Scan (Large File)",
            &format!(
                "Scanned the first {:.1} MB of {:.1} MB (plus header and tail probes). Content in the middle section was not statically inspected.",
                scanned_mb, total_mb
            ),
            1,
        );
    }
    if let Some(&c) = counts.get("external_uri") {
        push(
            "external_uri",
            "info",
            "External Hyperlinks (/URI)",
            "Document contains clickable external web links.",
            c,
        );
    }

    let risk_level = if findings.iter().any(|f| f.severity == "high") {
        "high"
    } else if findings.iter().any(|f| f.severity == "warning") {
        "caution"
    } else {
        "safe"
    }
    .to_string();

    PdfSecurityReport {
        risk_level,
        pdf_version,
        has_eof,
        leading_bytes,
        trailing_bytes,
        is_encrypted,
        obfuscated_names,
        scanned_bytes,
        total_bytes,
        elapsed_ms,
        findings,
    }
}

#[allow(dead_code)]
pub fn scan_pdf_bytes_security(bytes: &[u8]) -> PdfSecurityReport {
    let start = Instant::now();
    let total_bytes = bytes.len() as u64;

    let (leading_bytes, pdf_version) = match find_pdf_header_offset(bytes) {
        Some((off, ver)) => (off, if ver.is_empty() { None } else { Some(ver) }),
        None => (0, None),
    };
    let polyglot_reason = if leading_bytes > 0 {
        detect_polyglot_prefix(&bytes[..leading_bytes])
    } else {
        None
    };

    let tail_start = bytes.len().saturating_sub(TAIL_PROBE_BYTES);
    let (has_eof, trailing_bytes, trailing_exec_reason) =
        find_trailing_bytes_after_eof(&bytes[tail_start..]);

    let mut counts = HashMap::new();
    let mut obfuscated_names = 0usize;
    let mut risky_ext_hits = 0usize;
    let mut unc_hits = 0usize;
    let mut scan_state = TokenScanState::default();
    let _ = scan_window_tokens(
        bytes,
        bytes.len(),
        &mut scan_state,
        &mut counts,
        &mut obfuscated_names,
        &mut risky_ext_hits,
        &mut unc_hits,
    );
    finalize_current_obj(&mut scan_state, &mut counts);
    resolve_open_action_refs(&scan_state, &mut counts);

    build_report(ScanReportInput {
        counts,
        pdf_version,
        polyglot_reason,
        has_eof,
        leading_bytes,
        trailing_bytes,
        trailing_exec_reason,
        obfuscated_names,
        risky_ext_hits,
        unc_hits,
        scanned_bytes: total_bytes,
        total_bytes,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

pub fn scan_pdf_file_security(path: &Path) -> Result<PdfSecurityReport, String> {
    let start = Instant::now();
    let mut file = File::open(path).map_err(|e| format!("Failed opening PDF for scan: {}", e))?;
    let total_bytes = file.metadata().map_err(|e| e.to_string())?.len();

    let probe_len = (total_bytes as usize).min(HEADER_PROBE_BYTES);
    let mut header_buf = vec![0u8; probe_len];
    file.read_exact(&mut header_buf)
        .map_err(|e| format!("Failed reading PDF header: {}", e))?;
    let (leading_bytes, pdf_version) = match find_pdf_header_offset(&header_buf) {
        Some((off, ver)) => (off, if ver.is_empty() { None } else { Some(ver) }),
        None => (0, None),
    };
    let polyglot_reason = if leading_bytes > 0 {
        detect_polyglot_prefix(&header_buf[..leading_bytes])
    } else {
        None
    };

    let tail_len = (total_bytes as usize).min(TAIL_PROBE_BYTES);
    let mut tail_buf = vec![0u8; tail_len];
    file.seek(SeekFrom::Start(total_bytes.saturating_sub(tail_len as u64)))
        .map_err(|e| e.to_string())?;
    file.read_exact(&mut tail_buf)
        .map_err(|e| format!("Failed reading PDF tail: {}", e))?;
    let (has_eof, trailing_bytes, trailing_exec_reason) =
        find_trailing_bytes_after_eof(&tail_buf);

    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut counts = HashMap::new();
    let mut obfuscated_names = 0usize;
    let mut risky_ext_hits = 0usize;
    let mut unc_hits = 0usize;
    let mut scan_state = TokenScanState::default();
    let mut window_buf = vec![0u8; SCAN_OVERLAP_BYTES + SCAN_CHUNK_BYTES];
    let mut buffered_len = 0usize;
    let mut scanned_bytes = 0u64;
    let cap = total_bytes.min(MAX_FULL_SCAN_BYTES);

    loop {
        let space = window_buf.len().saturating_sub(buffered_len);
        let remaining = cap.saturating_sub(scanned_bytes) as usize;
        let to_read = space.min(remaining);
        let n = if to_read > 0 {
            file.read(&mut window_buf[buffered_len..buffered_len + to_read])
                .map_err(|e| format!("Failed streaming PDF security scan: {}", e))?
        } else {
            0
        };
        buffered_len += n;
        scanned_bytes += n as u64;
        let is_final = n == 0 || scanned_bytes >= cap;
        if buffered_len == 0 {
            break;
        }
        let process_until = if is_final {
            buffered_len
        } else {
            buffered_len.saturating_sub(SCAN_OVERLAP_BYTES)
        };
        let consumed = scan_window_tokens(
            &window_buf[..buffered_len],
            process_until,
            &mut scan_state,
            &mut counts,
            &mut obfuscated_names,
            &mut risky_ext_hits,
            &mut unc_hits,
        );
        let leftover = buffered_len.saturating_sub(consumed);
        if leftover > 0 {
            window_buf.copy_within(consumed..buffered_len, 0);
        }
        buffered_len = leftover;
        if is_final && buffered_len == 0 {
            break;
        }
    }
    finalize_current_obj(&mut scan_state, &mut counts);
    resolve_open_action_refs(&scan_state, &mut counts);

    Ok(build_report(ScanReportInput {
        counts,
        pdf_version,
        polyglot_reason,
        has_eof,
        leading_bytes,
        trailing_bytes,
        trailing_exec_reason,
        obfuscated_names,
        risky_ext_hits,
        unc_hits,
        scanned_bytes,
        total_bytes,
        elapsed_ms: start.elapsed().as_millis() as u64,
    }))
}

#[tauri::command]
pub async fn scan_pdf_security(
    app: AppHandle,
    doc_hash: String,
) -> Result<PdfSecurityReport, String> {
    validate_doc_hash(&doc_hash)?;
    let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
        return Err("Document file not found for security scan".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut f = File::open(&path).map_err(|e| format!("Failed opening file for scan: {}", e))?;
        let mut probe = [0u8; 1024];
        let n = f.read(&mut probe).unwrap_or(0);
        drop(f);
        let starts_zip = n >= 4 && probe[..n].starts_with(b"PK\x03\x04");
        let has_pdf_magic = n >= 5 && probe[..n].windows(5).any(|w| w == b"%PDF-");
        if starts_zip && !has_pdf_magic {
            scan_epub_file_security(&path)
        } else {
            scan_pdf_file_security(&path)
        }
    })
    .await
    .map_err(|e| format!("Document security scan task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_pdf_reports_safe_and_detects_version() {
        let data = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /URI (https://arxiv.org) >>\nendobj\n%%EOF\n";
        let report = scan_pdf_bytes_security(data);
        assert_eq!(report.risk_level, "safe");
        assert_eq!(report.pdf_version.as_deref(), Some("1.7"));
        assert!(report.has_eof);
        assert_eq!(report.trailing_bytes, 0);
        assert!(report.findings.iter().any(|f| f.code == "external_uri"));
    }

    #[test]
    fn detects_hex_obfuscated_js_launch_and_xfa() {
        let data = b"%PDF-1.7\n<< /J#61vaScript 1 0 R /O#70enAction 2 0 R /L#61unch 3 0 R /XFA 4 0 R >>\n%%EOF";
        let report = scan_pdf_bytes_security(data);
        assert_eq!(report.risk_level, "high");
        assert_eq!(report.obfuscated_names, 3);
        assert!(report.findings.iter().any(|f| f.code == "javascript"));
        assert!(report.findings.iter().any(|f| f.code == "open_action"));
        assert!(report.findings.iter().any(|f| f.code == "launch"));
        assert!(report.findings.iter().any(|f| f.code == "xfa"));
    }

    #[test]
    fn detects_polyglot_header_unc_links_and_trailing_payload() {
        let mut data = b"MZ\x90\x00%PDF-1.4\n<< /URI (file://attacker/share/a.pdf) /EmbeddedFile (dropper.exe) >>\n%%EOF\n".to_vec();
        data.extend(vec![b'X'; 1500]);
        let report = scan_pdf_bytes_security(&data);
        assert_eq!(report.risk_level, "high");
        assert!(report.findings.iter().any(|f| f.code == "polyglot_prefix"));
        assert!(report.findings.iter().any(|f| f.code == "unc_or_file_uri"));
        assert!(report.findings.iter().any(|f| f.code == "risky_embedded_ext"));
        assert!(report.findings.iter().any(|f| f.code == "trailing_payload"));
    }

    #[test]
    fn streaming_file_scan_matches_in_memory_scan() {
        let dir = std::env::temp_dir().join(format!("folio_sec_scan_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("sample.pdf");

        let mut payload = b"%PDF-1.6\n".to_vec();
        payload.extend(vec![b' '; SCAN_CHUNK_BYTES - 10]);
        // Split /JavaScript across the 256 KiB chunk boundary
        payload.extend_from_slice(b"/JavaScript << /OpenAction >>\n%%EOF");
        std::fs::write(&file_path, &payload).unwrap();

        let report = scan_pdf_file_security(&file_path).unwrap();
        assert_eq!(report.risk_level, "high");
        assert!(report.findings.iter().any(|f| f.code == "javascript"));
        assert!(report.findings.iter().any(|f| f.code == "open_action"));
        assert!(report.has_eof);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignores_binary_streams_prose_urls_and_benign_open_action_arrays() {
        let mut pdf = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /OpenAction [0 /Fit] /URI (https://example.com/JS/guide) >>\nendobj\n".to_vec();
        pdf.extend_from_slice(b"2 0 obj\n<< /Length 120 >>\nstream\n");
        pdf.extend_from_slice(b"\\\\random123\\noise /JS /AA /J#61vaScript /Launch file://fake.host/x payload.exe\n");
        pdf.extend_from_slice(b"endstream\nendobj\n");
        pdf.extend_from_slice(b"3 0 obj\n<< >>\nstream\n(Executable (.exe) AB \\ CD)\nendstream\nendobj\n%%EOF\n");

        let report = scan_pdf_bytes_security(&pdf);
        assert_eq!(report.risk_level, "safe");
        assert!(!report.findings.iter().any(|f| f.severity == "high" || f.severity == "warning"));
        assert!(report.findings.iter().any(|f| f.code == "open_action_dest" && f.severity == "info"));
    }

    #[test]
    fn scans_flate_compressed_objstm_and_flags_missing_header() {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;

        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(b"1 0 << /S /JavaScript /JS (app.alert(1)) >>").unwrap();
        let compressed = enc.finish().unwrap();

        let mut pdf = format!(
            "%PDF-1.7\n2 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /N 1 /First 4 /Length {} >>\nstream\n",
            compressed.len()
        )
        .into_bytes();
        pdf.extend_from_slice(&compressed);
        pdf.extend_from_slice(b"\nendstream\nendobj\n%%EOF\n");

        let report = scan_pdf_bytes_security(&pdf);
        assert_eq!(report.risk_level, "high");
        assert!(report.findings.iter().any(|f| f.code == "javascript"));

        let no_header = b"1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
        let no_header_report = scan_pdf_bytes_security(no_header);
        assert_eq!(no_header_report.risk_level, "caution");
        assert!(no_header_report.findings.iter().any(|f| f.code == "missing_header"));
    }

    #[test]
    fn allows_verified_word_mathml_supplements_but_flags_fake_or_mixed_attachments() {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;

        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(
            br#"<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>"#,
        )
        .unwrap();
        let math_z = enc.finish().unwrap();

        let mut clean = format!(
            "%PDF-1.7\n1 0 obj\n<</Type/EmbeddedFile/Subtype/application#2Fmathml+xml/Filter/FlateDecode/Length {}>>\nstream\n",
            math_z.len()
        )
        .into_bytes();
        clean.extend_from_slice(&math_z);
        clean.extend_from_slice(
            b"\nendstream\nendobj\n2 0 obj\n<</Type/Filespec/F(equation-1.xml) /UF(equation-1.xml) /EF<</F 1 0 R>>/AFRelationship/Supplement>>\nendobj\n%%EOF\n",
        );
        let clean_report = scan_pdf_bytes_security(&clean);
        assert_eq!(clean_report.risk_level, "safe");
        assert!(clean_report
            .findings
            .iter()
            .any(|f| f.code == "embedded_mathml" && f.severity == "info"));
        assert!(!clean_report.findings.iter().any(|f| f.code == "embedded_file"));

        let spoofed = b"%PDF-1.7\n1 0 obj\n<</Type/EmbeddedFile/Subtype/application#2Fmathml+xml/Length 4>>\nstream\nMZ\x90\x00\nendstream\nendobj\n%%EOF\n";
        let spoof_report = scan_pdf_bytes_security(spoofed);
        assert_eq!(spoof_report.risk_level, "high");
        assert!(spoof_report
            .findings
            .iter()
            .any(|f| f.code == "embedded_file" && f.severity == "warning"));
        assert!(spoof_report
            .findings
            .iter()
            .any(|f| f.code == "embedded_executable_payload" && f.severity == "high"));

        let xxe = b"%PDF-1.7\n1 0 obj\n<</Type/EmbeddedFile/Subtype/application#2Fmathml+xml/Length 60>>\nstream\n<!DOCTYPE math [<!ENTITY x SYSTEM \"a\">]><math>&x;</math>\nendstream\nendobj\n%%EOF\n";
        let xxe_report = scan_pdf_bytes_security(xxe);
        assert_eq!(xxe_report.risk_level, "caution");
        assert!(xxe_report.findings.iter().any(|f| f.code == "embedded_file"));
    }

    #[test]
    fn catches_hex_encoded_uris_and_avoids_prose_false_positives() {
        // Hex-encoded /URI (file://attacker/share) and javascript: URI scheme
        let hex_attack = b"%PDF-1.7\n<< /URI <66696c653a2f2f61747461636b65722f78> >>\n%%EOF";
        let hex_report = scan_pdf_bytes_security(hex_attack);
        assert_eq!(hex_report.risk_level, "high");
        assert!(hex_report.findings.iter().any(|f| f.code == "unc_or_file_uri"));

        let js_uri = b"%PDF-1.7\n<< /URI (javascript:alert(1)) >>\n%%EOF";
        let js_uri_report = scan_pdf_bytes_security(js_uri);
        assert_eq!(js_uri_report.risk_level, "high");
        assert!(js_uri_report.findings.iter().any(|f| f.code == "dangerous_uri_scheme"));

        let hex_js_uri = b"%PDF-1.7\n<< /URI <6a6176617363726970743a616c657274283129> >>\n%%EOF";
        assert!(scan_pdf_bytes_security(hex_js_uri)
            .findings
            .iter()
            .any(|f| f.code == "dangerous_uri_scheme"));

        // Benign LaTeX line breaks + prose mentioning .exe alongside an unrelated embedded file
        let clean_book = b"%PDF-1.7\n1 0 obj\n<< /Title (a\\\\row\\\\col and notepad.exe guide file://example.com) /Type /EmbeddedFile >>\nendobj\n%%EOF";
        let clean_report = scan_pdf_bytes_security(clean_book);
        assert!(!clean_report.findings.iter().any(|f| f.severity == "high"));
        assert!(!clean_report.findings.iter().any(|f| f.code == "unc_or_file_uri"));
        assert!(!clean_report.findings.iter().any(|f| f.code == "risky_embedded_ext"));

        // Shell shebang polyglot
        let polyglot = b"#!/bin/sh\n%PDF-1.7\n%%EOF";
        let poly_report = scan_pdf_bytes_security(polyglot);
        assert_eq!(poly_report.risk_level, "high");
        assert!(poly_report.findings.iter().any(|f| f.code == "polyglot_prefix"));

        // Dictionary nesting depth bomb (>96 levels)
        let mut bomb = b"%PDF-1.7\n1 0 obj\n".to_vec();
        for _ in 0..100 {
            bomb.extend_from_slice(b"<< ");
        }
        for _ in 0..100 {
            bomb.extend_from_slice(b">> ");
        }
        bomb.extend_from_slice(b"\nendobj\n%%EOF");
        let bomb_report = scan_pdf_bytes_security(&bomb);
        assert_eq!(bomb_report.risk_level, "high");
        assert!(bomb_report.findings.iter().any(|f| f.code == "nesting_bomb"));

        // Decompression bomb (>100x ratio, >=512 KiB inflated)
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;
        let mut zenc = ZlibEncoder::new(Vec::new(), Compression::best());
        zenc.write_all(&vec![b'A'; 600 * 1024]).unwrap();
        let zbytes = zenc.finish().unwrap();
        let mut zbomb = format!(
            "%PDF-1.7\n2 0 obj\n<< /Type /ObjStm /Filter /FlateDecode /Length {} >>\nstream\n",
            zbytes.len()
        )
        .into_bytes();
        zbomb.extend_from_slice(&zbytes);
        zbomb.extend_from_slice(b"\nendstream\nendobj\n%%EOF");
        let zbomb_report = scan_pdf_bytes_security(&zbomb);
        assert_eq!(zbomb_report.risk_level, "high");
        assert!(zbomb_report.findings.iter().any(|f| f.code == "decompression_bomb"));
    }

    #[test]
    fn resolves_benign_indirect_open_action_goto_and_blocks_shadowing_and_escalations() {
        // Adobe InDesign / Stewart Calculus pattern: indirect /OpenAction pointing to pure /S /GoTo
        let stewart = b"%PDF-1.4\n\
25020 0 obj<</Type/Catalog/OpenAction 25032 0 R/Pages 1570 0 R>>\nendobj\n\
25032 0 obj<</D[ 25048 0 R/Fit]/S/GoTo>>\nendobj\n%%EOF\n";
        let r_clean = scan_pdf_bytes_security(stewart);
        assert_eq!(r_clean.risk_level, "safe");
        assert!(r_clean
            .findings
            .iter()
            .any(|f| f.code == "open_action_dest" && f.severity == "info"));
        assert!(!r_clean.findings.iter().any(|f| f.code == "open_action"));

        // Indirect /OpenAction with /Next chained action MUST stay flagged as warning
        let chained = b"%PDF-1.4\n\
1 0 obj<</Type/Catalog/OpenAction 2 0 R>>endobj\n\
2 0 obj<</D[ 3 0 R/Fit]/S/GoTo/Next 4 0 R>>endobj\n%%EOF\n";
        let r_chained = scan_pdf_bytes_security(chained);
        assert_eq!(r_chained.risk_level, "caution");
        assert!(r_chained.findings.iter().any(|f| f.code == "open_action"));

        // Incremental-update shadowing attack: clean 2 0 obj followed by malicious 2 0 obj
        let shadowed = b"%PDF-1.4\n\
1 0 obj<</Type/Catalog/OpenAction 2 0 R>>endobj\n\
2 0 obj<</D[ 3 0 R/Fit]/S/GoTo>>endobj\n\
2 0 obj<</S/JavaScript/JS(app.alert(1))>>endobj\n%%EOF\n";
        let r_shadowed = scan_pdf_bytes_security(shadowed);
        assert_eq!(r_shadowed.risk_level, "high");
        assert!(r_shadowed.findings.iter().any(|f| f.code == "open_action"));
        assert!(r_shadowed.findings.iter().any(|f| f.code == "javascript"));

        // Hex-obfuscated keyword alone escalates to high
        let obf = b"%PDF-1.7\n1 0 obj << /O#70enAction << /S /GoTo /D [0 /Fit] >> >> endobj\n%%EOF\n";
        let r_obf = scan_pdf_bytes_security(obf);
        assert_eq!(r_obf.risk_level, "high");
        assert!(r_obf
            .findings
            .iter()
            .any(|f| f.code == "obfuscated_name" && f.severity == "high"));

        // Inline benign /OpenAction << /S /GoTo /D [0 /Fit] >> is also safe info
        let inline_goto =
            b"%PDF-1.7\n1 0 obj << /Type /Catalog /OpenAction << /S /GoTo /D [0 /Fit] >> >> endobj\n%%EOF\n";
        let r_inline = scan_pdf_bytes_security(inline_goto);
        assert_eq!(r_inline.risk_level, "safe");
        assert!(r_inline
            .findings
            .iter()
            .any(|f| f.code == "open_action_dest" && f.severity == "info"));
        assert!(!r_inline.findings.iter().any(|f| f.code == "open_action"));

        // Standalone well-formed JBIG2 (scanned textbooks) stays safe/info, while JBIG2 + trailing payload escalates to high
        let jbig_clean = b"%PDF-1.7\n1 0 obj << /Filter /JBIG2Decode >> endobj\n%%EOF\n";
        let r_jbig_clean = scan_pdf_bytes_security(jbig_clean);
        assert_eq!(r_jbig_clean.risk_level, "safe");
        assert!(r_jbig_clean
            .findings
            .iter()
            .any(|f| f.code == "jbig2" && f.severity == "info"));

        let mut jbig_evil = b"%PDF-1.7\n1 0 obj << /Filter /JBIG2Decode >> endobj\n%%EOF\n".to_vec();
        jbig_evil.extend_from_slice(&vec![b'X'; 2048]);
        let r_jbig_evil = scan_pdf_bytes_security(&jbig_evil);
        assert_eq!(r_jbig_evil.risk_level, "high");
        assert!(r_jbig_evil
            .findings
            .iter()
            .any(|f| f.code == "jbig2_suspicious_structure" && f.severity == "high"));

        // Trailing executable magic after %%EOF escalates to high
        let mut trail_exe = b"%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n".to_vec();
        trail_exe.extend_from_slice(b"MZ\x90\x00\x03\x00\x00\x00");
        let r_trail_exe = scan_pdf_bytes_security(&trail_exe);
        assert_eq!(r_trail_exe.risk_level, "high");
        assert!(r_trail_exe
            .findings
            .iter()
            .any(|f| f.code == "trailing_executable_payload" && f.severity == "high"));
    }

    #[test]
    fn epub_scanner_probes_past_entry_64_and_avoids_namespace_false_positives() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;
        use zip::ZipWriter;

        let dir = std::env::temp_dir().join(format!("folio_epub_sec_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // 1. Clean EPUB with standard XML namespaces and <pre><script> code sample
        let clean_path = dir.join("clean.epub");
        {
            let f = File::create(&clean_path).unwrap();
            let mut w = ZipWriter::new(f);
            let opt = SimpleFileOptions::default();
            w.start_file("mimetype", opt).unwrap();
            w.write_all(b"application/epub+zip").unwrap();
            w.start_file("OEBPS/content.opf", opt).unwrap();
            w.write_all(br#"<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Clean</dc:title></metadata></package>"#).unwrap();
            w.start_file("OEBPS/ch1.xhtml", opt).unwrap();
            w.write_all(br#"<html xmlns="http://www.w3.org/1999/xhtml"><body><pre><code><script>console.log(1)</script></code></pre></body></html>"#).unwrap();
            w.finish().unwrap();
        }
        let clean_report = scan_epub_file_security(&clean_path).unwrap();
        assert_eq!(clean_report.risk_level, "safe");
        assert!(!clean_report.findings.iter().any(|f| f.code == "external_uri"));
        assert!(!clean_report.findings.iter().any(|f| f.code == "epub_scripts"));

        // 2. Hidden PE executable at entry #70 must be caught as high risk
        let evil_path = dir.join("evil70.epub");
        {
            let f = File::create(&evil_path).unwrap();
            let mut w = ZipWriter::new(f);
            let opt = SimpleFileOptions::default();
            for i in 0..70 {
                w.start_file(format!("OEBPS/pad_{}.txt", i), opt).unwrap();
                w.write_all(b"benign").unwrap();
            }
            w.start_file("OEBPS/blob.bin", opt).unwrap();
            w.write_all(b"MZ\x90\x00\x03\x00\x00\x00").unwrap();
            w.start_file("OEBPS/real.xhtml", opt).unwrap();
            w.write_all(br#"<html><body><a href="https://example.com">link</a><script>alert(1)</script></body></html>"#).unwrap();
            w.finish().unwrap();
        }
        let evil_report = scan_epub_file_security(&evil_path).unwrap();
        assert_eq!(evil_report.risk_level, "high");
        assert!(evil_report
            .findings
            .iter()
            .any(|f| f.code == "embedded_executable_payload"));
        assert!(evil_report.findings.iter().any(|f| f.code == "epub_scripts"));
        assert!(evil_report.findings.iter().any(|f| f.code == "external_uri"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_report_warns_on_partial_scan_without_high_risk() {
        let partial = build_report(ScanReportInput {
            counts: HashMap::new(),
            pdf_version: Some("1.7".to_string()),
            polyglot_reason: None,
            has_eof: true,
            leading_bytes: 0,
            trailing_bytes: 0,
            trailing_exec_reason: None,
            obfuscated_names: 0,
            risky_ext_hits: 0,
            unc_hits: 0,
            scanned_bytes: 128 * 1024 * 1024,
            total_bytes: 200 * 1024 * 1024,
            elapsed_ms: 12,
        });
        assert_eq!(partial.risk_level, "caution");
        let finding = partial
            .findings
            .iter()
            .find(|f| f.code == "partial_scan")
            .expect("partial_scan finding expected");
        assert_eq!(finding.severity, "warning");

        let full = build_report(ScanReportInput {
            counts: HashMap::new(),
            pdf_version: Some("1.7".to_string()),
            polyglot_reason: None,
            has_eof: true,
            leading_bytes: 0,
            trailing_bytes: 0,
            trailing_exec_reason: None,
            obfuscated_names: 0,
            risky_ext_hits: 0,
            unc_hits: 0,
            scanned_bytes: 1024,
            total_bytes: 1024,
            elapsed_ms: 1,
        });
        assert_eq!(full.risk_level, "safe");
        assert!(!full.findings.iter().any(|f| f.code == "partial_scan"));
    }

    #[test]
    fn objstm_scanner_catches_non_flate_chained_indirect_and_uncompressed_streams() {
        // Non-/FlateDecode /ObjStm (/ASCII85Decode) must trigger high objstm_overflow
        let ascii85_objstm = b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter /ASCII85Decode /N 1 /First 5 /Length 12 >>\nstream\n<~@:E^~>\nendstream\nendobj\n%%EOF\n";
        let r_a85 = scan_pdf_bytes_security(ascii85_objstm);
        assert_eq!(r_a85.risk_level, "high");
        assert!(r_a85.findings.iter().any(|f| f.code == "objstm_overflow"));

        // Chained /Filter [/FlateDecode /ASCII85Decode] and duplicate [/FlateDecode /FlateDecode]
        let chained_objstm = b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter [/FlateDecode /ASCII85Decode] /N 1 /First 5 /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n";
        assert_eq!(scan_pdf_bytes_security(chained_objstm).risk_level, "high");
        assert!(scan_pdf_bytes_security(chained_objstm)
            .findings
            .iter()
            .any(|f| f.code == "objstm_overflow"));

        let dup_flate = b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter [/FlateDecode /FlateDecode] /N 1 /First 5 /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n";
        assert_eq!(scan_pdf_bytes_security(dup_flate).risk_level, "high");

        // Indirect /Filter 12 0 R even when another dict inside has /Filter /FlateDecode
        let indirect_filter = b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter 12 0 R /DecodeParms << /Filter /FlateDecode >> /N 1 /First 5 /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n";
        let r_ind = scan_pdf_bytes_security(indirect_filter);
        assert_eq!(r_ind.risk_level, "high");
        assert!(r_ind.findings.iter().any(|f| f.code == "objstm_overflow"));

        // Comment between /Filter and array must still be inspected
        let comment_filter = b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /Filter % hidden\n [/FlateDecode [] /ASCII85Decode] /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n";
        assert_eq!(scan_pdf_bytes_security(comment_filter).risk_level, "high");

        // Uncompressed filterless /ObjStm with /JS must be caught as javascript (high)
        let uncomp_evil = b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1 /First 5 /Length 26 >>\nstream\n10 0 << /S /JS /JS (1) >>\nendstream\nendobj\n%%EOF\n";
        let r_uncomp_evil = scan_pdf_bytes_security(uncomp_evil);
        assert_eq!(r_uncomp_evil.risk_level, "high");
        assert!(r_uncomp_evil.findings.iter().any(|f| f.code == "javascript"));

        // Benign uncompressed filterless /ObjStm stays safe
        let uncomp_clean = b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1 /First 5 /Length 20 >>\nstream\n10 0 << /Type /Font >>\nendstream\nendobj\n%%EOF\n";
        let r_uncomp_clean = scan_pdf_bytes_security(uncomp_clean);
        assert_eq!(r_uncomp_clean.risk_level, "safe");

        // Truncated /ObjStm at EOF without endstream triggers objstm_overflow
        let trunc_objstm = b"%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 1 /First 5 /Length 99 >>\nstream\n10 0 << /Type /Font >>\n%%EOF\n";
        let r_trunc = scan_pdf_bytes_security(trunc_objstm);
        assert_eq!(r_trunc.risk_level, "high");
        assert!(r_trunc.findings.iter().any(|f| f.code == "objstm_overflow"));
    }
}
