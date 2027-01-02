//! Direct3D11 HLSL animated skybox shader compiler & pack patcher.

#[cfg(windows)]
mod cubemap;
#[cfg(windows)]
mod d3d;
#[cfg(windows)]
mod effects;
#[cfg(windows)]
mod gif;
#[cfg(windows)]
mod install;
#[cfg(windows)]
mod pack;

use anyhow::Result;
use tracing::{info, warn};

pub fn parse_hex_color(raw: &str) -> [f32; 3] {
    let hex = raw.trim().trim_start_matches('#');
    if hex.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&hex[0..2], 16),
            u8::from_str_radix(&hex[2..4], 16),
            u8::from_str_radix(&hex[4..6], 16),
        ) {
            return [r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0];
        }
    }
    [8.0 / 255.0, 27.0 / 255.0, 41.0 / 255.0]
}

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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Aurora,
    Eclipse,
    Nebula,
    Dusk,
    Crimson,
    Daylight,
    CustomFrames,
    CustomCubemap,
    Off,
}

impl Effect {
    pub fn from_shader_id(id: &str) -> Self {
        match id.trim().to_ascii_lowercase().as_str() {
            "aurora" => Effect::Aurora,
            "eclipse" | "solar_eclipse" => Effect::Eclipse,
            "nebula" | "celestial_nebula" => Effect::Nebula,
            "dusk" | "alpine_dusk" => Effect::Dusk,
            "crimson" | "crimson_void" => Effect::Crimson,
            "daylight" | "alpine_daylight" | "clear_daylight" => Effect::Daylight,
            "custom" => Effect::CustomFrames,
            "custom_cubemap" | "cubemap" => Effect::CustomCubemap,
            "off" | "none" | "vanilla" | "" => Effect::Off,
            _ => Effect::Off,
        }
    }

    #[cfg(windows)]
    fn key(self) -> &'static str {
        match self {
            Effect::Aurora => "aurora",
            Effect::Eclipse => "eclipse",
            Effect::Nebula => "nebula",
            Effect::Dusk => "dusk",
            Effect::Crimson => "crimson",
            Effect::Daylight => "daylight",
            Effect::CustomFrames => "custom_frames",
            Effect::CustomCubemap => "custom_cubemap",
            Effect::Off => "off",
        }
    }
}

/// Dispatches `--sky-compile-worker` worker subprocess when invoked as one.
pub fn compile_worker() -> Option<i32> {
    #[cfg(windows)]
    {
        pack::worker_main()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[derive(Debug, Clone)]
pub struct SkyShaderApplyResult {
    pub patched_packs: usize,
    pub closed_roblox: bool,
    pub effect_name: String,
    pub error: Option<String>,
}

/// Compiles & installs the requested HLSL shader into `shaders_d3d11.pack` across
/// all Roblox / Bloxstrap / Fishstrap / Voidstrap installs.
/// Compiles shaders BEFORE closing `RobloxPlayerBeta.exe` so a compile error leaves Roblox running.
pub fn apply(
    effect: Effect,
    custom_frames: &[Vec<u8>],
    cubemap_faces: &[Vec<u8>; 6],
    options: SkyShaderOptions,
) -> SkyShaderApplyResult {
    #[cfg(not(windows))]
    {
        let _ = (effect, custom_frames, cubemap_faces, options);
        SkyShaderApplyResult {
            patched_packs: 0,
            closed_roblox: false,
            effect_name: "unsupported".into(),
            error: Some("D3D11 shader compilation runs on Windows hosts.".into()),
        }
    }

    #[cfg(windows)]
    {
        match apply_windows(effect, custom_frames, cubemap_faces, options) {
            Ok((patched_packs, closed_roblox, effect_name)) => SkyShaderApplyResult {
                patched_packs,
                closed_roblox,
                effect_name,
                error: None,
            },
            Err(err) => {
                warn!("Sky shader compilation/install failed: {:#}", err);
                SkyShaderApplyResult {
                    patched_packs: 0,
                    closed_roblox: false,
                    effect_name: effect.key().to_string(),
                    error: Some(format!("{err:#}")),
                }
            }
        }
    }
}

#[cfg(windows)]
fn apply_windows(
    effect: Effect,
    custom_frames: &[Vec<u8>],
    cubemap_faces: &[Vec<u8>; 6],
    options: SkyShaderOptions,
) -> Result<(usize, bool, String)> {
    if effect == Effect::Off {
        let closed = crate::rbx_cache::store::close_player();
        let restored = install::remove_pack()?;
        info!("Restored {} vanilla sky shader packs.", restored);
        return Ok((restored, closed, "off".into()));
    }

    let (src, label) = match effect {
        Effect::Aurora => (effects::aurora(), "aurora"),
        Effect::Eclipse => (effects::eclipse(), "eclipse"),
        Effect::Nebula => (effects::nebula(), "nebula"),
        Effect::Dusk => (effects::dusk(), "dusk"),
        Effect::Crimson => (effects::crimson(), "crimson"),
        Effect::Daylight => (effects::daylight(), "daylight"),
        Effect::CustomFrames => (effects::custom_frames(custom_frames)?, "custom_frames"),
        Effect::CustomCubemap => (effects::custom_cubemap(cubemap_faces)?, "custom_cubemap"),
        Effect::Off => unreachable!(),
    };

    let (_path, original) = install::prepare_original()?;
    let edited = pack::rebuild(
        &original,
        &src,
        effects::SkyShaderOptions {
            brightness: options.brightness,
            rotation_speed: options.rotation_speed,
            animated: options.animated,
            animation_speed: options.animation_speed,
            horizon_tint: options.horizon_tint,
            horizon_tint_mix: options.horizon_tint_mix,
        },
    )?;
    let closed = crate::rbx_cache::store::close_player();
    let count = install::install_pack(&edited, label)?;
    info!(
        "Installed compiled D3D11 shader pack '{}' across {} target(s).",
        label,
        count
    );
    Ok((count, closed, label.to_string()))
}

pub fn restore_vanilla() -> Result<(usize, bool)> {
    #[cfg(windows)]
    {
        let closed = crate::rbx_cache::store::close_player();
        let restored = install::remove_pack()?;
        Ok((restored, closed))
    }
    #[cfg(not(windows))]
    {
        Ok((0, false))
    }
}

/// Fast path used during OS shutdown/restart after `fast_kill_player()` has already run.
pub fn restore_vanilla_fast() -> Result<usize> {
    #[cfg(windows)]
    {
        install::remove_pack()
    }
    #[cfg(not(windows))]
    {
        Ok(0)
    }
}
