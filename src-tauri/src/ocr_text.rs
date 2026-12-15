use crate::ocr_engine::{
    build_ort_session, decode_base64_str, resolve_runtime_library, with_ort_env,
};
use crate::ocr_models::{get_model_spec, resolve_model_dir};
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;

const DET_MAX_EDGE: usize = 960;
const DET_BIN_THRESH: f32 = 0.30;
const DET_BOX_THRESH: f32 = 0.45;
const DEFAULT_REC_HEIGHT: usize = 32;
const MAX_REC_WIDTH: usize = 2048;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextOcrSpan {
    pub text: String,
    pub confidence: f32,
    pub x_pct: f32,
    pub y_pct: f32,
    pub width_pct: f32,
    pub height_pct: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageTextOcrResult {
    pub spans: Vec<TextOcrSpan>,
    pub plain_text: String,
    pub source: String,
    pub elapsed_ms: u64,
}

struct LoadedTextOcr {
    model_dir: PathBuf,
    runtime_path: PathBuf,
    det: Session,
    rec: Session,
    rec_height: usize,
    dict: Vec<String>,
}

#[derive(Clone, Default)]
pub struct OcrTextEngineState(Arc<Mutex<Option<LoadedTextOcr>>>);

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PixelBox {
    pub x0: usize,
    pub y0: usize,
    pub x1: usize,
    pub y1: usize,
    pub score: f32,
}

impl PixelBox {
    pub fn width(&self) -> usize {
        self.x1.saturating_sub(self.x0)
    }

    pub fn height(&self) -> usize {
        self.y1.saturating_sub(self.y0)
    }

    pub fn center_y(&self) -> f32 {
        (self.y0 as f32 + self.y1 as f32) * 0.5
    }
}

pub fn rgba_to_rgb_white_bg(rgba: &[u8], width: usize, height: usize) -> Result<Vec<u8>, String> {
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
    let mut rgb = vec![255u8; hw * 3];
    for i in 0..hw {
        let s = i * 4;
        let d = i * 3;
        let a = rgba[s + 3];
        if a == 255 {
            rgb[d] = rgba[s];
            rgb[d + 1] = rgba[s + 1];
            rgb[d + 2] = rgba[s + 2];
        } else if a > 0 {
            let af = a as f32 / 255.0;
            rgb[d] = ((rgba[s] as f32) * af + 255.0 * (1.0 - af)).round() as u8;
            rgb[d + 1] = ((rgba[s + 1] as f32) * af + 255.0 * (1.0 - af)).round() as u8;
            rgb[d + 2] = ((rgba[s + 2] as f32) * af + 255.0 * (1.0 - af)).round() as u8;
        }
    }
    Ok(rgb)
}

/// Applies gentle percentile contrast stretching on luminance so shadowed or low-contrast
/// camera photos of book pages stay legible for text detection and recognition.
pub fn enhance_book_contrast(rgb: &mut [u8]) {
    let px_count = rgb.len() / 3;
    if px_count == 0 {
        return;
    }

    let mut hist = [0u32; 256];
    for chunk in rgb.as_chunks::<3>().0 {
        let luma = ((77u32 * chunk[0] as u32 + 150 * chunk[1] as u32 + 29 * chunk[2] as u32) >> 8)
            .min(255) as usize;
        hist[luma] += 1;
    }

    let low_target = (px_count as f32 * 0.015) as u32;
    let high_target = (px_count as f32 * 0.98) as u32;
    let mut acc = 0u32;
    let mut lo = 0u8;
    let mut hi = 255u8;
    for (val, &cnt) in hist.iter().enumerate() {
        acc += cnt;
        if acc <= low_target {
            lo = val as u8;
        }
        if acc >= high_target {
            hi = val as u8;
            break;
        }
    }

    // Skip if already well-contrasted or near-uniform blank page
    if hi <= lo.saturating_add(36) || (lo <= 12 && hi >= 242) {
        return;
    }

    let scale = 255.0f32 / (hi - lo) as f32;
    for c in rgb.iter_mut() {
        let stretched = ((*c as f32 - lo as f32) * scale).clamp(0.0, 255.0);
        *c = stretched.round() as u8;
    }
}

pub fn resize_rgb_bilinear(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
) -> Vec<u8> {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return vec![255u8; dst_w * dst_h * 3];
    }
    if src_w == dst_w && src_h == dst_h {
        return src.to_vec();
    }

    let mut dst = vec![255u8; dst_w * dst_h * 3];
    let scale_x = (src_w as f32) / (dst_w as f32);
    let scale_y = (src_h as f32) / (dst_h as f32);

    for y in 0..dst_h {
        let sy = ((y as f32 + 0.5) * scale_y - 0.5).clamp(0.0, (src_h - 1) as f32);
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(src_h - 1);
        let wy = sy - y0 as f32;

        for x in 0..dst_w {
            let sx = ((x as f32 + 0.5) * scale_x - 0.5).clamp(0.0, (src_w - 1) as f32);
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(src_w - 1);
            let wx = sx - x0 as f32;

            let i00 = (y0 * src_w + x0) * 3;
            let i10 = (y0 * src_w + x1) * 3;
            let i01 = (y1 * src_w + x0) * 3;
            let i11 = (y1 * src_w + x1) * 3;
            let out_idx = (y * dst_w + x) * 3;

            for ch in 0..3 {
                let top = src[i00 + ch] as f32 * (1.0 - wx) + src[i10 + ch] as f32 * wx;
                let bot = src[i01 + ch] as f32 * (1.0 - wx) + src[i11 + ch] as f32 * wx;
                dst[out_idx + ch] = (top * (1.0 - wy) + bot * wy).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    dst
}

struct DetPreprocessed {
    nchw: Vec<f32>,
    det_w: usize,
    det_h: usize,
    content_w: usize,
    content_h: usize,
}

fn preprocess_det_input(rgb: &[u8], src_w: usize, src_h: usize) -> DetPreprocessed {
    let max_dim = src_w.max(src_h).max(1);
    let scale = (DET_MAX_EDGE as f32 / max_dim as f32).min(1.0);
    let content_w = ((src_w as f32 * scale).round() as usize).max(32);
    let content_h = ((src_h as f32 * scale).round() as usize).max(32);

    let det_w = content_w.div_ceil(32) * 32;
    let det_h = content_h.div_ceil(32) * 32;
    let resized = resize_rgb_bilinear(rgb, src_w, src_h, content_w, content_h);

    const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
    const STD: [f32; 3] = [0.229, 0.224, 0.225];
    let hw = det_w * det_h;
    let mut nchw = vec![0.0f32; 3 * hw];

    // Fill white background normalization for padded border
    for ch in 0..3 {
        let white_val = (1.0 - MEAN[ch]) / STD[ch];
        let start = ch * hw;
        nchw[start..start + hw].fill(white_val);
    }

    for y in 0..content_h {
        for x in 0..content_w {
            let s = (y * content_w + x) * 3;
            let p = y * det_w + x;
            for ch in 0..3 {
                nchw[ch * hw + p] = (resized[s + ch] as f32 / 255.0 - MEAN[ch]) / STD[ch];
            }
        }
    }

    DetPreprocessed {
        nchw,
        det_w,
        det_h,
        content_w,
        content_h,
    }
}

pub fn extract_text_boxes(
    prob_map: &[f32],
    map_w: usize,
    map_h: usize,
    content_w: usize,
    content_h: usize,
) -> Vec<PixelBox> {
    if map_w == 0 || map_h == 0 || prob_map.len() < map_w * map_h {
        return Vec::new();
    }

    let lim_w = content_w.min(map_w);
    let lim_h = content_h.min(map_h);
    let mut visited = vec![false; map_w * map_h];
    let mut queue = VecDeque::new();
    let mut boxes = Vec::new();

    for sy in 0..lim_h {
        for sx in 0..lim_w {
            let start_idx = sy * map_w + sx;
            if visited[start_idx] || prob_map[start_idx] < DET_BIN_THRESH {
                continue;
            }

            visited[start_idx] = true;
            queue.push_back((sx, sy));

            let mut min_x = sx;
            let mut max_x = sx;
            let mut min_y = sy;
            let mut max_y = sy;
            let mut prob_sum = 0.0f32;
            let mut count = 0usize;

            while let Some((x, y)) = queue.pop_front() {
                let idx = y * map_w + x;
                prob_sum += prob_map[idx];
                count += 1;
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                min_y = min_y.min(y);
                max_y = max_y.max(y);

                let neighbors = [
                    (x.wrapping_sub(1), y, x > 0),
                    (x + 1, y, x + 1 < lim_w),
                    (x, y.wrapping_sub(1), y > 0),
                    (x, y + 1, y + 1 < lim_h),
                ];
                for (nx, ny, ok) in neighbors {
                    if !ok {
                        continue;
                    }
                    let nidx = ny * map_w + nx;
                    if !visited[nidx] && prob_map[nidx] >= DET_BIN_THRESH {
                        visited[nidx] = true;
                        queue.push_back((nx, ny));
                    }
                }
            }

            let raw_w = max_x - min_x + 1;
            let raw_h = max_y - min_y + 1;
            let mean_score = prob_sum / (count.max(1) as f32);
            if raw_w < 5 || raw_h < 4 || count < 12 || mean_score < DET_BOX_THRESH {
                continue;
            }

            // DBNet unclip expansion so ascenders/descenders are not clipped
            let pad_y = ((raw_h as f32) * 0.28).round() as usize;
            let pad_x = ((raw_h as f32) * 0.35).round() as usize;
            boxes.push(PixelBox {
                x0: min_x.saturating_sub(pad_x),
                y0: min_y.saturating_sub(pad_y),
                x1: (max_x + 1 + pad_x).min(lim_w),
                y1: (max_y + 1 + pad_y).min(lim_h),
                score: mean_score,
            });
        }
    }

    sort_boxes_reading_order(&mut boxes);
    boxes
}

pub fn sort_boxes_reading_order(boxes: &mut [PixelBox]) {
    boxes.sort_by(|a, b| a.y0.cmp(&b.y0).then(a.x0.cmp(&b.x0)));
    if boxes.len() <= 1 {
        return;
    }

    // Bubble/swap adjacent items sharing the same visual line left-to-right
    for i in 0..boxes.len() {
        for j in (i + 1)..boxes.len() {
            let min_h = boxes[i].height().min(boxes[j].height()).max(1) as f32;
            let same_line = (boxes[i].center_y() - boxes[j].center_y()).abs() < min_h * 0.55;
            if same_line && boxes[j].x0 < boxes[i].x0 {
                boxes.swap(i, j);
            }
        }
    }
}

fn preprocess_rec_crop(
    rgb: &[u8],
    img_w: usize,
    img_h: usize,
    bx: PixelBox,
    target_h: usize,
) -> (Vec<f32>, usize) {
    let crop_w = bx.width().max(1);
    let crop_h = bx.height().max(1);
    let mut crop_rgb = vec![255u8; crop_w * crop_h * 3];

    for y in 0..crop_h {
        let sy = (bx.y0 + y).min(img_h - 1);
        for x in 0..crop_w {
            let sx = (bx.x0 + x).min(img_w - 1);
            let s = (sy * img_w + sx) * 3;
            let d = (y * crop_w + x) * 3;
            crop_rgb[d..d + 3].copy_from_slice(&rgb[s..s + 3]);
        }
    }

    let ratio = (crop_w as f32) / (crop_h as f32);
    let rec_w = ((target_h as f32 * ratio).ceil() as usize).clamp(target_h, MAX_REC_WIDTH);
    let resized = resize_rgb_bilinear(&crop_rgb, crop_w, crop_h, rec_w, target_h);

    let hw = target_h * rec_w;
    let mut nchw = vec![0.0f32; 3 * hw];
    for i in 0..hw {
        let s = i * 3;
        nchw[i] = resized[s] as f32 / 127.5 - 1.0;
        nchw[hw + i] = resized[s + 1] as f32 / 127.5 - 1.0;
        nchw[2 * hw + i] = resized[s + 2] as f32 / 127.5 - 1.0;
    }
    (nchw, rec_w)
}

pub fn load_ppocr_dict(path: &Path) -> Result<Vec<String>, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("Failed reading dict.txt: {}", e))?;
    Ok(raw
        .lines()
        .map(|l| l.trim_end_matches('\r').to_string())
        .collect())
}

pub fn ctc_greedy_decode(
    logits: &[f32],
    seq_len: usize,
    num_classes: usize,
    dict: &[String],
) -> (String, f32) {
    if seq_len == 0 || num_classes == 0 || logits.len() < seq_len * num_classes {
        return (String::new(), 0.0);
    }

    let mut out = String::new();
    let mut prev_idx: Option<usize> = None;
    let mut conf_sum = 0.0f32;
    let mut conf_count = 0usize;

    for t in 0..seq_len {
        let row = &logits[t * num_classes..(t + 1) * num_classes];
        let mut best_idx = 0usize;
        let mut best_val = f32::NEG_INFINITY;
        for (c, &v) in row.iter().enumerate() {
            if v > best_val {
                best_val = v;
                best_idx = c;
            }
        }

        if prev_idx != Some(best_idx) && best_idx != 0 {
            if best_idx <= dict.len() {
                out.push_str(&dict[best_idx - 1]);
            } else if best_idx == dict.len() + 1 {
                out.push(' ');
            }

            // Compute softmax probability at best_idx when logits are unnormalized
            let sum_exp: f32 = row.iter().map(|&v| (v - best_val).exp()).sum();
            let prob = if sum_exp > 0.0 { 1.0 / sum_exp } else { 0.0 };
            conf_sum += prob;
            conf_count += 1;
        }
        prev_idx = Some(best_idx);
    }

    let trimmed = out.trim().to_string();
    let mean_conf = if conf_count > 0 {
        conf_sum / (conf_count as f32)
    } else {
        0.0
    };
    (trimmed, mean_conf)
}

fn text_model_files_ready(dir: &Path) -> bool {
    dir.join("det.onnx").is_file() && dir.join("rec.onnx").is_file() && dir.join("dict.txt").is_file()
}

fn detect_rec_input_height(rec: &Session) -> usize {
    if let Some(input) = rec.inputs().first() {
        if let Some(shape) = input.dtype().tensor_shape() {
            if let Some(&h) = shape.get(2) {
                if (16..=96).contains(&h) {
                    return h as usize;
                }
            }
        }
    }
    DEFAULT_REC_HEIGHT
}

fn run_endpoint_page_ocr(endpoint_url: &str, png_base64: &str) -> Result<PageTextOcrResult, String> {
    let trimmed = endpoint_url.trim().trim_end_matches('/');
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("Endpoint URL must start with http:// or https://".to_string());
    }
    let started = Instant::now();
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(45))
        .build();
    let payload = serde_json::json!({
        "image": format!("data:image/png;base64,{}", png_base64),
        "mode": "document_text",
    });
    let body_json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    let resp = agent
        .post(trimmed)
        .set("Content-Type", "application/json")
        .send_string(&body_json)
        .map_err(|e| format!("Local OCR endpoint error: {}", e))?;
    let body = resp
        .into_string()
        .map_err(|e| format!("Failed reading endpoint response: {}", e))?;

    let mut plain_text = body.trim().to_string();
    let mut spans = Vec::new();
    if let Ok(json) = serde_json::from_str::<Value>(&body) {
        if let Some(s) = json
            .get("plainText")
            .or_else(|| json.get("text"))
            .and_then(|v| v.as_str())
        {
            plain_text = s.trim().to_string();
        }
        if let Some(arr) = json.get("spans").and_then(|v| v.as_array()) {
            for item in arr {
                if let Ok(sp) = serde_json::from_value::<TextOcrSpan>(item.clone()) {
                    spans.push(sp);
                }
            }
        }
    }

    if spans.is_empty() && !plain_text.is_empty() {
        spans.push(TextOcrSpan {
            text: plain_text.clone(),
            confidence: 1.0,
            x_pct: 5.0,
            y_pct: 5.0,
            width_pct: 90.0,
            height_pct: 6.0,
        });
    }
    if plain_text.is_empty() && !spans.is_empty() {
        plain_text = spans
            .iter()
            .map(|s| s.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    }
    if plain_text.is_empty() {
        return Err("Endpoint returned no recognizable text".to_string());
    }

    Ok(PageTextOcrResult {
        spans,
        plain_text,
        source: "endpoint".to_string(),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

fn run_ppocr_inference(
    state: &OcrTextEngineState,
    model_dir: &Path,
    runtime_path: &Path,
    rgba: &[u8],
    width: usize,
    height: usize,
) -> Result<(Vec<TextOcrSpan>, String), String> {
    let mut rgb = rgba_to_rgb_white_bg(rgba, width, height)?;
    enhance_book_contrast(&mut rgb);
    let det_prep = preprocess_det_input(&rgb, width, height);

    let mut guard = state.0.lock().unwrap_or_else(|e| e.into_inner());
    let needs_reload = match guard.as_ref() {
        Some(loaded) => loaded.model_dir != model_dir || loaded.runtime_path != runtime_path,
        None => true,
    };
    if needs_reload {
        let (det, rec, rec_height, dict) = with_ort_env(runtime_path, |env| {
            let det = build_ort_session(env, &model_dir.join("det.onnx"))?;
            let rec = build_ort_session(env, &model_dir.join("rec.onnx"))?;
            let rec_height = detect_rec_input_height(&rec);
            let dict = load_ppocr_dict(&model_dir.join("dict.txt"))?;
            Ok((det, rec, rec_height, dict))
        })?;
        *guard = Some(LoadedTextOcr {
            model_dir: model_dir.to_path_buf(),
            runtime_path: runtime_path.to_path_buf(),
            det,
            rec,
            rec_height,
            dict,
        });
    }

    let loaded = guard.as_mut().expect("loaded text ocr present");
    let det_input_name = loaded
        .det
        .inputs()
        .first()
        .map(|i| i.name().to_string())
        .unwrap_or_else(|| "x".to_string());
    let det_tensor = Tensor::from_array(([1usize, 3, det_prep.det_h, det_prep.det_w], det_prep.nchw))
        .map_err(|e| format!("Failed creating text detector tensor: {}", e))?;
    let det_out = loaded
        .det
        .run(vec![(det_input_name, det_tensor.into_dyn())])
        .map_err(|e| format!("Text detection inference failed: {}", e))?;
    let (det_shape, det_prob) = det_out[0]
        .try_extract_tensor::<f32>()
        .map_err(|e| format!("Failed extracting text detection map: {}", e))?;

    let map_h = (*det_shape.get(2).unwrap_or(&(det_prep.det_h as i64))).max(1) as usize;
    let map_w = (*det_shape.get(3).unwrap_or(&(det_prep.det_w as i64))).max(1) as usize;
    let det_boxes = extract_text_boxes(
        det_prob,
        map_w,
        map_h,
        det_prep.content_w,
        det_prep.content_h,
    );
    drop(det_out);

    if det_boxes.is_empty() {
        return Ok((Vec::new(), String::new()));
    }

    let rec_input_name = loaded
        .rec
        .inputs()
        .first()
        .map(|i| i.name().to_string())
        .unwrap_or_else(|| "x".to_string());

    let scale_x = width as f32 / det_prep.content_w as f32;
    let scale_y = height as f32 / det_prep.content_h as f32;

    let mut spans: Vec<TextOcrSpan> = Vec::with_capacity(det_boxes.len());
    let mut lines: Vec<String> = Vec::new();
    let mut current_line = String::new();
    let mut prev_center_y: Option<f32> = None;
    let mut prev_h: f32 = 0.0;

    for bx in det_boxes {
        let orig_box = PixelBox {
            x0: ((bx.x0 as f32 * scale_x).floor() as usize).min(width.saturating_sub(1)),
            y0: ((bx.y0 as f32 * scale_y).floor() as usize).min(height.saturating_sub(1)),
            x1: ((bx.x1 as f32 * scale_x).ceil() as usize).min(width),
            y1: ((bx.y1 as f32 * scale_y).ceil() as usize).min(height),
            score: bx.score,
        };
        if orig_box.width() < 4 || orig_box.height() < 4 {
            continue;
        }

        let (rec_nchw, rec_w) =
            preprocess_rec_crop(&rgb, width, height, orig_box, loaded.rec_height);
        let rec_tensor = Tensor::from_array(([1usize, 3, loaded.rec_height, rec_w], rec_nchw))
            .map_err(|e| format!("Failed creating line recognition tensor: {}", e))?;
        let rec_out = loaded
            .rec
            .run(vec![(rec_input_name.clone(), rec_tensor.into_dyn())])
            .map_err(|e| format!("Line recognition inference failed: {}", e))?;
        let (rec_shape, logits) = rec_out[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed extracting recognition logits: {}", e))?;
        let seq_len = (*rec_shape.get(1).unwrap_or(&0)).max(0) as usize;
        let num_classes = (*rec_shape.get(2).unwrap_or(&0)).max(0) as usize;

        let (text, conf) = ctc_greedy_decode(logits, seq_len, num_classes, &loaded.dict);
        if text.is_empty() {
            continue;
        }

        let cy = orig_box.center_y();
        let h = orig_box.height() as f32;
        let same_visual_line = match prev_center_y {
            Some(pcy) => (cy - pcy).abs() < h.min(prev_h).max(1.0) * 0.55,
            None => true,
        };
        if same_visual_line {
            if !current_line.is_empty() {
                current_line.push(' ');
            }
            current_line.push_str(&text);
        } else {
            if !current_line.is_empty() {
                lines.push(std::mem::take(&mut current_line));
            }
            current_line.push_str(&text);
        }
        prev_center_y = Some(cy);
        prev_h = h;

        spans.push(TextOcrSpan {
            text,
            confidence: conf,
            x_pct: (orig_box.x0 as f32 / width as f32) * 100.0,
            y_pct: (orig_box.y0 as f32 / height as f32) * 100.0,
            width_pct: (orig_box.width() as f32 / width as f32) * 100.0,
            height_pct: (orig_box.height() as f32 / height as f32) * 100.0,
        });
    }

    if !current_line.is_empty() {
        lines.push(current_line);
    }

    Ok((spans, lines.join("\n")))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecognizePageTextRequest {
    pub rgba_base64: String,
    pub width: usize,
    pub height: usize,
    pub png_base64: Option<String>,
    pub model_id: String,
    pub custom_model_dir: Option<String>,
    pub custom_runtime_path: Option<String>,
    pub endpoint_url: Option<String>,
}

#[tauri::command]
pub async fn recognize_page_text(
    app: AppHandle,
    req: RecognizePageTextRequest,
    engine_state: tauri::State<'_, OcrTextEngineState>,
) -> Result<PageTextOcrResult, String> {
    let start = Instant::now();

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
        return tauri::async_runtime::spawn_blocking(move || run_endpoint_page_ocr(&ep_owned, &png))
            .await
            .map_err(|e| format!("Endpoint OCR task failed: {}", e))?;
    }

    if req.width < 16 || req.height < 16 || req.width > 4096 || req.height > 4096 {
        return Err("Page OCR image dimensions must be between 16px and 4096px".to_string());
    }

    let spec = get_model_spec(&req.model_id)?;
    if spec.category != "text" {
        return Err(format!("Model '{}' is not a document text OCR model", req.model_id));
    }

    let model_dir = resolve_model_dir(&app, &req.model_id, req.custom_model_dir.as_deref())?;
    if !text_model_files_ready(&model_dir) {
        return Err(format!(
            "{} is not installed yet. Open OCR Model Manager to download it.",
            spec.display_name
        ));
    }

    let runtime_path =
        resolve_runtime_library(&app, req.custom_runtime_path.as_deref()).ok_or_else(|| {
            "ONNX Runtime library not found. Install it from OCR Model Manager.".to_string()
        })?;

    let rgba = decode_base64_str(&req.rgba_base64)?;
    let shared_state = engine_state.inner().clone();
    let model_id = req.model_id;
    let width = req.width;
    let height = req.height;

    let (spans, plain_text) = tauri::async_runtime::spawn_blocking(move || {
        run_ppocr_inference(&shared_state, &model_dir, &runtime_path, &rgba, width, height)
    })
    .await
    .map_err(|e| format!("Book OCR inference task failed: {}", e))??;

    Ok(PageTextOcrResult {
        spans,
        plain_text,
        source: model_id,
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_text_boxes_finds_and_orders_reading_lines() {
        let w = 120;
        let h = 80;
        let mut prob = vec![0.0f32; w * h];

        // Top line, right word first in Y? Same band -> sorted left to right
        for y in 10..20 {
            for x in 10..40 {
                prob[y * w + x] = 0.9;
            }
            for x in 55..95 {
                prob[y * w + x] = 0.9;
            }
        }
        // Second line below
        for y in 45..56 {
            for x in 12..80 {
                prob[y * w + x] = 0.85;
            }
        }

        let boxes = extract_text_boxes(&prob, w, h, w, h);
        assert_eq!(boxes.len(), 3);
        assert!(boxes[0].x0 < boxes[1].x0);
        assert!(boxes[1].y0 < boxes[2].y0);
    }

    #[test]
    fn ctc_greedy_decode_collapses_repeats_and_strips_blanks() {
        let dict = vec!["H".into(), "e".into(), "l".into(), "o".into()];
        // Classes: 0=blank, 1=H, 2=e, 3=l, 4=o, 5=' '
        // Sequence: H, H, blank, e, l, blank, l, o
        let seq = [1usize, 1, 0, 2, 3, 0, 3, 4];
        let num_classes = 6;
        let mut logits = vec![-10.0f32; seq.len() * num_classes];
        for (t, &cls) in seq.iter().enumerate() {
            logits[t * num_classes + cls] = 5.0;
        }
        let (text, conf) = ctc_greedy_decode(&logits, seq.len(), num_classes, &dict);
        assert_eq!(text, "Hello");
        assert!(conf > 0.99);
    }

    #[test]
    fn enhance_book_contrast_improves_low_contrast_scans() {
        // Dark text (90) on gray-ish shadow paper (180)
        let mut rgb = vec![180u8; 300 * 3];
        for i in 0..30 {
            rgb[i * 3] = 90;
            rgb[i * 3 + 1] = 90;
            rgb[i * 3 + 2] = 90;
        }
        enhance_book_contrast(&mut rgb);
        assert!(rgb[0] < 30);
        assert!(rgb[150 * 3] > 230);
    }
}
