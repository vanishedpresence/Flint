//! Direct `rbx-storage.db` / `rbx-storage` KTX2 mip-pack patcher & live watcher.
//!
//! Patches Roblox cache entries in place (updating all KTX2 mip packs via `contentHash`
//! and XXH32 integrity checksums), backs up originals in `originals.json` for 1-click
//! vanilla restore, and runs a 400ms background `PRAGMA data_version` watcher thread
//! to re-patch newly fetched or reverted entries while Roblox runs.

pub mod format;
pub mod integrity;
pub mod originals;
pub mod resolve;
pub mod store;
pub mod texture;
pub mod watch;

use crate::config::RivalsProfile;
use anyhow::Result;
use image::RgbaImage;
use md5::{Digest, Md5};
use originals::{Fingerprint, Originals};
use resolve::IdMap;
use std::borrow::Cow;
use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use store::{Entry, Id, Store};
use texture::Pack;
use tracing::{info, warn};
use watch::Watcher;

#[derive(Clone, Debug, Default)]
pub struct CacheSyncReport {
    pub patched_entries: usize,
    pub restored_entries: usize,
    pub matched_targets: usize,
    pub waiting_targets: usize,
    pub unmatched_sound_targets: usize,
    pub unmatched_mesh_targets: usize,
    pub evicted_audio_entries: usize,
    pub cache_dirs: usize,
    pub notes: Vec<String>,
}

#[derive(Clone)]
pub struct PreparedRule {
    pub name: String,
    pub is_sound: bool,
    pub target_ids: Vec<u64>,
    pub payload: PayloadKind,
}

#[derive(Clone)]
pub enum PayloadKind {
    Bytes(Arc<Vec<u8>>),
    Strip,
    StripMesh,
}

#[derive(Clone)]
pub struct ActiveCacheRules {
    pub generation: u64,
    pub synced_gen: u64,
    pub rules: Vec<PreparedRule>,
}

pub type SharedCacheRules = Arc<Mutex<ActiveCacheRules>>;

pub fn new_shared_rules() -> SharedCacheRules {
    Arc::new(Mutex::new(ActiveCacheRules {
        generation: 0,
        synced_gen: 0,
        rules: Vec::new(),
    }))
}

struct CompiledPayload {
    bytes: Arc<Vec<u8>>,
    digest: [u8; 16],
    image: OnceCell<Option<RgbaImage>>,
}

impl CompiledPayload {
    fn from_kind(kind: &PayloadKind, is_sound: bool) -> Self {
        let bytes = match kind {
            PayloadKind::Bytes(b) => b.clone(),
            PayloadKind::Strip if is_sound => crate::proxy::silent_wav_bytes().clone(),
            PayloadKind::Strip => Arc::new(Vec::new()),
            PayloadKind::StripMesh => crate::proxy::degenerate_filemesh_v2_bytes().clone(),
        };
        Self {
            digest: Md5::digest(&bytes[..]).into(),
            bytes,
            image: OnceCell::new(),
        }
    }

    fn image(&self) -> Option<&RgbaImage> {
        let decode = || match format::sniff(&self.bytes) {
            _ if self.bytes.is_empty() => Some(texture::blank()),
            "png" | "jpeg" | "gif" | "webp" => {
                image::load_from_memory(&self.bytes).ok().map(|i| i.to_rgba8())
            }
            "ktx2" => texture::decode_ktx2(&self.bytes, u32::MAX).ok(),
            _ => None,
        };
        self.image.get_or_init(decode).as_ref()
    }

    fn fit(&self, kind: &str, current: &[u8]) -> Cow<'_, [u8]> {
        let raw = Cow::Borrowed(&self.bytes[..]);
        if !format::is_image(kind) {
            return raw;
        }
        let Some(image) = self.image() else {
            return raw;
        };
        let foreign = self.bytes.is_empty() || format::sniff(&self.bytes) == "ktx2";
        match (kind, Pack::parse(current)) {
            ("ktx2", Some(pack)) => pack.refit(image).into(),
            ("ktx2", None) if format::sniff(&self.bytes) != "ktx2" => {
                texture::encode_ktx2(image.width(), image.height(), image.as_raw())
                    .map_or(raw, Cow::Owned)
            }
            ("png" | "jpeg" | "gif" | "webp", _) if foreign => {
                let mut png = std::io::Cursor::new(Vec::new());
                match image.write_to(&mut png, image::ImageFormat::Png) {
                    Ok(()) => png.into_inner().into(),
                    Err(_) => raw,
                }
            }
            _ => raw,
        }
    }

    fn held_by(&self, kind: &str, current: &[u8]) -> bool {
        if kind == "ktx2" {
            if let (Some(pack), Some(image)) = (Pack::parse(current), self.image()) {
                return <[u8; 16]>::from(Md5::digest(current))
                    == texture::refit_digest(&pack, &self.digest, image);
            }
        }
        current == &*self.fit(kind, current)
    }
}

