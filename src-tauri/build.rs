use std::fs;
use std::path::Path;

fn main() {
    println!("cargo:rerun-if-changed=../dist");
    println!("cargo:rerun-if-changed=../dist/index.html");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let pdfium_enabled = std::env::var_os("CARGO_FEATURE_PDFIUM").is_some();
    let desktop_pdfium_res = match target_os.as_str() {
        "windows" => Some("resources/pdfium.dll"),
        "linux" => Some("resources/libpdfium.so"),
        "macos" => Some("resources/libpdfium.dylib"),
        _ => None,
    };

    if let Some(rel) = desktop_pdfium_res {
        println!("cargo:rerun-if-changed={rel}");
        let path = Path::new(rel);
        if pdfium_enabled {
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

    tauri_build::build()
}
