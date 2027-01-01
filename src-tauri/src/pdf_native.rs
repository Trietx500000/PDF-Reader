use serde::{Deserialize, Serialize};

#[cfg(feature = "pdfium")]
use crate::pdf_store::resolve_pdf_source_path;
#[cfg(feature = "pdfium")]
use crate::validate_doc_hash;
#[cfg(feature = "pdfium")]
use tauri::Manager;
use tauri::AppHandle;

/// Native PDF bitmap renderer abstraction with `pdfium-render` enabled under `--features pdfium`.
#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageUriRequest {
    pub doc_hash: String,
    pub page_num: usize,
}

#[cfg(test)]
pub fn parse_pdfpage_uri(uri_path: &str) -> Option<PageUriRequest> {
    let segments: Vec<&str> = uri_path.trim_matches('/').split('/').collect();
    if segments.len() == 4 && segments[0] == "doc" && segments[2] == "page" {
        let doc_hash = segments[1];
        if doc_hash.is_empty()
            || doc_hash.len() > 128
            || !doc_hash
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return None;
        }
        let page_num = segments[3].parse::<usize>().ok()?;
        if page_num == 0 {
            return None;
        }
        return Some(PageUriRequest {
            doc_hash: doc_hash.to_string(),
            page_num,
        });
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDocInfo {
    pub num_pages: usize,
    pub page_aspects: Vec<f32>,
    pub first_page_width_pt: f64,
    pub first_page_height_pt: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePageMeta {
    pub page_number: usize,
    pub width_pt: f64,
    pub height_pt: f64,
    pub aspect_ratio: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(not(feature = "pdfium"), allow(dead_code))]
#[serde(rename_all = "camelCase")]
pub struct NativeClipRect {
    pub left_px: i32,
    pub top_px: i32,
    pub width_px: i32,
    pub height_px: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(not(feature = "pdfium"), allow(dead_code))]
#[serde(rename_all = "camelCase")]
pub struct NativeOpticalPaint {
    pub filter: Option<String>,
    pub tint_overlay: Option<String>,
    pub tint_blend: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeTextSpan {
    pub str: String,
    pub x_pct: f64,
    pub y_pct: f64,
    pub width_pct: f64,
    pub height_pct: f64,
    pub font_size_pct: f64,
    pub angle_deg: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeOutlineEntry {
    pub title: String,
    pub page_number: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeExtractedPageText {
    pub page_num: usize,
    pub body: String,
}

/// Applies CSS Filter Effects Level 1 color functions (`invert`, `hue-rotate`,
/// `grayscale`, `sepia`, `contrast`, `brightness`) plus an optional RGBA tint
/// overlay directly in-place on tightly packed RGBA bytes so Chromium skips
/// allocating offscreen GPU filter render targets.
pub fn apply_optical_filter_rgba_in_place(rgba: &mut [u8], opt: &NativeOpticalPaint) {
    let filter_str = opt.filter.as_deref().unwrap_or("").trim();
    let has_filter = !filter_str.is_empty() && filter_str != "none";
    let tint = opt.tint_overlay.as_deref().and_then(parse_rgba_color);
    let tint_multiply = opt.tint_blend.as_deref() != Some("normal");

    if !has_filter && tint.is_none() {
        return;
    }

    // Compose affine transform: out = M * in + b (in 0..255 channel units)
    let mut m: [f32; 9] = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
    let mut b: [f32; 3] = [0.0, 0.0, 0.0];
    let mut changed = false;

    let mul_affine = |m: &mut [f32; 9], b: &mut [f32; 3], n: [f32; 9], nb: [f32; 3]| {
        let om = *m;
        let ob = *b;
        for r in 0..3 {
            for c in 0..3 {
                m[r * 3 + c] =
                    n[r * 3] * om[c] + n[r * 3 + 1] * om[3 + c] + n[r * 3 + 2] * om[6 + c];
            }
            b[r] = n[r * 3] * ob[0] + n[r * 3 + 1] * ob[1] + n[r * 3 + 2] * ob[2] + nb[r];
        }
    };

    if has_filter {
        for raw_fn in filter_str.split(')') {
            let Some((name, val_str)) = raw_fn.trim().split_once('(') else {
                continue;
            };
            let name = name.trim();
            let num_str = val_str.trim().trim_end_matches("deg").trim();
            let Ok(v) = num_str.parse::<f32>() else {
                continue;
            };
            match name {
                "invert" => {
                    let a = v.clamp(0.0, 1.0);
                    if a > 0.0 {
                        let k = 1.0 - 2.0 * a;
                        mul_affine(&mut m, &mut b, [k, 0.0, 0.0, 0.0, k, 0.0, 0.0, 0.0, k], [255.0 * a; 3]);
                        changed = true;
                    }
                }
                "brightness" => {
                    let k = v.max(0.0);
                    if (k - 1.0).abs() > 0.0005 {
                        mul_affine(&mut m, &mut b, [k, 0.0, 0.0, 0.0, k, 0.0, 0.0, 0.0, k], [0.0; 3]);
                        changed = true;
                    }
                }
                "contrast" => {
                    let k = v.max(0.0);
                    if (k - 1.0).abs() > 0.0005 {
                        let off = 127.5 * (1.0 - k);
                        mul_affine(&mut m, &mut b, [k, 0.0, 0.0, 0.0, k, 0.0, 0.0, 0.0, k], [off; 3]);
                        changed = true;
                    }
                }
                "grayscale" => {
                    let a = v.clamp(0.0, 1.0);
                    if a > 0.0 {
                        let ia = 1.0 - a;
                        mul_affine(
                            &mut m,
                            &mut b,
                            [
                                0.2126 + 0.7874 * ia,
                                0.7152 - 0.7152 * ia,
                                0.0722 - 0.0722 * ia,
                                0.2126 - 0.2126 * ia,
                                0.7152 + 0.2848 * ia,
                                0.0722 - 0.0722 * ia,
                                0.2126 - 0.2126 * ia,
                                0.7152 - 0.7152 * ia,
                                0.0722 + 0.9278 * ia,
                            ],
                            [0.0; 3],
                        );
                        changed = true;
                    }
                }
                "sepia" => {
                    let a = v.clamp(0.0, 1.0);
                    if a > 0.0 {
                        let ia = 1.0 - a;
                        mul_affine(
                            &mut m,
                            &mut b,
                            [
                                0.393 + 0.607 * ia,
                                0.769 - 0.769 * ia,
                                0.189 - 0.189 * ia,
                                0.349 - 0.349 * ia,
                                0.686 + 0.314 * ia,
                                0.168 - 0.168 * ia,
                                0.272 - 0.272 * ia,
                                0.534 - 0.534 * ia,
                                0.131 + 0.869 * ia,
                            ],
                            [0.0; 3],
                        );
                        changed = true;
                    }
                }
                "hue-rotate" => {
                    let rad = v.to_radians();
                    if rad.abs() > 0.0005 {
                        let c = rad.cos();
                        let s = rad.sin();
                        mul_affine(
                            &mut m,
                            &mut b,
                            [
                                0.213 + 0.787 * c - 0.213 * s,
                                0.715 - 0.715 * c - 0.715 * s,
                                0.072 - 0.072 * c + 0.928 * s,
                                0.213 - 0.213 * c + 0.143 * s,
                                0.715 + 0.285 * c + 0.140 * s,
                                0.072 - 0.072 * c - 0.283 * s,
                                0.213 - 0.213 * c - 0.787 * s,
                                0.715 - 0.715 * c + 0.715 * s,
                                0.072 + 0.928 * c + 0.072 * s,
                            ],
                            [0.0; 3],
                        );
                        changed = true;
                    }
                }
                _ => {}
            }
        }
    }

    if !changed && tint.is_none() {
        return;
    }

    // Fixed-point Q12 coefficients for fast SIMD / integer math
    let params = crate::simd_pixels::Q12OpticalParams {
        has_matrix: changed,
        m: [
            (m[0] * 4096.0).round() as i32,
            (m[1] * 4096.0).round() as i32,
            (m[2] * 4096.0).round() as i32,
            (m[3] * 4096.0).round() as i32,
            (m[4] * 4096.0).round() as i32,
            (m[5] * 4096.0).round() as i32,
            (m[6] * 4096.0).round() as i32,
            (m[7] * 4096.0).round() as i32,
            (m[8] * 4096.0).round() as i32,
        ],
        b: [
            (b[0] * 4096.0).round() as i32,
            (b[1] * 4096.0).round() as i32,
            (b[2] * 4096.0).round() as i32,
        ],
        tint: tint.map(|(tr, tg, tb, ta)| {
            let a_q = (ta.clamp(0.0, 1.0) * 4096.0).round() as i32;
            (tr as i32, tg as i32, tb as i32, a_q, 4096 - a_q, tint_multiply)
        }),
    };
    crate::simd_pixels::apply_optical_matrix_and_tint_rgba(rgba, &params);
}

fn parse_rgba_color(s: &str) -> Option<(u8, u8, u8, f32)> {
    let inner = s
        .trim()
        .strip_prefix("rgba(")
        .or_else(|| s.trim().strip_prefix("rgb("))?
        .strip_suffix(')')?;
    let mut parts = inner.split(',').map(str::trim);
    let r = parts.next()?.parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
    let g = parts.next()?.parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
    let b = parts.next()?.parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
    let a = match parts.next() {
        Some(v) => v.parse::<f32>().ok()?.clamp(0.0, 1.0),
        None => 1.0,
    };
    if a <= 0.0005 {
        return None;
    }
    Some((r, g, b, a))
}

/// Builds a 54-byte top-down 32-bit BI_RGB BMP header + pixel payload (BGRA layout)
/// so WebView2/Chromium decodes it off-main-thread via `createImageBitmap(blob)`.
#[cfg(test)]
pub fn encode_bgra_bmp(width: usize, height: usize, raw_bgra: &[u8], stride: usize) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("Invalid zero-sized BMP dimensions".to_string());
    }
    let row_bytes = width
        .checked_mul(4)
        .ok_or_else(|| "BMP row bytes overflow".to_string())?;
    let pixel_bytes = row_bytes
        .checked_mul(height)
        .ok_or_else(|| "BMP pixel bytes overflow".to_string())?;
    let file_size = 54usize
        .checked_add(pixel_bytes)
        .ok_or_else(|| "BMP file size overflow".to_string())?;
    if stride < row_bytes || raw_bgra.len() < stride.saturating_mul(height.saturating_sub(1)).saturating_add(row_bytes) {
        return Err("Raw BGRA buffer shorter than expected dimensions".to_string());
    }
    if width > i32::MAX as usize || height > i32::MAX as usize || file_size > u32::MAX as usize {
        return Err("BMP dimensions exceed 32-bit header range".to_string());
    }

    let mut out = Vec::with_capacity(file_size);
    // BITMAPFILEHEADER (14 bytes)
    out.extend_from_slice(b"BM");
    out.extend_from_slice(&(file_size as u32).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&54u32.to_le_bytes());
    // BITMAPINFOHEADER (40 bytes), negative height => top-down scanlines
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&(width as i32).to_le_bytes());
    out.extend_from_slice(&(-(height as i32)).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // planes
    out.extend_from_slice(&32u16.to_le_bytes()); // bit count (BGRA / BGRx)
    out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB (uncompressed)
    out.extend_from_slice(&(pixel_bytes as u32).to_le_bytes());
    out.extend_from_slice(&2835i32.to_le_bytes()); // ~72 DPI X
    out.extend_from_slice(&2835i32.to_le_bytes()); // ~72 DPI Y
    out.extend_from_slice(&0u32.to_le_bytes()); // clrUsed
    out.extend_from_slice(&0u32.to_le_bytes()); // clrImportant

    if stride == row_bytes {
        out.extend_from_slice(&raw_bgra[..pixel_bytes]);
    } else {
        for y in 0..height {
            let start = y * stride;
            out.extend_from_slice(&raw_bgra[start..start + row_bytes]);
        }
    }
    Ok(out)
}

/// Pure decision helper verifying whether an in-process PDFium fallback call may proceed
/// when `safe_mode` isolation is required.
#[cfg(any(feature = "pdfium", test))]
pub(crate) fn check_safe_mode_allowed(
    enforced: bool,
    safe_mode_hint: bool,
    already_blocked: bool,
) -> bool {
    if !enforced {
        return true;
    }
    !safe_mode_hint && !already_blocked
}

#[cfg(feature = "pdfium")]
pub mod worker {
    use super::{
        apply_optical_filter_rgba_in_place, NativeClipRect, NativeDocInfo,
        NativeExtractedPageText, NativeOpticalPaint, NativeOutlineEntry, NativePageMeta,
        NativeTextSpan,
    };
    use crate::pdf_sandbox::PdfSandboxStatus;
    use pdfium_render::prelude::*;
    use sha2::{Digest, Sha256};
    use std::collections::{HashMap, HashSet, VecDeque};
    use std::fs::File;
    use std::io::Read;
    use std::path::{Path, PathBuf};
    use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
    use std::thread;

    #[cfg(target_os = "windows")]
    const PDFIUM_LIB_NAME: &str = "pdfium.dll";
    #[cfg(target_os = "macos")]
    const PDFIUM_LIB_NAME: &str = "libpdfium.dylib";
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    const PDFIUM_LIB_NAME: &str = "libpdfium.so";

    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    const PINNED_PDFIUM_SHA256: Option<&str> =
        Some("b9324fe77556753e24443b8ff1d03b39a3aa01ccd6e56e7debb82922438e8965");
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    const PINNED_PDFIUM_SHA256: Option<&str> =
        Some("2132a56ef078b6f27ba38849ac7ea13cac80f808e9f054dc5a8450075397a393");
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
    )))]
    const PINNED_PDFIUM_SHA256: Option<&str> = None;

    const MAX_RENDER_SIDE_PX: i32 = 4096;
    const MAX_RENDER_PIXELS: i64 = 4_000_000;
    const MIN_OVERRIDE_PIXELS: i64 = 16_384;
    const MAX_EXPORT_RENDER_PIXELS: i64 = 16_000_000;
    const MAX_TEXT_SPANS_PER_PAGE: usize = 5_000;
    const MAX_OUTLINE_ITEMS: usize = 1_000;
    const MAX_PAGE_TEXT_BYTES: usize = 100_000;

    fn truncate_utf8_boundary(s: &str, max_bytes: usize) -> String {
        if s.len() <= max_bytes {
            return s.to_string();
        }
        let mut end = max_bytes;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        s[..end].to_string()
    }

    fn collapse_whitespace(raw: &str, max_bytes: usize) -> String {
        let mut out = String::with_capacity(raw.len().min(max_bytes));
        let mut in_ws = true; // trim leading
        for ch in raw.chars() {
            if ch.is_whitespace() || ch == '\0' {
                in_ws = true;
            } else {
                if in_ws && !out.is_empty() {
                    if out.len() + 1 > max_bytes {
                        break;
                    }
                    out.push(' ');
                }
                let ch_len = ch.len_utf8();
                if out.len() + ch_len > max_bytes {
                    break;
                }
                out.push(ch);
                in_ws = false;
            }
        }
        truncate_utf8_boundary(&out, max_bytes)
    }

    pub fn extract_text_spans(page: &PdfPage<'_>, rotation_deg: i32) -> Vec<NativeTextSpan> {
        let rot = match rotation_deg.rem_euclid(360) {
            90 => PdfPageRenderRotation::Degrees90,
            180 => PdfPageRenderRotation::Degrees180,
            270 => PdfPageRenderRotation::Degrees270,
            _ => PdfPageRenderRotation::None,
        };
        let rotated_axes = matches!(
            rot,
            PdfPageRenderRotation::Degrees90 | PdfPageRenderRotation::Degrees270
        );
        let base_w = if rotated_axes {
            f64::from(page.height().value)
        } else {
            f64::from(page.width().value)
        }
        .max(1.0);
        let base_h = if rotated_axes {
            f64::from(page.width().value)
        } else {
            f64::from(page.height().value)
        }
        .max(1.0);

        let vp_w = (base_w * 100.0).round().clamp(1000.0, 1_000_000.0) as i32;
        let vp_h = (base_h * 100.0).round().clamp(1000.0, 1_000_000.0) as i32;
        let coord_cfg = PdfRenderConfig::new()
            .set_fixed_size(vp_w, vp_h)
            .rotate(rot, true);

        let pt_to_px = |x_pt: f32, y_pt: f32| -> Option<(f64, f64)> {
            let (dx, dy) = page
                .points_to_pixels(PdfPoints::new(x_pt), PdfPoints::new(y_pt), &coord_cfg)
                .ok()?;
            Some((f64::from(dx) * (base_w / f64::from(vp_w)), f64::from(dy) * (base_h / f64::from(vp_h))))
        };

        // Recover exact affine page-pt -> rotated viewport-pt matrix (handles CropBox, MediaBox & /Rotate)
        let (Some(p0), Some(px), Some(py)) = (
            pt_to_px(0.0, 0.0),
            pt_to_px(1000.0, 0.0),
            pt_to_px(0.0, 1000.0),
        ) else {
            return Vec::new();
        };
        let ax = (px.0 - p0.0) / 1000.0;
        let bx = (py.0 - p0.0) / 1000.0;
        let tx = p0.0;
        let ay = (px.1 - p0.1) / 1000.0;
        let by = (py.1 - p0.1) / 1000.0;
        let ty = p0.1;

        let map_pt = |x_pt: f32, y_pt: f32| -> (f64, f64) {
            let x = f64::from(x_pt);
            let y = f64::from(y_pt);
            (ax * x + bx * y + tx, ay * x + by * y + ty)
        };

        let Ok(text_page) = page.text() else {
            return Vec::new();
        };
        let chars = text_page.chars();

        struct RunAccum {
            text: String,
            min_x: f64,
            min_y: f64,
            max_x: f64,
            max_y: f64,
            last_end_along: f64,
            last_cross: f64,
            font_size: f64,
            angle_deg: f64,
            pending_space: bool,
        }

        let flush = |out: &mut Vec<NativeTextSpan>, run: Option<RunAccum>| {
            if let Some(r) = run {
                let trimmed = r.text.trim();
                if !trimmed.is_empty() && out.len() < MAX_TEXT_SPANS_PER_PAGE {
                    let w = (r.max_x - r.min_x).max(0.5);
                    let h = (r.max_y - r.min_y).max(r.font_size.max(1.0));
                    let angle = if r.angle_deg.abs() < 0.5 {
                        0.0
                    } else {
                        r.angle_deg
                    };
                    out.push(NativeTextSpan {
                        str: trimmed.to_string(),
                        x_pct: (r.min_x / base_w) * 100.0,
                        y_pct: (r.min_y / base_h) * 100.0,
                        width_pct: ((w / base_w) * 100.0).max(0.5),
                        height_pct: ((h / base_h) * 100.0).max(0.8),
                        font_size_pct: (r.font_size.max(1.0) / base_h) * 100.0,
                        angle_deg: angle,
                    });
                }
            }
        };

        let mut spans: Vec<NativeTextSpan> = Vec::new();
        let mut cur: Option<RunAccum> = None;

        for ch in chars.iter() {
            let Some(u) = ch.unicode_char() else {
                continue;
            };
            if u == '\r' || u == '\n' {
                flush(&mut spans, cur.take());
                if spans.len() >= MAX_TEXT_SPANS_PER_PAGE {
                    break;
                }
                continue;
            }
            if u == '\0' || u == '\u{FFFE}' || u == '\u{FFFF}' {
                continue;
            }
            if u.is_whitespace() {
                if let Some(r) = cur.as_mut() {
                    r.pending_space = true;
                }
                continue;
            }
            if let Ok(true) = ch.is_generated() {
                if u == ' ' {
                    if let Some(r) = cur.as_mut() {
                        r.pending_space = true;
                    }
                    continue;
                }
            }

            let Ok(rect) = ch.loose_bounds().or_else(|_| ch.tight_bounds()) else {
                continue;
            };
            let c1 = map_pt(rect.left().value, rect.bottom().value);
            let c2 = map_pt(rect.right().value, rect.bottom().value);
            let c3 = map_pt(rect.left().value, rect.top().value);
            let c4 = map_pt(rect.right().value, rect.top().value);
            let min_x = c1.0.min(c2.0).min(c3.0).min(c4.0);
            let max_x = c1.0.max(c2.0).max(c3.0).max(c4.0);
            let min_y = c1.1.min(c2.1).min(c3.1).min(c4.1);
            let max_y = c1.1.max(c2.1).max(c3.1).max(c4.1);
            let font_size = f64::from(ch.scaled_font_size().value).abs().max(1.0);

            // Compute exact screen-space baseline angle from PDFium glyph angle
            let rad_user = f64::from(ch.angle_radians().unwrap_or(0.0));
            let vx = ax * rad_user.cos() + bx * rad_user.sin();
            let vy = ay * rad_user.cos() + by * rad_user.sin();
            let mut angle_deg = vy.atan2(vx).to_degrees();
            if angle_deg <= -180.0 {
                angle_deg += 360.0;
            } else if angle_deg > 180.0 {
                angle_deg -= 360.0;
            }
            let cos_a = angle_deg.to_radians().cos();
            let sin_a = angle_deg.to_radians().sin();

            let cx = 0.5 * (min_x + max_x);
            let cy = 0.5 * (min_y + max_y);
            let start_along = min_x * cos_a + min_y * sin_a;
            let end_along = max_x * cos_a + max_y * sin_a;
            let char_along_start = start_along.min(end_along);
            let char_along_end = start_along.max(end_along);
            let cross = -cx * sin_a + cy * cos_a;

            let can_merge = if let Some(r) = cur.as_ref() {
                let mut d_ang = (angle_deg - r.angle_deg).abs();
                if d_ang > 180.0 {
                    d_ang = 360.0 - d_ang;
                }
                let gap = char_along_start - r.last_end_along;
                let cross_delta = (cross - r.last_cross).abs();
                let size_ratio = font_size.max(r.font_size) / font_size.min(r.font_size).max(1.0);
                d_ang <= 2.5
                    && size_ratio <= 1.25
                    && cross_delta <= 0.48 * r.font_size
                    && gap >= -0.35 * r.font_size
                    && gap <= 1.6 * r.font_size
            } else {
                false
            };

            if can_merge {
                if let Some(r) = cur.as_mut() {
                    let gap = char_along_start - r.last_end_along;
                    if (r.pending_space || gap > 0.18 * r.font_size) && !r.text.ends_with(' ') {
                        r.text.push(' ');
                    }
                    r.text.push(u);
                    r.min_x = r.min_x.min(min_x);
                    r.min_y = r.min_y.min(min_y);
                    r.max_x = r.max_x.max(max_x);
                    r.max_y = r.max_y.max(max_y);
                    r.last_end_along = r.last_end_along.max(char_along_end);
                    r.pending_space = false;
                }
            } else {
                flush(&mut spans, cur.take());
                if spans.len() >= MAX_TEXT_SPANS_PER_PAGE {
                    break;
                }
                let mut s = String::with_capacity(16);
                s.push(u);
                cur = Some(RunAccum {
                    text: s,
                    min_x,
                    min_y,
                    max_x,
                    max_y,
                    last_end_along: char_along_end,
                    last_cross: cross,
                    font_size,
                    angle_deg,
                    pending_space: false,
                });
            }
        }
        flush(&mut spans, cur.take());
        spans
    }

    pub fn extract_outline(doc: &PdfDocument<'_>) -> Vec<NativeOutlineEntry> {
        let mut out = Vec::new();
        let Some(root) = doc.bookmarks().root() else {
            return out;
        };
        let mut stack = vec![root];
        let mut visited: usize = 0;
        let visit_cap = MAX_OUTLINE_ITEMS.saturating_mul(4);

        while let Some(bm) = stack.pop() {
            visited += 1;
            if out.len() >= MAX_OUTLINE_ITEMS || visited > visit_cap {
                break;
            }
            let title = bm
                .title()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| "Untitled Section".to_string());
            let page_idx = bm
                .destination()
                .and_then(|d| d.page_index().ok())
                .or_else(|| {
                    bm.action().and_then(|a| {
                        a.as_local_destination_action()?
                            .destination()
                            .ok()?
                            .page_index()
                            .ok()
                    })
                });
            let page_number = page_idx
                .and_then(|idx| usize::try_from(idx).ok())
                .map(|idx| idx + 1)
                .unwrap_or(1)
                .max(1);
            out.push(NativeOutlineEntry { title, page_number });

            // Push sibling first so first_child is popped next (pre-order traversal)
            if let Some(sib) = bm.next_sibling() {
                stack.push(sib);
            }
            if let Some(child) = bm.first_child() {
                stack.push(child);
            }
        }
        out
    }

    pub fn extract_page_text_body(page: &PdfPage<'_>) -> String {
        match page.text() {
            Ok(tp) => collapse_whitespace(&tp.all(), MAX_PAGE_TEXT_BYTES),
            Err(_) => String::new(),
        }
    }

    pub(crate) fn verify_pdfium_path_sha256(path: &Path) -> Result<(), String> {
        if let Some(expected) = PINNED_PDFIUM_SHA256 {
            let actual = file_sha256_hex(path)?;
            if !actual.eq_ignore_ascii_case(expected) {
                return Err(format!(
                    "SHA-256 verification failed for {} (expected {}, got {})",
                    path.display(),
                    expected,
                    actual
                ));
            }
        }
        Ok(())
    }

    pub(crate) fn get_or_init_pdfium(lib_path: &Path) -> Result<&'static Pdfium, String> {
        static SHARED_PDFIUM: OnceLock<Result<&'static Pdfium, String>> = OnceLock::new();
        SHARED_PDFIUM
            .get_or_init(|| create_pdfium_instance(lib_path).map(|p| &*Box::leak(Box::new(p))))
            .as_ref()
            .copied()
            .map_err(|e| e.clone())
    }

    pub(crate) fn create_pdfium_instance(lib_path: &Path) -> Result<Pdfium, String> {
        let bindings = Pdfium::bind_to_library(lib_path)
            .map_err(|e| format!("PDFium bind failed: {:?}", e))?;
        let lib_cfg = PdfiumLibraryConfig::new().set_renderer_skia();
        #[cfg(not(target_os = "android"))]
        let lib_cfg = lib_cfg.set_platform_default_user_font_paths();
        #[cfg(target_os = "android")]
        let lib_cfg = lib_cfg
            .set_user_font_paths(&["/system/fonts/"])
            .unwrap_or_else(|_| PdfiumLibraryConfig::new().set_renderer_skia());
        Ok(Pdfium::new_with_config(bindings, lib_cfg))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_page_rgba_into_frame(
        doc: &PdfDocument<'_>,
        page_num: usize,
        target_width_px: i32,
        rotation_deg: i32,
        clip: Option<NativeClipRect>,
        optical: Option<NativeOpticalPaint>,
        max_pixels: Option<i64>,
        safe_mode: bool,
    ) -> Result<Vec<u8>, String> {
        let idx = page_num
            .checked_sub(1)
            .and_then(|v| i32::try_from(v).ok())
            .ok_or_else(|| "Invalid page number".to_string())?;
        let page = doc
            .pages()
            .get(idx)
            .map_err(|e| format!("Page load failed: {:?}", e))?;

        let rot = match rotation_deg.rem_euclid(360) {
            90 => PdfPageRenderRotation::Degrees90,
            180 => PdfPageRenderRotation::Degrees180,
            270 => PdfPageRenderRotation::Degrees270,
            _ => PdfPageRenderRotation::None,
        };
        let rotated_axes = matches!(
            rot,
            PdfPageRenderRotation::Degrees90 | PdfPageRenderRotation::Degrees270
        );
        let base_w = if rotated_axes {
            f64::from(page.height().value)
        } else {
            f64::from(page.width().value)
        }
        .max(1.0);
        let base_h = if rotated_axes {
            f64::from(page.width().value)
        } else {
            f64::from(page.height().value)
        }
        .max(1.0);

        let effective_max_pixels = max_pixels
            .map(|v| v.clamp(MIN_OVERRIDE_PIXELS, MAX_EXPORT_RENDER_PIXELS))
            .unwrap_or(MAX_RENDER_PIXELS);
        let max_full_side = if clip.is_some() {
            16_384
        } else if effective_max_pixels > MAX_RENDER_PIXELS {
            8_192
        } else {
            MAX_RENDER_SIDE_PX
        };
        let safe_w = target_width_px.clamp(16, max_full_side);
        let mut full_w = safe_w;
        let mut full_h = ((safe_w as f64) * (base_h / base_w)).round() as i32;
        full_h = full_h.clamp(16, 16_384);

        let (out_w, out_h, origin_xy) = if let Some(c) = clip {
            let left = c.left_px.clamp(0, full_w.saturating_sub(1));
            let top = c.top_px.clamp(0, full_h.saturating_sub(1));
            let cw = c.width_px.clamp(1, full_w - left);
            let ch = c.height_px.clamp(1, full_h - top);
            let pixels = (cw as i64) * (ch as i64);
            if pixels > effective_max_pixels {
                return Err("Tile exceeds pixel safety cap".to_string());
            }
            (cw, ch, Some((-left, -top)))
        } else {
            let pixels = (full_w as i64) * (full_h as i64);
            if pixels > effective_max_pixels {
                let scale = (effective_max_pixels as f64 / pixels as f64).sqrt();
                full_w = ((full_w as f64) * scale).floor().max(16.0) as i32;
                full_h = ((full_h as f64) * scale).floor().max(16.0) as i32;
            }
            (full_w, full_h, None)
        };

        let mut config = PdfRenderConfig::new()
            .set_fixed_size(full_w, full_h)
            .rotate(rot, true)
            .clear_before_rendering(false)
            .set_reverse_byte_order(true)
            .render_annotations(!safe_mode)
            .render_form_data(!safe_mode || origin_xy.is_some());
        if let Some((ox, oy)) = origin_xy {
            // Do NOT call .clip() here: in pdfium-render, .clip() forces
            // FPDF_RenderPageBitmapWithMatrix which ignores start_x/start_y
            // set by .set_origin().
            config = config.set_origin(ox, oy);
        }

        // Single allocation: 8-byte [width_u32_le, height_u32_le] header + RGBA pixels
        let pixel_bytes = (out_w as usize) * (out_h as usize) * 4;
        let mut frame = vec![255u8; 8 + pixel_bytes];
        frame[0..4].copy_from_slice(&(out_w as u32).to_le_bytes());
        frame[4..8].copy_from_slice(&(out_h as u32).to_le_bytes());
        let mut bitmap = PdfBitmap::from_bytes(
            out_w,
            out_h,
            PdfBitmapFormat::BGRA,
            &mut frame[8..],
        )
        .map_err(|e| format!("PDFium bitmap alloc failed: {:?}", e))?;
        page.render_into_bitmap_with_config(&mut bitmap, &config)
            .map_err(|e| format!("PDFium render failed: {:?}", e))?;
        drop(bitmap);
        if let Some(opt) = optical.as_ref() {
            apply_optical_filter_rgba_in_place(&mut frame[8..], opt);
        }
        Ok(frame)
    }

    fn file_sha256_hex(path: &Path) -> Result<String, String> {
        let mut f = File::open(path).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 65_536];
        loop {
            let n = f.read(&mut buf).map_err(|e| e.to_string())?;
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

    pub fn resolve_verified_pdfium_path(resource_dir: Option<PathBuf>) -> Result<PathBuf, String> {
        #[cfg(target_os = "android")]
        {
            let _ = resource_dir;
            // APK-bundled jniLibs/arm64-v8a/libpdfium.so is verified by APK signature
            // and opened via Android's dynamic linker by bare soname.
            return Ok(PathBuf::from(PDFIUM_LIB_NAME));
        }

        #[cfg(not(target_os = "android"))]
        {
            let mut candidates: Vec<PathBuf> = Vec::new();
            if let Some(dir) = resource_dir {
                candidates.push(dir.join("resources").join(PDFIUM_LIB_NAME));
                candidates.push(dir.join(PDFIUM_LIB_NAME));
            }
            if let Ok(exe) = std::env::current_exe() {
                if let Some(exe_dir) = exe.parent() {
                    candidates.push(exe_dir.join("resources").join(PDFIUM_LIB_NAME));
                    candidates.push(exe_dir.join(PDFIUM_LIB_NAME));
                    #[cfg(target_os = "macos")]
                    if let Some(contents_dir) = exe_dir.parent() {
                        candidates.push(contents_dir.join("Frameworks").join(PDFIUM_LIB_NAME));
                        candidates.push(
                            contents_dir
                                .join("Resources")
                                .join("resources")
                                .join(PDFIUM_LIB_NAME),
                        );
                        candidates.push(contents_dir.join("Resources").join(PDFIUM_LIB_NAME));
                    }
                }
            }
            // Development tree fallback (never PATH)
            candidates.push(
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("resources")
                    .join(PDFIUM_LIB_NAME),
            );

            let Some(found) = candidates.into_iter().find(|p| p.is_file()) else {
                return Err(format!("Bundled {} not found", PDFIUM_LIB_NAME));
            };

            if let Some(expected) = PINNED_PDFIUM_SHA256 {
                let actual = file_sha256_hex(&found)?;
                if !actual.eq_ignore_ascii_case(expected) {
                    return Err(format!(
                        "SHA-256 verification failed for {} (expected {}, got {})",
                        found.display(),
                        expected,
                        actual
                    ));
                }
            }
            Ok(found)
        }
    }

    enum JobPayload {
        DocInfo {
            doc_hash: String,
            path: PathBuf,
            safe_mode: bool,
            reply: mpsc::Sender<Result<NativeDocInfo, String>>,
        },
        PageMeta {
            doc_hash: String,
            path: PathBuf,
            page_num: usize,
            reply: mpsc::Sender<Result<NativePageMeta, String>>,
        },
        RenderRgba {
            doc_hash: String,
            path: PathBuf,
            page_num: usize,
            target_width_px: i32,
            rotation_deg: i32,
            clip: Option<NativeClipRect>,
            optical: Option<NativeOpticalPaint>,
            max_pixels: Option<i64>,
            safe_mode: bool,
            slot_key: String,
            reply: mpsc::Sender<Result<Vec<u8>, String>>,
        },
        TextSpans {
            doc_hash: String,
            path: PathBuf,
            page_num: usize,
            rotation_deg: i32,
            reply: mpsc::Sender<Result<Vec<NativeTextSpan>, String>>,
        },
        Outline {
            doc_hash: String,
            path: PathBuf,
            reply: mpsc::Sender<Result<Vec<NativeOutlineEntry>, String>>,
        },
        ExtractPageText {
            doc_hash: String,
            page_num: usize,
            reply: mpsc::Sender<Option<NativeExtractedPageText>>,
        },
        Evict {
            doc_hash: String,
        },
        Prune {
            keep_hashes: Vec<String>,
            max_keep: usize,
        },
    }

    impl JobPayload {
        fn target_doc_hash(&self) -> Option<&str> {
            match self {
                JobPayload::DocInfo { doc_hash, .. }
                | JobPayload::PageMeta { doc_hash, .. }
                | JobPayload::RenderRgba { doc_hash, .. }
                | JobPayload::TextSpans { doc_hash, .. }
                | JobPayload::Outline { doc_hash, .. }
                | JobPayload::ExtractPageText { doc_hash, .. } => Some(doc_hash.as_str()),
                JobPayload::Evict { .. } | JobPayload::Prune { .. } => None,
            }
        }
    }

    struct QueueState {
        // Lane 0: housekeeping evict/prune (always drained first)
        control: VecDeque<JobPayload>,
        // Lane 1: foreground render/meta/open; stale RenderRgba replaced and prioritized LIFO
        high: VecDeque<JobPayload>,
        // Lane 1.5: text layer & outline (never blocks visible renders; stale TextSpans coalesced)
        text: VecDeque<JobPayload>,
        // Lane 2: cooperative background FTS text extraction (yields per page to all above lanes)
        low: VecDeque<JobPayload>,
    }

    pub struct RenderRgbaRequest {
        pub doc_hash: String,
        pub path: PathBuf,
        pub page_num: usize,
        pub target_width_px: i32,
        pub rotation_deg: i32,
        pub clip: Option<NativeClipRect>,
        pub optical: Option<NativeOpticalPaint>,
        pub max_pixels: Option<i64>,
        pub safe_mode: bool,
    }

    pub struct PdfiumWorker {
        queue: Arc<(Mutex<QueueState>, Condvar)>,
        sandbox_status: PdfSandboxStatus,
    }

    impl PdfiumWorker {
        pub fn sandbox_status(&self) -> PdfSandboxStatus {
            self.sandbox_status.clone()
        }

        fn start(lib_path: PathBuf) -> Result<Self, String> {
            let queue = Arc::new((
                Mutex::new(QueueState {
                    control: VecDeque::new(),
                    high: VecDeque::new(),
                    text: VecDeque::new(),
                    low: VecDeque::new(),
                }),
                Condvar::new(),
            ));
            let queue_clone = Arc::clone(&queue);
            let (init_tx, init_rx) = mpsc::channel::<Result<PdfSandboxStatus, String>>();

            thread::Builder::new()
                .name("folio-pdfium-worker".to_string())
                .spawn(move || {
                    let pop_next = || -> JobPayload {
                        let (lock, cv) = &*queue_clone;
                        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                        while st.control.is_empty()
                            && st.high.is_empty()
                            && st.text.is_empty()
                            && st.low.is_empty()
                        {
                            st = cv.wait(st).unwrap_or_else(|e| e.into_inner());
                        }
                        if let Some(c) = st.control.pop_front() {
                            c
                        } else if let Some(h) = st.high.pop_front() {
                            h
                        } else if let Some(t) = st.text.pop_front() {
                            t
                        } else {
                            st.low.pop_front().expect("checked non-empty")
                        }
                    };

                    // Prefer out-of-process OS-sandboxed PDFium worker on desktop (Windows & Linux)
                    #[cfg(all(any(target_os = "windows", target_os = "linux"), not(test)))]
                    let fallback_reason: Option<String> = match crate::pdf_sandbox::SandboxClient::start(lib_path.clone()) {
                        Ok(mut sandbox) => {
                            let status = PdfSandboxStatus {
                                active: true,
                                mode: sandbox.mode.clone(),
                                details: sandbox.mitigations.clone(),
                            };
                            let _ = init_tx.send(Ok(status));
                            loop {
                                match pop_next() {
                                    JobPayload::Evict { doc_hash } => sandbox.evict(&doc_hash),
                                    JobPayload::Prune { keep_hashes, max_keep } => {
                                        sandbox.prune(&keep_hashes, max_keep);
                                    }
                                    JobPayload::DocInfo { doc_hash, path, safe_mode, reply } => {
                                        let _ = reply.send(sandbox.doc_info(&doc_hash, &path, safe_mode));
                                    }
                                    JobPayload::PageMeta { doc_hash, path, page_num, reply } => {
                                        let _ = reply.send(sandbox.page_meta(&doc_hash, &path, page_num));
                                    }
                                    JobPayload::RenderRgba {
                                        doc_hash,
                                        path,
                                        page_num,
                                        target_width_px,
                                        rotation_deg,
                                        clip,
                                        optical,
                                        max_pixels,
                                        safe_mode,
                                        slot_key: _,
                                        reply,
                                    } => {
                                        let _ = reply.send(sandbox.render_rgba(
                                            &doc_hash,
                                            &path,
                                            page_num,
                                            target_width_px,
                                            rotation_deg,
                                            clip,
                                            optical,
                                            max_pixels,
                                            safe_mode,
                                        ));
                                    }
                                    JobPayload::TextSpans {
                                        doc_hash,
                                        path,
                                        page_num,
                                        rotation_deg,
                                        reply,
                                    } => {
                                        let _ = reply.send(sandbox.text_spans(
                                            &doc_hash,
                                            &path,
                                            page_num,
                                            rotation_deg,
                                        ));
                                    }
                                    JobPayload::Outline { doc_hash, path, reply } => {
                                        let _ = reply.send(sandbox.outline(&doc_hash, &path));
                                    }
                                    JobPayload::ExtractPageText { doc_hash, page_num, reply } => {
                                        let _ = reply.send(sandbox.extract_page_text(&doc_hash, page_num));
                                    }
                                }
                            }
                        }
                        Err(reason) => Some(reason),
                    };

                    #[cfg(not(all(any(target_os = "windows", target_os = "linux"), not(test))))]
                    let fallback_reason: Option<String> = None;

                    let pdfium: &'static Pdfium = match get_or_init_pdfium(&lib_path) {
                        Ok(p) => p,
                        Err(e) => {
                            let _ = init_tx.send(Err(e));
                            return;
                        }
                    };
                    let fallback_status = PdfSandboxStatus {
                        active: false,
                        mode: if cfg!(target_os = "android") {
                            "android-app-sandbox".to_string()
                        } else if cfg!(test) {
                            "test-in-process".to_string()
                        } else {
                            "in-process-fallback".to_string()
                        },
                        details: fallback_reason.into_iter().collect(),
                    };
                    let _ = init_tx.send(Ok(fallback_status));

                    let mut docs: HashMap<String, PdfDocument<'static>> = HashMap::new();
                    let mut doc_order: VecDeque<String> = VecDeque::new();
                    let mut blocked_safe_docs: HashSet<String> = HashSet::new();
                    let enforce_safe_mode_sandbox = !cfg!(test) && !cfg!(target_os = "android");
                    const SAFE_MODE_ERR: &str = "SAFE_MODE_REQUIRES_SANDBOX: Refusing to parse high-risk PDF in unsandboxed in-process PDFium";

                    let guard_in_process_safe_mode =
                        |doc_hash: &str,
                         safe_mode_hint: bool,
                         blocked: &mut HashSet<String>,
                         docs: &mut HashMap<String, PdfDocument<'static>>,
                         order: &mut VecDeque<String>|
                         -> Result<(), String> {
                            let already_blocked = blocked.contains(doc_hash);
                            if !super::check_safe_mode_allowed(
                                enforce_safe_mode_sandbox,
                                safe_mode_hint,
                                already_blocked,
                            ) {
                                if safe_mode_hint {
                                    blocked.insert(doc_hash.to_string());
                                }
                                docs.remove(doc_hash);
                                order.retain(|h| h != doc_hash);
                                return Err(SAFE_MODE_ERR.to_string());
                            }
                            Ok(())
                        };

                    let touch_lru = |order: &mut VecDeque<String>, hash: &str| {
                        order.retain(|h| h != hash);
                        order.push_back(hash.to_string());
                    };

                    let ensure_open = |docs: &mut HashMap<String, PdfDocument<'static>>,
                                       order: &mut VecDeque<String>,
                                       doc_hash: &str,
                                       path: &Path|
                     -> Result<(), String> {
                        if docs.contains_key(doc_hash) {
                            touch_lru(order, doc_hash);
                            return Ok(());
                        }
                        while !order.is_empty() {
                            if let Some(old) = order.pop_front() {
                                docs.remove(&old);
                            }
                        }
                        let doc = pdfium
                            .load_pdf_from_file(path, None)
                            .map_err(|e| format!("PDFium open failed: {:?}", e))?;
                        docs.insert(doc_hash.to_string(), doc);
                        order.push_back(doc_hash.to_string());
                        Ok(())
                    };

                    loop {
                        let job = pop_next();

                        match job {
                            JobPayload::Evict { doc_hash } => {
                                docs.remove(&doc_hash);
                                doc_order.retain(|h| h != &doc_hash);
                                blocked_safe_docs.remove(&doc_hash);
                            }
                            JobPayload::Prune {
                                keep_hashes,
                                max_keep,
                            } => {
                                let mut keep_set = HashSet::new();
                                for h in keep_hashes {
                                    if keep_set.len() >= max_keep {
                                        break;
                                    }
                                    keep_set.insert(h);
                                }
                                docs.retain(|k, _| keep_set.contains(k));
                                doc_order.retain(|k| keep_set.contains(k));
                                blocked_safe_docs.retain(|k| keep_set.contains(k));
                            }
                            JobPayload::DocInfo {
                                doc_hash,
                                path,
                                safe_mode,
                                reply,
                            } => {
                                let res = guard_in_process_safe_mode(
                                    &doc_hash,
                                    safe_mode,
                                    &mut blocked_safe_docs,
                                    &mut docs,
                                    &mut doc_order,
                                )
                                .and_then(|_| ensure_open(&mut docs, &mut doc_order, &doc_hash, &path))
                                .map(|_| {
                                        let doc = docs.get(&doc_hash).expect("opened");
                                        let num_pages = doc.pages().len() as usize;
                                        // FPDF_GetPageSizeByIndexF reads all page dimensions in <2ms
                                        // without loading FPDF_PAGE objects into memory.
                                        let (page_aspects, first_w, first_h) =
                                            match doc.pages().page_sizes() {
                                                Ok(sizes) => {
                                                    let fw = sizes
                                                        .first()
                                                        .map(|r| f64::from(r.width().value).max(1.0))
                                                        .unwrap_or(612.0);
                                                    let fh = sizes
                                                        .first()
                                                        .map(|r| f64::from(r.height().value).max(1.0))
                                                        .unwrap_or(792.0);
                                                    let aspects = sizes
                                                        .into_iter()
                                                        .map(|r| {
                                                            let w = r.width().value.max(1.0);
                                                            let h = r.height().value.max(1.0);
                                                            (w / h).clamp(0.1, 10.0)
                                                        })
                                                        .collect::<Vec<f32>>();
                                                    (aspects, fw, fh)
                                                }
                                                Err(_) => (Vec::new(), 612.0, 792.0),
                                            };
                                        NativeDocInfo {
                                            num_pages,
                                            page_aspects,
                                            first_page_width_pt: first_w,
                                            first_page_height_pt: first_h,
                                        }
                                    });
                                let _ = reply.send(res);
                            }
                            JobPayload::PageMeta {
                                doc_hash,
                                path,
                                page_num,
                                reply,
                            } => {
                                let res = guard_in_process_safe_mode(
                                    &doc_hash,
                                    false,
                                    &mut blocked_safe_docs,
                                    &mut docs,
                                    &mut doc_order,
                                )
                                .and_then(|_| ensure_open(&mut docs, &mut doc_order, &doc_hash, &path))
                                    .and_then(|_| {
                                        let doc = docs.get(&doc_hash).expect("opened");
                                        let idx = page_num
                                            .checked_sub(1)
                                            .and_then(|v| i32::try_from(v).ok())
                                            .ok_or_else(|| "Invalid page number".to_string())?;
                                        let page = doc
                                            .pages()
                                            .get(idx)
                                            .map_err(|e| format!("Page meta failed: {:?}", e))?;
                                        let w = f64::from(page.width().value).max(1.0);
                                        let h = f64::from(page.height().value).max(1.0);
                                        Ok(NativePageMeta {
                                            page_number: page_num,
                                            width_pt: w,
                                            height_pt: h,
                                            aspect_ratio: w / h,
                                        })
                                    });
                                let _ = reply.send(res);
                            }
                            JobPayload::RenderRgba {
                                doc_hash,
                                path,
                                page_num,
                                target_width_px,
                                rotation_deg,
                                clip,
                                optical,
                                max_pixels,
                                safe_mode,
                                slot_key: _,
                                reply,
                            } => {
                                let res = guard_in_process_safe_mode(
                                    &doc_hash,
                                    safe_mode,
                                    &mut blocked_safe_docs,
                                    &mut docs,
                                    &mut doc_order,
                                )
                                .and_then(|_| {
                                    ensure_open(&mut docs, &mut doc_order, &doc_hash, &path)
                                        .and_then(|_| {
                                            let doc = docs.get(&doc_hash).expect("opened");
                                            render_page_rgba_into_frame(
                                                doc,
                                                page_num,
                                                target_width_px,
                                                rotation_deg,
                                                clip,
                                                optical,
                                                max_pixels,
                                                safe_mode,
                                            )
                                        })
                                });
                                let _ = reply.send(res);
                            }
                            JobPayload::TextSpans {
                                doc_hash,
                                path,
                                page_num,
                                rotation_deg,
                                reply,
                            } => {
                                let res = guard_in_process_safe_mode(
                                    &doc_hash,
                                    false,
                                    &mut blocked_safe_docs,
                                    &mut docs,
                                    &mut doc_order,
                                )
                                .and_then(|_| ensure_open(&mut docs, &mut doc_order, &doc_hash, &path))
                                    .and_then(|_| {
                                        let doc = docs.get(&doc_hash).expect("opened");
                                        let idx = page_num
                                            .checked_sub(1)
                                            .and_then(|v| i32::try_from(v).ok())
                                            .ok_or_else(|| "Invalid page number".to_string())?;
                                        let page = doc
                                            .pages()
                                            .get(idx)
                                            .map_err(|e| format!("Page text load failed: {:?}", e))?;
                                        Ok(extract_text_spans(&page, rotation_deg))
                                    });
                                let _ = reply.send(res);
                            }
                            JobPayload::Outline {
                                doc_hash,
                                path,
                                reply,
                            } => {
                                let res = guard_in_process_safe_mode(
                                    &doc_hash,
                                    false,
                                    &mut blocked_safe_docs,
                                    &mut docs,
                                    &mut doc_order,
                                )
                                .and_then(|_| ensure_open(&mut docs, &mut doc_order, &doc_hash, &path))
                                    .map(|_| {
                                        let doc = docs.get(&doc_hash).expect("opened");
                                        extract_outline(doc)
                                    });
                                let _ = reply.send(res);
                            }
                            JobPayload::ExtractPageText {
                                doc_hash,
                                page_num,
                                reply,
                            } => {
                                let out = if guard_in_process_safe_mode(
                                    &doc_hash,
                                    false,
                                    &mut blocked_safe_docs,
                                    &mut docs,
                                    &mut doc_order,
                                )
                                .is_err()
                                {
                                    None
                                } else {
                                    // Only extract from the currently open document (cancel cleanly on switch/evict)
                                    docs.get(&doc_hash).and_then(|doc| {
                                        let idx = page_num
                                            .checked_sub(1)
                                            .and_then(|v| i32::try_from(v).ok())?;
                                        let page = doc.pages().get(idx).ok()?;
                                        Some(NativeExtractedPageText {
                                            page_num,
                                            body: extract_page_text_body(&page),
                                        })
                                    })
                                };
                                let _ = reply.send(out);
                            }
                        }
                    }
                })
                .map_err(|e| format!("Failed spawning PDFium worker: {}", e))?;

            match init_rx.recv() {
                Ok(Ok(sandbox_status)) => Ok(Self {
                    queue,
                    sandbox_status,
                }),
                Ok(Err(e)) => Err(e),
                Err(e) => Err(format!("PDFium worker init channel closed: {}", e)),
            }
        }

        fn enqueue_high(&self, job: JobPayload) {
            let (lock, cv) = &*self.queue;
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            if let JobPayload::RenderRgba { slot_key, .. } = &job {
                // Replace stale queued render for the same page/tile slot and prioritize latest viewport render
                st.high.retain(|existing| match existing {
                    JobPayload::RenderRgba {
                        slot_key: existing_key,
                        ..
                    } => existing_key != slot_key,
                    _ => true,
                });
                st.high.push_front(job);
            } else {
                st.high.push_back(job);
            }
            cv.notify_one();
        }

        fn enqueue_text(&self, job: JobPayload) {
            let (lock, cv) = &*self.queue;
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            if let JobPayload::TextSpans { doc_hash, .. } = &job {
                // Coalesce rapid scroll-past text requests: only keep the latest page per doc
                st.text.retain(|existing| match existing {
                    JobPayload::TextSpans {
                        doc_hash: existing_hash,
                        ..
                    } => existing_hash != doc_hash,
                    _ => true,
                });
            }
            st.text.push_back(job);
            cv.notify_one();
        }

        fn enqueue_control(&self, job: JobPayload) {
            let (lock, cv) = &*self.queue;
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            match &job {
                JobPayload::Evict { doc_hash } => {
                    st.high.retain(|j| j.target_doc_hash() != Some(doc_hash.as_str()));
                    st.text.retain(|j| j.target_doc_hash() != Some(doc_hash.as_str()));
                    st.low.retain(|j| j.target_doc_hash() != Some(doc_hash.as_str()));
                }
                JobPayload::Prune {
                    keep_hashes,
                    max_keep,
                } => {
                    let keep_set: HashSet<&str> =
                        keep_hashes.iter().take(*max_keep).map(String::as_str).collect();
                    st.high.retain(|j| {
                        j.target_doc_hash()
                            .map(|h| keep_set.contains(h))
                            .unwrap_or(true)
                    });
                    st.text.retain(|j| {
                        j.target_doc_hash()
                            .map(|h| keep_set.contains(h))
                            .unwrap_or(true)
                    });
                    st.low.retain(|j| {
                        j.target_doc_hash()
                            .map(|h| keep_set.contains(h))
                            .unwrap_or(true)
                    });
                }
                _ => {}
            }
            st.control.push_back(job);
            cv.notify_one();
        }

        fn enqueue_low(&self, job: JobPayload) {
            let (lock, cv) = &*self.queue;
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            st.low.push_back(job);
            cv.notify_one();
        }

        pub fn doc_info(
            &self,
            doc_hash: String,
            path: PathBuf,
            safe_mode: bool,
        ) -> Result<NativeDocInfo, String> {
            let (tx, rx) = mpsc::channel();
            self.enqueue_high(JobPayload::DocInfo {
                doc_hash,
                path,
                safe_mode,
                reply: tx,
            });
            rx.recv().map_err(|e| e.to_string())?
        }

        pub fn page_meta(
            &self,
            doc_hash: String,
            path: PathBuf,
            page_num: usize,
        ) -> Result<NativePageMeta, String> {
            let (tx, rx) = mpsc::channel();
            self.enqueue_high(JobPayload::PageMeta {
                doc_hash,
                path,
                page_num,
                reply: tx,
            });
            rx.recv().map_err(|e| e.to_string())?
        }

        pub fn render_rgba(&self, req: RenderRgbaRequest) -> Result<Vec<u8>, String> {
            let slot_key = if let Some(c) = &req.clip {
                format!(
                    "{}:{}:tile:{}:{}:{}:{}",
                    req.doc_hash, req.page_num, c.left_px, c.top_px, c.width_px, c.height_px
                )
            } else {
                format!("{}:{}:full", req.doc_hash, req.page_num)
            };
            let (tx, rx) = mpsc::channel();
            self.enqueue_high(JobPayload::RenderRgba {
                doc_hash: req.doc_hash,
                path: req.path,
                page_num: req.page_num,
                target_width_px: req.target_width_px,
                rotation_deg: req.rotation_deg,
                clip: req.clip,
                optical: req.optical,
                max_pixels: req.max_pixels,
                safe_mode: req.safe_mode,
                slot_key,
                reply: tx,
            });
            rx.recv()
                .map_err(|_| "Render superseded by newer request".to_string())?
        }

        pub fn text_spans(
            &self,
            doc_hash: String,
            path: PathBuf,
            page_num: usize,
            rotation_deg: i32,
        ) -> Result<Vec<NativeTextSpan>, String> {
            let (tx, rx) = mpsc::channel();
            self.enqueue_text(JobPayload::TextSpans {
                doc_hash,
                path,
                page_num,
                rotation_deg,
                reply: tx,
            });
            rx.recv()
                .map_err(|_| "Text extraction superseded".to_string())?
        }

        pub fn outline(&self, doc_hash: String, path: PathBuf) -> Result<Vec<NativeOutlineEntry>, String> {
            let (tx, rx) = mpsc::channel();
            self.enqueue_text(JobPayload::Outline {
                doc_hash,
                path,
                reply: tx,
            });
            rx.recv().map_err(|e| e.to_string())?
        }

        pub fn extract_pages_range(
            &self,
            doc_hash: String,
            start_page: usize,
            end_page: usize,
        ) -> Vec<NativeExtractedPageText> {
            let mut results = Vec::new();
            let safe_start = start_page.max(1);
            if end_page < safe_start {
                return results;
            }
            for page_num in safe_start..=end_page {
                let (tx, rx) = mpsc::channel();
                self.enqueue_low(JobPayload::ExtractPageText {
                    doc_hash: doc_hash.clone(),
                    page_num,
                    reply: tx,
                });
                match rx.recv() {
                    Ok(Some(item)) => results.push(item),
                    Ok(None) | Err(_) => break,
                }
            }
            results
        }

        /// Streams Lane-2 text extraction 1 page at a time (preempted immediately by
        /// foreground renders) and writes batches straight into SQLite FTS5 inside Rust,
        /// avoiding 1,400+ pages of Rust -> JSON IPC -> JS -> JSON IPC -> Rust round-trips.
        pub fn index_document_search(
            &self,
            db_path: &Path,
            doc_hash: String,
            searchable_title: String,
            max_pages: usize,
        ) -> Result<usize, String> {
            let limit = max_pages.clamp(1, 20_000);
            let mut search_conn = crate::search_index::SearchIndexConn::open(db_path)?;
            let mut batch: Vec<crate::search_index::PageTextInput> = Vec::with_capacity(25);
            let mut first_flush = true;
            let mut total_indexed = 0usize;

            for page_num in 1..=limit {
                let (tx, rx) = mpsc::channel();
                self.enqueue_low(JobPayload::ExtractPageText {
                    doc_hash: doc_hash.clone(),
                    page_num,
                    reply: tx,
                });
                match rx.recv() {
                    Ok(Some(item)) => {
                        batch.push(crate::search_index::PageTextInput {
                            page_num: item.page_num,
                            body: item.body,
                        });
                        total_indexed += 1;
                        if batch.len() >= 25 {
                            let to_write = std::mem::replace(
                                &mut batch,
                                Vec::with_capacity(25),
                            );
                            search_conn.index_pages(
                                &doc_hash,
                                &searchable_title,
                                to_write,
                                first_flush,
                            )?;
                            first_flush = false;
                        }
                    }
                    Ok(None) | Err(_) => break,
                }
            }

            if !batch.is_empty() {
                search_conn.index_pages(
                    &doc_hash,
                    &searchable_title,
                    batch,
                    first_flush,
                )?;
            }

            Ok(total_indexed)
        }

        pub fn evict(&self, doc_hash: String) {
            self.enqueue_control(JobPayload::Evict { doc_hash });
        }

        pub fn prune(&self, keep_hashes: Vec<String>, max_keep: usize) {
            self.enqueue_control(JobPayload::Prune {
                keep_hashes,
                max_keep,
            });
        }
    }

    static WORKER: OnceLock<Result<PdfiumWorker, String>> = OnceLock::new();

    pub fn get_worker(resource_dir: Option<PathBuf>) -> Result<&'static PdfiumWorker, String> {
        WORKER
            .get_or_init(|| {
                let lib_path = resolve_verified_pdfium_path(resource_dir)?;
                PdfiumWorker::start(lib_path)
            })
            .as_ref()
            .map_err(Clone::clone)
    }
}

