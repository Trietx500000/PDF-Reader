//! Native disk-streaming EPUB 2 / EPUB 3 package reader and FTS5 chapter indexer.
//!
//! Uses Folio's existing `zip` crate (`ZipArchive<File>`) so only the active chapter XHTML
//! and its referenced images are read into memory — keeping idle EPUB RAM minimal even on
//! large illustrated books. All archive entry paths are strictly validated against traversal
//! and every read is bounded by byte caps.

use crate::pdf_store::resolve_pdf_source_path;
use crate::search_index::{PageTextInput, SearchIndexConn};
use crate::validate_doc_hash;
use serde::Serialize;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;
use tauri::AppHandle;
use zip::ZipArchive;

const MAX_XML_ENTRY_BYTES: usize = 4 * 1024 * 1024;
const MAX_READ_ENTRY_BYTES: usize = 16 * 1024 * 1024;
const MAX_SPINE_ITEMS: usize = 2_000;
const MAX_TOC_ITEMS: usize = 2_000;
const MAX_CHAPTER_TEXT_BYTES: usize = 200_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubSpineItem {
    pub id: String,
    pub href: String,
    pub media_type: String,
    pub linear: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubTocEntry {
    pub title: String,
    pub href: String,
    pub spine_index: usize,
    pub fragment: Option<String>,
    pub level: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubPackageInfo {
    pub title: String,
    pub author: String,
    pub language: String,
    pub direction: String, // "ltr" | "rtl"
    pub cover_path: Option<String>,
    pub spine: Vec<EpubSpineItem>,
    pub toc: Vec<EpubTocEntry>,
}

pub fn is_safe_epub_entry_path(name: &str) -> bool {
    if name.is_empty() || name.len() > 512 {
        return false;
    }
    if name.contains('\0') || name.contains('\\') || name.starts_with('/') {
        return false;
    }
    // Reject Windows drive-letter prefixes
    let bytes = name.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !name.split('/').any(|seg| seg == ".." || seg == ".")
}

fn percent_decode_str(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn resolve_relative_zip_path(base_dir: &str, raw_href: &str) -> Option<String> {
    let without_frag = raw_href.split('#').next().unwrap_or(raw_href);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag).trim();
    if without_query.is_empty() {
        return None;
    }
    let decoded = percent_decode_str(without_query);
    if decoded.contains('\0') || decoded.contains('\\') {
        return None;
    }
    let mut segments: Vec<&str> = Vec::new();
    let source = if decoded.starts_with('/') {
        decoded.trim_start_matches('/')
    } else {
        for seg in base_dir.split('/') {
            if !seg.is_empty() && seg != "." {
                segments.push(seg);
            }
        }
        decoded.as_str()
    };
    for seg in source.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            segments.pop()?;
        } else {
            segments.push(seg);
        }
    }
    let joined = segments.join("/");
    if is_safe_epub_entry_path(&joined) {
        Some(joined)
    } else {
        None
    }
}

fn dir_of(path: &str) -> &str {
    match path.rsplit_once('/') {
        Some((dir, _)) => dir,
        None => "",
    }
}

fn read_zip_entry_bounded(
    archive: &mut ZipArchive<File>,
    entry_path: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if !is_safe_epub_entry_path(entry_path) {
        return Err("Unsafe EPUB entry path rejected".to_string());
    }
    let entry = archive
        .by_name(entry_path)
        .map_err(|_| format!("EPUB entry not found: {}", entry_path))?;
    let mut limited = entry.take((max_bytes + 1) as u64);
    let mut buf = Vec::new();
    limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading EPUB entry: {}", e))?;
    if buf.len() > max_bytes {
        return Err("EPUB entry exceeds maximum safe size".to_string());
    }
    Ok(buf)
}

