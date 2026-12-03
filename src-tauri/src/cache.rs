use anyhow::{Context, Result};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

const HOSTS_START_MARKER: &str = "# FLINT-START";
const HOSTS_END_MARKER: &str = "# FLINT-END";
const LEGACY_HOSTS_START: &str = "# RIVALS-STUDIO-START";
const LEGACY_HOSTS_END: &str = "# RIVALS-STUDIO-END";
const CA_START_MARKER: &str = "### FLINT-CA-START ###";
const CA_END_MARKER: &str = "### FLINT-CA-END ###";

pub fn studio_data_dir() -> PathBuf {
    if let Some(local) = dirs::data_local_dir() {
        return local.join("Flint");
    }
    PathBuf::from(".").join("FlintData")
}

pub fn find_roblox_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = dirs::data_local_dir() {
            for folder in ["Roblox", "Voidstrap", "Bloxstrap", "Fishstrap"] {
                let candidate = local.join(folder);
                if candidate.exists() {
                    return Some(candidate);
                }
            }
        }
        let pf86 = PathBuf::from(r"C:\Program Files (x86)\Roblox");
        if pf86.exists() {
            return Some(pf86);
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            let candidate = home.join("Library").join("Roblox");
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    if let Some(local) = dirs::data_local_dir() {
        let candidate = local.join("Roblox");
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

pub fn find_version_dirs(roblox_dir: &Path) -> Vec<PathBuf> {
    let mut roots = vec![roblox_dir.join("Versions")];
    if let Some(local) = dirs::data_local_dir() {
        roots.push(local.join("Voidstrap").join("RblxVersions"));
        for folder in ["Roblox", "Voidstrap", "Bloxstrap", "Fishstrap"] {
            roots.push(local.join(folder).join("Versions"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        roots.push(PathBuf::from(r"C:\Program Files (x86)\Roblox\Versions"));
        roots.push(PathBuf::from(r"C:\Program Files\Roblox\Versions"));
    }

    let mut out = Vec::new();
    for versions_root in roots {
        if let Ok(entries) = fs::read_dir(&versions_root) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir()
                    && (path.join("PlatformContent").exists()
                        || path.join("content").exists()
                        || path.join("RobloxPlayerBeta.exe").exists())
                    && !out.contains(&path)
                {
                    out.push(path);
                }
            }
        }
    }
    out
}

pub fn find_bootstrapper_mod_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(local) = dirs::data_local_dir() {
        for (root_name, mod_folder) in [
            ("Bloxstrap", "Modifications"),
            ("Fishstrap", "Modifications"),
            ("Voidstrap", "Modifications"),
            ("Voidstrap", "VoidstrapMods"),
        ] {
            let root = local.join(root_name);
            if root.is_dir() {
                let mods = root.join(mod_folder);
                if mods.is_dir() || root.join("Settings.json").is_file() {
                    if !out.contains(&mods) {
                        out.push(mods);
                    }
                }
            }
        }
    }
    out
}

pub fn active_roblox_version(roblox_dir: &Path) -> Option<String> {
    let mut best: Option<(std::time::SystemTime, String)> = None;
    for dir in find_version_dirs(roblox_dir) {
        if dir.join("RobloxPlayerBeta.exe").is_file() || dir.join("PlatformContent").is_dir() {
            if let Some(name) = dir.file_name().and_then(|n| n.to_str()) {
                let mtime = fs::metadata(&dir)
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::UNIX_EPOCH);
                let replace = match &best {
                    Some((prev_t, _)) => mtime > *prev_t,
                    None => true,
                };
                if replace {
                    best = Some((mtime, name.to_string()));
                }
            }
        }
    }
    best.map(|(_, name)| name)
}

/// Flushes stale HTTP / Downloads caches while preserving `rbx-storage.db`
/// so pre-cached asset entries patched by `rbx_cache` remain active immediately.
pub fn clear_http_cache(roblox_dir: &Path) -> Result<(usize, bool)> {
    let mut removed = 0usize;
    let mut closed_roblox = false;

    let mut cache_roots = vec![roblox_dir.to_path_buf()];
    if let Some(local) = dirs::data_local_dir() {
        for candidate in [
            local.join("Roblox"),
            local.join("Temp").join("Roblox"),
        ] {
            if candidate.exists() && !cache_roots.contains(&candidate) {
                cache_roots.push(candidate);
            }
        }
    }

    for root in &cache_roots {
        for folder in ["http", "Downloads"] {
            let dir = root.join(folder);
            if dir.exists() {
                match fs::remove_dir_all(&dir) {
                    Ok(_) => {
                        let _ = fs::create_dir_all(&dir);
                        removed += 1;
                        info!("Flushed HTTP cache folder {}", dir.display());
                    }
                    Err(_) => {
                        if !closed_roblox {
                            closed_roblox = crate::rbx_cache::store::close_player();
                        }
                        if fs::remove_dir_all(&dir).is_ok() {
                            let _ = fs::create_dir_all(&dir);
                            removed += 1;
                        }
                    }
                }
            }
        }
    }

    Ok((removed, closed_roblox))
}

pub fn patch_fflags(roblox_dir: &Path, fflags: &HashMap<String, Value>) -> Result<usize> {
    let mut dirs = find_version_dirs(roblox_dir);
    for mod_dir in find_bootstrapper_mod_dirs() {
        if !dirs.contains(&mod_dir) {
            dirs.push(mod_dir);
        }
    }
    let mut patched = 0usize;
    let serialized = serde_json::to_string_pretty(fflags)?;

    for ver_dir in dirs {
        let settings_dir = ver_dir.join("ClientSettings");
        fs::create_dir_all(&settings_dir)
            .with_context(|| format!("Failed to create {}", settings_dir.display()))?;
        let out_file = settings_dir.join("ClientAppSettings.json");
        let bak_file = settings_dir.join("ClientAppSettings.json.flint.bak");
        let marker_file = settings_dir.join(".flint_fflags_managed");
        if out_file.exists() && !marker_file.exists() && !bak_file.exists() {
            let _ = fs::copy(&out_file, &bak_file);
        }
        fs::write(&out_file, &serialized)?;
        let _ = fs::write(&marker_file, b"flint");
        info!("Patched FFlags at {}", out_file.display());
        patched += 1;
    }
    Ok(patched)
}

pub fn restore_fflags(roblox_dir: &Path) -> usize {
    let mut dirs = find_version_dirs(roblox_dir);
    for mod_dir in find_bootstrapper_mod_dirs() {
        if !dirs.contains(&mod_dir) {
            dirs.push(mod_dir);
        }
    }
    let mut restored = 0usize;
    for ver_dir in dirs {
        let settings_dir = ver_dir.join("ClientSettings");
        let out_file = settings_dir.join("ClientAppSettings.json");
        let bak_file = settings_dir.join("ClientAppSettings.json.flint.bak");
        let marker_file = settings_dir.join(".flint_fflags_managed");
        if bak_file.exists() {
            if fs::copy(&bak_file, &out_file).is_ok() {
                let _ = fs::remove_file(&bak_file);
                restored += 1;
            }
        } else if marker_file.exists() && out_file.exists() {
            if fs::remove_file(&out_file).is_ok() {
                restored += 1;
            }
        }
        let _ = fs::remove_file(&marker_file);
    }
    restored
}

fn cacert_candidates(root: &Path) -> [PathBuf; 3] {
    [
        root.join("ssl").join("cacert.pem"),
        root.join("content").join("ssl").join("cacert.pem"),
        root.join("ExtraContent").join("ssl").join("cacert.pem"),
    ]
}

pub fn patch_roblox_cacert(roblox_dir: &Path, ca_pem: &str) -> usize {
    let dirs = find_version_dirs(roblox_dir);
    let mut patched = 0usize;
    let block = format!(
        "\n{}\n{}\n{}\n",
        CA_START_MARKER,
        ca_pem.trim(),
        CA_END_MARKER
    );
    let mut template_cleaned: Option<String> = None;

    for ver_dir in dirs {
        for cacert in cacert_candidates(&ver_dir) {
            if cacert.exists() {
                if let Ok(existing) = fs::read_to_string(&cacert) {
                    let cleaned = strip_marker_block(&existing, CA_START_MARKER, CA_END_MARKER);
                    let cleaned = strip_marker_block(
                        &cleaned,
                        "### RIVALS-STUDIO-CA-START ###",
                        "### RIVALS-STUDIO-CA-END ###",
                    );
                    if template_cleaned.is_none() {
                        template_cleaned = Some(cleaned.clone());
                    }
                    let next = format!("{}{}", cleaned.trim_end(), block);
                    if fs::write(&cacert, next).is_ok() {
                        patched += 1;
                    }
                }
            }
        }
    }

    for mod_dir in find_bootstrapper_mod_dirs() {
        let mod_cacert = mod_dir.join("ssl").join("cacert.pem");
        let existing = fs::read_to_string(&mod_cacert)
            .ok()
            .or_else(|| template_cleaned.clone());
        if let Some(base) = existing {
            let cleaned = strip_marker_block(&base, CA_START_MARKER, CA_END_MARKER);
            let cleaned = strip_marker_block(
                &cleaned,
                "### RIVALS-STUDIO-CA-START ###",
                "### RIVALS-STUDIO-CA-END ###",
            );
            if fs::create_dir_all(mod_dir.join("ssl")).is_ok() {
                let next = format!("{}{}", cleaned.trim_end(), block);
                if fs::write(&mod_cacert, next).is_ok() {
                    patched += 1;
                }
            }
        }
    }

    patched
}

pub fn restore_roblox_cacert(roblox_dir: &Path) -> usize {
    let mut restored = 0usize;
    for ver_dir in find_version_dirs(roblox_dir) {
        for cacert in cacert_candidates(&ver_dir) {
            if cacert.exists() {
                if let Ok(existing) = fs::read_to_string(&cacert) {
                    if existing.contains(CA_START_MARKER)
                        || existing.contains("### RIVALS-STUDIO-CA-START ###")
                    {
                        let cleaned =
                            strip_marker_block(&existing, CA_START_MARKER, CA_END_MARKER);
                        let cleaned = strip_marker_block(
                            &cleaned,
                            "### RIVALS-STUDIO-CA-START ###",
                            "### RIVALS-STUDIO-CA-END ###",
                        );
                        if fs::write(&cacert, cleaned).is_ok() {
                            restored += 1;
                        }
                    }
                }
            }
        }
    }
    for mod_dir in find_bootstrapper_mod_dirs() {
        let mod_cacert = mod_dir.join("ssl").join("cacert.pem");
        if mod_cacert.exists() {
            if let Ok(existing) = fs::read_to_string(&mod_cacert) {
                if existing.contains(CA_START_MARKER)
                    || existing.contains("### RIVALS-STUDIO-CA-START ###")
                {
                    let _ = fs::remove_file(&mod_cacert);
                    restored += 1;
                }
            }
        }
    }
    restored
}

fn strip_marker_block(text: &str, start_marker: &str, end_marker: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut skipping = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed == start_marker {
            skipping = true;
            continue;
        }
        if trimmed == end_marker {
            skipping = false;
            continue;
        }
        if !skipping {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

fn decode_png_rgba(png_bytes: &[u8]) -> Result<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info()?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf)?;
    let raw = &buf[..info.buffer_size()];
    let px_count = (info.width * info.height) as usize;
    let mut rgba = vec![255u8; px_count * 4];

    match info.color_type {
        png::ColorType::Rgba => {
            rgba[..px_count * 4].copy_from_slice(&raw[..px_count * 4]);
        }
        png::ColorType::Rgb => {
            for i in 0..px_count {
                rgba[i * 4] = raw[i * 3];
                rgba[i * 4 + 1] = raw[i * 3 + 1];
                rgba[i * 4 + 2] = raw[i * 3 + 2];
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for i in 0..px_count {
                let g = raw[i * 2];
                rgba[i * 4] = g;
                rgba[i * 4 + 1] = g;
                rgba[i * 4 + 2] = g;
                rgba[i * 4 + 3] = raw[i * 2 + 1];
            }
        }
        png::ColorType::Grayscale | png::ColorType::Indexed => {
            for i in 0..px_count {
                let g = raw[i];
                rgba[i * 4] = g;
                rgba[i * 4 + 1] = g;
                rgba[i * 4 + 2] = g;
            }
        }
    }

    Ok((info.width, info.height, rgba))
}

#[inline]
fn to_rgb565(r: u8, g: u8, b: u8) -> u16 {
    (((r as u16) >> 3) << 11) | (((g as u16) >> 2) << 5) | ((b as u16) >> 3)
}

#[inline]
fn from_rgb565(c: u16) -> [i32; 3] {
    let r = ((c >> 11) & 0x1f) as i32;
    let g = ((c >> 5) & 0x3f) as i32;
    let b = (c & 0x1f) as i32;
    [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)]
}

pub fn encode_rgba_to_dxt1_dds(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    let blocks_x = (width + 3) / 4;
    let blocks_y = (height + 3) / 4;
    let linear_size = blocks_x * blocks_y * 8;
    let mut out = Vec::with_capacity(128 + linear_size as usize);

    out.extend_from_slice(b"DDS ");
    out.extend_from_slice(&124u32.to_le_bytes());
    out.extend_from_slice(&0x00081007u32.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&linear_size.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&[0u8; 44]);
    out.extend_from_slice(&32u32.to_le_bytes());
    out.extend_from_slice(&0x00000004u32.to_le_bytes());
    out.extend_from_slice(b"DXT1");
    out.extend_from_slice(&[0u8; 20]);
    out.extend_from_slice(&0x00001000u32.to_le_bytes());
    out.extend_from_slice(&[0u8; 16]);

    for by in 0..blocks_y {
        for bx in 0..blocks_x {
            let mut min_rgb = [255u8; 3];
            let mut max_rgb = [0u8; 3];
            let mut block_px = [[0u8; 3]; 16];

            for py in 0..4u32 {
                let sy = (by * 4 + py).min(height - 1);
                for px in 0..4u32 {
                    let sx = (bx * 4 + px).min(width - 1);
                    let idx = ((sy * width + sx) * 4) as usize;
                    let rgb = [rgba[idx], rgba[idx + 1], rgba[idx + 2]];
                    block_px[(py * 4 + px) as usize] = rgb;
                    for ch in 0..3 {
                        if rgb[ch] < min_rgb[ch] {
                            min_rgb[ch] = rgb[ch];
                        }
                        if rgb[ch] > max_rgb[ch] {
                            max_rgb[ch] = rgb[ch];
                        }
                    }
                }
            }

            let mut c0 = to_rgb565(max_rgb[0], max_rgb[1], max_rgb[2]);
            let mut c1 = to_rgb565(min_rgb[0], min_rgb[1], min_rgb[2]);
            if c0 < c1 {
                std::mem::swap(&mut c0, &mut c1);
            }

            let p0 = from_rgb565(c0);
            let p1 = from_rgb565(c1);
            let palette = if c0 > c1 {
                [
                    p0,
                    p1,
                    [(2 * p0[0] + p1[0]) / 3, (2 * p0[1] + p1[1]) / 3, (2 * p0[2] + p1[2]) / 3],
                    [(p0[0] + 2 * p1[0]) / 3, (p0[1] + 2 * p1[1]) / 3, (p0[2] + 2 * p1[2]) / 3],
                ]
            } else {
                [
                    p0,
                    p1,
                    [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2],
                    [0, 0, 0],
                ]
            };

            let mut bits = 0u32;
            for (i, rgb) in block_px.iter().enumerate() {
                let mut best_idx = 0u32;
                let mut best_dist = i32::MAX;
                let limit = if c0 > c1 { 4 } else { 3 };
                for k in 0..limit {
                    let dr = rgb[0] as i32 - palette[k][0];
                    let dg = rgb[1] as i32 - palette[k][1];
                    let db = rgb[2] as i32 - palette[k][2];
                    let dist = dr * dr + dg * dg + db * db;
                    if dist < best_dist {
                        best_dist = dist;
                        best_idx = k as u32;
                    }
                }
                bits |= best_idx << (i * 2);
            }

            out.extend_from_slice(&c0.to_le_bytes());
            out.extend_from_slice(&c1.to_le_bytes());
            out.extend_from_slice(&bits.to_le_bytes());
        }
    }

    out
}

fn collect_sky_dirs(roblox_dir: &Path) -> Vec<PathBuf> {
    let mut target_sky_dirs = Vec::new();
    for ver_dir in find_version_dirs(roblox_dir) {
        let pc_sky = ver_dir
            .join("PlatformContent")
            .join("pc")
            .join("textures")
            .join("sky");
        if pc_sky.exists() {
            target_sky_dirs.push(pc_sky);
        }
        let content_sky = ver_dir.join("content").join("textures").join("sky");
        if content_sky.exists() {
            target_sky_dirs.push(content_sky);
        }
    }

    if let Some(local) = dirs::data_local_dir() {
        for strap in ["Voidstrap", "Bloxstrap", "Fishstrap"] {
            let strap_root = local.join(strap);
            if strap_root.exists() {
                let mod_sky = strap_root
                    .join("Modifications")
                    .join("PlatformContent")
                    .join("pc")
                    .join("textures")
                    .join("sky");
                let _ = fs::create_dir_all(&mod_sky);
                target_sky_dirs.push(mod_sky);
            }
        }
    }
    target_sky_dirs
}

pub fn patch_platform_textures(roblox_dir: &Path, base_dir: &Path) -> Result<usize> {
    let sky_faces = [
        ("sky_bk.png", "sky512_bk.tex"),
        ("sky_dn.png", "sky512_dn.tex"),
        ("sky_ft.png", "sky512_ft.tex"),
        ("sky_lf.png", "sky512_lf.tex"),
        ("sky_rt.png", "sky512_rt.tex"),
        ("sky_up.png", "sky512_up.tex"),
    ];
    let first_frame = base_dir.join("assets").join("skybox").join("frame_00.png");

    let mut encoded_faces: Vec<(&str, Vec<u8>)> = Vec::new();
    for (src_name, dst_name) in sky_faces {
        let specific = base_dir.join("assets").join("skybox").join(src_name);
        let src = if specific.exists() { &specific } else { &first_frame };
        if src.exists() {
            if let Ok(png_bytes) = fs::read(src) {
                match decode_png_rgba(&png_bytes) {
                    Ok((w, h, rgba)) => {
                        let dds = encode_rgba_to_dxt1_dds(&rgba, w, h);
                        encoded_faces.push((dst_name, dds));
                    }
                    Err(err) => {
                        warn!("Failed decoding PNG {}: {}", src.display(), err);
                    }
                }
            }
        }
    }

    if encoded_faces.is_empty() {
        return Ok(0);
    }

    let mut count = 0usize;
    for sky_dir in collect_sky_dirs(roblox_dir) {
        for (dst_name, dds_bytes) in &encoded_faces {
            let dst = sky_dir.join(dst_name);
            let bak = sky_dir.join(format!("{dst_name}.rivals-studio.bak"));
            if dst.exists() && !bak.exists() {
                let _ = fs::copy(&dst, &bak);
            }
            if fs::write(&dst, dds_bytes).is_ok() {
                count += 1;
            }
        }
    }
    Ok(count)
}

pub fn restore_platform_textures(roblox_dir: &Path) -> usize {
    let sky_names = [
        "sky512_bk.tex",
        "sky512_dn.tex",
        "sky512_ft.tex",
        "sky512_lf.tex",
        "sky512_rt.tex",
        "sky512_up.tex",
    ];
    let mut restored = 0usize;
    for sky_dir in collect_sky_dirs(roblox_dir) {
        for dst_name in sky_names {
            let dst = sky_dir.join(dst_name);
            let bak = sky_dir.join(format!("{dst_name}.rivals-studio.bak"));
            if bak.exists() {
                if fs::copy(&bak, &dst).is_ok() {
                    let _ = fs::remove_file(&bak);
                    restored += 1;
                }
            }
        }
    }
    restored
}

#[cfg(target_os = "windows")]
fn hosts_file_path() -> PathBuf {
    PathBuf::from(r"C:\Windows\System32\drivers\etc\hosts")
}

#[cfg(not(target_os = "windows"))]
fn hosts_file_path() -> PathBuf {
    PathBuf::from("/etc/hosts")
}

fn normalize_client_settings_value(v: &Value) -> Value {
    match v {
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.eq_ignore_ascii_case("true") {
                Value::Bool(true)
            } else if trimmed.eq_ignore_ascii_case("false") {
                Value::Bool(false)
            } else if let Ok(n) = trimmed.parse::<i64>() {
                Value::Number(n.into())
            } else {
                Value::String(trimmed.to_string())
            }
        }
        _ => v.clone(),
    }
}

