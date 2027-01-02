//! Architecture-tuned SIMD pixel kernels (`AVX2` on `x86_64`, `NEON` on `aarch64`)
//! with bit-identical portable scalar fallbacks for page optical shaders and OCR preprocessing.

#[derive(Debug, Clone, Copy)]
pub struct Q12OpticalParams {
    pub has_matrix: bool,
    pub m: [i32; 9],
    pub b: [i32; 3],
    /// `(tr, tg, tb, a_q, ia_q, multiply)`
    pub tint: Option<(i32, i32, i32, i32, i32, bool)>,
}

/// Exact integer `(v + 127) / 255` across all `v` in `0..=65025` with zero division instructions.
#[inline(always)]
pub fn div255_exact(v: i32) -> i32 {
    let t = v + 128;
    (t + (t >> 8)) >> 8
}

#[inline]
pub fn apply_optical_params_scalar(rgba: &mut [u8], p: &Q12OpticalParams) {
    if !p.has_matrix && p.tint.is_none() {
        return;
    }
    let [m00, m01, m02, m10, m11, m12, m20, m21, m22] = p.m;
    let [b0, b1, b2] = p.b;

    for px in rgba.as_chunks_mut::<4>().0 {
        let (mut r, mut g, mut bl) = if p.has_matrix {
            let sr = px[0] as i32;
            let sg = px[1] as i32;
            let sb = px[2] as i32;
            (
                ((m00 * sr + m01 * sg + m02 * sb + b0 + 2048) >> 12).clamp(0, 255),
                ((m10 * sr + m11 * sg + m12 * sb + b1 + 2048) >> 12).clamp(0, 255),
                ((m20 * sr + m21 * sg + m22 * sb + b2 + 2048) >> 12).clamp(0, 255),
            )
        } else {
            (px[0] as i32, px[1] as i32, px[2] as i32)
        };

        if let Some((tr, tg, tb, a_q, ia_q, multiply)) = p.tint {
            if multiply {
                let mr = div255_exact(r * tr);
                let mg = div255_exact(g * tg);
                let mb = div255_exact(bl * tb);
                r = (r * ia_q + mr * a_q + 2048) >> 12;
                g = (g * ia_q + mg * a_q + 2048) >> 12;
                bl = (bl * ia_q + mb * a_q + 2048) >> 12;
            } else {
                r = (r * ia_q + tr * a_q + 2048) >> 12;
                g = (g * ia_q + tg * a_q + 2048) >> 12;
                bl = (bl * ia_q + tb * a_q + 2048) >> 12;
            }
        }

        px[0] = r.clamp(0, 255) as u8;
        px[1] = g.clamp(0, 255) as u8;
        px[2] = bl.clamp(0, 255) as u8;
        px[3] = 255;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn apply_optical_params_avx2(rgba: &mut [u8], p: &Q12OpticalParams) {
    use core::arch::x86_64::*;

    let len = rgba.len();
    let simd_bytes = len & !31; // 8 RGBA pixels (32 bytes) per vector iteration
    let ptr = rgba.as_mut_ptr();

    let mask_ff = _mm256_set1_epi32(0xFF);
    let alpha_ff = _mm256_set1_epi32(-16_777_216i32); // 0xFF00_0000u32 as i32
    let v_zero = _mm256_setzero_si256();
    let v_255 = _mm256_set1_epi32(255);
    let v_128 = _mm256_set1_epi32(128);
    let v_2048 = _mm256_set1_epi32(2048);

    let m00 = _mm256_set1_epi32(p.m[0]);
    let m01 = _mm256_set1_epi32(p.m[1]);
    let m02 = _mm256_set1_epi32(p.m[2]);
    let m10 = _mm256_set1_epi32(p.m[3]);
    let m11 = _mm256_set1_epi32(p.m[4]);
    let m12 = _mm256_set1_epi32(p.m[5]);
    let m20 = _mm256_set1_epi32(p.m[6]);
    let m21 = _mm256_set1_epi32(p.m[7]);
    let m22 = _mm256_set1_epi32(p.m[8]);
    let b0 = _mm256_set1_epi32(p.b[0] + 2048);
    let b1 = _mm256_set1_epi32(p.b[1] + 2048);
    let b2 = _mm256_set1_epi32(p.b[2] + 2048);

    let mut offset = 0usize;
    while offset < simd_bytes {
        // SAFETY: `offset < simd_bytes` and `simd_bytes = len & !31`, so `ptr.add(offset)` is valid for a 32-byte unaligned load/store within `rgba`.
        let p_ptr = unsafe { ptr.add(offset) }.cast::<__m256i>();
        // SAFETY: Unaligned AVX2 load within the verified 32-byte slice window.
        let raw = unsafe { _mm256_loadu_si256(p_ptr) };

        let sr = _mm256_and_si256(raw, mask_ff);
        let sg = _mm256_and_si256(_mm256_srli_epi32(raw, 8), mask_ff);
        let sb = _mm256_and_si256(_mm256_srli_epi32(raw, 16), mask_ff);

        let (mut r, mut g, mut bl) = if p.has_matrix {
            let r_acc = _mm256_add_epi32(
                _mm256_add_epi32(_mm256_mullo_epi32(m00, sr), _mm256_mullo_epi32(m01, sg)),
                _mm256_add_epi32(_mm256_mullo_epi32(m02, sb), b0),
            );
            let g_acc = _mm256_add_epi32(
                _mm256_add_epi32(_mm256_mullo_epi32(m10, sr), _mm256_mullo_epi32(m11, sg)),
                _mm256_add_epi32(_mm256_mullo_epi32(m12, sb), b1),
            );
            let b_acc = _mm256_add_epi32(
                _mm256_add_epi32(_mm256_mullo_epi32(m20, sr), _mm256_mullo_epi32(m21, sg)),
                _mm256_add_epi32(_mm256_mullo_epi32(m22, sb), b2),
            );
            (
                _mm256_min_epi32(_mm256_max_epi32(_mm256_srai_epi32(r_acc, 12), v_zero), v_255),
                _mm256_min_epi32(_mm256_max_epi32(_mm256_srai_epi32(g_acc, 12), v_zero), v_255),
                _mm256_min_epi32(_mm256_max_epi32(_mm256_srai_epi32(b_acc, 12), v_zero), v_255),
            )
        } else {
            (sr, sg, sb)
        };

        if let Some((tr, tg, tb, a_q, ia_q, multiply)) = p.tint {
            let v_tr = _mm256_set1_epi32(tr);
            let v_tg = _mm256_set1_epi32(tg);
            let v_tb = _mm256_set1_epi32(tb);
            let v_aq = _mm256_set1_epi32(a_q);
            let v_iaq = _mm256_set1_epi32(ia_q);

            if multiply {
                let tr_t = _mm256_add_epi32(_mm256_mullo_epi32(r, v_tr), v_128);
                let mr = _mm256_srai_epi32(_mm256_add_epi32(tr_t, _mm256_srai_epi32(tr_t, 8)), 8);

                let tg_t = _mm256_add_epi32(_mm256_mullo_epi32(g, v_tg), v_128);
                let mg = _mm256_srai_epi32(_mm256_add_epi32(tg_t, _mm256_srai_epi32(tg_t, 8)), 8);

                let tb_t = _mm256_add_epi32(_mm256_mullo_epi32(bl, v_tb), v_128);
                let mb = _mm256_srai_epi32(_mm256_add_epi32(tb_t, _mm256_srai_epi32(tb_t, 8)), 8);

                r = _mm256_srai_epi32(
                    _mm256_add_epi32(
                        _mm256_add_epi32(_mm256_mullo_epi32(r, v_iaq), _mm256_mullo_epi32(mr, v_aq)),
                        v_2048,
                    ),
                    12,
                );
                g = _mm256_srai_epi32(
                    _mm256_add_epi32(
                        _mm256_add_epi32(_mm256_mullo_epi32(g, v_iaq), _mm256_mullo_epi32(mg, v_aq)),
                        v_2048,
                    ),
                    12,
                );
                bl = _mm256_srai_epi32(
                    _mm256_add_epi32(
                        _mm256_add_epi32(_mm256_mullo_epi32(bl, v_iaq), _mm256_mullo_epi32(mb, v_aq)),
                        v_2048,
                    ),
                    12,
                );
            } else {
                let ta_r = _mm256_set1_epi32(tr * a_q + 2048);
                let ta_g = _mm256_set1_epi32(tg * a_q + 2048);
                let ta_b = _mm256_set1_epi32(tb * a_q + 2048);
                r = _mm256_srai_epi32(_mm256_add_epi32(_mm256_mullo_epi32(r, v_iaq), ta_r), 12);
                g = _mm256_srai_epi32(_mm256_add_epi32(_mm256_mullo_epi32(g, v_iaq), ta_g), 12);
                bl = _mm256_srai_epi32(_mm256_add_epi32(_mm256_mullo_epi32(bl, v_iaq), ta_b), 12);
            }

            r = _mm256_min_epi32(_mm256_max_epi32(r, v_zero), v_255);
            g = _mm256_min_epi32(_mm256_max_epi32(g, v_zero), v_255);
            bl = _mm256_min_epi32(_mm256_max_epi32(bl, v_zero), v_255);
        }

        let packed = _mm256_or_si256(
            _mm256_or_si256(r, _mm256_slli_epi32(g, 8)),
            _mm256_or_si256(_mm256_slli_epi32(bl, 16), alpha_ff),
        );
        // SAFETY: `p_ptr` points within the 32-byte aligned remaining window of mutable slice `rgba`.
        unsafe { _mm256_storeu_si256(p_ptr, packed) };
        offset += 32;
    }

    if simd_bytes < len {
        apply_optical_params_scalar(&mut rgba[simd_bytes..], p);
    }
}

#[cfg(target_arch = "aarch64")]
unsafe fn apply_optical_params_neon(rgba: &mut [u8], p: &Q12OpticalParams) {
    use core::arch::aarch64::*;

    let len = rgba.len();
    let simd_bytes = len & !15; // 4 RGBA pixels (16 bytes) per NEON iteration
    let ptr = rgba.as_mut_ptr();

    let mask_ff = unsafe { vdupq_n_u32(0xFF) };
    let alpha_ff = unsafe { vdupq_n_u32(0xFF00_0000) };
    let v_zero = unsafe { vdupq_n_s32(0) };
    let v_255 = unsafe { vdupq_n_s32(255) };
    let v_128 = unsafe { vdupq_n_s32(128) };
    let v_2048 = unsafe { vdupq_n_s32(2048) };

    let m00 = unsafe { vdupq_n_s32(p.m[0]) };
    let m01 = unsafe { vdupq_n_s32(p.m[1]) };
    let m02 = unsafe { vdupq_n_s32(p.m[2]) };
    let m10 = unsafe { vdupq_n_s32(p.m[3]) };
    let m11 = unsafe { vdupq_n_s32(p.m[4]) };
    let m12 = unsafe { vdupq_n_s32(p.m[5]) };
    let m20 = unsafe { vdupq_n_s32(p.m[6]) };
    let m21 = unsafe { vdupq_n_s32(p.m[7]) };
    let m22 = unsafe { vdupq_n_s32(p.m[8]) };
    let b0 = unsafe { vdupq_n_s32(p.b[0] + 2048) };
    let b1 = unsafe { vdupq_n_s32(p.b[1] + 2048) };
    let b2 = unsafe { vdupq_n_s32(p.b[2] + 2048) };

    let mut offset = 0usize;
    while offset < simd_bytes {
        let p_u8 = unsafe { ptr.add(offset) };
        let raw_u8 = unsafe { vld1q_u8(p_u8) };
        let raw = unsafe { vreinterpretq_u32_u8(raw_u8) };

        let sr = unsafe { vreinterpretq_s32_u32(vandq_u32(raw, mask_ff)) };
        let sg = unsafe { vreinterpretq_s32_u32(vandq_u32(vshrq_n_u32(raw, 8), mask_ff)) };
        let sb = unsafe { vreinterpretq_s32_u32(vandq_u32(vshrq_n_u32(raw, 16), mask_ff)) };

        let (mut r, mut g, mut bl) = if p.has_matrix {
            let r_acc = unsafe {
                vaddq_s32(
                    vaddq_s32(vmulq_s32(m00, sr), vmulq_s32(m01, sg)),
                    vaddq_s32(vmulq_s32(m02, sb), b0),
                )
            };
            let g_acc = unsafe {
                vaddq_s32(
                    vaddq_s32(vmulq_s32(m10, sr), vmulq_s32(m11, sg)),
                    vaddq_s32(vmulq_s32(m12, sb), b1),
                )
            };
            let b_acc = unsafe {
                vaddq_s32(
                    vaddq_s32(vmulq_s32(m20, sr), vmulq_s32(m21, sg)),
                    vaddq_s32(vmulq_s32(m22, sb), b2),
                )
            };
            unsafe {
                (
                    vminq_s32(vmaxq_s32(vshrq_n_s32(r_acc, 12), v_zero), v_255),
                    vminq_s32(vmaxq_s32(vshrq_n_s32(g_acc, 12), v_zero), v_255),
                    vminq_s32(vmaxq_s32(vshrq_n_s32(b_acc, 12), v_zero), v_255),
                )
            }
        } else {
            (sr, sg, sb)
        };

        if let Some((tr, tg, tb, a_q, ia_q, multiply)) = p.tint {
            let v_tr = unsafe { vdupq_n_s32(tr) };
            let v_tg = unsafe { vdupq_n_s32(tg) };
            let v_tb = unsafe { vdupq_n_s32(tb) };
            let v_aq = unsafe { vdupq_n_s32(a_q) };
            let v_iaq = unsafe { vdupq_n_s32(ia_q) };

            if multiply {
                let tr_t = unsafe { vaddq_s32(vmulq_s32(r, v_tr), v_128) };
                let mr = unsafe { vshrq_n_s32(vaddq_s32(tr_t, vshrq_n_s32(tr_t, 8)), 8) };

                let tg_t = unsafe { vaddq_s32(vmulq_s32(g, v_tg), v_128) };
                let mg = unsafe { vshrq_n_s32(vaddq_s32(tg_t, vshrq_n_s32(tg_t, 8)), 8) };

                let tb_t = unsafe { vaddq_s32(vmulq_s32(bl, v_tb), v_128) };
                let mb = unsafe { vshrq_n_s32(vaddq_s32(tb_t, vshrq_n_s32(tb_t, 8)), 8) };

                r = unsafe {
                    vshrq_n_s32(
                        vaddq_s32(vaddq_s32(vmulq_s32(r, v_iaq), vmulq_s32(mr, v_aq)), v_2048),
                        12,
                    )
                };
                g = unsafe {
                    vshrq_n_s32(
                        vaddq_s32(vaddq_s32(vmulq_s32(g, v_iaq), vmulq_s32(mg, v_aq)), v_2048),
                        12,
                    )
                };
                bl = unsafe {
                    vshrq_n_s32(
                        vaddq_s32(vaddq_s32(vmulq_s32(bl, v_iaq), vmulq_s32(mb, v_aq)), v_2048),
                        12,
                    )
                };
            } else {
                let ta_r = unsafe { vdupq_n_s32(tr * a_q + 2048) };
                let ta_g = unsafe { vdupq_n_s32(tg * a_q + 2048) };
                let ta_b = unsafe { vdupq_n_s32(tb * a_q + 2048) };
                r = unsafe { vshrq_n_s32(vaddq_s32(vmulq_s32(r, v_iaq), ta_r), 12) };
                g = unsafe { vshrq_n_s32(vaddq_s32(vmulq_s32(g, v_iaq), ta_g), 12) };
                bl = unsafe { vshrq_n_s32(vaddq_s32(vmulq_s32(bl, v_iaq), ta_b), 12) };
            }

            r = unsafe { vminq_s32(vmaxq_s32(r, v_zero), v_255) };
            g = unsafe { vminq_s32(vmaxq_s32(g, v_zero), v_255) };
            bl = unsafe { vminq_s32(vmaxq_s32(bl, v_zero), v_255) };
        }

        let ru = unsafe { vreinterpretq_u32_s32(r) };
        let gu = unsafe { vreinterpretq_u32_s32(g) };
        let bu = unsafe { vreinterpretq_u32_s32(bl) };
        let packed = unsafe {
            vorrq_u32(
                vorrq_u32(ru, vshlq_n_u32(gu, 8)),
                vorrq_u32(vshlq_n_u32(bu, 16), alpha_ff),
            )
        };
        unsafe { vst1q_u8(p_u8, vreinterpretq_u8_u32(packed)) };
        offset += 16;
    }

    if simd_bytes < len {
        apply_optical_params_scalar(&mut rgba[simd_bytes..], p);
    }
}

/// Dispatches to AVX2 on `x86_64` (runtime detected), NEON on `aarch64`, or scalar fallback.
pub fn apply_optical_matrix_and_tint_rgba(rgba: &mut [u8], p: &Q12OpticalParams) {
    let valid_len = rgba.len() & !3;
    if valid_len == 0 || (!p.has_matrix && p.tint.is_none()) {
        return;
    }
    let slice = &mut rgba[..valid_len];

    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") && slice.len() >= 32 {
            // SAFETY: runtime AVX2 support verified above and slice length is a multiple of 4.
            unsafe { apply_optical_params_avx2(slice, p) };
            return;
        }
    }

    #[cfg(target_arch = "aarch64")]
    {
        if slice.len() >= 16 {
            // SAFETY: NEON is mandatory baseline on all aarch64 targets.
            unsafe { apply_optical_params_neon(slice, p) };
            return;
        }
    }

    apply_optical_params_scalar(slice, p);
}

