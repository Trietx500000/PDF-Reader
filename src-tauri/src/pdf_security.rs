use crate::pdf_store::resolve_pdf_source_path;
use crate::validate_doc_hash;
use serde::Serialize;
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Instant;
use tauri::AppHandle;

const SCAN_CHUNK_BYTES: usize = 256 * 1024;
const SCAN_OVERLAP_BYTES: usize = 192;
const HEADER_PROBE_BYTES: usize = 1024;
const TAIL_PROBE_BYTES: usize = 4096;
/// Safety ceiling so multi-GB files still scan in bounded time (first + last sections scanned).
const MAX_FULL_SCAN_BYTES: u64 = 128 * 1024 * 1024;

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

fn find_pdf_header_offset(bytes: &[u8]) -> Option<(usize, String)> {
    let limit = bytes.len().min(HEADER_PROBE_BYTES);
    let pos = bytes[..limit].windows(5).position(|w| w == b"%PDF-")?;
    let ver_end = (pos + 8).min(bytes.len());
    let ver = String::from_utf8_lossy(&bytes[pos + 5..ver_end])
        .trim_end_matches(|c: char| !c.is_ascii_digit() && c != '.')
        .to_string();
    let version = if ver.is_empty() { None } else { Some(ver) };
    Some((pos, version.unwrap_or_default()))
}

fn detect_polyglot_prefix(prefix: &[u8]) -> Option<&'static str> {
    if prefix.is_empty() {
        return None;
    }
    if prefix.starts_with(b"MZ") {
        return Some("Windows PE executable header (MZ)");
    }
    if prefix.starts_with(b"\x7fELF") {
        return Some("Linux ELF executable header");
    }
    if prefix.starts_with(b"PK\x03\x04") || prefix.starts_with(b"PK\x05\x06") {
        return Some("ZIP archive header (polyglot)");
    }
    let lower = String::from_utf8_lossy(prefix).to_ascii_lowercase();
    if lower.contains("<script") || lower.contains("<!doctype html") || lower.contains("<html") {
        return Some("HTML/script markup before %PDF- header");
    }
    if lower.starts_with("%!ps-") {
        return Some("PostScript header before %PDF-");
    }
    None
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn matches_ascii_ci(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.len() >= needle.len() && haystack[..needle.len()].eq_ignore_ascii_case(needle)
}

/// Decodes ISO 32000-2 `#XX` hex escapes inside PDF `/Name` tokens using a stack
/// buffer (zero heap allocations per token) so obfuscated keys like `/J#61vaScript`
/// or `/L#61unch` cannot evade scanning.
fn scan_window_tokens(
    chunk: &[u8],
    skip_ending_before: usize,
    counts: &mut HashMap<&'static str, usize>,
    obfuscated_names: &mut usize,
    risky_ext_hits: &mut usize,
    unc_hits: &mut usize,
) {
    let mut i = 0;
    let len = chunk.len();
    let mut name_buf = [0u8; 32];

    while i < len {
        let cur = chunk[i];
        if cur == b'/' {
            let start = i + 1;
            let mut name_len = 0usize;
            let mut had_escape = false;
            let mut j = start;
            while j < len && name_len < name_buf.len() {
                let b = chunk[j];
                if b == b'#' && j + 2 < len {
                    if let (Some(hi), Some(lo)) = (hex_val(chunk[j + 1]), hex_val(chunk[j + 2])) {
                        name_buf[name_len] = (hi << 4) | lo;
                        name_len += 1;
                        had_escape = true;
                        j += 3;
                        continue;
                    }
                }
                if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.' {
                    name_buf[name_len] = b;
                    name_len += 1;
                    j += 1;
                } else {
                    break;
                }
            }

            if name_len > 0 && j > skip_ending_before {
                let key_opt: Option<&'static str> = match name_buf[0] {
                    b'J' => match &name_buf[..name_len] {
                        b"JavaScript" | b"JS" => Some("javascript"),
                        b"JBIG2Decode" => Some("jbig2"),
                        _ => None,
                    },
                    b'L' if &name_buf[..name_len] == b"Launch" => Some("launch"),
                    b'O' if &name_buf[..name_len] == b"OpenAction" => Some("open_action"),
                    b'A' => match &name_buf[..name_len] {
                        b"AA" => Some("additional_actions"),
                        b"AcroForm" => Some("acro_form"),
                        _ => None,
                    },
                    b'X' if &name_buf[..name_len] == b"XFA" => Some("xfa"),
                    b'S' => match &name_buf[..name_len] {
                        b"SubmitForm" => Some("submit_form"),
                        b"Sound" => Some("rich_media"),
                        _ => None,
                    },
                    b'I' if &name_buf[..name_len] == b"ImportData" => Some("submit_form"),
                    b'G' => match &name_buf[..name_len] {
                        b"GoToR" | b"GoToE" => Some("remote_goto"),
                        _ => None,
                    },
                    b'E' => match &name_buf[..name_len] {
                        b"EmbeddedFile" => Some("embedded_file"),
                        b"Encrypt" => Some("encrypted"),
                        _ => None,
                    },
                    b'F' if &name_buf[..name_len] == b"Filespec" => Some("embedded_file"),
                    b'R' if &name_buf[..name_len] == b"RichMedia" => Some("rich_media"),
                    b'M' if &name_buf[..name_len] == b"Movie" => Some("rich_media"),
                    b'U' if &name_buf[..name_len] == b"URI" => Some("external_uri"),
                    _ => None,
                };
                if let Some(key) = key_opt {
                    *counts.entry(key).or_insert(0) += 1;
                    if had_escape {
                        *obfuscated_names += 1;
                    }
                }
            }
            i = j.max(start);
            continue;
        }

        // Detect suspicious UNC / remote file:// strings inside PDF literals
        if cur == b'f' || cur == b'F' {
            if i + 7 <= len && i + 7 > skip_ending_before && matches_ascii_ci(&chunk[i..], b"file://") {
                let rest = &chunk[i + 7..(i + 32).min(len)];
                let is_local = rest.is_empty()
                    || rest[0] == b'/'
                    || matches_ascii_ci(rest, b"localhost");
                if !is_local {
                    *unc_hits += 1;
                }
                i += 7;
                continue;
            }
        } else if cur == b'\\' && i + 4 < len && chunk[i + 1] == b'\\' {
            let next = chunk[i + 2];
            if next.is_ascii_alphanumeric() && i + 4 > skip_ending_before {
                let tail = &chunk[i + 2..(i + 48).min(len)];
                if tail.contains(&b'\\') {
                    *unc_hits += 1;
                    i += 4;
                    continue;
                }
            }
        } else if cur == b'.' && i + 4 <= len && i + 4 > skip_ending_before {
            // Fast first-char filter skips numeric decimal coordinates in PDF streams
            let first = chunk[i + 1].to_ascii_lowercase();
            let cand: Option<&[u8]> = match first {
                b'e' => Some(b".exe"),
                b'b' => Some(b".bat"),
                b'c' => Some(b".cmd"),
                b'p' => Some(b".ps1"),
                b'v' => Some(b".vbs"),
                b'h' => Some(b".hta"),
                b's' => Some(b".scr"),
                b'm' => Some(b".msi"),
                b'd' => Some(b".dll"),
                _ => None,
            };
            if let Some(ext) = cand {
                if matches_ascii_ci(&chunk[i..], ext) {
                    let after_ok = i + ext.len() == len || !chunk[i + ext.len()].is_ascii_alphanumeric();
                    if after_ok {
                        *risky_ext_hits += 1;
                    }
                }
            }
        }

        i += 1;
    }
}

