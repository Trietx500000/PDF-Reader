use crate::ocr_engine::{
    build_ort_session, decode_base64_str, read_bounded_response_string, resolve_runtime_library,
    validate_endpoint_url, with_ort_env,
};
use crate::ocr_models::{get_model_spec, resolve_model_dir};
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;

const DET_MAX_EDGE: usize = 960;
const DET_BIN_THRESH: f32 = 0.30;
const DET_BOX_THRESH: f32 = 0.45;
const DEFAULT_REC_HEIGHT: usize = 32;
const MAX_REC_WIDTH: usize = 2048;
const TEXT_OCR_IDLE_TIMEOUT: Duration = Duration::from_secs(300);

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

#[derive(Default)]
struct TextOcrInner {
    loaded: Option<LoadedTextOcr>,
    generation: u64,
}

#[derive(Default)]
struct TextIdleWatcherState {
    generation: u64,
    watcher_running: bool,
}

#[derive(Clone, Default)]
pub struct OcrTextEngineState {
    inner: Arc<Mutex<TextOcrInner>>,
    idle: Arc<(Mutex<TextIdleWatcherState>, Condvar)>,
}

impl OcrTextEngineState {
    fn schedule_idle_unload(&self, generation: u64) {
        let (lock, cvar) = &*self.idle;
        let should_spawn = {
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            st.generation = generation;
            if st.watcher_running {
                cvar.notify_one();
                false
            } else {
                st.watcher_running = true;
                true
            }
        };
        if !should_spawn {
            return;
        }
        let inner = Arc::clone(&self.inner);
        let idle = Arc::clone(&self.idle);
        std::thread::spawn(move || {
            let (lock, cvar) = &*idle;
            loop {
                let target_gen = {
                    let st = lock.lock().unwrap_or_else(|e| e.into_inner());
                    st.generation
                };
                let timed_out = {
                    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    let (guard, wait_res) = cvar
                        .wait_timeout_while(guard, TEXT_OCR_IDLE_TIMEOUT, |st| {
                            st.generation == target_gen
                        })
                        .unwrap_or_else(|e| e.into_inner());
                    wait_res.timed_out() && guard.generation == target_gen
                };
                if timed_out {
                    if let Ok(mut eng) = inner.try_lock() {
                        if eng.generation == target_gen {
                            eng.loaded = None;
                            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                            if st.generation == target_gen {
                                st.watcher_running = false;
                                break;
                            }
                        }
                    }
                }
            }
        });
    }
}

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

    Ok(crate::simd_pixels::rgba_to_rgb_white_bg_fast(rgba, width * height))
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

