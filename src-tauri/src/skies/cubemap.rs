//! Embeds custom 6-face cubemap skybox textures inside an HLSL shader lookup table
//! so custom skyboxes override ALL skies in the Roblox client.

use super::effects::EffectSrc;
use super::gif::{quantize_palette, pack_table};
use anyhow::{bail, Result};
use image::imageops::FilterType;
use image::RgbaImage;
use std::collections::BTreeMap;

const FUNCTIONS: &str = include_str!("hlsl/cubemap_functions.hlsl");
const EFFECT: &str = include_str!("hlsl/cubemap_effect.hlsl");
const FACE_SIZE: usize = 64;

/// Face order: [ft, bk, rt, lf, up, dn]
pub fn make_from_cubemap_faces(faces: &[Vec<u8>; 6]) -> Result<EffectSrc> {
    let mut decoded: [Option<RgbaImage>; 6] = [None, None, None, None, None, None];
    let mut fallback: Option<RgbaImage> = None;

    for (idx, raw) in faces.iter().enumerate() {
        if raw.is_empty() {
            continue;
        }
        if let Ok(img) = image::load_from_memory(raw) {
            let resized = image::imageops::resize(
                &img.to_rgba8(),
                FACE_SIZE as u32,
                FACE_SIZE as u32,
                FilterType::Triangle,
            );
            if fallback.is_none() {
                fallback = Some(resized.clone());
            }
            decoded[idx] = Some(resized);
        }
    }

    let Some(default_img) = fallback else {
        bail!("Could not decode any custom skybox cubemap face images.");
    };

    let mut sheet = Vec::with_capacity(FACE_SIZE * FACE_SIZE * 6 * 3);
    for slot in &decoded {
        let face = slot.as_ref().unwrap_or(&default_img);
        for pixel in face.pixels() {
            sheet.push(pixel[0]);
            sheet.push(pixel[1]);
            sheet.push(pixel[2]);
        }
    }

    let (palette, indices) = quantize_palette(&sheet, 256, FACE_SIZE, FACE_SIZE);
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
    defaults.insert("FACE_SIZE", FACE_SIZE as f32);

    Ok(EffectSrc {
        functions,
        pixel: EFFECT.to_string(),
        vertex: None,
        defaults,
    })
}