/// Fast RGBA -> RGB white-background blend with an 8-pixel opaque block fast-path
/// (AVX2 on `x86_64`, NEON on `aarch64`) and exact division-free translucent fallback.
pub fn rgba_to_rgb_white_bg_fast(rgba: &[u8], pixel_count: usize) -> Vec<u8> {
    let mut rgb = vec![255u8; pixel_count * 3];
    let mut i = 0usize;

    #[cfg(target_arch = "x86_64")]
    if std::arch::is_x86_feature_detected!("avx2") && pixel_count >= 8 {
        // SAFETY: AVX2 checked at runtime; bounds checked by `i + 8 <= pixel_count`.
        unsafe {
            use core::arch::x86_64::*;
            let alpha_mask = _mm256_set1_epi32(-16_777_216i32); // 0xFF00_0000
            let src_ptr = rgba.as_ptr();
            while i + 8 <= pixel_count {
                let s_off = i * 4;
                let block = _mm256_loadu_si256(src_ptr.add(s_off).cast::<__m256i>());
                // _mm256_testc_si256(a, b) returns 1 iff (a & b) == b (all 8 alpha bytes == 0xFF)
                if _mm256_testc_si256(block, alpha_mask) == 1 {
                    let d_off = i * 3;
                    for k in 0..8 {
                        let sp = s_off + k * 4;
                        let dp = d_off + k * 3;
                        rgb[dp] = rgba[sp];
                        rgb[dp + 1] = rgba[sp + 1];
                        rgb[dp + 2] = rgba[sp + 2];
                    }
                    i += 8;
                } else {
                    for k in 0..8 {
                        blend_one_pixel_white(&rgba[s_off + k * 4..], &mut rgb[(i + k) * 3..]);
                    }
                    i += 8;
                }
            }
        }
    }

    #[cfg(target_arch = "aarch64")]
    if pixel_count >= 8 {
        // SAFETY: NEON baseline on aarch64; bounds checked by `i + 8 <= pixel_count`.
        unsafe {
            use core::arch::aarch64::*;
            let src_ptr = rgba.as_ptr();
            let dst_ptr = rgb.as_mut_ptr();
            while i + 8 <= pixel_count {
                let s_off = i * 4;
                let lanes = vld4_u8(src_ptr.add(s_off));
                if vminv_u8(lanes.3) == 255 {
                    let rgb_lanes = uint8x8x3_t(lanes.0, lanes.1, lanes.2);
                    vst3_u8(dst_ptr.add(i * 3), rgb_lanes);
                    i += 8;
                } else {
                    for k in 0..8 {
                        blend_one_pixel_white(&rgba[s_off + k * 4..], &mut rgb[(i + k) * 3..]);
                    }
                    i += 8;
                }
            }
        }
    }

    while i < pixel_count {
        blend_one_pixel_white(&rgba[i * 4..], &mut rgb[i * 3..]);
        i += 1;
    }

    rgb
}