/// Flattens uneven book-photo illumination / shadows in O(W*H) using an integral-image
/// local background estimate, then applies gentle percentile contrast stretching.
pub fn normalize_book_illumination(rgb: &mut [u8], width: usize, height: usize) {
    let px_count = width.saturating_mul(height);
    if width < 8 || height < 8 || rgb.len() != px_count * 3 {
        enhance_book_contrast(rgb);
        return;
    }

    let stride = width + 1;
    let mut integral = vec![0u64; stride * (height + 1)];
    for y in 0..height {
        let mut row_sum = 0u64;
        let row_off = y * width * 3;
        let prev_i = y * stride;
        let cur_i = (y + 1) * stride;
        for x in 0..width {
            let idx = row_off + x * 3;
            let luma = (77u64 * rgb[idx] as u64
                + 150u64 * rgb[idx + 1] as u64
                + 29u64 * rgb[idx + 2] as u64)
                >> 8;
            row_sum += luma;
            integral[cur_i + x + 1] = integral[prev_i + x + 1] + row_sum;
        }
    }

    let radius = (width.min(height) / 24).clamp(12, 48);
    let mut min_bg = 255.0f32;
    let mut max_bg = 0.0f32;
    // Sample local means on a coarse grid to detect uneven shadows without extra cost
    let step_y = (height / 16).max(1);
    let step_x = (width / 16).max(1);
    for y in (0..height).step_by(step_y) {
        let y0 = y.saturating_sub(radius);
        let y1 = (y + radius + 1).min(height);
        for x in (0..width).step_by(step_x) {
            let x0 = x.saturating_sub(radius);
            let x1 = (x + radius + 1).min(width);
            let sum = integral[y1 * stride + x1] + integral[y0 * stride + x0]
                - integral[y0 * stride + x1]
                - integral[y1 * stride + x0];
            let area = ((x1 - x0) * (y1 - y0)).max(1) as f32;
            let mean = sum as f32 / area;
            if mean < min_bg {
                min_bg = mean;
            }
            if mean > max_bg {
                max_bg = mean;
            }
        }
    }

    // Only divide out background when significant shading gradient exists across the page
    if max_bg - min_bg >= 28.0 && max_bg > 60.0 {
        for y in 0..height {
            let y0 = y.saturating_sub(radius);
            let y1 = (y + radius + 1).min(height);
            let row_off = y * width * 3;
            for x in 0..width {
                let x0 = x.saturating_sub(radius);
                let x1 = (x + radius + 1).min(width);
                let sum = integral[y1 * stride + x1] + integral[y0 * stride + x0]
                    - integral[y0 * stride + x1]
                    - integral[y1 * stride + x0];
                let area = ((x1 - x0) * (y1 - y0)).max(1) as f32;
                let bg = (sum as f32 / area).max(40.0);
                // Blend 85% local normalization to flatten shadows while preserving crisp ink contrast
                let norm_scale = (240.0 / bg).clamp(0.65, 2.2);
                let gain = 0.15 + 0.85 * norm_scale;
                let idx = row_off + x * 3;
                rgb[idx] = ((rgb[idx] as f32 * gain).round()).clamp(0.0, 255.0) as u8;
                rgb[idx + 1] = ((rgb[idx + 1] as f32 * gain).round()).clamp(0.0, 255.0) as u8;
                rgb[idx + 2] = ((rgb[idx + 2] as f32 * gain).round()).clamp(0.0, 255.0) as u8;
            }
        }
        return;
    }

    enhance_book_contrast(rgb);
}