fn normalize_asset_id(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let stripped = if let Some(idx) = trimmed.to_ascii_lowercase().find("rbxassetid://") {
        &trimmed[idx + "rbxassetid://".len()..]
    } else {
        trimmed
    };
    let digits: String = stripped
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse::<u64>().ok().filter(|&id| id > 0)
    }
}

/// Builds cache patching rules from the profile directory.
/// Note: when `skybox` uses `hlsl_shader`, the D3D11 shader compiler renders over the skybox
/// directly, so we avoid replacing `skybox` asset IDs in `rbx-storage.db` with static PNGs.
pub fn build_rules_from_profile(profile_dir: &Path, profile: &RivalsProfile) -> Vec<PreparedRule> {
    let mut out = Vec::new();
    for rule in &profile.rules {
        if !rule.enabled {
            continue;
        }
        if rule.category == "skybox" {
            continue;
        }
        let ids: Vec<u64> = rule
            .replace_ids
            .iter()
            .filter_map(|s| normalize_asset_id(s))
            .collect();
        if ids.is_empty() {
            continue;
        }
        if rule.category == "arms" || rule.mode == "strip_mesh" {
            out.push(PreparedRule {
                name: rule.name.clone(),
                is_sound: false,
                target_ids: ids,
                payload: PayloadKind::StripMesh,
            });
            continue;
        }
        let is_sound = rule.category == "sound";
        if rule.mode == "strip" {
            out.push(PreparedRule {
                name: rule.name.clone(),
                is_sound,
                target_ids: ids,
                payload: PayloadKind::Strip,
            });
            continue;
        }

        // 1:1 paired cubemap faces (6 faces mapped to 6 Asset IDs)
        if rule.local_files.len() > 1 && rule.local_files.len() == ids.len() {
            for (aid, rel) in ids.iter().zip(rule.local_files.iter()) {
                if let Ok(bytes) = std::fs::read(profile_dir.join(rel)) {
                    out.push(PreparedRule {
                        name: format!("{} ({})", rule.name, aid),
                        is_sound,
                        target_ids: vec![*aid],
                        payload: PayloadKind::Bytes(Arc::new(bytes)),
                    });
                }
            }
            continue;
        }

        let rel = match rule.local_files.first() {
            Some(r) => r.as_str(),
            None if rule.category == "skybox" => "assets/skybox/sky_ft.png",
            None => continue,
        };
        if let Ok(bytes) = std::fs::read(profile_dir.join(rel)) {
            out.push(PreparedRule {
                name: rule.name.clone(),
                is_sound,
                target_ids: ids,
                payload: PayloadKind::Bytes(Arc::new(bytes)),
            });
        }
    }
    out
}

struct CacheResolver<'a> {
    store: &'a Store,
    entries: &'a [Entry],
    idmap: &'a IdMap,
    originals: Option<&'a Originals>,
    by_size: HashMap<u64, Vec<usize>>,
    md5s: RefCell<HashMap<usize, String>>,
    textures: OnceCell<HashMap<String, Vec<usize>>>,
}

impl<'a> CacheResolver<'a> {
    fn new(
        store: &'a Store,
        entries: &'a [Entry],
        idmap: &'a IdMap,
        originals: Option<&'a Originals>,
    ) -> Self {
        let mut by_size: HashMap<u64, Vec<usize>> = HashMap::new();
        for (i, e) in entries.iter().enumerate() {
            if !e.wrapped || e.kind == "redirect" {
                continue;
            }
            let original_sz = originals
                .and_then(|o| o.probably_replaced(e))
                .map(|r| r.original.size);
            if let Some(sz) = original_sz.filter(|sz| *sz != e.body_len) {
                by_size.entry(sz).or_default().push(i);
            }
            if (e.wrapped && !matches!(e.kind, "redirect" | "missing")) || original_sz.is_some() {
                by_size.entry(e.body_len).or_default().push(i);
            }
        }
        Self {
            store,
            entries,
            idmap,
            originals,
            by_size,
            md5s: RefCell::default(),
            textures: OnceCell::new(),
        }
    }

