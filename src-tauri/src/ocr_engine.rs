use crate::ocr_common::{
    build_http_agent, build_ort_session, decode_base64_str, read_bounded_response_string,
    resolve_runtime_library, runtime_dir, runtime_lib_filename, validate_endpoint_url, with_ort_env,
    IdleSessionCache,
};
use crate::ocr_models::{get_model_spec, resolve_model_dir};
use flate2::read::GzDecoder;
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tar::Archive;
use tauri::{AppHandle, Emitter};
use zip::ZipArchive;

// Swin-tiny (patch_size=4, window_size=7, 4 stages -> stride=32) requires
// spatial dimensions divisible by 32 * 7 = 224 in this ONNX export.
pub const MIXTEX_INPUT_HEIGHT: usize = 448;
pub const MIXTEX_INPUT_WIDTH: usize = 448;
const SWIN_ALIGNMENT: usize = 224;
const ORT_RELEASE_VERSION: &str = "1.23.0";
const MAX_LOCAL_MAX_TOKENS: usize = 296;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrRuntimeStatus {
    pub runtime_found: bool,
    pub runtime_path: Option<String>,
    pub model_ready: bool,
    pub model_dir: Option<String>,
    pub can_download_runtime: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrRecognitionResult {
    pub latex: String,
    pub source: String,
    pub elapsed_ms: u64,
    pub token_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrRuntimeDownloadProgress {
    pub phase: String, // "downloading" | "extracting" | "done" | "error"
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub message: Option<String>,
}

struct LoadedMixTex {
    model_dir: PathBuf,
    runtime_path: PathBuf,
    encoder: Session,
    decoder: Session,
    tokenizer: MixTexTokenizer,
}

#[derive(Clone, Default)]
pub struct OcrEngineState(IdleSessionCache<LoadedMixTex>);

pub struct MixTexTokenizer {
    id_to_token: HashMap<u32, String>,
    special_ids: HashSet<u32>,
    unicode_to_byte: HashMap<char, u8>,
    bos_id: i64,
    eos_ids: HashSet<i64>,
}

fn gpt2_bytes_to_unicode() -> HashMap<char, u8> {
    let mut bs: Vec<u8> = (b'!'..=b'~')
        .chain(0xA1..=0xAC)
        .chain(0xAE..=0xFF)
        .collect();
    let mut cs: Vec<u32> = bs.iter().map(|&b| b as u32).collect();
    let mut n = 0u32;
    for b in 0u8..=255u8 {
        if !bs.contains(&b) {
            bs.push(b);
            cs.push(256 + n);
            n += 1;
        }
    }
    let mut map = HashMap::with_capacity(256);
    for (b, c_code) in bs.into_iter().zip(cs) {
        if let Some(ch) = char::from_u32(c_code) {
            map.insert(ch, b);
        }
    }
    map
}

impl MixTexTokenizer {
    pub fn from_model_dir(dir: &Path) -> Result<Self, String> {
        let tok_raw = fs::read_to_string(dir.join("tokenizer.json"))
            .map_err(|e| format!("Failed reading tokenizer.json: {}", e))?;
        let tok_json: Value = serde_json::from_str(&tok_raw)
            .map_err(|e| format!("Invalid tokenizer.json: {}", e))?;

        let mut id_to_token = HashMap::new();
        if let Some(vocab) = tok_json
            .get("model")
            .and_then(|m| m.get("vocab"))
            .and_then(|v| v.as_object())
        {
            for (tok, id_val) in vocab {
                if let Some(id) = id_val.as_u64() {
                    id_to_token.insert(id as u32, tok.clone());
                }
            }
        }

        let mut special_ids: HashSet<u32> = [0, 1, 2, 3, 4, 25678].into_iter().collect();
        if let Some(added) = tok_json.get("added_tokens").and_then(|a| a.as_array()) {
            for entry in added {
                if let (Some(id), Some(content)) = (
                    entry.get("id").and_then(|v| v.as_u64()),
                    entry.get("content").and_then(|v| v.as_str()),
                ) {
                    let id_u32 = id as u32;
                    id_to_token.insert(id_u32, content.to_string());
                    if entry
                        .get("special")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        special_ids.insert(id_u32);
                    }
                }
            }
        }

        let mut bos_id = 0i64;
        let mut eos_ids: HashSet<i64> = [2, 25678].into_iter().collect();
        if let Ok(cfg_raw) = fs::read_to_string(dir.join("config.json")) {
            if let Ok(cfg) = serde_json::from_str::<Value>(&cfg_raw) {
                if let Some(id) = cfg.get("decoder_start_token_id").and_then(|v| v.as_i64()) {
                    bos_id = id;
                }
                if let Some(id) = cfg.get("eos_token_id").and_then(|v| v.as_i64()) {
                    eos_ids.insert(id);
                }
            }
        }
        if let Ok(gen_raw) = fs::read_to_string(dir.join("generation_config.json")) {
            if let Ok(gen_cfg) = serde_json::from_str::<Value>(&gen_raw) {
                if let Some(id) = gen_cfg.get("eos_token_id").and_then(|v| v.as_i64()) {
                    eos_ids.insert(id);
                }
            }
        }

        Ok(Self {
            id_to_token,
            special_ids,
            unicode_to_byte: gpt2_bytes_to_unicode(),
            bos_id,
            eos_ids,
        })
    }

    pub fn decode_ids(&self, ids: &[i64]) -> String {
        let mut raw_bytes = Vec::new();
        for &id in ids {
            if id < 0 {
                continue;
            }
            let id_u32 = id as u32;
            if self.special_ids.contains(&id_u32) {
                continue;
            }
            let Some(tok) = self.id_to_token.get(&id_u32) else {
                continue;
            };
            for ch in tok.chars() {
                if let Some(&b) = self.unicode_to_byte.get(&ch) {
                    raw_bytes.push(b);
                } else {
                    raw_bytes.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
                }
            }
        }
        let text = String::from_utf8_lossy(&raw_bytes);
        clean_mixtex_latex(text.as_ref())
    }
}

pub fn clean_mixtex_latex(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = if let Some(inner) = trimmed
        .strip_prefix("$$")
        .and_then(|s| s.strip_suffix("$$"))
    {
        inner.trim()
    } else if let Some(inner) = trimmed
        .strip_prefix("\\[")
        .and_then(|s| s.strip_suffix("\\]"))
    {
        inner.trim()
    } else if trimmed.starts_with('$')
        && trimmed.ends_with('$')
        && trimmed.len() >= 2
        && !trimmed[1..trimmed.len() - 1].contains('$')
    {
        trimmed[1..trimmed.len() - 1].trim()
    } else {
        trimmed
    };
    stripped.to_string()
}

/// Converts [H, W, 4] RGBA bytes into NCHW [1, 3, H, W] f32 normalized with MixTeX ViTImageProcessor stats:
/// rescale = 1/255, mean = [0.5, 0.5, 0.5], std = [0.5, 0.5, 0.5] -> pixel / 127.5 - 1.0.
pub fn rgba_to_mixtex_nchw(rgba: &[u8], width: usize, height: usize) -> Result<Vec<f32>, String> {
    let expected = width
        .checked_mul(height)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow".to_string())?;
    if rgba.len() != expected {
        return Err(format!(
            "RGBA length mismatch: got {}, expected {}",
            rgba.len(),
            expected
        ));
    }

    let hw = width * height;
    let mut nchw = vec![0.0f32; 3 * hw];
    for i in 0..hw {
        let base = i * 4;
        // Alpha-blend over white paper background so transparent crops never turn black
        let a = (rgba[base + 3] as f32) / 255.0;
        let r = (rgba[base] as f32) * a + 255.0 * (1.0 - a);
        let g = (rgba[base + 1] as f32) * a + 255.0 * (1.0 - a);
        let b = (rgba[base + 2] as f32) * a + 255.0 * (1.0 - a);
        nchw[i] = r / 127.5 - 1.0;
        nchw[hw + i] = g / 127.5 - 1.0;
        nchw[2 * hw + i] = b / 127.5 - 1.0;
    }
    Ok(nchw)
}

fn model_files_ready(dir: &Path) -> bool {
    dir.join("encoder_model.onnx").is_file()
        && dir.join("decoder_model.onnx").is_file()
        && dir.join("tokenizer.json").is_file()
}

fn runtime_download_spec() -> Option<(&'static str, bool, &'static str)> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        return Some((
            "https://github.com/microsoft/onnxruntime/releases/download/v1.23.0/onnxruntime-win-x64-1.23.0.zip",
            true,
            "72c23470310ec79a7d42d27fe9d257e6c98540c73fa5a1db1f67f538c6c16f2f",
        ));
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        return Some((
            "https://github.com/microsoft/onnxruntime/releases/download/v1.23.0/onnxruntime-linux-x64-1.23.0.tgz",
            false,
            "b6deea7f2e22c10c043019f294a0ea4d2a6c0ae52a009c34847640db75ec5580",
        ));
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        return Some((
            "https://github.com/microsoft/onnxruntime/releases/download/v1.23.0/onnxruntime-osx-arm64-1.23.0.tgz",
            false,
            "8182db0ebb5caa21036a3c78178f17fabb98a7916bdab454467c8f4cf34bcfdf",
        ));
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        return Some((
            "https://github.com/microsoft/onnxruntime/releases/download/v1.23.0/onnxruntime-osx-x86_64-1.23.0.tgz",
            false,
            "a8e43edcaa349cbfc51578a7fc61ea2b88793ccf077b4bc65aca58999d20cf0f",
        ));
    }
    #[allow(unreachable_code)]
    None
}

