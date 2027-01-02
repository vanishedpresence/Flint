//! Watches `rbx-storage.db` via `PRAGMA data_version` so newly cached assets or
//! reverted entries are automatically re-patched while Roblox runs.

use super::store::{Entry, Id, Stamp, Store};
use anyhow::Result;
use std::collections::HashMap;
use std::path::Path;

#[derive(Default)]
pub struct Change {
    pub written: Vec<Entry>,
    pub removed: Vec<Id>,
    pub touched: Vec<Stamp>,
}

impl Change {
    pub fn is_empty(&self) -> bool {
        self.written.is_empty() && self.removed.is_empty() && self.touched.is_empty()
    }
}

pub struct Watcher {
    store: Store,
    version: Option<i64>,
    known: HashMap<Id, Stamp>,
}

impl Watcher {
    pub fn new(dir: &Path, known: impl Iterator<Item = Stamp>) -> Result<Self> {
        Ok(Self {
            store: Store::open(dir, false)?,
            version: None,
            known: known.map(|s| (s.id, s)).collect(),
        })
    }

    pub fn poll(&mut self) -> Result<Option<Change>> {
        let version = self.store.data_version()?;
        if self.version == Some(version) {
            return Ok(None);
        }
        let mut change = Change::default();
        let mut seen: HashMap<Id, Stamp> = HashMap::with_capacity(self.known.len());
        for stamp in self.store.stamps()? {
            match self.known.get(&stamp.id) {
                Some(old) if old.size == stamp.size => {
                    if *old != stamp {
                        change.touched.push(stamp);
                    }
                }
                _ => match self.store.entry(&stamp.id) {
                    Ok(entry) => change.written.push(entry),
                    Err(_) => continue,
                },
            }
            seen.insert(stamp.id, stamp);
        }
        change.removed = self
            .known
            .keys()
            .filter(|id| !seen.contains_key(*id))
            .copied()
            .collect();
        self.known = seen;
        self.version = Some(version);
        Ok((!change.is_empty()).then_some(change))
    }
}

pub fn merge(entries: &mut Vec<Entry>, change: &Change) {
    let index: HashMap<Id, usize> = entries.iter().enumerate().map(|(i, e)| (e.id, i)).collect();
    for stamp in &change.touched {
        if let Some(&i) = index.get(&stamp.id) {
            entries[i].hits = stamp.hits;
            entries[i].atime = stamp.atime;
        }
    }
    for entry in &change.written {
        match index.get(&entry.id) {
            Some(&i) => entries[i] = entry.clone(),
            None => entries.push(entry.clone()),
        }
    }
    if !change.removed.is_empty() {
        let gone: std::collections::HashSet<&Id> = change.removed.iter().collect();
        entries.retain(|e| !gone.contains(&e.id));
    }
}
