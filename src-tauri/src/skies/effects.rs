//! HLSL sky effect sources and Classic / AdvSky shader template builders.

use super::{cubemap, gif};
use anyhow::Result;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug)]
pub struct SkyShaderOptions {
    pub brightness: f32,
    pub rotation_speed: f32,
    pub animated: bool,
    pub animation_speed: f32,
    pub horizon_tint: [f32; 3],
    pub horizon_tint_mix: f32,
}

impl Default for SkyShaderOptions {
    fn default() -> Self {
        Self {
            brightness: 1.0,
            rotation_speed: 0.0,
            animated: true,
            animation_speed: 1.0,
            horizon_tint: [8.0 / 255.0, 27.0 / 255.0, 41.0 / 255.0],
            horizon_tint_mix: 0.16,
        }
    }
}

const PIXEL: &str = include_str!("hlsl/pixel.hlsl");
const VERTEX: &str = include_str!("hlsl/vertex.hlsl");
const CLASSIC_PIXEL: &str = include_str!("hlsl/classic_pixel.hlsl");
const CLASSIC_VERTEX: &str = include_str!("hlsl/classic_vertex.hlsl");

pub struct EffectSrc {
    pub functions: String,
    pub pixel: String,
    /// `None` leaves Roblox's vertex shader in place for AdvSky.
    pub vertex: Option<&'static str>,
    pub defaults: BTreeMap<&'static str, f32>,
}

pub fn aurora() -> EffectSrc {
    EffectSrc {
        functions: include_str!("hlsl/aurora_functions.hlsl").to_string(),
        pixel: include_str!("hlsl/aurora_effect.hlsl").to_string(),
        vertex: None,
        defaults: map(&[
            ("SPEED", 0.58),
            ("TOP", 64.0),
            ("DIM", 0.0),
            ("GLOW", 1.0),
            ("STARS", 0.85),
        ]),
    }
}

pub fn eclipse() -> EffectSrc {
    EffectSrc {
        functions: include_str!("hlsl/eclipse_functions.hlsl").to_string(),
        pixel: include_str!("hlsl/eclipse_effect.hlsl").to_string(),
        vertex: None,
        defaults: map(&[("LEVEL", 1.0)]),
    }
}

pub fn nebula() -> EffectSrc {
    EffectSrc {
        functions: include_str!("hlsl/nebula_functions.hlsl").to_string(),
        pixel: include_str!("hlsl/nebula_effect.hlsl").to_string(),
        vertex: None,
        defaults: map(&[("GLOW", 1.0)]),
    }
}

pub fn dusk() -> EffectSrc {
    EffectSrc {
        functions: include_str!("hlsl/dusk_functions.hlsl").to_string(),
        pixel: include_str!("hlsl/dusk_effect.hlsl").to_string(),
        vertex: None,
        defaults: map(&[("LEVEL", 1.0)]),
    }
}

pub fn crimson() -> EffectSrc {
    EffectSrc {
        functions: include_str!("hlsl/crimson_functions.hlsl").to_string(),
        pixel: include_str!("hlsl/crimson_effect.hlsl").to_string(),
        vertex: None,
        defaults: map(&[("LEVEL", 1.0)]),
    }
}

pub fn daylight() -> EffectSrc {
    EffectSrc {
        functions: include_str!("hlsl/daylight_functions.hlsl").to_string(),
        pixel: include_str!("hlsl/daylight_effect.hlsl").to_string(),
        vertex: None,
        defaults: map(&[("LEVEL", 1.0)]),
    }
}

pub fn custom_frames(frames: &[Vec<u8>]) -> Result<EffectSrc> {
    gif::make_from_image_frames(frames)
}

pub fn custom_cubemap(faces: &[Vec<u8>; 6]) -> Result<EffectSrc> {
    cubemap::make_from_cubemap_faces(faces)
}

