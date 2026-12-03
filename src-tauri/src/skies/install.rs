//! Finds every installed Roblox / bootstrapper client and installs or restores shaders_d3d11.pack.

use crate::cache::studio_data_dir;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const PACK_NAME: &str = "shaders_d3d11.pack";
const ORIGINAL_NAME: &str = "shaders_d3d11.pack.original";
const BACKUP_SUFFIX: &str = ".rivals-studio.bak";

#[derive(Clone, Debug)]
pub struct Client {
    #[allow(dead_code)]
    pub name: String,
    pub install: PathBuf,
    pub mods: Option<PathBuf>,
}

#[derive(Serialize, Deserialize)]
struct State {
    effect: String,
}

pub fn store_dir() -> Result<PathBuf> {
    let path = studio_data_dir().join("skies");
    std::fs::create_dir_all(&path)?;
    Ok(path)
}

pub fn find_clients() -> Result<Vec<Client>> {
    let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) else {
        bail!("LOCALAPPDATA is not set");
    };
    let launchers = [
        (
            "Voidstrap",
            PathBuf::from("Voidstrap/RblxVersions"),
            Some(PathBuf::from("Voidstrap/VoidstrapMods")),
        ),
        (
            "Voidstrap",
            PathBuf::from("Voidstrap/Versions"),
            Some(PathBuf::from("Voidstrap/Modifications")),
        ),
        (
            "Bloxstrap",
            PathBuf::from("Bloxstrap/Versions"),
            Some(PathBuf::from("Bloxstrap/Modifications")),
        ),
        (
            "Fishstrap",
            PathBuf::from("Fishstrap/Versions"),
            Some(PathBuf::from("Fishstrap/Modifications")),
        ),
        ("Roblox", PathBuf::from("Roblox/Versions"), None),
    ];

    let mut roots: Vec<(String, PathBuf, Option<PathBuf>)> = launchers
        .into_iter()
        .map(|(n, v, m)| (n.to_string(), local.join(v), m.map(|mp| local.join(mp))))
        .collect();
    roots.push((
        "Roblox".to_string(),
        PathBuf::from(r"C:\Program Files (x86)\Roblox\Versions"),
        None,
    ));
    roots.push((
        "Roblox".to_string(),
        PathBuf::from(r"C:\Program Files\Roblox\Versions"),
        None,
    ));

    let mut found = Vec::new();
    for (name, root, mods) in roots {
        if !root.is_dir() {
            continue;
        }
        let mut installs: Vec<PathBuf> = std::fs::read_dir(&root)
            .with_context(|| format!("reading {}", root.display()))?
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir() && p.join("shaders").join(PACK_NAME).is_file())
            .collect();
        installs.sort_by_key(|p| {
            std::cmp::Reverse(p.metadata().and_then(|m| m.modified()).ok())
        });
        for install in installs {
            found.push(Client {
                name: name.clone(),
                install,
                mods: mods.clone(),
            });
        }
    }
    Ok(found)
}

fn untouched(path: &Path) -> bool {
    std::fs::read(path)
        .ok()
        .is_some_and(|data| matches!(super::pack::is_rebuilt(&data), Ok(false)))
}

fn rebuilt_here(path: &Path) -> bool {
    std::fs::read(path)
        .ok()
        .is_some_and(|data| matches!(super::pack::is_rebuilt(&data), Ok(true)))
}

