//! Patches Roblox's shaders_d3d11.pack (both Classic Sky* and AdvSky*) with compiled DXBC shaders.

use super::d3d;
use super::effects::{self, EffectSrc, SkyShaderOptions};
use crate::cache::studio_data_dir;
use anyhow::{anyhow, bail, Result};
use md5::{Digest, Md5};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

const NAME_TABLE: usize = 84;
const NAME_SIZE: usize = 68;
const RECORD_SIZE: usize = 64;
const FEATURE_SIZE: usize = 65;

struct SkyRecord {
    pos: usize,
    name: String,
    kind: u8,
    offset: usize,
    classic: bool,
}

/// Identifies Roblox sky shaders: `AdvSky*` (Atmosphere) and `SkyVS` / `Sky*FS` (Classic Skybox).
pub fn sky_family(name: &str) -> Option<bool> {
    if name.starts_with("AdvSky") {
        Some(false)
    } else if name == "SkyVS" || (name.starts_with("Sky") && name.ends_with("FS")) {
        Some(true)
    } else {
        None
    }
}

fn layout(data: &[u8]) -> Result<(Vec<String>, usize, usize)> {
    if data.len() < 20 {
        bail!("shader pack is too small");
    }
    let magic = &data[0..4];
    let variants = u16::from_le_bytes(data[6..8].try_into().unwrap());
    let flags = u16::from_le_bytes(data[8..10].try_into().unwrap()) as usize;
    let features = u16::from_le_bytes(data[10..12].try_into().unwrap()) as usize;
    let names = u16::from_le_bytes(data[12..14].try_into().unwrap()) as usize;
    let records = u16::from_le_bytes(data[14..16].try_into().unwrap()) as usize;
    if magic != b"RBXS" || variants != 1 {
        bail!(
            "unsupported shader pack header (magic {:?}, variants {})",
            magic,
            variants
        );
    }

    let mut name_list = Vec::with_capacity(names);
    for i in 0..names {
        let start = NAME_TABLE + i * NAME_SIZE;
        if start + 64 > data.len() {
            bail!("shader name table truncated");
        }
        let raw = &data[start..start + 64];
        let end = raw.iter().position(|&b| b == 0).unwrap_or(64);
        name_list.push(String::from_utf8_lossy(&raw[..end]).into_owned());
    }

    let table = NAME_TABLE + names * NAME_SIZE + flags * 64 + features * FEATURE_SIZE;
    if table + records * RECORD_SIZE > data.len() {
        bail!("shader pack is shorter than its record table");
    }
    if records > 0 {
        let first_blob = u32::from_le_bytes(data[table + 16..table + 20].try_into().unwrap()) as usize;
        if first_blob != table + records * RECORD_SIZE {
            bail!("unexpected shader record table offset");
        }
    }
    Ok((name_list, table, records))
}

fn records_of(data: &[u8]) -> Result<Vec<(SkyRecord, bool)>> {
    let (names, table, records) = layout(data)?;
    let mut out = Vec::with_capacity(records);
    for i in 0..records {
        let pos = table + i * RECORD_SIZE;
        let offset = u32::from_le_bytes(data[pos + 16..pos + 20].try_into().unwrap()) as usize;
        let size = u32::from_le_bytes(data[pos + 20..pos + 24].try_into().unwrap()) as usize;
        if !matches!(offset.checked_add(size.max(12)), Some(end) if end <= data.len()) {
            bail!("shader record {i} points past end of pack");
        }
        let name_index =
            u16::from_le_bytes(data[pos + 30..pos + 32].try_into().unwrap()) as usize;
        let name = names.get(name_index).cloned().unwrap_or_default();
        let classic = sky_family(&name);
        out.push((
            SkyRecord {
                pos,
                name,
                kind: data[pos + 28],
                offset,
                classic: classic.unwrap_or(false),
            },
            classic.is_some(),
        ));
    }
    Ok(out)
}

