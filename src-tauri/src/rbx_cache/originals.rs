//! Backup and restore of original cached entries before modification.

use super::store::{hex, parse_id, Entry, Id, Store};
use anyhow::{Context, Result};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Fingerprint {
    pub md5: String,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub texture: Option<String>,
}

impl Fingerprint {
    pub fn of(body: &[u8]) -> Self {
        Self {
            md5: format!("{:x}", Md5::digest(body)),
            size: body.len() as u64,
            texture: super::texture::content_hash(body),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Record {
    pub original: Fingerprint,
    pub replacement: Fingerprint,
    pub kind: String,
    #[serde(default)]
    pub dir: PathBuf,
}

#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    #[serde(default)]
    entries: BTreeMap<String, Record>,
}

pub struct Originals {
    dir: PathBuf,
    ledger: Ledger,
}

impl Originals {
    pub fn default_dir(data_dir: &Path) -> PathBuf {
        data_dir.join("originals")
    }

    pub fn load(dir: PathBuf) -> Result<Self> {
        let index = dir.join("originals.json");
        let ledger = match std::fs::read_to_string(&index) {
            Ok(text) => serde_json::from_str(&text)
                .with_context(|| format!("reading {}", index.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ledger::default(),
            Err(e) => return Err(e).with_context(|| format!("reading {}", index.display())),
        };
        Ok(Self { dir, ledger })
    }

    pub fn save(&self) -> Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let path = self.dir.join("originals.json");
        let tmp = path.with_extension("tmp");
        let json = serde_json::to_string_pretty(&self.ledger)?;
        std::fs::write(&tmp, json)?;
        std::fs::rename(&tmp, &path)?;
        Ok(())
    }

    fn backup_path(&self, id_hex: &str) -> PathBuf {
        self.dir.join(id_hex)
    }

    pub fn probably_replaced(&self, entry: &Entry) -> Option<&Record> {
        let rec = self.ledger.entries.get(&entry.id_hex)?;
        if rec.replacement.size == entry.body_len {
            Some(rec)
        } else {
            None
        }
    }

    pub fn contains_entry(&self, id_hex: &str) -> bool {
        self.ledger.entries.contains_key(id_hex)
    }

    pub fn replaced(&self, id: &Id, current: &Fingerprint) -> Option<&Record> {
        let rec = self.ledger.entries.get(&hex(id))?;
        if rec.replacement.size == current.size && rec.replacement.md5 == current.md5 {
            Some(rec)
        } else {
            None
        }
    }

    pub fn original_body(&self, id: &Id) -> Result<Vec<u8>> {
        let id_hex = hex(id);
        let path = self.backup_path(&id_hex);
        std::fs::read(&path).with_context(|| format!("reading backup {}", path.display()))
    }

    pub fn keep(
        &mut self,
        store: &Store,
        entry: &Entry,
        original_body: &[u8],
        replacement_body: &[u8],
    ) -> Result<()> {
        let id_hex = entry.id_hex.clone();
        std::fs::create_dir_all(&self.dir)?;
        let backup = self.backup_path(&id_hex);
        let original = Fingerprint::of(original_body);
        let backup_valid = std::fs::read(&backup)
            .map(|existing| {
                let fp = Fingerprint::of(&existing);
                fp.size == original.size && fp.md5 == original.md5
            })
            .unwrap_or(false);
        if !backup_valid {
            let tmp = backup.with_extension("tmp");
            std::fs::write(&tmp, original_body)
                .with_context(|| format!("writing backup temp {}", tmp.display()))?;
            if let Err(e) = std::fs::rename(&tmp, &backup) {
                let _ = std::fs::remove_file(&tmp);
                return Err(e).with_context(|| format!("committing backup {}", backup.display()));
            }
        }
        let replacement = Fingerprint::of(replacement_body);
        let kind = self
            .ledger
            .entries
            .get(&id_hex)
            .map(|r| r.kind.clone())
            .unwrap_or_else(|| entry.kind.to_string());
        self.ledger.entries.insert(
            id_hex,
            Record {
                original,
                replacement,
                kind,
                dir: store.dir.clone(),
            },
        );
        Ok(())
    }

    pub fn give_back(&mut self, store: &Store, id: &Id) -> Result<bool> {
        let id_hex = hex(id);
        let Some(rec) = self.ledger.entries.get(&id_hex).cloned() else {
            return Ok(false);
        };
        if !rec.dir.as_os_str().is_empty() && rec.dir != store.dir {
            return Ok(false);
        }
        match store.read_body(id) {
            Ok(current_body) => {
                let cur_fp = Fingerprint::of(&current_body);
                if cur_fp.md5 == rec.replacement.md5 && cur_fp.size == rec.replacement.size {
                    let orig = self.original_body(id)?;
                    // Preserve backup and ledger record if restoring fails (e.g. transient file lock).
                    store.replace_body(id, &orig)?;
                }
            }
            Err(_) => {
                // Only clean up ledger/backup when the entry is genuinely absent from the index.
                if store.entry(id).is_ok() {
                    return Ok(false);
                }
            }
        }
        let _ = std::fs::remove_file(self.backup_path(&id_hex));
        self.ledger.entries.remove(&id_hex);
        Ok(true)
    }

    pub fn restore_unclaimed(&mut self, store: &Store, claimed: &HashSet<Id>) -> usize {
        let keys: Vec<String> = self.ledger.entries.keys().cloned().collect();
        let mut restored = 0usize;
        for key in keys {
            let Some(id) = parse_id(&key) else { continue };
            if claimed.contains(&id) {
                continue;
            }
            if matches!(self.give_back(store, &id), Ok(true)) {
                restored += 1;
            }
        }
        restored
    }
}
