use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrModelFileSpec {
    pub name: String,
    pub url: String,
    pub expected_bytes: u64,
    pub sha256: Option<String>,
    pub required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrModelSpec {
    pub id: String,
    pub display_name: String,
    pub repo_id: String,
    pub category: String, // "text" | "math"
    pub language_tag: String,
    pub tier: String, // "light" | "accurate"
    pub description: String,
    pub recommended: bool,
    pub total_bytes: u64,
    pub files: Vec<OcrModelFileSpec>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrFileStatus {
    pub name: String,
    pub exists: bool,
    pub size_bytes: u64,
    pub expected_bytes: u64,
    pub checksum_ok: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrModelInspection {
    pub model_id: String,
    pub directory: String,
    pub status: String, // "not_installed" | "partial" | "corrupt" | "installed"
    pub installed_bytes: u64,
    pub expected_bytes: u64,
    pub files: Vec<OcrFileStatus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrDownloadProgressEvent {
    pub model_id: String,
    pub file_name: String,
    pub file_index: usize,
    pub file_count: usize,
    pub file_downloaded_bytes: u64,
    pub file_total_bytes: u64,
    pub total_downloaded_bytes: u64,
    pub total_expected_bytes: u64,
    pub phase: String, // "downloading" | "verifying" | "done" | "cancelled" | "error"
    pub message: Option<String>,
}

pub struct OcrDownloadState {
    pub cancel_flag: Arc<AtomicBool>,
    pub active: Arc<AtomicBool>,
}

impl Default for OcrDownloadState {
    fn default() -> Self {
        Self {
            cancel_flag: Arc::new(AtomicBool::new(false)),
            active: Arc::new(AtomicBool::new(false)),
        }
    }
}

pub fn mixtex_onnx_spec() -> OcrModelSpec {
    const BASE: &str =
        "https://huggingface.co/malsuryc/MixTex-ZhEn-Latex-OCR-onnx/resolve/main";
    let files = vec![
        OcrModelFileSpec {
            name: "encoder_model.onnx".to_string(),
            url: format!("{}/encoder_model.onnx", BASE),
            expected_bytes: 112_644_339,
            sha256: Some(
                "9aceabb20be04fdfcaa7d90aed06bf0ed8610ec547c46592bc336a647c856910".to_string(),
            ),
            required: true,
        },
        OcrModelFileSpec {
            name: "decoder_model.onnx".to_string(),
            url: format!("{}/decoder_model.onnx", BASE),
            expected_bytes: 312_588_361,
            sha256: Some(
                "40b092049e3dcd38656751ed748040933ffcf366aab6af43f090c5f76db29588".to_string(),
            ),
            required: true,
        },
        OcrModelFileSpec {
            name: "tokenizer.json".to_string(),
            url: format!("{}/tokenizer.json", BASE),
            expected_bytes: 1_886_241,
            sha256: None,
            required: true,
        },
        OcrModelFileSpec {
            name: "config.json".to_string(),
            url: format!("{}/config.json", BASE),
            expected_bytes: 2_018,
            sha256: None,
            required: true,
        },
        OcrModelFileSpec {
            name: "preprocessor_config.json".to_string(),
            url: format!("{}/preprocessor_config.json", BASE),
            expected_bytes: 351,
            sha256: None,
            required: true,
        },
        OcrModelFileSpec {
            name: "generation_config.json".to_string(),
            url: format!("{}/generation_config.json", BASE),
            expected_bytes: 175,
            sha256: None,
            required: true,
        },
        OcrModelFileSpec {
            name: "tokenizer_config.json".to_string(),
            url: format!("{}/tokenizer_config.json", BASE),
            expected_bytes: 1_245,
            sha256: None,
            required: true,
        },
        OcrModelFileSpec {
            name: "special_tokens_map.json".to_string(),
            url: format!("{}/special_tokens_map.json", BASE),
            expected_bytes: 957,
            sha256: None,
            required: true,
        },
        OcrModelFileSpec {
            name: "added_tokens.json".to_string(),
            url: format!("{}/added_tokens.json", BASE),
            expected_bytes: 20,
            sha256: None,
            required: false,
        },
        OcrModelFileSpec {
            name: "vocab.json".to_string(),
            url: format!("{}/vocab.json", BASE),
            expected_bytes: 441_429,
            sha256: None,
            required: false,
        },
        OcrModelFileSpec {
            name: "merges.txt".to_string(),
            url: format!("{}/merges.txt", BASE),
            expected_bytes: 270_553,
            sha256: None,
            required: false,
        },
    ];
    let total_bytes = files.iter().map(|f| f.expected_bytes).sum();
    OcrModelSpec {
        id: "mixtex-onnx".to_string(),
        display_name: "MixTeX ZhEn LaTeX-OCR (ONNX)".to_string(),
        repo_id: "malsuryc/MixTex-ZhEn-Latex-OCR-onnx".to_string(),
        category: "math".to_string(),
        language_tag: "LaTeX + Math (EN/ZH)".to_string(),
        tier: "accurate".to_string(),
        description: "Converts cropped equations, fractions, and symbols into editable LaTeX."
            .to_string(),
        recommended: true,
        total_bytes,
        files,
    }
}

#[allow(clippy::too_many_arguments)]
fn paddle_ocr_spec(
    id: &str,
    display_name: &str,
    language_tag: &str,
    tier: &str,
    description: &str,
    recommended: bool,
    det_path: &str,
    det_bytes: u64,
    det_sha256: &str,
    lang_folder: &str,
    rec_bytes: u64,
    rec_sha256: &str,
    dict_bytes: u64,
) -> OcrModelSpec {
    const BASE: &str = "https://huggingface.co/monkt/paddleocr-onnx/resolve/main";
    let files = vec![
        OcrModelFileSpec {
            name: "det.onnx".to_string(),
            url: format!("{}/{}", BASE, det_path),
            expected_bytes: det_bytes,
            sha256: Some(det_sha256.to_string()),
            required: true,
        },
        OcrModelFileSpec {
            name: "rec.onnx".to_string(),
            url: format!("{}/languages/{}/rec.onnx", BASE, lang_folder),
            expected_bytes: rec_bytes,
            sha256: Some(rec_sha256.to_string()),
            required: true,
        },
        OcrModelFileSpec {
            name: "dict.txt".to_string(),
            url: format!("{}/languages/{}/dict.txt", BASE, lang_folder),
            expected_bytes: dict_bytes,
            sha256: None,
            required: true,
        },
    ];
    let total_bytes = files.iter().map(|f| f.expected_bytes).sum();
    OcrModelSpec {
        id: id.to_string(),
        display_name: display_name.to_string(),
        repo_id: "monkt/paddleocr-onnx".to_string(),
        category: "text".to_string(),
        language_tag: language_tag.to_string(),
        tier: tier.to_string(),
        description: description.to_string(),
        recommended,
        total_bytes,
        files,
    }
}

pub fn all_ocr_model_specs() -> Vec<OcrModelSpec> {
    const DET_V3: &str = "detection/v3/det.onnx";
    const DET_V3_BYTES: u64 = 2_429_873;
    const DET_V3_SHA: &str = "ee40e80071ba3a320d4efda75f3e22047a7d049e9bf7bcaaf9daea23fc21b935";

    const DET_V5: &str = "detection/v5/det.onnx";
    const DET_V5_BYTES: u64 = 88_030_804;
    const DET_V5_SHA: &str = "61824840edf6e74581898930b8091b1b2318f4b2705a2e8a40ad3de7ac480133";

    vec![
        paddle_ocr_spec(
            "ppocr-en-lite",
            "English Book & Document OCR (Lite)",
            "English",
            "light",
            "Default fast offline scanner for English printed books, handouts, and phone photos.",
            true,
            DET_V3,
            DET_V3_BYTES,
            DET_V3_SHA,
            "english",
            7_830_888,
            "4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7",
            1_416,
        ),
        paddle_ocr_spec(
            "ppocr-en-v5",
            "English Book & Document OCR (High Accuracy)",
            "English",
            "accurate",
            "PP-OCRv5 detector for dense two-column textbooks, small footnotes, and skewed scans.",
            false,
            DET_V5,
            DET_V5_BYTES,
            DET_V5_SHA,
            "english",
            7_830_888,
            "4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7",
            1_416,
        ),
        paddle_ocr_spec(
            "ppocr-latin-lite",
            "Latin & European Languages OCR (Lite)",
            "Latin / European",
            "light",
            "Supports accented Latin scripts (French, German, Spanish, Portuguese, Vietnamese, etc.).",
            false,
            DET_V3,
            DET_V3_BYTES,
            DET_V3_SHA,
            "latin",
            7_862_832,
            "614ffc2d6d3902d360fad7f1b0dd455ee45e877069d14c4e51a99dc4ef144409",
            1_634,
        ),
        paddle_ocr_spec(
            "ppocr-cjk-v5",
            "Chinese + English Book OCR (High Accuracy)",
            "Chinese + English",
            "accurate",
            "Bilingual Chinese and English document recognition with PP-OCRv5 detector.",
            false,
            DET_V5,
            DET_V5_BYTES,
            DET_V5_SHA,
            "chinese",
            84_468_836,
            "26fa4f47060f58e25962b9af6beaee05c8182b90e026c4ecc6db165d9dfdc38a",
            74_012,
        ),
        paddle_ocr_spec(
            "ppocr-korean-lite",
            "Korean + English Book OCR (Lite)",
            "Korean + English",
            "light",
            "Lightweight Hangul and English recognition for scanned Korean books and notes.",
            false,
            DET_V3,
            DET_V3_BYTES,
            DET_V3_SHA,
            "korean",
            13_401_252,
            "322f140154c820fcb83c3d24cfe42c9ec70dd1a1834163306a7338136e4f1eaa",
            47_451,
        ),
        paddle_ocr_spec(
            "ppocr-eslav-lite",
            "Cyrillic / East Slavic OCR (Lite)",
            "Cyrillic / Slavic",
            "light",
            "Lightweight Cyrillic book and document OCR.",
            false,
            DET_V3,
            DET_V3_BYTES,
            DET_V3_SHA,
            "eslav",
            7_870_092,
            "dc6bf0e855247decce214ba6dae5bc135fa0ad725a5918a7fcfb59fad6c9cdee",
            1_663,
        ),
        paddle_ocr_spec(
            "ppocr-arabic-lite",
            "Arabic Script OCR (Lite)",
            "Arabic",
            "light",
            "Lightweight Arabic script recognition for scanned texts.",
            false,
            DET_V3,
            DET_V3_BYTES,
            DET_V3_SHA,
            "arabic",
            8_978_664,
            "7982d371612785238fd99080cff36354deaec84fdc6ff7da9c82af4243fa0c9a",
            405,
        ),
        paddle_ocr_spec(
            "ppocr-greek-lite",
            "Greek Script OCR (Lite)",
            "Greek",
            "light",
            "Lightweight Greek document and academic text recognition.",
            false,
            DET_V3,
            DET_V3_BYTES,
            DET_V3_SHA,
            "greek",
            7_791_200,
            "13373f736dbb229e96945fc41c2573403d91503b0775c7b7294839e0c5f3a7a3",
            1_103,
        ),
        paddle_ocr_spec(
            "ppocr-hindi-lite",
            "Hindi / Devanagari OCR (Lite)",
            "Hindi / Devanagari",
            "light",
            "Lightweight Devanagari text recognition for scanned books.",
            false,
            DET_V3,
            DET_V3_BYTES,
            DET_V3_SHA,
            "hindi",
            8_980_224,
            "43df175fa3c877fbf7bcc4e5bd1e203e24ec450cd3ea96c9e802c86e39a4d4cf",
            508,
        ),
        mixtex_onnx_spec(),
    ]
}

pub fn get_model_spec(model_id: &str) -> Result<OcrModelSpec, String> {
    validate_model_id(model_id)?;
    all_ocr_model_specs()
        .into_iter()
        .find(|m| m.id == model_id)
        .ok_or_else(|| format!("Unsupported OCR model id: {}", model_id))
}

pub fn validate_model_id(model_id: &str) -> Result<(), String> {
    if model_id.is_empty()
        || model_id.len() > 64
        || !model_id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err("Invalid OCR model identifier".to_string());
    }
    Ok(())
}

pub fn validate_model_filename(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 128
        || name.contains("..")
        || name.contains('/')
        || name.contains('\\')
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
    {
        return Err("Invalid model filename".to_string());
    }
    Ok(())
}

pub fn compute_file_sha256_hex(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    Ok(hex)
}

pub fn validate_custom_model_dir(raw: &str) -> Result<PathBuf, String> {
    let custom = PathBuf::from(raw.trim());
    if custom.to_string_lossy().starts_with("\\\\")
        || custom.to_string_lossy().starts_with("//")
    {
        return Err("Network/UNC model directories are not supported".to_string());
    }
    if custom
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Custom model directory cannot contain parent traversal (..)".to_string());
    }
    Ok(custom)
}

pub fn resolve_model_dir(
    app: &AppHandle,
    model_id: &str,
    custom_dir: Option<&str>,
) -> Result<PathBuf, String> {
    validate_model_id(model_id)?;
    if let Some(raw) = custom_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return validate_custom_model_dir(raw);
    }
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("models")
        .join(model_id);
    Ok(base)
}

pub fn inspect_model_directory(
    spec: &OcrModelSpec,
    dir: &Path,
    verify_checksums: bool,
) -> OcrModelInspection {
    let mut files = Vec::with_capacity(spec.files.len());
    let mut installed_bytes = 0u64;
    let mut any_exists = false;
    let mut missing_required = false;
    let mut corrupt = false;

    for f in &spec.files {
        let f_path = dir.join(&f.name);
        let meta = fs::metadata(&f_path).ok().filter(|m| m.is_file());
        let exists = meta.is_some();
        let size_bytes = meta.map(|m| m.len()).unwrap_or(0);
        if exists {
            any_exists = true;
            installed_bytes = installed_bytes.saturating_add(size_bytes);
        } else {
            let part_path = dir.join(format!("{}.part", f.name));
            if let Ok(part_meta) = fs::metadata(&part_path) {
                if part_meta.is_file() && part_meta.len() > 0 {
                    any_exists = true;
                    installed_bytes =
                        installed_bytes.saturating_add(part_meta.len().min(f.expected_bytes));
                }
            }
            if f.required {
                missing_required = true;
            }
        }

        let checksum_ok = if exists && verify_checksums {
            if let Some(expected_hash) = &f.sha256 {
                match compute_file_sha256_hex(&f_path) {
                    Ok(actual) => {
                        let ok = actual.eq_ignore_ascii_case(expected_hash);
                        if !ok {
                            corrupt = true;
                        }
                        Some(ok)
                    }
                    Err(_) => {
                        corrupt = true;
                        Some(false)
                    }
                }
            } else {
                let ok = size_bytes > 0;
                if !ok && f.required {
                    corrupt = true;
                }
                Some(ok)
            }
        } else if exists {
            // Lightweight check when verify_checksums is false: verify expected size for large binaries
            if (f.sha256.is_some() && size_bytes != f.expected_bytes)
                || (size_bytes == 0 && f.required)
            {
                corrupt = true;
                Some(false)
            } else {
                None
            }
        } else {
            None
        };

        files.push(OcrFileStatus {
            name: f.name.clone(),
            exists,
            size_bytes,
            expected_bytes: f.expected_bytes,
            checksum_ok,
        });
    }

    let status = if !any_exists {
        "not_installed"
    } else if corrupt {
        "corrupt"
    } else if missing_required {
        "partial"
    } else {
        "installed"
    }
    .to_string();

    OcrModelInspection {
        model_id: spec.id.clone(),
        directory: dir.to_string_lossy().to_string(),
        status,
        installed_bytes,
        expected_bytes: spec.total_bytes,
        files,
    }
}

pub fn delete_model_directory(dir: &Path) -> Result<(), String> {
    if dir.exists() {
        fs::remove_dir_all(dir).map_err(|e| format!("Failed to delete model folder: {}", e))?;
    }
    Ok(())
}

pub fn delete_model_files_only(spec: &OcrModelSpec, dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    for f in &spec.files {
        validate_model_filename(&f.name)?;
        let target = dir.join(&f.name);
        if target.exists() {
            fs::remove_file(&target)
                .map_err(|e| format!("Failed to remove {}: {}", f.name, e))?;
        }
        let part = dir.join(format!("{}.part", f.name));
        if part.exists() {
            let _ = fs::remove_file(&part);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn get_ocr_model_catalog() -> Vec<OcrModelSpec> {
    all_ocr_model_specs()
}

#[tauri::command]
pub fn inspect_ocr_model(
    app: AppHandle,
    model_id: String,
    custom_dir: Option<String>,
    verify_checksums: Option<bool>,
) -> Result<OcrModelInspection, String> {
    let spec = get_model_spec(&model_id)?;
    let dir = resolve_model_dir(&app, &model_id, custom_dir.as_deref())?;
    Ok(inspect_model_directory(
        &spec,
        &dir,
        verify_checksums.unwrap_or(false),
    ))
}

#[tauri::command]
pub fn delete_ocr_model(
    app: AppHandle,
    model_id: String,
    custom_dir: Option<String>,
) -> Result<(), String> {
    let spec = get_model_spec(&model_id)?;
    let trimmed_custom = custom_dir.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let dir = resolve_model_dir(&app, &model_id, trimmed_custom)?;
    if trimmed_custom.is_some() {
        delete_model_files_only(&spec, &dir)
    } else {
        delete_model_directory(&dir)
    }
}

#[tauri::command]
pub fn cancel_ocr_model_download(state: tauri::State<'_, OcrDownloadState>) -> bool {
    if state.active.load(Ordering::SeqCst) {
        state.cancel_flag.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

#[tauri::command]
pub async fn download_ocr_model(
    app: AppHandle,
    model_id: String,
    custom_dir: Option<String>,
    state: tauri::State<'_, OcrDownloadState>,
) -> Result<OcrModelInspection, String> {
    let spec = get_model_spec(&model_id)?;
    let dir = resolve_model_dir(&app, &model_id, custom_dir.as_deref())?;

    if state
        .active
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Another model download is already in progress".to_string());
    }
    state.cancel_flag.store(false, Ordering::SeqCst);

    let cancel_flag = Arc::clone(&state.cancel_flag);
    let active_flag = Arc::clone(&state.active);
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || -> Result<OcrModelInspection, String> {
        fs::create_dir_all(&dir).map_err(|e| format!("Failed to create model dir: {}", e))?;

        let agent = ureq::AgentBuilder::new()
            .redirects(5)
            .timeout_connect(Duration::from_secs(20))
            .timeout_read(Duration::from_secs(60))
            .build();

        let total_expected = spec.total_bytes;
        let file_count = spec.files.len();
        let mut completed_before: u64 = 0;

        for (idx, file_spec) in spec.files.iter().enumerate() {
            validate_model_filename(&file_spec.name)?;
            if !file_spec.url.starts_with("https://") {
                return Err(format!(
                    "Refusing non-HTTPS model download URL for {}",
                    file_spec.name
                ));
            }
            let target_path = dir.join(&file_spec.name);

            // Skip already-valid files cleanly so interrupted downloads can resume
            if let Ok(meta) = fs::metadata(&target_path) {
                if meta.is_file() && meta.len() == file_spec.expected_bytes {
                    let hash_matches = match &file_spec.sha256 {
                        Some(expected) => compute_file_sha256_hex(&target_path)
                            .map(|h| h.eq_ignore_ascii_case(expected))
                            .unwrap_or(false),
                        None => meta.len() > 0,
                    };
                    if hash_matches {
                        completed_before = completed_before.saturating_add(file_spec.expected_bytes);
                        continue;
                    }
                }
            }

            if cancel_flag.load(Ordering::SeqCst) {
                let _ = app_clone.emit(
                    "folio://ocr-download-progress",
                    OcrDownloadProgressEvent {
                        model_id: spec.id.clone(),
                        file_name: file_spec.name.clone(),
                        file_index: idx,
                        file_count,
                        file_downloaded_bytes: 0,
                        file_total_bytes: file_spec.expected_bytes,
                        total_downloaded_bytes: completed_before,
                        total_expected_bytes: total_expected,
                        phase: "cancelled".to_string(),
                        message: Some("Download cancelled".to_string()),
                    },
                );
                return Err("Download cancelled".to_string());
            }

            let part_path = dir.join(format!("{}.part", file_spec.name));
            let mut existing_bytes: u64 = match fs::metadata(&part_path) {
                Ok(m) if m.is_file() => {
                    let len = m.len();
                    if len > file_spec.expected_bytes && file_spec.expected_bytes > 0 {
                        let _ = fs::remove_file(&part_path);
                        0
                    } else {
                        len
                    }
                }
                _ => 0,
            };

            let mut file_written: u64 = existing_bytes;
            let mut content_len: u64 = file_spec.expected_bytes;

            // If .part already holds all expected bytes, verify and finalize directly
            if !(existing_bytes > 0 && existing_bytes == file_spec.expected_bytes) {
                let mut req = agent
                    .get(&file_spec.url)
                    .set("User-Agent", "Folio-PDF-Studio/1.6");
                if existing_bytes > 0 {
                    req = req.set("Range", &format!("bytes={}-", existing_bytes));
                }

                let resp = match req.call() {
                    Ok(r) => r,
                    Err(ureq::Error::Status(416, _)) => {
                        let _ = fs::remove_file(&part_path);
                        existing_bytes = 0;
                        agent
                            .get(&file_spec.url)
                            .set("User-Agent", "Folio-PDF-Studio/1.6")
                            .call()
                            .map_err(|e| format!("Failed downloading {}: {}", file_spec.name, e))?
                    }
                    Err(e) => return Err(format!("Failed downloading {}: {}", file_spec.name, e)),
                };

                if !resp.get_url().starts_with("https://") {
                    return Err(format!(
                        "Refusing redirected non-HTTPS download URL for {}",
                        file_spec.name
                    ));
                }

                let hard_file_cap = file_spec
                    .expected_bytes
                    .saturating_add(16 * 1024 * 1024)
                    .max(16 * 1024 * 1024);

                let is_partial = resp.status() == 206 && existing_bytes > 0;
                let resp_len = resp
                    .header("Content-Length")
                    .and_then(|s| s.parse::<u64>().ok());

                let (mut out, start_offset, total_for_file) = if is_partial {
                    let file = OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&part_path)
                        .map_err(|e| format!("Failed opening {}: {}", file_spec.name, e))?;
                    let total = resp_len
                        .map(|rem| existing_bytes.saturating_add(rem))
                        .unwrap_or(file_spec.expected_bytes);
                    (file, existing_bytes, total)
                } else {
                    let file = File::create(&part_path)
                        .map_err(|e| format!("Failed creating {}: {}", file_spec.name, e))?;
                    let total = resp_len.unwrap_or(file_spec.expected_bytes);
                    (file, 0u64, total)
                };

                file_written = start_offset;
                content_len = total_for_file;
                let mut last_emitted: u64 = start_offset;

                if start_offset > 0 {
                    let _ = app_clone.emit(
                        "folio://ocr-download-progress",
                        OcrDownloadProgressEvent {
                            model_id: spec.id.clone(),
                            file_name: file_spec.name.clone(),
                            file_index: idx,
                            file_count,
                            file_downloaded_bytes: file_written,
                            file_total_bytes: content_len,
                            total_downloaded_bytes: completed_before.saturating_add(file_written),
                            total_expected_bytes: total_expected,
                            phase: "downloading".to_string(),
                            message: Some(format!("Resuming {}", file_spec.name)),
                        },
                    );
                }

                let mut reader = resp.into_reader();
                let mut buf = [0u8; 65_536];

                loop {
                    if cancel_flag.load(Ordering::SeqCst) {
                        let _ = out.flush();
                        drop(out);
                        // Keep .part on disk so the user can resume later
                        let _ = app_clone.emit(
                            "folio://ocr-download-progress",
                            OcrDownloadProgressEvent {
                                model_id: spec.id.clone(),
                                file_name: file_spec.name.clone(),
                                file_index: idx,
                                file_count,
                                file_downloaded_bytes: file_written,
                                file_total_bytes: content_len,
                                total_downloaded_bytes: completed_before.saturating_add(file_written),
                                total_expected_bytes: total_expected,
                                phase: "cancelled".to_string(),
                                message: Some("Download paused — partial file kept for resume".to_string()),
                            },
                        );
                        return Err("Download cancelled".to_string());
                    }

                    let n = reader
                        .read(&mut buf)
                        .map_err(|e| format!("Stream read failed for {}: {}", file_spec.name, e))?;
                    if n == 0 {
                        break;
                    }
                    let next_written = file_written.saturating_add(n as u64);
                    if next_written > hard_file_cap {
                        drop(out);
                        let _ = fs::remove_file(&part_path);
                        return Err(format!(
                            "Download for {} exceeded expected safety size limit",
                            file_spec.name
                        ));
                    }
                    out.write_all(&buf[..n])
                        .map_err(|e| format!("Disk write failed for {}: {}", file_spec.name, e))?;
                    file_written = next_written;

                    if file_written.saturating_sub(last_emitted) >= 262_144
                        || file_written == content_len
                    {
                        last_emitted = file_written;
                        let _ = app_clone.emit(
                            "folio://ocr-download-progress",
                            OcrDownloadProgressEvent {
                                model_id: spec.id.clone(),
                                file_name: file_spec.name.clone(),
                                file_index: idx,
                                file_count,
                                file_downloaded_bytes: file_written,
                                file_total_bytes: content_len,
                                total_downloaded_bytes: completed_before.saturating_add(file_written),
                                total_expected_bytes: total_expected,
                                phase: "downloading".to_string(),
                                message: None,
                            },
                        );
                    }
                }
                out.flush().map_err(|e| e.to_string())?;
                drop(out);
            }

            if let Some(expected_hash) = &file_spec.sha256 {
                let _ = app_clone.emit(
                    "folio://ocr-download-progress",
                    OcrDownloadProgressEvent {
                        model_id: spec.id.clone(),
                        file_name: file_spec.name.clone(),
                        file_index: idx,
                        file_count,
                        file_downloaded_bytes: file_written,
                        file_total_bytes: content_len,
                        total_downloaded_bytes: completed_before.saturating_add(file_written),
                        total_expected_bytes: total_expected,
                        phase: "verifying".to_string(),
                        message: Some(format!("Verifying SHA-256 for {}", file_spec.name)),
                    },
                );
                let actual = compute_file_sha256_hex(&part_path)?;
                if !actual.eq_ignore_ascii_case(expected_hash) {
                    let _ = fs::remove_file(&part_path);
                    return Err(format!(
                        "SHA-256 verification failed for {}",
                        file_spec.name
                    ));
                }
            }

            if target_path.exists() {
                let _ = fs::remove_file(&target_path);
            }
            fs::rename(&part_path, &target_path)
                .map_err(|e| format!("Failed finalizing {}: {}", file_spec.name, e))?;
            completed_before = completed_before.saturating_add(file_written);
        }

        let final_inspection = inspect_model_directory(&spec, &dir, true);
        let _ = app_clone.emit(
            "folio://ocr-download-progress",
            OcrDownloadProgressEvent {
                model_id: spec.id.clone(),
                file_name: String::new(),
                file_index: file_count,
                file_count,
                file_downloaded_bytes: 0,
                file_total_bytes: 0,
                total_downloaded_bytes: final_inspection.installed_bytes,
                total_expected_bytes: total_expected,
                phase: "done".to_string(),
                message: Some("Model verified and ready".to_string()),
            },
        );
        Ok(final_inspection)
    })
    .await
    .map_err(|e| format!("Model download worker failed: {}", e));

    active_flag.store(false, Ordering::SeqCst);
    state.cancel_flag.store(false, Ordering::SeqCst);
    result?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_model_ids_and_filenames_against_traversal() {
        assert!(validate_model_id("mixtex-onnx").is_ok());
        assert!(validate_model_id("model_v2").is_ok());
        for bad in ["", "../mixtex", "MixTex", "foo/bar", "a.b"] {
            assert!(validate_model_id(bad).is_err(), "expected err for {:?}", bad);
        }

        assert!(validate_model_filename("encoder_model.onnx").is_ok());
        assert!(validate_model_filename("tokenizer.json").is_ok());
        for bad in ["", "../secret", "dir/file.onnx", "dir\\file.onnx", "bad name.onnx"] {
            assert!(validate_model_filename(bad).is_err(), "expected err for {:?}", bad);
        }
    }

    #[test]
    fn inspect_model_directory_detects_missing_partial_corrupt_and_installed() {
        let dir = std::env::temp_dir().join(format!("folio_ocr_mgr_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let small_bytes = b"mixtex-dummy-encoder";
        let mut hasher = Sha256::new();
        hasher.update(small_bytes);
        let expected_hash: String = hasher
            .finalize()
            .into_iter()
            .map(|b| format!("{:02x}", b))
            .collect();

        let spec = OcrModelSpec {
            id: "test-ocr".to_string(),
            display_name: "Test OCR".to_string(),
            repo_id: "local/test".to_string(),
            category: "math".to_string(),
            language_tag: "Math".to_string(),
            tier: "accurate".to_string(),
            description: "Test".to_string(),
            recommended: false,
            total_bytes: small_bytes.len() as u64 + 12,
            files: vec![
                OcrModelFileSpec {
                    name: "encoder_model.onnx".to_string(),
                    url: "https://huggingface.co/test/encoder_model.onnx".to_string(),
                    expected_bytes: small_bytes.len() as u64,
                    sha256: Some(expected_hash),
                    required: true,
                },
                OcrModelFileSpec {
                    name: "tokenizer.json".to_string(),
                    url: "https://huggingface.co/test/tokenizer.json".to_string(),
                    expected_bytes: 12,
                    sha256: None,
                    required: true,
                },
            ],
        };

        assert_eq!(inspect_model_directory(&spec, &dir, true).status, "not_installed");

        // Write a .part file for the first file -> partial status & counts .part bytes
        fs::write(dir.join("encoder_model.onnx.part"), b"partial-12").unwrap();
        let part_insp = inspect_model_directory(&spec, &dir, true);
        assert_eq!(part_insp.status, "partial");
        assert_eq!(part_insp.installed_bytes, 10);

        // Write only one required file -> partial
        fs::write(dir.join("encoder_model.onnx"), small_bytes).unwrap();
        assert_eq!(inspect_model_directory(&spec, &dir, true).status, "partial");

        // Write second required file -> installed
        fs::write(dir.join("tokenizer.json"), b"{\"ok\":true!}").unwrap();
        let ok = inspect_model_directory(&spec, &dir, true);
        assert_eq!(ok.status, "installed");
        assert_eq!(ok.files[0].checksum_ok, Some(true));

        // Corrupt encoder bytes -> corrupt
        fs::write(dir.join("encoder_model.onnx"), b"wrong-bytes-here-20b").unwrap();
        let bad = inspect_model_directory(&spec, &dir, true);
        assert_eq!(bad.status, "corrupt");
        assert_eq!(bad.files[0].checksum_ok, Some(false));

        delete_model_directory(&dir).unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn delete_model_files_only_preserves_unrelated_files_in_custom_folder() {
        let dir = std::env::temp_dir().join(format!("folio_ocr_custom_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let spec = OcrModelSpec {
            id: "mixtex-onnx".to_string(),
            display_name: "Test".to_string(),
            repo_id: "test/repo".to_string(),
            category: "math".to_string(),
            language_tag: "Math".to_string(),
            tier: "accurate".to_string(),
            description: "Test".to_string(),
            recommended: false,
            total_bytes: 12,
            files: vec![OcrModelFileSpec {
                name: "tokenizer.json".to_string(),
                url: "https://huggingface.co/test/tokenizer.json".to_string(),
                expected_bytes: 12,
                sha256: None,
                required: true,
            }],
        };

        fs::write(dir.join("tokenizer.json"), b"{\"ok\":true!}").unwrap();
        fs::write(dir.join("tokenizer.json.part"), b"partial").unwrap();
        fs::write(dir.join("user-notes.txt"), b"keep me").unwrap();

        delete_model_files_only(&spec, &dir).unwrap();
        assert!(dir.exists());
        assert!(!dir.join("tokenizer.json").exists());
        assert!(!dir.join("tokenizer.json.part").exists());
        assert!(dir.join("user-notes.txt").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_custom_model_dir_rejects_unc_and_parent_traversal() {
        assert!(validate_custom_model_dir("\\\\server\\share\\models").is_err());
        assert!(validate_custom_model_dir("//server/share/models").is_err());
        assert!(validate_custom_model_dir("/tmp/models/../escape").is_err());
        assert!(validate_custom_model_dir("/opt/folio/models").is_ok());
    }
}
