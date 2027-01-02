use crate::config::RivalsProfile;
use crate::rbx_cache::texture::encode_ktx2;
use crate::sky_animator::SkyAnimator;
use anyhow::Result;
use bytes::Bytes;
use flate2::read::GzDecoder;
use http_body_util::{BodyExt, Full};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
    KeyPair, KeyUsagePurpose,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::ServerConfig;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use md5::{Digest, Md5};
use tokio::net::TcpListener;
use tokio::sync::{Mutex as AsyncMutex, RwLock};
use tokio_rustls::TlsAcceptor;
use tracing::{info, warn};

const ASSET_DELIVERY_HOST: &str = "assetdelivery.roblox.com";
const CDN_HOSTS: [&str; 2] = ["fts.rbxcdn.com", "contentdelivery.roblox.com"];
const DEFAULT_CDN_HOST: &str = "fts.rbxcdn.com";
pub const PROXY_UPSTREAM_HOSTS: [&str; 3] = [
    "assetdelivery.roblox.com",
    "fts.rbxcdn.com",
    "contentdelivery.roblox.com",
];
const SYNTHETIC_PATH_PREFIX: &str = "/__flint__/asset/";
const DNS_FALLBACK_SERVERS: [&str; 3] = ["8.8.8.8", "1.1.1.1", "1.0.0.1"];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum AssetKind {
    Image,
    Audio,
    Mesh,
}

#[derive(Clone)]
pub enum AssetPayload {
    Static {
        bytes: Arc<Vec<u8>>,
        content_type: &'static str,
    },
    AnimatedSky(SkyAnimator),
    StripAudio,
    StripMesh,
}

impl AssetPayload {
    fn kind(&self) -> AssetKind {
        match self {
            AssetPayload::Static { content_type, .. } => {
                if content_type.starts_with("audio/") {
                    AssetKind::Audio
                } else {
                    AssetKind::Image
                }
            }
            AssetPayload::AnimatedSky(_) => AssetKind::Image,
            AssetPayload::StripAudio => AssetKind::Audio,
            AssetPayload::StripMesh => AssetKind::Mesh,
        }
    }
}

/// Generates a minimal valid 44.1kHz 16-bit mono silent PCM WAV (0.05s) so FMOD accepts it cleanly.
pub fn silent_wav_bytes() -> &'static Arc<Vec<u8>> {
    static SILENT_WAV: OnceLock<Arc<Vec<u8>>> = OnceLock::new();
    SILENT_WAV.get_or_init(|| {
        let sample_count: u32 = 2205;
        let data_size: u32 = sample_count * 2;
        let chunk_size: u32 = 36 + data_size;
        let mut buf = Vec::with_capacity(44 + data_size as usize);
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&chunk_size.to_le_bytes());
        buf.extend_from_slice(b"WAVE");
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
        buf.extend_from_slice(&1u16.to_le_bytes()); // Mono
        buf.extend_from_slice(&44100u32.to_le_bytes()); // SampleRate
        buf.extend_from_slice(&(44100u32 * 2).to_le_bytes()); // ByteRate
        buf.extend_from_slice(&2u16.to_le_bytes()); // BlockAlign
        buf.extend_from_slice(&16u16.to_le_bytes()); // BitsPerSample
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_size.to_le_bytes());
        buf.resize(44 + data_size as usize, 0);
        Arc::new(buf)
    })
}

/// Generates a valid 157-byte degenerate Roblox `version 2.00\n` FileMesh to hide first-person arm meshes cleanly.
pub fn degenerate_filemesh_v2_bytes() -> &'static Arc<Vec<u8>> {
    static EMPTY_MESH: OnceLock<Arc<Vec<u8>>> = OnceLock::new();
    EMPTY_MESH.get_or_init(|| {
        let mut buf = Vec::with_capacity(157);
        buf.extend_from_slice(b"version 2.00\n"); // 13 bytes
        buf.extend_from_slice(&12u16.to_le_bytes()); // cbSize = 12
        buf.push(40u8); // cbVerticesStride = 40
        buf.push(12u8); // cbFaceStride = 12
        buf.extend_from_slice(&3u32.to_le_bytes()); // numVerts = 3
        buf.extend_from_slice(&1u32.to_le_bytes()); // numFaces = 1

        // 3 vertices * 40 bytes = 120 bytes (zeroed positions, +Y normal, valid tangent)
        for _ in 0..3 {
            let mut v = [0u8; 40];
            v[16..20].copy_from_slice(&1.0f32.to_le_bytes()); // ny = 1.0
            v[32..36].copy_from_slice(&[127u8, 0, 0, 255]); // tangent (127,0,0,255)
            buf.extend_from_slice(&v);
        }

        // 1 degenerate triangle (0, 0, 0) = 12 bytes
        buf.extend_from_slice(&[0u8; 12]);
        Arc::new(buf)
    })
}

#[derive(Clone, Default)]
pub struct CustomFflagsState {
    pub enabled: bool,
    pub flags: HashMap<String, Value>,
}

const DOH_REFRESH_TTL_MS: u64 = 5 * 60 * 1000;
const DOH_UNPINNED_RETRY_MS: u64 = 2_000;
const DOH_REFRESH_FAILURE_RETRY_MS: u64 = 15_000;

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn base_upstream_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_gzip()
        .http1_only()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10))
        .read_timeout(std::time::Duration::from_secs(60))
        .pool_idle_timeout(std::time::Duration::from_secs(30))
        .tcp_keepalive(std::time::Duration::from_secs(30))
        .pool_max_idle_per_host(64)
}

fn should_attempt_doh_refresh(
    has_pinned: bool,
    stale: bool,
    last_try_ms: u64,
    now_ms: u64,
) -> bool {
    if has_pinned && !stale {
        return false;
    }
    if last_try_ms == 0 {
        return true;
    }
    let min_wait = if has_pinned {
        DOH_REFRESH_FAILURE_RETRY_MS
    } else {
        DOH_UNPINNED_RETRY_MS
    };
    now_ms.saturating_sub(last_try_ms) >= min_wait
}

/// Per-process secret used to sign synthetic CDN route tokens so a restarted
/// proxy never reissues a cached token pointing at different content.
fn synthetic_token_key() -> &'static [u8; 32] {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut h1 = Md5::new();
        h1.update(b"flint-syn-key-1");
        h1.update(now_epoch_ms().to_le_bytes());
        h1.update(std::process::id().to_le_bytes());
        let stack_addr = (&h1 as *const _) as usize;
        h1.update(stack_addr.to_le_bytes());
        let p1 = h1.finalize();

        let mut h2 = Md5::new();
        h2.update(b"flint-syn-key-2");
        h2.update(p1);
        h2.update(std::time::Instant::now().elapsed().as_nanos().to_le_bytes());
        let p2 = h2.finalize();

        let mut out = [0u8; 32];
        out[..16].copy_from_slice(&p1);
        out[16..].copy_from_slice(&p2);
        out
    })
}