pub fn build_effective_fflags(
    base_fflags: &HashMap<String, Value>,
    custom_enabled: bool,
    custom_flags: &HashMap<String, Value>,
    proxy_armed: bool,
    _include_proxy_ca_bypass: bool,
) -> HashMap<String, Value> {
    let mut merged = HashMap::new();
    for (k, v) in base_fflags {
        merged.insert(k.clone(), normalize_client_settings_value(v));
    }

    // Never force-inject DFFlagHttpUseEmbeddedCaCerts: modern Roblox rejects tampered
    // security FFlags with "Couldn't apply critical settings". Local proxy CA trust is
    // handled cleanly via Windows Root CA store and cacert.pem bundle patching.
    if custom_enabled {
        if proxy_armed {
            merged.insert(
                "DFIntSecondsBetweenDynamicVariableReloading".to_string(),
                Value::Number(2_i64.into()),
            );
        }
        for (k, v) in custom_flags {
            let key = k.trim();
            if !key.is_empty() {
                merged.insert(key.to_string(), normalize_client_settings_value(v));
            }
        }
    }

    merged
}

pub fn sync_live_fflag_cache(
    enabled: bool,
    base_fflags: &HashMap<String, Value>,
    custom_flags: &HashMap<String, Value>,
    proxy_armed: bool,
    include_proxy_ca_bypass: bool,
) -> bool {
    if let Some(local) = dirs::data_local_dir() {
        for root in [
            local.join("Temp").join("Roblox").join("cache"),
            local.join("Roblox").join("cache"),
        ] {
            let dat = root.join("flag_cache.dat");
            if dat.exists() {
                let _ = fs::remove_file(&dat);
            }
        }
    }

    let Some(roblox_dir) = find_roblox_dir() else {
        return false;
    };

    let effective = build_effective_fflags(
        base_fflags,
        enabled,
        custom_flags,
        proxy_armed,
        include_proxy_ca_bypass,
    );
    patch_fflags(&roblox_dir, &effective)
        .map(|count| count > 0)
        .unwrap_or(false)
}