    fn md5(&self, i: usize) -> Result<String> {
        if let Some(m) = self.md5s.borrow().get(&i) {
            return Ok(m.clone());
        }
        let current = Fingerprint::of(&self.store.read_body(&self.entries[i].id)?);
        let m = match self
            .originals
            .and_then(|o| o.replaced(&self.entries[i].id, &current))
        {
            Some(rec) => rec.original.md5.clone(),
            None => current.md5,
        };
        self.md5s.borrow_mut().insert(i, m.clone());
        Ok(m)
    }

    fn content(&self, i: usize) -> Result<Vec<u8>> {
        let id = &self.entries[i].id;
        let current = self.store.read_body(id)?;
        match self
            .originals
            .filter(|o| o.replaced(id, &Fingerprint::of(&current)).is_some())
        {
            Some(o) => o.original_body(id),
            None => Ok(current),
        }
    }

    fn kind(&self, i: usize) -> &str {
        match self
            .originals
            .and_then(|o| o.probably_replaced(&self.entries[i]))
        {
            Some(rec) => &rec.kind,
            None => self.entries[i].kind,
        }
    }

    fn textures(&self) -> &HashMap<String, Vec<usize>> {
        self.textures.get_or_init(|| {
            let mut packs: HashMap<String, Vec<usize>> = HashMap::new();
            for (i, e) in self.entries.iter().enumerate() {
                if let Some(hash) = texture::hash_of(self.store, e) {
                    packs.entry(hash).or_default().push(i);
                }
            }
            packs
        })
    }

    fn resolve_asset(&self, asset_id: u64) -> Result<(Vec<usize>, bool, bool)> {
        let Some(prints) = self.idmap.assets.get(&asset_id.to_string()) else {
            return Ok((Vec::new(), true, false));
        };
        if prints.is_empty() {
            return Ok((Vec::new(), true, false));
        }
        let mut found = Vec::new();
        for fp in prints {
            if let Some(indices) = self.by_size.get(&fp.size) {
                for &i in indices {
                    if let Ok(m) = self.md5(i) {
                        if m == fp.md5 {
                            found.push(i);
                        }
                    }
                }
            }
        }
        let mut hashes: Vec<String> = prints.iter().filter_map(|fp| fp.texture.clone()).collect();
        hashes.extend(
            found
                .iter()
                .filter_map(|&i| texture::hash_of(self.store, &self.entries[i])),
        );
        for hash in &hashes {
            if let Some(pack_indices) = self.textures().get(hash) {
                found.extend(pack_indices);
            }
        }
        found.sort_unstable();
        found.dedup();
        let waiting = found.is_empty();
        Ok((found, waiting, false))
    }
}