fn extract_latex_from_endpoint_body(body: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        for key in ["latex", "text", "formula", "result", "prediction"] {
            if let Some(s) = val.get(key).and_then(|v| v.as_str()) {
                return clean_mixtex_latex(s);
            }
        }
        if let Some(s) = val.as_str() {
            return clean_mixtex_latex(s);
        }
    }
    clean_mixtex_latex(body)
}

fn run_endpoint_ocr(endpoint_url: &str, png_base64: &str, max_tokens: usize) -> Result<String, String> {
    let url = validate_endpoint_url(endpoint_url)?;
    let image_data_url = if png_base64.starts_with("data:") {
        png_base64.to_string()
    } else {
        format!("data:image/png;base64,{}", png_base64)
    };
    let agent = build_http_agent(5, 30, 0);
    let payload = serde_json::json!({
        "image": image_data_url,
        "max_tokens": max_tokens,
        "model": "mixtex-onnx"
    });
    let body_json = serde_json::to_string(&payload)
        .map_err(|e| format!("Failed encoding endpoint request: {}", e))?;
    let resp = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_string(&body_json)
        .map_err(|e| format!("Local OCR endpoint error: {}", e))?;
    let body = read_bounded_response_string(resp)?;
    let latex = extract_latex_from_endpoint_body(&body);
    if latex.is_empty() {
        return Err("Endpoint returned an empty formula".to_string());
    }
    Ok(latex)
}