#[tauri::command]
pub fn pdf_native_status(app: AppHandle) -> bool {
    #[cfg(feature = "pdfium")]
    {
        let res_dir = app.path().resource_dir().ok();
        worker::get_worker(res_dir).is_ok()
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = app;
        false
    }
}

#[tauri::command]
pub fn pdf_sandbox_status(app: AppHandle) -> crate::pdf_sandbox::PdfSandboxStatus {
    #[cfg(feature = "pdfium")]
    {
        let res_dir = app.path().resource_dir().ok();
        match worker::get_worker(res_dir) {
            Ok(w) => w.sandbox_status(),
            Err(e) => crate::pdf_sandbox::PdfSandboxStatus {
                active: false,
                mode: "unavailable".to_string(),
                details: vec![e],
            },
        }
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = app;
        crate::pdf_sandbox::PdfSandboxStatus {
            active: false,
            mode: "pdfjs-webview".to_string(),
            details: vec!["Running inside browser/WebView2 PDF.js renderer".to_string()],
        }
    }
}

#[tauri::command]
pub async fn pdf_native_doc_info(
    app: AppHandle,
    doc_hash: String,
    safe_mode: Option<bool>,
) -> Result<NativeDocInfo, String> {
    #[cfg(feature = "pdfium")]
    {
        validate_doc_hash(&doc_hash)?;
        let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
            return Err("PDF file not found on disk".to_string());
        };
        let res_dir = app.path().resource_dir().ok();
        let safe = safe_mode.unwrap_or(false);
        tauri::async_runtime::spawn_blocking(move || {
            let w = worker::get_worker(res_dir)?;
            w.doc_info(doc_hash, path, safe)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, doc_hash, safe_mode);
        Err("Native pdfium feature is disabled".to_string())
    }
}