fn sky_records(data: &[u8]) -> Result<Vec<SkyRecord>> {
    Ok(records_of(data)?
        .into_iter()
        .filter_map(|(record, is_sky)| if is_sky { Some(record) } else { None })
        .collect())
}

pub fn is_rebuilt(data: &[u8]) -> Result<bool> {
    let records = records_of(data)?;
    let others_end = records
        .iter()
        .filter(|(_, is_sky)| !is_sky)
        .map(|(r, _)| r.offset)
        .max()
        .unwrap_or(0);
    Ok(records.iter().any(|(r, is_sky)| *is_sky && r.offset > others_end))
}

fn compile_shader(
    name: &str,
    kind: u8,
    classic: bool,
    effect: &EffectSrc,
    opts: SkyShaderOptions,
) -> Result<Option<Vec<u8>>> {
    let (source, target) = match (kind == b'v', classic) {
        (true, true) => (effects::classic_vertex_source(effect), "vs_5_0"),
        (true, false) => {
            let Some(source) = effects::vertex_source(effect) else {
                return Ok(None);
            };
            (source, "vs_5_0")
        }
        (false, true) => (effects::classic_pixel_source(name, effect, opts), "ps_5_0"),
        (false, false) => (effects::pixel_source(name, effect, opts), "ps_5_0"),
    };

    let cached = cache_path(&source, target);
    if let Some(code) = cached
        .as_ref()
        .and_then(|path| std::fs::read(path).ok())
        .filter(|code| code.starts_with(b"DXBC"))
    {
        return Ok(Some(code));
    }

    let code = compile_source(&source, target)?;
    if let Some(path) = cached {
        let partial = path.with_extension("part");
        if std::fs::write(&partial, &code).is_ok() && std::fs::rename(&partial, &path).is_err() {
            let _ = std::fs::remove_file(&partial);
        }
    }
    Ok(Some(code))
}

fn cache_dir() -> Option<PathBuf> {
    let dir = studio_data_dir().join("shader-cache");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

fn cache_path(source: &str, target: &str) -> Option<PathBuf> {
    let mut hasher = Md5::new();
    hasher.update(target.as_bytes());
    hasher.update([0u8]);
    hasher.update(source.as_bytes());
    let digest = hasher.finalize();
    let mut name = String::with_capacity(32);
    for b in digest {
        name.push_str(&format!("{b:02x}"));
    }
    Some(cache_dir()?.join(format!("{name}.dxbc")))
}

fn trim_cache() {
    let Some(dir) = cache_dir() else { return };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let meta = entry.metadata().ok()?;
            if meta.is_file() {
                Some((
                    meta.modified().unwrap_or(std::time::UNIX_EPOCH),
                    meta.len(),
                    entry.path(),
                ))
            } else {
                None
            }
        })
        .collect();

    let mut total: u64 = files.iter().map(|(_, size, _)| *size).sum();
    if total <= (96u64 << 20) {
        return;
    }
    files.sort();
    for (_, size, path) in files {
        if total <= (64u64 << 20) {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

pub const WORKER_FLAG: &str = "--sky-compile-worker";

pub fn worker_main() -> Option<i32> {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if args.len() != 5 || args[1] != WORKER_FLAG {
        return None;
    }
    let target = args[2].to_string_lossy().into_owned();
    let result = std::fs::read_to_string(&args[3])
        .map_err(anyhow::Error::from)
        .and_then(|source| d3d::compile(&source, "main", &target))
        .and_then(|code| std::fs::write(&args[4], code).map_err(anyhow::Error::from));
    Some(match result {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e:#}");
            1
        }
    })
}

fn compile_source(source: &str, target: &str) -> Result<Vec<u8>> {
    #[cfg(not(test))]
    if let Some(result) = compile_in_worker(source, target) {
        return result;
    }
    d3d::compile(source, "main", target)
}

#[cfg(not(test))]
fn compile_in_worker(source: &str, target: &str) -> Option<Result<Vec<u8>>> {
    use std::os::windows::process::CommandExt;

    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let exe = std::env::current_exe().ok()?;
    let dir = std::env::temp_dir().join("rivals-studio-shaders");
    std::fs::create_dir_all(&dir).ok()?;
    let stamp = format!("{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
    let input = dir.join(format!("{stamp}.hlsl"));
    let output = dir.join(format!("{stamp}.dxbc"));
    std::fs::write(&input, source).ok()?;

    let mut command = std::process::Command::new(exe);
    command
        .arg(WORKER_FLAG)
        .arg(target)
        .arg(&input)
        .arg(&output)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .creation_flags(0x0800_0000);

    let run = command.output();
    let code = std::fs::read(&output).ok();
    let _ = std::fs::remove_file(&input);
    let _ = std::fs::remove_file(&output);

    match run {
        Ok(done) if done.status.success() => code.filter(|c| c.starts_with(b"DXBC")).map(Ok),
        Ok(done) if done.status.code() == Some(1) => Some(Err(anyhow!(
            "D3DCompile failed: {}",
            String::from_utf8_lossy(&done.stderr).trim()
        ))),
        _ => None,
    }
}

type Compiled = Result<Option<Vec<u8>>>;
type Placed = (usize, usize, [u8; 16]);

fn compile_all(jobs: &[&SkyRecord], effect: &EffectSrc, opts: SkyShaderOptions) -> Vec<Compiled> {
    let next = AtomicUsize::new(0);
    let results: Vec<Mutex<Option<Compiled>>> = jobs.iter().map(|_| Mutex::new(None)).collect();
    let workers = std::thread::available_parallelism()
        .map(|n| n.get().saturating_sub(2))
        .unwrap_or(4)
        .clamp(1, 12)
        .min(jobs.len().max(1));

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(record) = jobs.get(i) else {
                    break;
                };
                let result = compile_shader(&record.name, record.kind, record.classic, effect, opts);
                if let Ok(mut slot) = results[i].lock() {
                    *slot = Some(result);
                }
            });
        }
    });

    results
        .into_iter()
        .map(|slot| {
            slot.into_inner()
                .ok()
                .flatten()
                .unwrap_or_else(|| Err(anyhow!("a sky shader job did not finish")))
        })
        .collect()
}

