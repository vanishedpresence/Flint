//! KTX2 streamed mip-pack refitter & uncompressed KTX2 encoder/decoder.

use super::store::{Entry, Id, Store};
use anyhow::{bail, ensure, Context, Result};
use image::{imageops, RgbaImage};
use md5::{Digest, Md5};
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Mutex;

const MAGIC: &[u8; 12] = b"\xabKTX 20\xbb\r\n\x1a\n";
const BC1_RGB: u32 = 131;
const BC1_RGBA: u32 = 133;
const BC3: u32 = 137;
const VK_RGBA8: u32 = 37;
const MAX_TEXELS: u64 = 1 << 26;
const ZSTD: u32 = 2;

const BC3_DFD: [u8; 60] = [
    0x3c, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0x38, 0, 0x82, 1, 1, 1, 3, 3, 0, 0, 0x10, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0x3f, 0x0f, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0x40, 0, 0x3f, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff,
];

const RECOMPUTED: [&str; 8] = [
    "avgRed",
    "avgGreen",
    "avgBlue",
    "avgAlpha",
    "weightedAvgRed",
    "weightedAvgGreen",
    "weightedAvgBlue",
    "constantColor",
];

#[derive(Clone, Debug, PartialEq)]
pub struct Pack {
    pub content_hash: String,
    pub format: u32,
    pub width: u32,
    pub height: u32,
    pub levels: u32,
    dfd: Vec<u8>,
    pairs: Vec<(String, Vec<u8>)>,
}