fn hmac_md5_hex(key: &[u8], message: &[u8]) -> String {
    let mut k_pad = [0u8; 64];
    if key.len() > 64 {
        let digest = Md5::digest(key);
        k_pad[..16].copy_from_slice(&digest);
    } else {
        k_pad[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k_pad[i];
        opad[i] ^= k_pad[i];
    }
    let mut inner = Md5::new();
    inner.update(ipad);
    inner.update(message);
    let inner_hash = inner.finalize();

    let mut outer = Md5::new();
    outer.update(opad);
    outer.update(inner_hash);
    let final_hash = outer.finalize();
    let mut hex = String::with_capacity(32);
    for b in final_hash {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

fn payload_fingerprint(payload: &AssetPayload) -> String {
    match payload {
        AssetPayload::Static { bytes, content_type } => {
            let mut h = Md5::new();
            h.update(content_type.as_bytes());
            h.update(b"|");
            h.update((bytes.len() as u64).to_le_bytes());
            h.update(&bytes[..]);
            let d = h.finalize();
            let mut hex = String::with_capacity(32);
            for b in d {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{:02x}", b);
            }
            format!("static|{}", hex)
        }
        AssetPayload::AnimatedSky(_) => "animated_sky".to_string(),
        AssetPayload::StripAudio => "strip_audio".to_string(),
        AssetPayload::StripMesh => "strip_mesh".to_string(),
    }
}

fn synthetic_cdn_path(
    asset_id: &str,
    slot: Option<&str>,
    type_id: Option<u32>,
    payload: Option<&AssetPayload>,
    generation: u64,
) -> String {
    let slot_part = slot.filter(|s| !s.is_empty()).unwrap_or("-");
    let type_part = type_id
        .map(|t| t.to_string())
        .unwrap_or_else(|| "-".to_string());
    let fp = payload
        .map(payload_fingerprint)
        .unwrap_or_else(|| "none".to_string());
    let token_input = format!("{}|{}/{}/{}|{}", generation, asset_id, slot_part, type_part, fp);
    let token = hmac_md5_hex(synthetic_token_key(), token_input.as_bytes());
    format!("{}{}/{}/{}/{}", SYNTHETIC_PATH_PREFIX, token, asset_id, slot_part, type_part)
}

/// Parses `/__flint__/asset/{token}/{asset_id}/{slot}/{type_id}` returning `(asset_id, slot, type_id)`.
fn parse_synthetic_cdn_path(path: &str) -> Option<(String, Option<String>, Option<u32>)> {
    let route = path.split('?').next().unwrap_or(path);
    let rest = route.strip_prefix(SYNTHETIC_PATH_PREFIX)?;
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() != 4 || parts[0].is_empty() || parts[1].is_empty() {
        return None;
    }
    if !parts[1].bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let slot = if parts[2].bytes().all(|b| b.is_ascii_digit()) && !parts[2].is_empty() {
        Some(parts[2].to_string())
    } else {
        None
    };
    let type_id = parts[3].parse::<u32>().ok();
    Some((parts[1].to_string(), slot, type_id))
}

pub(crate) fn is_synthetic_cdn_request(host: &str, path: &str) -> bool {
    let bare = bare_hostname(host);
    let route = path.split('?').next().unwrap_or(path);
    CDN_HOSTS.contains(&bare.as_str()) && route.starts_with(SYNTHETIC_PATH_PREFIX)
}

/// Requires an exact trusted Roblox CDN HTTPS origin (mirrors Fleasion `trusted_cdn_host`).
fn trusted_cdn_host(url: &str) -> Option<&'static str> {
    let rest = url.strip_prefix("https://")?;
    if rest.contains('#') {
        return None;
    }
    let authority = rest.split('/').next().unwrap_or(rest);
    let authority = authority.split('?').next().unwrap_or(authority);
    if authority.contains('@') {
        return None;
    }
    let (host, port) = match authority.split_once(':') {
        Some((h, p)) => {
            if p != "443" {
                return None;
            }
            (h, Some(p))
        }
        None => (authority, None),
    };
    let _ = port;
    let host_l = host.to_ascii_lowercase();
    CDN_HOSTS
        .iter()
        .copied()
        .find(|allowed| *allowed == host_l)
}

fn bare_hostname(host: &str) -> String {
    host.trim()
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn request_path_only(uri_str: &str) -> &str {
    let without_query = uri_str.split('?').next().unwrap_or(uri_str);
    let without_frag = without_query.split('#').next().unwrap_or(without_query);
    if let Some(after_scheme) = without_frag
        .strip_prefix("https://")
        .or_else(|| without_frag.strip_prefix("http://"))
    {
        match after_scheme.find('/') {
            Some(idx) => &after_scheme[idx..],
            None => "/",
        }
    } else {
        without_frag
    }
}

pub struct ProxyState {
    pub id_map: RwLock<HashMap<String, AssetPayload>>,
    pub route_generation: AtomicU64,
    pub custom_fflags: RwLock<CustomFflagsState>,
    pub upstream: RwLock<reqwest::Client>,
    pub pinned_hosts: RwLock<HashMap<String, Vec<SocketAddr>>>,
    pub doh_init_mutex: AsyncMutex<()>,
    pub doh_ready: AtomicBool,
    pub doh_generation: AtomicU64,
    pub last_doh_attempt_ms: AtomicU64,
    pub last_doh_refresh_ms: AtomicU64,
    pub splice_verified: AtomicBool,
    pub logged_connect: AtomicBool,
}

impl ProxyState {
    pub fn empty() -> Self {
        let default_client = base_upstream_client_builder()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            id_map: RwLock::new(HashMap::new()),
            route_generation: AtomicU64::new(1),
            custom_fflags: RwLock::new(CustomFflagsState::default()),
            upstream: RwLock::new(default_client),
            pinned_hosts: RwLock::new(HashMap::new()),
            doh_init_mutex: AsyncMutex::new(()),
            doh_ready: AtomicBool::new(false),
            doh_generation: AtomicU64::new(0),
            last_doh_attempt_ms: AtomicU64::new(0),
            last_doh_refresh_ms: AtomicU64::new(0),
            splice_verified: AtomicBool::new(false),
            logged_connect: AtomicBool::new(false),
        }
    }

    pub async fn reload_custom_fflags(&self, enabled: bool, flags: HashMap<String, Value>) {
        let mut guard = self.custom_fflags.write().await;
        guard.enabled = enabled;
        guard.flags = flags;
        info!(
            "Proxy Custom FFlags (Live Editing) updated: enabled={}, count={}",
            enabled,
            guard.flags.len()
        );
    }

    pub async fn is_host_pinned(&self, host: &str) -> bool {
        let guard = self.pinned_hosts.read().await;
        guard.get(host).is_some_and(|v| !v.is_empty())
    }

    pub fn current_doh_generation(&self) -> u64 {
        self.doh_generation.load(Ordering::Acquire)
    }

    pub fn current_route_generation(&self) -> u64 {
        self.route_generation.load(Ordering::Acquire)
    }

    pub async fn all_upstream_hosts_pinned(&self) -> bool {
        let guard = self.pinned_hosts.read().await;
        PROXY_UPSTREAM_HOSTS
            .iter()
            .all(|h| guard.get(*h).is_some_and(|v| !v.is_empty()))
    }

    /// Resolves real public IPs for all intercepted Roblox hosts (OS resolver first,
    /// raw UDP DNS fallback, HTTPS DoH final fallback) WITHOUT dropping known-good IPs.
    /// Must be called BEFORE enabling hosts-file redirects so OS/VPN resolution works cleanly.
    pub async fn pre_resolve_upstreams(&self) -> bool {
        let _guard = self.doh_init_mutex.lock().await;
        let now_ms = now_epoch_ms();
        let _ = self.resolve_and_apply_doh_locked(now_ms).await;
        self.all_upstream_hosts_pinned().await
    }

    /// Triggers a generation-guarded upstream IP refresh WITHOUT wiping known-good `pinned_hosts`.
    /// Existing pinned IPs continue serving traffic until new valid IPs are resolved.
    pub async fn refresh_doh_after_connect_error(&self, seen_generation: u64) -> bool {
        let _guard = self.doh_init_mutex.lock().await;
        if self.doh_generation.load(Ordering::Acquire) != seen_generation {
            return true;
        }
        let now_ms = now_epoch_ms();
        let last_try = self.last_doh_attempt_ms.load(Ordering::Acquire);
        let has_pinned = !self.pinned_hosts.read().await.is_empty();
        let min_wait = if has_pinned {
            DOH_REFRESH_FAILURE_RETRY_MS
        } else {
            DOH_UNPINNED_RETRY_MS
        };
        if last_try > 0 && now_ms.saturating_sub(last_try) < min_wait {
            return false;
        }
        self.resolve_and_apply_doh_locked(now_ms).await
    }

    async fn resolve_and_apply_doh_locked(&self, now_ms: u64) -> bool {
        self.last_doh_attempt_ms.store(now_ms, Ordering::Release);
        let resolver_client = reqwest::Client::builder()
            .timeout(Duration::from_millis(2500))
            .build()
            .unwrap_or_default();

        let mut next_pinned = HashMap::new();
        for &host in &PROXY_UPSTREAM_HOSTS {
            let addrs = resolve_real_endpoints(&resolver_client, host).await;
            if !addrs.is_empty() {
                info!("Resolved real upstream IPs for {}: {:?}", host, addrs);
                next_pinned.insert(host.to_string(), addrs);
            } else {
                warn!("Could not resolve real public IPs for {} via OS, UDP DNS, or DoH", host);
            }
        }

        if next_pinned.is_empty() {
            return false;
        }

        let all_pinned = {
            let mut g = self.pinned_hosts.write().await;
            for (host, addrs) in next_pinned {
                g.insert(host, addrs);
            }
            g.clone()
        };
        let all_ready = PROXY_UPSTREAM_HOSTS
            .iter()
            .all(|h| all_pinned.get(*h).is_some_and(|v| !v.is_empty()));
        let mut builder = base_upstream_client_builder();
        for (host, addrs) in &all_pinned {
            builder = builder.resolve_to_addrs(host, addrs);
        }
        if let Ok(client) = builder.build() {
            *self.upstream.write().await = client;
            self.doh_generation.fetch_add(1, Ordering::Release);
        }
        if all_ready {
            self.last_doh_refresh_ms.store(now_ms, Ordering::Release);
            self.doh_ready.store(true, Ordering::Release);
        }
        true
    }

    pub async fn ensure_doh_upstream(&self) -> reqwest::Client {
        let now_ms = now_epoch_ms();
        let ready = self.doh_ready.load(Ordering::Acquire);
        let last_refresh = self.last_doh_refresh_ms.load(Ordering::Acquire);
        let stale = ready && now_ms.saturating_sub(last_refresh) >= DOH_REFRESH_TTL_MS;
        let last_try = self.last_doh_attempt_ms.load(Ordering::Acquire);

        if should_attempt_doh_refresh(ready, stale, last_try, now_ms) {
            let _guard = self.doh_init_mutex.lock().await;
            let now_ms = now_epoch_ms();
            let ready = self.doh_ready.load(Ordering::Acquire);
            let last_refresh = self.last_doh_refresh_ms.load(Ordering::Acquire);
            let stale = ready && now_ms.saturating_sub(last_refresh) >= DOH_REFRESH_TTL_MS;
            let last_try = self.last_doh_attempt_ms.load(Ordering::Acquire);
            if should_attempt_doh_refresh(ready, stale, last_try, now_ms) {
                let _ = self.resolve_and_apply_doh_locked(now_ms).await;
            }
        }
        self.upstream.read().await.clone()
    }

    pub fn build_table(base_dir: &Path, profile: &RivalsProfile) -> HashMap<String, AssetPayload> {
        let mut id_map = HashMap::new();

        for rule in &profile.rules {
            if !rule.enabled {
                continue;
            }
            if rule.mode == "strip_mesh" || rule.category == "arms" {
                for raw_id in &rule.replace_ids {
                    if let Some(asset_id) = normalize_asset_id(raw_id) {
                        id_map.insert(asset_id, AssetPayload::StripMesh);
                    }
                }
                continue;
            }
            if rule.mode == "strip" {
                for raw_id in &rule.replace_ids {
                    if let Some(asset_id) = normalize_asset_id(raw_id) {
                        id_map.insert(asset_id, AssetPayload::StripAudio);
                    }
                }
                continue;
            }

            if rule.category == "skybox" {
                // Compiled D3D11 sky shaders handle all skyboxes universally.
                continue;
            }

            if rule.local_files.len() > 1 && rule.local_files.len() == rule.replace_ids.len() {
                for (raw_id, rel) in rule.replace_ids.iter().zip(rule.local_files.iter()) {
                    if let Some(asset_id) = normalize_asset_id(raw_id) {
                        if let Ok(bytes) = fs::read(base_dir.join(rel)) {
                            id_map.insert(
                                asset_id,
                                AssetPayload::Static {
                                    bytes: Arc::new(bytes),
                                    content_type: content_type_for_file(rel),
                                },
                            );
                        }
                    }
                }
                continue;
            }

            if let Some(first_file) = rule.local_files.first() {
                let full_path = base_dir.join(first_file);
                match fs::read(&full_path) {
                    Ok(bytes) => {
                        let payload = AssetPayload::Static {
                            bytes: Arc::new(bytes),
                            content_type: content_type_for_file(first_file),
                        };
                        for raw_id in &rule.replace_ids {
                            if let Some(asset_id) = normalize_asset_id(raw_id) {
                                id_map.insert(asset_id, payload.clone());
                            }
                        }
                    }
                    Err(err) => {
                        warn!("Missing local override {}: {}", full_path.display(), err);
                    }
                }
            }
        }

        info!("Built proxy table with {} Roblox Asset ID overrides.", id_map.len());
        id_map
    }

    pub async fn reload(&self, base_dir: &Path, profile: &RivalsProfile) -> usize {
        let next = Self::build_table(base_dir, profile);
        let count = next.len();
        *self.id_map.write().await = next;
        self.route_generation.fetch_add(1, Ordering::Release);
        count
    }
}

fn content_type_for_file(file: &str) -> &'static str {
    let lower = file.to_ascii_lowercase();
    if lower.ends_with(".wav") {
        "audio/wav"
    } else if lower.ends_with(".ogg") {
        "audio/ogg"
    } else if lower.ends_with(".mp3") {
        "audio/mpeg"
    } else {
        "image/png"
    }
}

/// Returns true only for publicly routable IP addresses (mirrors Fleasion `_is_routable_public_ip`),
/// rejecting loopback, RFC1918 private, link-local, multicast, unspecified, reserved, and CGNAT/WARP `100.64.0.0/10`.
fn is_routable_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            let is_cgnat = o[0] == 100 && (o[1] & 0xC0) == 64; // 100.64.0.0/10
            let is_reserved = o[0] == 0 || o[0] >= 240;
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || is_cgnat
                || is_reserved)
        }
        IpAddr::V6(v6) => {
            let segs = v6.segments();
            if segs[0..5] == [0, 0, 0, 0, 0] && segs[5] == 0xFFFF {
                let mapped = Ipv4Addr::from([
                    (segs[6] >> 8) as u8,
                    segs[6] as u8,
                    (segs[7] >> 8) as u8,
                    segs[7] as u8,
                ]);
                return is_routable_public_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            let is_unique_local = (seg0 & 0xFE00) == 0xFC00; // fc00::/7
            let is_link_local = (seg0 & 0xFFC0) == 0xFE80; // fe80::/10
            !(v6.is_loopback()
                || v6.is_multicast()
                || v6.is_unspecified()
                || is_unique_local
                || is_link_local)
        }
    }
}

fn prefer_ipv4_addrs(mut addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
    addrs.sort_by_key(|a| (if a.is_ipv4() { 0u8 } else { 1u8 }, a.ip()));
    addrs.dedup();
    addrs
}

fn resolve_os_public_endpoints(host: &str) -> Vec<SocketAddr> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Ok(iter) = (host, 443u16).to_socket_addrs() {
        for addr in iter {
            let ip = addr.ip();
            if is_routable_public_ip(ip) && seen.insert(ip) {
                out.push(SocketAddr::new(ip, 443));
            }
        }
    }
    prefer_ipv4_addrs(out)
}

/// Raw RFC 1035 UDP DNS A/AAAA query directly to `server:53`, bypassing the hosts file,
/// Windows DNS Client cache, and VPN WFP resolver caches (1:1 port of Fleasion `_dns_query_udp`).
fn dns_query_udp(hostname: &str, server: &str, qtype: u16, timeout: Duration) -> Vec<SocketAddr> {
    let server_ip: IpAddr = match server.parse() {
        Ok(ip) => ip,
        Err(_) => return Vec::new(),
    };
    let txid: u16 = 0x4649; // 'FI'
    let mut packet = Vec::with_capacity(64);
    packet.extend_from_slice(&txid.to_be_bytes());
    packet.extend_from_slice(&0x0100u16.to_be_bytes()); // standard query, recursion desired
    packet.extend_from_slice(&1u16.to_be_bytes()); // QDCOUNT = 1
    packet.extend_from_slice(&0u16.to_be_bytes()); // ANCOUNT = 0
    packet.extend_from_slice(&0u16.to_be_bytes()); // NSCOUNT = 0
    packet.extend_from_slice(&0u16.to_be_bytes()); // ARCOUNT = 0

    for label in hostname.trim_end_matches('.').split('.') {
        if label.is_empty() || label.len() > 63 || !label.is_ascii() {
            return Vec::new();
        }
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&qtype.to_be_bytes()); // QTYPE: A=1, AAAA=28
    packet.extend_from_slice(&1u16.to_be_bytes()); // QCLASS: IN=1

    let bind_addr: SocketAddr = match server_ip {
        IpAddr::V4(_) => SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
        IpAddr::V6(_) => SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0),
    };
    let sock = match UdpSocket::bind(bind_addr) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let _ = sock.set_read_timeout(Some(timeout));
    let _ = sock.set_write_timeout(Some(timeout));
    if sock.send_to(&packet, SocketAddr::new(server_ip, 53)).is_err() {
        return Vec::new();
    }
    let mut buf = [0u8; 4096];
    let n = match sock.recv_from(&mut buf) {
        Ok((n, _)) => n,
        Err(_) => return Vec::new(),
    };
    parse_dns_udp_response(&buf[..n], txid)
}

