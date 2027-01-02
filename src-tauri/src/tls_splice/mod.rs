//! Clean-room RFC 8446 (TLS 1.3) and RFC 5246 (TLS 1.2) record-layer crypto,
//! handshake parsing, and HKDF/PRF key schedule helpers for live TLS splicing.

pub mod keyscan;
pub mod relay;

use ring::aead::{Aad, Algorithm, LessSafeKey, Nonce, UnboundKey, AES_128_GCM, AES_256_GCM, CHACHA20_POLY1305};
use ring::hmac::{sign, Key, HMAC_SHA256, HMAC_SHA384};
use ring::rand::{SecureRandom, SystemRandom};
use std::fmt;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const CONTENT_TYPE_CHANGE_CIPHER_SPEC: u8 = 20;
pub const CONTENT_TYPE_ALERT: u8 = 21;
pub const CONTENT_TYPE_HANDSHAKE: u8 = 22;
pub const CONTENT_TYPE_APP_DATA: u8 = 23;

pub const HANDSHAKE_CLIENT_HELLO: u8 = 1;
pub const HANDSHAKE_SERVER_HELLO: u8 = 2;
pub const HANDSHAKE_KEY_UPDATE: u8 = 24;

pub const TLS_LEGACY_VERSION: u16 = 0x0303;
pub const TLS12_VERSION: u16 = 0x0303;
pub const TLS13_VERSION: u16 = 0x0304;

pub const MAX_RECORD_PLAINTEXT: usize = 16 * 1024;
pub const MAX_RECORD_WIRE: usize = 16 * 1024 + 256;
pub const MAX_TLS_RECORD_LIMIT: usize = 18 * 1024;

/// RFC 8446 §4.1.3 HelloRetryRequest magic server_random (SHA-256("HelloRetryRequest")).
pub const HELLO_RETRY_REQUEST_RANDOM: [u8; 32] = [
    0xCF, 0x21, 0xAD, 0x74, 0xE5, 0x9A, 0x61, 0x11, 0xBE, 0x1D, 0x8C, 0x02, 0x1E, 0x65, 0xB8, 0x91,
    0xC2, 0xA2, 0x11, 0x16, 0x7A, 0xBB, 0x8C, 0x5E, 0x07, 0x9E, 0x09, 0xE2, 0xC8, 0xA8, 0x33, 0x9C,
];

#[derive(Debug, Clone)]
pub struct TlsError(pub String);

impl fmt::Display for TlsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TlsError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HashAlgorithm {
    Sha256,
    Sha384,
}

impl HashAlgorithm {
    pub fn digest_len(self) -> usize {
        match self {
            HashAlgorithm::Sha256 => 32,
            HashAlgorithm::Sha384 => 48,
        }
    }

    pub fn from_hash_len(len: usize) -> Option<Self> {
        match len {
            32 => Some(HashAlgorithm::Sha256),
            48 => Some(HashAlgorithm::Sha384),
            _ => None,
        }
    }