fn u32at(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn u64at(b: &[u8], at: usize) -> Result<u64> {
    let slice = b.get(at..at + 8).context("truncated KTX2 header")?;
    Ok(u64::from_le_bytes(slice.try_into().unwrap()))
}

fn align4(n: usize) -> usize {
    (n + 3) & !3
}

fn text(pairs: &[(String, Vec<u8>)], key: &str) -> Option<String> {
    let (_, value) = pairs.iter().find(|(k, _)| k == key)?;
    Some(String::from_utf8_lossy(value).trim_end_matches('\0').to_string())
}

impl Pack {
    pub fn parse(head: &[u8]) -> Option<Self> {
        if !head.starts_with(MAGIC) {
            return None;
        }
        let (format, width, height, levels) = (
            u32at(head, 12)?,
            u32at(head, 20)?,
            u32at(head, 24)?.max(1),
            u32at(head, 40)?.max(1),
        );
        let (dfd_at, dfd_len, kvd_at, kvd_len) = (
            u32at(head, 48)? as usize,
            u32at(head, 52)? as usize,
            u32at(head, 56)? as usize,
            u32at(head, 60)? as usize,
        );
        if width == 0 || width as u64 * height as u64 > MAX_TEXELS || levels > 16 {
            return None;
        }
        let dfd = head.get(dfd_at..dfd_at.checked_add(dfd_len)?)?.to_vec();
        let kvd = head.get(kvd_at..kvd_at.checked_add(kvd_len)?)?;
        let mut pairs = Vec::new();
        let mut at = 0;
        while at + 4 <= kvd.len() {
            let len = u32at(kvd, at)? as usize;
            let pair = kvd.get(at + 4..(at + 4).checked_add(len)?)?;
            let split = pair.iter().position(|&c| c == 0)?;
            pairs.push((
                String::from_utf8_lossy(&pair[..split]).into_owned(),
                pair[split + 1..].to_vec(),
            ));
            at += 4 + align4(len);
        }
        let content_hash = text(&pairs, "contentHash").filter(|hash| !hash.is_empty())?;
        Some(Self {
            content_hash,
            format,
            width,
            height,
            levels,
            dfd,
            pairs,
        })
    }

    fn identity(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for v in [self.format, self.width, self.height, self.levels] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&self.dfd);
        for (key, value) in self
            .pairs
            .iter()
            .filter(|(key, _)| !RECOMPUTED.contains(&key.as_str()))
        {
            out.extend_from_slice(key.as_bytes());
            out.push(0);
            out.extend_from_slice(value);
        }
        out
    }

    pub fn refit(&self, image: &RgbaImage) -> Vec<u8> {
        let transparent = image.pixels().any(|p| p[3] < 255);
        let opaque_bc1 = BC1_RGB..BC1_RGBA;
        let (format, bc, dfd) = match self.format {
            f if opaque_bc1.contains(&f) && transparent => {
                let mut dfd = BC3_DFD.to_vec();
                dfd[14] = self.dfd.get(14).copied().unwrap_or(1);
                (f + (BC3 - BC1_RGB), texpresso::Format::Bc3, dfd)
            }
            f if (BC1_RGB..BC1_RGBA + 2).contains(&f) => {
                (f, texpresso::Format::Bc1, self.dfd.clone())
            }
            f if f == BC3 || f == BC3 + 1 => (f, texpresso::Format::Bc3, self.dfd.clone()),
            _ => (BC3, texpresso::Format::Bc3, BC3_DFD.to_vec()),
        };

        let target_w = if image.width() > self.width { image.width() } else { self.width };
        let target_h = if image.height() > self.height { image.height() } else { self.height };
        let target_levels = if target_w != self.width || target_h != self.height {
            ((target_w.max(target_h) as f32).log2().floor() as u32 + 1).clamp(1, 12)
        } else {
            self.levels
        };

        let mut levels: Vec<Vec<u8>> = Vec::new();
        let mut level = imageops::resize(image, target_w, target_h, imageops::FilterType::Triangle);
        for i in 0..target_levels {
            if i > 0 {
                level = imageops::resize(
                    &level,
                    (target_w >> i).max(1),
                    (target_h >> i).max(1),
                    imageops::FilterType::Triangle,
                );
            }
            let (w, h) = (level.width() as usize, level.height() as usize);
            let mut blocks = vec![0u8; bc.compressed_size(w, h)];
            let params = texpresso::Params {
                algorithm: texpresso::Algorithm::RangeFit,
                ..Default::default()
            };
            bc.compress(level.as_raw(), w, h, params, &mut blocks);
            levels.push(blocks);
        }

        let mut kvd = Vec::new();
        let stats = Stats::of(image);
        for (key, value) in &self.pairs {
            let value = match stats.value(key) {
                Some(number) => {
                    let nuls = value.iter().rev().take_while(|&&c| c == 0).count().max(1);
                    let mut text = number.to_string().into_bytes();
                    text.resize(text.len() + nuls, 0);
                    text
                }
                None => value.clone(),
            };
            kvd.extend_from_slice(&((key.len() + 1 + value.len()) as u32).to_le_bytes());
            kvd.extend_from_slice(key.as_bytes());
            kvd.push(0);
            kvd.extend_from_slice(&value);
            kvd.resize(align4(kvd.len()), 0);
        }

        let dfd_at = 80 + 24 * levels.len();
        let kvd_at = dfd_at + dfd.len();
        let mut out = MAGIC.to_vec();
        for v in [
            format,
            1,
            target_w,
            target_h,
            0,
            0,
            1,
            target_levels,
            ZSTD,
            dfd_at as u32,
            dfd.len() as u32,
            kvd_at as u32,
            kvd.len() as u32,
        ] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&[0; 16]);

        let packed: Vec<Vec<u8>> = levels
            .iter()
            .map(|l| ruzstd::encoding::compress_to_vec(&l[..], ruzstd::encoding::CompressionLevel::Fastest))
            .collect();
        let mut offset = kvd_at + kvd.len();
        let mut index = vec![(0usize, 0usize, 0usize); levels.len()];
        for i in (0..levels.len()).rev() {
            index[i] = (offset, packed[i].len(), levels[i].len());
            offset += packed[i].len();
        }
        for (at, stored, raw) in index {
            for v in [at, stored, raw] {
                out.extend_from_slice(&(v as u64).to_le_bytes());
            }
        }
        out.extend_from_slice(&dfd);
        out.extend_from_slice(&kvd);
        for level in packed.iter().rev() {
            out.extend_from_slice(level);
        }
        out
    }
}

struct Stats {
    average: [u64; 4],
    weighted: [u64; 3],
    constant: bool,
}