#[tauri::command]
pub async fn pdf_native_page_meta(
    app: AppHandle,
    doc_hash: String,
    page_number: usize,
) -> Result<NativePageMeta, String> {
    #[cfg(feature = "pdfium")]
    {
        validate_doc_hash(&doc_hash)?;
        let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
            return Err("PDF file not found on disk".to_string());
        };
        let res_dir = app.path().resource_dir().ok();
        tauri::async_runtime::spawn_blocking(move || {
            let w = worker::get_worker(res_dir)?;
            w.page_meta(doc_hash, path, page_number)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, doc_hash, page_number);
        Err("Native pdfium feature is disabled".to_string())
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pdf_native_render_rgba(
    app: AppHandle,
    doc_hash: String,
    page_number: usize,
    width_px: i32,
    rotation_deg: i32,
    clip: Option<NativeClipRect>,
    optical: Option<NativeOpticalPaint>,
    max_pixels: Option<i64>,
    safe_mode: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(feature = "pdfium")]
    {
        validate_doc_hash(&doc_hash)?;
        let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
            return Err("PDF file not found on disk".to_string());
        };
        let res_dir = app.path().resource_dir().ok();
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            let w = worker::get_worker(res_dir)?;
            w.render_rgba(worker::RenderRgbaRequest {
                doc_hash,
                path,
                page_num: page_number,
                target_width_px: width_px,
                rotation_deg,
                clip,
                optical,
                max_pixels,
                safe_mode: safe_mode.unwrap_or(false),
            })
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(tauri::ipc::Response::new(bytes))
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, doc_hash, page_number, width_px, rotation_deg, clip, optical, max_pixels, safe_mode);
        Err("Native pdfium feature is disabled".to_string())
    }
}

