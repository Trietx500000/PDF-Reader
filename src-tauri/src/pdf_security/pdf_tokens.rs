use flate2::read::ZlibDecoder;
use std::collections::HashMap;
use std::io::Read;

pub(super) const SCAN_CHUNK_BYTES: usize = 256 * 1024;
pub(super) const SCAN_OVERLAP_BYTES: usize = 192;
pub(super) const HEADER_PROBE_BYTES: usize = 1024;
pub(super) const TAIL_PROBE_BYTES: usize = 64 * 1024;
/// Safety ceiling so multi-GB files still scan in bounded time (first + last sections scanned).
pub(super) const MAX_FULL_SCAN_BYTES: u64 = 128 * 1024 * 1024;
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
const MAX_SENSITIVE_HEX_BYTES: usize = 512;

pub(super) fn find_pdf_header_offset(bytes: &[u8]) -> Option<(usize, String)> {
    let limit = bytes.len().min(HEADER_PROBE_BYTES);
    let pos = bytes[..limit].windows(5).position(|w| w == b"%PDF-")?;
    let ver_end = (pos + 8).min(bytes.len());
    let ver = String::from_utf8_lossy(&bytes[pos + 5..ver_end])
        .trim_end_matches(|c: char| !c.is_ascii_digit() && c != '.')
        .to_string();
    let version = if ver.is_empty() { None } else { Some(ver) };
    Some((pos, version.unwrap_or_default()))
}

pub(super) fn detect_polyglot_prefix(prefix: &[u8]) -> Option<&'static str> {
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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum StringContext {
    #[default]
    None,
    Uri,
    FileRef,
}