fn find_open_tag(lower: &str, needle: &str, from: usize) -> Option<usize> {
    let mut cursor = from;
    let bytes = lower.as_bytes();
    while let Some(rel) = lower[cursor..].find(needle) {
        let pos = cursor + rel;
        let after = pos + needle.len();
        if bytes
            .get(after)
            .is_some_and(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
        {
            return Some(pos);
        }
        cursor = after;
    }
    None
}

fn find_zip_entry_ci_with_map(
    archive: &mut ZipArchive<File>,
    lower_map: &mut Option<HashMap<String, String>>,
    target: &str,
    max_bytes: usize,
) -> Result<(String, Vec<u8>), String> {
    if let Ok(bytes) = read_zip_entry_bounded(archive, target, max_bytes) {
        return Ok((target.to_string(), bytes));
    }
    let map = lower_map.get_or_insert_with(|| {
        let mut m = HashMap::with_capacity(archive.len());
        for i in 0..archive.len() {
            if let Ok(e) = archive.by_index(i) {
                let name = e.name().to_string();
                m.entry(name.to_ascii_lowercase()).or_insert(name);
            }
        }
        m
    });
    let target_lower = target.to_ascii_lowercase();
    let Some(name) = map.get(&target_lower).cloned() else {
        return Err(format!("EPUB entry not found: {}", target));
    };
    let bytes = read_zip_entry_bounded(archive, &name, max_bytes)?;
    Ok((name, bytes))
}

fn find_zip_entry_ci(
    archive: &mut ZipArchive<File>,
    target: &str,
    max_bytes: usize,
) -> Result<(String, Vec<u8>), String> {
    let mut tmp = None;
    find_zip_entry_ci_with_map(archive, &mut tmp, target, max_bytes)
}

fn decode_xml_entities(input: &str) -> Cow<'_, str> {
    if !input.contains('&') {
        return Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';').filter(|&p| p <= 12) {
            let ent = &after[..semi];
            let replacement = match ent {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                s if s.starts_with("#x") || s.starts_with("#X") => {
                    u32::from_str_radix(&s[2..], 16).ok().and_then(char::from_u32)
                }
                s if s.starts_with('#') => s[1..].parse::<u32>().ok().and_then(char::from_u32),
                _ => None,
            };
            if let Some(ch) = replacement {
                out.push(ch);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    Cow::Owned(out)
}

fn parse_xml_attr(attrs: &str, name: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let target = name.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let key = &bytes[key_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            if key_start == i && i < bytes.len() {
                i += 1;
            }
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        if quote == b'"' || quote == b'\'' {
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let val = &attrs[val_start..i];
            if i < bytes.len() {
                i += 1;
            }
            if key.eq_ignore_ascii_case(target) {
                return Some(decode_xml_entities(val).trim().to_string());
            }
        } else {
            let val_start = i;
            while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let val = &attrs[val_start..i];
            if key.eq_ignore_ascii_case(target) {
                return Some(decode_xml_entities(val).trim().to_string());
            }
        }
    }
    None
}

fn find_tag_gt(bytes: &[u8], start: usize) -> Option<usize> {
    let mut p = start + 1;
    let mut quote: Option<u8> = None;
    while p < bytes.len() {
        let b = bytes[p];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => {
                if b == b'"' || b == b'\'' {
                    quote = Some(b);
                } else if b == b'>' {
                    return Some(p);
                }
            }
        }
        p += 1;
    }
    None
}

/// Strips XML/HTML tags (and removes `<script>`, `<style>`, `<head>` blocks) to clean plain text.
pub fn strip_markup_to_plain_text(xhtml: &str, max_bytes: usize) -> String {
    let mut out = String::with_capacity(xhtml.len().min(max_bytes) / 2);
    let lower = xhtml.to_ascii_lowercase();
    let bytes = xhtml.as_bytes();
    let mut i = 0usize;
    let mut last_ws = true;

    let push_text = |text: &str, out: &mut String, last_ws: &mut bool| {
        for ch in text.chars() {
            if ch.is_whitespace() {
                if !*last_ws && out.len() < max_bytes {
                    out.push(' ');
                    *last_ws = true;
                }
            } else {
                let ch_len = ch.len_utf8();
                if out.len() + ch_len > max_bytes {
                    break;
                }
                out.push(ch);
                *last_ws = false;
            }
        }
    };

    while i < bytes.len() && out.len() < max_bytes {
        if bytes[i] == b'<' {
            // Preserve literal XML <![CDATA[...]]> text without entity double-decoding or tag stripping
            if xhtml[i..].starts_with("<![CDATA[") {
                let content_start = i + 9;
                let (cdata, next_i) = match xhtml[content_start..].find("]]>") {
                    Some(rel_end) => (
                        &xhtml[content_start..content_start + rel_end],
                        content_start + rel_end + 3,
                    ),
                    None => (&xhtml[content_start..], bytes.len()),
                };
                push_text(cdata, &mut out, &mut last_ws);
                i = next_i;
                continue;
            }
            // Skip XML/HTML comments
            if lower[i..].starts_with("<!--") {
                if let Some(end) = lower[i + 4..].find("-->") {
                    i += 4 + end + 3;
                    continue;
                }
                break;
            }
            // Skip <script>, <style>, <head> blocks (handling self-closing tags like <head/> or <script .../>)
            let is_tag = |prefix: &str| {
                lower[i..].starts_with(prefix)
                    && bytes
                        .get(i + prefix.len())
                        .is_some_and(|b| matches!(b, b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/'))
            };
            let skip_tag: Option<&str> = if is_tag("<script") {
                Some("</script")
            } else if is_tag("<style") {
                Some("</style")
            } else if is_tag("<head") {
                Some("</head")
            } else {
                None
            };
            if let Some(close_needle) = skip_tag {
                let Some(open_gt) = find_tag_gt(bytes, i) else {
                    break;
                };
                if xhtml[i + 1..open_gt].trim_end().ends_with('/') {
                    i = open_gt + 1;
                    continue;
                }
                if let Some(close_rel) = lower[open_gt + 1..].find(close_needle) {
                    let after = open_gt + 1 + close_rel;
                    if let Some(gt) = lower[after..].find('>') {
                        i = after + gt + 1;
                        continue;
                    }
                }
                break;
            }

            if let Some(gt) = xhtml[i..].find('>') {
                let tag_raw = lower[i + 1..i + gt].trim();
                let tag_name = tag_raw
                    .trim_start_matches('/')
                    .split(|c: char| c.is_whitespace() || c == '/')
                    .next()
                    .unwrap_or("");
                if matches!(
                    tag_name,
                    "p" | "div"
                        | "br"
                        | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "li"
                        | "tr"
                        | "blockquote"
                        | "section"
                        | "article"
                ) && !last_ws
                {
                    out.push(' ');
                    last_ws = true;
                }
                i += gt + 1;
                continue;
            }
            break;
        }

        let next_lt = xhtml[i..].find('<').map(|p| i + p).unwrap_or(bytes.len());
        let decoded = decode_xml_entities(&xhtml[i..next_lt]);
        push_text(&decoded, &mut out, &mut last_ws);
        i = next_lt;
    }

    out.trim().to_string()
}

fn extract_tag_text_first(xml: &str, tag_local_names: &[&str]) -> Option<String> {
    let lower = xml.to_ascii_lowercase();
    for needle in tag_local_names {
        let open_pat = format!("<{}", needle.to_ascii_lowercase());
        let mut search_from = 0usize;
        while let Some(rel) = lower[search_from..].find(&open_pat) {
            let start = search_from + rel;
            let after_name = start + open_pat.len();
            let boundary_ok = lower
                .as_bytes()
                .get(after_name)
                .is_some_and(|b| matches!(b, b'>' | b' ' | b'\t' | b'\r' | b'\n'));
            if !boundary_ok {
                search_from = after_name;
                continue;
            }
            let Some(gt_rel) = lower[after_name..].find('>') else {
                break;
            };
            let gt = after_name + gt_rel;
            if lower[after_name..gt].trim_end().ends_with('/') {
                search_from = gt + 1;
                continue;
            }
            let close_pat = format!("</{}", needle.to_ascii_lowercase());
            if let Some(close_rel) = lower[gt + 1..].find(&close_pat) {
                let raw = &xml[gt + 1..gt + 1 + close_rel];
                let cleaned = strip_markup_to_plain_text(raw, 512);
                if !cleaned.is_empty() {
                    return Some(cleaned);
                }
            }
            search_from = gt + 1;
        }
    }
    None
}

fn split_href_fragment(raw_href: &str) -> (&str, Option<String>) {
    match raw_href.split_once('#') {
        Some((p, f)) if !f.is_empty() => (p, Some(percent_decode_str(f))),
        Some((p, _)) => (p, None),
        None => (raw_href, None),
    }
}

fn parse_epub3_nav_toc(
    nav_xml: &str,
    nav_dir: &str,
    spine_index_by_path: &HashMap<String, usize>,
) -> Vec<EpubTocEntry> {
    let lower = nav_xml.to_ascii_lowercase();
    let mut slice = nav_xml;
    let mut search = 0usize;
    while let Some(s) = find_open_tag(&lower, "<nav", search) {
        let Some(gt_rel) = lower[s..].find('>') else {
            break;
        };
        let attrs = &lower[s..s + gt_rel];
        if attrs.contains("toc") {
            let body_start = s + gt_rel + 1;
            if let Some(end_rel) = lower[body_start..].find("</nav>") {
                slice = &nav_xml[body_start..body_start + end_rel];
                break;
            }
        }
        search = s + gt_rel + 1;
    }

    let mut toc = Vec::new();
    let s_lower = slice.to_ascii_lowercase();
    let mut i = 0usize;
    let mut list_depth = 0usize;
    while i < slice.len() && toc.len() < MAX_TOC_ITEMS {
        let Some(lt_rel) = s_lower[i..].find('<') else {
            break;
        };
        let lt = i + lt_rel;
        if s_lower[lt..].starts_with("<ol") {
            list_depth = list_depth.saturating_add(1);
            i = lt + 3;
            continue;
        }
        if s_lower[lt..].starts_with("</ol") {
            list_depth = list_depth.saturating_sub(1);
            i = lt + 4;
            continue;
        }
        if s_lower[lt..].starts_with("<a ")
            || s_lower[lt..].starts_with("<a\n")
            || s_lower[lt..].starts_with("<a\t")
        {
            let Some(gt_rel) = s_lower[lt..].find('>') else {
                break;
            };
            let gt = lt + gt_rel;
            let attrs = &slice[lt + 2..gt];
            if let Some(close_rel) = s_lower[gt + 1..].find("</a>") {
                let raw_href = parse_xml_attr(attrs, "href").unwrap_or_default();
                let title = strip_markup_to_plain_text(&slice[gt + 1..gt + 1 + close_rel], 256);
                if !raw_href.is_empty() && !title.is_empty() {
                    let (file_part, fragment) = split_href_fragment(&raw_href);
                    if let Some(resolved) = resolve_relative_zip_path(nav_dir, file_part) {
                        let spine_index = spine_index_by_path.get(&resolved).copied().unwrap_or(0);
                        toc.push(EpubTocEntry {
                            title,
                            href: resolved,
                            spine_index,
                            fragment,
                            level: list_depth.saturating_sub(1).min(4),
                        });
                    }
                }
                i = gt + 1 + close_rel + 4;
                continue;
            }
            i = gt + 1;
            continue;
        }
        i = lt + 1;
    }
    toc
}

fn parse_ncx_toc(
    ncx_xml: &str,
    ncx_dir: &str,
    spine_index_by_path: &HashMap<String, usize>,
) -> Vec<EpubTocEntry> {
    let lower = ncx_xml.to_ascii_lowercase();
    let mut toc = Vec::new();
    let mut i = 0usize;
    let mut depth = 0usize;
    let mut in_nav_map = false;

    while i < ncx_xml.len() && toc.len() < MAX_TOC_ITEMS {
        let Some(lt_rel) = lower[i..].find('<') else {
            break;
        };
        let lt = i + lt_rel;
        if !in_nav_map {
            if lower[lt..].starts_with("<navmap") {
                in_nav_map = true;
            }
            i = lt + 1;
            continue;
        }
        if lower[lt..].starts_with("</navmap") {
            break;
        }
        if lower[lt..].starts_with("</navpoint") {
            depth = depth.saturating_sub(1);
            i = lt + 10;
            continue;
        }
        if lower[lt..].starts_with("<navpoint") {
            let level = depth.min(4);
            depth = depth.saturating_add(1);
            let Some(gt_rel) = lower[lt..].find('>') else {
                break;
            };
            let after_open = lt + gt_rel + 1;
            let next_open = lower[after_open..].find("<navpoint").map(|p| after_open + p);
            let next_close = lower[after_open..].find("</navpoint").map(|p| after_open + p);
            let block_end = match (next_open, next_close) {
                (Some(a), Some(b)) => a.min(b),
                (Some(a), None) => a,
                (None, Some(b)) => b,
                (None, None) => ncx_xml.len(),
            };
            let block = &ncx_xml[after_open..block_end];
            let title = extract_tag_text_first(block, &["text"]).unwrap_or_default();
            let b_lower = block.to_ascii_lowercase();
            let src = b_lower.find("<content").and_then(|c_pos| {
                let gt = b_lower[c_pos..].find('>')?;
                parse_xml_attr(&block[c_pos + 8..c_pos + gt], "src")
            });
            if let Some(raw_src) = src {
                let (file_part, fragment) = split_href_fragment(&raw_src);
                if let Some(resolved) = resolve_relative_zip_path(ncx_dir, file_part) {
                    let spine_index = spine_index_by_path.get(&resolved).copied().unwrap_or(0);
                    toc.push(EpubTocEntry {
                        title: if title.is_empty() {
                            format!("Chapter {}", spine_index + 1)
                        } else {
                            title
                        },
                        href: resolved,
                        spine_index,
                        fragment,
                        level,
                    });
                }
            }
            i = after_open;
            continue;
        }
        i = lt + 1;
    }
    toc
}

fn parse_opf_package(archive: &mut ZipArchive<File>) -> Result<EpubPackageInfo, String> {
    let (_, container_bytes) =
        find_zip_entry_ci(archive, "META-INF/container.xml", MAX_XML_ENTRY_BYTES)?;
    let container_xml = String::from_utf8_lossy(&container_bytes);
    let c_lower = container_xml.to_ascii_lowercase();
    let opf_path = find_open_tag(&c_lower, "<rootfile", 0)
        .and_then(|pos| {
            let gt = c_lower[pos..].find('>')?;
            parse_xml_attr(&container_xml[pos + 9..pos + gt], "full-path")
        })
        .map(|p| percent_decode_str(&p))
        .ok_or_else(|| "Invalid EPUB: missing rootfile in container.xml".to_string())?;

    if !is_safe_epub_entry_path(&opf_path) {
        return Err("Invalid EPUB: unsafe OPF package path".to_string());
    }

    let (actual_opf_path, opf_bytes) = find_zip_entry_ci(archive, &opf_path, MAX_XML_ENTRY_BYTES)?;
    let opf_xml = String::from_utf8_lossy(&opf_bytes);
    let opf_dir = dir_of(&actual_opf_path);
    let o_lower = opf_xml.to_ascii_lowercase();

    let title = extract_tag_text_first(&opf_xml, &["dc:title", "title"])
        .unwrap_or_else(|| "Untitled Book".to_string());
    let author = extract_tag_text_first(&opf_xml, &["dc:creator", "creator"]).unwrap_or_default();
    let language = extract_tag_text_first(&opf_xml, &["dc:language", "language"])
        .unwrap_or_else(|| "en".to_string());

    let mut cover_meta_id: Option<String> = None;
    let mut scan = 0usize;
    while let Some(pos) = find_open_tag(&o_lower, "<meta", scan) {
        let Some(gt_rel) = o_lower[pos..].find('>') else {
            break;
        };
        let attrs = &opf_xml[pos + 5..pos + gt_rel];
        if parse_xml_attr(attrs, "name").is_some_and(|n| n.eq_ignore_ascii_case("cover")) {
            cover_meta_id = parse_xml_attr(attrs, "content");
            break;
        }
        scan = pos + gt_rel + 1;
    }

    struct ManifestItem {
        id: String,
        href: String,
        media_type: String,
        properties: String,
    }
    let mut manifest: HashMap<String, ManifestItem> = HashMap::new();
    let mut nav_path: Option<String> = None;
    let mut cover_path: Option<String> = None;
    let mut ncx_id_fallback: Option<String> = None;

    scan = 0;
    while let Some(rel) = o_lower[scan..].find("<item") {
        let pos = scan + rel;
        let after = pos + 5;
        let is_item = o_lower
            .as_bytes()
            .get(after)
            .is_some_and(|b| b.is_ascii_whitespace());
        if !is_item {
            scan = after;
            continue;
        }
        let Some(gt_rel) = o_lower[after..].find('>') else {
            break;
        };
        let attrs = &opf_xml[after..after + gt_rel];
        if let (Some(id), Some(raw_href)) = (
            parse_xml_attr(attrs, "id"),
            parse_xml_attr(attrs, "href"),
        ) {
            if let Some(resolved) = resolve_relative_zip_path(opf_dir, &raw_href) {
                let media_type = parse_xml_attr(attrs, "media-type").unwrap_or_default();
                let properties = parse_xml_attr(attrs, "properties").unwrap_or_default();
                let prop_tokens: Vec<&str> = properties.split_whitespace().collect();
                if prop_tokens.iter().any(|p| p.eq_ignore_ascii_case("nav")) && nav_path.is_none() {
                    nav_path = Some(resolved.clone());
                }
                if prop_tokens
                    .iter()
                    .any(|p| p.eq_ignore_ascii_case("cover-image"))
                    && cover_path.is_none()
                {
                    cover_path = Some(resolved.clone());
                }
                if media_type.eq_ignore_ascii_case("application/x-dtbncx+xml")
                    && ncx_id_fallback.is_none()
                {
                    ncx_id_fallback = Some(id.clone());
                }
                manifest.insert(
                    id.clone(),
                    ManifestItem {
                        id,
                        href: resolved,
                        media_type,
                        properties,
                    },
                );
            }
        }
        scan = after + gt_rel + 1;
    }

    if cover_path.is_none() {
        if let Some(cid) = cover_meta_id {
            if let Some(item) = manifest.get(&cid) {
                if item.media_type.starts_with("image/") {
                    cover_path = Some(item.href.clone());
                }
            }
        }
    }

    let mut direction = "ltr".to_string();
    let mut spine_toc_id = ncx_id_fallback;
    let mut spine: Vec<EpubSpineItem> = Vec::new();
    let mut seen_spine = HashSet::new();

    if let Some(spine_start) = find_open_tag(&o_lower, "<spine", 0) {
        if let Some(gt_rel) = o_lower[spine_start..].find('>') {
            let spine_attrs = &opf_xml[spine_start + 6..spine_start + gt_rel];
            if parse_xml_attr(spine_attrs, "page-progression-direction")
                .is_some_and(|d| d.eq_ignore_ascii_case("rtl"))
            {
                direction = "rtl".to_string();
            }
            if let Some(toc_attr) = parse_xml_attr(spine_attrs, "toc") {
                spine_toc_id = Some(toc_attr);
            }
            let body_start = spine_start + gt_rel + 1;
            let body_end = o_lower[body_start..]
                .find("</spine>")
                .map(|p| body_start + p)
                .unwrap_or(opf_xml.len());
            let spine_body = &opf_xml[body_start..body_end];
            let sb_lower = spine_body.to_ascii_lowercase();
            let mut s_pos = 0usize;
            while let Some(p) = find_open_tag(&sb_lower, "<itemref", s_pos) {
                if spine.len() >= MAX_SPINE_ITEMS {
                    break;
                }
                let Some(igt) = sb_lower[p..].find('>') else {
                    break;
                };
                let attrs = &spine_body[p + 8..p + igt];
                if let Some(idref) = parse_xml_attr(attrs, "idref") {
                    let linear = !parse_xml_attr(attrs, "linear")
                        .is_some_and(|l| l.eq_ignore_ascii_case("no"));
                    if let Some(item) = manifest.get(&idref) {
                        if seen_spine.insert(item.id.clone()) && !item.properties.contains("nav") {
                            spine.push(EpubSpineItem {
                                id: item.id.clone(),
                                href: item.href.clone(),
                                media_type: item.media_type.clone(),
                                linear,
                            });
                        }
                    }
                }
                s_pos = p + igt + 1;
            }
        }
    }

    if spine.is_empty() {
        for item in manifest.values() {
            if item.media_type.contains("html") && spine.len() < MAX_SPINE_ITEMS {
                spine.push(EpubSpineItem {
                    id: item.id.clone(),
                    href: item.href.clone(),
                    media_type: item.media_type.clone(),
                    linear: true,
                });
            }
        }
    }

    if spine.is_empty() {
        return Err("Invalid EPUB: contains zero readable chapters".to_string());
    }

    let spine_index_by_path: HashMap<String, usize> = spine
        .iter()
        .enumerate()
        .map(|(i, s)| (s.href.clone(), i))
        .collect();

    let mut toc: Vec<EpubTocEntry> = Vec::new();
    if let Some(nav_href) = nav_path {
        if let Ok((actual_nav, nav_bytes)) =
            find_zip_entry_ci(archive, &nav_href, MAX_XML_ENTRY_BYTES)
        {
            let nav_xml = String::from_utf8_lossy(&nav_bytes);
            toc = parse_epub3_nav_toc(&nav_xml, dir_of(&actual_nav), &spine_index_by_path);
        }
    }
    if toc.is_empty() {
        if let Some(ncx_id) = spine_toc_id {
            if let Some(ncx_item) = manifest.get(&ncx_id) {
                if let Ok((actual_ncx, ncx_bytes)) =
                    find_zip_entry_ci(archive, &ncx_item.href, MAX_XML_ENTRY_BYTES)
                {
                    let ncx_xml = String::from_utf8_lossy(&ncx_bytes);
                    toc = parse_ncx_toc(&ncx_xml, dir_of(&actual_ncx), &spine_index_by_path);
                }
            }
        }
    }
    if toc.is_empty() {
        toc = spine
            .iter()
            .enumerate()
            .map(|(idx, s)| EpubTocEntry {
                title: format!("Chapter {}", idx + 1),
                href: s.href.clone(),
                spine_index: idx,
                fragment: None,
                level: 0,
            })
            .collect();
    }

    Ok(EpubPackageInfo {
        title,
        author,
        language,
        direction,
        cover_path,
        spine,
        toc,
    })
}

struct CachedEpubArchive {
    doc_hash: String,
    path: PathBuf,
    file_len: u64,
    mtime_ms: i64,
    archive: ZipArchive<File>,
    lower_names: Option<HashMap<String, String>>,
}

#[derive(Default)]
struct EpubCacheState {
    generation: u64,
    entry: Option<CachedEpubArchive>,
}

static EPUB_ARCHIVE_CACHE: OnceLock<Mutex<EpubCacheState>> = OnceLock::new();

fn epub_cache() -> &'static Mutex<EpubCacheState> {
    EPUB_ARCHIVE_CACHE.get_or_init(|| Mutex::new(EpubCacheState::default()))
}

fn open_epub_file_shared(path: &Path) -> std::io::Result<File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Allow concurrent deletion/renaming on Windows even while EPUB reads/indexing run
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x7)
            .open(path)
    }
    #[cfg(not(windows))]
    {
        File::open(path)
    }
}