#[tauri::command]
pub async fn pdf_native_text_spans(
    app: AppHandle,
    doc_hash: String,
    page_number: usize,
    rotation_deg: Option<i32>,
) -> Result<Vec<NativeTextSpan>, String> {
    #[cfg(feature = "pdfium")]
    {
        validate_doc_hash(&doc_hash)?;
        let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
            return Err("PDF file not found on disk".to_string());
        };
        let res_dir = app.path().resource_dir().ok();
        let rot = rotation_deg.unwrap_or(0);
        tauri::async_runtime::spawn_blocking(move || {
            let w = worker::get_worker(res_dir)?;
            w.text_spans(doc_hash, path, page_number, rot)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, doc_hash, page_number, rotation_deg);
        Err("Native pdfium feature is disabled".to_string())
    }
}

#[tauri::command]
pub async fn pdf_native_outline(
    app: AppHandle,
    doc_hash: String,
) -> Result<Vec<NativeOutlineEntry>, String> {
    #[cfg(feature = "pdfium")]
    {
        validate_doc_hash(&doc_hash)?;
        let Some((path, _)) = resolve_pdf_source_path(&app, &doc_hash)? else {
            return Err("PDF file not found on disk".to_string());
        };
        let res_dir = app.path().resource_dir().ok();
        tauri::async_runtime::spawn_blocking(move || {
            let w = worker::get_worker(res_dir)?;
            w.outline(doc_hash, path)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, doc_hash);
        Err("Native pdfium feature is disabled".to_string())
    }
}

#[tauri::command]
pub async fn pdf_native_extract_pages_range(
    app: AppHandle,
    doc_hash: String,
    start_page: usize,
    end_page: usize,
) -> Result<Vec<NativeExtractedPageText>, String> {
    #[cfg(feature = "pdfium")]
    {
        validate_doc_hash(&doc_hash)?;
        let res_dir = app.path().resource_dir().ok();
        tauri::async_runtime::spawn_blocking(move || {
            let w = worker::get_worker(res_dir)?;
            Ok(w.extract_pages_range(doc_hash, start_page, end_page))
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, doc_hash, start_page, end_page);
        Err("Native pdfium feature is disabled".to_string())
    }
}

#[tauri::command]
pub async fn pdf_native_index_search(
    app: AppHandle,
    doc_hash: String,
    searchable_title: String,
    max_pages: Option<usize>,
) -> Result<usize, String> {
    #[cfg(feature = "pdfium")]
    {
        validate_doc_hash(&doc_hash)?;
        let db_path = crate::search_db_path(&app)?;
        let res_dir = app.path().resource_dir().ok();
        let cap = max_pages.unwrap_or(20_000);
        tauri::async_runtime::spawn_blocking(move || {
            let w = worker::get_worker(res_dir)?;
            w.index_document_search(&db_path, doc_hash, searchable_title, cap)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, doc_hash, searchable_title, max_pages);
        Err("Native pdfium feature is disabled".to_string())
    }
}

#[tauri::command]
pub fn pdf_native_evict(app: AppHandle, doc_hash: String) {
    #[cfg(feature = "pdfium")]
    {
        if validate_doc_hash(&doc_hash).is_ok() {
            let res_dir = app.path().resource_dir().ok();
            if let Ok(w) = worker::get_worker(res_dir) {
                w.evict(doc_hash);
            }
        }
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, doc_hash);
    }
}

#[tauri::command]
pub fn pdf_native_prune(app: AppHandle, keep_hashes: Vec<String>, max_keep: usize) {
    #[cfg(feature = "pdfium")]
    {
        let res_dir = app.path().resource_dir().ok();
        if let Ok(w) = worker::get_worker(res_dir) {
            w.prune(keep_hashes, max_keep);
        }
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (app, keep_hashes, max_keep);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_pdfpage_uri_rejects_malformed_and_edge_cases() {
        assert_eq!(
            parse_pdfpage_uri("/doc/abc_123-def/page/4"),
            Some(PageUriRequest {
                doc_hash: "abc_123-def".to_string(),
                page_num: 4
            })
        );
        assert_eq!(parse_pdfpage_uri("/doc/abc/page/0"), None);
        assert_eq!(parse_pdfpage_uri("/doc/abc/page/-1"), None);
        assert_eq!(parse_pdfpage_uri("/doc/../page/1"), None);
        assert_eq!(parse_pdfpage_uri("/doc//page/1"), None);
        assert_eq!(parse_pdfpage_uri("/doc/a/b/page/1"), None);
        let long_hash = "a".repeat(129);
        assert_eq!(parse_pdfpage_uri(&format!("/doc/{}/page/1", long_hash)), None);
    }

    #[test]
    fn encode_bgra_bmp_writes_valid_top_down_header_and_respects_stride() {
        // 2x2 pixels with stride 12 (8 useful bytes + 4 padding bytes per row)
        let raw = [
            1, 2, 3, 255, 4, 5, 6, 255, 99, 99, 99, 99,
            7, 8, 9, 255, 10, 11, 12, 255, 88, 88, 88, 88,
        ];
        let bmp = encode_bgra_bmp(2, 2, &raw, 12).unwrap();
        assert_eq!(&bmp[0..2], b"BM");
        assert_eq!(u32::from_le_bytes(bmp[2..6].try_into().unwrap()), 54 + 16);
        assert_eq!(i32::from_le_bytes(bmp[18..22].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(bmp[22..26].try_into().unwrap()), -2);
        assert_eq!(u16::from_le_bytes(bmp[28..30].try_into().unwrap()), 32);
        assert_eq!(
            &bmp[54..],
            &[1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]
        );
    }

    #[cfg(feature = "pdfium")]
    fn build_quadrant_test_pdf(width_pt: u32, height_pt: u32) -> Vec<u8> {
        let hw = width_pt / 2;
        let hh = height_pt / 2;
        let stream = format!(
            "1 0 0 rg 0 {hh} {hw} {hh} re f\n\
             0 1 0 rg {hw} {hh} {hw} {hh} re f\n\
             0 0 1 rg 0 0 {hw} {hh} re f\n\
             1 1 0 rg {hw} 0 {hw} {hh} re f\n"
        );
        let objs = vec![
            "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n".to_string(),
            "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n".to_string(),
            format!(
                "3 0 obj<</Type/Page/MediaBox[0 0 {width_pt} {height_pt}]/Parent 2 0 R/Contents 4 0 R>>endobj\n"
            ),
            format!(
                "4 0 obj<</Length {}>>stream\n{}endstream\nendobj\n",
                stream.len(),
                stream
            ),
        ];
        let mut pdf = b"%PDF-1.4\n".to_vec();
        let mut offsets = vec![0usize];
        for o in &objs {
            offsets.push(pdf.len());
            pdf.extend_from_slice(o.as_bytes());
        }
        let xref_pos = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
        for off in &offsets[1..] {
            pdf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer<</Size {}/Root 1 0 R>>\nstartxref\n{xref_pos}\n%%EOF\n",
                objs.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    #[cfg(feature = "pdfium")]
    fn rgba_pixel_rgb(frame: &[u8], x: usize, y: usize) -> (u8, u8, u8) {
        let w = u32::from_le_bytes(frame[0..4].try_into().unwrap()) as usize;
        let idx = 8 + (y * w + x) * 4;
        (frame[idx], frame[idx + 1], frame[idx + 2])
    }

    #[test]
    fn optical_filter_in_place_applies_invert_and_tint_multiply() {
        let mut px = [255u8, 255, 255, 255, 0, 0, 0, 255];
        apply_optical_filter_rgba_in_place(
            &mut px,
            &NativeOpticalPaint {
                filter: Some("invert(1)".to_string()),
                tint_overlay: None,
                tint_blend: None,
            },
        );
        assert_eq!(&px, &[0, 0, 0, 255, 255, 255, 255, 255]);

        let mut warm = [255u8, 255, 255, 255];
        apply_optical_filter_rgba_in_place(
            &mut warm,
            &NativeOpticalPaint {
                filter: Some("none".to_string()),
                tint_overlay: Some("rgba(200, 100, 50, 0.5)".to_string()),
                tint_blend: Some("multiply".to_string()),
            },
        );
        assert_eq!(warm, [228, 178, 153, 255]);
    }

    #[cfg(feature = "pdfium")]
    static WORKER_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(feature = "pdfium")]
    #[test]
    fn worker_opens_and_renders_real_pdf_with_bundled_dll() {
        let _guard = WORKER_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let lib_path = match worker::resolve_verified_pdfium_path(None) {
            Ok(p) => p,
            Err(e) => {
                panic!("Failed resolving bundled pdfium.dll: {}", e);
            }
        };
        let worker = worker::get_worker(None).unwrap_or_else(|e| {
            panic!("Failed starting PDFium worker ({}): {}", lib_path.display(), e);
        });
        let tmp = std::env::temp_dir().join(format!("folio_pdfium_smoke_{}.pdf", std::process::id()));
        std::fs::write(&tmp, build_quadrant_test_pdf(200, 300)).unwrap();

        let info = worker.doc_info("smoke".to_string(), tmp.clone(), false).unwrap();
        assert_eq!(info.num_pages, 1);
        let meta = worker.page_meta("smoke".to_string(), tmp.clone(), 1).unwrap();
        assert!((meta.width_pt - 200.0).abs() < 1.0);
        assert!((meta.height_pt - 300.0).abs() < 1.0);

        // Full-page RGBA render at 400x600 (0 deg): verify quadrant colors (catches R/B swap)
        let full0 = worker
            .render_rgba(worker::RenderRgbaRequest {
                doc_hash: "smoke".to_string(),
                path: tmp.clone(),
                page_num: 1,
                target_width_px: 400,
                rotation_deg: 0,
                clip: None,
                optical: None,
                max_pixels: None,
                safe_mode: false,
            })
            .unwrap();
        assert_eq!(u32::from_le_bytes(full0[0..4].try_into().unwrap()), 400);
        assert_eq!(u32::from_le_bytes(full0[4..8].try_into().unwrap()), 600);
        assert_eq!(full0.len(), 8 + 400 * 600 * 4);
        assert_eq!(rgba_pixel_rgb(&full0, 100, 150), (255, 0, 0));   // top-left red
        assert_eq!(rgba_pixel_rgb(&full0, 300, 150), (0, 255, 0));   // top-right green
        assert_eq!(rgba_pixel_rgb(&full0, 100, 450), (0, 0, 255));   // bottom-left blue
        assert_eq!(rgba_pixel_rgb(&full0, 300, 450), (255, 255, 0)); // bottom-right yellow

        // Verify clipped tiles match full-page render pixel-for-pixel at 0 deg
        for (left, top, cw, ch) in [
            (200, 0, 150, 200),
            (0, 300, 150, 200),
            (200, 300, 150, 200),
            (100, 200, 200, 220),
        ] {
            let tile = worker
                .render_rgba(worker::RenderRgbaRequest {
                    doc_hash: "smoke".to_string(),
                    path: tmp.clone(),
                    page_num: 1,
                    target_width_px: 400,
                    rotation_deg: 0,
                    clip: Some(NativeClipRect {
                        left_px: left,
                        top_px: top,
                        width_px: cw,
                        height_px: ch,
                    }),
                    optical: None,
                    max_pixels: None,
                    safe_mode: false,
                })
                .unwrap();
            assert_eq!(u32::from_le_bytes(tile[0..4].try_into().unwrap()), cw as u32);
            assert_eq!(u32::from_le_bytes(tile[4..8].try_into().unwrap()), ch as u32);
            for (dx, dy) in [(10, 10), (cw / 2, ch / 2), (cw - 10, ch - 10)] {
                let got = rgba_pixel_rgb(&tile, dx as usize, dy as usize);
                let exp = rgba_pixel_rgb(&full0, (left + dx) as usize, (top + dy) as usize);
                assert_eq!(
                    got, exp,
                    "0-deg tile ({left},{top},{cw}x{ch}) mismatch at ({dx},{dy}): got {got:?} expected {exp:?}"
                );
            }
        }

        // Verify clipped tile at 90 deg rotation matches full-page 90-deg render
        let full90 = worker
            .render_rgba(worker::RenderRgbaRequest {
                doc_hash: "smoke".to_string(),
                path: tmp.clone(),
                page_num: 1,
                target_width_px: 600,
                rotation_deg: 90,
                clip: None,
                optical: None,
                max_pixels: None,
                safe_mode: false,
            })
            .unwrap();
        assert_eq!(u32::from_le_bytes(full90[0..4].try_into().unwrap()), 600);
        assert_eq!(u32::from_le_bytes(full90[4..8].try_into().unwrap()), 400);
        let tile90 = worker
            .render_rgba(worker::RenderRgbaRequest {
                doc_hash: "smoke".to_string(),
                path: tmp.clone(),
                page_num: 1,
                target_width_px: 600,
                rotation_deg: 90,
                clip: Some(NativeClipRect {
                    left_px: 300,
                    top_px: 200,
                    width_px: 200,
                    height_px: 150,
                }),
                optical: None,
                max_pixels: None,
                safe_mode: false,
            })
            .unwrap();
        for (dx, dy) in [(20, 20), (100, 75), (180, 130)] {
            let got = rgba_pixel_rgb(&tile90, dx, dy);
            let exp = rgba_pixel_rgb(&full90, 300 + dx, 200 + dy);
            assert_eq!(
                got, exp,
                "90-deg tile mismatch at ({dx},{dy}): got {got:?} expected {exp:?}"
            );
        }

        let _ = std::fs::remove_file(&tmp);
    }

    #[cfg(feature = "pdfium")]
    fn build_text_and_outline_test_pdf() -> Vec<u8> {
        let s1 = "BT /F1 18 Tf 40 240 Td (Hello World) Tj 0 -30 Td (Line Two) Tj ET\n";
        let s2 = "BT /F1 14 Tf 50 200 Td (Second Page Text) Tj ET\n";
        // Obj 1: Catalog, 2: Pages, 3: Page1 (with non-zero CropBox), 4: Page2, 5: Font,
        // 6: Stream1, 7: Stream2, 8: Outlines root, 9: Outline1 (direct /Dest -> Page1),
        // 10: Outline1 child (GoTo action -> Page2), 11: Outline2 (direct /Dest -> Page2)
        let objs = vec![
            "1 0 obj<</Type/Catalog/Pages 2 0 R/Outlines 8 0 R>>endobj\n".to_string(),
            "2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj\n".to_string(),
            "3 0 obj<</Type/Page/MediaBox[0 0 300 300]/CropBox[20 20 280 280]/Parent 2 0 R/Resources<</Font<</F1 5 0 R>>>>/Contents 6 0 R>>endobj\n".to_string(),
            "4 0 obj<</Type/Page/MediaBox[0 0 300 300]/Parent 2 0 R/Resources<</Font<</F1 5 0 R>>>>/Contents 7 0 R>>endobj\n".to_string(),
            "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n".to_string(),
            format!("6 0 obj<</Length {}>>stream\n{}endstream\nendobj\n", s1.len(), s1),
            format!("7 0 obj<</Length {}>>stream\n{}endstream\nendobj\n", s2.len(), s2),
            "8 0 obj<</Type/Outlines/First 9 0 R/Last 11 0 R/Count 3>>endobj\n".to_string(),
            "9 0 obj<</Title(Chapter One)/Parent 8 0 R/Next 11 0 R/First 10 0 R/Last 10 0 R/Count 1/Dest[3 0 R/Fit]>>endobj\n".to_string(),
            "10 0 obj<</Title(Section 1.1)/Parent 9 0 R/A<</S/GoTo/D[4 0 R/Fit]>>>>endobj\n".to_string(),
            "11 0 obj<</Title(Chapter Two)/Parent 8 0 R/Prev 9 0 R/Dest[4 0 R/Fit]>>endobj\n".to_string(),
        ];
        let mut pdf = b"%PDF-1.4\n".to_vec();
        let mut offsets = vec![0usize];
        for o in &objs {
            offsets.push(pdf.len());
            pdf.extend_from_slice(o.as_bytes());
        }
        let xref_pos = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
        for off in &offsets[1..] {
            pdf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer<</Size {}/Root 1 0 R>>\nstartxref\n{xref_pos}\n%%EOF\n",
                objs.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    #[cfg(feature = "pdfium")]
    #[test]
    fn worker_extracts_text_spans_outline_and_lane2_search_text() {
        let _guard = WORKER_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let worker = worker::get_worker(None).unwrap();
        let tmp = std::env::temp_dir().join(format!("folio_pdfium_text_{}.pdf", std::process::id()));
        std::fs::write(&tmp, build_text_and_outline_test_pdf()).unwrap();

        let spans0 = worker
            .text_spans("txt_smoke".to_string(), tmp.clone(), 1, 0)
            .unwrap();
        let combined: String = spans0.iter().map(|s| s.str.as_str()).collect::<Vec<_>>().join(" | ");
        assert!(combined.contains("Hello World"), "missing Hello World in {combined}");
        assert!(combined.contains("Line Two"), "missing Line Two in {combined}");
        // CropBox starts at (20,20) with height 260; y=240 is near top (~8% down from top)
        let hello = spans0.iter().find(|s| s.str.contains("Hello")).unwrap();
        assert!(hello.x_pct > 2.0 && hello.x_pct < 20.0, "unexpected x_pct={}", hello.x_pct);
        assert!(hello.y_pct > 0.0 && hello.y_pct < 20.0, "unexpected y_pct={}", hello.y_pct);
        assert!(hello.font_size_pct > 4.0 && hello.font_size_pct < 12.0, "unexpected font_size_pct={}", hello.font_size_pct);

        // 90 deg rotation moves top-left text into top-right quadrant
        let spans90 = worker
            .text_spans("txt_smoke".to_string(), tmp.clone(), 1, 90)
            .unwrap();
        let hello90 = spans90.iter().find(|s| s.str.contains("Hello")).unwrap();
        assert!(hello90.x_pct > 70.0, "expected rotated x_pct > 70, got {}", hello90.x_pct);

        // Outline pre-order traversal across direct /Dest and /A GoTo action
        let outline = worker
            .outline("txt_smoke".to_string(), tmp.clone())
            .unwrap();
        assert_eq!(
            outline,
            vec![
                NativeOutlineEntry { title: "Chapter One".to_string(), page_number: 1 },
                NativeOutlineEntry { title: "Section 1.1".to_string(), page_number: 2 },
                NativeOutlineEntry { title: "Chapter Two".to_string(), page_number: 2 },
            ]
        );

        // Lane-2 extraction reads currently open doc
        let extracted = worker.extract_pages_range("txt_smoke".to_string(), 1, 2);
        assert_eq!(extracted.len(), 2);
        assert!(extracted[0].body.contains("Hello World"));
        assert!(extracted[1].body.contains("Second Page Text"));

        // Direct Rust Lane-2 -> SQLite FTS5 indexing + up-front page_aspects check
        let doc_info = worker.doc_info("txt_smoke".to_string(), tmp.clone(), false).unwrap();
        assert_eq!(doc_info.num_pages, 2);
        assert_eq!(doc_info.page_aspects.len(), 2);
        assert!((doc_info.page_aspects[0] - 1.0).abs() < 0.02);
        let db_tmp = std::env::temp_dir().join(format!("folio_fts_smoke_{}.db", std::process::id()));
        let indexed_count = worker
            .index_document_search(&db_tmp, "txt_smoke".to_string(), "Smoke Book".to_string(), 10)
            .unwrap();
        assert_eq!(indexed_count, 2);
        let hits = crate::search_index::search_fts(&db_tmp, "Second Page", 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].page_num, 2);
        let _ = std::fs::remove_file(&db_tmp);

        // Evicting drops doc and cancels Lane-2 cleanly
        worker.evict("txt_smoke".to_string());
        let after_evict = worker.extract_pages_range("txt_smoke".to_string(), 1, 2);
        assert!(after_evict.is_empty());

        let _ = std::fs::remove_file(&tmp);
    }

    #[cfg(feature = "pdfium")]
    #[test]
    fn worker_clamps_max_pixels_override_safely() {
        let _guard = WORKER_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let worker = worker::get_worker(None).unwrap();
        let tmp = std::env::temp_dir().join(format!("folio_pdfium_cap_{}.pdf", std::process::id()));
        std::fs::write(&tmp, build_quadrant_test_pdf(200, 200)).unwrap();

        let small = worker
            .render_rgba(worker::RenderRgbaRequest {
                doc_hash: "cap_smoke".to_string(),
                path: tmp.clone(),
                page_num: 1,
                target_width_px: 1000,
                rotation_deg: 0,
                clip: None,
                optical: None,
                max_pixels: Some(1_000), // clamped up to MIN_OVERRIDE_PIXELS = 16_384 => 128x128
                safe_mode: true,
            })
            .unwrap();
        let sw = u32::from_le_bytes(small[0..4].try_into().unwrap());
        let sh = u32::from_le_bytes(small[4..8].try_into().unwrap());
        assert!((sw as i64) * (sh as i64) <= 16_384, "got {sw}x{sh}");
        assert!(sw >= 120 && sh >= 120, "got {sw}x{sh}");

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn check_safe_mode_allowed_blocks_hints_and_tracked_docs_when_enforced() {
        assert!(check_safe_mode_allowed(false, true, true));
        assert!(check_safe_mode_allowed(true, false, false));
        assert!(!check_safe_mode_allowed(true, true, false));
        assert!(!check_safe_mode_allowed(true, false, true));
        assert!(!check_safe_mode_allowed(true, true, true));
    }
}