fn apply_rules_to_store(
    data_dir: &Path,
    cache_dir: &Path,
    rules: &[PreparedRule],
    only: Option<&HashSet<Id>>,
    sync_unclaimed: bool,
) -> Result<CacheSyncReport> {
    let mut report = CacheSyncReport::default();
    let store = Store::open(cache_dir, true)?;
    let entries = store.list()?;
    let idmap_path = IdMap::default_path(data_dir);
    let mut idmap = IdMap::load(&idmap_path)?;

    resolve::set_place(store::latest_place_id(cache_dir));

    let all_ids: Vec<u64> = rules
        .iter()
        .flat_map(|r| r.target_ids.iter().copied())
        .collect();
    let mesh_ids: HashSet<u64> = rules
        .iter()
        .filter(|r| matches!(r.payload, PayloadKind::StripMesh))
        .flat_map(|r| r.target_ids.iter().copied())
        .collect();
    if resolve::identify_with_mesh_targets(&store, &entries, &mut idmap, &all_ids, &mesh_ids) {
        let _ = idmap.save(&idmap_path);
    }

    let mut originals = Originals::load(Originals::default_dir(data_dir))?;
    let resolver = CacheResolver::new(&store, &entries, &idmap, Some(&originals));

    let mut claimed: HashSet<Id> = HashSet::new();
    let mut planned: Vec<(usize, CompiledPayload)> = Vec::new();

    for rule in rules {
        let is_mesh_strip = matches!(rule.payload, PayloadKind::StripMesh);
        let mut matched = Vec::new();
        for &aid in &rule.target_ids {
            match resolver.resolve_asset(aid) {
                Ok((indices, waiting, _refused)) => {
                    if !indices.is_empty() {
                        report.matched_targets += 1;
                        matched.extend(indices);
                    } else if waiting {
                        report.waiting_targets += 1;
                        if rule.is_sound {
                            report.unmatched_sound_targets += 1;
                        } else if is_mesh_strip {
                            report.unmatched_mesh_targets += 1;
                        }
                    }
                }
                Err(e) => report.notes.push(format!("Asset {}: {:#}", aid, e)),
            }
        }
        matched.sort_unstable();
        matched.dedup();
        for idx in matched {
            claimed.insert(entries[idx].id);
            if only.map_or(true, |set| set.contains(&entries[idx].id)) {
                let compiled = CompiledPayload::from_kind(&rule.payload, rule.is_sound);
                planned.push((idx, compiled));
            }
        }
    }

    // Deduplicate writes by entry index (later rule wins if overlapping)
    let mut writes_by_idx: HashMap<usize, CompiledPayload> = HashMap::new();
    for (idx, payload) in planned {
        writes_by_idx.insert(idx, payload);
    }

    let mut to_patch: Vec<(usize, Vec<u8>, Vec<u8>)> = Vec::new();
    for (idx, payload) in writes_by_idx {
        let entry = &entries[idx];
        let kind = resolver.kind(idx);
        let Ok(current) = store.read_body(&entry.id) else {
            continue;
        };
        if payload.held_by(kind, &current) {
            continue;
        }
        let Ok(original_body) = resolver.content(idx) else {
            continue;
        };
        let replacement = payload.fit(kind, &original_body).into_owned();
        to_patch.push((idx, original_body, replacement));
    }

    for (idx, original_body, replacement) in to_patch {
        let entry = &entries[idx];
        let is_proxy_override = entry.url.contains("/rivals-override/");
        if !is_proxy_override {
            if let Err(e) = originals.keep(&store, entry, &original_body, &replacement) {
                report
                    .notes
                    .push(format!("Backup {}: {:#}", entry.id_hex, e));
                continue;
            }
        }
        match store.replace_body(&entry.id, &replacement) {
            Ok(_) => {
                report.patched_entries += 1;
            }
            Err(e) => {
                report
                    .notes
                    .push(format!("Patch {}: {:#}", entry.id_hex, e));
            }
        }
    }

    let mut originals_dirty = report.patched_entries > 0;
    if sync_unclaimed {
        let unclaimed_restored = originals.restore_unclaimed(&store, &claimed);
        if unclaimed_restored > 0 {
            originals_dirty = true;
            report.restored_entries += unclaimed_restored;
        }
        // Remove unclaimed synthetic /rivals-override/ rows so Roblox re-fetches clean vanilla assets
        for entry in &entries {
            if entry.url.contains("/rivals-override/") && !claimed.contains(&entry.id) {
                if matches!(store.delete_entry(&entry.id), Ok(true)) {
                    report.restored_entries += 1;
                }
            }
        }
    }
    if originals_dirty {
        originals.save()?;
    }
    Ok(report)
}

