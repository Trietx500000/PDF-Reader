use crate::pdf_store::resolve_pdf_source_path;
use crate::validate_doc_hash;
use flate2::read::ZlibDecoder;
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
const TAIL_PROBE_BYTES: usize = 64 * 1024;
/// Safety ceiling so multi-GB files still scan in bounded time (first + last sections scanned).
const MAX_FULL_SCAN_BYTES: u64 = 128 * 1024 * 1024;
/// Bounded inflation limits for PDF 1.5+ /ObjStm (/FlateDecode) object streams.
const MAX_OBJSTM_RAW_BYTES: usize = 1024 * 1024;
const MAX_OBJSTM_INFLATED_BYTES: usize = 2 * 1024 * 1024;
const MAX_TOTAL_OBJSTM_INFLATED_BYTES: usize = 16 * 1024 * 1024;
const MAX_OBJSTM_STREAMS: usize = 128;
/// Bounds for verifying embedded W3C MathML XML supplements (e.g. Word 365 equations).
const MAX_MATHML_RAW_BYTES: usize = 64 * 1024;
const MAX_MATHML_INFLATED_BYTES: usize = 256 * 1024;
const MAX_EMBED_PROBE_BYTES: usize = 4096;
const MAX_FILESPEC_NAME_BYTES: usize = 80;
const MAX_OPEN_ACTION_REFS: usize = 16;
const MAX_OBJ_GOTO_MAP_ENTRIES: usize = 65_536;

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
    if prefix.starts_with(b"Rar!\x1a\x07") {
        return Some("RAR archive header (polyglot)");
    }
    if prefix.starts_with(b"#!/") {
        return Some("Shell script shebang before %PDF- header");
    }
    let lower = String::from_utf8_lossy(prefix).to_ascii_lowercase();
    if lower.contains("<script") || lower.contains("<!doctype html") || lower.contains("<html") {
        return Some("HTML/script markup before %PDF- header");
    }
    if lower.contains("<?php") {
        return Some("PHP script markup before %PDF- header");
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

const MAX_SENSITIVE_HEX_BYTES: usize = 512;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum StringContext {
    #[default]
    None,
    Uri,
    FileRef,
}

#[derive(Default)]
struct TokenScanState {
    in_stream: bool,
    paren_depth: usize,
    escaped_in_string: bool,
    prev_byte: u8,
    pending_string_ctx: StringContext,
    active_string_ctx: StringContext,
    string_offset: usize,
    in_hex_string: bool,
    hex_high_nibble: Option<u8>,
    hex_overflowed: bool,
    hex_buf: Vec<u8>,
    is_objstm_dict: bool,
    is_flate_dict: bool,
    in_objstm_stream: bool,
    objstm_overflowed: bool,
    objstm_buf: Vec<u8>,
    in_mathml_stream: bool,
    mathml_stream_is_flate: bool,
    mathml_overflowed: bool,
    mathml_buf: Vec<u8>,
    in_embed_probe: bool,
    embed_probe_is_flate: bool,
    embed_probe_buf: Vec<u8>,
    in_filter_array: bool,
    filter_chain_len: usize,
    container_depth: usize,
    obj_has_embedded_file: bool,
    obj_has_mathml_subtype: bool,
    obj_has_filespec: bool,
    obj_has_supplement_rel: bool,
    obj_has_unsafe_filespec_key: bool,
    obj_filespec_name_count: usize,
    obj_filespec_has_unsafe_name: bool,
    expect_subtype_value: bool,
    expect_af_rel_value: bool,
    expect_filespec_name_str: bool,
    capturing_filespec_name: bool,
    filespec_name_overflowed: bool,
    filespec_name_buf: Vec<u8>,
    disable_objstm_inflate: bool,
    total_objstm_inflated: usize,
    objstm_streams_scanned: usize,
    current_obj_id: Option<(u32, u16)>,
    obj_has_dict: bool,
    obj_top_is_array: bool,
    obj_has_goto_s: bool,
    obj_has_dest_d: bool,
    obj_has_non_goto_token: bool,
    expect_action_s: bool,
    expect_action_type: bool,
    open_action_refs: Vec<(u32, u16)>,
    obj_benign_goto: HashMap<(u32, u16), bool>,
}

fn is_benign_dest_mode(name: &[u8]) -> bool {
    matches!(
        name,
        b"Fit" | b"FitH" | b"FitV" | b"FitR" | b"FitB" | b"FitBH" | b"FitBV" | b"XYZ"
    )
}

/// Verifies an inline `/OpenAction << ... >>` dictionary is strictly a benign
/// local `/S /GoTo` view destination (only allowlisted keys `Type=Action`,
/// `S=GoTo`, `D`, standard destination modes, no nested dicts, no `#XX` escapes).
fn is_inline_benign_goto_dict(bytes: &[u8], start: usize) -> bool {
    let len = bytes.len();
    if start + 2 > len || bytes[start] != b'<' || bytes[start + 1] != b'<' {
        return false;
    }
    let limit = (start + 512).min(len);
    let mut i = start + 2;
    let mut bracket_depth = 0usize;
    let mut paren_depth = 0usize;
    let mut escaped = false;
    let mut expect_s = false;
    let mut expect_type = false;
    let mut has_goto_s = false;
    let mut has_dest_d = false;
    let mut name_buf = [0u8; 32];

    while i < limit {
        let b = bytes[i];
        if paren_depth > 0 {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'(' {
                paren_depth += 1;
            } else if b == b')' {
                paren_depth -= 1;
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            paren_depth = 1;
            escaped = false;
            expect_s = false;
            expect_type = false;
            i += 1;
            continue;
        }
        if b == b'<' && i + 1 < limit && bytes[i + 1] == b'<' {
            return false; // Disallow nested dictionaries (e.g. /Next << ... >>)
        }
        if b == b'>' && i + 1 < limit && bytes[i + 1] == b'>' {
            return bracket_depth == 0 && has_goto_s && has_dest_d;
        }
        if b == b'[' {
            bracket_depth += 1;
            expect_s = false;
            expect_type = false;
            i += 1;
            continue;
        }
        if b == b']' {
            if bracket_depth == 0 {
                return false;
            }
            bracket_depth -= 1;
            i += 1;
            continue;
        }
        if b == b'/' {
            let mut j = i + 1;
            let mut nlen = 0usize;
            while j < limit && nlen < name_buf.len() {
                let c = bytes[j];
                if c == b'#' {
                    return false; // Reject hex-escaped names inside inline OpenAction
                }
                if c.is_ascii_alphanumeric() || c == b'_' || c == b'-' || c == b'.' || c == b'+' {
                    name_buf[nlen] = c;
                    nlen += 1;
                    j += 1;
                } else {
                    break;
                }
            }
            if nlen == 0 {
                return false;
            }
            let name = &name_buf[..nlen];
            if expect_s {
                expect_s = false;
                if name == b"GoTo" {
                    has_goto_s = true;
                } else {
                    return false;
                }
            } else if expect_type {
                expect_type = false;
                if name != b"Action" {
                    return false;
                }
            } else if bracket_depth == 0 {
                match name {
                    b"S" => expect_s = true,
                    b"Type" => expect_type = true,
                    b"D" => has_dest_d = true,
                    _ => return false,
                }
            } else if !is_benign_dest_mode(name) {
                return false;
            }
            i = j;
            continue;
        }
        if !is_pdf_ws(b) {
            expect_s = false;
            expect_type = false;
        }
        i += 1;
    }
    false
}

fn parse_pdf_indirect_ref(bytes: &[u8], start: usize) -> Option<(u32, u16)> {
    let len = bytes.len();
    let mut p = start;
    while p < len && is_pdf_ws(bytes[p]) {
        p += 1;
    }
    let obj_start = p;
    let mut obj_num: u32 = 0;
    while p < len && bytes[p].is_ascii_digit() && p - obj_start < 9 {
        obj_num = obj_num.checked_mul(10)?.checked_add((bytes[p] - b'0') as u32)?;
        p += 1;
    }
    if p == obj_start || p >= len || !is_pdf_ws(bytes[p]) {
        return None;
    }
    while p < len && is_pdf_ws(bytes[p]) {
        p += 1;
    }
    let gen_start = p;
    let mut gen_num: u16 = 0;
    while p < len && bytes[p].is_ascii_digit() && p - gen_start < 5 {
        gen_num = gen_num.checked_mul(10)?.checked_add((bytes[p] - b'0') as u16)?;
        p += 1;
    }
    if p == gen_start || p >= len || !is_pdf_ws(bytes[p]) {
        return None;
    }
    while p < len && is_pdf_ws(bytes[p]) {
        p += 1;
    }
    if p < len && bytes[p] == b'R' && (p + 1 == len || is_pdf_boundary(bytes[p + 1])) {
        Some((obj_num, gen_num))
    } else {
        None
    }
}

fn parse_pdf_obj_header(bytes: &[u8], start: usize) -> Option<(u32, u16, usize)> {
    let len = bytes.len();
    let mut p = start;
    let obj_start = p;
    let mut obj_num: u32 = 0;
    while p < len && bytes[p].is_ascii_digit() && p - obj_start < 9 {
        obj_num = obj_num.checked_mul(10)?.checked_add((bytes[p] - b'0') as u32)?;
        p += 1;
    }
    if p == obj_start || p >= len || !is_pdf_ws(bytes[p]) {
        return None;
    }
    while p < len && is_pdf_ws(bytes[p]) {
        p += 1;
    }
    let gen_start = p;
    let mut gen_num: u16 = 0;
    while p < len && bytes[p].is_ascii_digit() && p - gen_start < 5 {
        gen_num = gen_num.checked_mul(10)?.checked_add((bytes[p] - b'0') as u16)?;
        p += 1;
    }
    if p == gen_start || p >= len || !is_pdf_ws(bytes[p]) {
        return None;
    }
    while p < len && is_pdf_ws(bytes[p]) {
        p += 1;
    }
    if p + 3 <= len
        && &bytes[p..p + 3] == b"obj"
        && (p + 3 == len || is_pdf_boundary(bytes[p + 3]))
    {
        Some((obj_num, gen_num, p + 3))
    } else {
        None
    }
}

fn record_obj_goto_verdict(state: &mut TokenScanState, id: (u32, u16), is_benign: bool) {
    if let Some(existing) = state.obj_benign_goto.get_mut(&id) {
        if !is_benign {
            *existing = false;
        }
        return;
    }
    if state.obj_benign_goto.len() < MAX_OBJ_GOTO_MAP_ENTRIES {
        state.obj_benign_goto.insert(id, is_benign);
    }
}

fn resolve_open_action_refs(state: &TokenScanState, counts: &mut HashMap<&'static str, usize>) {
    for id in &state.open_action_refs {
        if state.obj_benign_goto.get(id) == Some(&true) {
            *counts.entry("open_action_dest").or_insert(0) += 1;
        } else {
            *counts.entry("open_action").or_insert(0) += 1;
        }
    }
}

fn is_safe_mathml_xml_filename(name: &[u8]) -> bool {
    if name.len() < 5 || name.len() > MAX_FILESPEC_NAME_BYTES {
        return false;
    }
    if !name[0].is_ascii_alphanumeric() {
        return false;
    }
    if name.windows(2).any(|w| w == b"..") {
        return false;
    }
    if !name
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'.' || *b == b'_' || *b == b'-')
    {
        return false;
    }
    let lower = String::from_utf8_lossy(name).to_ascii_lowercase();
    if !lower.ends_with(".xml") {
        return false;
    }
    const BAD_INNER_EXTS: &[&str] = &[
        ".exe.", ".bat.", ".cmd.", ".ps1.", ".vbs.", ".hta.", ".scr.", ".msi.", ".dll.",
    ];
    !BAD_INNER_EXTS.iter().any(|ext| lower.contains(ext))
}

fn trim_ascii_start(mut s: &[u8]) -> &[u8] {
    while let Some(&b) = s.first() {
        if b.is_ascii_whitespace() {
            s = &s[1..];
        } else {
            break;
        }
    }
    s
}

fn is_safe_mathml_xml_bytes(bytes: &[u8]) -> bool {
    let mut slice = bytes;
    if slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
        slice = &slice[3..];
    }
    slice = trim_ascii_start(slice);
    while slice.len() >= 5 && slice[..5].eq_ignore_ascii_case(b"<?xml") {
        let Some(end) = slice.windows(2).position(|w| w == b"?>") else {
            return false;
        };
        slice = trim_ascii_start(&slice[end + 2..]);
    }
    let starts_math = if slice.len() >= 6 && slice[..5].eq_ignore_ascii_case(b"<math") {
        matches!(slice[5], b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
    } else if slice.len() >= 8 && slice[..7].eq_ignore_ascii_case(b"<m:math") {
        matches!(slice[7], b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
    } else {
        false
    };
    if !starts_math {
        return false;
    }
    let lower = String::from_utf8_lossy(slice).to_ascii_lowercase();
    if !lower.contains("</math>") && !lower.contains("</m:math>") {
        return false;
    }
    const FORBIDDEN: &[&str] = &[
        "<!entity",
        "<!doctype",
        "<script",
        "javascript:",
        "vbscript:",
        "<iframe",
        "<object",
        "<embed",
        "xlink:href",
        "href=",
    ];
    !FORBIDDEN.iter().any(|tok| lower.contains(tok))
}

fn is_executable_or_script_payload(probe: &[u8]) -> bool {
    if probe.len() < 4 {
        return false;
    }
    // Windows PE / DOS MZ header (verify non-text header byte or PE\0\0 signature to avoid text collisions)
    if &probe[..2] == b"MZ" {
        let pe_sig = if probe.len() >= 0x40 {
            let off =
                u32::from_le_bytes([probe[0x3c], probe[0x3d], probe[0x3e], probe[0x3f]]) as usize;
            off + 4 <= probe.len() && &probe[off..off + 4] == b"PE\0\0"
        } else {
            false
        };
        if pe_sig || probe[2] < 0x20 || probe[2] >= 0x7f || probe[3] == 0 {
            return true;
        }
    }
    // Linux ELF, macOS Mach-O (32/64/universal), Windows .lnk Shell Link CLSID, Windows .cab
    if probe.starts_with(b"\x7fELF")
        || matches!(
            &probe[..4],
            [0xFE, 0xED, 0xFA, 0xCE]
                | [0xFE, 0xED, 0xFA, 0xCF]
                | [0xCE, 0xFA, 0xED, 0xFE]
                | [0xCF, 0xFA, 0xED, 0xFE]
        )
        || probe.starts_with(&[0x4C, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])
        || probe.starts_with(b"MSCF\0\0\0\0")
    {
        return true;
    }
    let mut slice = probe;
    if slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
        slice = &slice[3..];
    }
    let trimmed = trim_ascii_start(slice);
    trimmed.starts_with(b"#!/")
        || matches_ascii_ci(trimmed, b"<script")
        || matches_ascii_ci(trimmed, b"<?php")
}

fn inspect_embed_probe(raw: &[u8], is_flate: bool) -> bool {
    if raw.is_empty() {
        return false;
    }
    if is_flate {
        let mut decoder = ZlibDecoder::new(raw).take(MAX_EMBED_PROBE_BYTES as u64);
        let mut inflated = Vec::new();
        let _ = decoder.read_to_end(&mut inflated);
        if !inflated.is_empty() {
            return is_executable_or_script_payload(&inflated);
        }
    }
    is_executable_or_script_payload(raw)
}

fn is_local_file_uri_rest(rest: &[u8]) -> bool {
    if rest.is_empty() {
        return true;
    }
    // Reject quadruple-slash or slash+backslash UNC forms after file:// (Windows SMB/NTLM bypasses)
    if rest[0] == b'/' {
        return rest.get(1).is_none_or(|&b| b != b'/' && b != b'\\');
    }
    if rest[0] == b'\\' {
        return false;
    }
    if !rest[0].is_ascii_alphanumeric() {
        return true;
    }
    // Require boundary after `localhost` so `file://localhost.attacker.com/x` is NOT treated as local
    matches_ascii_ci(rest, b"localhost")
        && rest
            .get(9)
            .is_none_or(|&b| b == b'/' || b == b'\\' || is_pdf_boundary(b))
}

fn is_dangerous_uri_scheme(trimmed: &[u8]) -> bool {
    matches_ascii_ci(trimmed, b"javascript:")
        || matches_ascii_ci(trimmed, b"vbscript:")
        || matches_ascii_ci(trimmed, b"data:text/html")
        || matches_ascii_ci(trimmed, b"mhtml:")
        || matches_ascii_ci(trimmed, b"ms-msdt:")
        || matches_ascii_ci(trimmed, b"search-ms:")
        || matches_ascii_ci(trimmed, b"ms-officecmd:")
        || matches_ascii_ci(trimmed, b"ms-word:")
        || matches_ascii_ci(trimmed, b"ms-excel:")
}

fn is_valid_mathml_payload(raw: &[u8], is_flate: bool, overflowed: bool) -> bool {
    if overflowed || raw.is_empty() {
        return false;
    }
    if is_flate {
        let mut decoder = ZlibDecoder::new(raw).take((MAX_MATHML_INFLATED_BYTES + 1) as u64);
        let mut inflated = Vec::new();
        if decoder.read_to_end(&mut inflated).is_err()
            || inflated.is_empty()
            || inflated.len() > MAX_MATHML_INFLATED_BYTES
        {
            return false;
        }
        is_safe_mathml_xml_bytes(&inflated)
    } else {
        is_safe_mathml_xml_bytes(raw)
    }
}

fn finalize_filespec_obj(state: &mut TokenScanState, counts: &mut HashMap<&'static str, usize>) {
    if !state.obj_has_filespec {
        return;
    }
    if state.obj_has_supplement_rel
        && state.obj_filespec_name_count > 0
        && !state.obj_filespec_has_unsafe_name
        && !state.obj_has_unsafe_filespec_key
    {
        *counts.entry("embedded_mathml").or_insert(0) += 1;
    } else {
        *counts.entry("embedded_file").or_insert(0) += 1;
    }
}

fn reset_obj_tracking(state: &mut TokenScanState) {
    state.pending_string_ctx = StringContext::None;
    state.active_string_ctx = StringContext::None;
    state.string_offset = 0;
    state.in_hex_string = false;
    state.hex_high_nibble = None;
    state.hex_overflowed = false;
    state.hex_buf.clear();
    state.in_filter_array = false;
    state.filter_chain_len = 0;
    state.container_depth = 0;
    state.is_objstm_dict = false;
    state.is_flate_dict = false;
    state.obj_has_embedded_file = false;
    state.obj_has_mathml_subtype = false;
    state.obj_has_filespec = false;
    state.obj_has_supplement_rel = false;
    state.obj_has_unsafe_filespec_key = false;
    state.obj_filespec_name_count = 0;
    state.obj_filespec_has_unsafe_name = false;
    state.expect_subtype_value = false;
    state.expect_af_rel_value = false;
    state.expect_filespec_name_str = false;
    state.capturing_filespec_name = false;
    state.filespec_name_overflowed = false;
    state.filespec_name_buf.clear();
    state.current_obj_id = None;
    state.obj_has_dict = false;
    state.obj_top_is_array = false;
    state.obj_has_goto_s = false;
    state.obj_has_dest_d = false;
    state.obj_has_non_goto_token = false;
    state.expect_action_s = false;
    state.expect_action_type = false;
}

fn finalize_current_obj(state: &mut TokenScanState, counts: &mut HashMap<&'static str, usize>) {
    if let Some(id) = state.current_obj_id {
        let is_benign = !state.obj_has_non_goto_token
            && ((state.obj_has_dict && state.obj_has_goto_s && state.obj_has_dest_d)
                || (state.obj_top_is_array && !state.obj_has_dict));
        record_obj_goto_verdict(state, id, is_benign);
    }
    if state.in_mathml_stream {
        state.in_mathml_stream = false;
        state.mathml_overflowed = false;
        state.mathml_buf.clear();
        *counts.entry("embedded_file").or_insert(0) += 1;
    }
    if state.in_embed_probe {
        state.in_embed_probe = false;
        state.embed_probe_is_flate = false;
        state.embed_probe_buf.clear();
    }
    if state.obj_has_embedded_file {
        *counts.entry("embedded_file").or_insert(0) += 1;
    }
    finalize_filespec_obj(state, counts);
    reset_obj_tracking(state);
}

fn is_pdf_ws(b: u8) -> bool {
    matches!(b, 0 | 9 | 10 | 12 | 13 | 32)
}

fn is_pdf_delim(b: u8) -> bool {
    matches!(b, b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%')
}

fn is_pdf_boundary(b: u8) -> bool {
    is_pdf_ws(b) || is_pdf_delim(b)
}

fn is_host_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_'
}

/// Checks if bytes at `start` (immediately after `\\` inside a PDF literal string)
/// look like a real SMB/UNC path (`server\share` or `\\server\\share` after escaping)
/// rather than random binary noise or prose like `AB \ CD`.
fn matches_unc_path(bytes: &[u8]) -> bool {
    let mut k = 0usize;
    // Allow PDF-escaped double backslash (`\\\\server\\share`)
    while k < bytes.len() && bytes[k] == b'\\' && k < 2 {
        k += 1;
    }
    let host_start = k;
    while k < bytes.len() && is_host_char(bytes[k]) && k - host_start < 64 {
        k += 1;
    }
    let host_len = k - host_start;
    if host_len < 2 || !bytes[host_start].is_ascii_alphanumeric() {
        return false;
    }
    if k >= bytes.len() || bytes[k] != b'\\' {
        return false;
    }
    k += 1;
    if k < bytes.len() && bytes[k] == b'\\' {
        k += 1;
    }
    k < bytes.len() && bytes[k].is_ascii_alphanumeric()
}

fn inspect_sensitive_string_bytes(
    bytes: &[u8],
    ctx: StringContext,
    counts: &mut HashMap<&'static str, usize>,
    risky_ext_hits: &mut usize,
    unc_hits: &mut usize,
) {
    if ctx == StringContext::None || bytes.is_empty() {
        return;
    }
    let trimmed = trim_ascii_start(bytes);
    if ctx == StringContext::Uri && is_dangerous_uri_scheme(trimmed) {
        *counts.entry("dangerous_uri_scheme").or_insert(0) += 1;
    }
    if matches_ascii_ci(trimmed, b"smb://")
        || matches_ascii_ci(trimmed, b"dav://")
        || matches_ascii_ci(trimmed, b"davs://")
    {
        *unc_hits += 1;
    }
    let mut k = 0usize;
    while k < bytes.len() {
        let b = bytes[k];
        if b == b'\\' && k + 3 < bytes.len() && bytes[k + 1] == b'\\' {
            let at_start = k == 0 || is_pdf_ws(bytes[k - 1]);
            if at_start && matches_unc_path(&bytes[k + 2..]) {
                *unc_hits += 1;
                k += 2;
                continue;
            }
        }
        if (b == b'f' || b == b'F') && matches_ascii_ci(&bytes[k..], b"file://") {
            let rest = &bytes[k + 7..(k + 32).min(bytes.len())];
            if !is_local_file_uri_rest(rest) {
                *unc_hits += 1;
            }
            k += 7;
            continue;
        }
        if b == b'.' && k + 4 <= bytes.len() {
            let cand: Option<&[u8]> = match bytes[k + 1].to_ascii_lowercase() {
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
                if matches_ascii_ci(&bytes[k..], ext)
                    && (k + ext.len() == bytes.len() || !bytes[k + ext.len()].is_ascii_alphanumeric())
                {
                    *risky_ext_hits += 1;
                }
            }
        }
        k += 1;
    }
}

fn endstream_finder() -> &'static memchr::memmem::Finder<'static> {
    static FINDER: std::sync::OnceLock<memchr::memmem::Finder<'static>> = std::sync::OnceLock::new();
    FINDER.get_or_init(|| memchr::memmem::Finder::new(b"endstream"))
}

fn append_stream_slice(state: &mut TokenScanState, slice: &[u8]) {
    if slice.is_empty() {
        return;
    }
    if state.in_objstm_stream && !state.objstm_overflowed {
        if state.objstm_buf.len() + slice.len() <= MAX_OBJSTM_RAW_BYTES {
            state.objstm_buf.extend_from_slice(slice);
        } else {
            state.objstm_overflowed = true;
            state.objstm_buf.clear();
        }
    }
    if state.in_mathml_stream && !state.mathml_overflowed {
        if state.mathml_buf.len() + slice.len() <= MAX_MATHML_RAW_BYTES {
            state.mathml_buf.extend_from_slice(slice);
        } else {
            state.mathml_overflowed = true;
            state.mathml_buf.clear();
        }
    }
    if state.in_embed_probe && state.embed_probe_buf.len() < MAX_EMBED_PROBE_BYTES {
        let take = (MAX_EMBED_PROBE_BYTES - state.embed_probe_buf.len()).min(slice.len());
        state.embed_probe_buf.extend_from_slice(&slice[..take]);
    }
}

/// Decodes ISO 32000-2 `#XX` hex escapes inside PDF `/Name` tokens using a stack
/// buffer (zero heap allocations per token) while respecting `stream ... endstream`
/// blocks and `(...)` literal strings so compressed image/font bytes and benign
/// prose/URLs do not trigger false positives.
///
/// Returns the number of bytes consumed so streaming callers advance cleanly
/// without double-scanning overlapped bytes or breaking state across chunks.
fn scan_window_tokens(
    chunk: &[u8],
    process_until: usize,
    state: &mut TokenScanState,
    counts: &mut HashMap<&'static str, usize>,
    obfuscated_names: &mut usize,
    risky_ext_hits: &mut usize,
    unc_hits: &mut usize,
) -> usize {
    let mut i = 0usize;
    let len = chunk.len();
    let limit = process_until.min(len);
    let mut name_buf = [0u8; 32];

    'outer: while i < limit {
        let cur = chunk[i];

        if state.in_stream {
            // SIMD AVX2/NEON vector jump across binary image/font streams to next `endstream`
            let finder = endstream_finder();
            for rel in finder.find_iter(&chunk[i..]) {
                let cand = i + rel;
                if cand >= limit {
                    break;
                }
                let prev = if cand == i {
                    state.prev_byte
                } else {
                    chunk[cand - 1]
                };
                if (prev == 0 || is_pdf_ws(prev))
                    && (cand + 9 == len || is_pdf_boundary(chunk[cand + 9]))
                {
                    append_stream_slice(state, &chunk[i..cand]);
                    state.in_stream = false;
                    if state.in_mathml_stream {
                        let raw = std::mem::take(&mut state.mathml_buf);
                        let is_flate = state.mathml_stream_is_flate;
                        let overflowed = state.mathml_overflowed;
                        state.in_mathml_stream = false;
                        state.mathml_stream_is_flate = false;
                        state.mathml_overflowed = false;
                        if is_valid_mathml_payload(&raw, is_flate, overflowed) {
                            *counts.entry("embedded_mathml").or_insert(0) += 1;
                        } else {
                            *counts.entry("embedded_file").or_insert(0) += 1;
                            let probe_len = raw.len().min(MAX_EMBED_PROBE_BYTES);
                            if inspect_embed_probe(&raw[..probe_len], is_flate) {
                                *counts.entry("embedded_executable_payload").or_insert(0) += 1;
                            }
                        }
                    }
                    if state.in_embed_probe {
                        let raw = std::mem::take(&mut state.embed_probe_buf);
                        let is_flate = state.embed_probe_is_flate;
                        state.in_embed_probe = false;
                        state.embed_probe_is_flate = false;
                        if inspect_embed_probe(&raw, is_flate) {
                            *counts.entry("embedded_executable_payload").or_insert(0) += 1;
                        }
                    }
                    reset_obj_tracking(state);
                    if state.in_objstm_stream {
                        let raw = std::mem::take(&mut state.objstm_buf);
                        let overflowed = state.objstm_overflowed;
                        state.in_objstm_stream = false;
                        state.objstm_overflowed = false;
                        if overflowed {
                            *counts.entry("objstm_overflow").or_insert(0) += 1;
                        } else if !state.disable_objstm_inflate && !raw.is_empty() {
                            if state.objstm_streams_scanned >= MAX_OBJSTM_STREAMS
                                || state.total_objstm_inflated >= MAX_TOTAL_OBJSTM_INFLATED_BYTES
                            {
                                *counts.entry("objstm_budget_capped").or_insert(0) += 1;
                            } else {
                                let remaining_budget =
                                    MAX_TOTAL_OBJSTM_INFLATED_BYTES - state.total_objstm_inflated;
                                let cap = MAX_OBJSTM_INFLATED_BYTES.min(remaining_budget);
                                let mut decoder = ZlibDecoder::new(&raw[..]).take((cap + 1) as u64);
                                let mut inflated = Vec::new();
                                match decoder.read_to_end(&mut inflated) {
                                    Ok(_) if !inflated.is_empty() && inflated.len() <= cap => {
                                        if inflated.len() >= 512 * 1024
                                            && inflated.len() > raw.len().saturating_mul(100)
                                        {
                                            *counts.entry("decompression_bomb").or_insert(0) += 1;
                                        }
                                        state.objstm_streams_scanned += 1;
                                        state.total_objstm_inflated += inflated.len();
                                        let mut nested_state = TokenScanState {
                                            disable_objstm_inflate: true,
                                            ..TokenScanState::default()
                                        };
                                        let _ = scan_window_tokens(
                                            &inflated,
                                            inflated.len(),
                                            &mut nested_state,
                                            counts,
                                            obfuscated_names,
                                            risky_ext_hits,
                                            unc_hits,
                                        );
                                        finalize_current_obj(&mut nested_state, counts);
                                    }
                                    Ok(_) if inflated.len() > cap => {
                                        if raw.len() <= 20 * 1024 && cap >= 512 * 1024 {
                                            *counts.entry("decompression_bomb").or_insert(0) += 1;
                                        } else {
                                            *counts.entry("objstm_overflow").or_insert(0) += 1;
                                        }
                                    }
                                    Err(_) => {
                                        *counts.entry("objstm_overflow").or_insert(0) += 1;
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    state.prev_byte = b'm';
                    i = cand + 9;
                    continue 'outer;
                }
            }

            append_stream_slice(state, &chunk[i..limit]);
            state.prev_byte = chunk[limit - 1];
            i = limit;
            break;
        }

        if state.in_hex_string {
            if cur == b'>' {
                if let Some(hi) = state.hex_high_nibble.take() {
                    if state.hex_buf.len() < MAX_SENSITIVE_HEX_BYTES {
                        state.hex_buf.push(hi << 4);
                    }
                }
                let decoded = std::mem::take(&mut state.hex_buf);
                let ctx = state.active_string_ctx;
                state.in_hex_string = false;
                state.active_string_ctx = StringContext::None;
                state.hex_overflowed = false;
                inspect_sensitive_string_bytes(
                    &decoded,
                    ctx,
                    counts,
                    risky_ext_hits,
                    unc_hits,
                );
            } else if let Some(v) = hex_val(cur) {
                if let Some(hi) = state.hex_high_nibble.take() {
                    if state.hex_buf.len() < MAX_SENSITIVE_HEX_BYTES {
                        state.hex_buf.push((hi << 4) | v);
                    } else {
                        state.hex_overflowed = true;
                    }
                } else {
                    state.hex_high_nibble = Some(v);
                }
            }
            state.prev_byte = cur;
            i += 1;
            continue;
        }

        if state.paren_depth > 0 {
            if state.escaped_in_string {
                state.escaped_in_string = false;
                if state.capturing_filespec_name {
                    state.filespec_name_overflowed = true;
                }
                state.string_offset += 1;
                state.prev_byte = cur;
                i += 1;
                continue;
            }
            if cur == b'\\' {
                if state.capturing_filespec_name {
                    state.filespec_name_overflowed = true;
                }
                let at_unc_pos = state.string_offset == 0 || is_pdf_ws(state.prev_byte);
                if state.active_string_ctx != StringContext::None
                    && at_unc_pos
                    && i + 5 < len
                    && chunk[i + 1] == b'\\'
                    && matches_unc_path(&chunk[i + 2..])
                {
                    *unc_hits += 1;
                    state.string_offset += 2;
                    state.prev_byte = b'\\';
                    i += 2;
                    continue;
                }
                state.escaped_in_string = true;
                state.string_offset += 1;
                state.prev_byte = cur;
                i += 1;
                continue;
            }
            if cur == b'(' {
                if state.capturing_filespec_name {
                    state.filespec_name_overflowed = true;
                }
                state.paren_depth += 1;
                state.string_offset += 1;
                state.prev_byte = cur;
                i += 1;
                continue;
            }
            if cur == b')' {
                state.paren_depth = state.paren_depth.saturating_sub(1);
                if state.paren_depth == 0 {
                    state.active_string_ctx = StringContext::None;
                    state.string_offset = 0;
                    if state.capturing_filespec_name {
                        state.capturing_filespec_name = false;
                        state.obj_filespec_name_count += 1;
                        if state.filespec_name_overflowed
                            || !is_safe_mathml_xml_filename(&state.filespec_name_buf)
                        {
                            state.obj_filespec_has_unsafe_name = true;
                        }
                        state.filespec_name_overflowed = false;
                        state.filespec_name_buf.clear();
                    }
                }
                state.prev_byte = cur;
                i += 1;
                continue;
            }
            if state.capturing_filespec_name && state.paren_depth == 1 {
                if state.filespec_name_buf.len() < MAX_FILESPEC_NAME_BYTES {
                    state.filespec_name_buf.push(cur);
                } else {
                    state.filespec_name_overflowed = true;
                }
            }

            if state.active_string_ctx != StringContext::None
                && state.string_offset == 0
                && !is_pdf_ws(cur)
            {
                if state.active_string_ctx == StringContext::Uri
                    && is_dangerous_uri_scheme(&chunk[i..])
                {
                    *counts.entry("dangerous_uri_scheme").or_insert(0) += 1;
                }
                if matches_ascii_ci(&chunk[i..], b"smb://")
                    || matches_ascii_ci(&chunk[i..], b"dav://")
                    || matches_ascii_ci(&chunk[i..], b"davs://")
                {
                    *unc_hits += 1;
                }
            }

            if state.active_string_ctx != StringContext::None {
                if (cur == b'f' || cur == b'F')
                    && i + 7 <= len
                    && matches_ascii_ci(&chunk[i..], b"file://")
                {
                    let rest = &chunk[i + 7..(i + 32).min(len)];
                    if !is_local_file_uri_rest(rest) {
                        *unc_hits += 1;
                    }
                    state.string_offset += 7;
                    state.prev_byte = b'/';
                    i += 7;
                    continue;
                }

                if cur == b'.' && i + 4 <= len {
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
                            let after_ok = i + ext.len() == len
                                || !chunk[i + ext.len()].is_ascii_alphanumeric();
                            if after_ok {
                                *risky_ext_hits += 1;
                            }
                        }
                    }
                }
            }

            state.string_offset += 1;
            state.prev_byte = cur;
            i += 1;
            continue;
        }

        // Outside streams and literal strings (PDF object dictionaries / arrays)
        if cur == b'%' {
            // Skip PDF comment line
            while i < limit && chunk[i] != b'\n' && chunk[i] != b'\r' {
                state.prev_byte = chunk[i];
                i += 1;
            }
            continue;
        }
        if cur == b'<'
            && state.pending_string_ctx != StringContext::None
            && (i + 1 >= len || chunk[i + 1] != b'<')
        {
            state.in_hex_string = true;
            state.active_string_ctx = state.pending_string_ctx;
            state.pending_string_ctx = StringContext::None;
            state.hex_high_nibble = None;
            state.hex_overflowed = false;
            state.hex_buf.clear();
            state.prev_byte = cur;
            i += 1;
            continue;
        }
        if cur == b'(' {
            state.paren_depth = 1;
            state.escaped_in_string = false;
            state.active_string_ctx = state.pending_string_ctx;
            state.pending_string_ctx = StringContext::None;
            state.string_offset = 0;
            state.expect_subtype_value = false;
            state.expect_af_rel_value = false;
            if state.expect_filespec_name_str {
                state.expect_filespec_name_str = false;
                state.capturing_filespec_name = true;
                state.filespec_name_overflowed = false;
                state.filespec_name_buf.clear();
            }
            state.prev_byte = cur;
            i += 1;
            continue;
        }
        if cur == b'<' && i + 1 < len && chunk[i + 1] == b'<' {
            state.obj_has_dict = true;
            state.container_depth = state.container_depth.saturating_add(1);
            if state.container_depth == 97 {
                *counts.entry("nesting_bomb").or_insert(0) += 1;
            }
            state.prev_byte = b'<';
            i += 2;
            continue;
        }
        if cur == b'>' && i + 1 < len && chunk[i + 1] == b'>' {
            state.container_depth = state.container_depth.saturating_sub(1);
            state.prev_byte = b'>';
            i += 2;
            continue;
        }
        if cur == b'[' {
            if state.container_depth == 0 && !state.obj_has_dict {
                state.obj_top_is_array = true;
            }
            state.container_depth = state.container_depth.saturating_add(1);
            if state.container_depth == 97 {
                *counts.entry("nesting_bomb").or_insert(0) += 1;
            }
        }
        if cur == b']' {
            state.container_depth = state.container_depth.saturating_sub(1);
        }
        if cur == b']' && state.in_filter_array {
            if state.filter_chain_len >= 5 {
                *counts.entry("filter_chain_bomb").or_insert(0) += 1;
            }
            state.in_filter_array = false;
            state.filter_chain_len = 0;
        }
        if !is_pdf_ws(cur) {
            state.expect_filespec_name_str = false;
            if cur != b'/' {
                state.expect_subtype_value = false;
                state.expect_af_rel_value = false;
                state.expect_action_s = false;
                state.expect_action_type = false;
                state.pending_string_ctx = StringContext::None;
            }
        }
        if cur.is_ascii_digit()
            && state.container_depth == 0
            && (state.prev_byte == 0 || is_pdf_boundary(state.prev_byte))
        {
            if let Some((obj_num, gen_num, end_idx)) = parse_pdf_obj_header(chunk, i) {
                finalize_current_obj(state, counts);
                state.current_obj_id = Some((obj_num, gen_num));
                state.prev_byte = b'j';
                i = end_idx;
                continue;
            }
        }
        if cur == b'e'
            && i + 6 <= len
            && &chunk[i..i + 6] == b"endobj"
            && (state.prev_byte == 0 || is_pdf_boundary(state.prev_byte))
            && (i + 6 == len || is_pdf_boundary(chunk[i + 6]))
        {
            finalize_current_obj(state, counts);
            state.prev_byte = b'j';
            i += 6;
            continue;
        }
        if cur == b's'
            && i + 7 <= len
            && &chunk[i..i + 6] == b"stream"
            && (state.prev_byte == 0 || is_pdf_boundary(state.prev_byte))
            && (chunk[i + 6] == b'\r' || chunk[i + 6] == b'\n')
        {
            let mut next_i = i + 6;
            if next_i < len && chunk[next_i] == b'\r' {
                next_i += 1;
            }
            if next_i < len && chunk[next_i] == b'\n' {
                next_i += 1;
            }
            state.in_stream = true;
            state.in_objstm_stream =
                !state.disable_objstm_inflate && state.is_objstm_dict && state.is_flate_dict;
            state.objstm_overflowed = false;
            state.objstm_buf.clear();
            if state.obj_has_embedded_file {
                if state.obj_has_mathml_subtype && !state.disable_objstm_inflate {
                    state.in_mathml_stream = true;
                    state.mathml_stream_is_flate = state.is_flate_dict;
                    state.mathml_overflowed = false;
                    state.mathml_buf.clear();
                } else {
                    *counts.entry("embedded_file").or_insert(0) += 1;
                    state.in_embed_probe = true;
                    state.embed_probe_is_flate = state.is_flate_dict;
                    state.embed_probe_buf.clear();
                }
            }
            if let Some(id) = state.current_obj_id {
                record_obj_goto_verdict(state, id, false);
            }
            finalize_filespec_obj(state, counts);
            reset_obj_tracking(state);
            state.prev_byte = b'\n';
            i = next_i;
            continue;
        }

        if cur == b'/' {
            let prev_expect_subtype = state.expect_subtype_value;
            let prev_expect_af_rel = state.expect_af_rel_value;
            let prev_expect_action_s = state.expect_action_s;
            let prev_expect_action_type = state.expect_action_type;
            state.expect_subtype_value = false;
            state.expect_af_rel_value = false;
            state.expect_action_s = false;
            state.expect_action_type = false;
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
                if b.is_ascii_alphanumeric()
                    || b == b'_'
                    || b == b'-'
                    || b == b'.'
                    || b == b'+'
                {
                    name_buf[name_len] = b;
                    name_len += 1;
                    j += 1;
                } else {
                    break;
                }
            }

            if name_len > 0 {
                let name_slice = &name_buf[..name_len];
                if state.current_obj_id.is_some() {
                    if had_escape {
                        state.obj_has_non_goto_token = true;
                    } else if prev_expect_action_s {
                        if name_slice == b"GoTo" {
                            state.obj_has_goto_s = true;
                        } else {
                            state.obj_has_non_goto_token = true;
                        }
                    } else if prev_expect_action_type {
                        if name_slice != b"Action" {
                            state.obj_has_non_goto_token = true;
                        }
                    } else if state.container_depth <= 1 && state.obj_has_dict {
                        match name_slice {
                            b"S" => state.expect_action_s = true,
                            b"Type" => state.expect_action_type = true,
                            b"D" => state.obj_has_dest_d = true,
                            _ => state.obj_has_non_goto_token = true,
                        }
                    } else if !is_benign_dest_mode(name_slice) {
                        state.obj_has_non_goto_token = true;
                    }
                }
                if state.in_filter_array {
                    state.filter_chain_len += 1;
                }
                if name_slice == b"Filter" {
                    let mut p = j;
                    while p < len && is_pdf_ws(chunk[p]) {
                        p += 1;
                    }
                    if p < len && chunk[p] == b'[' {
                        state.in_filter_array = true;
                        state.filter_chain_len = 0;
                    }
                } else if name_slice == b"Colors" || name_slice == b"BitsPerComponent" {
                    let mut p = j;
                    while p < len && is_pdf_ws(chunk[p]) {
                        p += 1;
                    }
                    if p < len && (chunk[p] == b'-' || chunk[p].is_ascii_digit()) {
                        let neg = chunk[p] == b'-';
                        if neg {
                            p += 1;
                        }
                        let d_start = p;
                        let mut val: u64 = 0;
                        while p < len && chunk[p].is_ascii_digit() && p - d_start < 12 {
                            val = val.saturating_mul(10).saturating_add((chunk[p] - b'0') as u64);
                            p += 1;
                        }
                        if p > d_start {
                            let mut q = p;
                            while q < len && is_pdf_ws(chunk[q]) {
                                q += 1;
                            }
                            // Require direct dictionary boundary (`/` or `>`) so indirect refs like `512 0 R` never misfire
                            if q < len && (chunk[q] == b'/' || chunk[q] == b'>') && (neg || val > 64) {
                                *counts.entry("exploit_decode_parms").or_insert(0) += 1;
                            }
                        }
                    }
                }
                if !state.disable_objstm_inflate {
                    if name_slice == b"ObjStm" {
                        state.is_objstm_dict = true;
                    } else if name_slice == b"FlateDecode" {
                        state.is_flate_dict = true;
                    }
                }
                if prev_expect_subtype && name_slice == b"application/mathml+xml" {
                    state.obj_has_mathml_subtype = true;
                }
                if prev_expect_af_rel && name_slice == b"Supplement" {
                    state.obj_has_supplement_rel = true;
                }
                state.pending_string_ctx = match name_slice {
                    b"URI" => StringContext::Uri,
                    b"F" | b"UF" | b"DOS" | b"Unix" | b"Mac" | b"EmbeddedFile" => {
                        StringContext::FileRef
                    }
                    _ => StringContext::None,
                };
                if name_slice == b"Subtype" {
                    state.expect_subtype_value = true;
                } else if name_slice == b"AFRelationship" {
                    state.expect_af_rel_value = true;
                } else if name_slice == b"F" || name_slice == b"UF" {
                    state.expect_filespec_name_str = true;
                } else if name_slice == b"EmbeddedFile" {
                    state.obj_has_embedded_file = true;
                } else if name_slice == b"Filespec" {
                    state.obj_has_filespec = true;
                } else if matches!(name_slice, b"DOS" | b"Unix" | b"Mac" | b"URL" | b"V") {
                    state.obj_has_unsafe_filespec_key = true;
                }
                let key_opt: Option<&'static str> = match name_buf[0] {
                    b'J' => match name_slice {
                        b"JavaScript" | b"JS" => Some("javascript"),
                        b"JBIG2Decode" => Some("jbig2"),
                        _ => None,
                    },
                    b'L' if name_slice == b"Launch" => Some("launch"),
                    b'O' if name_slice == b"OpenAction" => {
                        let mut p = j;
                        while p < len && is_pdf_ws(chunk[p]) {
                            p += 1;
                        }
                        if p < len
                            && (chunk[p] == b'['
                                || (!had_escape && is_inline_benign_goto_dict(chunk, p)))
                        {
                            Some("open_action_dest")
                        } else if !had_escape
                            && state.open_action_refs.len() < MAX_OPEN_ACTION_REFS
                        {
                            if let Some(ref_id) = parse_pdf_indirect_ref(chunk, p) {
                                state.open_action_refs.push(ref_id);
                                None
                            } else {
                                Some("open_action")
                            }
                        } else {
                            Some("open_action")
                        }
                    }
                    b'A' => match name_slice {
                        b"AA" => Some("additional_actions"),
                        b"AcroForm" => Some("acro_form"),
                        _ => None,
                    },
                    b'X' if name_slice == b"XFA" => Some("xfa"),
                    b'S' => match name_slice {
                        b"SubmitForm" => Some("submit_form"),
                        b"Sound" => Some("rich_media"),
                        _ => None,
                    },
                    b'I' if name_slice == b"ImportData" => Some("submit_form"),
                    b'G' => match name_slice {
                        b"GoToR" | b"GoToE" => Some("remote_goto"),
                        b"GoTo3DView" => Some("rich_media"),
                        _ => None,
                    },
                    b'E' if name_slice == b"Encrypt" => Some("encrypted"),
                    b'R' => match name_slice {
                        b"RichMedia" | b"Rendition" => Some("rich_media"),
                        _ => None,
                    },
                    b'M' if name_slice == b"Movie" => Some("rich_media"),
                    b'P' if name_slice == b"PRC" => Some("rich_media"),
                    b'U' => match name_slice {
                        b"URI" => Some("external_uri"),
                        b"U3D" => Some("rich_media"),
                        _ => None,
                    },
                    _ => None,
                };
                if let Some(key) = key_opt {
                    *counts.entry(key).or_insert(0) += 1;
                    if had_escape && key != "open_action_dest" {
                        *obfuscated_names += 1;
                    }
                }
            }
            let next = j.max(start);
            state.prev_byte = chunk[next.saturating_sub(1)];
            i = next;
            continue;
        }

        state.prev_byte = cur;
        i += 1;
    }

    i
}

fn find_trailing_bytes_after_eof(tail: &[u8]) -> (bool, u64, Option<&'static str>) {
    let marker = b"%%EOF";
    if let Some(pos) = tail.windows(marker.len()).rposition(|w| w == marker) {
        let after = &tail[pos + marker.len()..];
        let mut first_non_ws = 0usize;
        while first_non_ws < after.len()
            && (after[first_non_ws].is_ascii_whitespace() || after[first_non_ws] == 0)
        {
            first_non_ws += 1;
        }
        let trimmed = &after[first_non_ws..];
        let trailing_exec = if trimmed.len() >= 4 {
            detect_polyglot_prefix(&trimmed[..trimmed.len().min(64)])
        } else {
            None
        };
        let non_ws_after = after
            .iter()
            .filter(|b| !b.is_ascii_whitespace() && **b != 0)
            .count();
        (true, non_ws_after as u64, trailing_exec)
    } else {
        (false, 0, None)
    }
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

fn strip_code_and_pre_blocks(lower_text: &str) -> String {
    let mut out = String::with_capacity(lower_text.len());
    let mut i = 0usize;
    while i < lower_text.len() {
        let rest = &lower_text[i..];
        if let Some(lt) = rest.find('<') {
            out.push_str(&rest[..lt]);
            let pos = i + lt;
            let after = &lower_text[pos..];
            let block_end_tag = if after.starts_with("<code")
                && after
                    .as_bytes()
                    .get(5)
                    .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>')
            {
                Some("</code>")
            } else if after.starts_with("<pre")
                && after
                    .as_bytes()
                    .get(4)
                    .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>')
            {
                Some("</pre>")
            } else {
                None
            };
            if let Some(close_tag) = block_end_tag {
                if let Some(close_rel) = after.find(close_tag) {
                    out.push(' ');
                    i = pos + close_rel + close_tag.len();
                    continue;
                }
            }
            out.push('<');
            i = pos + 1;
        } else {
            out.push_str(rest);
            break;
        }
    }
    out
}

fn has_attr_url_prefix(lower_text: &str, scheme_prefixes: &[&str]) -> bool {
    const ATTR_NAMES: &[&str] = &["href", "src", "action", "xlink:href", "formaction"];
    let bytes = lower_text.as_bytes();
    for attr in ATTR_NAMES {
        let mut cursor = 0usize;
        while let Some(rel) = lower_text[cursor..].find(attr) {
            let pos = cursor + rel;
            let prev_ok = pos == 0
                || bytes[pos - 1].is_ascii_whitespace()
                || bytes[pos - 1] == b'<'
                || bytes[pos - 1] == b';';
            let mut p = pos + attr.len();
            if prev_ok {
                while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                    p += 1;
                }
                if p < bytes.len() && bytes[p] == b'=' {
                    p += 1;
                    while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                        p += 1;
                    }
                    if p < bytes.len() && (bytes[p] == b'"' || bytes[p] == b'\'') {
                        p += 1;
                    }
                    while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                        p += 1;
                    }
                    let val_rest = &lower_text[p..];
                    if scheme_prefixes.iter().any(|s| val_rest.starts_with(s)) {
                        return true;
                    }
                }
            }
            cursor = (pos + attr.len()).max(cursor + 1);
        }
    }
    false
}