#[derive(Default)]
pub(super) struct TokenScanState {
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
    obj_has_filter: bool,
    expect_filter_value: bool,
    filter_array_depth: usize,
    obj_filter_count: usize,
    obj_has_non_flate_filter: bool,
    in_objstm_stream: bool,
    objstm_is_flate: bool,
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

pub(super) fn resolve_open_action_refs(
    state: &TokenScanState,
    counts: &mut HashMap<&'static str, usize>,
) {
    for id in &state.open_action_refs {
        if state.obj_benign_goto.get(id) == Some(&true) {
            *counts.entry("open_action_dest").or_insert(0) += 1;
        } else {
            *counts.entry("open_action").or_insert(0) += 1;
        }
    }
}

fn merge_nested_objstm_state(parent: &mut TokenScanState, nested: &TokenScanState) {
    for &ref_id in &nested.open_action_refs {
        if parent.open_action_refs.len() >= MAX_OPEN_ACTION_REFS {
            break;
        }
        parent.open_action_refs.push(ref_id);
    }
    for (&id, &is_benign) in &nested.obj_benign_goto {
        record_obj_goto_verdict(parent, id, is_benign);
    }
}

fn mark_unexpected_filter_token(state: &mut TokenScanState) {
    if state.expect_filter_value {
        state.expect_filter_value = false;
        state.obj_has_non_flate_filter = true;
    } else if state.in_filter_array {
        state.obj_has_non_flate_filter = true;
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

pub(super) fn is_executable_or_script_payload(probe: &[u8]) -> bool {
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
    state.obj_has_filter = false;
    state.expect_filter_value = false;
    state.filter_array_depth = 0;
    state.obj_filter_count = 0;
    state.obj_has_non_flate_filter = false;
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

pub(super) fn finalize_current_obj(
    state: &mut TokenScanState,
    counts: &mut HashMap<&'static str, usize>,
) {
    if let Some(id) = state.current_obj_id {
        let is_benign = !state.obj_has_non_goto_token
            && ((state.obj_has_dict && state.obj_has_goto_s && state.obj_has_dest_d)
                || (state.obj_top_is_array && !state.obj_has_dict));
        record_obj_goto_verdict(state, id, is_benign);
    }
    if state.in_objstm_stream {
        state.in_objstm_stream = false;
        state.objstm_is_flate = false;
        state.objstm_overflowed = false;
        state.objstm_buf.clear();
        *counts.entry("objstm_overflow").or_insert(0) += 1;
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
    matches!(
        b,
        b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
    )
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
                    && (k + ext.len() == bytes.len()
                        || !bytes[k + ext.len()].is_ascii_alphanumeric())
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
pub(super) fn scan_window_tokens(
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
                        let is_flate = state.objstm_is_flate;
                        state.in_objstm_stream = false;
                        state.objstm_is_flate = false;
                        state.objstm_overflowed = false;
                        if overflowed {
                            *counts.entry("objstm_overflow").or_insert(0) += 1;
                        } else if !state.disable_objstm_inflate && !raw.is_empty() {
                            if state.objstm_streams_scanned >= MAX_OBJSTM_STREAMS
                                || state.total_objstm_inflated >= MAX_TOTAL_OBJSTM_INFLATED_BYTES
                            {
                                *counts.entry("objstm_budget_capped").or_insert(0) += 1;
                            } else if !is_flate {
                                let remaining_budget =
                                    MAX_TOTAL_OBJSTM_INFLATED_BYTES - state.total_objstm_inflated;
                                if raw.len() > remaining_budget {
                                    *counts.entry("objstm_budget_capped").or_insert(0) += 1;
                                } else {
                                    state.objstm_streams_scanned += 1;
                                    state.total_objstm_inflated += raw.len();
                                    let mut nested_state = TokenScanState {
                                        disable_objstm_inflate: true,
                                        ..TokenScanState::default()
                                    };
                                    let _ = scan_window_tokens(
                                        &raw,
                                        raw.len(),
                                        &mut nested_state,
                                        counts,
                                        obfuscated_names,
                                        risky_ext_hits,
                                        unc_hits,
                                    );
                                    finalize_current_obj(&mut nested_state, counts);
                                    merge_nested_objstm_state(state, &nested_state);
                                }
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
                                        merge_nested_objstm_state(state, &nested_state);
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
                inspect_sensitive_string_bytes(&decoded, ctx, counts, risky_ext_hits, unc_hits);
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
            mark_unexpected_filter_token(state);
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
            mark_unexpected_filter_token(state);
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
            mark_unexpected_filter_token(state);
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
            mark_unexpected_filter_token(state);
            state.container_depth = state.container_depth.saturating_sub(1);
            state.prev_byte = b'>';
            i += 2;
            continue;
        }
        if cur == b'[' {
            if state.in_filter_array {
                state.filter_array_depth = state.filter_array_depth.saturating_add(1);
                state.obj_has_non_flate_filter = true;
            } else if state.expect_filter_value {
                state.expect_filter_value = false;
                state.in_filter_array = true;
                state.filter_array_depth = 1;
                state.filter_chain_len = 0;
            }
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
            if state.expect_filter_value {
                state.expect_filter_value = false;
                state.obj_has_non_flate_filter = true;
            } else if state.in_filter_array {
                state.filter_array_depth = state.filter_array_depth.saturating_sub(1);
                if state.filter_array_depth == 0 {
                    if state.filter_chain_len >= 5 {
                        *counts.entry("filter_chain_bomb").or_insert(0) += 1;
                    }
                    state.in_filter_array = false;
                    state.filter_chain_len = 0;
                }
            }
        }
        if !is_pdf_ws(cur) {
            state.expect_filespec_name_str = false;
            if cur != b'/' {
                state.expect_subtype_value = false;
                state.expect_af_rel_value = false;
                state.expect_action_s = false;
                state.expect_action_type = false;
                state.pending_string_ctx = StringContext::None;
                if cur != b'[' && cur != b']' {
                    mark_unexpected_filter_token(state);
                }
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
            let plain_flate_objstm = state.obj_has_filter
                && state.is_flate_dict
                && !state.obj_has_non_flate_filter
                && state.obj_filter_count == 1;
            if !state.disable_objstm_inflate && state.is_objstm_dict {
                if plain_flate_objstm {
                    state.in_objstm_stream = true;
                    state.objstm_is_flate = true;
                } else if state.obj_has_filter {
                    state.in_objstm_stream = false;
                    state.objstm_is_flate = false;
                    *counts.entry("objstm_overflow").or_insert(0) += 1;
                } else {
                    state.in_objstm_stream = true;
                    state.objstm_is_flate = false;
                }
            } else {
                state.in_objstm_stream = false;
                state.objstm_is_flate = false;
            }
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
            let prev_expect_filter = state.expect_filter_value;
            state.expect_subtype_value = false;
            state.expect_af_rel_value = false;
            state.expect_action_s = false;
            state.expect_action_type = false;
            state.expect_filter_value = false;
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
                if name_slice == b"Filter" {
                    state.obj_has_filter = true;
                    state.expect_filter_value = true;
                } else {
                    if prev_expect_filter {
                        state.obj_filter_count = state.obj_filter_count.saturating_add(1);
                        if name_slice != b"FlateDecode" {
                            state.obj_has_non_flate_filter = true;
                        }
                    } else if state.in_filter_array {
                        state.filter_chain_len += 1;
                        state.obj_filter_count = state.obj_filter_count.saturating_add(1);
                        if name_slice != b"FlateDecode" {
                            state.obj_has_non_flate_filter = true;
                        }
                    }
                    if name_slice == b"Colors" || name_slice == b"BitsPerComponent" {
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
                                val = val
                                    .saturating_mul(10)
                                    .saturating_add((chunk[p] - b'0') as u64);
                                p += 1;
                            }
                            if p > d_start {
                                let mut q = p;
                                while q < len && is_pdf_ws(chunk[q]) {
                                    q += 1;
                                }
                                // Require direct dictionary boundary (`/` or `>`) so indirect refs like `512 0 R` never misfire
                                if q < len
                                    && (chunk[q] == b'/' || chunk[q] == b'>')
                                    && (neg || val > 64)
                                {
                                    *counts.entry("exploit_decode_parms").or_insert(0) += 1;
                                }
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

pub(super) fn find_trailing_bytes_after_eof(tail: &[u8]) -> (bool, u64, Option<&'static str>) {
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
