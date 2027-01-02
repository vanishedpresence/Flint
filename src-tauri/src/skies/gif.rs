//! Embeds multi-frame custom sky sequences inside an HLSL shader lookup table
//! with adaptive spatial resolution, Lanczos3 resampling, and 4x4 Bayer dithering.

use super::effects::EffectSrc;
use anyhow::{bail, Context, Result};
use image::imageops::FilterType;
use image::{AnimationDecoder, RgbaImage};
use std::collections::{BTreeMap, HashMap};
use std::io::Cursor;

const LIMIT: usize = 4096;
const FUNCTIONS: &str = include_str!("hlsl/gif_functions.hlsl");
const EFFECT: &str = include_str!("hlsl/gif_effect.hlsl");

const BAYER_4X4: [[i32; 4]; 4] = [
    [-8, 0, -6, 2],
    [4, -4, 6, -2],
    [-5, 3, -7, 1],
    [7, -1, 5, -3],
];

fn choose_gif_budget(raw_frame_count: usize) -> (usize, usize, usize) {
    // 256 uint32 palette words + up to 16,128 index uint32 words = 64,512 pixel bytes max
    match raw_frame_count {
        0 | 1 => (1, 320, 160),   // 51,200 px
        2 => (2, 240, 120),       // 57,600 px
        3..=4 => (4, 176, 88),    // 61,952 px
        5..=6 => (6, 144, 72),    // 62,208 px
        7..=8 => (8, 124, 62),    // 61,504 px
        9..=10 => (10, 112, 56),  // 62,720 px
        _ => (12, 100, 50),       // 60,000 px
    }
}

/// Builds a shader effect from raw encoded image frames (PNG/JPEG/WebP or single animated GIF).
pub fn make_from_image_frames(frames: &[Vec<u8>]) -> Result<EffectSrc> {
    if frames.is_empty() {
        bail!("No custom skybox frames supplied for shader compilation.");
    }

    let mut raw_source: Vec<RgbaImage> = Vec::new();
    if frames.len() == 1 && frames[0].starts_with(b"GIF8") {
        let decoder =
            image::codecs::gif::GifDecoder::new(Cursor::new(&frames[0])).context("decoding GIF")?;
        for frame in decoder.into_frames() {
            let frame = frame.context("reading GIF frame")?;
            raw_source.push(frame.into_buffer());
            if raw_source.len() >= 240 {
                break;
            }
        }
    } else {
        for raw in frames.iter().take(240) {
            if let Ok(img) = image::load_from_memory(raw) {
                raw_source.push(img.to_rgba8());
            }
        }
    }

    if raw_source.is_empty() {
        bail!("Could not decode any custom skybox frames.");
    }

    let (target_frames, width, height) = choose_gif_budget(raw_source.len());
    let picked_indices: Vec<usize> = if target_frames == 1 || raw_source.len() == 1 {
        vec![0]
    } else {
        (0..target_frames)
            .map(|i| {
                ((i as f32) * (raw_source.len() - 1) as f32 / (target_frames - 1) as f32).round()
                    as usize
            })
            .collect()
    };

    let mut sheet = Vec::with_capacity(width * height * target_frames * 3);
    for &idx in &picked_indices {
        let resized = image::imageops::resize(
            &raw_source[idx.min(raw_source.len() - 1)],
            width as u32,
            height as u32,
            FilterType::Lanczos3,
        );
        for pixel in resized.pixels() {
            let alpha = f32::from(pixel[3]) / 255.0;
            for channel in 0..3 {
                sheet.push((f32::from(pixel[channel]) * alpha).round() as u8);
            }
        }
    }

    let (palette, indices) = quantize_palette(&sheet, 256, width, height);
    let words = pack_table(&palette, &indices)?;
    let row_count = words.len() / 4;
    let rows = words
        .chunks_exact(4)
        .map(|row| format!("    uint4({}u, {}u, {}u, {}u)", row[0], row[1], row[2], row[3]))
        .collect::<Vec<_>>()
        .join(",\n");

    let functions = FUNCTIONS
        .replace("@ROWS@", &row_count.to_string())
        .replace("@TABLE@", &rows);

    let mut defaults = BTreeMap::new();
    defaults.insert("FRAMES", picked_indices.len() as f32);
    defaults.insert("WIDE", width as f32);
    defaults.insert("HIGH", height as f32);
    defaults.insert("TOP", 90.0);
    defaults.insert("DIM", 0.0);
    defaults.insert("GLOW", 1.0);

    Ok(EffectSrc {
        functions,
        pixel: EFFECT.to_string(),
        vertex: None,
        defaults,
    })
}