fn parse_dns_udp_response(response: &[u8], expected_txid: u16) -> Vec<SocketAddr> {
    if response.len() < 12 {
        return Vec::new();
    }
    let r_txid = u16::from_be_bytes([response[0], response[1]]);
    let qdcount = u16::from_be_bytes([response[4], response[5]]) as usize;
    let ancount = u16::from_be_bytes([response[6], response[7]]) as usize;
    if r_txid != expected_txid || ancount == 0 {
        return Vec::new();
    }
    let mut pos = 12usize;
    for _ in 0..qdcount {
        while pos < response.len() {
            let len = response[pos];
            pos += 1;
            if len == 0 {
                break;
            }
            if (len & 0xC0) == 0xC0 {
                pos += 1;
                break;
            }
            pos = pos.saturating_add(len as usize);
        }
        pos = pos.saturating_add(4); // QTYPE + QCLASS
    }
    let mut out = Vec::new();
    for _ in 0..ancount {
        if pos >= response.len() {
            break;
        }
        if (response[pos] & 0xC0) == 0xC0 {
            pos = pos.saturating_add(2);
        } else {
            while pos < response.len() && response[pos] != 0 {
                pos = pos.saturating_add(response[pos] as usize + 1);
            }
            pos = pos.saturating_add(1);
        }
        if pos + 10 > response.len() {
            break;
        }
        let rtype = u16::from_be_bytes([response[pos], response[pos + 1]]);
        let rdlength = u16::from_be_bytes([response[pos + 8], response[pos + 9]]) as usize;
        pos += 10;
        if pos + rdlength > response.len() {
            break;
        }
        if rtype == 1 && rdlength == 4 {
            let ip = IpAddr::V4(Ipv4Addr::new(
                response[pos],
                response[pos + 1],
                response[pos + 2],
                response[pos + 3],
            ));
            if is_routable_public_ip(ip) {
                out.push(SocketAddr::new(ip, 443));
            }
        } else if rtype == 28 && rdlength == 16 {
            let mut raw = [0u8; 16];
            raw.copy_from_slice(&response[pos..pos + 16]);
            let ip = IpAddr::V6(Ipv6Addr::from(raw));
            if is_routable_public_ip(ip) {
                out.push(SocketAddr::new(ip, 443));
            }
        }
        pos += rdlength;
    }
    out
}

async fn resolve_host_doh(client: &reqwest::Client, host: &str) -> Vec<SocketAddr> {
    let urls = [
        format!("https://1.1.1.1/dns-query?name={}&type=A", host),
        format!("https://1.0.0.1/dns-query?name={}&type=A", host),
        format!("https://8.8.8.8/resolve?name={}&type=A", host),
        format!("https://8.8.4.4/resolve?name={}&type=A", host),
        format!("https://dns.google/resolve?name={}&type=A", host),
    ];
    for url in urls {
        if let Ok(resp) = client
            .get(&url)
            .header("Accept", "application/dns-json")
            .send()
            .await
        {
            if !resp.status().is_success() {
                continue;
            }
            if let Ok(bytes) = resp.bytes().await {
                if let Ok(json) = serde_json::from_slice::<Value>(&bytes) {
                    let mut addrs = Vec::new();
                    if let Some(arr) = json.get("Answer").and_then(|v| v.as_array()) {
                        for entry in arr {
                            if entry.get("type").and_then(|t| t.as_u64()) == Some(1) {
                                if let Some(ip_str) = entry.get("data").and_then(|d| d.as_str()) {
                                    if let Ok(ip) = ip_str.parse::<IpAddr>() {
                                        if is_routable_public_ip(ip) {
                                            addrs.push(SocketAddr::new(ip, 443));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if !addrs.is_empty() {
                        return prefer_ipv4_addrs(addrs);
                    }
                }
            }
        }
    }
    Vec::new()
}

/// 3-tier upstream resolution matching Fleasion `dns.py`:
/// 1) OS resolver (fast, VPN/ISP-aware, IPv4-first)
/// 2) Raw UDP DNS to public resolvers (bypasses hosts file & stale DNS/WARP caches)
/// 3) HTTPS DoH JSON fallback (when outbound UDP 53 is blocked)
async fn resolve_real_endpoints(client: &reqwest::Client, host: &str) -> Vec<SocketAddr> {
    let host_owned = host.to_string();
    let os_addrs = tokio::task::spawn_blocking(move || resolve_os_public_endpoints(&host_owned))
        .await
        .unwrap_or_default();
    if !os_addrs.is_empty() {
        return os_addrs;
    }

    let host_udp = host.to_string();
    let udp_addrs = tokio::task::spawn_blocking(move || {
        let mut collected = Vec::new();
        let mut seen = HashSet::new();
        for server in DNS_FALLBACK_SERVERS {
            for qtype in [1u16, 28u16] {
                for addr in dns_query_udp(&host_udp, server, qtype, Duration::from_secs(2)) {
                    if seen.insert(addr.ip()) {
                        collected.push(addr);
                    }
                }
            }
            if !collected.is_empty() {
                break;
            }
        }
        prefer_ipv4_addrs(collected)
    })
    .await
    .unwrap_or_default();
    if !udp_addrs.is_empty() {
        return udp_addrs;
    }

    resolve_host_doh(client, host).await
}

fn build_server_config(
    ca_der: Vec<u8>,
    leaf_der: Vec<u8>,
    leaf_key_bytes: Vec<u8>,
) -> Result<ServerConfig> {
    let cert_chain = vec![
        CertificateDer::from(leaf_der),
        CertificateDer::from(ca_der),
    ];
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key_bytes));

    // Mirror Fleasion `tls.py`: cap local Windows loopback handshake to TLS 1.2 + HTTP/1.1.
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut server_config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS12])?
        .with_no_client_auth()
        .with_single_cert(cert_chain, key_der)?;
    server_config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(server_config)
}

pub fn ensure_tls_acceptor(cert_dir: &Path) -> Result<(TlsAcceptor, PathBuf, String)> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    fs::create_dir_all(cert_dir)?;
    let ca_pem_path = cert_dir.join("Flint-CA.cer");
    let ca_der_path = cert_dir.join("ca_cert.der");
    let leaf_der_path = cert_dir.join("leaf_cert.der");
    let leaf_key_path = cert_dir.join("leaf_key.der");
    let san_marker = cert_dir.join("san_v6.marker");

    if ca_pem_path.exists()
        && ca_der_path.exists()
        && leaf_der_path.exists()
        && leaf_key_path.exists()
        && san_marker.exists()
    {
        if let (Ok(ca_pem), Ok(ca_der), Ok(leaf_der), Ok(leaf_key_bytes)) = (
            fs::read_to_string(&ca_pem_path),
            fs::read(&ca_der_path),
            fs::read(&leaf_der_path),
            fs::read(&leaf_key_path),
        ) {
            match build_server_config(ca_der, leaf_der, leaf_key_bytes) {
                Ok(server_config) => {
                    return Ok((TlsAcceptor::from(Arc::new(server_config)), ca_pem_path, ca_pem));
                }
                Err(err) => {
                    warn!("Cached TLS certificate failed validation ({}), regenerating.", err);
                }
            }
        }
        for stale in [
            &ca_pem_path,
            &ca_der_path,
            &leaf_der_path,
            &leaf_key_path,
            &san_marker,
        ] {
            let _ = fs::remove_file(stale);
        }
    }

    let mut ca_params = CertificateParams::default();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "Flint Local Asset CA");
    ca_params.distinguished_name = dn;
    let ca_key = KeyPair::generate()?;
    let ca_cert = ca_params.self_signed(&ca_key)?;
    let ca_pem_str = ca_cert.pem();

    let mut leaf_params = CertificateParams::new(vec![
        "assetdelivery.roblox.com".to_string(),
        "contentdelivery.roblox.com".to_string(),
        "fts.rbxcdn.com".to_string(),
        "*.rbxcdn.com".to_string(),
        "localhost".to_string(),
    ])?;
    leaf_params.is_ca = IsCa::NoCa;
    // KeyPair::generate() produces an ECDSA P-256 key; KeyEncipherment is RSA-only per RFC 5280.
    leaf_params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let leaf_key = KeyPair::generate()?;
    let leaf_cert = leaf_params.signed_by(&leaf_key, &ca_cert, &ca_key)?;

    let ca_der_vec = ca_cert.der().to_vec();
    let leaf_der_vec = leaf_cert.der().to_vec();
    let leaf_key_vec = leaf_key.serialize_der();

    fs::write(&ca_pem_path, &ca_pem_str)?;
    fs::write(&ca_der_path, &ca_der_vec)?;
    fs::write(&leaf_der_path, &leaf_der_vec)?;
    fs::write(&leaf_key_path, &leaf_key_vec)?;
    fs::write(&san_marker, b"v6")?;

    let server_config = build_server_config(ca_der_vec, leaf_der_vec, leaf_key_vec)?;
    Ok((TlsAcceptor::from(Arc::new(server_config)), ca_pem_path, ca_pem_str))
}

fn normalize_asset_id(raw: &str) -> Option<String> {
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
        Some(digits)
    }
}

pub(crate) fn is_asset_batch_path(uri_str: &str) -> bool {
    let path = request_path_only(uri_str).trim_end_matches('/');
    matches!(
        path.to_ascii_lowercase().as_str(),
        "/v1/assets/batch" | "/v2/assets/batch" | "/v3/assets/batch"
    )
}

pub(crate) fn is_v3_batch_path(uri_str: &str) -> bool {
    request_path_only(uri_str)
        .trim_end_matches('/')
        .eq_ignore_ascii_case("/v3/assets/batch")
}

/// Exact match for Fleasion `is_direct_asset_path`: `/v1/asset`, `/v2/asset`,
/// `/v1/assetId/<digits>`, `/v2/assetId/<digits>`.
pub(crate) fn is_direct_asset_path(uri_str: &str) -> bool {
    let path = request_path_only(uri_str);
    let trimmed = path.trim_end_matches('/');
    if trimmed.eq_ignore_ascii_case("/v1/asset") || trimmed.eq_ignore_ascii_case("/v2/asset") {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    for prefix in ["/v1/assetid/", "/v2/assetid/"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
        }
    }
    false
}

/// Extracts one unambiguous numeric asset ID from a direct asset endpoint
/// (exact 1:1 port of Fleasion `direct_asset_id`).
fn direct_asset_id(uri_str: &str) -> Option<String> {
    let without_frag = uri_str.split('#').next().unwrap_or(uri_str);
    let query = without_frag.split_once('?').map(|(_, q)| q).unwrap_or("");
    let path = request_path_only(without_frag);
    let trimmed = path.trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();

    for prefix in ["/v1/assetid/", "/v2/assetid/"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                // Reject ambiguous requests that also carry ?id=...
                let has_id_param = query.split('&').any(|pair| {
                    pair.split_once('=')
                        .map(|(k, _)| k.eq_ignore_ascii_case("id"))
                        .unwrap_or_else(|| pair.eq_ignore_ascii_case("id"))
                });
                if has_id_param {
                    return None;
                }
                return Some(rest.to_string());
            }
            return None;
        }
    }

    if !trimmed.eq_ignore_ascii_case("/v1/asset") && !trimmed.eq_ignore_ascii_case("/v2/asset") {
        return None;
    }
    let mut id_values: Vec<&str> = Vec::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k.eq_ignore_ascii_case("id") {
            id_values.push(v);
        }
    }
    if id_values.len() != 1 {
        return None;
    }
    let val = id_values[0];
    if val.is_empty() || !val.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(val.to_string())
}

pub(crate) fn legacy_override_asset_id(uri_str: &str) -> Option<String> {
    let path = request_path_only(uri_str);
    let lower = path.to_ascii_lowercase();
    let rest = lower.strip_prefix("/rivals-override/")?;
    let rest = rest.trim_end_matches('/');
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(rest.to_string())
}

pub(crate) fn extract_asset_id(uri: &str) -> Option<String> {
    if let Some((id, _, _)) = parse_synthetic_cdn_path(request_path_only(uri)) {
        return Some(id);
    }
    if let Some(id) = legacy_override_asset_id(uri) {
        return Some(id);
    }
    direct_asset_id(uri)
}

pub(crate) fn is_json_asset_locator_request(uri_str: &str, accept_hdr: Option<&str>) -> bool {
    let path = request_path_only(uri_str).to_ascii_lowercase();
    if path.starts_with(SYNTHETIC_PATH_PREFIX) || path.starts_with("/rivals-override/") {
        return false;
    }
    if path == "/v2/asset"
        || path.starts_with("/v2/asset/")
        || path.starts_with("/v1/assetid/")
        || path.starts_with("/v2/assetid/")
    {
        return true;
    }
    accept_hdr
        .map(|a| a.to_ascii_lowercase().contains("application/json"))
        .unwrap_or(false)
}

pub(crate) fn wants_ktx2(uri: &str) -> bool {
    let lower = uri.to_ascii_lowercase();
    lower.contains("ktx2=1")
        || lower.ends_with(".ktx2")
        || lower.contains("ktx2")
        || lower.contains("w3siZm9ybWF0ijoia3R4mi")
        || lower.contains("wyjrdhgyil0")
}