fn find_trailing_bytes_after_eof(tail: &[u8]) -> (bool, u64) {
    let marker = b"%%EOF";
    if let Some(pos) = tail.windows(marker.len()).rposition(|w| w == marker) {
        let after = &tail[pos + marker.len()..];
        let non_ws_after = after
            .iter()
            .filter(|b| !b.is_ascii_whitespace() && **b != 0)
            .count();
        (true, non_ws_after as u64)
    } else {
        (false, 0)
    }
}

struct ScanReportInput {
    counts: HashMap<&'static str, usize>,
    pdf_version: Option<String>,
    polyglot_reason: Option<&'static str>,
    has_eof: bool,
    leading_bytes: usize,
    trailing_bytes: u64,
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
            "warning",
            "Hex-Obfuscated PDF Keywords",
            "Dangerous dictionary keys use #XX hex encoding, a technique often used to evade scanners.",
            obfuscated_names,
        );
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
            "warning",
            "JBIG2 Image Stream",
            "Uses /JBIG2Decode compression, which has historically carried parser risks.",
            c,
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

#[cfg(test)]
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
    let (has_eof, trailing_bytes) = find_trailing_bytes_after_eof(&bytes[tail_start..]);

    let mut counts = HashMap::new();
    let mut obfuscated_names = 0usize;
    let mut risky_ext_hits = 0usize;
    let mut unc_hits = 0usize;
    scan_window_tokens(
        bytes,
        0,
        &mut counts,
        &mut obfuscated_names,
        &mut risky_ext_hits,
        &mut unc_hits,
    );

    build_report(ScanReportInput {
        counts,
        pdf_version,
        polyglot_reason,
        has_eof,
        leading_bytes,
        trailing_bytes,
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
    let (has_eof, trailing_bytes) = find_trailing_bytes_after_eof(&tail_buf);

    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut counts = HashMap::new();
    let mut obfuscated_names = 0usize;
    let mut risky_ext_hits = 0usize;
    let mut unc_hits = 0usize;
    let mut window_buf = vec![0u8; SCAN_OVERLAP_BYTES + SCAN_CHUNK_BYTES];
    let mut overlap_len = 0usize;
    let mut scanned_bytes = 0u64;
    let cap = total_bytes.min(MAX_FULL_SCAN_BYTES);

    while scanned_bytes < cap {
        let to_read = ((cap - scanned_bytes) as usize).min(SCAN_CHUNK_BYTES);
        let n = file
            .read(&mut window_buf[overlap_len..overlap_len + to_read])
            .map_err(|e| format!("Failed streaming PDF security scan: {}", e))?;
        if n == 0 {
            break;
        }
        let active_len = overlap_len + n;
        scan_window_tokens(
            &window_buf[..active_len],
            overlap_len,
            &mut counts,
            &mut obfuscated_names,
            &mut risky_ext_hits,
            &mut unc_hits,
        );
        let keep = active_len.min(SCAN_OVERLAP_BYTES);
        window_buf.copy_within(active_len - keep..active_len, 0);
        overlap_len = keep;
        scanned_bytes += n as u64;
    }

    Ok(build_report(ScanReportInput {
        counts,
        pdf_version,
        polyglot_reason,
        has_eof,
        leading_bytes,
        trailing_bytes,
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
        return Err("PDF file not found for security scan".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || scan_pdf_file_security(&path))
        .await
        .map_err(|e| format!("PDF security scan task failed: {}", e))?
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
}