fn run_mixtex_inference(
    state: &OcrEngineState,
    model_dir: &Path,
    runtime_path: &Path,
    nchw: Vec<f32>,
    height: usize,
    width: usize,
    max_tokens: usize,
) -> Result<(String, usize), String> {
    let mut guard = state.0.inner.lock().unwrap_or_else(|e| e.into_inner());
    guard.generation = guard.generation.wrapping_add(1);
    let current_gen = guard.generation;
    let needs_reload = match guard.loaded.as_ref() {
        Some(loaded) => loaded.model_dir != model_dir || loaded.runtime_path != runtime_path,
        None => true,
    };

    if needs_reload {
        let (encoder, decoder, tokenizer) = with_ort_env(runtime_path, |env| {
            let encoder = build_ort_session(env, &model_dir.join("encoder_model.onnx"))?;
            let decoder = build_ort_session(env, &model_dir.join("decoder_model.onnx"))?;
            let tokenizer = MixTexTokenizer::from_model_dir(model_dir)?;
            Ok((encoder, decoder, tokenizer))
        })?;
        guard.loaded = Some(LoadedMixTex {
            model_dir: model_dir.to_path_buf(),
            runtime_path: runtime_path.to_path_buf(),
            encoder,
            decoder,
            tokenizer,
        });
    }

    let loaded = guard.loaded.as_mut().expect("loaded session present");
    let enc_input_name = loaded
        .encoder
        .inputs()
        .first()
        .map(|i| i.name().to_string())
        .unwrap_or_else(|| "pixel_values".to_string());

    let enc_tensor = Tensor::from_array(([1usize, 3, height, width], nchw))
        .map_err(|e| format!("Failed creating encoder tensor: {}", e))?;

    let enc_outputs = loaded
        .encoder
        .run(vec![(enc_input_name, enc_tensor.into_dyn())])
        .map_err(|e| format!("MixTeX encoder inference failed: {}", e))?;

    let (enc_shape, enc_slice) = enc_outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|e| format!("Failed extracting encoder hidden states: {}", e))?;
    let enc_dims: Vec<usize> = enc_shape.iter().map(|&d| d.max(1) as usize).collect();
    let enc_data: Vec<f32> = enc_slice.to_vec();
    drop(enc_outputs);

    let dec_input_names: Vec<String> = loaded
        .decoder
        .inputs()
        .iter()
        .map(|i| i.name().to_string())
        .collect();
    let has_attn_mask = dec_input_names.iter().any(|n| n == "attention_mask");
    let has_enc_attn_mask = dec_input_names
        .iter()
        .any(|n| n == "encoder_attention_mask");
    let ids_name = dec_input_names
        .iter()
        .find(|n| n.as_str() == "input_ids")
        .cloned()
        .unwrap_or_else(|| "input_ids".to_string());
    let enc_states_name = dec_input_names
        .iter()
        .find(|n| n.contains("encoder_hidden"))
        .cloned()
        .unwrap_or_else(|| "encoder_hidden_states".to_string());

    let enc_seq_len = *enc_dims.get(1).unwrap_or(&1);
    let steps_cap = max_tokens.clamp(16, MAX_LOCAL_MAX_TOKENS);
    let mut token_ids: Vec<i64> = vec![loaded.tokenizer.bos_id];

    for _step in 0..steps_cap {
        let seq_len = token_ids.len();
        let ids_tensor = Tensor::from_array(([1usize, seq_len], token_ids.clone()))
            .map_err(|e| e.to_string())?;
        let enc_states_tensor = Tensor::from_array((enc_dims.clone(), enc_data.clone()))
            .map_err(|e| e.to_string())?;

        let mut inputs = vec![
            (ids_name.clone(), ids_tensor.into_dyn()),
            (enc_states_name.clone(), enc_states_tensor.into_dyn()),
        ];

        if has_attn_mask {
            let mask_tensor = Tensor::from_array(([1usize, seq_len], vec![1i64; seq_len]))
                .map_err(|e| e.to_string())?;
            inputs.push(("attention_mask".to_string(), mask_tensor.into_dyn()));
        }
        if has_enc_attn_mask {
            let enc_mask_tensor =
                Tensor::from_array(([1usize, enc_seq_len], vec![1i64; enc_seq_len]))
                    .map_err(|e| e.to_string())?;
            inputs.push(("encoder_attention_mask".to_string(), enc_mask_tensor.into_dyn()));
        }

        let dec_outputs = loaded
            .decoder
            .run(inputs)
            .map_err(|e| format!("MixTeX decoder failed: {}", e))?;
        let (logit_shape, logits) = dec_outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed extracting decoder logits: {}", e))?;

        let vocab_size = *logit_shape.last().unwrap_or(&0) as usize;
        if vocab_size == 0 || logits.len() < vocab_size {
            break;
        }
        let last_offset = logits.len() - vocab_size;
        let step_logits = &logits[last_offset..];

        let mut best_id = 0i64;
        let mut best_val = f32::NEG_INFINITY;
        for (idx, &val) in step_logits.iter().enumerate() {
            if val > best_val {
                best_val = val;
                best_id = idx as i64;
            }
        }

        token_ids.push(best_id);
        if loaded.tokenizer.eos_ids.contains(&best_id) {
            break;
        }
    }

    let decoded = loaded.tokenizer.decode_ids(&token_ids);
    drop(guard);
    state.0.schedule_idle_unload(current_gen);
    Ok((decoded, token_ids.len().saturating_sub(1)))
}