impl Stats {
    fn of(image: &RgbaImage) -> Self {
        let count = (image.width() as u64 * image.height() as u64).max(1);
        let (mut sum, mut by_alpha) = ([0u64; 4], [0u64; 3]);
        for p in image.pixels() {
            for c in 0..4 {
                sum[c] += p[c] as u64;
            }
            for c in 0..3 {
                by_alpha[c] += p[c] as u64 * p[3] as u64;
            }
        }
        let first = image.pixels().next().copied();
        Self {
            average: sum.map(|s| s / count),
            weighted: by_alpha.map(|s| s.checked_div(sum[3]).unwrap_or(0)),
            constant: image.pixels().all(|p| Some(*p) == first),
        }
    }

    fn value(&self, key: &str) -> Option<u64> {
        Some(match key {
            "avgRed" => self.average[0],
            "avgGreen" => self.average[1],
            "avgBlue" => self.average[2],
            "avgAlpha" => self.average[3],
            "weightedAvgRed" => self.weighted[0],
            "weightedAvgGreen" => self.weighted[1],
            "weightedAvgBlue" => self.weighted[2],
            "constantColor" => self.constant as u64,
            _ => return None,
        })
    }
}

pub fn content_hash(head: &[u8]) -> Option<String> {
    Pack::parse(head).map(|pack| pack.content_hash)
}

pub fn hash_of(store: &Store, entry: &Entry) -> Option<String> {
    type Known = HashMap<(PathBuf, Id), (u64, Option<String>)>;
    static KNOWN: Mutex<Option<Known>> = Mutex::new(None);
    if !entry.wrapped || entry.kind != "ktx2" {
        return None;
    }
    let key = (store.dir.clone(), entry.id);
    if let Some((size, hash)) = KNOWN.lock().ok()?.get_or_insert_with(HashMap::new).get(&key) {
        if *size == entry.size {
            return hash.clone();
        }
    }
    let hash = content_hash(&store.read_body_head(&entry.id).ok()?);
    KNOWN
        .lock()
        .ok()?
        .get_or_insert_with(HashMap::new)
        .insert(key, (entry.size, hash.clone()));
    hash
}

pub fn blank() -> RgbaImage {
    RgbaImage::new(4, 4)
}

pub fn refit_digest(pack: &Pack, image_digest: &[u8; 16], image: &RgbaImage) -> [u8; 16] {
    static DONE: Mutex<Option<HashMap<[u8; 16], [u8; 16]>>> = Mutex::new(None);
    let mut key = Md5::new();
    key.update(image_digest);
    key.update(pack.identity());
    let key: [u8; 16] = key.finalize().into();
    if let Some(digest) = DONE.lock().ok().and_then(|done| done.as_ref()?.get(&key).copied()) {
        return digest;
    }
    let digest: [u8; 16] = Md5::digest(pack.refit(image)).into();
    if let Ok(mut done) = DONE.lock() {
        done.get_or_insert_with(HashMap::new).insert(key, digest);
    }
    digest
}

/// Encodes RGBA8 pixels into an uncompressed, single-level KTX2 texture (`VK_FORMAT_R8G8B8A8_UNORM`).
pub fn encode_ktx2(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>> {
    ensure!(
        width > 0 && height > 0 && rgba.len() == width as usize * height as usize * 4,
        "pixel data does not fit texture dimensions"
    );
    let mut dfd = Vec::new();
    dfd.extend_from_slice(&0u32.to_le_bytes());
    dfd.extend_from_slice(&2u16.to_le_bytes());
    dfd.extend_from_slice(&(24u16 + 16 * 4).to_le_bytes());
    dfd.extend_from_slice(&[1, 1, 1, 0]);
    dfd.extend_from_slice(&[0; 4]);
    dfd.extend_from_slice(&[4, 0, 0, 0, 0, 0, 0, 0]);
    for (bit_offset, channel) in [(0u16, 0u8), (8, 1), (16, 2), (24, 15)] {
        dfd.extend_from_slice(&bit_offset.to_le_bytes());
        dfd.extend_from_slice(&[7, channel]);
        dfd.extend_from_slice(&[0; 4]);
        dfd.extend_from_slice(&0u32.to_le_bytes());
        dfd.extend_from_slice(&255u32.to_le_bytes());
    }
    let mut kvd = Vec::new();
    let pair = b"KTXwriter\0RIVALS-Studio\0";
    kvd.extend_from_slice(&(pair.len() as u32).to_le_bytes());
    kvd.extend_from_slice(pair);
    kvd.resize(align4(kvd.len()), 0);

    let dfd_at = 104u32;
    let dfd_len = dfd.len() as u32 + 4;
    let kvd_at = dfd_at + dfd_len;
    let level_at = align4(kvd_at as usize + kvd.len());
    let mut out = MAGIC.to_vec();
    for v in [
        VK_RGBA8,
        1,
        width,
        height,
        0,
        0,
        1,
        1,
        0,
        dfd_at,
        dfd_len,
        kvd_at,
        kvd.len() as u32,
    ] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for v in [
        0u64,
        0,
        level_at as u64,
        rgba.len() as u64,
        rgba.len() as u64,
    ] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&dfd_len.to_le_bytes());
    out.extend_from_slice(&dfd);
    out.extend_from_slice(&kvd);
    out.resize(level_at, 0);
    out.extend_from_slice(rgba);
    Ok(out)
}