/// Returns a rebuilt `shaders_d3d11.pack` containing the new Classic & AdvSky shaders.
pub fn rebuild(original: &[u8], effect: &EffectSrc, opts: SkyShaderOptions) -> Result<Vec<u8>> {
    let mut data = original.to_vec();
    let records = sky_records(&data)?;

    let mut seen = HashSet::new();
    let jobs: Vec<&SkyRecord> = records
        .iter()
        .filter(|record| seen.insert((record.offset, record.name.clone())))
        .collect();
    let compiled = compile_all(&jobs, effect, opts);
    trim_cache();

    let mut built: HashMap<(usize, String), Option<Placed>> = HashMap::new();
    for (record, code) in jobs.iter().zip(compiled) {
        let entry = match code? {
            None => None,
            Some(code) => {
                let mut prefix = data[record.offset..record.offset + 12].to_vec();
                prefix[0] |= 1; // allow reading global constants (G[19].w time)
                let mut blob = prefix;
                blob.extend_from_slice(&code);
                let digest: [u8; 16] = Md5::digest(&blob).into();
                let offset = data.len();
                let size = blob.len();
                data.extend_from_slice(&blob);
                Some((offset, size, digest))
            }
        };
        built.insert((record.offset, record.name.clone()), entry);
    }

    let mut changed = 0usize;
    for record in &records {
        let Some(Some((offset, size, digest))) =
            built.get(&(record.offset, record.name.clone())).cloned()
        else {
            continue;
        };
        data[record.pos..record.pos + 16].copy_from_slice(&digest);
        data[record.pos + 16..record.pos + 20].copy_from_slice(&(offset as u32).to_le_bytes());
        data[record.pos + 20..record.pos + 24].copy_from_slice(&(size as u32).to_le_bytes());
        changed += 1;
    }

    if changed == 0 {
        bail!("no sky shaders matched in shaders_d3d11.pack");
    }
    Ok(data)
}