fn map(pairs: &[(&'static str, f32)]) -> BTreeMap<&'static str, f32> {
    pairs.iter().copied().collect()
}

fn defines(defaults: &BTreeMap<&'static str, f32>, flags: &[(&str, i32)]) -> String {
    let mut out = String::new();
    for (key, value) in defaults {
        out.push_str(&format!("#define {key} {value:.6}\n"));
    }
    for (key, value) in flags {
        out.push_str(&format!("#define {key} {value}\n"));
    }
    out
}

fn motion_defines(opts: SkyShaderOptions) -> String {
    let bright = opts.brightness.clamp(0.25, 2.5);
    let rot_rad = opts.rotation_speed.clamp(0.0, 60.0).to_radians();
    let has_rot = i32::from(rot_rad > 0.001);
    let animate_sky = i32::from(opts.animated);
    let speed = opts.animation_speed.clamp(0.25, 4.0);
    let (anim_cycles, anim_amp) = if speed < 1.0 {
        (1, speed)
    } else {
        let cyc = (speed.round() as i32).clamp(1, 4);
        (cyc, (speed / cyc as f32).clamp(0.75, 1.25))
    };
    let tint_mix = opts.horizon_tint_mix.clamp(0.0, 0.5);
    let has_tint = i32::from(tint_mix > 0.001);
    let tr = opts.horizon_tint[0].clamp(0.0, 1.0);
    let tg = opts.horizon_tint[1].clamp(0.0, 1.0);
    let tb = opts.horizon_tint[2].clamp(0.0, 1.0);

    format!(
        "#define BRIGHTNESS {bright:.6}\n\
#define HAS_ROTATION {has_rot}\n\
#define ROT_SPEED {rot_rad:.6}\n\
#define ANIMATE_SKY {animate_sky}\n\
#define ANIM_CYCLES {anim_cycles}.0\n\
#define ANIM_AMP {anim_amp:.6}\n\
#define HAS_HORIZON_TINT {has_tint}\n\
#define HORIZON_TINT_R {tr:.6}\n\
#define HORIZON_TINT_G {tg:.6}\n\
#define HORIZON_TINT_B {tb:.6}\n\
#define HORIZON_TINT_MIX {tint_mix:.6}\n"
    )
}

pub fn pixel_source(name: &str, effect: &EffectSrc, opts: SkyShaderOptions) -> String {
    let text = PIXEL
        .replace("@FUNCTIONS@", &effect.functions)
        .replace("@EFFECT@", &effect.pixel);
    let head = defines(
        &effect.defaults,
        &[
            ("RGBE", i32::from(name.contains("RGBE"))),
            ("LINEAR", i32::from(name.contains("Linear"))),
            ("ENV", i32::from(name.contains("Env"))),
            ("HAS_EFFECT", 1),
        ],
    ) + &motion_defines(opts);
    head + &text
}

pub fn vertex_source(effect: &EffectSrc) -> Option<String> {
    let move_body = effect.vertex?;
    Some(defines(&effect.defaults, &[]) + &VERTEX.replace("@MOVE@", move_body))
}

/// Classic sky pixel shader (`SkyFS`, `SkyLinearFS`, `SkyRGBEFS`, etc.) drawn in games
/// without an Atmosphere instance (including RIVALS maps).
pub fn classic_pixel_source(name: &str, effect: &EffectSrc, opts: SkyShaderOptions) -> String {
    let linear = name.contains("Linear");
    let text = CLASSIC_PIXEL
        .replace("@FUNCTIONS@", &effect.functions)
        .replace("@EFFECT@", &effect.pixel);
    let head = defines(
        &effect.defaults,
        &[
            ("RGBE", i32::from(name.contains("RGBE"))),
            ("LINEAR", i32::from(linear)),
            ("VCOLOR", i32::from(!linear || name.contains("VColor"))),
            ("ENV", 0),
            ("HAS_EFFECT", 1),
        ],
    ) + &motion_defines(opts);
    head + &text
}

/// Classic sky vertex shader (`SkyVS`), replaced so pixel shaders receive world direction & localDir.
pub fn classic_vertex_source(effect: &EffectSrc) -> String {
    defines(&effect.defaults, &[]) + &CLASSIC_VERTEX.replace("@MOVE@", effect.vertex.unwrap_or("return position;"))
}