fn ensure_original(clients: &[Client], store: &Path) -> Result<PathBuf> {
    let saved = store.join(ORIGINAL_NAME);
    let mut installs: Vec<&Client> = clients.iter().collect();
    installs.sort_by_key(|c| {
        std::cmp::Reverse(c.install.metadata().and_then(|m| m.modified()).ok())
    });

    let source = installs.iter().find_map(|c| {
        let pack = c.install.join("shaders").join(PACK_NAME);
        let backup = PathBuf::from(format!("{}{BACKUP_SUFFIX}", pack.display()));
        [pack, backup].into_iter().find(|p| p.is_file() && untouched(p))
    });

    match source {
        Some(source) => {
            let current =
                std::fs::read(&source).with_context(|| format!("reading {}", source.display()))?;
            if std::fs::read(&saved).ok().as_deref() != Some(&current[..]) {
                std::fs::write(&saved, &current)
                    .with_context(|| format!("saving original from {}", source.display()))?;
            }
        }
        None if saved.is_file() => {}
        None => {
            let first = clients
                .first()
                .map(|c| c.install.join("shaders").join(PACK_NAME))
                .context("no shader pack to copy as original")?;
            std::fs::copy(&first, &saved)
                .with_context(|| format!("saving original from {}", first.display()))?;
        }
    }

    Ok(saved)
}

pub fn prepare_original() -> Result<(PathBuf, Vec<u8>)> {
    let clients = find_clients()?;
    if clients.is_empty() {
        bail!("Could not find any Roblox install with shaders_d3d11.pack.");
    }
    let store = store_dir()?;
    let path = ensure_original(&clients, &store)?;
    let bytes = std::fs::read(&path)?;
    Ok((path, bytes))
}

pub fn install_pack(edited: &[u8], effect_name: &str) -> Result<usize> {
    let clients = find_clients()?;
    if clients.is_empty() {
        bail!("Could not find any Roblox install with shaders_d3d11.pack.");
    }
    let store = store_dir()?;
    let mut count = 0usize;
    let mut seen_mods = HashSet::new();

    for client in &clients {
        if let Some(mods) = &client.mods {
            let target_dir = mods.join("shaders");
            if seen_mods.insert(target_dir.clone()) {
                std::fs::create_dir_all(&target_dir)?;
                let target = target_dir.join(PACK_NAME);
                if std::fs::write(&target, edited).is_ok() {
                    count += 1;
                }
            }
        }
        let target = client.install.join("shaders").join(PACK_NAME);
        let backup = PathBuf::from(format!("{}{BACKUP_SUFFIX}", target.display()));
        if !backup.is_file() {
            let _ = std::fs::copy(&target, &backup);
        }
        std::fs::write(&target, edited)?;
        count += 1;
    }

    let _ = std::fs::write(
        store.join("state.json"),
        serde_json::to_string_pretty(&State {
            effect: effect_name.into(),
        })?,
    );
    Ok(count)
}

pub fn remove_pack() -> Result<usize> {
    let clients = find_clients()?;
    let store = store_dir()?;
    let original = store.join(ORIGINAL_NAME);
    let original_bytes = std::fs::read(&original).ok();
    let mut restored = 0usize;
    let mut seen_mods = HashSet::new();

    for client in &clients {
        if let Some(mods) = &client.mods {
            let folder = mods.join("shaders");
            if seen_mods.insert(folder.clone()) {
                let pack = folder.join(PACK_NAME);
                if pack.is_file() && rebuilt_here(&pack) {
                    if std::fs::remove_file(&pack).is_ok() {
                        restored += 1;
                    }
                }
                if folder.is_dir() && std::fs::read_dir(&folder)?.next().is_none() {
                    let _ = std::fs::remove_dir(&folder);
                }
            }
        }
        let pack = client.install.join("shaders").join(PACK_NAME);
        let backup = PathBuf::from(format!("{}{BACKUP_SUFFIX}", pack.display()));
        if backup.is_file() {
            std::fs::copy(&backup, &pack)?;
            let _ = std::fs::remove_file(&backup);
            restored += 1;
        } else if let Some(original) = &original_bytes {
            if pack.is_file() {
                let size = pack.metadata()?.len();
                if size > original.len() as u64 + 10_000 {
                    std::fs::write(&pack, original)?;
                    restored += 1;
                }
            }
        }
    }
    let _ = std::fs::remove_file(store.join("state.json"));
    Ok(restored)
}