fn epub_file_stamp(path: &Path) -> Result<(u64, i64), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Failed to inspect EPUB: {}", e))?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok((meta.len(), mtime_ms))
}

pub(crate) fn evict_epub_archive_cache(doc_hash: &str) {
    let evicted = {
        let mut guard = epub_cache().lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.wrapping_add(1);
        if guard
            .entry
            .as_ref()
            .map(|e| e.doc_hash == doc_hash)
            .unwrap_or(false)
        {
            guard.entry.take()
        } else {
            None
        }
    };
    drop(evicted);
}

#[allow(dead_code)]
pub(crate) fn clear_epub_archive_cache() {
    let evicted = {
        let mut guard = epub_cache().lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.wrapping_add(1);
        guard.entry.take()
    };
    drop(evicted);
}

fn with_cached_epub_archive_with_map<T, F>(
    doc_hash: &str,
    path: &Path,
    op: F,
) -> Result<T, String>
where
    F: FnOnce(&mut ZipArchive<File>, &mut Option<HashMap<String, String>>) -> Result<T, String>,
{
    let (file_len, mtime_ms) = epub_file_stamp(path)?;
    let (observed_gen, taken, stale) = {
        let mut guard = epub_cache().lock().unwrap_or_else(|e| e.into_inner());
        let observed_gen = guard.generation;
        let matches = guard
            .entry
            .as_ref()
            .map(|e| {
                e.doc_hash == doc_hash
                    && e.path == path
                    && e.file_len == file_len
                    && e.mtime_ms == mtime_ms
            })
            .unwrap_or(false);
        if matches {
            (observed_gen, guard.entry.take(), None)
        } else {
            (observed_gen, None, guard.entry.take())
        }
    };
    drop(stale);

    let (mut archive, mut lower_names) = match taken {
        Some(cached) => (cached.archive, cached.lower_names),
        None => {
            let file =
                open_epub_file_shared(path).map_err(|e| format!("Failed opening EPUB: {}", e))?;
            (
                ZipArchive::new(file).map_err(|e| format!("Invalid EPUB ZIP archive: {}", e))?,
                None,
            )
        }
    };

    let res = op(&mut archive, &mut lower_names);
    if res.is_ok() {
        let discarded = {
            let mut guard = epub_cache().lock().unwrap_or_else(|e| e.into_inner());
            if guard.entry.is_none() && guard.generation == observed_gen {
                guard.entry = Some(CachedEpubArchive {
                    doc_hash: doc_hash.to_string(),
                    path: path.to_path_buf(),
                    file_len,
                    mtime_ms,
                    archive,
                    lower_names,
                });
                None
            } else {
                Some(archive)
            }
        };
        drop(discarded);
    }
    res
}