    fn hmac(self, key: &[u8], data: &[u8]) -> Vec<u8> {
        let alg = match self {
            HashAlgorithm::Sha256 => HMAC_SHA256,
            HashAlgorithm::Sha384 => HMAC_SHA384,
        };
        let mac_key = Key::new(alg, key);
        sign(&mac_key, data).as_ref().to_vec()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tls13Suite {
    pub cipher: u16,
    pub hash: HashAlgorithm,
    pub key_len: usize,
    pub iv_len: usize,
}

impl Tls13Suite {
    pub fn from_cipher(cipher: u16) -> Option<Self> {
        match cipher {
            0x1301 => Some(Self {
                cipher,
                hash: HashAlgorithm::Sha256,
                key_len: 16,
                iv_len: 12,
            }),
            0x1302 => Some(Self {
                cipher,
                hash: HashAlgorithm::Sha384,
                key_len: 32,
                iv_len: 12,
            }),
            0x1303 => Some(Self {
                cipher,
                hash: HashAlgorithm::Sha256,
                key_len: 32,
                iv_len: 12,
            }),
            _ => None,
        }
    }

    fn aead(self) -> &'static Algorithm {
        match self.cipher {
            0x1301 => &AES_128_GCM,
            0x1302 => &AES_256_GCM,
            0x1303 => &CHACHA20_POLY1305,
            _ => &AES_128_GCM,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tls12Suite {
    pub cipher: u16,
    pub hash: HashAlgorithm,
    pub key_len: usize,
    pub implicit_iv_len: usize,
    pub explicit_nonce_len: usize,
}

impl Tls12Suite {
    pub fn from_cipher(cipher: u16) -> Option<Self> {
        match cipher {
            // ECDHE-RSA/ECDSA-AES128-GCM-SHA256
            0xC02F | 0xC02B => Some(Self {
                cipher,
                hash: HashAlgorithm::Sha256,
                key_len: 16,
                implicit_iv_len: 4,
                explicit_nonce_len: 8,
            }),
            // ECDHE-RSA/ECDSA-AES256-GCM-SHA384
            0xC030 | 0xC02C => Some(Self {
                cipher,
                hash: HashAlgorithm::Sha384,
                key_len: 32,
                implicit_iv_len: 4,
                explicit_nonce_len: 8,
            }),
            // ECDHE-RSA/ECDSA-CHACHA20-POLY1305-SHA256 (RFC 7905)
            0xCCA8 | 0xCCA9 => Some(Self {
                cipher,
                hash: HashAlgorithm::Sha256,
                key_len: 32,
                implicit_iv_len: 12,
                explicit_nonce_len: 0,
            }),
            _ => None,
        }
    }

    fn aead(self) -> &'static Algorithm {
        match self.cipher {
            0xC02F | 0xC02B => &AES_128_GCM,
            0xC030 | 0xC02C => &AES_256_GCM,
            0xCCA8 | 0xCCA9 => &CHACHA20_POLY1305,
            _ => &AES_128_GCM,
        }
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// RFC 5869 HKDF-Extract.
pub fn hkdf_extract(hash: HashAlgorithm, salt: &[u8], ikm: &[u8]) -> Vec<u8> {
    let zero_salt;
    let actual_salt = if salt.is_empty() {
        zero_salt = vec![0u8; hash.digest_len()];
        zero_salt.as_slice()
    } else {
        salt
    };
    hash.hmac(actual_salt, ikm)
}

/// RFC 5869 HKDF-Expand.
pub fn hkdf_expand(hash: HashAlgorithm, prk: &[u8], info: &[u8], out_len: usize) -> Vec<u8> {
    let mut okm = Vec::with_capacity(out_len);
    let mut prev: Vec<u8> = Vec::new();
    let mut counter: u8 = 1;
    while okm.len() < out_len {
        let mut msg = Vec::with_capacity(prev.len() + info.len() + 1);
        msg.extend_from_slice(&prev);
        msg.extend_from_slice(info);
        msg.push(counter);
        prev = hash.hmac(prk, &msg);
        okm.extend_from_slice(&prev);
        counter = counter.wrapping_add(1);
    }
    okm.truncate(out_len);
    okm
}

/// RFC 8446 §7.1 HKDF-Expand-Label.
pub fn hkdf_expand_label(
    hash: HashAlgorithm,
    secret: &[u8],
    label: &[u8],
    context: &[u8],
    out_len: usize,
) -> Vec<u8> {
    let mut hkdf_label = Vec::with_capacity(2 + 1 + 6 + label.len() + 1 + context.len());
    hkdf_label.extend_from_slice(&(out_len as u16).to_be_bytes());
    let full_label_len = 6 + label.len();
    hkdf_label.push(full_label_len as u8);
    hkdf_label.extend_from_slice(b"tls13 ");
    hkdf_label.extend_from_slice(label);
    hkdf_label.push(context.len() as u8);
    hkdf_label.extend_from_slice(context);
    hkdf_expand(hash, secret, &hkdf_label, out_len)
}

/// RFC 8446 §7.1 Derive-Secret with a precomputed transcript hash.
pub fn derive_secret_from_hash(
    hash: HashAlgorithm,
    secret: &[u8],
    label: &[u8],
    transcript_hash: &[u8],
) -> Vec<u8> {
    hkdf_expand_label(hash, secret, label, transcript_hash, hash.digest_len())
}

/// RFC 5246 §5 TLS 1.2 PRF (P_hash using SHA-256 or SHA-384).
pub fn tls12_prf(
    hash: HashAlgorithm,
    secret: &[u8],
    label: &[u8],
    seed: &[u8],
    out_len: usize,
) -> Vec<u8> {
    let mut combined = Vec::with_capacity(label.len() + seed.len());
    combined.extend_from_slice(label);
    combined.extend_from_slice(seed);

    let mut a = hash.hmac(secret, &combined);
    let mut out = Vec::with_capacity(out_len);
    while out.len() < out_len {
        let mut msg = Vec::with_capacity(a.len() + combined.len());
        msg.extend_from_slice(&a);
        msg.extend_from_slice(&combined);
        let block = hash.hmac(secret, &msg);
        out.extend_from_slice(&block);
        a = hash.hmac(secret, &a);
    }
    out.truncate(out_len);
    out
}

#[derive(Debug, Clone)]
pub struct ClientHelloInfo {
    pub random: [u8; 32],
    #[allow(dead_code)]
    pub sni: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ServerHelloInfo {
    pub random: [u8; 32],
    pub cipher: u16,
    pub is_tls13: bool,
    pub is_hrr: bool,
}

impl ClientHelloInfo {
    /// Parses a complete TLS Handshake ClientHello message (starting with type `0x01`).
    pub fn parse(msg: &[u8]) -> Option<Self> {
        if msg.len() < 38 || msg[0] != HANDSHAKE_CLIENT_HELLO {
            return None;
        }
        let body_len = ((msg[1] as usize) << 16) | ((msg[2] as usize) << 8) | (msg[3] as usize);
        if msg.len() < 4 + body_len || body_len < 34 {
            return None;
        }
        let body = &msg[4..4 + body_len];
        let mut random = [0u8; 32];
        random.copy_from_slice(&body[2..34]);

        let mut sni = None;
        let mut pos = 34usize;
        if pos < body.len() {
            let sid_len = body[pos] as usize;
            pos += 1 + sid_len;
        }
        if pos + 2 <= body.len() {
            let cs_len = u16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
            pos += 2 + cs_len;
        }
        if pos < body.len() {
            let comp_len = body[pos] as usize;
            pos += 1 + comp_len;
        }
        if pos + 2 <= body.len() {
            let ext_len = u16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
            pos += 2;
            let ext_end = (pos + ext_len).min(body.len());
            while pos + 4 <= ext_end {
                let ext_type = u16::from_be_bytes([body[pos], body[pos + 1]]);
                let len = u16::from_be_bytes([body[pos + 2], body[pos + 3]]) as usize;
                pos += 4;
                if pos + len > ext_end {
                    break;
                }
                if ext_type == 0x0000 && len >= 5 {
                    let ext = &body[pos..pos + len];
                    let list_len = u16::from_be_bytes([ext[0], ext[1]]) as usize;
                    let mut p = 2usize;
                    let list_end = (p + list_len).min(ext.len());
                    while p + 3 <= list_end {
                        let name_type = ext[p];
                        let name_len = u16::from_be_bytes([ext[p + 1], ext[p + 2]]) as usize;
                        p += 3;
                        if p + name_len > list_end {
                            break;
                        }
                        if name_type == 0 {
                            if let Ok(s) = std::str::from_utf8(&ext[p..p + name_len]) {
                                sni = Some(s.to_ascii_lowercase());
                                break;
                            }
                        }
                        p += name_len;
                    }
                }
                pos += len;
            }
        }

        Some(Self { random, sni })
    }
}

impl ServerHelloInfo {
    /// Parses a complete TLS Handshake ServerHello message (starting with type `0x02`).
    pub fn parse(msg: &[u8]) -> Option<Self> {
        if msg.len() < 42 || msg[0] != HANDSHAKE_SERVER_HELLO {
            return None;
        }
        let body_len = ((msg[1] as usize) << 16) | ((msg[2] as usize) << 8) | (msg[3] as usize);
        if msg.len() < 4 + body_len || body_len < 38 {
            return None;
        }
        let body = &msg[4..4 + body_len];
        let mut random = [0u8; 32];
        random.copy_from_slice(&body[2..34]);
        let is_hrr = random == HELLO_RETRY_REQUEST_RANDOM;

        let mut pos = 34usize;
        if pos >= body.len() {
            return None;
        }
        let sid_len = body[pos] as usize;
        pos += 1 + sid_len;
        if pos + 3 > body.len() {
            return None;
        }
        let cipher = u16::from_be_bytes([body[pos], body[pos + 1]]);
        pos += 3; // cipher (2) + compression_method (1)

        let mut is_tls13 = false;
        if pos + 2 <= body.len() {
            let ext_len = u16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
            pos += 2;
            let ext_end = (pos + ext_len).min(body.len());
            while pos + 4 <= ext_end {
                let ext_type = u16::from_be_bytes([body[pos], body[pos + 1]]);
                let len = u16::from_be_bytes([body[pos + 2], body[pos + 3]]) as usize;
                pos += 4;
                if pos + len > ext_end {
                    break;
                }
                // supported_versions (0x002b)
                if ext_type == 0x002B && len == 2 {
                    let ver = u16::from_be_bytes([body[pos], body[pos + 1]]);
                    if ver == TLS13_VERSION {
                        is_tls13 = true;
                    }
                }
                pos += len;
            }
        }

        Some(Self {
            random,
            cipher,
            is_tls13,
            is_hrr,
        })
    }
}

/// Reassembles fragmented TLS handshake messages across multiple TLS records.
#[derive(Default)]
pub struct HandshakeAccumulator {
    buf: Vec<u8>,
}

impl HandshakeAccumulator {
    pub fn push(&mut self, fragment: &[u8]) {
        if self.buf.len().saturating_add(fragment.len()) <= 256 * 1024 {
            self.buf.extend_from_slice(fragment);
        }
    }

    pub fn next_message(&mut self) -> Option<Vec<u8>> {
        if self.buf.len() < 4 {
            return None;
        }
        let body_len =
            ((self.buf[1] as usize) << 16) | ((self.buf[2] as usize) << 8) | (self.buf[3] as usize);
        let total = 4 + body_len;
        if self.buf.len() < total {
            return None;
        }
        Some(self.buf.drain(..total).collect())
    }
}

/// TLS 1.3 AEAD record cipher (RFC 8446 §5.2–§5.4 & §7.2 KeyUpdate).
pub struct Tls13Cipher {
    suite: Tls13Suite,
    traffic_secret: Vec<u8>,
    key: LessSafeKey,
    iv: [u8; 12],
    seq: u64,
}

impl Tls13Cipher {
    pub fn new(suite: Tls13Suite, traffic_secret: &[u8]) -> Result<Self, TlsError> {
        let (key, iv) = Self::derive_key_iv(suite, traffic_secret)?;
        Ok(Self {
            suite,
            traffic_secret: traffic_secret.to_vec(),
            key,
            iv,
            seq: 0,
        })
    }

    fn derive_key_iv(
        suite: Tls13Suite,
        traffic_secret: &[u8],
    ) -> Result<(LessSafeKey, [u8; 12]), TlsError> {
        let raw_key = hkdf_expand_label(suite.hash, traffic_secret, b"key", b"", suite.key_len);
        let raw_iv = hkdf_expand_label(suite.hash, traffic_secret, b"iv", b"", suite.iv_len);
        let mut iv = [0u8; 12];
        if raw_iv.len() != 12 {
            return Err(TlsError("Invalid TLS 1.3 IV length".to_string()));
        }
        iv.copy_from_slice(&raw_iv);
        let unbound = UnboundKey::new(suite.aead(), &raw_key)
            .map_err(|_| TlsError("Failed to initialize TLS 1.3 AEAD key".to_string()))?;
        Ok((LessSafeKey::new(unbound), iv))
    }

    fn make_nonce(&self) -> [u8; 12] {
        let mut nonce = self.iv;
        let seq_bytes = self.seq.to_be_bytes();
        for i in 0..8 {
            nonce[4 + i] ^= seq_bytes[i];
        }
        nonce
    }

    /// Decrypts a TLS 1.3 record payload and returns `(inner_content_type, plaintext)`.
    pub fn decrypt(&mut self, header: &[u8; 5], ciphertext: &[u8]) -> Result<(u8, Vec<u8>), TlsError> {
        if ciphertext.len() < 17 {
            return Err(TlsError("TLS 1.3 ciphertext too short".to_string()));
        }
        let nonce_bytes = self.make_nonce();
        let nonce = Nonce::try_assume_unique_for_key(&nonce_bytes)
            .map_err(|_| TlsError("Invalid TLS 1.3 nonce".to_string()))?;
        let mut buf = ciphertext.to_vec();
        let plain = self
            .key
            .open_in_place(nonce, Aad::from(header.as_slice()), &mut buf)
            .map_err(|_| TlsError("TLS 1.3 AEAD decrypt failed".to_string()))?;
        // Strip zero padding and find inner content type byte (RFC 8446 §5.4).
        let mut end = plain.len();
        while end > 0 && plain[end - 1] == 0 {
            end -= 1;
        }
        if end == 0 {
            return Err(TlsError("TLS 1.3 record missing inner content type".to_string()));
        }
        let content_type = plain[end - 1];
        let payload = plain[..end - 1].to_vec();
        self.seq = self.seq.checked_add(1).ok_or_else(|| TlsError("TLS 1.3 seq overflow".to_string()))?;
        Ok((content_type, payload))
    }

    /// Encrypts `(content_type, plaintext)` and returns the full wire record `[header || ciphertext || tag]`.
    pub fn encrypt(&mut self, content_type: u8, plaintext: &[u8]) -> Result<Vec<u8>, TlsError> {
        if plaintext.len() > MAX_RECORD_PLAINTEXT {
            return Err(TlsError("TLS 1.3 plaintext exceeds max record size".to_string()));
        }
        let inner_len = plaintext.len() + 1;
        let wire_len = inner_len + 16;
        let header = [
            CONTENT_TYPE_APP_DATA,
            0x03,
            0x03,
            (wire_len >> 8) as u8,
            (wire_len & 0xFF) as u8,
        ];
        let nonce_bytes = self.make_nonce();
        let nonce = Nonce::try_assume_unique_for_key(&nonce_bytes)
            .map_err(|_| TlsError("Invalid TLS 1.3 nonce".to_string()))?;
        let mut in_out = Vec::with_capacity(wire_len);
        in_out.extend_from_slice(plaintext);
        in_out.push(content_type);
        self.key
            .seal_in_place_append_tag(nonce, Aad::from(header.as_slice()), &mut in_out)
            .map_err(|_| TlsError("TLS 1.3 AEAD encrypt failed".to_string()))?;
        self.seq = self.seq.checked_add(1).ok_or_else(|| TlsError("TLS 1.3 seq overflow".to_string()))?;

        let mut wire = Vec::with_capacity(5 + in_out.len());
        wire.extend_from_slice(&header);
        wire.extend_from_slice(&in_out);
        Ok(wire)
    }

    /// Rotates the traffic secret per RFC 8446 §7.2 (`KeyUpdate`).
    pub fn update_key(&mut self) -> Result<(), TlsError> {
        let next_secret = hkdf_expand_label(
            self.suite.hash,
            &self.traffic_secret,
            b"traffic upd",
            b"",
            self.suite.hash.digest_len(),
        );
        let (key, iv) = Self::derive_key_iv(self.suite, &next_secret)?;
        self.traffic_secret = next_secret;
        self.key = key;
        self.iv = iv;
        self.seq = 0;
        Ok(())
    }
}

/// TLS 1.2 AEAD record cipher (AES-128/256-GCM and ChaCha20-Poly1305).
pub struct Tls12Cipher {
    suite: Tls12Suite,
    key: LessSafeKey,
    implicit_iv: Vec<u8>,
    seq: u64,
    rng: SystemRandom,
}

impl Tls12Cipher {
    pub fn new(suite: Tls12Suite, key_bytes: &[u8], iv_bytes: &[u8]) -> Result<Self, TlsError> {
        if key_bytes.len() != suite.key_len || iv_bytes.len() != suite.implicit_iv_len {
            return Err(TlsError("Invalid TLS 1.2 key or IV length".to_string()));
        }
        let unbound = UnboundKey::new(suite.aead(), key_bytes)
            .map_err(|_| TlsError("Failed to initialize TLS 1.2 AEAD key".to_string()))?;
        Ok(Self {
            suite,
            key: LessSafeKey::new(unbound),
            implicit_iv: iv_bytes.to_vec(),
            seq: 0,
            rng: SystemRandom::new(),
        })
    }

    fn build_aad(&self, content_type: u8, plaintext_len: usize) -> [u8; 13] {
        let mut aad = [0u8; 13];
        aad[..8].copy_from_slice(&self.seq.to_be_bytes());
        aad[8] = content_type;
        aad[9] = 0x03;
        aad[10] = 0x03;
        let len_be = (plaintext_len as u16).to_be_bytes();
        aad[11] = len_be[0];
        aad[12] = len_be[1];
        aad
    }

    pub fn decrypt(&mut self, content_type: u8, fragment: &[u8]) -> Result<Vec<u8>, TlsError> {
        let exp = self.suite.explicit_nonce_len;
        if fragment.len() < exp + 16 {
            return Err(TlsError("TLS 1.2 ciphertext too short".to_string()));
        }
        let mut nonce_bytes = [0u8; 12];
        if exp == 8 {
            nonce_bytes[..4].copy_from_slice(&self.implicit_iv);
            nonce_bytes[4..12].copy_from_slice(&fragment[..8]);
        } else {
            // ChaCha20-Poly1305 (RFC 7905): 12-byte IV XORed with BE u64 seq.
            nonce_bytes.copy_from_slice(&self.implicit_iv);
            let seq_bytes = self.seq.to_be_bytes();
            for i in 0..8 {
                nonce_bytes[4 + i] ^= seq_bytes[i];
            }
        }
        let ct_and_tag = &fragment[exp..];
        let pt_len = ct_and_tag.len() - 16;
        let aad = self.build_aad(content_type, pt_len);
        let nonce = Nonce::try_assume_unique_for_key(&nonce_bytes)
            .map_err(|_| TlsError("Invalid TLS 1.2 nonce".to_string()))?;
        let mut buf = ct_and_tag.to_vec();
        let plain = self
            .key
            .open_in_place(nonce, Aad::from(aad.as_slice()), &mut buf)
            .map_err(|_| TlsError("TLS 1.2 AEAD decrypt failed".to_string()))?;
        let out = plain.to_vec();
        self.seq = self.seq.checked_add(1).ok_or_else(|| TlsError("TLS 1.2 seq overflow".to_string()))?;
        Ok(out)
    }

    pub fn encrypt(&mut self, content_type: u8, plaintext: &[u8]) -> Result<Vec<u8>, TlsError> {
        if plaintext.len() > MAX_RECORD_PLAINTEXT {
            return Err(TlsError("TLS 1.2 plaintext exceeds max record size".to_string()));
        }
        let exp = self.suite.explicit_nonce_len;
        let mut explicit = [0u8; 8];
        let mut nonce_bytes = [0u8; 12];
        if exp == 8 {
            self.rng
                .fill(&mut explicit)
                .map_err(|_| TlsError("RNG failure generating TLS 1.2 nonce".to_string()))?;
            // Mix seq into explicit nonce tail so uniqueness is guaranteed even under rapid bursts.
            let seq_b = self.seq.to_be_bytes();
            for i in 0..8 {
                explicit[i] ^= seq_b[i];
            }
            nonce_bytes[..4].copy_from_slice(&self.implicit_iv);
            nonce_bytes[4..12].copy_from_slice(&explicit);
        } else {
            nonce_bytes.copy_from_slice(&self.implicit_iv);
            let seq_b = self.seq.to_be_bytes();
            for i in 0..8 {
                nonce_bytes[4 + i] ^= seq_b[i];
            }
        }
        let aad = self.build_aad(content_type, plaintext.len());
        let nonce = Nonce::try_assume_unique_for_key(&nonce_bytes)
            .map_err(|_| TlsError("Invalid TLS 1.2 nonce".to_string()))?;
        let mut in_out = plaintext.to_vec();
        self.key
            .seal_in_place_append_tag(nonce, Aad::from(aad.as_slice()), &mut in_out)
            .map_err(|_| TlsError("TLS 1.2 AEAD encrypt failed".to_string()))?;
        self.seq = self.seq.checked_add(1).ok_or_else(|| TlsError("TLS 1.2 seq overflow".to_string()))?;

        let wire_len = exp + in_out.len();
        let mut wire = Vec::with_capacity(5 + wire_len);
        wire.push(content_type);
        wire.push(0x03);
        wire.push(0x03);
        wire.push((wire_len >> 8) as u8);
        wire.push((wire_len & 0xFF) as u8);
        if exp == 8 {
            wire.extend_from_slice(&explicit);
        }
        wire.extend_from_slice(&in_out);
        Ok(wire)
    }

    pub fn set_seq(&mut self, seq: u64) {
        self.seq = seq;
    }
}

/// Derives `(client_cipher, server_cipher)` for TLS 1.2 from `master_secret`.
pub fn derive_tls12_ciphers(
    suite: Tls12Suite,
    master_secret: &[u8; 48],
    client_random: &[u8; 32],
    server_random: &[u8; 32],
) -> Result<(Tls12Cipher, Tls12Cipher), TlsError> {
    let mut seed = [0u8; 64];
    seed[..32].copy_from_slice(server_random);
    seed[32..].copy_from_slice(client_random);

    let need = 2 * suite.key_len + 2 * suite.implicit_iv_len;
    let key_block = tls12_prf(suite.hash, master_secret, b"key expansion", &seed, need);
    let mut pos = 0;
    let client_key = &key_block[pos..pos + suite.key_len];
    pos += suite.key_len;
    let server_key = &key_block[pos..pos + suite.key_len];
    pos += suite.key_len;
    let client_iv = &key_block[pos..pos + suite.implicit_iv_len];
    pos += suite.implicit_iv_len;
    let server_iv = &key_block[pos..pos + suite.implicit_iv_len];

    Ok((
        Tls12Cipher::new(suite, client_key, client_iv)?,
        Tls12Cipher::new(suite, server_key, server_iv)?,
    ))
}

/// Reads a single raw TLS record `(header, payload)` from an async stream.
/// Returns `Ok(None)` on clean EOF at a record boundary.
pub async fn read_tls_record<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<([u8; 5], Vec<u8>)>> {
    let mut header = [0u8; 5];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let len = u16::from_be_bytes([header[3], header[4]]) as usize;
    if len > MAX_TLS_RECORD_LIMIT {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("TLS record length {len} exceeds maximum"),
        ));
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        reader.read_exact(&mut payload).await?;
    }
    Ok(Some((header, payload)))
}

pub async fn write_raw_tls_record<W: AsyncWrite + Unpin>(
    writer: &mut W,
    header: &[u8; 5],
    payload: &[u8],
) -> std::io::Result<()> {
    writer.write_all(header).await?;
    if !payload.is_empty() {
        writer.write_all(payload).await?;
    }
    writer.flush().await
}

/// Sends a plaintext slice as one or more TLS 1.3 or TLS 1.2 records.
pub async fn write_encrypted_tls13<W: AsyncWrite + Unpin>(
    writer: &mut W,
    cipher: &mut Tls13Cipher,
    content_type: u8,
    data: &[u8],
) -> Result<(), TlsError> {
    if data.is_empty() {
        let wire = cipher.encrypt(content_type, &[])?;
        writer
            .write_all(&wire)
            .await
            .map_err(|e| TlsError(e.to_string()))?;
        writer.flush().await.map_err(|e| TlsError(e.to_string()))?;
        return Ok(());
    }
    for chunk in data.chunks(MAX_RECORD_PLAINTEXT) {
        let wire = cipher.encrypt(content_type, chunk)?;
        writer
            .write_all(&wire)
            .await
            .map_err(|e| TlsError(e.to_string()))?;
    }
    writer.flush().await.map_err(|e| TlsError(e.to_string()))
}

pub async fn write_encrypted_tls12<W: AsyncWrite + Unpin>(
    writer: &mut W,
    cipher: &mut Tls12Cipher,
    content_type: u8,
    data: &[u8],
) -> Result<(), TlsError> {
    if data.is_empty() {
        let wire = cipher.encrypt(content_type, &[])?;
        writer
            .write_all(&wire)
            .await
            .map_err(|e| TlsError(e.to_string()))?;
        writer.flush().await.map_err(|e| TlsError(e.to_string()))?;
        return Ok(());
    }
    for chunk in data.chunks(MAX_RECORD_PLAINTEXT) {
        let wire = cipher.encrypt(content_type, chunk)?;
        writer
            .write_all(&wire)
            .await
            .map_err(|e| TlsError(e.to_string()))?;
    }
    writer.flush().await.map_err(|e| TlsError(e.to_string()))
}