#[inline(always)]
fn blend_one_pixel_white(src_px: &[u8], dst_rgb: &mut [u8]) {
    let a = src_px[3];
    if a == 255 {
        dst_rgb[0] = src_px[0];
        dst_rgb[1] = src_px[1];
        dst_rgb[2] = src_px[2];
    } else if a > 0 {
        let au = a as i32;
        let inv = 255 - au;
        dst_rgb[0] = div255_exact(src_px[0] as i32 * au + 255 * inv) as u8;
        dst_rgb[1] = div255_exact(src_px[1] as i32 * au + 255 * inv) as u8;
        dst_rgb[2] = div255_exact(src_px[2] as i32 * au + 255 * inv) as u8;
    }
}

/// Precomputed 3 KB L1-resident lookup table converting `u8` RGB rows directly into
/// planar `NCHW` `f32` tensors with zero per-pixel floating-point arithmetic.
pub fn normalize_rgb_to_nchw_f32(
    resized_rgb: &[u8],
    content_w: usize,
    content_h: usize,
    det_w: usize,
    det_h: usize,
    mean: [f32; 3],
    std: [f32; 3],
) -> Vec<f32> {
    let hw = det_w * det_h;
    let mut nchw = vec![0.0f32; 3 * hw];

    let mut lut = [[0.0f32; 256]; 3];
    for ch in 0..3 {
        let inv_std = 1.0 / std[ch];
        for (v, slot) in lut[ch].iter_mut().enumerate() {
            *slot = (v as f32 * (1.0 / 255.0) - mean[ch]) * inv_std;
        }
        let white_val = lut[ch][255];
        nchw[ch * hw..(ch + 1) * hw].fill(white_val);
    }

    let (r_plane, rest) = nchw.split_at_mut(hw);
    let (g_plane, b_plane) = rest.split_at_mut(hw);
    let lut_r = &lut[0];
    let lut_g = &lut[1];
    let lut_b = &lut[2];

    for y in 0..content_h {
        let src_row = &resized_rgb[y * content_w * 3..(y + 1) * content_w * 3];
        let dst_off = y * det_w;
        let r_row = &mut r_plane[dst_off..dst_off + content_w];
        let g_row = &mut g_plane[dst_off..dst_off + content_w];
        let b_row = &mut b_plane[dst_off..dst_off + content_w];

        let mut x = 0usize;
        while x + 4 <= content_w {
            let s = x * 3;
            r_row[x] = lut_r[src_row[s] as usize];
            g_row[x] = lut_g[src_row[s + 1] as usize];
            b_row[x] = lut_b[src_row[s + 2] as usize];

            r_row[x + 1] = lut_r[src_row[s + 3] as usize];
            g_row[x + 1] = lut_g[src_row[s + 4] as usize];
            b_row[x + 1] = lut_b[src_row[s + 5] as usize];

            r_row[x + 2] = lut_r[src_row[s + 6] as usize];
            g_row[x + 2] = lut_g[src_row[s + 7] as usize];
            b_row[x + 2] = lut_b[src_row[s + 8] as usize];

            r_row[x + 3] = lut_r[src_row[s + 9] as usize];
            g_row[x + 3] = lut_g[src_row[s + 10] as usize];
            b_row[x + 3] = lut_b[src_row[s + 11] as usize];
            x += 4;
        }
        while x < content_w {
            let s = x * 3;
            r_row[x] = lut_r[src_row[s] as usize];
            g_row[x] = lut_g[src_row[s + 1] as usize];
            b_row[x] = lut_b[src_row[s + 2] as usize];
            x += 1;
        }
    }

    nchw
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn div255_exact_matches_reference_division_for_entire_domain() {
        for v in 0..=65025 {
            assert_eq!(div255_exact(v), (v + 127) / 255, "mismatch at v={v}");
        }
    }

    #[test]
    fn simd_optical_shader_is_bit_identical_to_scalar_across_presets_and_tails() {
        let presets = [
            // Warm sepia + multiply cream tint
            Q12OpticalParams {
                has_matrix: true,
                m: [3810, 1258, 310, 572, 3441, 275, 446, 875, 3781],
                b: [41, 41, 41],
                tint: Some((246, 241, 227, 1434, 4096 - 1434, true)),
            },
            // Smart dark invert + hue-rotate + sepia (negative matrix entries + positive bias)
            Q12OpticalParams {
                has_matrix: true,
                m: [-3350, -220, -90, -180, -3410, -110, -250, -310, -3220],
                b: [952_000, 952_000, 952_000],
                tint: None,
            },
            // Tint-only normal blend
            Q12OpticalParams {
                has_matrix: false,
                m: [4096, 0, 0, 0, 4096, 0, 0, 0, 4096],
                b: [0, 0, 0],
                tint: Some((200, 150, 90, 2048, 2048, false)),
            },
        ];

        for pixel_count in [1usize, 3, 7, 8, 15, 16, 31, 32, 65, 257] {
            let mut seed = 0x9E37_79B9u32 ^ (pixel_count as u32);
            let mut base = vec![0u8; pixel_count * 4];
            for b in &mut base {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                *b = (seed >> 24) as u8;
            }
            for preset in &presets {
                let mut expected = base.clone();
                let mut actual = base.clone();
                apply_optical_params_scalar(&mut expected, preset);
                apply_optical_matrix_and_tint_rgba(&mut actual, preset);
                assert_eq!(
                    actual, expected,
                    "SIMD diverged from scalar at pixel_count={pixel_count}, preset={preset:?}"
                );
            }
        }
    }

    #[test]
    fn rgba_to_rgb_white_bg_fast_matches_reference_on_opaque_and_translucent_blocks() {
        let mut rgba = Vec::new();
        // First 16 pixels opaque, next 16 mixed alpha, next 5 tail
        for i in 0..37u8 {
            let a = if i < 16 {
                255
            } else if i % 3 == 0 {
                0
            } else {
                i.wrapping_mul(17)
            };
            rgba.extend_from_slice(&[i.wrapping_mul(7), i.wrapping_mul(13), 250u8.wrapping_sub(i), a]);
        }
        let got = rgba_to_rgb_white_bg_fast(&rgba, 37);
        let mut exp = vec![255u8; 37 * 3];
        for i in 0..37 {
            let s = i * 4;
            let d = i * 3;
            let a = rgba[s + 3];
            if a == 255 {
                exp[d..d + 3].copy_from_slice(&rgba[s..s + 3]);
            } else if a > 0 {
                let au = a as u32;
                let inv = 255 - au;
                exp[d] = ((rgba[s] as u32 * au + 255 * inv + 127) / 255) as u8;
                exp[d + 1] = ((rgba[s + 1] as u32 * au + 255 * inv + 127) / 255) as u8;
                exp[d + 2] = ((rgba[s + 2] as u32 * au + 255 * inv + 127) / 255) as u8;
            }
        }
        assert_eq!(got, exp);
    }

    #[test]
    fn normalize_rgb_to_nchw_f32_matches_reference_formula() {
        let mean = [0.485f32, 0.456, 0.406];
        let std = [0.229f32, 0.224, 0.225];
        let content_w = 11usize;
        let content_h = 5usize;
        let det_w = 32usize;
        let det_h = 32usize;
        let rgb: Vec<u8> = (0..(content_w * content_h * 3))
            .map(|i| ((i * 37 + 19) & 0xFF) as u8)
            .collect();
        let got = normalize_rgb_to_nchw_f32(&rgb, content_w, content_h, det_w, det_h, mean, std);
        let hw = det_w * det_h;
        for y in 0..det_h {
            for x in 0..det_w {
                for ch in 0..3 {
                    let exp = if x < content_w && y < content_h {
                        (rgb[(y * content_w + x) * 3 + ch] as f32 / 255.0 - mean[ch]) / std[ch]
                    } else {
                        (1.0 - mean[ch]) / std[ch]
                    };
                    let diff = (got[ch * hw + y * det_w + x] - exp).abs();
                    assert!(diff < 1e-5, "diff={diff} at ({x},{y},ch={ch})");
                }
            }
        }
    }
}