fn has_active_script_or_js_uri(lower_text: &str) -> bool {
    let without_code = strip_code_and_pre_blocks(lower_text);
    let mut cursor = 0usize;
    let bytes = without_code.as_bytes();
    while let Some(rel) = without_code[cursor..].find("<script") {
        let pos = cursor + rel;
        let after = pos + 7;
        if bytes
            .get(after)
            .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
        {
            return true;
        }
        cursor = after;
    }
    has_attr_url_prefix(&without_code, &["javascript:"])
}

fn has_external_resource_url(lower_text: &str) -> bool {
    if has_attr_url_prefix(lower_text, &["http://", "https://"]) {
        return true;
    }
    let bytes = lower_text.as_bytes();
    let mut cursor = 0usize;
    while let Some(rel) = lower_text[cursor..].find("url(") {
        let mut p = cursor + rel + 4;
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        if p < bytes.len() && (bytes[p] == b'"' || bytes[p] == b'\'') {
            p += 1;
        }
        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
            p += 1;
        }
        let rest = &lower_text[p..];
        if rest.starts_with("http://") || rest.starts_with("https://") {
            return true;
        }
        cursor = cursor + rel + 4;
    }
    false
}

pub fn scan_epub_file_security(path: &Path) -> Result<PdfSecurityReport, String> {
    use zip::ZipArchive;
    let start = Instant::now();
    let file = File::open(path).map_err(|e| format!("Failed opening EPUB for scan: {}", e))?;
    let total_bytes = file.metadata().map_err(|e| e.to_string())?.len();
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("Invalid EPUB ZIP archive: {}", e))?;

    let mut findings: Vec<PdfSecurityFinding> = Vec::new();
    let mut push = |code: &str, severity: &str, title: &str, detail: &str, count: usize| {
        findings.push(PdfSecurityFinding {
            code: code.to_string(),
            severity: severity.to_string(),
            title: title.to_string(),
            detail: detail.to_string(),
            count,
        });
    };

    const MAX_ENTRIES: usize = 10_000;
    const MAX_TOTAL_UNCOMPRESSED: u64 = 512 * 1024 * 1024;
    const MAX_ENTRY_PROBE: usize = 512 * 1024;

    if archive.len() > MAX_ENTRIES {
        push(
            "epub_zip_bomb",
            "high",
            "Excessive Archive Entries",
            "EPUB contains over 10,000 ZIP entries, matching a container DoS pattern.",
            archive.len(),
        );
    }

    let mut total_uncompressed = 0u64;
    let mut traversal_hits = 0usize;
    let mut exec_hits = 0usize;
    let mut xxe_hits = 0usize;
    let mut script_hits = 0usize;
    let mut bomb_hits = 0usize;
    let mut drm_hits = 0usize;
    let mut external_uri_hits = 0usize;

    for i in 0..archive.len().min(MAX_ENTRIES) {
        let Ok(entry) = archive.by_index(i) else {
            continue;
        };
        let name = entry.name().to_string();
        let compressed = entry.compressed_size();
        let uncompressed = entry.size();
        total_uncompressed = total_uncompressed.saturating_add(uncompressed);

        if !crate::epub_native::is_safe_epub_entry_path(&name) && !name.ends_with('/') {
            traversal_hits += 1;
        }
        if uncompressed >= 1024 * 1024 && uncompressed > compressed.saturating_mul(100) {
            bomb_hits += 1;
        }
        let lower_name = name.to_ascii_lowercase();
        let is_xml_or_html = lower_name.ends_with(".xhtml")
            || lower_name.ends_with(".html")
            || lower_name.ends_with(".htm")
            || lower_name.ends_with(".xml")
            || lower_name.ends_with(".opf")
            || lower_name.ends_with(".ncx");
        let is_encryption = lower_name == "meta-inf/encryption.xml";
        let is_suspicious_ext = [
            ".exe", ".dll", ".bat", ".cmd", ".ps1", ".vbs", ".hta", ".scr", ".msi", ".sh", ".js",
        ]
        .iter()
        .any(|ext| lower_name.ends_with(ext));

        if is_suspicious_ext && !lower_name.ends_with(".js") {
            exec_hits += 1;
        }
        if lower_name.ends_with(".js") {
            script_hits += 1;
        }

        if is_xml_or_html || is_encryption || !lower_name.ends_with('/') {
            let mut probe = Vec::new();
            let read_cap = if is_xml_or_html || is_encryption {
                MAX_ENTRY_PROBE
            } else {
                256
            };
            let _ = entry.take(read_cap as u64).read_to_end(&mut probe);
            if !probe.is_empty() {
                if !is_xml_or_html && is_executable_or_script_payload(&probe) {
                    exec_hits += 1;
                }
                if is_xml_or_html {
                    let lower_text = String::from_utf8_lossy(&probe).to_ascii_lowercase();
                    if lower_text.contains("<!entity")
                        && (lower_text.contains("system") || lower_text.contains("public"))
                    {
                        xxe_hits += 1;
                    }
                    if has_active_script_or_js_uri(&lower_text) {
                        script_hits += 1;
                    }
                    if has_external_resource_url(&lower_text) {
                        external_uri_hits += 1;
                    }
                    if is_encryption {
                        let only_font_obfuscation = lower_text.contains("idpf.org/2008/embedding")
                            && !lower_text.contains(".xhtml")
                            && !lower_text.contains(".html");
                        if !only_font_obfuscation && lower_text.contains("<encrypteddata") {
                            drm_hits += 1;
                        }
                    }
                }
            }
        }
    }

    if total_uncompressed > MAX_TOTAL_UNCOMPRESSED {
        bomb_hits += 1;
    }
    if traversal_hits > 0 {
        push(
            "epub_path_traversal",
            "high",
            "Unsafe Archive Entry Path",
            "EPUB archive contains path-traversal or absolute file paths (../ or /).",
            traversal_hits,
        );
    }
    if bomb_hits > 0 {
        push(
            "epub_zip_bomb",
            "high",
            "Decompression Bomb Suspected",
            "EPUB entries expand beyond safe limits (>100x ratio or >512 MiB total).",
            bomb_hits,
        );
    }
    if xxe_hits > 0 {
        push(
            "epub_xxe",
            "high",
            "XML External Entity (XXE)",
            "EPUB XML/XHTML declares external DTD entities that can target local files.",
            xxe_hits,
        );
    }
    if exec_hits > 0 {
        push(
            "embedded_executable_payload",
            "high",
            "Embedded Executable Payload",
            "EPUB container includes executable binaries or unsafe script files.",
            exec_hits,
        );
    }
    if drm_hits > 0 {
        push(
            "epub_drm",
            "warning",
            "DRM-Protected Content",
            "EPUB declares encrypted chapter content (META-INF/encryption.xml) that cannot be displayed without removing DRM.",
            drm_hits,
        );
    }
    if script_hits > 0 {
        push(
            "epub_scripts",
            "warning",
            "Embedded Scripts Stripped",
            "EPUB contains <script> tags or JavaScript references. Folio strips all scripts and styles before rendering.",
            script_hits,
        );
    }
    if external_uri_hits > 0 {
        push(
            "external_uri",
            "info",
            "External Hyperlinks",
            "Book chapters reference external web URLs. Remote tracking images are blocked.",
            external_uri_hits,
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

    Ok(PdfSecurityReport {
        risk_level,
        pdf_version: Some("EPUB".to_string()),
        has_eof: true,
        leading_bytes: 0,
        trailing_bytes: 0,
        is_encrypted: drm_hits > 0,
        obfuscated_names: 0,
        scanned_bytes: total_bytes,
        total_bytes,
        elapsed_ms: start.elapsed().as_millis() as u64,
        findings,
    })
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
}