/// Incremental watcher pass that inspects only newly written cache entries (`change.written`),
/// eliminating full-store 16-thread disk scans while Roblox is actively running.
fn apply_rules_incremental(
    data_dir: &Path,
    cache_dir: &Path,
    rules: &[PreparedRule],
    written: &[Entry],
) -> Result<CacheSyncReport> {
    if written.is_empty() || rules.is_empty() {
        return Ok(CacheSyncReport::default());
    }

    let store = Store::open(cache_dir, true)?;
    let idmap_path = IdMap::default_path(data_dir);
    let mut idmap = IdMap::load(&idmap_path)?;
    resolve::set_place(store::latest_place_id(cache_dir));

    let all_ids: Vec<u64> = rules
        .iter()
        .flat_map(|r| r.target_ids.iter().copied())
        .collect();
    let idmap_dirty = resolve::resolve_written_locally(&store, written, &mut idmap, &all_ids);
    if idmap_dirty {
        let _ = idmap.save(&idmap_path);
    }

    let wrote_locator = written.iter().any(|e| {
        let url_l = e.url.to_ascii_lowercase();
        e.category == 29
            || e.kind == "asset-map"
            || e.kind == "json"
            || e.kind == "redirect"
            || url_l.contains("/assets/batch")
            || url_l.contains("/v2/asset")
            || url_l.contains("/assetid/")
    });

    let mut originals = Originals::load(Originals::default_dir(data_dir))?;
    let resolver = CacheResolver::new(&store, written, &idmap, Some(&originals));

    let mut report = CacheSyncReport::default();
    let mut writes_by_idx: HashMap<usize, CompiledPayload> = HashMap::new();
    let mut need_full_locator_backfill = false;

    for rule in rules {
        let mut matched = Vec::new();
        for &aid in &rule.target_ids {
            if let Ok((indices, waiting, _refused)) = resolver.resolve_asset(aid) {
                if !indices.is_empty() {
                    report.matched_targets += 1;
                    matched.extend(indices);
                } else if waiting {
                    report.waiting_targets += 1;
                    if wrote_locator && idmap_dirty {
                        need_full_locator_backfill = true;
                    }
                }
            }
        }
        matched.sort_unstable();
        matched.dedup();
        for idx in matched {
            writes_by_idx.insert(idx, CompiledPayload::from_kind(&rule.payload, rule.is_sound));
        }
    }

    if need_full_locator_backfill {
        drop(resolver);
        drop(originals);
        drop(store);
        return apply_rules_to_store(data_dir, cache_dir, rules, None, false);
    }

    let mut to_patch: Vec<(usize, Vec<u8>, Vec<u8>)> = Vec::new();
    for (idx, payload) in writes_by_idx {
        let entry = &written[idx];
        let kind = resolver.kind(idx);
        let Ok(current) = store.read_body(&entry.id) else {
            continue;
        };
        if payload.held_by(kind, &current) {
            continue;
        }
        let Ok(original_body) = resolver.content(idx) else {
            continue;
        };
        let replacement = payload.fit(kind, &original_body).into_owned();
        to_patch.push((idx, original_body, replacement));
    }
    drop(resolver);

    for (idx, original_body, replacement) in to_patch {
        let entry = &written[idx];
        if !entry.url.contains("/rivals-override/") {
            if let Err(e) = originals.keep(&store, entry, &original_body, &replacement) {
                report
                    .notes
                    .push(format!("Backup {}: {:#}", entry.id_hex, e));
                continue;
            }
        }
        match store.replace_body(&entry.id, &replacement) {
            Ok(_) => report.patched_entries += 1,
            Err(e) => report
                .notes
                .push(format!("Patch {}: {:#}", entry.id_hex, e)),
        }
    }

    if report.patched_entries > 0 {
        originals.save()?;
    }
    Ok(report)
}

fn evict_unmatched_proxy_entries(
    data_dir: &Path,
    cache_dir: &Path,
    force_all_audio: bool,
    evict_audio: bool,
    sound_target_ids: &[u64],
    evict_meshes: bool,
    arm_target_ids: &[u64],
) -> usize {
    let Ok(store) = Store::open(cache_dir, true) else {
        return 0;
    };
    let Ok(entries) = store.list() else {
        return 0;
    };
    let originals = Originals::load(Originals::default_dir(data_dir)).ok();
    let mut removed = 0usize;
    for e in &entries {
        let backed_up = originals
            .as_ref()
            .is_some_and(|o| o.contains_entry(&e.id_hex));
        let url_l = e.url.to_ascii_lowercase();
        let is_proxy_override = url_l.contains("/rivals-override/");
        let is_locator_entry = url_l.contains("/assets/batch")
            || url_l.contains("/v2/asset")
            || url_l.contains("/assetid/")
            || e.category == 29
            || e.kind == "asset-map"
            || e.kind == "json";
        let is_audio_entry = format::is_audio(e.kind) || e.asset_type == Some(3);
        let is_mesh_entry = e.kind == "mesh" || matches!(e.asset_type, Some(4 | 40));
        let matches_sound_locator = sound_target_ids
            .iter()
            .any(|&aid| resolve::url_matches_asset_id(&e.url, aid));
        let matches_arm_locator = arm_target_ids
            .iter()
            .any(|&aid| resolve::url_matches_asset_id(&e.url, aid));
        let should_delete = if force_all_audio {
            is_audio_entry
                || is_locator_entry
                || is_proxy_override
                || matches_sound_locator
                || (evict_meshes && (is_mesh_entry || matches_arm_locator))
        } else {
            is_proxy_override
                || (!backed_up
                    && ((evict_audio
                        && (is_audio_entry || is_locator_entry || matches_sound_locator))
                        || (evict_meshes
                            && (is_mesh_entry || is_locator_entry || matches_arm_locator))))
        };
        if should_delete && matches!(store.delete_entry(&e.id), Ok(true)) {
            removed += 1;
        }
    }
    removed
}