/// Decodes a KTX2 texture (uncompressed or BC1/3/4/5/7 + Zstd) into an `RgbaImage`.
pub fn decode_ktx2(b: &[u8], max_side: u32) -> Result<RgbaImage> {
    ensure!(b.len() >= 104 && b.starts_with(MAGIC), "not a KTX2 file");
    let format = u32::from_le_bytes(b[12..16].try_into().unwrap());
    let width = u32::from_le_bytes(b[20..24].try_into().unwrap());
    let height = u32::from_le_bytes(b[24..28].try_into().unwrap()).max(1);
    let levels = u32::from_le_bytes(b[40..44].try_into().unwrap()).max(1);
    let supercompression = u32::from_le_bytes(b[44..48].try_into().unwrap());
    ensure!(width > 0 && width <= 16384 && height <= 16384, "bad texture size");

    let mut level = 0;
    while level + 1 < levels && (width >> level).max(height >> level) > max_side {
        level += 1;
    }
    let (w, h) = ((width >> level).max(1) as usize, (height >> level).max(1) as usize);
    ensure!(w as u64 * h as u64 <= MAX_TEXELS, "texture too large");

    let entry = 80 + 24 * level as usize;
    let (offset, length) = (u64at(b, entry)? as usize, u64at(b, entry + 8)? as usize);
    let stored = b
        .get(offset..offset.checked_add(length).context("bad level size")?)
        .context("level out of bounds")?;

    if format == VK_RGBA8 {
        ensure!(supercompression == 0 && stored.len() >= w * h * 4, "bad RGBA8 KTX2");
        return RgbaImage::from_raw(w as u32, h as u32, stored[..w * h * 4].to_vec())
            .context("invalid RGBA buffer");
    }

    let decode = match format {
        131..=134 => texture2ddecoder::decode_bc1,
        137 | 138 => texture2ddecoder::decode_bc3,
        139 | 140 => texture2ddecoder::decode_bc4,
        141 | 142 => texture2ddecoder::decode_bc5,
        145 | 146 => texture2ddecoder::decode_bc7,
        other => bail!("unsupported KTX2 format {}", other),
    };
    let block_bytes = if matches!(format, 131..=134 | 139 | 140) { 8 } else { 16 };
    let expected = ((w + 3) / 4) * ((h + 3) / 4) * block_bytes;

    let data = match supercompression {
        0 => stored.to_vec(),
        2 => {
            let mut out = Vec::new();
            let decoder =
                ruzstd::decoding::StreamingDecoder::new(stored).map_err(|e| anyhow::anyhow!("{e}"))?;
            decoder.take(expected as u64).read_to_end(&mut out)?;
            out
        }
        other => bail!("unsupported KTX2 supercompression {}", other),
    };
    ensure!(data.len() >= expected, "truncated KTX2 texture");
    let mut texels = vec![0u32; w * h];
    decode(&data, w, h, &mut texels).map_err(|e| anyhow::anyhow!("decode failed: {e}"))?;
    let mut pixels = Vec::with_capacity(w * h * 4);
    for t in texels {
        pixels.extend_from_slice(&[(t >> 16) as u8, (t >> 8) as u8, t as u8, (t >> 24) as u8]);
    }
    RgbaImage::from_raw(w as u32, h as u32, pixels).context("invalid decoded RGBA buffer")
}