fn with_cached_epub_archive<T, F>(doc_hash: &str, path: &Path, op: F) -> Result<T, String>
where
    F: FnOnce(&mut ZipArchive<File>) -> Result<T, String>,
{
    with_cached_epub_archive_with_map(doc_hash, path, |archive, _| op(archive))
}

pub fn inspect_epub_file(path: &Path) -> Result<EpubPackageInfo, String> {
    let file = open_epub_file_shared(path).map_err(|e| format!("Failed opening EPUB: {}", e))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("Invalid EPUB ZIP archive: {}", e))?;
    parse_opf_package(&mut archive)
}

pub fn read_epub_entry_from_file(path: &Path, entry_path: &str) -> Result<Vec<u8>, String> {
    if !is_safe_epub_entry_path(entry_path) {
        return Err("Unsafe EPUB entry path rejected".to_string());
    }
    let file = open_epub_file_shared(path).map_err(|e| format!("Failed opening EPUB: {}", e))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("Invalid EPUB ZIP archive: {}", e))?;
    let (_, data) = find_zip_entry_ci(&mut archive, entry_path, MAX_READ_ENTRY_BYTES)?;
    Ok(data)
}

pub fn index_epub_file_search(
    path: &Path,
    db_path: &Path,
    doc_hash: &str,
    searchable_title: &str,
) -> Result<usize, String> {
    validate_doc_hash(doc_hash)?;
    let file = open_epub_file_shared(path).map_err(|e| format!("Failed opening EPUB: {}", e))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("Invalid EPUB ZIP archive: {}", e))?;
    let pkg = parse_opf_package(&mut archive)?;

    let mut search_conn = SearchIndexConn::open(db_path)?;
    let mut lower_map = None;
    let mut batch = Vec::with_capacity(25);
    let mut first_flush = true;
    let mut indexed = 0usize;

    for (idx, item) in pkg.spine.iter().enumerate() {
        let Ok((_, raw)) =
            find_zip_entry_ci_with_map(&mut archive, &mut lower_map, &item.href, MAX_XML_ENTRY_BYTES)
        else {
            continue;
        };
        let xhtml = String::from_utf8_lossy(&raw);
        let body = strip_markup_to_plain_text(&xhtml, MAX_CHAPTER_TEXT_BYTES);
        if body.is_empty() {
            continue;
        }
        batch.push(PageTextInput {
            page_num: idx + 1,
            body,
        });
        indexed += 1;
        if batch.len() >= 25 {
            let flush = std::mem::replace(&mut batch, Vec::with_capacity(25));
            search_conn.index_pages(doc_hash, searchable_title, flush, first_flush)?;
            first_flush = false;
        }
    }
    if !batch.is_empty() {
        search_conn.index_pages(doc_hash, searchable_title, batch, first_flush)?;
    } else if first_flush {
        search_conn.delete_doc(doc_hash)?;
    }
    Ok(indexed)
}