/// Immediately syncs the active profile's overrides into all detected Roblox `rbx-storage.db` caches.
pub fn sync_profile_to_cache(
    data_dir: &Path,
    profile_dir: &Path,
    profile: &RivalsProfile,
    shared_rules: &SharedCacheRules,
) -> CacheSyncReport {
    sync_profile_to_cache_with_proxy(data_dir, profile_dir, profile, shared_rules, false, false)
}

pub fn sync_profile_to_cache_with_proxy(
    data_dir: &Path,
    profile_dir: &Path,
    profile: &RivalsProfile,
    shared_rules: &SharedCacheRules,
    proxy_armed: bool,
    force_evict_audio: bool,
) -> CacheSyncReport {
    let prepared = build_rules_from_profile(profile_dir, profile);
    let sound_target_ids: Vec<u64> = prepared
        .iter()
        .filter(|r| r.is_sound)
        .flat_map(|r| r.target_ids.iter().copied())
        .collect();
    let arm_target_ids: Vec<u64> = prepared
        .iter()
        .filter(|r| matches!(r.payload, PayloadKind::StripMesh))
        .flat_map(|r| r.target_ids.iter().copied())
        .collect();
    let has_sound_rules = !sound_target_ids.is_empty();
    let has_arm_rules = !arm_target_ids.is_empty();

    let my_gen = if let Ok(mut guard) = shared_rules.lock() {
        guard.generation += 1;
        guard.rules = prepared.clone();
        guard.generation
    } else {
        0
    };

    let dirs = Store::find_cache_dirs();
    let mut total = CacheSyncReport {
        cache_dirs: dirs.len(),
        ..Default::default()
    };
    for dir in dirs {
        match apply_rules_to_store(data_dir, &dir, &prepared, None, true) {
            Ok(rep) => {
                total.patched_entries += rep.patched_entries;
                total.restored_entries += rep.restored_entries;
                total.matched_targets += rep.matched_targets;
                total.waiting_targets += rep.waiting_targets;
                total.unmatched_sound_targets += rep.unmatched_sound_targets;
                total.unmatched_mesh_targets += rep.unmatched_mesh_targets;
                total.notes.extend(rep.notes);

                let evict_audio = has_sound_rules
                    && (force_evict_audio || (proxy_armed && rep.unmatched_sound_targets > 0));
                let evict_meshes = proxy_armed && has_arm_rules && rep.unmatched_mesh_targets > 0;
                if evict_audio || evict_meshes {
                    total.evicted_audio_entries += evict_unmatched_proxy_entries(
                        data_dir,
                        &dir,
                        force_evict_audio && has_sound_rules,
                        evict_audio,
                        &sound_target_ids,
                        evict_meshes,
                        &arm_target_ids,
                    );
                }
            }
            Err(e) => {
                warn!("Cache sync failed on {}: {:#}", dir.display(), e);
                total.notes.push(format!("{}: {:#}", dir.display(), e));
            }
        }
    }
    if my_gen > 0 {
        if let Ok(mut guard) = shared_rules.lock() {
            if guard.generation == my_gen {
                guard.synced_gen = my_gen;
            }
        }
    }
    info!(
        "rbx-storage sync complete: {} patched, {} restored, {} matched, {} waiting, {} evicted proxy entries",
        total.patched_entries,
        total.restored_entries,
        total.matched_targets,
        total.waiting_targets,
        total.evicted_audio_entries
    );
    total
}

/// Restores every entry backed up in `originals.json` across all detected Roblox caches.
pub fn restore_all_cached(data_dir: &Path, shared_rules: &SharedCacheRules) -> Result<usize> {
    if let Ok(mut guard) = shared_rules.lock() {
        guard.generation += 1;
        guard.rules.clear();
    }
    let mut restored = 0usize;
    let dirs = Store::find_cache_dirs();
    if dirs.is_empty() {
        return Ok(0);
    }
    let mut originals = Originals::load(Originals::default_dir(data_dir))?;
    let empty = HashSet::new();
    for dir in dirs {
        if let Ok(store) = Store::open(&dir, true) {
            restored += originals.restore_unclaimed(&store, &empty);
            if let Ok(entries) = store.list() {
                for e in &entries {
                    if e.url.contains("/rivals-override/")
                        && matches!(store.delete_entry(&e.id), Ok(true))
                    {
                        restored += 1;
                    }
                }
            }
        }
    }
    if restored > 0 {
        originals.save()?;
    }
    Ok(restored)
}