pub(crate) fn decompress_body(raw: &[u8], encoding: Option<&str>) -> Vec<u8> {
    let enc = encoding.unwrap_or("").to_ascii_lowercase();
    if enc.contains("gzip") || (raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b) {
        let mut decoder = GzDecoder::new(raw);
        let mut out = Vec::new();
        if decoder.read_to_end(&mut out).is_ok() && !out.is_empty() {
            return out;
        }
    }
    if enc.contains("zstd") || raw.starts_with(b"\x28\xb5\x2f\xfd") {
        if let Ok(mut decoder) = ruzstd::decoding::StreamingDecoder::new(raw) {
            let mut out = Vec::new();
            if decoder.read_to_end(&mut out).is_ok() && !out.is_empty() {
                return out;
            }
        }
    }
    raw.to_vec()
}

fn parse_byte_range(range_header: Option<&str>, total_len: usize) -> Option<(usize, usize)> {
    let raw = range_header?.trim();
    let spec = match raw.get(..6) {
        Some(prefix) if prefix.eq_ignore_ascii_case("bytes=") => {
            raw[6..].split(',').next()?.trim()
        }
        _ => return None,
    };
    let (start_s, end_s) = spec.split_once('-')?;
    if total_len == 0 {
        return None;
    }
    if start_s.is_empty() {
        let suffix: usize = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }
    let start: usize = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<usize>().ok()?.min(total_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn build_payload_response(
    raw_bytes: &[u8],
    content_type: &str,
    asset_id: &str,
    asset_type_id: Option<&str>,
    is_head: bool,
    range_header: Option<&str>,
) -> Response<Full<Bytes>> {
    let total = raw_bytes.len();
    if let Some(raw_range) = range_header {
        let trimmed = raw_range.trim();
        if trimmed.to_ascii_lowercase().starts_with("bytes=") {
            match parse_byte_range(Some(trimmed), total) {
                Some((start, end)) => {
                    let slice = &raw_bytes[start..=end];
                    let mut builder = Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header("Content-Type", content_type)
                        .header("Accept-Ranges", "bytes")
                        .header("Content-Range", format!("bytes {}-{}/{}", start, end, total))
                        .header("Content-Length", slice.len().to_string())
                        .header("roblox-assetid", asset_id)
                        .header("Cache-Control", "no-store");
                    if let Some(tid) = asset_type_id {
                        builder = builder.header("roblox-assettypeid", tid);
                    }
                    let body = if is_head {
                        Bytes::new()
                    } else {
                        Bytes::copy_from_slice(slice)
                    };
                    return builder.body(Full::new(body)).unwrap();
                }
                None => {
                    let mut builder = Response::builder()
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .header("Content-Range", format!("bytes */{}", total))
                        .header("Accept-Ranges", "bytes")
                        .header("Content-Length", "0")
                        .header("roblox-assetid", asset_id)
                        .header("Cache-Control", "no-store");
                    if let Some(tid) = asset_type_id {
                        builder = builder.header("roblox-assettypeid", tid);
                    }
                    return builder.body(Full::new(Bytes::new())).unwrap();
                }
            }
        }
    }

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", content_type)
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", total.to_string())
        .header("roblox-assetid", asset_id)
        .header("Cache-Control", "no-store");
    if let Some(tid) = asset_type_id {
        builder = builder.header("roblox-assettypeid", tid);
    }
    let body = if is_head {
        Bytes::new()
    } else {
        Bytes::copy_from_slice(raw_bytes)
    };
    builder.body(Full::new(body)).unwrap()
}

fn build_synthetic_asset_url(
    cdn_host: &str,
    asset_id: &str,
    payload: &AssetPayload,
    generation: u64,
    use_ktx2: bool,
) -> String {
    let kind = payload.kind();
    let type_id = asset_type_id_for_kind(kind);
    let path = synthetic_cdn_path(asset_id, None, Some(type_id), Some(payload), generation);
    if kind == AssetKind::Image && use_ktx2 {
        format!("https://{}{}?ktx2=1", cdn_host, path)
    } else {
        format!("https://{}{}", cdn_host, path)
    }
}

pub(crate) fn serve_json_locator(
    asset_id: &str,
    payload: &AssetPayload,
    generation: u64,
    prefer_ktx2: bool,
    is_head: bool,
) -> Response<Full<Bytes>> {
    let kind = payload.kind();
    let use_ktx2 = kind == AssetKind::Image && prefer_ktx2;
    let url = build_synthetic_asset_url(DEFAULT_CDN_HOST, asset_id, payload, generation, use_ktx2);
    let fmt = match kind {
        AssetKind::Audio | AssetKind::Mesh => "Source",
        AssetKind::Image => {
            if use_ktx2 {
                "ktx2"
            } else {
                "png"
            }
        }
    };
    let payload = serde_json::json!({
        "location": url,
        "locations": [{
            "assetFormat": fmt,
            "location": url
        }],
        "requestId": asset_id,
        "isHashDynamic": false,
        "isCopyrightProtected": false
    });
    let json_bytes = serde_json::to_vec(&payload).unwrap_or_default();
    let len = json_bytes.len();
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "application/json")
        .header("Content-Length", len.to_string())
        .header("Cache-Control", "no-store")
        .body(Full::new(if is_head {
            Bytes::new()
        } else {
            Bytes::from(json_bytes)
        }))
        .unwrap()
}

pub(crate) fn serve_override_payload(
    asset_id: &str,
    payload: AssetPayload,
    prefer_ktx2: bool,
    is_head: bool,
    range_header: Option<&str>,
) -> Response<Full<Bytes>> {
    match payload {
        AssetPayload::Static { bytes, content_type } => {
            if prefer_ktx2 && content_type.starts_with("image/") {
                if let Ok(img) = image::load_from_memory(&bytes) {
                    let rgba = img.to_rgba8();
                    if let Ok(ktx2_bytes) = encode_ktx2(rgba.width(), rgba.height(), rgba.as_raw()) {
                        info!("Serving KTX2 image override for Asset ID {}", asset_id);
                        return build_payload_response(
                            &ktx2_bytes,
                            "application/octet-stream",
                            asset_id,
                            Some("1"),
                            is_head,
                            range_header,
                        );
                    }
                }
            }
            info!(
                "Serving local override for Roblox Asset ID {} (type={}, head={}, range={:?})",
                asset_id, content_type, is_head, range_header
            );
            let asset_type_id = if content_type.starts_with("image/") {
                Some("1")
            } else if content_type.starts_with("audio/") {
                Some("3")
            } else {
                None
            };
            build_payload_response(
                &bytes,
                content_type,
                asset_id,
                asset_type_id,
                is_head,
                range_header,
            )
        }
        AssetPayload::AnimatedSky(animator) => {
            if let Some(frame) = animator.current_frame_bytes() {
                if prefer_ktx2 {
                    if let Ok(img) = image::load_from_memory(frame) {
                        let rgba = img.to_rgba8();
                        if let Ok(ktx2_bytes) =
                            encode_ktx2(rgba.width(), rgba.height(), rgba.as_raw())
                        {
                            return build_payload_response(
                                &ktx2_bytes,
                                "application/octet-stream",
                                asset_id,
                                Some("1"),
                                is_head,
                                range_header,
                            );
                        }
                    }
                }
                return build_payload_response(
                    frame,
                    "image/png",
                    asset_id,
                    Some("1"),
                    is_head,
                    range_header,
                );
            }
            Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Full::new(Bytes::new()))
                .unwrap()
        }
        AssetPayload::StripAudio => {
            info!("Serving silent WAV strip for Roblox Audio Asset ID {}", asset_id);
            let wav = silent_wav_bytes();
            build_payload_response(wav, "audio/wav", asset_id, Some("3"), is_head, range_header)
        }
        AssetPayload::StripMesh => {
            info!(
                "Serving degenerate FileMesh v2 strip for Roblox Mesh Asset ID {}",
                asset_id
            );
            let mesh = degenerate_filemesh_v2_bytes();
            build_payload_response(
                mesh,
                "application/octet-stream",
                asset_id,
                Some("4"),
                is_head,
                range_header,
            )
        }
    }
}

fn extract_id_from_value(v: &Value) -> Option<String> {
    if let Some(n) = v.as_u64() {
        Some(n.to_string())
    } else {
        v.as_str().and_then(normalize_asset_id)
    }
}

fn extract_item_asset_id(item: &Value) -> Option<String> {
    item.get("assetId")
        .and_then(extract_id_from_value)
        .or_else(|| item.get("id").and_then(extract_id_from_value))
        .or_else(|| item.get("targetId").and_then(extract_id_from_value))
        .or_else(|| {
            item.get("asset").and_then(|a| {
                a.get("assetId")
                    .and_then(extract_id_from_value)
                    .or_else(|| a.get("id").and_then(extract_id_from_value))
            })
        })
        .or_else(|| {
            item.get("uri").and_then(|u| u.as_str()).and_then(|s| {
                let digits: String = s
                    .trim()
                    .strip_prefix("rbxassetid://")
                    .unwrap_or(s)
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect();
                if digits.is_empty() {
                    None
                } else {
                    Some(digits)
                }
            })
        })
}

fn is_decodable_encoding(encoding: Option<&str>) -> bool {
    let enc = encoding.unwrap_or("").trim().to_ascii_lowercase();
    matches!(enc.as_str(), "" | "identity" | "gzip" | "zstd")
}

fn is_compressed_encoding(encoding: Option<&str>) -> bool {
    let enc = encoding.unwrap_or("").trim().to_ascii_lowercase();
    matches!(enc.as_str(), "gzip" | "zstd")
}

pub(crate) fn batch_request_key_from_value(item: &Value) -> Option<String> {
    let val = item.get("requestId")?;
    if let Some(n) = val.as_u64() {
        Some(n.to_string())
    } else if let Some(n) = val.as_i64() {
        Some(n.to_string())
    } else if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    } else {
        None
    }
}

/// Validates a V3 batch request envelope strictly (mirrors Fleasion `decode_v3_request`).
/// Fails closed if `assets` is missing, any entry lacks `asset` object or `requestId`,
/// or if any two entries share a duplicate `requestId`.
fn validate_v3_batch_request(req_json: &Value) -> Option<&Vec<Value>> {
    let obj = req_json.as_object()?;
    let assets = obj.get("assets")?.as_array()?;
    let mut seen: HashSet<String> = HashSet::with_capacity(assets.len());
    for entry in assets {
        let eobj = entry.as_object()?;
        if !eobj.get("asset").is_some_and(|a| a.is_object()) {
            return None;
        }
        let key = batch_request_key_from_value(entry)?;
        if !seen.insert(key) {
            return None;
        }
    }
    Some(assets)
}

fn batch_entry_locations(item: &Value) -> Vec<&str> {
    if let Some(s) = item.get("location").and_then(|v| v.as_str()) {
        if !s.is_empty() {
            return vec![s];
        }
    }
    let mut out = Vec::new();
    if let Some(arr) = item.get("locations").and_then(|v| v.as_array()) {
        for raw in arr {
            if let Some(url) = raw.get("location").and_then(|v| v.as_str()) {
                if !url.is_empty() && !out.contains(&url) {
                    out.push(url);
                }
            }
        }
    }
    out
}

pub(crate) fn inspect_batch_requests(
    req_json: &Value,
    id_map: &HashMap<String, AssetPayload>,
    is_v3: bool,
) -> Option<(
    HashMap<String, (String, bool, AssetKind)>,
    HashMap<usize, (String, bool, AssetKind)>,
    usize,
)> {
    let items: &Vec<Value> = if is_v3 {
        validate_v3_batch_request(req_json)?
    } else if let Some(arr) = req_json.as_array() {
        arr
    } else {
        return None;
    };

    let mut matches = HashMap::new();
    let mut by_idx = HashMap::new();
    let total_count = items.len();
    for (idx, item) in items.iter().enumerate() {
        let Some(aid) = extract_item_asset_id(item) else {
            continue;
        };
        if let Some(payload) = id_map.get(&aid) {
            let kind = payload.kind();
            let item_str = item.to_string().to_ascii_lowercase();
            let is_ktx2 = kind == AssetKind::Image && item_str.contains("ktx2");
            if let Some(req_id) = batch_request_key_from_value(item) {
                matches.insert(req_id, (aid.clone(), is_ktx2, kind));
            }
            by_idx.insert(idx, (aid, is_ktx2, kind));
        }
    }
    Some((matches, by_idx, total_count))
}

fn asset_type_id_for_kind(kind: AssetKind) -> u32 {
    match kind {
        AssetKind::Image => 1,
        AssetKind::Audio => 3,
        AssetKind::Mesh => 4,
    }
}