pub fn is_hosts_redirect_active() -> bool {
    if let Ok(content) = fs::read_to_string(hosts_file_path()) {
        return (content.contains(HOSTS_START_MARKER) || content.contains(LEGACY_HOSTS_START))
            && content.contains("assetdelivery.roblox.com");
    }
    false
}

#[cfg(target_os = "windows")]
fn flush_windows_dns() {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let _ = Command::new("ipconfig")
        .arg("/flushdns")
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

pub fn enable_hosts_redirect() -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        // Only redirect asset delivery CDN endpoints — NEVER clientsettingscdn,
        // clientsettings, or gamejoin (which trigger "Couldn't apply critical settings").
        if is_hosts_redirect_active() {
            if let Ok(content) = fs::read_to_string(hosts_file_path()) {
                let has_required = content.contains("contentdelivery.roblox.com")
                    && content.contains("fts.rbxcdn.com");
                let has_legacy_blocked = content.contains("clientsettingscdn.roblox.com")
                    || content.contains("clientsettings.roblox.com")
                    || content.contains("gamejoin.roblox.com");
                if has_required && !has_legacy_blocked {
                    return true;
                }
            }
        }

        let path = hosts_file_path();
        let existing = fs::read_to_string(&path).unwrap_or_default();
        let cleaned = strip_marker_block(&existing, HOSTS_START_MARKER, HOSTS_END_MARKER);
        let cleaned = strip_marker_block(&cleaned, LEGACY_HOSTS_START, LEGACY_HOSTS_END);
        let next = format!(
            "{}\r\n{}\r\n127.0.0.1 assetdelivery.roblox.com\r\n127.0.0.1 contentdelivery.roblox.com\r\n127.0.0.1 fts.rbxcdn.com\r\n{}\r\n",
            cleaned.trim_end(),
            HOSTS_START_MARKER,
            HOSTS_END_MARKER
        );

        if fs::write(&path, &next).is_ok() {
            flush_windows_dns();
            info!("Updated Windows hosts file directly for local Roblox asset proxy.");
            return true;
        }

        let temp_script = studio_data_dir().join("apply_hosts.ps1");
        let ps_body = r#"$h = "$env:SystemRoot\System32\drivers\etc\hosts"
$lines = Get-Content -Path $h -ErrorAction SilentlyContinue
$out = @()
$skip = $false
foreach ($line in $lines) {
  $t = $line.Trim()
  if ($t -eq '# FLINT-START' -or $t -eq '# RIVALS-STUDIO-START') { $skip = $true; continue }
  if ($t -eq '# FLINT-END' -or $t -eq '# RIVALS-STUDIO-END') { $skip = $false; continue }
  if (-not $skip) { $out += $line }
}
$out += '# FLINT-START'
$out += '127.0.0.1 assetdelivery.roblox.com'
$out += '127.0.0.1 contentdelivery.roblox.com'
$out += '127.0.0.1 fts.rbxcdn.com'
$out += '# FLINT-END'
Set-Content -Path $h -Value $out -Encoding Ascii
ipconfig /flushdns | Out-Null
"#;
        let _ = fs::create_dir_all(studio_data_dir());
        if fs::write(&temp_script, ps_body).is_ok() {
            let arg_list = format!(
                "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','{}'",
                temp_script.display().to_string().replace('\'', "''")
            );
            let _ = Command::new("powershell")
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &arg_list])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            let _ = fs::remove_file(&temp_script);
        }
        flush_windows_dns();
        return is_hosts_redirect_active();
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

