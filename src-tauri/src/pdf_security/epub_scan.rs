use super::pdf_tokens::is_executable_or_script_payload;
use super::{PdfSecurityFinding, PdfSecurityReport};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::time::Instant;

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
