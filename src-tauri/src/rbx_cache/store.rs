//! Access to the Roblox client cache: `rbx-storage.db` index and `rbx-storage` blobs.

use super::format::{self, Header};
use super::integrity;
use anyhow::{anyhow, bail, Context, Result};
use rusqlite::{params, Connection, OpenFlags};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

pub type Id = [u8; 16];

/// Roblox stores entries up to this size inline inside `rbx-storage.db` and larger ones as files.
pub const INLINE_MAX: usize = 7000;
const HEAD_BYTES: usize = 4096;
const MAX_WRAPPER: usize = 1 << 20;

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct Entry {
    pub id: Id,
    pub id_hex: String,
    pub size: u64,
    pub hits: i64,
    pub atime: i64,
    pub category: i64,
    pub ttl: i64,
    pub inline: bool,
    pub kind: &'static str,
    pub wrapped: bool,
    pub url: String,
    pub status: u32,
    pub asset_type: Option<u32>,
    pub body_len: u64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stamp {
    pub id: Id,
    pub size: i64,
    pub hits: i64,
    pub atime: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Kept {
    pub raw: Vec<u8>,
    pub hits: i64,
    pub atime: i64,
    pub category: i64,
    pub score: i64,
    pub ttl: i64,
}

struct Row {
    id: Id,
    size: i64,
    hits: i64,
    atime: i64,
    category: i64,
    ttl: i64,
    inline: bool,
}

impl Entry {
    fn new(row: Row, d: Described) -> Self {
        Self {
            id: row.id,
            id_hex: hex(&row.id),
            size: row.size.max(0) as u64,
            hits: row.hits,
            atime: row.atime,
            category: row.category,
            ttl: row.ttl,
            inline: row.inline,
            kind: d.kind,
            wrapped: d.wrapped,
            url: d.url,
            status: d.status,
            asset_type: d.asset_type,
            body_len: d.body_len,
        }
    }

    pub fn stamp(&self) -> Stamp {
        Stamp {
            id: self.id,
            size: self.size as i64,
            hits: self.hits,
            atime: self.atime,
        }
    }

    fn describe(&mut self, d: Described) {
        self.kind = d.kind;
        self.wrapped = d.wrapped;
        self.url = d.url;
        self.status = d.status;
        self.asset_type = d.asset_type;
        self.body_len = d.body_len;
    }
}

pub fn hex(id: &[u8]) -> String {
    id.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn parse_id(text: &str) -> Option<Id> {
    if text.len() != 32 || !text.is_ascii() {
        return None;
    }
    let mut id = [0u8; 16];
    for (i, byte) in id.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(id)
}

fn blob_path(blobs: &Path, id_hex: &str) -> PathBuf {
    blobs.join(&id_hex[..2]).join(id_hex)
}

pub fn blob_dir(dir: &Path) -> PathBuf {
    let beside = dir.join("rbx-storage");
    if beside.is_dir() {
        return beside;
    }
    let sober = dir
        .ancestors()
        .nth(3)
        .map(|root| root.join("cache").join("sober").join("rbx-storage"));
    match sober {
        Some(path) if dir.ends_with("data/sober/appData") && path.is_dir() => path,
        _ => beside,
    }
}

struct Described {
    kind: &'static str,
    wrapped: bool,
    url: String,
    status: u32,
    asset_type: Option<u32>,
    body_len: u64,
}

fn describe(head: &[u8], total: u64, category: i64) -> Described {
    match format::parse_header(head) {
        Some(h) => {
            let body = &head[h.body_offset..];
            let body_len = total.saturating_sub(h.body_offset as u64);
            let kind = if body_len == 0 && (300..400).contains(&h.status) {
                "redirect"
            } else {
                format::sniff(body)
            };
            Described {
                kind,
                wrapped: true,
                asset_type: format::asset_type_id(&h.headers),
                url: h.url,
                status: h.status,
                body_len,
            }
        }
        None => {
            let kind = match (format::sniff(head), category) {
                ("binary", 22) => "csg-physics",
                ("binary", 21) => "zstd-blob",
                ("json", 29) => "asset-map",
                (k, _) => k,
            };
            Described {
                kind,
                wrapped: false,
                url: String::new(),
                status: 0,
                asset_type: None,
                body_len: total,
            }
        }
    }
}

fn read_head(path: &Path) -> std::io::Result<Vec<u8>> {
    let mut file = std::fs::File::open(path)?;
    let mut buf = Vec::with_capacity(HEAD_BYTES);
    file.by_ref().take(HEAD_BYTES as u64).read_to_end(&mut buf)?;
    for _ in 0..2 {
        let wanted = match format::wrapper_len(&buf) {
            Some(len) => len.saturating_add(64).min(MAX_WRAPPER),
            None => break,
        };
        if wanted <= buf.len() {
            break;
        }
        let more = (wanted - buf.len()) as u64;
        if file.by_ref().take(more).read_to_end(&mut buf)? < more as usize {
            break;
        }
    }
    Ok(buf)
}

pub struct Store {
    pub dir: PathBuf,
    blobs: PathBuf,
    conn: Connection,
}

impl Store {
    /// Locates all candidate Roblox cache folders holding `rbx-storage.db`.
    pub fn find_cache_dirs() -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Some(dir) = crate::cache::find_roblox_dir() {
            if dir.join("rbx-storage.db").is_file() {
                out.push(dir);
            }
        }
        #[cfg(windows)]
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let local_p = PathBuf::from(local);
            for folder in ["Roblox", "Bloxstrap", "Fishstrap", "Voidstrap"] {
                let candidate = local_p.join(folder);
                if candidate.join("rbx-storage.db").is_file() && !out.contains(&candidate) {
                    out.push(candidate);
                }
            }
        }
        out
    }

    pub fn open(dir: &Path, write: bool) -> Result<Self> {
        let db = dir.join("rbx-storage.db");
        if !db.is_file() {
            bail!("no rbx-storage.db in {}", dir.display());
        }
        let flags = if write {
            OpenFlags::SQLITE_OPEN_READ_WRITE
        } else {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        };
        let conn = Connection::open_with_flags(&db, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .with_context(|| format!("opening {}", db.display()))?;
        conn.busy_timeout(Duration::from_secs(5))?;
        Ok(Self {
            dir: dir.to_path_buf(),
            blobs: blob_dir(dir),
            conn,
        })
    }

    pub fn blob_path(&self, id: &Id) -> PathBuf {
        blob_path(&self.blobs, &hex(id))
    }

    pub fn list(&self) -> Result<Vec<Entry>> {
        let mut entries = Vec::new();
        let mut on_disk = Vec::new();
        let mut stmt = self
            .conn
            .prepare("SELECT id, size, hits, atime, category, ttl, content FROM files")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let Some(id) = row
                .get_ref(0)?
                .as_blob()
                .ok()
                .and_then(|b| Id::try_from(b).ok())
            else {
                continue;
            };
            let number = |column: usize| row.get::<_, Option<i64>>(column).ok().flatten().unwrap_or(0);
            let category = number(4);
            let content = row.get_ref(6)?.as_blob_or_null().ok().flatten();
            let d = match content {
                Some(c) => describe(c, c.len() as u64, category),
                None => {
                    on_disk.push(entries.len());
                    describe(&[], 0, category)
                }
            };
            let row = Row {
                id,
                size: number(1),
                hits: number(2),
                atime: number(3),
                category,
                ttl: number(5),
                inline: content.is_some(),
            };
            entries.push(Entry::new(row, d));
        }

        let total = on_disk.len();
        if total > 0 {
            let done = AtomicUsize::new(0);
            let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(16);
            let chunk = ((total + threads - 1) / threads).max(1);
            let described: Vec<(usize, Described)> = std::thread::scope(|s| {
                let handles: Vec<_> = on_disk
                    .chunks(chunk)
                    .map(|part| {
                        let (entries, done, blobs) = (&entries, &done, &self.blobs);
                        s.spawn(move || {
                            let mut out = Vec::with_capacity(part.len());
                            for &i in part {
                                let e = &entries[i];
                                let path = blob_path(blobs, &e.id_hex);
                                let d = match read_head(&path) {
                                    Ok(head) => {
                                        let len = std::fs::metadata(&path).map_or(e.size, |m| m.len());
                                        describe(&head, len, e.category)
                                    }
                                    Err(_) => Described {
                                        kind: "missing",
                                        ..describe(&[], 0, e.category)
                                    },
                                };
                                out.push((i, d));
                                done.fetch_add(1, Ordering::Relaxed);
                            }
                            out
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .flat_map(|h| h.join().expect("classifier thread panicked"))
                    .collect()
            });
            for (i, d) in described {
                entries[i].describe(d);
            }
        }
        Ok(entries)
    }

    fn lookup<T>(&self, id: &Id, result: rusqlite::Result<T>) -> Result<T> {
        match result {
            Ok(value) => Ok(value),
            Err(rusqlite::Error::QueryReturnedNoRows) => Err(anyhow!("no entry {}", hex(id))),
            Err(e) => Err(e).with_context(|| format!("reading entry {} from index", hex(id))),
        }
    }

    pub fn entry(&self, id: &Id) -> Result<Entry> {
        let found = self.conn.query_row(
            "SELECT size, hits, atime, category, ttl, content FROM files WHERE id = ?1",
            params![&id[..]],
            |r| {
                let content: Option<Vec<u8>> = r.get(5)?;
                let row = Row {
                    id: *id,
                    size: r.get(0)?,
                    hits: r.get(1)?,
                    atime: r.get(2)?,
                    category: r.get(3)?,
                    ttl: r.get(4)?,
                    inline: content.is_some(),
                };
                Ok((row, content))
            },
        );
        let (row, content) = self.lookup(id, found)?;
        let d = match content {
            Some(c) => describe(&c, c.len() as u64, row.category),
            None => {
                let path = self.blob_path(id);
                match read_head(&path) {
                    Ok(head) => describe(
                        &head,
                        std::fs::metadata(&path).map_or(row.size.max(0) as u64, |m| m.len()),
                        row.category,
                    ),
                    Err(_) => Described {
                        kind: "missing",
                        ..describe(&[], 0, row.category)
                    },
                }
            }
        };
        Ok(Entry::new(row, d))
    }

    pub fn data_version(&self) -> Result<i64> {
        Ok(self.conn.query_row("PRAGMA data_version", [], |r| r.get(0))?)
    }

    pub fn stamps(&self) -> Result<Vec<Stamp>> {
        let mut stmt = self.conn.prepare("SELECT id, size, hits, atime FROM files")?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let Some(id) = row
                .get_ref(0)?
                .as_blob()
                .ok()
                .and_then(|b| Id::try_from(b).ok())
            else {
                continue;
            };
            let number = |column: usize| row.get::<_, Option<i64>>(column).ok().flatten().unwrap_or(0);
            out.push(Stamp {
                id,
                size: number(1),
                hits: number(2),
                atime: number(3),
            });
        }
        Ok(out)
    }

    pub fn read(&self, id: &Id) -> Result<Vec<u8>> {
        let content = self
            .conn
            .query_row("SELECT content FROM files WHERE id = ?1", params![&id[..]], |r| {
                r.get::<_, Option<Vec<u8>>>(0)
            });
        match self.lookup(id, content)? {
            Some(c) => Ok(c),
            None => {
                let path = self.blob_path(id);
                std::fs::read(&path).with_context(|| format!("reading {}", path.display()))
            }
        }
    }

    pub fn read_parsed(&self, id: &Id) -> Result<(Vec<u8>, Option<Header>)> {
        let raw = self.read(id)?;
        let header = format::parse_header(&raw);
        Ok((raw, header))
    }

    pub fn read_body(&self, id: &Id) -> Result<Vec<u8>> {
        let (mut raw, header) = self.read_parsed(id)?;
        if let Some(h) = header {
            raw.drain(..h.body_offset);
        }
        Ok(raw)
    }

    pub fn read_body_head(&self, id: &Id) -> Result<Vec<u8>> {
        let content = self
            .conn
            .query_row("SELECT content FROM files WHERE id = ?1", params![&id[..]], |r| {
                r.get::<_, Option<Vec<u8>>>(0)
            });
        let mut raw = match self.lookup(id, content)? {
            Some(c) => c,
            None => {
                let path = self.blob_path(id);
                read_head(&path).with_context(|| format!("reading {}", path.display()))?
            }
        };
        if let Some(h) = format::parse_header(&raw) {
            raw.drain(..h.body_offset.min(raw.len()));
        }
        Ok(raw)
    }

    pub fn keep(&self, id: &Id) -> Result<Kept> {
        let found = self.conn.query_row(
            "SELECT hits, atime, category, score, ttl, content FROM files WHERE id = ?1",
            params![&id[..]],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, Option<Vec<u8>>>(5)?,
                ))
            },
        );
        let (hits, atime, category, score, ttl, content) = self.lookup(id, found)?;
        let raw = match content {
            Some(c) => c,
            None => {
                let path = self.blob_path(id);
                std::fs::read(&path).with_context(|| format!("reading {}", path.display()))?
            }
        };
        Ok(Kept {
            raw,
            hits,
            atime,
            category,
            score,
            ttl,
        })
    }

    pub fn put_back(&self, id: &Id, kept: &Kept) -> Result<Option<Entry>> {
        let present = self
            .conn
            .query_row("SELECT 1 FROM files WHERE id = ?1", params![&id[..]], |_| Ok(()));
        match present {
            Ok(()) => return Ok(None),
            Err(rusqlite::Error::QueryReturnedNoRows) => {}
            Err(e) => return Err(e).with_context(|| format!("reading entry {} from index", hex(id))),
        }
        let header = format::parse_header(&kept.raw);
        let body = header
            .as_ref()
            .map_or(&kept.raw[..], |h| &kept.raw[h.body_offset.min(kept.raw.len())..]);
        let target = integrity::Target {
            body: b"",
            asset_type: header.as_ref().and_then(|h| format::asset_type_id(&h.headers)),
            category: kept.category,
        };
        let raw = integrity::permit(&target, body)?.seal(&kept.raw);
        let kept = &Kept { raw, ..*kept };
        let path = self.blob_path(id);
        let inline = kept.raw.len() <= INLINE_MAX;
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO files (id, content, size, hits, atime, category, score, ttl) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                &id[..],
                inline.then_some(&kept.raw),
                kept.raw.len() as i64,
                kept.hits,
                kept.atime,
                kept.category,
                kept.score,
                kept.ttl
            ],
        )?;
        if !inline {
            std::fs::create_dir_all(path.parent().expect("blob path has parent"))?;
            let tmp = path.with_extension("tmp");
            let written = std::fs::write(&tmp, &kept.raw)
                .with_context(|| format!("writing {}", tmp.display()))
                .and_then(|()| {
                    rename_with_retry(&tmp, &path)
                        .with_context(|| format!("replacing {}", path.display()))
                });
            if let Err(e) = written {
                let _ = remove_file_with_retry(&tmp);
                return Err(e);
            }
        }
        tx.commit()?;
        self.entry(id).map(Some)
    }

    pub fn replace_body(&self, id: &Id, body: &[u8]) -> Result<Entry> {
        if body.len() > u32::MAX as usize {
            bail!("replacement is too large");
        }
        let (old, header) = self.read_parsed(id)?;
        let category: i64 = self
            .conn
            .query_row("SELECT category FROM files WHERE id = ?1", params![&id[..]], |row| {
                row.get(0)
            })
            .with_context(|| format!("reading entry {} from index", hex(id)))?;
        let target = integrity::Target {
            body: header
                .as_ref()
                .map_or(&old[..], |h| &old[h.body_offset.min(old.len())..]),
            asset_type: header.as_ref().and_then(|h| format::asset_type_id(&h.headers)),
            category,
        };
        let permit = integrity::permit(&target, body)?;
        let new = match &header {
            Some(h) => format::with_new_body(&old, h, body, &permit),
            None => permit.seal(body),
        };
        let path = self.blob_path(id);
        let tx = self.conn.unchecked_transaction()?;
        if new.len() > INLINE_MAX {
            std::fs::create_dir_all(path.parent().expect("blob path has parent"))?;
            let tmp = path.with_extension("tmp");
            let written = std::fs::write(&tmp, &new)
                .with_context(|| format!("writing {}", tmp.display()))
                .and_then(|()| {
                    rename_with_retry(&tmp, &path)
                        .with_context(|| format!("replacing {}", path.display()))
                })
                .and_then(|()| {
                    Ok(tx.execute(
                        "UPDATE files SET content = NULL, size = ?2 WHERE id = ?1",
                        params![&id[..], new.len() as i64],
                    )?)
                });
            if let Err(e) = written {
                let _ = remove_file_with_retry(&tmp);
                return Err(e);
            }
        } else {
            tx.execute(
                "UPDATE files SET content = ?2, size = ?3 WHERE id = ?1",
                params![&id[..], &new, new.len() as i64],
            )?;
            match remove_file_with_retry(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(e).with_context(|| format!("deleting old file {}", path.display()))
                }
            }
        }
        tx.commit()?;
        self.entry(id)
    }

    pub fn delete_entry(&self, id: &Id) -> Result<bool> {
        let tx = self.conn.unchecked_transaction()?;
        let affected = tx.execute("DELETE FROM files WHERE id = ?1", params![&id[..]])?;
        tx.commit()?;
        let path = self.blob_path(id);
        match remove_file_with_retry(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {}
        }
        Ok(affected > 0)
    }
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..4 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let retryable = matches!(
                    e.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
                ) || matches!(e.raw_os_error(), Some(5 | 32 | 33));
                if !retryable || attempt == 3 {
                    return Err(e);
                }
                last_err = Some(e);
                std::thread::sleep(Duration::from_millis(25 * (attempt as u64 + 1)));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