pub fn disable_hosts_redirect_direct_only() {
    #[cfg(target_os = "windows")]
    {
        if !is_hosts_redirect_active() {
            return;
        }
        let path = hosts_file_path();
        if let Ok(existing) = fs::read_to_string(&path) {
            let cleaned = strip_marker_block(&existing, HOSTS_START_MARKER, HOSTS_END_MARKER);
            let cleaned = strip_marker_block(&cleaned, LEGACY_HOSTS_START, LEGACY_HOSTS_END);
            let _ = fs::write(&path, cleaned);
        }
    }
}

pub fn disable_hosts_redirect() {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        if !is_hosts_redirect_active() {
            return;
        }
        let path = hosts_file_path();
        if let Ok(existing) = fs::read_to_string(&path) {
            let cleaned = strip_marker_block(&existing, HOSTS_START_MARKER, HOSTS_END_MARKER);
            let cleaned = strip_marker_block(&cleaned, LEGACY_HOSTS_START, LEGACY_HOSTS_END);
            if fs::write(&path, cleaned).is_ok() {
                flush_windows_dns();
                return;
            }
        }

        let temp_script = studio_data_dir().join("clear_hosts.ps1");
        let ps_body = r#"$h = "$env:SystemRoot\System32\drivers\etc\hosts"
$lines = Get-Content -Path $h -ErrorAction SilentlyContinue
$out = @()
$skip = $false
foreach ($line in $lines) {
  $t = $line.Trim()
  if ($t -eq '# FLINT-START' -or $t -eq '# RIVALS-STUDIO-START') { $skip = $true; continue }
  if ($t -eq '# FLINT-END' -or $t -eq '# RIVALS-STUDIO-END') { $skip = $false; continue }
  if (-not $skip) { $out += $line }
}
Set-Content -Path $h -Value $out -Encoding Ascii
ipconfig /flushdns | Out-Null
"#;
        if fs::write(&temp_script, ps_body).is_ok() {
            let arg_list = format!(
                "Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','{}'",
                temp_script.display().to_string().replace('\'', "''")
            );
            let _ = Command::new("powershell")
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &arg_list])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            let _ = fs::remove_file(&temp_script);
        }
        flush_windows_dns();
    }
}

pub fn set_windows_startup(enabled: bool) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        if let Ok(exe_path) = std::env::current_exe() {
            let exe_str = exe_path.display().to_string();
            let _ = Command::new("reg")
                .args([
                    "delete",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                    "/v",
                    "RIVALSStudio",
                    "/f",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output();

            if enabled {
                let _ = Command::new("reg")
                    .args([
                        "add",
                        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                        "/v",
                        "Flint",
                        "/t",
                        "REG_SZ",
                        "/d",
                        &format!("\"{}\" --minimized", exe_str),
                        "/f",
                    ])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
            } else {
                let _ = Command::new("reg")
                    .args([
                        "delete",
                        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                        "/v",
                        "Flint",
                        "/f",
                    ])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
    }
}

pub fn trust_local_ca(ca_path: &Path) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        if ca_path.exists() {
            let path_str = ca_path.display().to_string();
            let _ = Command::new("certutil")
                .args(["-addstore", "-user", "Root", &path_str])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            let _ = Command::new("certutil")
                .args(["-addstore", "Root", &path_str])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = ca_path;
    }
}
