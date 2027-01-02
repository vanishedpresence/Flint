//! The `RBXH` wrapper Roblox puts around cached HTTP responses, plus content sniffing.
//!
//! Layout (little endian):
//! ```text
//! "RBXH" | u32 version | u32 urlLen | url | u8 flag | u32 httpStatus
//! | u32 headerLen | u32 headerSum | u32 bodyLen | u32 bodySum | u32 reserved
//! | response headers | body
//! ```

use super::integrity::Permit;

pub const MAGIC: &[u8; 4] = b"RBXH";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Header {
    pub url: String,
    pub url_len: usize,
    pub status: u32,
    pub headers: String,
    pub header_sum: u32,
    pub body_len: u32,
    pub body_sum: u32,
    /// Offset of the first body byte inside the blob.
    pub body_offset: usize,
}

fn u32le(buf: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([buf[at], buf[at + 1], buf[at + 2], buf[at + 3]])
}

/// Parses the `RBXH` wrapper when present and complete through `headers`.
pub fn parse_header(buf: &[u8]) -> Option<Header> {
    if buf.len() < 37 || &buf[..4] != MAGIC {
        return None;
    }
    let url_len = u32le(buf, 8) as usize;
    let o = 12usize.checked_add(url_len)?;
    if buf.len() < o.checked_add(25)? {
        return None;
    }
    let header_len = u32le(buf, o + 5) as usize;
    let headers_at = o + 25;
    let body_offset = headers_at.checked_add(header_len)?;
    if buf.len() < body_offset {
        return None;
    }
    Some(Header {
        url: String::from_utf8_lossy(&buf[12..o]).into_owned(),
        url_len,
        status: u32le(buf, o + 1),
        headers: String::from_utf8_lossy(&buf[headers_at..body_offset]).into_owned(),
        header_sum: u32le(buf, o + 9),
        body_len: u32le(buf, o + 13),
        body_sum: u32le(buf, o + 17),
        body_offset,
    })
}

/// Total length of the wrapper (everything before the body) as far as `buf` reveals it.
pub fn wrapper_len(buf: &[u8]) -> Option<usize> {
    if buf.len() < 12 || &buf[..4] != MAGIC {
        return None;
    }
    let fixed = 12usize.checked_add(u32le(buf, 8) as usize)?.checked_add(25)?;
    if buf.len() < fixed {
        return Some(fixed);
    }
    fixed.checked_add(u32le(buf, fixed - 20) as usize)
}

/// The checksum Roblox stores for response headers and body: XXH32 with the integrity key.
#[allow(dead_code)]
pub fn checksum(data: &[u8]) -> u32 {
    if data.is_empty() {
        0
    } else {
        xxhash_rust::xxh32::xxh32(data, super::integrity::key())
    }
}

/// Rebuilds a wrapped blob around a new body, keeping URL, status, and headers
/// and updating the body's length and checksum.
pub fn with_new_body(old: &[u8], header: &Header, body: &[u8], permit: &Permit) -> Vec<u8> {
    let mut out = Vec::with_capacity(header.body_offset + body.len());
    out.extend_from_slice(&old[..header.body_offset]);
    let len_at = 12 + header.url_len + 13;
    out[len_at..len_at + 4].copy_from_slice(&(body.len() as u32).to_le_bytes());
    out[len_at + 4..len_at + 8].copy_from_slice(&permit.checksum(body).to_le_bytes());
    out.extend_from_slice(&permit.seal(body));
    out
}

/// Value of the `roblox-assettypeid` response header, if present.
pub fn asset_type_id(headers: &str) -> Option<u32> {
    headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        if name.trim().eq_ignore_ascii_case("roblox-assettypeid") {
            value.trim().parse().ok()
        } else {
            None
        }
    })
}

/// Guesses the content type from the first bytes of a body.
pub fn sniff(b: &[u8]) -> &'static str {
    let at = |o: usize, pat: &[u8]| b.len() >= o + pat.len() && &b[o..o + pat.len()] == pat;
    if b.is_empty() {
        "empty"
    } else if at(0, b"<roblox!") {
        "rbxm"
    } else if at(0, b"<roblox") {
        "rbxmx"
    } else if at(0, b"\x89PNG") {
        "png"
    } else if at(0, b"\xff\xd8\xff") {
        "jpeg"
    } else if at(0, b"GIF8") {
        "gif"
    } else if at(0, b"RIFF") && at(8, b"WEBP") {
        "webp"
    } else if at(0, b"RIFF") && at(8, b"WAVE") {
        "wav"
    } else if at(0, b"\xabKTX 20") {
        "ktx2"
    } else if at(0, b"\xabKTX") {
        "ktx"
    } else if at(0, b"OggS") {
        "ogg"
    } else if at(0, b"fLaC") {
        "flac"
    } else if at(0, b"ID3") || (b.len() > 1 && b[0] == 0xff && b[1] & 0xe0 == 0xe0) {
        "mp3"
    } else if at(0, b"version ") {
        "mesh"
    } else if at(0, b"\x1a\x45\xdf\xa3") {
        "webm"
    } else if at(4, b"ftyp") {
        "mp4"
    } else if at(0, b"\x00\x01\x00\x00\x00") {
        "ttf"
    } else if at(0, b"OTTO") {
        "otf"
    } else if at(0, b"\x28\xb5\x2f\xfd") {
        "zstd"
    } else if at(0, b"{") || at(0, b"[") {
        "json"
    } else if b.iter().take(64).all(|c| matches!(c, 9 | 10 | 13 | 32..=126)) {
        "text"
    } else {
        "binary"
    }
}

pub fn is_image(kind: &str) -> bool {
    matches!(kind, "png" | "jpeg" | "gif" | "webp" | "ktx2" | "ktx")
}

#[allow(dead_code)]
pub fn is_audio(kind: &str) -> bool {
    matches!(kind, "ogg" | "mp3" | "wav" | "flac")
}