fn synthesize_batch_response(
    batch_matches: &HashMap<String, (String, bool, AssetKind)>,
    id_map: &HashMap<String, AssetPayload>,
    generation: u64,
    is_v3: bool,
) -> Option<Vec<u8>> {
    if is_v3 {
        let assets: Vec<Value> = batch_matches
            .iter()
            .filter_map(|(req_id, (aid, is_ktx2, kind))| {
                let payload = id_map.get(aid)?;
                let use_ktx2 = *kind == AssetKind::Image && *is_ktx2;
                let url = build_synthetic_asset_url(
                    DEFAULT_CDN_HOST,
                    aid,
                    payload,
                    generation,
                    use_ktx2,
                );
                let aid_num = aid.parse::<u64>().unwrap_or(0);
                Some(serde_json::json!({
                    "requestId": req_id,
                    "assetId": aid_num,
                    "assetTypeId": asset_type_id_for_kind(*kind),
                    "versionNumber": 1,
                    "location": url
                }))
            })
            .collect();
        return serde_json::to_vec(&serde_json::json!({ "assets": assets })).ok();
    }

    let synth: Vec<Value> = batch_matches
        .iter()
        .filter_map(|(req_id, (aid, is_ktx2, kind))| {
            let payload = id_map.get(aid)?;
            let use_ktx2 = *kind == AssetKind::Image && *is_ktx2;
            let url = build_synthetic_asset_url(
                DEFAULT_CDN_HOST,
                aid,
                payload,
                generation,
                use_ktx2,
            );
            let fmt = match kind {
                AssetKind::Audio | AssetKind::Mesh => "Source",
                AssetKind::Image => {
                    if use_ktx2 {
                        "ktx2"
                    } else {
                        "png"
                    }
                }
            };
            Some(serde_json::json!({
                "requestId": req_id,
                "locations": [{
                    "assetFormat": fmt,
                    "location": url
                }]
            }))
        })
        .collect();
    serde_json::to_vec(&synth).ok()
}

/// Rewrites one batch response entry to a proxy-owned synthetic CDN URL while
/// preserving Roblox's exact V1/V2/V3 schema (mirrors Fleasion `batch_response.py`).
/// Returns `true` if the entry was modified.
pub(crate) fn rewrite_batch_entry(
    entry: &mut Value,
    aid: &str,
    default_ktx2: bool,
    payload: &AssetPayload,
    generation: u64,
    is_v3: bool,
) -> bool {
    let kind = payload.kind();
    let use_ktx2 = kind == AssetKind::Image && default_ktx2;
    let (locs_empty, first_trusted_cdn_host) = {
        let existing_locs = batch_entry_locations(entry);
        (
            existing_locs.is_empty(),
            existing_locs.first().copied().and_then(trusted_cdn_host),
        )
    };
    let has_singular = entry.get("location").and_then(|v| v.as_str()).is_some();
    let has_plural = entry.get("locations").and_then(|v| v.as_array()).is_some();

    let Some(obj) = entry.as_object_mut() else {
        return false;
    };

    // Case 1: Upstream returned an error with genuinely no location (moderated/private asset).
    // Mirrors Fleasion `_route_unavailable`.
    if locs_empty {
        let has_errors = obj
            .get("errors")
            .and_then(|v| v.as_array())
            .is_some_and(|arr| arr.iter().any(|e| e.is_object()));
        let plural_empty_or_absent = match obj.get("locations") {
            None => true,
            Some(Value::Array(arr)) => arr.is_empty(),
            _ => false,
        };
        if !has_errors || !plural_empty_or_absent || has_singular {
            return false;
        }
        let url =
            build_synthetic_asset_url(DEFAULT_CDN_HOST, aid, payload, generation, use_ktx2);
        obj.remove("errors");
        if has_plural {
            obj.insert(
                "locations".to_string(),
                serde_json::json!([{ "location": url }]),
            );
        } else {
            obj.insert("location".to_string(), Value::String(url));
        }
        if !obj.contains_key("assetTypeId") {
            obj.insert(
                "assetTypeId".to_string(),
                Value::from(asset_type_id_for_kind(kind)),
            );
        }
        info!(
            "Routing unavailable {} batch Asset ID {} -> synthetic CDN URL",
            if is_v3 { "v3" } else { "v1/v2" },
            aid
        );
        return true;
    }

    // Refuse mixed singular+plural entries (fail closed, matches Fleasion).
    if has_singular && has_plural {
        return false;
    }

    // Pick trusted CDN host from the original location (never rewrite untrusted origins).
    let Some(cdn_host) = first_trusted_cdn_host else {
        return false;
    };

    let url_plain = build_synthetic_asset_url(cdn_host, aid, payload, generation, false);
    let url_ktx2 = build_synthetic_asset_url(cdn_host, aid, payload, generation, true);

    if has_plural {
        let Some(locs) = obj.get_mut("locations").and_then(|v| v.as_array_mut()) else {
            return false;
        };
        if locs.is_empty() || !locs.iter().all(|l| l.is_object()) {
            return false;
        }
        for loc in locs.iter_mut() {
            if let Some(lobj) = loc.as_object_mut() {
                if kind == AssetKind::Image {
                    let fmt_is_ktx2 = lobj
                        .get("assetFormat")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| s.eq_ignore_ascii_case("ktx2"));
                    let target = if fmt_is_ktx2 || use_ktx2 {
                        &url_ktx2
                    } else {
                        &url_plain
                    };
                    lobj.insert("location".to_string(), Value::String(target.clone()));
                } else {
                    lobj.insert("location".to_string(), Value::String(url_plain.clone()));
                }
            }
        }
        info!(
            "Rewrote {} batch locations for Asset ID {} -> https://{}{}",
            if is_v3 { "v3" } else { "v1/v2" },
            aid,
            cdn_host,
            SYNTHETIC_PATH_PREFIX
        );
        return true;
    }

    if has_singular {
        let target = if use_ktx2 { &url_ktx2 } else { &url_plain };
        obj.insert("location".to_string(), Value::String(target.clone()));
        info!(
            "Rewrote {} batch location for Asset ID {} -> https://{}{}",
            if is_v3 { "v3" } else { "v1/v2" },
            aid,
            cdn_host,
            SYNTHETIC_PATH_PREFIX
        );
        return true;
    }

    false
}

pub(crate) fn is_client_settings_request(host: &str, uri_str: &str) -> bool {
    let host_l = host.to_ascii_lowercase();
    let uri_l = uri_str.to_ascii_lowercase();
    (host_l.contains("clientsettingscdn.roblox.com")
        || host_l.contains("clientsettings.roblox.com"))
        && (uri_l.contains("pc-client-bootstrappers")
            || uri_l.contains("pcdesktopclient")
            || uri_l.contains("/v1/settings")
            || uri_l.contains("/v2/settings")
            || uri_l.contains("application/"))
}

pub(crate) fn inject_custom_fflags(
    json: &mut Value,
    flags: &HashMap<String, Value>,
    apply_custom: bool,
) -> bool {
    let target_obj = if let Some(app_settings) = json
        .get_mut("applicationSettings")
        .and_then(|v| v.as_object_mut())
    {
        app_settings
    } else if let Some(root_obj) = json.as_object_mut() {
        root_obj
    } else {
        return false;
    };

    if apply_custom {
        target_obj.insert(
            "DFIntSecondsBetweenDynamicVariableReloading".to_string(),
            Value::String("2".to_string()),
        );
        for (k, v) in flags {
            let str_val = match v {
                Value::String(s) => Value::String(s.clone()),
                Value::Bool(b) => Value::String(if *b { "True" } else { "False" }.to_string()),
                Value::Number(n) => Value::String(n.to_string()),
                _ => v.clone(),
            };
            target_obj.insert(k.clone(), str_val);
        }
    }
    true
}

fn header_accepts_gzip(headers: &hyper::HeaderMap) -> bool {
    headers
        .get_all("accept-encoding")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|s| s.to_ascii_lowercase().contains("gzip"))
}

fn is_gzip_encoding(encoding: Option<&str>) -> bool {
    encoding.is_some_and(|e| e.to_ascii_lowercase().contains("gzip"))
}

fn is_roblox_host(host: &str) -> bool {
    let bare = host
        .trim()
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if bare.is_empty() {
        return false;
    }
    if bare != "roblox.com" && !bare.ends_with(".roblox.com") {
        return false;
    }
    bare.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !label.starts_with('-')
            && !label.ends_with('-')
    })
}

fn is_prewarm_request(method: &Method, uri_str: &str) -> bool {
    if method != Method::POST {
        return false;
    }
    request_path_only(uri_str)
        .trim_end_matches('/')
        .eq_ignore_ascii_case("/v3/assets/prewarm")
}

/// Filters `POST /v3/assets/prewarm` SSE streams (1:1 port of Fleasion `prewarm.py`).
/// Every non-matching byte is preserved verbatim; returns `None` if `body` is not a
/// prewarm stream or if zero assets were held back.
fn filter_prewarm_stream(
    body: &[u8],
    id_map: &HashMap<String, AssetPayload>,
) -> Option<(Vec<u8>, usize)> {
    if body.is_empty() || id_map.is_empty() {
        return None;
    }
    let text = std::str::from_utf8(body).ok()?;
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut place_id: Option<u64> = None;
    let mut asset_count = 0usize;
    let mut dropped = 0usize;
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        let mut sep_start = bytes.len();
        let mut sep_len = 0usize;
        let mut i = cursor;
        while i + 1 < bytes.len() {
            if i + 3 < bytes.len()
                && bytes[i] == b'\r'
                && bytes[i + 1] == b'\n'
                && bytes[i + 2] == b'\r'
                && bytes[i + 3] == b'\n'
            {
                sep_start = i;
                sep_len = 4;
                break;
            }
            if bytes[i] == b'\n' && bytes[i + 1] == b'\n' {
                sep_start = i;
                sep_len = 2;
                break;
            }
            i += 1;
        }

        let block = &text[cursor..sep_start];
        let sep = &text[sep_start..sep_start + sep_len];
        cursor = sep_start + sep_len;

        let mut event_name: Option<&str> = None;
        let mut data_lines: Vec<&str> = Vec::new();
        for raw_line in block.split('\n') {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if let Some(rest) = line.strip_prefix("event:") {
                event_name = Some(rest.strip_prefix(' ').unwrap_or(rest));
            } else if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
            }
        }

        let mut should_drop = false;
        if event_name == Some("bundle") && !data_lines.is_empty() {
            let data_joined = data_lines.join("\n");
            if let Ok(val) = serde_json::from_str::<Value>(&data_joined) {
                place_id = val
                    .get("target")
                    .and_then(|t| t.get("place"))
                    .and_then(|p| p.get("placeId"))
                    .and_then(extract_id_from_value)
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|&n| n > 0);
            }
        } else if event_name == Some("asset") && !data_lines.is_empty() {
            let data_joined = data_lines.join("\n");
            if let Ok(val) = serde_json::from_str::<Value>(&data_joined) {
                let aid = val
                    .get("assetId")
                    .and_then(extract_id_from_value)
                    .or_else(|| {
                        val.get("asset")
                            .and_then(|a| a.get("assetId"))
                            .and_then(extract_id_from_value)
                    });
                if let Some(id_str) = aid.filter(|s| s.parse::<u64>().is_ok_and(|n| n > 0)) {
                    asset_count += 1;
                    if id_map.contains_key(&id_str) {
                        should_drop = true;
                    }
                }
            }
        }

        if should_drop {
            dropped += 1;
        } else {
            out.push_str(block);
            out.push_str(sep);
        }
    }

    if (place_id.is_none() && asset_count == 0) || dropped == 0 {
        None
    } else {
        Some((out.into_bytes(), dropped))
    }
}

struct ChannelBody {
    rx: tokio::sync::mpsc::Receiver<
        std::result::Result<hyper::body::Frame<Bytes>, std::io::Error>,
    >,
}

enum ProxyBody {
    Full(Full<Bytes>),
    Stream(ChannelBody),
}

impl hyper::body::Body for ProxyBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<
        Option<std::result::Result<hyper::body::Frame<Self::Data>, Self::Error>>,
    > {
        match self.get_mut() {
            ProxyBody::Full(inner) => std::pin::Pin::new(inner)
                .poll_frame(cx)
                .map(|opt| opt.map(|res| res.map_err(|never| match never {}))),
            ProxyBody::Stream(inner) => inner.rx.poll_recv(cx),
        }
    }

    fn is_end_stream(&self) -> bool {
        match self {
            ProxyBody::Full(inner) => inner.is_end_stream(),
            ProxyBody::Stream(_) => false,
        }
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        match self {
            ProxyBody::Full(inner) => inner.size_hint(),
            ProxyBody::Stream(_) => hyper::body::SizeHint::default(),
        }
    }
}

fn into_proxy_response(resp: Response<Full<Bytes>>) -> Response<ProxyBody> {
    resp.map(ProxyBody::Full)
}

