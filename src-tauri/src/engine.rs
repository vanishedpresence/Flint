//! Writes Flint's rules for the built-in engine and runs it (see `engine/`).
//! The engine is embedded in Flint.exe and runs with no UI of its own.

use crate::config::RivalsProfile;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const CONFIG_NAME: &str = "Flint";

fn rules(profile_dir: &Path, profile: &RivalsProfile) -> Vec<Value> {
    let mut out = Vec::new();
    for rule in &profile.rules {
        // Skyboxes stay on Flint's D3D11 shader path.
        if !rule.enabled || rule.category == "skybox" || rule.replace_ids.is_empty() {
            continue;
        }
        let ids: Vec<u64> = rule
            .replace_ids
            .iter()
            .filter_map(|id| id.trim().trim_start_matches("rbxassetid://").parse().ok())
            .collect();
        if ids.is_empty() {
            continue;
        }
        let mut entry = json!({ "name": rule.name, "replace_ids": ids, "enabled": true });
        match rule.local_files.first() {
            Some(file) if rule.mode == "local" => {
                entry["mode"] = json!("local");
                entry["local_path"] = json!(profile_dir.join(file).to_string_lossy());
            }
            Some(url) if rule.mode == "cdn" => {
                entry["mode"] = json!("cdn");
                entry["cdn_url"] = json!(url);
            }
            _ if rule.mode == "id" => {
                let Some(target) = rule.with_id.as_deref().and_then(|id| id.parse::<u64>().ok()) else {
                    continue;
                };
                entry["mode"] = json!("id");
                entry["with_id"] = json!(target);
            }
            _ => entry["mode"] = json!("remove"),
        }
        out.push(entry);
    }
    out
}

const ENGINE_NAME: &str = "flint-engine.exe";

#[cfg(flint_engine)]
const ENGINE: &[u8] = include_bytes!("../../engine/dist/flint-engine.exe");
#[cfg(not(flint_engine))]
const ENGINE: &[u8] = &[];

fn is_running() -> bool {
    let mut cmd = Command::new("tasklist");
    cmd.args(["/FI", "IMAGENAME eq flint-engine.exe", "/NH"]);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
    cmd.output()
        .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(ENGINE_NAME))
}

fn root() -> Result<PathBuf, String> {
    Ok(dirs::data_local_dir()
        .ok_or("No local app data folder")?
        .join("Flint")
        .join("engine"))
}

fn start(root: &Path) -> Result<(), String> {
    if ENGINE.is_empty() {
        return Err("This build has no engine. Build Flint with build.bat.".into());
    }
    let exe = root.join(ENGINE_NAME);
    if fs::read(&exe).ok().as_deref() != Some(ENGINE) {
        fs::write(&exe, ENGINE).map_err(|e| e.to_string())?;
    }
    let _ = fs::remove_file(root.join("stop"));
    let mut cmd = Command::new(exe);
    cmd.arg("--parent-pid").arg(std::process::id().to_string());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    // A broken engine dies within seconds; say so instead of reporting success.
    for _ in 0..25 {
        std::thread::sleep(std::time::Duration::from_millis(200));
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            return Err(format!(
                "It closed right after starting. Details: {}",
                root.join("crash.log").display()
            ));
        }
    }
    Ok(())
}

fn write_config(rules: Vec<Value>) -> Result<PathBuf, String> {
    let root = root()?;
    let configs = root.join("configs");
    fs::create_dir_all(&configs).map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(&json!({ "replacement_rules": rules }))
        .map_err(|e| e.to_string())?;
    fs::write(configs.join("Flint.json"), body).map_err(|e| e.to_string())?;
    Ok(root)
}

/// True when the last Apply left replacements switched on.
pub fn has_rules() -> bool {
    root()
        .ok()
        .and_then(|root| fs::read_to_string(root.join("configs").join("Flint.json")).ok())
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .is_some_and(|config| config["replacement_rules"].as_array().is_some_and(|r| !r.is_empty()))
}

/// Hands the live FastFlags to the engine, which picks up changes while it runs.
pub fn write_fflags(
    enabled: bool,
    flags: &std::collections::HashMap<String, Value>,
) -> Result<(), String> {
    let root = root()?;
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let flags: std::collections::HashMap<&String, String> = flags
        .iter()
        .map(|(k, v)| (k, v.as_str().map_or_else(|| v.to_string(), str::to_string)))
        .collect();
    let body = json!({ "enabled": enabled, "flags": flags }).to_string();
    fs::write(root.join("fflags.json"), body).map_err(|e| e.to_string())
}

/// Turns every replacement off and stops the engine.
pub fn clear() {
    if let Ok(root) = write_config(Vec::new()) {
        let _ = fs::write(root.join("stop"), "");
    }
}

/// Writes the rules and starts the engine if needed. A running engine reloads them itself.
pub fn sync(profile_dir: &Path, profile: &RivalsProfile) -> Result<(), String> {
    let rules = rules(profile_dir, profile);
    // A chosen sound may have been moved or deleted since it was picked.
    for path in rules.iter().filter_map(|r| r["local_path"].as_str()) {
        if !Path::new(path).is_file() {
            return Err(format!("File not found: {path}"));
        }
    }
    let root = write_config(rules)?;
    if !is_running() {
        start(&root)?;
    }
    Ok(())
}