#[tauri::command]
pub fn get_ocr_runtime_status(
    app: AppHandle,
    model_id: String,
    custom_model_dir: Option<String>,
    custom_runtime_path: Option<String>,
) -> Result<OcrRuntimeStatus, String> {
    let _ = get_model_spec(&model_id)?;
    let model_dir = resolve_model_dir(&app, &model_id, custom_model_dir.as_deref())?;
    let model_ready = model_files_ready(&model_dir);
    let runtime_path = resolve_runtime_library(&app, custom_runtime_path.as_deref());
    Ok(OcrRuntimeStatus {
        runtime_found: runtime_path.is_some(),
        runtime_path: runtime_path.map(|p| p.to_string_lossy().into_owned()),
        model_ready,
        model_dir: Some(model_dir.to_string_lossy().into_owned()),
        can_download_runtime: runtime_download_spec().is_some(),
    })
}

#[tauri::command]
pub async fn download_onnx_runtime(app: AppHandle) -> Result<String, String> {
    let Some((url, is_zip, expected_sha256)) = runtime_download_spec() else {
        return Err("Automatic ONNX Runtime download is not available for this OS/architecture; set a custom library path or local endpoint.".to_string());
    };
    let target_dir = runtime_dir(&app)?;
    let lib_name = runtime_lib_filename();

    let app_clone = app.clone();
    let final_path = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, String> {
        fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;
        let part_path = target_dir.join("runtime.download.part");
        let tmp_lib_path = target_dir.join(format!("{}.tmp", lib_name));
        let dest_path = target_dir.join(lib_name);

        let result: Result<PathBuf, String> = (|| {
            if !url.starts_with("https://") {
                return Err("Refusing non-HTTPS ONNX Runtime download URL".to_string());
            }
            let agent = build_http_agent(20, 120, 5);
            let resp = agent
                .get(url)
                .set("User-Agent", "Folio-PDF-Reader/1.9")
                .call()
                .map_err(|e| {
                    format!("Failed downloading ONNX Runtime v{}: {}", ORT_RELEASE_VERSION, e)
                })?;

            if !resp.get_url().starts_with("https://") {
                return Err("Refusing redirected non-HTTPS ONNX Runtime URL".to_string());
            }

            let total_bytes = resp
                .header("Content-Length")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);

            let mut reader = resp.into_reader();
            let mut part_file = File::create(&part_path).map_err(|e| e.to_string())?;
            let mut hasher = Sha256::new();
            let mut buf = [0u8; 65_536];
            let mut downloaded: u64 = 0;
            let mut last_emit = Instant::now();
            loop {
                let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                downloaded = downloaded.saturating_add(n as u64);
                if downloaded > 256 * 1024 * 1024 {
                    return Err("ONNX Runtime archive exceeded safety size cap".to_string());
                }
                part_file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                hasher.update(&buf[..n]);
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    let _ = app_clone.emit(
                        "folio://ocr-runtime-progress",
                        OcrRuntimeDownloadProgress {
                            phase: "downloading".to_string(),
                            downloaded_bytes: downloaded,
                            total_bytes,
                            message: None,
                        },
                    );
                    last_emit = Instant::now();
                }
            }
            part_file.flush().map_err(|e| e.to_string())?;
            drop(part_file);

            let actual_sha256: String = hasher
                .finalize()
                .iter()
                .map(|b| format!("{:02x}", b))
                .collect();
            if actual_sha256 != expected_sha256 {
                return Err(format!(
                    "ONNX Runtime SHA-256 checksum mismatch (expected {}, got {})",
                    expected_sha256, actual_sha256
                ));
            }

            let _ = app_clone.emit(
                "folio://ocr-runtime-progress",
                OcrRuntimeDownloadProgress {
                    phase: "extracting".to_string(),
                    downloaded_bytes: downloaded,
                    total_bytes: downloaded,
                    message: Some("Extracting verified ONNX Runtime library".to_string()),
                },
            );

            let mut extracted_bytes: Option<u64> = None;
            if is_zip {
                let archive_file = File::open(&part_path).map_err(|e| e.to_string())?;
                let mut zip = ZipArchive::new(archive_file)
                    .map_err(|e| format!("Invalid runtime ZIP archive: {}", e))?;
                for i in 0..zip.len() {
                    let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
                    if entry.is_dir() {
                        continue;
                    }
                    let entry_name = entry.name().to_string();
                    if entry_name.ends_with(&format!("/lib/{}", lib_name))
                        || entry_name.ends_with(&format!("/{}", lib_name))
                    {
                        let mut out = File::create(&tmp_lib_path).map_err(|e| e.to_string())?;
                        let written = io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
                        out.sync_all().map_err(|e| e.to_string())?;
                        extracted_bytes = Some(written);
                        break;
                    }
                }
            } else {
                let archive_file = File::open(&part_path).map_err(|e| e.to_string())?;
                let gz = GzDecoder::new(archive_file);
                let mut tar = Archive::new(gz);
                let entries = tar
                    .entries()
                    .map_err(|e| format!("Invalid runtime tar archive: {}", e))?;
                for entry_res in entries {
                    let mut entry = entry_res.map_err(|e| e.to_string())?;
                    let path_str = entry
                        .path()
                        .ok()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    if entry.header().entry_type().is_file()
                        && (path_str.ends_with(&format!("/lib/{}", lib_name))
                            || path_str.contains(&format!("/lib/{}.", lib_name)))
                    {
                        let mut out = File::create(&tmp_lib_path).map_err(|e| e.to_string())?;
                        let written = io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
                        out.sync_all().map_err(|e| e.to_string())?;
                        extracted_bytes = Some(written);
                        break;
                    }
                }
            }

            let written_bytes = extracted_bytes
                .ok_or_else(|| format!("Could not locate {} inside runtime archive", lib_name))?;
            if dest_path.exists() {
                let _ = fs::remove_file(&dest_path);
            }
            fs::rename(&tmp_lib_path, &dest_path).map_err(|e| e.to_string())?;

            let _ = app_clone.emit(
                "folio://ocr-runtime-progress",
                OcrRuntimeDownloadProgress {
                    phase: "done".to_string(),
                    downloaded_bytes: written_bytes,
                    total_bytes: written_bytes,
                    message: Some("ONNX Runtime engine ready".to_string()),
                },
            );
            Ok(dest_path)
        })();

        let _ = fs::remove_file(&part_path);
        if result.is_err() {
            let _ = fs::remove_file(&tmp_lib_path);
        }
        result
    })
    .await
    .map_err(|e| format!("Runtime installer task failed: {}", e))??;

    Ok(final_path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn test_ocr_endpoint(endpoint_url: String) -> Result<u16, String> {
    let url = validate_endpoint_url(&endpoint_url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let agent = build_http_agent(4, 5, 0);
        match agent.get(&url).call() {
            Ok(resp) => Ok(resp.status()),
            Err(ureq::Error::Status(code, _)) => Ok(code),
            Err(err) => Err(format!("Could not reach endpoint: {}", err)),
        }
    })
    .await
    .map_err(|e| format!("Endpoint test task failed: {}", e))?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecognizeFormulaRequest {
    pub rgba_base64: String,
    pub width: usize,
    pub height: usize,
    pub png_base64: Option<String>,
    pub model_id: String,
    pub custom_model_dir: Option<String>,
    pub custom_runtime_path: Option<String>,
    pub endpoint_url: Option<String>,
    pub max_tokens: Option<usize>,
}

#[tauri::command]
pub async fn recognize_formula_latex(
    app: AppHandle,
    req: RecognizeFormulaRequest,
    engine_state: tauri::State<'_, OcrEngineState>,
) -> Result<OcrRecognitionResult, String> {
    let start = Instant::now();
    let max_tokens = req.max_tokens.unwrap_or(296).clamp(16, 384);

    // Priority 1: explicit local/self-hosted HTTP inference sidecar when configured
    if let Some(ep) = req
        .endpoint_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let png = req
            .png_base64
            .ok_or_else(|| "Missing PNG payload for HTTP OCR endpoint".to_string())?;
        let ep_owned = ep.to_string();
        let latex = tauri::async_runtime::spawn_blocking(move || {
            run_endpoint_ocr(&ep_owned, &png, max_tokens)
        })
        .await
        .map_err(|e| format!("Endpoint OCR task failed: {}", e))??;
        return Ok(OcrRecognitionResult {
            latex,
            source: "endpoint".to_string(),
            elapsed_ms: start.elapsed().as_millis() as u64,
            token_count: 0,
        });
    }

    // Priority 2: local MixTeX ONNX inference via dynamic ONNX Runtime
    if req.width == 0
        || req.height == 0
        || req.width > 896
        || req.height > 896
        || !req.width.is_multiple_of(SWIN_ALIGNMENT)
        || !req.height.is_multiple_of(SWIN_ALIGNMENT)
    {
        return Err(format!(
            "MixTeX input crop dimensions must be multiples of {} (recommended {}x{}, received {}x{})",
            SWIN_ALIGNMENT, MIXTEX_INPUT_WIDTH, MIXTEX_INPUT_HEIGHT, req.width, req.height
        ));
    }
    let _ = get_model_spec(&req.model_id)?;
    let model_dir = resolve_model_dir(&app, &req.model_id, req.custom_model_dir.as_deref())?;
    if !model_files_ready(&model_dir) {
        return Err(
            "MixTeX ONNX model files are not installed yet. Open OCR Model Manager to download them."
                .to_string(),
        );
    }

    let runtime_path = resolve_runtime_library(&app, req.custom_runtime_path.as_deref()).ok_or_else(|| {
        "ONNX Runtime library not found. Install it from OCR Model Manager or configure a local HTTP endpoint."
            .to_string()
    })?;

    let rgba = decode_base64_str(&req.rgba_base64)?;
    let nchw = rgba_to_mixtex_nchw(&rgba, req.width, req.height)?;
    let req_height = req.height;
    let req_width = req.width;
    let shared_state = engine_state.inner().clone();
    let (latex, token_count) = tauri::async_runtime::spawn_blocking(move || {
        run_mixtex_inference(
            &shared_state,
            &model_dir,
            &runtime_path,
            nchw,
            req_height,
            req_width,
            max_tokens,
        )
    })
    .await
    .map_err(|e| format!("MixTeX inference task failed: {}", e))??;

    if latex.is_empty() {
        return Err("MixTeX did not detect recognizable math text in the selected crop".to_string());
    }

    Ok(OcrRecognitionResult {
        latex,
        source: "mixtex-onnx".to_string(),
        elapsed_ms: start.elapsed().as_millis() as u64,
        token_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgba_preprocessing_normalizes_transparent_and_opaque_pixels() {
        // Pixel 0: pure black opaque (0,0,0,255) -> -1.0
        // Pixel 1: pure white opaque (255,255,255,255) -> +1.0
        // Pixel 2: mid-gray (127.5 approx -> 128)
        // Pixel 3: fully transparent (0,0,0,0) -> alpha blended over white -> +1.0
        let rgba = vec![
            0, 0, 0, 255,
            255, 255, 255, 255,
            128, 128, 128, 255,
            0, 0, 0, 0,
        ];
        let nchw = rgba_to_mixtex_nchw(&rgba, 2, 2).unwrap();
        assert_eq!(nchw.len(), 12);
        assert!((nchw[0] + 1.0).abs() < 1e-4);
        assert!((nchw[1] - 1.0).abs() < 1e-4);
        assert!(nchw[2].abs() < 0.01);
        assert!((nchw[3] - 1.0).abs() < 1e-4);
    }

    #[test]
    fn byte_level_tokenizer_decodes_latex_and_strips_special_ids() {
        let dir = std::env::temp_dir().join(format!("folio_tok_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Notice GPT-2 ByteLevel uses 'Ġ' (U+0120) for space (0x20)
        fs::write(
            dir.join("tokenizer.json"),
            serde_json::json!({
                "model": {
                    "vocab": {
                        "<s>": 0,
                        "<pad>": 1,
                        "</s>": 2,
                        "\\frac": 10,
                        "{1}": 11,
                        "{2}": 12,
                        "Ġ+Ġx": 13
                    }
                },
                "added_tokens": [
                    { "id": 0, "content": "<s>", "special": true },
                    { "id": 25678, "content": "</s>", "special": true }
                ]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("config.json"),
            r#"{"decoder_start_token_id":0,"eos_token_id":25678}"#,
        )
        .unwrap();
        fs::write(
            dir.join("generation_config.json"),
            r#"{"eos_token_id":2}"#,
        )
        .unwrap();

        let tok = MixTexTokenizer::from_model_dir(&dir).unwrap();
        assert_eq!(tok.bos_id, 0);
        assert!(tok.eos_ids.contains(&2));
        assert!(tok.eos_ids.contains(&25678));

        let decoded = tok.decode_ids(&[0, 10, 11, 12, 13, 25678]);
        assert_eq!(decoded, "\\frac{1}{2} + x");

        assert_eq!(clean_mixtex_latex("$$ x^2 + y^2 $$"), "x^2 + y^2");
        assert_eq!(clean_mixtex_latex("\\[ \\alpha \\]"), "\\alpha");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_endpoint_url_blocks_ssrf_targets_and_allows_loopback_and_lan() {
        assert!(validate_endpoint_url("http://127.0.0.1:8765/ocr").is_ok());
        assert!(validate_endpoint_url("http://192.168.1.50:8765/ocr").is_ok());
        assert!(validate_endpoint_url("http://169.254.169.254/latest/meta-data/").is_err());
        assert!(validate_endpoint_url("http://[::ffff:169.254.169.254]/").is_err());
        assert!(validate_endpoint_url("http://2852039166/").is_err());
        assert!(validate_endpoint_url("http://0xa9fea9fe/").is_err());
        assert!(validate_endpoint_url("http://[fe80::1]:8080/").is_err());
        assert!(validate_endpoint_url("http://0.0.0.0:8080/").is_err());
        assert!(validate_endpoint_url("http://metadata.google.internal/").is_err());
        assert!(validate_endpoint_url("http://user:pass@127.0.0.1:8765/ocr").is_err());
        assert!(validate_endpoint_url("ftp://example.com/model").is_err());
        assert!(validate_endpoint_url(concat!("file", ":///etc/passwd")).is_err());
    }
}