async fn handle_request(
    req: Request<hyper::body::Incoming>,
    state: Arc<ProxyState>,
) -> Result<Response<ProxyBody>, hyper::Error> {
    if req.headers().contains_key("x-flint-proxy-hop") {
        warn!("Blocked recursive local proxy loop for {}", req.uri());
        return Ok(into_proxy_response(
            Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(Full::new(Bytes::from_static(b"Proxy loop detected")))
                .unwrap(),
        ));
    }

    let method = req.method().clone();
    let uri_str = req.uri().to_string();
    let req_headers = req.headers().clone();
    let host = req_headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("assetdelivery.roblox.com")
        .to_string();
    let req_encoding = req_headers
        .get("content-encoding")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    // RFC 9110: ignore Range when If-Range is present and serve full 200 payload.
    let range_header = if req_headers.contains_key("if-range") {
        None
    } else {
        req_headers
            .get("range")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
    };
    let accept_header = req_headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let host_clean = bare_hostname(&host);
    let is_get_or_head = method == Method::GET || method == Method::HEAD;
    let is_head = method == Method::HEAD;
    let req_path = request_path_only(&uri_str);
    let route_gen = state.current_route_generation();

    // 1. Proxy-owned synthetic CDN URLs on trusted CDN hosts (1:1 Fleasion `cdn.py`).
    if is_synthetic_cdn_request(&host_clean, req_path) {
        if !is_get_or_head {
            return Ok(into_proxy_response(
                Response::builder()
                    .status(StatusCode::METHOD_NOT_ALLOWED)
                    .header("Content-Length", "0")
                    .body(Full::new(Bytes::new()))
                    .unwrap(),
            ));
        }
        if let Some((asset_id, _slot, _type_id)) = parse_synthetic_cdn_path(req_path) {
            let maybe_payload = {
                let guard = state.id_map.read().await;
                guard.get(&asset_id).cloned()
            };
            if let Some(payload) = maybe_payload {
                return Ok(into_proxy_response(serve_override_payload(
                    &asset_id,
                    payload,
                    wants_ktx2(&uri_str),
                    is_head,
                    range_header.as_deref(),
                )));
            }
        }
        // Stale or malformed synthetic URL MUST never leak to Roblox's real CDN.
        return Ok(into_proxy_response(
            Response::builder()
                .status(StatusCode::GONE)
                .header("Content-Length", "0")
                .body(Full::new(Bytes::new()))
                .unwrap(),
        ));
    }

    // 2. Direct asset requests on assetdelivery.roblox.com + legacy /rivals-override/<id> (GET/HEAD only).
    if is_get_or_head {
        if let Some(asset_id) = legacy_override_asset_id(&uri_str) {
            let maybe_payload = {
                let guard = state.id_map.read().await;
                guard.get(&asset_id).cloned()
            };
            if let Some(payload) = maybe_payload {
                return Ok(into_proxy_response(serve_override_payload(
                    &asset_id,
                    payload,
                    wants_ktx2(&uri_str),
                    is_head,
                    range_header.as_deref(),
                )));
            }
            return Ok(into_proxy_response(
                Response::builder()
                    .status(StatusCode::GONE)
                    .header("Content-Length", "0")
                    .body(Full::new(Bytes::new()))
                    .unwrap(),
            ));
        }
        if host_clean == ASSET_DELIVERY_HOST && is_direct_asset_path(&uri_str) {
            if let Some(asset_id) = direct_asset_id(&uri_str) {
                let maybe_payload = {
                    let guard = state.id_map.read().await;
                    guard.get(&asset_id).cloned()
                };
                if let Some(payload) = maybe_payload {
                    if is_json_asset_locator_request(&uri_str, accept_header.as_deref()) {
                        return Ok(into_proxy_response(serve_json_locator(
                            &asset_id,
                            &payload,
                            route_gen,
                            wants_ktx2(&uri_str),
                            is_head,
                        )));
                    }
                    return Ok(into_proxy_response(serve_override_payload(
                        &asset_id,
                        payload,
                        wants_ktx2(&uri_str),
                        is_head,
                        range_header.as_deref(),
                    )));
                }
            }
        }
    }

    let body_bytes = match req.into_body().collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(err) => {
            warn!("Failed reading client request body for {}: {}", uri_str, err);
            return Ok(into_proxy_response(
                Response::builder()
                    .status(StatusCode::BAD_REQUEST)
                    .body(Full::new(Bytes::from_static(b"Incomplete request body")))
                    .unwrap(),
            ));
        }
    };

    let ff_state = state.custom_fflags.read().await.clone();
    let has_id_overrides = !state.id_map.read().await.is_empty();
    let is_settings_req = is_client_settings_request(&host_clean, &uri_str);
    let patch_fflags = is_settings_req && ff_state.enabled;
    let is_batch = host_clean == ASSET_DELIVERY_HOST
        && method == Method::POST
        && is_asset_batch_path(&uri_str);
    let is_batch_v3 = is_batch && is_v3_batch_path(&uri_str);
    let is_prewarm_filter =
        host_clean == ASSET_DELIVERY_HOST && is_prewarm_request(&method, &uri_str) && has_id_overrides;

    let mut batch_matches: HashMap<String, (String, bool, AssetKind)> = HashMap::new();
    let mut batch_by_idx: HashMap<usize, (String, bool, AssetKind)> = HashMap::new();
    let mut batch_total_count = 0usize;
    let mut batch_req_valid = false;
    if is_batch && !body_bytes.is_empty() && has_id_overrides {
        let enc_supported = is_decodable_encoding(req_encoding.as_deref());
        if enc_supported {
            let decoded_req = decompress_body(&body_bytes, req_encoding.as_deref());
            let decompressed_ok = !is_compressed_encoding(req_encoding.as_deref())
                || decoded_req.as_slice() != body_bytes.as_ref();
            if decompressed_ok {
                if let Ok(json_req) = serde_json::from_slice::<Value>(&decoded_req) {
                    let guard = state.id_map.read().await;
                    if let Some((m, idx_map, total)) =
                        inspect_batch_requests(&json_req, &guard, is_batch_v3)
                    {
                        batch_matches = m;
                        batch_by_idx = idx_map;
                        batch_total_count = total;
                        batch_req_valid = true;
                    }
                }
            }
        }
    }

    let has_batch_matches =
        is_batch && batch_req_valid && (!batch_matches.is_empty() || !batch_by_idx.is_empty());
    if has_batch_matches {
        info!(
            "Intercepted {} batch ({} matched of {} requested)",
            if is_batch_v3 { "v3" } else { "v1/v2" },
            batch_by_idx.len().max(batch_matches.len()),
            batch_total_count
        );
    }
    // Only override Accept-Encoding when we actually need to parse/rewrite a JSON body.
    // Non-matching batches, CDN downloads, and SSE prewarm streams keep client headers untouched.
    let force_json_encoding = patch_fflags || has_batch_matches;
    let client_accepts_gzip = header_accepts_gzip(&req_headers);

    let allow_roblox_auth = is_roblox_host(&host_clean);

    let mut fwd_headers = reqwest::header::HeaderMap::new();
    for (name, value) in &req_headers {
        let lower = name.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host"
                | "content-length"
                | "connection"
                | "keep-alive"
                | "proxy-connection"
                | "proxy-authorization"
                | "transfer-encoding"
                | "te"
                | "trailer"
                | "upgrade"
                | "expect"
        ) {
            continue;
        }
        // Only send Roblox cookies/auth headers to exact roblox.com / *.roblox.com hosts.
        if !allow_roblox_auth && (lower == "cookie" || lower == "authorization") {
            continue;
        }
        if force_json_encoding && lower == "accept-encoding" {
            continue;
        }
        if patch_fflags && (lower == "if-none-match" || lower == "if-modified-since") {
            continue;
        }
        if let (Ok(rname), Ok(rval)) = (
            reqwest::header::HeaderName::from_bytes(name.as_str().as_bytes()),
            reqwest::header::HeaderValue::from_bytes(value.as_bytes()),
        ) {
            fwd_headers.append(rname, rval);
        }
    }

    let client = state.ensure_doh_upstream().await;
    let seen_doh_gen = state.current_doh_generation();
    if PROXY_UPSTREAM_HOSTS.contains(&host_clean.as_str())
        && !state.is_host_pinned(&host_clean).await
    {
        warn!("No real upstream IP resolved for redirected host {}", host_clean);
        if is_batch
            && batch_req_valid
            && batch_total_count > 0
            && batch_matches.len() == batch_total_count
        {
            let id_guard = state.id_map.read().await;
            if let Some(json_bytes) =
                synthesize_batch_response(&batch_matches, &id_guard, route_gen, is_batch_v3)
            {
                return Ok(into_proxy_response(
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("Content-Type", "application/json")
                        .header("Content-Length", json_bytes.len().to_string())
                        .header("Cache-Control", "no-store")
                        .body(Full::new(Bytes::from(json_bytes)))
                        .unwrap(),
                ));
            }
        }
        return Ok(into_proxy_response(
            Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(Full::new(Bytes::from_static(b"Upstream DNS unavailable")))
                .unwrap(),
        ));
    }

    let upstream_url = if uri_str.starts_with("https://") || uri_str.starts_with("http://") {
        uri_str.clone()
    } else {
        format!("https://{}{}", host_clean, uri_str)
    };
    let reqwest_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);

    let full_batch_override = is_batch
        && batch_req_valid
        && batch_total_count > 0
        && batch_matches.len() == batch_total_count;
    let can_retry =
        method == Method::GET || method == Method::HEAD || method == Method::OPTIONS || is_batch;

    let send_upstream = |c: reqwest::Client| {
        let mut req_headers_out = fwd_headers.clone();
        req_headers_out.insert(
            reqwest::header::HeaderName::from_static("x-flint-proxy-hop"),
            reqwest::header::HeaderValue::from_static("1"),
        );
        if force_json_encoding {
            req_headers_out.insert(
                reqwest::header::ACCEPT_ENCODING,
                reqwest::header::HeaderValue::from_static("gzip"),
            );
        }
        let mut b = c
            .request(reqwest_method.clone(), &upstream_url)
            .headers(req_headers_out);
        if !body_bytes.is_empty() {
            b = b.body(body_bytes.to_vec());
        }
        b.send()
    };

    let mut upstream_res = send_upstream(client.clone()).await;
    if let Err(ref err) = upstream_res {
        if can_retry && PROXY_UPSTREAM_HOSTS.contains(&host_clean.as_str()) {
            let retry_client = if err.is_connect() {
                let _ = state.refresh_doh_after_connect_error(seen_doh_gen).await;
                state.upstream.read().await.clone()
            } else {
                client.clone()
            };
            if state.is_host_pinned(&host_clean).await {
                upstream_res = send_upstream(retry_client).await;
            }
        }
    }

    match upstream_res {
        Ok(mut resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
            let resp_headers = resp.headers().clone();
            let resp_encoding = resp_headers
                .get("content-encoding")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            let no_body_status = status == StatusCode::NO_CONTENT
                || status == StatusCode::NOT_MODIFIED
                || status.is_informational();
            // Never buffer /v3/assets/prewarm SSE streams until EOF — stalling or timing out
            // prewarm blocks Roblox asset loading and turns streams into 502 Bad Gateway.
            let must_buffer = status.is_success() && (patch_fflags || has_batch_matches);

            // Fast zero-buffering streaming passthrough for untouched CDN downloads (animations,
            // sounds, meshes, textures) and non-matching API calls (matches Fleasion streaming relay).
            if !must_buffer {
                let mut out = Response::builder().status(status);
                for (name, val) in &resp_headers {
                    let lower = name.as_str().to_ascii_lowercase();
                    if matches!(
                        lower.as_str(),
                        "transfer-encoding"
                            | "connection"
                            | "keep-alive"
                            | "proxy-connection"
                            | "proxy-authenticate"
                            | "proxy-authorization"
                            | "te"
                            | "trailer"
                            | "upgrade"
                            | "alt-svc"
                    ) {
                        continue;
                    }
                    if no_body_status && (lower == "content-length" || lower == "content-encoding") {
                        continue;
                    }
                    if let (Ok(hname), Ok(hval)) = (
                        hyper::header::HeaderName::from_bytes(name.as_str().as_bytes()),
                        hyper::header::HeaderValue::from_bytes(val.as_bytes()),
                    ) {
                        out = out.header(hname, hval);
                    }
                }
                if no_body_status || is_head {
                    return Ok(out.body(ProxyBody::Full(Full::new(Bytes::new()))).unwrap());
                }
                let (tx, rx) = tokio::sync::mpsc::channel(16);
                let log_url = upstream_url.clone();
                tokio::spawn(async move {
                    loop {
                        match resp.chunk().await {
                            Ok(Some(chunk)) => {
                                if tx.send(Ok(hyper::body::Frame::data(chunk))).await.is_err() {
                                    break;
                                }
                            }
                            Ok(None) => break,
                            Err(err) => {
                                warn!("Upstream stream error for {}: {}", log_url, err);
                                let _ = tx
                                    .send(Err(std::io::Error::new(
                                        std::io::ErrorKind::Other,
                                        err.to_string(),
                                    )))
                                    .await;
                                break;
                            }
                        }
                    }
                });
                return Ok(out.body(ProxyBody::Stream(ChannelBody { rx })).unwrap());
            }

            let mut resp_bytes = match resp.bytes().await {
                Ok(b) => b,
                Err(err) => {
                    warn!("Upstream body read failed for {}: {}", upstream_url, err);
                    if full_batch_override {
                        let id_guard = state.id_map.read().await;
                        if let Some(json_bytes) = synthesize_batch_response(
                            &batch_matches,
                            &id_guard,
                            route_gen,
                            is_batch_v3,
                        ) {
                            return Ok(into_proxy_response(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header("Content-Type", "application/json")
                                    .header("Content-Length", json_bytes.len().to_string())
                                    .header("Cache-Control", "no-store")
                                    .body(Full::new(Bytes::from(json_bytes)))
                                    .unwrap(),
                            ));
                        }
                    }
                    return Ok(into_proxy_response(
                        Response::builder()
                            .status(StatusCode::BAD_GATEWAY)
                            .body(Full::new(Bytes::from_static(b"Upstream body read failed")))
                            .unwrap(),
                    ));
                }
            };
            let mut rewrote_json = false;
            let mut rewrote_prewarm = false;
            let mut decoded_passthrough = false;

            if patch_fflags && status.is_success() {
                let decoded_resp = decompress_body(&resp_bytes, resp_encoding.as_deref());
                if let Ok(mut val) = serde_json::from_slice::<Value>(&decoded_resp) {
                    if inject_custom_fflags(&mut val, &ff_state.flags, ff_state.enabled) {
                        if let Ok(patched_json) = serde_json::to_vec(&val) {
                            resp_bytes = Bytes::from(patched_json);
                            rewrote_json = true;
                        }
                    }
                }
            } else if has_batch_matches && status.is_success() {
                let decoded_resp = decompress_body(&resp_bytes, resp_encoding.as_deref());
                if let Ok(mut val) = serde_json::from_slice::<Value>(&decoded_resp) {
                    let id_guard = state.id_map.read().await;
                    let mut process_entries = |arr: &mut Vec<Value>| {
                        let same_len = batch_total_count > 0 && arr.len() == batch_total_count;
                        for (idx, entry) in arr.iter_mut().enumerate() {
                            let req_id_opt = batch_request_key_from_value(entry);
                            let entry_aid = extract_item_asset_id(entry);
                            if let Some((aid, is_ktx2, _kind)) = req_id_opt
                                .as_deref()
                                .and_then(|rid| batch_matches.get(rid))
                                .filter(|(aid, _, _)| {
                                    entry_aid.as_deref().map_or(true, |ea| ea == aid.as_str())
                                })
                            {
                                if let Some(payload) = id_guard.get(aid) {
                                    if rewrite_batch_entry(
                                        entry,
                                        aid,
                                        *is_ktx2,
                                        payload,
                                        route_gen,
                                        is_batch_v3,
                                    ) {
                                        rewrote_json = true;
                                    }
                                }
                            } else if let Some(ref aid) = entry_aid {
                                if let Some(payload) = id_guard.get(aid) {
                                    let default_ktx2 = batch_by_idx
                                        .get(&idx)
                                        .filter(|(baid, _, _)| baid.as_str() == aid.as_str())
                                        .map(|(_, ktx2, _)| *ktx2)
                                        .unwrap_or(false);
                                    if rewrite_batch_entry(
                                        entry,
                                        aid,
                                        default_ktx2,
                                        payload,
                                        route_gen,
                                        is_batch_v3,
                                    ) {
                                        rewrote_json = true;
                                    }
                                }
                            } else if same_len && entry_aid.is_none() && req_id_opt.is_none() {
                                if let Some((aid, is_ktx2, _kind)) = batch_by_idx.get(&idx) {
                                    if let Some(payload) = id_guard.get(aid) {
                                        if rewrite_batch_entry(
                                            entry,
                                            aid,
                                            *is_ktx2,
                                            payload,
                                            route_gen,
                                            is_batch_v3,
                                        ) {
                                            rewrote_json = true;
                                        }
                                    }
                                }
                            }
                        }
                    };
                    if is_batch_v3 {
                        if let Some(arr) = val.get_mut("assets").and_then(|v| v.as_array_mut()) {
                            process_entries(arr);
                        }
                    } else if let Some(arr) = val.as_array_mut() {
                        process_entries(arr);
                    }
                    drop(id_guard);
                    if rewrote_json {
                        if let Ok(patched_json) = serde_json::to_vec(&val) {
                            resp_bytes = Bytes::from(patched_json);
                        }
                    }
                }
            } else if is_prewarm_filter && status.is_success() {
                let decoded_resp = decompress_body(&resp_bytes, resp_encoding.as_deref());
                let id_guard = state.id_map.read().await;
                if let Some((filtered, dropped)) = filter_prewarm_stream(&decoded_resp, &id_guard) {
                    info!(
                        "Filtered {} overridden asset(s) from /v3/assets/prewarm SSE stream",
                        dropped
                    );
                    resp_bytes = Bytes::from(filtered);
                    rewrote_prewarm = true;
                }
            }

            let rewrote_body = rewrote_json || rewrote_prewarm;

            // If we forced gzip upstream for a request whose client didn't advertise gzip and
            // we didn't end up rewriting the response body, decompress so Roblox receives plain bytes.
            if !rewrote_body
                && force_json_encoding
                && !client_accepts_gzip
                && is_gzip_encoding(resp_encoding.as_deref())
            {
                resp_bytes = Bytes::from(decompress_body(&resp_bytes, resp_encoding.as_deref()));
                decoded_passthrough = true;
            }

            // Preserve the exact upstream HTTP status code (never turn 4xx/5xx into 200 OK).
            let out_status = status;
            let no_body_status = out_status == StatusCode::NO_CONTENT
                || out_status == StatusCode::NOT_MODIFIED
                || out_status.is_informational();
            let mut out = Response::builder().status(out_status);
            let mut has_content_type = false;
            for (name, val) in &resp_headers {
                let lower = name.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "transfer-encoding"
                        | "connection"
                        | "keep-alive"
                        | "proxy-connection"
                        | "proxy-authenticate"
                        | "proxy-authorization"
                        | "te"
                        | "trailer"
                        | "upgrade"
                        | "alt-svc"
                ) {
                    continue;
                }
                if no_body_status && (lower == "content-length" || lower == "content-encoding") {
                    continue;
                }
                if decoded_passthrough && (lower == "content-encoding" || lower == "content-length")
                {
                    continue;
                }
                // Mirrors Fleasion `_STALE_AFTER_RESPONSE_EDIT`: any rewritten body invalidates
                // its framing, encoding, content-md5, etag, and ed25519 signature.
                if rewrote_body
                    && matches!(
                        lower.as_str(),
                        "content-encoding"
                            | "content-length"
                            | "content-md5"
                            | "etag"
                            | "x-signature-ed25519"
                            | "cache-control"
                    )
                {
                    continue;
                }
                if rewrote_json && lower == "content-type" {
                    continue;
                }
                if lower == "content-type" {
                    has_content_type = true;
                }
                if let (Ok(hname), Ok(hval)) = (
                    hyper::header::HeaderName::from_bytes(name.as_str().as_bytes()),
                    hyper::header::HeaderValue::from_bytes(val.as_bytes()),
                ) {
                    out = out.header(hname, hval);
                }
            }
            if decoded_passthrough && !no_body_status {
                out = out.header("Content-Length", resp_bytes.len().to_string());
            }
            if rewrote_json {
                out = out
                    .header("Content-Type", "application/json")
                    .header("Content-Length", resp_bytes.len().to_string())
                    .header("Cache-Control", "no-store");
            } else if rewrote_prewarm {
                if !has_content_type {
                    out = out.header("Content-Type", "text/event-stream");
                }
                out = out
                    .header("Content-Length", resp_bytes.len().to_string())
                    .header("Cache-Control", "no-store");
            }
            Ok(into_proxy_response(out.body(Full::new(resp_bytes)).unwrap()))
        }
        Err(err) => {
            if full_batch_override {
                let id_guard = state.id_map.read().await;
                if let Some(json_bytes) =
                    synthesize_batch_response(&batch_matches, &id_guard, route_gen, is_batch_v3)
                {
                    return Ok(into_proxy_response(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", "application/json")
                            .header("Content-Length", json_bytes.len().to_string())
                            .header("Cache-Control", "no-store")
                            .body(Full::new(Bytes::from(json_bytes)))
                            .unwrap(),
                    ));
                }
            }
            warn!("Upstream passthrough failed for {}: {}", upstream_url, err);
            Ok(into_proxy_response(
                Response::builder()
                    .status(StatusCode::BAD_GATEWAY)
                    .body(Full::new(Bytes::from_static(b"Upstream error")))
                    .unwrap(),
            ))
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProxyBindInfo {
    pub port: u16,
    pub bind_ip: String,
}

#[cfg(target_os = "windows")]
fn describe_port_443_blocker() -> Option<String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let out = Command::new("netstat")
        .args(["-ano", "-p", "tcp"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut blocker_pid: Option<String> = None;
    for line in stdout.lines() {
        let trimmed = line.trim();
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() >= 5
            && cols[0].eq_ignore_ascii_case("TCP")
            && cols[1].ends_with(":443")
            && (cols[2] == "0.0.0.0:0"
                || cols[2] == "[::]:0"
                || cols[2] == "*:*"
                || cols[3].eq_ignore_ascii_case("LISTENING"))
            && cols[4] != "0"
        {
            blocker_pid = Some(cols[4].to_string());
            break;
        }
    }
    let pid = blocker_pid?;
    if pid == "4" {
        return Some("Windows System / HTTP.sys (PID 4) or IIS/SSRS is holding TCP port 443".to_string());
    }
    if pid == std::process::id().to_string() {
        return None;
    }
    let filter = format!("PID eq {}", pid);
    if let Ok(tl) = Command::new("tasklist")
        .args(["/FI", &filter, "/FO", "CSV", "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        let tl_str = String::from_utf8_lossy(&tl.stdout);
        if let Some(first_line) = tl_str.lines().next() {
            let trimmed = first_line.trim();
            if trimmed.starts_with('"') {
                if let Some(end_q) = trimmed[1..].find('"') {
                    let proc_name = &trimmed[1..1 + end_q];
                    return Some(format!("{} (PID {}) is already using TCP port 443", proc_name, pid));
                }
            }
        }
    }
    Some(format!("Process PID {} is already using TCP port 443", pid))
}

#[cfg(not(target_os = "windows"))]
fn describe_port_443_blocker() -> Option<String> {
    None
}

pub async fn bind_and_run_proxy(
    acceptor: TlsAcceptor,
    state: Arc<ProxyState>,
) -> std::result::Result<ProxyBindInfo, String> {
    let mut bound: Option<(TcpListener, String)> = None;
    let mut last_err = String::new();

    for octet in 1u8..=15u8 {
        let addr = SocketAddr::from(([127, 0, 0, octet], 443));
        match TcpListener::bind(addr).await {
            Ok(listener) => {
                bound = Some((listener, format!("127.0.0.{}", octet)));
                break;
            }
            Err(err) => {
                if octet == 1 {
                    last_err = err.to_string();
                }
            }
        }
    }

    let Some((listener, bind_ip)) = bound else {
        let blocker = describe_port_443_blocker();
        let detail = match blocker {
            Some(proc_info) => format!("{} ({})", proc_info, last_err),
            None => format!("Could not bind port 443 on 127.0.0.1-15: {}", last_err),
        };
        warn!(
            "Port 443 unavailable for HTTPS asset proxy (direct cache engine remains active): {}",
            detail
        );
        return Err(detail);
    };

    // Warm up Cloudflare/Google DoH DNS resolution in background so port 443 opens instantaneously.
    let doh_state = state.clone();
    tokio::spawn(async move {
        let _ = doh_state.ensure_doh_upstream().await;
    });

    info!("Flint HTTPS proxy active on https://{}:443", bind_ip);
    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let acceptor = acceptor.clone();
                    let state = state.clone();
                    tokio::spawn(async move {
                        match acceptor.accept(stream).await {
                            Ok(tls_stream) => {
                                let io = TokioIo::new(tls_stream);
                                let svc = service_fn(move |req| handle_request(req, state.clone()));
                                if let Err(err) =
                                    http1::Builder::new().serve_connection(io, svc).await
                                {
                                    if !err.is_incomplete_message() {
                                        warn!("Proxy HTTP/1 connection error: {}", err);
                                    }
                                }
                            }
                            Err(err) => {
                                warn!("Proxy TLS handshake failed: {}", err);
                            }
                        }
                    });
                }
                Err(err) => {
                    warn!("Proxy TCP accept failed: {}", err);
                }
            }
        }
    });

    Ok(ProxyBindInfo { port: 443, bind_ip })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doh_refresh_backoff_never_locks_out_unpinned_for_30s() {
        assert!(should_attempt_doh_refresh(false, false, 0, 1_000));
        assert!(!should_attempt_doh_refresh(false, false, 1_000, 2_500));
        assert!(should_attempt_doh_refresh(false, false, 1_000, 3_000));
        assert!(!should_attempt_doh_refresh(true, false, 1_000, 999_999));
        assert!(!should_attempt_doh_refresh(true, true, 10_000, 20_000));
        assert!(should_attempt_doh_refresh(true, true, 10_000, 25_000));
    }

    #[test]
    fn extract_asset_id_ignores_api_subpaths() {
        assert_eq!(
            extract_asset_id("/v1/assets/12307734932/versions"),
            None
        );
        assert_eq!(
            extract_asset_id("/v1/asset/?id=7658055825&version=1"),
            Some("7658055825".to_string())
        );
        assert_eq!(
            extract_asset_id("/v1/assetid/13110130082"),
            Some("13110130082".to_string())
        );
        assert_eq!(
            extract_asset_id("/rivals-override/7658055825?ktx2=1"),
            Some("7658055825".to_string())
        );
    }

    #[test]
    fn header_accepts_gzip_detects_encoding_accurately() {
        let mut h = hyper::HeaderMap::new();
        assert!(!header_accepts_gzip(&h));
        h.insert("accept-encoding", hyper::header::HeaderValue::from_static("zstd, br"));
        assert!(!header_accepts_gzip(&h));
        h.append("accept-encoding", hyper::header::HeaderValue::from_static("gzip"));
        assert!(header_accepts_gzip(&h));
    }

    #[test]
    fn v3_batch_inspect_rewrite_and_synthesize_match_roblox_schema() {
        let mut id_map = HashMap::new();
        id_map.insert("12307734932".to_string(), AssetPayload::StripMesh);
        let req_json = serde_json::json!({
            "assets": [
                {
                    "requestId": "0",
                    "asset": { "assetId": 12307734932u64 },
                    "version": { "stable": {} }
                },
                {
                    "requestId": "1",
                    "asset": { "assetId": 99999999999u64 },
                    "version": { "stable": {} }
                }
            ]
        });
        let (matches, by_idx, total) = inspect_batch_requests(&req_json, &id_map, true).unwrap();
        assert_eq!(total, 2);
        assert_eq!(matches.len(), 1);
        assert_eq!(by_idx.len(), 1);

        // Duplicate requestId MUST fail closed (return None).
        let dup_req = serde_json::json!({
            "assets": [
                { "requestId": "0", "asset": { "assetId": 12307734932u64 } },
                { "requestId": "0", "asset": { "assetId": 99999999999u64 } }
            ]
        });
        assert!(inspect_batch_requests(&dup_req, &id_map, true).is_none());

        let mut resp_entry = serde_json::json!({
            "requestId": "0",
            "assetId": 12307734932u64,
            "assetTypeId": 4,
            "versionNumber": 1,
            "location": "https://fts.rbxcdn.com/v2/sc6/46e6a02493d027a62cc5e9b8b387fe34"
        });
        assert!(rewrite_batch_entry(
            &mut resp_entry,
            "12307734932",
            false,
            &AssetPayload::StripMesh,
            1,
            true
        ));
        let rewritten_loc = resp_entry.get("location").and_then(|v| v.as_str()).unwrap();
        assert!(rewritten_loc.starts_with("https://fts.rbxcdn.com/__flint__/asset/"));
        assert!(rewritten_loc.ends_with("/12307734932/-/4"));
        assert!(resp_entry.get("locations").is_none());
        assert_eq!(resp_entry.get("versionNumber").and_then(|v| v.as_u64()), Some(1));

        // Unavailable / moderated asset error entry gets routed to synthetic CDN URL.
        let mut err_entry = serde_json::json!({
            "requestId": "0",
            "errors": [{ "code": 403, "message": "User is not authorized to access Asset." }]
        });
        assert!(rewrite_batch_entry(
            &mut err_entry,
            "12307734932",
            false,
            &AssetPayload::StripMesh,
            1,
            true
        ));
        assert!(err_entry.get("errors").is_none());
        assert!(err_entry
            .get("location")
            .and_then(|v| v.as_str())
            .is_some_and(|u| u.starts_with("https://fts.rbxcdn.com/__flint__/asset/")));

        // Untrusted origin MUST NOT be rewritten.
        let mut evil_entry = serde_json::json!({
            "requestId": "0",
            "location": "https://evil.example.com/asset"
        });
        assert!(!rewrite_batch_entry(
            &mut evil_entry,
            "12307734932",
            false,
            &AssetPayload::StripMesh,
            1,
            true
        ));

        let synth = synthesize_batch_response(&matches, &id_map, 1, true).unwrap();
        let parsed: Value = serde_json::from_slice(&synth).unwrap();
        let assets = parsed.get("assets").and_then(|v| v.as_array()).unwrap();
        assert_eq!(assets.len(), 1);
        assert_eq!(assets[0].get("assetId").and_then(|v| v.as_u64()), Some(12307734932));
        assert_eq!(assets[0].get("assetTypeId").and_then(|v| v.as_u64()), Some(4));
        assert_eq!(assets[0].get("versionNumber").and_then(|v| v.as_u64()), Some(1));
    }

    #[test]
    fn fleasion_delivery_paths_and_synthetic_cdn_helpers_match_spec() {
        assert!(is_asset_batch_path("/v1/assets/batch"));
        assert!(is_asset_batch_path("/v2/assets/batch/"));
        assert!(is_asset_batch_path("https://assetdelivery.roblox.com/v3/assets/batch?x=1"));
        assert!(!is_asset_batch_path("/v1/assets/batch/extra"));

        assert!(is_direct_asset_path("/v1/asset?id=123"));
        assert!(is_direct_asset_path("/v2/asset/?id=123"));
        assert!(is_direct_asset_path("/v1/assetId/12345"));
        assert!(!is_direct_asset_path("/v1/asset/12345/versions"));
        assert_eq!(direct_asset_id("/v1/asset?id=12345"), Some("12345".to_string()));
        assert_eq!(direct_asset_id("/v1/asset?id=1&id=2"), None);
        assert_eq!(direct_asset_id("/v1/assetId/12345?id=99"), None);
        assert_eq!(direct_asset_id("/v1/assetId/12345"), Some("12345".to_string()));

        assert!(!is_json_asset_locator_request(
            "https://fts.rbxcdn.com/__flint__/asset/abc/123/-/3",
            Some("application/json")
        ));
        assert!(!is_json_asset_locator_request(
            "https://assetdelivery.roblox.com/rivals-override/123",
            Some("application/json")
        ));

        let p = synthetic_cdn_path("7658055825", Some("2"), Some(1), Some(&AssetPayload::StripAudio), 7);
        assert_eq!(
            parse_synthetic_cdn_path(&p),
            Some(("7658055825".to_string(), Some("2".to_string()), Some(1)))
        );
        assert!(is_synthetic_cdn_request("fts.rbxcdn.com", &p));
        assert!(is_synthetic_cdn_request("contentdelivery.roblox.com:443", &p));
        assert!(!is_synthetic_cdn_request("assetdelivery.roblox.com", &p));
        assert_eq!(trusted_cdn_host("https://fts.rbxcdn.com/v2/sc0/abc"), Some("fts.rbxcdn.com"));
        assert_eq!(trusted_cdn_host("http://fts.rbxcdn.com/v2/sc0/abc"), None);
        assert_eq!(trusted_cdn_host("https://user@fts.rbxcdn.com/x"), None);
        assert_eq!(trusted_cdn_host("https://evil.com/x"), None);
    }

    #[test]
    fn public_ip_filter_and_dns_udp_parser_reject_bogons_and_parse_a_records() {
        assert!(!is_routable_public_ip("127.0.0.1".parse().unwrap()));
        assert!(!is_routable_public_ip("10.0.0.5".parse().unwrap()));
        assert!(!is_routable_public_ip("192.168.1.1".parse().unwrap()));
        assert!(!is_routable_public_ip("100.64.0.1".parse().unwrap()));
        assert!(!is_routable_public_ip("100.96.1.2".parse().unwrap()));
        assert!(!is_routable_public_ip("169.254.1.1".parse().unwrap()));
        assert!(!is_routable_public_ip("fc00::1".parse().unwrap()));
        assert!(!is_routable_public_ip("fe80::1".parse().unwrap()));
        assert!(is_routable_public_ip("128.116.1.2".parse().unwrap()));
        assert!(is_routable_public_ip("1.1.1.1".parse().unwrap()));

        // Minimal DNS response for `a.b` -> A 128.116.5.6 with compressed name pointer.
        let pkt: [u8; 37] = [
            0x46, 0x49, 0x81, 0x80, // txid 'FI', flags
            0x00, 0x01, 0x00, 0x01, // qdcount=1, ancount=1
            0x00, 0x00, 0x00, 0x00, // nscount=0, arcount=0
            0x01, b'a', 0x01, b'b', 0x00, // qname a.b
            0x00, 0x01, 0x00, 0x01, // QTYPE=A, QCLASS=IN
            0xC0, 0x0C, // pointer to offset 12
            0x00, 0x01, 0x00, 0x01, // TYPE=A, CLASS=IN
            0x00, 0x00, 0x00, 0x3C, // TTL=60
            0x00, 0x04, // RDLENGTH=4
            128, 116, 5, 6,
        ];
        assert_eq!(
            parse_dns_udp_response(&pkt, 0x4649),
            vec!["128.116.5.6:443".parse::<SocketAddr>().unwrap()]
        );
        assert!(parse_dns_udp_response(&pkt, 0x1234).is_empty());
    }

    #[test]
    fn build_payload_response_returns_416_for_unsatisfiable_range() {
        let data = b"abcdef";
        let resp_ok = build_payload_response(data, "application/octet-stream", "1", None, false, Some("bytes=1-3"));
        assert_eq!(resp_ok.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            resp_ok.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some("bytes 1-3/6")
        );

        let resp_oob = build_payload_response(data, "application/octet-stream", "1", None, false, Some("bytes=99-120"));
        assert_eq!(resp_oob.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            resp_oob.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some("bytes */6")
        );

        let resp_mixed_case = build_payload_response(data, "application/octet-stream", "1", None, false, Some("Bytes=1-3"));
        assert_eq!(resp_mixed_case.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            resp_mixed_case.headers().get("content-range").and_then(|v| v.to_str().ok()),
            Some("bytes 1-3/6")
        );
    }

    #[test]
    fn is_roblox_host_enforces_exact_whole_hostname_scope() {
        assert!(is_roblox_host("roblox.com"));
        assert!(is_roblox_host("ASSETDELIVERY.ROBLOX.COM:443"));
        assert!(is_roblox_host("clientsettingscdn.roblox.com."));
        assert!(!is_roblox_host("roblox.com.evil.com"));
        assert!(!is_roblox_host("notroblox.com"));
        assert!(!is_roblox_host("fts.rbxcdn.com"));
        assert!(!is_roblox_host(""));
        assert!(!is_roblox_host("-bad.roblox.com"));
    }

    #[test]
    fn filter_prewarm_stream_drops_only_overridden_assets_and_preserves_sse_framing() {
        let mut id_map = HashMap::new();
        id_map.insert("12307734932".to_string(), AssetPayload::StripMesh);

        assert!(is_prewarm_request(&Method::POST, "/v3/assets/prewarm"));
        assert!(is_prewarm_request(
            &Method::POST,
            "https://assetdelivery.roblox.com/v3/assets/prewarm/?v=1"
        ));
        assert!(!is_prewarm_request(&Method::GET, "/v3/assets/prewarm"));
        assert!(!is_prewarm_request(&Method::POST, "/v3/assets/batch"));

        let stream = concat!(
            "event: bundle\r\ndata: {\"target\":{\"place\":{\"placeId\":17625359962}}}\r\n\r\n",
            "event: asset\r\ndata: {\"assetId\":12307734932,\"location\":\"https://fts.rbxcdn.com/x\"}\r\n\r\n",
            "event: asset\r\ndata: {\"assetId\":99999999999,\"location\":\"https://fts.rbxcdn.com/y\"}\r\n\r\n",
            "event: done\r\ndata: {}\r\n\r\n"
        );
        let (filtered, dropped) = filter_prewarm_stream(stream.as_bytes(), &id_map).unwrap();
        let out = String::from_utf8(filtered).unwrap();
        assert_eq!(dropped, 1);
        assert!(out.contains("event: bundle\r\n"));
        assert!(!out.contains("12307734932"));
        assert!(out.contains("99999999999"));
        assert!(out.contains("event: done\r\n"));
        assert!(filter_prewarm_stream(out.as_bytes(), &id_map).is_none());
        assert!(filter_prewarm_stream(b"not an sse stream", &id_map).is_none());
    }
}
