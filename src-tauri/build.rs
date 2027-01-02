use std::fs;
use std::path::Path;

/// Extracts string entries from a `"resources": [ ... ]` array in a Tauri OS config JSON
/// without requiring extra build-dependencies.
fn extract_bundle_resources(json: &str) -> Vec<String> {
    let Some(key_pos) = json.find("\"resources\"") else {
        return Vec::new();
    };
    let rest = &json[key_pos + "\"resources\"".len()..];
    let Some(open_pos) = rest.find('[') else {
        return Vec::new();
    };
    let rest = &rest[open_pos + 1..];
    let Some(close_pos) = rest.find(']') else {
        return Vec::new();
    };
    let array_body = &rest[..close_pos];

    let mut out = Vec::new();
    let mut chars = array_body.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' {
            let mut item = String::new();
            while let Some(ch) = chars.next() {
                if ch == '\\' {
                    if let Some(escaped) = chars.next() {
                        item.push(escaped);
                    }
                } else if ch == '"' {
                    break;
                } else {
                    item.push(ch);
                }
            }
            let trimmed = item.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
    }
    out
}

fn main() {
    println!("cargo:rerun-if-changed=../dist");
    println!("cargo:rerun-if-changed=../dist/index.html");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let pdfium_enabled = std::env::var_os("CARGO_FEATURE_PDFIUM").is_some();

    let os_conf_name = format!("tauri.{target_os}.conf.json");
    let os_conf_path = Path::new(&os_conf_name);
    let mut resources = Vec::new();
    if os_conf_path.exists() {
        println!("cargo:rerun-if-changed={os_conf_name}");
        if let Ok(contents) = fs::read_to_string(os_conf_path) {
            resources = extract_bundle_resources(&contents);
        }
    }

    for rel in resources {
        println!("cargo:rerun-if-changed={rel}");
        let path = Path::new(&rel);
        let is_pdfium = rel.to_ascii_lowercase().contains("pdfium");
        if pdfium_enabled && is_pdfium {
            let len = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
            if len == 0 {
                panic!(
                    "Missing verified PDFium library at src-tauri/{rel}. Run `bun scripts/fetch-pdfium.ts` before building with `--features pdfium`."
                );
            }
        } else if !path.exists() {
            // tauri-build validates platform bundle.resources even when `--features pdfium` is off;
            // create an empty gitignored placeholder so default PDF.js builds/tests work out of the box.
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::File::create(path);
        }
    }

    tauri_build::build();
}