pub(super) fn quantize_palette(
    rgb: &[u8],
    colours: usize,
    width: usize,
    height: usize,
) -> (Vec<[u8; 3]>, Vec<u8>) {
    // 6-bit per channel key with exact 8-bit weighted RGB accumulators
    #[derive(Clone, Copy)]
    struct Bucket {
        key: u32,
        weight: u64,
        sum_r: u64,
        sum_g: u64,
        sum_b: u64,
    }

    let key = |c: &[u8]| -> u32 {
        (u32::from(c[0] >> 2) << 12) | (u32::from(c[1] >> 2) << 6) | u32::from(c[2] >> 2)
    };
    let mut hist: HashMap<u32, Bucket> = HashMap::new();
    for c in rgb.chunks_exact(3) {
        let k = key(c);
        let b = hist.entry(k).or_insert(Bucket {
            key: k,
            weight: 0,
            sum_r: 0,
            sum_g: 0,
            sum_b: 0,
        });
        b.weight += 1;
        b.sum_r += u64::from(c[0]);
        b.sum_g += u64::from(c[1]);
        b.sum_b += u64::from(c[2]);
    }

    let split = |k: u32| -> [i32; 3] {
        [
            ((k >> 12) & 63) as i32,
            ((k >> 6) & 63) as i32,
            (k & 63) as i32,
        ]
    };
    let mut boxes: Vec<Vec<Bucket>> = vec![hist.into_values().collect()];

    while boxes.len() < colours {
        let mut best: Option<(usize, usize, i64)> = None;
        for (at, entries) in boxes.iter().enumerate() {
            if entries.len() < 2 {
                continue;
            }
            for channel in 0..3 {
                let low = entries.iter().map(|e| split(e.key)[channel]).min().unwrap();
                let high = entries.iter().map(|e| split(e.key)[channel]).max().unwrap();
                let weight: i64 = entries.iter().map(|e| e.weight as i64).sum();
                let score = i64::from(high - low) * weight;
                if high > low && best.map_or(true, |b| score > b.2) {
                    best = Some((at, channel, score));
                }
            }
        }
        let Some((at, channel, _)) = best else {
            break;
        };
        let mut entries = boxes.swap_remove(at);
        entries.sort_by_key(|e| split(e.key)[channel]);
        let total: u64 = entries.iter().map(|e| e.weight).sum();
        let mut running = 0u64;
        let mut cut = 1;
        for (i, e) in entries.iter().enumerate() {
            running += e.weight;
            if running * 2 >= total {
                cut = (i + 1).clamp(1, entries.len() - 1);
                break;
            }
        }
        let upper = entries.split_off(cut);
        boxes.push(entries);
        boxes.push(upper);
    }

    let mut palette: Vec<[u8; 3]> = boxes
        .iter()
        .map(|entries| {
            let total: u64 = entries.iter().map(|e| e.weight).sum::<u64>().max(1);
            let sr: u64 = entries.iter().map(|e| e.sum_r).sum();
            let sg: u64 = entries.iter().map(|e| e.sum_g).sum();
            let sb: u64 = entries.iter().map(|e| e.sum_b).sum();
            [(sr / total) as u8, (sg / total) as u8, (sb / total) as u8]
        })
        .collect();

    while palette.len() < colours {
        palette.push([0, 0, 0]);
    }

    let mut nearest: HashMap<u32, u8> = HashMap::new();
    let frame_px = (width * height).max(1);
    let mut indices = Vec::with_capacity(rgb.len() / 3);

    for (px_idx, c) in rgb.chunks_exact(3).enumerate() {
        let local = px_idx % frame_px;
        let x = local % width;
        let y = local / width;
        let bayer = BAYER_4X4[y & 3][x & 3];
        let dr = (i32::from(c[0]) + bayer).clamp(0, 255) as u8;
        let dg = (i32::from(c[1]) + bayer).clamp(0, 255) as u8;
        let db = (i32::from(c[2]) + bayer).clamp(0, 255) as u8;
        let dithered = [dr, dg, db];
        let k = ((u32::from(dr >> 2)) << 12) | ((u32::from(dg >> 2)) << 6) | u32::from(db >> 2);
        let idx = *nearest.entry(k).or_insert_with(|| {
            let mut best = 0usize;
            let mut best_distance = i32::MAX;
            for (i, colour) in palette.iter().enumerate() {
                let r_diff = i32::from(dithered[0]) - i32::from(colour[0]);
                let g_diff = i32::from(dithered[1]) - i32::from(colour[1]);
                let b_diff = i32::from(dithered[2]) - i32::from(colour[2]);
                let distance = r_diff * r_diff + g_diff * g_diff + b_diff * b_diff;
                if distance < best_distance {
                    best_distance = distance;
                    best = i;
                }
            }
            best as u8
        });
        indices.push(idx);
    }

    (palette, indices)
}

pub(super) fn pack_table(palette: &[[u8; 3]], indices: &[u8]) -> Result<Vec<u32>> {
    let mut colours: Vec<u32> = palette
        .iter()
        .map(|c| u32::from(c[0]) | (u32::from(c[1]) << 8) | (u32::from(c[2]) << 16))
        .collect();
    colours.resize(256, 0);

    let mut pixels = indices.to_vec();
    while pixels.len() % 4 != 0 {
        pixels.push(0);
    }

    let mut packed: Vec<u32> = pixels
        .chunks_exact(4)
        .map(|p| {
            u32::from(p[0])
                | (u32::from(p[1]) << 8)
                | (u32::from(p[2]) << 16)
                | (u32::from(p[3]) << 24)
        })
        .collect();

    let mut words = colours;
    words.append(&mut packed);
    while words.len() % 4 != 0 {
        words.push(0);
    }

    if words.len() / 4 > LIMIT {
        bail!(
            "Shader lookup table exceeds limit: {} rows > {LIMIT}",
            words.len() / 4
        );
    }
    Ok(words)
}
