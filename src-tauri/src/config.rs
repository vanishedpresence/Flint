use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RivalsProfile {
    pub version: String,
    #[serde(default = "default_engine")]
    pub engine: String,
    pub game: String,
    pub generated_at: String,
    #[serde(default)]
    pub background_service: BackgroundServiceConfig,
    pub animated_shader_sky: AnimatedSkyConfig,
    pub rules: Vec<AssetRule>,
    pub fflags: HashMap<String, serde_json::Value>,
}

fn default_engine() -> String {
    "flint-desktop".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundServiceConfig {
    #[serde(default = "default_true")]
    pub run_in_background: bool,
    #[serde(default = "default_true")]
    pub minimize_to_tray: bool,
    #[serde(default)]
    pub launch_at_startup: bool,
    #[serde(default = "default_true")]
    pub auto_clear_cache: bool,
    #[serde(default = "default_true")]
    pub sync_platform_content: bool,
}

impl Default for BackgroundServiceConfig {
    fn default() -> Self {
        Self {
            run_in_background: true,
            minimize_to_tray: true,
            launch_at_startup: false,
            auto_clear_cache: true,
            sync_platform_content: true,
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimatedSkyConfig {
    pub enabled: bool,
    #[serde(default = "default_shader_id")]
    pub shader_id: String,
    #[serde(default = "default_animation_speed")]
    pub animation_speed: f32,
    pub fps: u32,
    pub rotation_speed: f32,
    #[serde(default = "default_brightness")]
    pub brightness: f32,
    #[serde(default = "default_horizon_tint")]
    pub horizon_tint: String,
    pub frame_count: usize,
    pub target_ids: Vec<String>,
}

fn default_shader_id() -> String {
    "none".to_string()
}

fn default_animation_speed() -> f32 {
    1.0
}

fn default_brightness() -> f32 {
    1.0
}

fn default_horizon_tint() -> String {
    "#081b29".to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AssetRule {
    pub name: String,
    pub category: String,
    pub replace_ids: Vec<String>,
    pub mode: String,
    pub local_files: Vec<String>,
    #[serde(default)]
    pub with_id: Option<String>,
    pub fps: Option<u32>,
    #[serde(default)]
    pub shader: Option<String>,
    pub enabled: bool,
}

impl RivalsProfile {
    pub fn load(path: &Path) -> Result<Self> {
        let raw = fs::read_to_string(path)
            .with_context(|| format!("Failed to read profile manifest at {}", path.display()))?;
        let parsed: Self = serde_json::from_str(&raw)
            .with_context(|| format!("Invalid JSON in {}", path.display()))?;
        Ok(parsed)
    }
}