/// Fast OS shutdown restore: restores all backed-up entries in `originals.json` without scanning `store.list()`.
pub fn fast_restore_all_cached(data_dir: &Path, shared_rules: &SharedCacheRules) -> Result<usize> {
    if let Ok(mut guard) = shared_rules.lock() {
        guard.generation += 1;
        guard.rules.clear();
    }
    let dirs = Store::find_cache_dirs();
    if dirs.is_empty() {
        return Ok(0);
    }
    let mut originals = Originals::load(Originals::default_dir(data_dir))?;
    let empty = HashSet::new();
    let mut restored = 0usize;
    for dir in dirs {
        if let Ok(store) = Store::open(&dir, true) {
            restored += originals.restore_unclaimed(&store, &empty);
        }
    }
    if restored > 0 {
        originals.save()?;
    }
    Ok(restored)
}

/// Starts a background daemon thread watching `rbx-storage.db` (`PRAGMA data_version`) incrementally
/// so newly downloaded or reverted assets are patched live with near-zero CPU overhead.
pub fn spawn_watcher(data_dir: PathBuf, shared_rules: SharedCacheRules, shutdown: Arc<AtomicBool>) {
    std::thread::spawn(move || {
        struct WatchedDir {
            dir: PathBuf,
            watcher: Watcher,
            needs_initial_sync: bool,
        }
        let mut watchers: Vec<WatchedDir> = Vec::new();
        let mut last_seen_gen = 0u64;
        let mut dir_scan_tick: u32 = 25;

        loop {
            for _ in 0..3 {
                if shutdown.load(Ordering::Relaxed) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            if shutdown.load(Ordering::Relaxed) {
                return;
            }

            let (rules, rules_gen, synced_gen) = match shared_rules.lock() {
                Ok(g) => (g.rules.clone(), g.generation, g.synced_gen),
                Err(_) => continue,
            };

            if rules.is_empty() {
                watchers.clear();
                last_seen_gen = rules_gen;
                dir_scan_tick = 25;
                continue;
            }

            watchers.retain(|w| w.dir.join("rbx-storage.db").is_file());
            dir_scan_tick = dir_scan_tick.saturating_add(1);
            let gen_changed = rules_gen != last_seen_gen;
            if watchers.is_empty() || gen_changed || dir_scan_tick >= 25 {
                dir_scan_tick = 0;
                for dir in Store::find_cache_dirs() {
                    if shutdown.load(Ordering::Relaxed) {
                        return;
                    }
                    if !watchers.iter().any(|w| w.dir == dir) {
                        if let Ok(store) = Store::open(&dir, false) {
                            if let Ok(stamps) = store.stamps() {
                                if let Ok(w) = Watcher::new(&dir, stamps.into_iter()) {
                                    watchers.push(WatchedDir {
                                        dir: dir.clone(),
                                        watcher: w,
                                        needs_initial_sync: rules_gen != synced_gen,
                                    });
                                }
                            }
                        }
                    }
                }
            }

            let force_all_gen = gen_changed && rules_gen != synced_gen;
            last_seen_gen = rules_gen;

            for wd in &mut watchers {
                if shutdown.load(Ordering::Relaxed) {
                    return;
                }
                let force_this = force_all_gen || wd.needs_initial_sync;
                let change = match wd.watcher.poll() {
                    Ok(Some(c)) => c,
                    Ok(None) => {
                        if !force_this {
                            continue;
                        }
                        watch::Change::default()
                    }
                    Err(_) => continue,
                };

                if change.written.is_empty() && !force_this {
                    continue;
                }

                let res = if force_this {
                    wd.needs_initial_sync = false;
                    apply_rules_to_store(&data_dir, &wd.dir, &rules, None, false)
                } else {
                    apply_rules_incremental(&data_dir, &wd.dir, &rules, &change.written)
                };

                if let Ok(rep) = res {
                    if rep.patched_entries > 0 {
                        info!(
                            "Live watcher patched {} newly written/reverted entry(s) in {}",
                            rep.patched_entries,
                            wd.dir.display()
                        );
                    }
                }
            }
        }
    });
}