#[tauri::command]
pub async fn epub_inspect_package(
    app: AppHandle,
    doc_hash: String,
) -> Result<EpubPackageInfo, String> {
    validate_doc_hash(&doc_hash)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<EpubPackageInfo, String> {
        let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
            return Err("EPUB file not found on disk".to_string());
        };
        with_cached_epub_archive(&doc_hash, &path, parse_opf_package)
    })
    .await
    .map_err(|e| format!("EPUB inspect task failed: {}", e))?
}

#[tauri::command]
pub async fn epub_read_entry(
    app: AppHandle,
    doc_hash: String,
    entry_path: String,
) -> Result<tauri::ipc::Response, String> {
    validate_doc_hash(&doc_hash)?;
    if !is_safe_epub_entry_path(&entry_path) {
        return Err("Unsafe EPUB entry path rejected".to_string());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
            return Err("EPUB file not found on disk".to_string());
        };
        with_cached_epub_archive_with_map(&doc_hash, &path, |archive, lower_map| {
            let (_, data) = find_zip_entry_ci_with_map(
                archive,
                lower_map,
                &entry_path,
                MAX_READ_ENTRY_BYTES,
            )?;
            Ok(data)
        })
    })
    .await
    .map_err(|e| format!("EPUB read task failed: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn epub_evict_cache(doc_hash: String) -> Result<(), String> {
    validate_doc_hash(&doc_hash)?;
    evict_epub_archive_cache(&doc_hash);
    Ok(())
}

#[tauri::command]
pub async fn epub_index_search(
    app: AppHandle,
    doc_hash: String,
    searchable_title: String,
) -> Result<usize, String> {
    validate_doc_hash(&doc_hash)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<usize, String> {
        let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
            return Err("EPUB file not found on disk".to_string());
        };
        let db_path = crate::search_db_path(&app)?;
        index_epub_file_search(&path, &db_path, &doc_hash, &searchable_title)
    })
    .await
    .map_err(|e| format!("EPUB indexing task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn build_sample_epub(epub3: bool) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let mut w = ZipWriter::new(std::io::Cursor::new(&mut buf));
            let stored =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            let deflated =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

            w.start_file("mimetype", stored).unwrap();
            w.write_all(b"application/epub+zip").unwrap();

            w.start_file("META-INF/container.xml", deflated).unwrap();
            w.write_all(br#"<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#).unwrap();

            w.start_file("OEBPS/content.opf", deflated).unwrap();
            let opf = if epub3 {
                r#"<package version="3.0"><metadata><dc:title>Calm Design</dc:title><dc:creator>Ada Lovelace</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/><item id="cov" href="images/cover.png" media-type="image/png" properties="cover-image"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>"#
            } else {
                r#"<package version="2.0"><metadata><dc:title>Old Classic</dc:title><dc:creator>Charles Babbage</dc:creator><dc:language>en</dc:language><meta name="cover" content="cov"/></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/><item id="cov" href="images/cover.png" media-type="image/png"/></manifest><spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>"#
            };
            w.write_all(opf.as_bytes()).unwrap();

            if epub3 {
                w.start_file("OEBPS/nav.xhtml", deflated).unwrap();
                w.write_all(br#"<html><body><nav epub:type="toc"><ol><li><a href="text/ch1.xhtml#start">Introduction</a></li><li><a href="text/ch2.xhtml">Chapter Two</a></li></ol></nav></body></html>"#).unwrap();
            } else {
                w.start_file("OEBPS/toc.ncx", deflated).unwrap();
                w.write_all(br#"<ncx><navMap><navPoint id="p1"><navLabel><text>Prologue</text></navLabel><content src="text/ch1.xhtml"/></navPoint><navPoint id="p2"><navLabel><text>Part I</text></navLabel><content src="text/ch2.xhtml"/></navPoint></navMap></ncx>"#).unwrap();
            }

            w.start_file("OEBPS/text/ch1.xhtml", deflated).unwrap();
            w.write_all(br#"<html><head><style>body{display:none}</style></head><body><h1 id="start">Intro</h1><p>Hello &amp; welcome to <em>Folio</em>.</p><script>alert(1)</script></body></html>"#).unwrap();
            w.start_file("OEBPS/text/ch2.xhtml", deflated).unwrap();
            w.write_all(br#"<html><body><h2>Next</h2><p>Second chapter prose.</p></body></html>"#).unwrap();
            w.start_file("OEBPS/images/cover.png", stored).unwrap();
            w.write_all(b"\x89PNG\r\n\x1a\n").unwrap();
            w.finish().unwrap();
        }
        buf
    }

    #[test]
    fn parses_epub3_nav_and_epub2_ncx_packages() {
        let dir = std::env::temp_dir().join(format!("folio_epub_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let p3 = dir.join("book3.epub");
        std::fs::write(&p3, build_sample_epub(true)).unwrap();
        let info3 = inspect_epub_file(&p3).unwrap();
        assert_eq!(info3.title, "Calm Design");
        assert_eq!(info3.author, "Ada Lovelace");
        assert_eq!(info3.cover_path.as_deref(), Some("OEBPS/images/cover.png"));
        assert_eq!(info3.spine.len(), 2);
        assert_eq!(info3.toc.len(), 2);
        assert_eq!(info3.toc[0].title, "Introduction");
        assert_eq!(info3.toc[0].fragment.as_deref(), Some("start"));

        let p2 = dir.join("book2.epub");
        std::fs::write(&p2, build_sample_epub(false)).unwrap();
        let info2 = inspect_epub_file(&p2).unwrap();
        assert_eq!(info2.title, "Old Classic");
        assert_eq!(info2.author, "Charles Babbage");
        assert_eq!(info2.cover_path.as_deref(), Some("OEBPS/images/cover.png"));
        assert_eq!(info2.toc[0].title, "Prologue");

        let plain = strip_markup_to_plain_text(
            "<html><head><style>body{}</style></head><body><h1>Intro</h1><p>Hello &amp; welcome.</p><script>evil()</script></body></html>",
            1024,
        );
        assert_eq!(plain, "Intro Hello & welcome.");
        assert!(!is_safe_epub_entry_path("../secret"));
        assert_eq!(
            resolve_relative_zip_path("OEBPS/text", "../images/cover.png"),
            Some("OEBPS/images/cover.png".to_string())
        );
        assert!(resolve_relative_zip_path("OEBPS/text", "../../../../etc/passwd").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cached_epub_archive_reuses_invalidates_and_evicts_before_delete() {
        let dir = std::env::temp_dir().join(format!(
            "folio_epub_cache_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let p = dir.join("cached.epub");
        std::fs::write(&p, build_sample_epub(true)).unwrap();
        let hash = "cache_test_epub_01";

        clear_epub_archive_cache();
        let pkg = with_cached_epub_archive(hash, &p, parse_opf_package).unwrap();
        assert_eq!(pkg.title, "Calm Design");

        {
            let guard = epub_cache().lock().unwrap();
            let entry = guard.entry.as_ref().expect("cache populated");
            assert_eq!(entry.doc_hash, hash);
        }

        // Subsequent entry read reuses the cached archive cleanly
        let cover = with_cached_epub_archive(hash, &p, |archive| {
            let (_, bytes) = find_zip_entry_ci(archive, "OEBPS/images/cover.png", 1024)?;
            Ok(bytes)
        })
        .unwrap();
        assert!(cover.starts_with(b"\x89PNG"));

        // Rewriting the file invalidates by length/mtime
        std::fs::write(&p, build_sample_epub(false)).unwrap();
        let pkg2 = with_cached_epub_archive(hash, &p, parse_opf_package).unwrap();
        assert_eq!(pkg2.title, "Old Classic");

        // Eviction drops the handle so file deletion succeeds immediately (even on Windows)
        evict_epub_archive_cache(hash);
        {
            let guard = epub_cache().lock().unwrap();
            assert!(guard.entry.is_none());
        }
        std::fs::remove_file(&p).unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn strip_markup_handles_self_closing_head_script_style_and_cdata() {
        let html = r#"<html><head/><script src="helper.js"/><style media="print"/><header>Top</header><p><![CDATA[Euler & Gauss <1> &amp;]]></p></html>"#;
        let plain = strip_markup_to_plain_text(html, 2048);
        assert_eq!(plain, "Top Euler & Gauss <1> &amp;");

        let opf = r#"<package><metadata><dc:title/><dc:title><![CDATA[Calculus & Analysis <Vol. 1>]]></dc:title></metadata></package>"#;
        assert_eq!(
            extract_tag_text_first(opf, &["dc:title", "title"]).as_deref(),
            Some("Calculus & Analysis <Vol. 1>")
        );
    }
}