fn resize_rgb_area_average(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    dst_w: usize,
    dst_h: usize,
) -> Vec<u8> {
    // Two-pass separable box/area averaging avoids aliasing thin strokes when downscaling > 1.5x
    let mut mid = vec![0f32; dst_w * src_h * 3];
    let sx = src_w as f32 / dst_w as f32;
    for y in 0..src_h {
        let s_row = y * src_w * 3;
        let m_row = y * dst_w * 3;
        for dx in 0..dst_w {
            let x_start = dx as f32 * sx;
            let x_end = ((dx + 1) as f32 * sx).min(src_w as f32);
            let i0 = x_start.floor() as usize;
            let i1 = x_end.ceil().min(src_w as f32) as usize;
            let mut r = 0.0f32;
            let mut g = 0.0f32;
            let mut b = 0.0f32;
            let mut w_sum = 0.0f32;
            for ix in i0..i1 {
                let left = (ix as f32).max(x_start);
                let right = ((ix + 1) as f32).min(x_end);
                let w = (right - left).max(0.0);
                if w <= 0.0 {
                    continue;
                }
                let p = s_row + ix * 3;
                r += src[p] as f32 * w;
                g += src[p + 1] as f32 * w;
                b += src[p + 2] as f32 * w;
                w_sum += w;
            }
            let inv = if w_sum > 0.0 { 1.0 / w_sum } else { 0.0 };
            let o = m_row + dx * 3;
            mid[o] = r * inv;
            mid[o + 1] = g * inv;
            mid[o + 2] = b * inv;
        }
    }

    let mut dst = vec![255u8; dst_w * dst_h * 3];
    let sy = src_h as f32 / dst_h as f32;
    for dy in 0..dst_h {
        let y_start = dy as f32 * sy;
        let y_end = ((dy + 1) as f32 * sy).min(src_h as f32);
        let j0 = y_start.floor() as usize;
        let j1 = y_end.ceil().min(src_h as f32) as usize;
        let d_row = dy * dst_w * 3;
        for dx in 0..dst_w {
            let mut r = 0.0f32;
            let mut g = 0.0f32;
            let mut b = 0.0f32;
            let mut w_sum = 0.0f32;
            for iy in j0..j1 {
                let top = (iy as f32).max(y_start);
                let bot = ((iy + 1) as f32).min(y_end);
                let w = (bot - top).max(0.0);
                if w <= 0.0 {
                    continue;
                }
                let p = (iy * dst_w + dx) * 3;
                r += mid[p] * w;
                g += mid[p + 1] * w;
                b += mid[p + 2] * w;
                w_sum += w;
            }
            let inv = if w_sum > 0.0 { 1.0 / w_sum } else { 0.0 };
            let o = d_row + dx * 3;
            dst[o] = (r * inv).round().clamp(0.0, 255.0) as u8;
            dst[o + 1] = (g * inv).round().clamp(0.0, 255.0) as u8;
            dst[o + 2] = (b * inv).round().clamp(0.0, 255.0) as u8;
        }
    }
    dst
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

    let scale_x = (src_w as f32) / (dst_w as f32);
    let scale_y = (src_h as f32) / (dst_h as f32);
    if scale_x > 1.5 || scale_y > 1.5 {
        return resize_rgb_area_average(src, src_w, src_h, dst_w, dst_h);
    }

    let mut dst = vec![255u8; dst_w * dst_h * 3];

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
    let nchw = crate::simd_pixels::normalize_rgb_to_nchw_f32(
        &resized, content_w, content_h, det_w, det_h, MEAN, STD,
    );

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
    let mut visited = vec![0u8; map_w * map_h];
    let mut stack: Vec<u32> = Vec::new();
    let mut boxes = Vec::new();
    if map_w.saturating_mul(map_h) > u32::MAX as usize {
        return Vec::new();
    }

    for sy in 0..lim_h {
        for sx in 0..lim_w {
            let start_idx = sy * map_w + sx;
            if visited[start_idx] != 0 || prob_map[start_idx] < DET_BIN_THRESH {
                continue;
            }

            visited[start_idx] = 1;
            stack.clear();
            stack.push(start_idx as u32);

            let mut min_x = sx;
            let mut max_x = sx;
            let mut min_y = sy;
            let mut max_y = sy;
            let mut prob_sum = 0.0f32;
            let mut count = 0usize;

            while let Some(idx_u32) = stack.pop() {
                let idx = idx_u32 as usize;
                let y = idx / map_w;
                let x = idx - y * map_w;
                prob_sum += prob_map[idx];
                count += 1;
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }

                if x > 0 {
                    let nidx = idx - 1;
                    if visited[nidx] == 0 && prob_map[nidx] >= DET_BIN_THRESH {
                        visited[nidx] = 1;
                        stack.push(nidx as u32);
                    }
                }
                if x + 1 < lim_w {
                    let nidx = idx + 1;
                    if visited[nidx] == 0 && prob_map[nidx] >= DET_BIN_THRESH {
                        visited[nidx] = 1;
                        stack.push(nidx as u32);
                    }
                }
                if y > 0 {
                    let nidx = idx - map_w;
                    if visited[nidx] == 0 && prob_map[nidx] >= DET_BIN_THRESH {
                        visited[nidx] = 1;
                        stack.push(nidx as u32);
                    }
                }
                if y + 1 < lim_h {
                    let nidx = idx + map_w;
                    if visited[nidx] == 0 && prob_map[nidx] >= DET_BIN_THRESH {
                        visited[nidx] = 1;
                        stack.push(nidx as u32);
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
    if boxes.len() <= 1 {
        return;
    }
    boxes.sort_by(|a, b| a.center_y().total_cmp(&b.center_y()).then(a.x0.cmp(&b.x0)));

    let mut ordered = Vec::with_capacity(boxes.len());
    let mut line_start = 0usize;
    let mut line_y_sum = boxes[0].center_y();
    let mut line_min_h = boxes[0].height().max(1) as f32;

    for i in 1..boxes.len() {
        let line_len = (i - line_start) as f32;
        let line_mean_y = line_y_sum / line_len;
        let cur_h = boxes[i].height().max(1) as f32;
        let tol = line_min_h.min(cur_h) * 0.55;

        if (boxes[i].center_y() - line_mean_y).abs() < tol {
            line_y_sum += boxes[i].center_y();
            line_min_h = line_min_h.min(cur_h);
        } else {
            let line = &mut boxes[line_start..i];
            line.sort_by_key(|b| b.x0);
            ordered.extend_from_slice(line);

            line_start = i;
            line_y_sum = boxes[i].center_y();
            line_min_h = cur_h;
        }
    }

    let tail = &mut boxes[line_start..];
    tail.sort_by_key(|b| b.x0);
    ordered.extend_from_slice(tail);
    boxes.copy_from_slice(&ordered);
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
    let url = validate_endpoint_url(endpoint_url)?;
    let started = Instant::now();
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(45))
        .redirects(0)
        .build();
    let payload = serde_json::json!({
        "image": format!("data:image/png;base64,{}", png_base64),
        "mode": "document_text",
    });
    let body_json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    let resp = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_string(&body_json)
        .map_err(|e| format!("Local OCR endpoint error: {}", e))?;
    let body = read_bounded_response_string(resp)?;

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
    normalize_book_illumination(&mut rgb, width, height);
    let det_prep = preprocess_det_input(&rgb, width, height);

    let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    guard.generation = guard.generation.wrapping_add(1);
    let current_gen = guard.generation;
    let needs_reload = match guard.loaded.as_ref() {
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
        guard.loaded = Some(LoadedTextOcr {
            model_dir: model_dir.to_path_buf(),
            runtime_path: runtime_path.to_path_buf(),
            det,
            rec,
            rec_height,
            dict,
        });
    }

    let loaded = guard.loaded.as_mut().expect("loaded text ocr present");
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

    drop(guard);
    state.schedule_idle_unload(current_gen);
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

    #[test]
    fn sort_boxes_reading_order_handles_mixed_heights_and_dense_pages() {
        let mut mixed = vec![
            PixelBox { x0: 80, y0: 12, x1: 120, y1: 28, score: 0.9 },
            PixelBox { x0: 10, y0: 10, x1: 50, y1: 30, score: 0.9 },
            PixelBox { x0: 45, y0: 14, x1: 70, y1: 26, score: 0.9 },
            PixelBox { x0: 15, y0: 60, x1: 60, y1: 78, score: 0.9 },
        ];
        sort_boxes_reading_order(&mut mixed);
        let xs: Vec<usize> = mixed.iter().map(|b| b.x0).collect();
        assert_eq!(xs, vec![10, 45, 80, 15]);

        let mut dense = Vec::with_capacity(500);
        for row in (0..50).rev() {
            for col in (0..10).rev() {
                dense.push(PixelBox {
                    x0: col * 80 + 5,
                    y0: row * 24,
                    x1: col * 80 + 60,
                    y1: row * 24 + 14,
                    score: 0.9,
                });
            }
        }
        sort_boxes_reading_order(&mut dense);
        assert_eq!(dense.len(), 500);
        assert_eq!((dense[0].y0, dense[0].x0), (0, 5));
        assert_eq!((dense[9].y0, dense[9].x0), (0, 725));
        assert_eq!((dense[499].y0, dense[499].x0), (49 * 24, 725));
    }

    #[test]
    fn normalize_book_illumination_and_area_downscale_preserve_thin_strokes() {
        // Synthetic shadowed page: bright left (240), shadowed right (110) with dark strokes on both halves
        let (w, h) = (96usize, 64usize);
        let mut rgb = vec![0u8; w * h * 3];
        for y in 0..h {
            for x in 0..w {
                let bg = if x < w / 2 { 240u8 } else { 110u8 };
                let is_ink = (x == 16 || x == 76) && (12..52).contains(&y);
                let val = if is_ink {
                    if x < w / 2 { 40u8 } else { 20u8 }
                } else {
                    bg
                };
                let i = (y * w + x) * 3;
                rgb[i] = val;
                rgb[i + 1] = val;
                rgb[i + 2] = val;
            }
        }
        normalize_book_illumination(&mut rgb, w, h);
        let right_bg = rgb[(32 * w + 64) * 3];
        let right_ink = rgb[(32 * w + 76) * 3];
        assert!(right_bg > 180, "expected shadowed background lifted, got {}", right_bg);
        assert!(right_ink + 80 < right_bg, "expected crisp contrast between ink and bg");

        // Downscaling a 1-px vertical black line by 4x with area average must not drop the stroke
        let (sw, sh) = (64usize, 64usize);
        let mut line = vec![255u8; sw * sh * 3];
        for y in 0..sh {
            let p = (y * sw + 18) * 3;
            line[p] = 0;
            line[p + 1] = 0;
            line[p + 2] = 0;
        }
        let down = resize_rgb_bilinear(&line, sw, sh, 16, 16);
        let col_idx = (8 * 16 + 4) * 3;
        assert!(down[col_idx] < 240, "expected area-average downscale to preserve thin stroke");
    }
}