fn remove_file_with_retry(path: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..4 {
        match std::fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(e),
            Err(e) => {
                let retryable = matches!(
                    e.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
                ) || matches!(e.raw_os_error(), Some(5 | 32 | 33));
                if !retryable || attempt == 3 {
                    return Err(e);
                }
                last_err = Some(e);
                std::thread::sleep(Duration::from_millis(25 * (attempt as u64 + 1)));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("remove_file failed")))
}

/// Returns the place ID of the game most recently joined from Roblox logs.
pub fn latest_place_id(dir: &Path) -> Option<u64> {
    let logs = dir.join("logs");
    let newest = std::fs::read_dir(&logs)
        .ok()?
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "log"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .max_by_key(|(time, _)| *time)
        .map(|(_, path)| path)?;
    let text = std::fs::read_to_string(&newest).ok()?;
    text.match_indices("placeid:")
        .filter_map(|(at, _)| {
            let digits: String = text[at + "placeid:".len()..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            digits.parse::<u64>().ok().filter(|&n| n > 0)
        })
        .last()
}

/// Closes running `RobloxPlayerBeta.exe` (Windows) and waits for file handles to release.
#[cfg(windows)]
pub fn close_player() -> bool {
    use std::os::windows::process::CommandExt;
    let player_running = || {
        let mut cmd = std::process::Command::new("tasklist");
        cmd.args(["/FI", "IMAGENAME eq RobloxPlayerBeta.exe", "/FO", "CSV", "/NH"])
            .creation_flags(0x0800_0000);
        cmd.output()
            .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).to_ascii_lowercase().contains("robloxplayerbeta"))
    };
    if !player_running() {
        return false;
    }
    let _ = std::process::Command::new("taskkill")
        .args(["/F", "/IM", "RobloxPlayerBeta.exe"])
        .creation_flags(0x0800_0000)
        .output();
    for _ in 0..40 {
        if !player_running() {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    std::thread::sleep(Duration::from_millis(400));
    true
}

/// Immediately sends a single `taskkill` without a 6-second polling loop (safe inside OS shutdown hooks).
#[cfg(windows)]
pub fn fast_kill_player() -> bool {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("taskkill")
        .args(["/F", "/IM", "RobloxPlayerBeta.exe"])
        .creation_flags(0x0800_0000)
        .output()
        .is_ok_and(|o| o.status.success())
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn close_player() -> bool {
    false
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn fast_kill_player() -> bool {
    false
}
