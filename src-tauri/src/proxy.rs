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
use rcgen::{BasicConstraints, CertificateParams, DistinguishedName, DnType, IsCa, KeyPair};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::ServerConfig;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::net::TcpListener;
use tokio::sync::{Mutex as AsyncMutex, RwLock};
use tokio_rustls::TlsAcceptor;
use tracing::{info, warn};

const PROXY_UPSTREAM_HOSTS: [&str; 1] = ["assetdelivery.roblox.com"];

#[derive(Clone, Copy, PartialEq, Eq)]
enum AssetKind {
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
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(60))
        .pool_idle_timeout(std::time::Duration::from_secs(30))
        .tcp_keepalive(std::time::Duration::from_secs(30))
        .pool_max_idle_per_host(32)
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

pub struct ProxyState {
    pub id_map: RwLock<HashMap<String, AssetPayload>>,
    pub custom_fflags: RwLock<CustomFflagsState>,
    pub upstream: RwLock<reqwest::Client>,
    pub pinned_hosts: RwLock<HashMap<String, Vec<SocketAddr>>>,
    pub doh_init_mutex: AsyncMutex<()>,
    pub doh_ready: AtomicBool,
    pub doh_generation: AtomicU64,
    pub last_doh_attempt_ms: AtomicU64,
    pub last_doh_refresh_ms: AtomicU64,
}

impl ProxyState {
    pub fn empty() -> Self {
        let default_client = base_upstream_client_builder()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            id_map: RwLock::new(HashMap::new()),
            custom_fflags: RwLock::new(CustomFflagsState::default()),
            upstream: RwLock::new(default_client),
            pinned_hosts: RwLock::new(HashMap::new()),
            doh_init_mutex: AsyncMutex::new(()),
            doh_ready: AtomicBool::new(false),
            doh_generation: AtomicU64::new(0),
            last_doh_attempt_ms: AtomicU64::new(0),
            last_doh_refresh_ms: AtomicU64::new(0),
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

    /// Triggers a generation-guarded DoH refresh WITHOUT wiping known-good `pinned_hosts`.
    /// Existing pinned IPs continue serving traffic until new valid IPs are resolved.
    pub async fn refresh_doh_after_connect_error(&self, seen_generation: u64) -> bool {
        let _guard = self.doh_init_mutex.lock().await;
        if self.doh_generation.load(Ordering::Acquire) != seen_generation {
            // Another concurrent request already refreshed DoH IPs.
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
            .timeout(std::time::Duration::from_millis(2500))
            .build()
            .unwrap_or_default();

        let mut next_pinned = HashMap::new();
        for &host in &PROXY_UPSTREAM_HOSTS {
            let addrs = resolve_host_doh(&resolver_client, host).await;
            if !addrs.is_empty() {
                info!("Pinned DoH upstream IPs for {}: {:?}", host, addrs);
                next_pinned.insert(host.to_string(), addrs);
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
                                        if !ip.is_loopback() {
                                            addrs.push(SocketAddr::new(ip, 443));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if !addrs.is_empty() {
                        return addrs;
                    }
                }
            }
        }
    }
    Vec::new()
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

    let mut server_config = ServerConfig::builder()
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
    let san_marker = cert_dir.join("san_v4.marker");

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
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "Flint Local Asset CA");
    ca_params.distinguished_name = dn;
    let ca_key = KeyPair::generate()?;
    let ca_cert = ca_params.self_signed(&ca_key)?;
    let ca_pem_str = ca_cert.pem();

    let leaf_params = CertificateParams::new(vec![
        "assetdelivery.roblox.com".to_string(),
        "contentdelivery.roblox.com".to_string(),
        "fts.rbxcdn.com".to_string(),
        "*.rbxcdn.com".to_string(),
        "localhost".to_string(),
    ])?;
    let leaf_key = KeyPair::generate()?;
    let leaf_cert = leaf_params.signed_by(&leaf_key, &ca_cert, &ca_key)?;

    let ca_der_vec = ca_cert.der().to_vec();
    let leaf_der_vec = leaf_cert.der().to_vec();
    let leaf_key_vec = leaf_key.serialize_der();

    fs::write(&ca_pem_path, &ca_pem_str)?;
    fs::write(&ca_der_path, &ca_der_vec)?;
    fs::write(&leaf_der_path, &leaf_der_vec)?;
    fs::write(&leaf_key_path, &leaf_key_vec)?;
    fs::write(&san_marker, b"v4")?;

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

fn extract_asset_id(uri: &str) -> Option<String> {
    let lower = uri.to_ascii_lowercase();
    for prefix in ["/rivals-override/", "/assetid/", "/assets/", "/asset/"] {
        if let Some(pos) = lower.find(prefix) {
            let rest = &uri[pos + prefix.len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if !digits.is_empty() {
                let after = &rest[digits.len()..];
                let ok_after = if matches!(prefix, "/assets/" | "/asset/") {
                    after.is_empty() || matches!(after.as_bytes()[0], b'?' | b'&' | b'#')
                } else {
                    after.is_empty() || matches!(after.as_bytes()[0], b'/' | b'?' | b'&' | b'#')
                };
                if ok_after {
                    return Some(digits);
                }
            }
        }
    }
    // Parse exact query parameters (`?id=` / `&id=` / `?assetId=`), NEVER matching `placeid=`!
    if let Some((_, query)) = uri.split_once('?') {
        for pair in query.split('&') {
            let (k, v) = match pair.split_once('=') {
                Some((k, v)) => (k, v),
                None => continue,
            };
            if k.eq_ignore_ascii_case("id") || k.eq_ignore_ascii_case("assetid") {
                let v_clean = v.split('#').next().unwrap_or(v);
                if !v_clean.is_empty() && v_clean.chars().all(|c| c.is_ascii_digit()) {
                    return Some(v_clean.to_string());
                }
            }
        }
    }
    None
}

fn is_json_asset_locator_request(uri_str: &str, accept_hdr: Option<&str>) -> bool {
    let path = uri_str
        .split_once('?')
        .map(|(p, _)| p)
        .unwrap_or(uri_str)
        .to_ascii_lowercase();
    if path.starts_with("/rivals-override/") {
        return false;
    }
    if path.starts_with("/v2/asset")
        || path.starts_with("/v1/assetid/")
        || path.starts_with("/v2/assetid/")
    {
        return true;
    }
    accept_hdr
        .map(|a| a.to_ascii_lowercase().contains("application/json"))
        .unwrap_or(false)
}

fn wants_ktx2(uri: &str) -> bool {
    let lower = uri.to_ascii_lowercase();
    lower.contains("ktx2=1")
        || lower.ends_with(".ktx2")
        || lower.contains("ktx2")
        || lower.contains("w3siZm9ybWF0ijoia3R4mi")
        || lower.contains("wyjrdhgyil0")
}

fn decompress_body(raw: &[u8], encoding: Option<&str>) -> Vec<u8> {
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
    let spec = raw.strip_prefix("bytes=")?.split(',').next()?.trim();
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

fn serve_json_locator(
    asset_id: &str,
    kind: AssetKind,
    prefer_ktx2: bool,
    is_head: bool,
) -> Response<Full<Bytes>> {
    let use_ktx2 = kind == AssetKind::Image && prefer_ktx2;
    let url = if use_ktx2 {
        format!("https://assetdelivery.roblox.com/rivals-override/{}?ktx2=1", asset_id)
    } else {
        format!("https://assetdelivery.roblox.com/rivals-override/{}", asset_id)
    };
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

fn serve_override_payload(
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

fn inspect_batch_requests(
    req_json: &Value,
    id_map: &HashMap<String, AssetPayload>,
) -> (
    HashMap<String, (String, bool, AssetKind)>,
    HashMap<usize, (String, bool, AssetKind)>,
    usize,
) {
    let mut matches = HashMap::new();
    let mut by_idx = HashMap::new();
    let items_opt = if let Some(arr) = req_json.as_array() {
        Some(arr)
    } else {
        req_json
            .get("assets")
            .and_then(|v| v.as_array())
            .or_else(|| req_json.get("data").and_then(|v| v.as_array()))
    };
    let Some(items) = items_opt else {
        return (matches, by_idx, 0);
    };

    let total_count = items.len();
    for (idx, item) in items.iter().enumerate() {
        let Some(aid) = extract_item_asset_id(item) else {
            continue;
        };
        if let Some(payload) = id_map.get(&aid) {
            let req_id_opt = item.get("requestId").and_then(|v| {
                if let Some(n) = v.as_u64() {
                    Some(n.to_string())
                } else {
                    v.as_str()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                }
            });
            let kind = payload.kind();
            let item_str = item.to_string().to_ascii_lowercase();
            let is_ktx2 = kind == AssetKind::Image && item_str.contains("ktx2");
            if let Some(req_id) = req_id_opt {
                matches.insert(req_id, (aid.clone(), is_ktx2, kind));
            }
            by_idx.insert(idx, (aid, is_ktx2, kind));
        }
    }
    (matches, by_idx, total_count)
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
    is_v3: bool,
) -> Option<Vec<u8>> {
    if is_v3 {
        let assets: Vec<Value> = batch_matches
            .iter()
            .map(|(req_id, (aid, is_ktx2, kind))| {
                let use_ktx2 = *kind == AssetKind::Image && *is_ktx2;
                let url = if use_ktx2 {
                    format!(
                        "https://assetdelivery.roblox.com/rivals-override/{}?ktx2=1",
                        aid
                    )
                } else {
                    format!("https://assetdelivery.roblox.com/rivals-override/{}", aid)
                };
                let aid_num = aid.parse::<u64>().unwrap_or(0);
                serde_json::json!({
                    "requestId": req_id,
                    "assetId": aid_num,
                    "assetTypeId": asset_type_id_for_kind(*kind),
                    "versionNumber": 1,
                    "location": url
                })
            })
            .collect();
        return serde_json::to_vec(&serde_json::json!({ "assets": assets })).ok();
    }

    let synth: Vec<Value> = batch_matches
        .iter()
        .map(|(req_id, (aid, is_ktx2, kind))| {
            let use_ktx2 = *kind == AssetKind::Image && *is_ktx2;
            let url = if use_ktx2 {
                format!(
                    "https://assetdelivery.roblox.com/rivals-override/{}?ktx2=1",
                    aid
                )
            } else {
                format!("https://assetdelivery.roblox.com/rivals-override/{}", aid)
            };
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
            serde_json::json!({
                "requestId": req_id,
                "location": url,
                "locations": [{
                    "assetFormat": fmt,
                    "location": url
                }]
            })
        })
        .collect();
    serde_json::to_vec(&synth).ok()
}

fn rewrite_batch_entry(
    entry: &mut Value,
    aid: &str,
    default_ktx2: bool,
    kind: AssetKind,
    is_v3: bool,
) {
    let override_plain = format!("https://assetdelivery.roblox.com/rivals-override/{}", aid);
    let override_ktx2 = format!("https://assetdelivery.roblox.com/rivals-override/{}?ktx2=1", aid);
    let use_ktx2 = kind == AssetKind::Image && default_ktx2;
    let primary_url = if use_ktx2 {
        &override_ktx2
    } else {
        &override_plain
    };
    info!(
        "Rewriting {} batch Asset ID {} -> {}",
        if is_v3 { "v3" } else { "v1/v2" },
        aid,
        primary_url
    );

    if let Some(obj) = entry.as_object_mut() {
        obj.insert("location".to_string(), Value::String(primary_url.clone()));
        let fmt_label = match kind {
            AssetKind::Audio | AssetKind::Mesh => "Source",
            AssetKind::Image => {
                if use_ktx2 {
                    "ktx2"
                } else {
                    "png"
                }
            }
        };
        if is_v3 {
            if !obj.contains_key("assetId") {
                if let Ok(n) = aid.parse::<u64>() {
                    obj.insert("assetId".to_string(), Value::from(n));
                }
            }
            let needs_type = obj
                .get("assetTypeId")
                .and_then(|v| v.as_u64())
                .map_or(true, |t| t == 0);
            if needs_type {
                obj.insert(
                    "assetTypeId".to_string(),
                    Value::from(asset_type_id_for_kind(kind)),
                );
            }
            if !obj.contains_key("versionNumber") {
                obj.insert("versionNumber".to_string(), Value::from(1u32));
            }
        }
        if let Some(locs) = obj.get_mut("locations").and_then(|v| v.as_array_mut()) {
            if locs.is_empty() && !is_v3 {
                locs.push(serde_json::json!({
                    "assetFormat": fmt_label,
                    "location": primary_url
                }));
            } else {
                for loc in locs.iter_mut() {
                    if let Some(lobj) = loc.as_object_mut() {
                        if kind != AssetKind::Image {
                            lobj.insert(
                                "assetFormat".to_string(),
                                Value::String("Source".to_string()),
                            );
                            lobj.insert(
                                "location".to_string(),
                                Value::String(override_plain.clone()),
                            );
                        } else {
                            let fmt_is_ktx2 = lobj
                                .get("assetFormat")
                                .and_then(|v| v.as_str())
                                .is_some_and(|s| s.eq_ignore_ascii_case("ktx2"));
                            let url = if fmt_is_ktx2 || use_ktx2 {
                                override_ktx2.clone()
                            } else {
                                override_plain.clone()
                            };
                            lobj.insert("location".to_string(), Value::String(url));
                        }
                    }
                }
            }
        } else if !is_v3 {
            obj.insert(
                "locations".to_string(),
                serde_json::json!([{
                    "assetFormat": fmt_label,
                    "location": primary_url
                }]),
            );
        }
        obj.remove("errors");
        obj.remove("isArchived");
        obj.remove("isRecordNotFound");
    }
}

fn is_client_settings_request(host: &str, uri_str: &str) -> bool {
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

fn inject_custom_fflags(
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

async fn handle_request(
    req: Request<hyper::body::Incoming>,
    state: Arc<ProxyState>,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    if req.headers().contains_key("x-flint-proxy-hop") {
        warn!("Blocked recursive local proxy loop for {}", req.uri());
        return Ok(Response::builder()
            .status(StatusCode::BAD_GATEWAY)
            .body(Full::new(Bytes::from_static(b"Proxy loop detected")))
            .unwrap());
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
    let range_header = req_headers
        .get("range")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let accept_header = req_headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    if let Some(asset_id) = extract_asset_id(&uri_str) {
        let maybe_payload = {
            let guard = state.id_map.read().await;
            guard.get(&asset_id).cloned()
        };
        if let Some(payload) = maybe_payload {
            let is_head = method == Method::HEAD;
            if is_json_asset_locator_request(&uri_str, accept_header.as_deref()) {
                return Ok(serve_json_locator(
                    &asset_id,
                    payload.kind(),
                    wants_ktx2(&uri_str),
                    is_head,
                ));
            }
            return Ok(serve_override_payload(
                &asset_id,
                payload,
                wants_ktx2(&uri_str),
                is_head,
                range_header.as_deref(),
            ));
        }
    }

    let body_bytes = match req.into_body().collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(err) => {
            warn!("Failed reading client request body for {}: {}", uri_str, err);
            return Ok(Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .body(Full::new(Bytes::from_static(b"Incomplete request body")))
                .unwrap());
        }
    };

    let ff_state = state.custom_fflags.read().await.clone();
    let has_id_overrides = !state.id_map.read().await.is_empty();
    let is_settings_req = is_client_settings_request(&host, &uri_str);
    let patch_fflags = is_settings_req && (ff_state.enabled || has_id_overrides);
    let uri_lower = uri_str.to_ascii_lowercase();
    let is_batch = method == Method::POST && uri_lower.contains("/assets/batch");
    let is_batch_v3 = is_batch && uri_lower.contains("/v3/assets/batch");

    let mut batch_matches: HashMap<String, (String, bool, AssetKind)> = HashMap::new();
    let mut batch_by_idx: HashMap<usize, (String, bool, AssetKind)> = HashMap::new();
    let mut batch_total_count = 0usize;
    if is_batch && !body_bytes.is_empty() {
        let decoded_req = decompress_body(&body_bytes, req_encoding.as_deref());
        if let Ok(json_req) = serde_json::from_slice::<Value>(&decoded_req) {
            let guard = state.id_map.read().await;
            let (m, idx_map, total) = inspect_batch_requests(&json_req, &guard);
            batch_matches = m;
            batch_by_idx = idx_map;
            batch_total_count = total;
        }
    }

    let has_batch_matches = is_batch && (!batch_matches.is_empty() || !batch_by_idx.is_empty());
    if has_batch_matches {
        info!(
            "Intercepted {} batch ({} matched of {} requested)",
            if is_batch_v3 { "v3" } else { "v1/v2" },
            batch_by_idx.len().max(batch_matches.len()),
            batch_total_count
        );
    }
    // Only override Accept-Encoding when we actually intend to parse/rewrite the JSON response.
    // Non-matching batches (models, sounds, animations) pass through untouched.
    let force_json_encoding = patch_fflags || has_batch_matches;
    let client_accepts_gzip = header_accepts_gzip(&req_headers);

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

    let host_clean = host.split(':').next().unwrap_or(&host).to_ascii_lowercase();
    let client = state.ensure_doh_upstream().await;
    let seen_doh_gen = state.current_doh_generation();
    if PROXY_UPSTREAM_HOSTS.contains(&host_clean.as_str())
        && !state.is_host_pinned(&host_clean).await
    {
        warn!("Refusing unpinned passthrough for redirected host {}", host_clean);
        if is_batch
            && batch_total_count > 0
            && batch_matches.len() == batch_total_count
        {
            if let Some(json_bytes) = synthesize_batch_response(&batch_matches, is_batch_v3) {
                return Ok(Response::builder()
                    .status(StatusCode::OK)
                    .header("Content-Type", "application/json")
                    .header("Content-Length", json_bytes.len().to_string())
                    .header("Cache-Control", "no-store")
                    .body(Full::new(Bytes::from(json_bytes)))
                    .unwrap());
            }
        }
        return Ok(Response::builder()
            .status(StatusCode::BAD_GATEWAY)
            .body(Full::new(Bytes::from_static(b"DoH upstream unavailable")))
            .unwrap());
    }

    let upstream_url = if uri_str.starts_with("https://") || uri_str.starts_with("http://") {
        uri_str.clone()
    } else {
        format!("https://{}{}", host_clean, uri_str)
    };
    let reqwest_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);

    let full_batch_override =
        is_batch && batch_total_count > 0 && batch_matches.len() == batch_total_count;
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
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
            let resp_headers = resp.headers().clone();
            let resp_encoding = resp_headers
                .get("content-encoding")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            let mut resp_bytes = match resp.bytes().await {
                Ok(b) => b,
                Err(err) => {
                    warn!("Upstream body read failed for {}: {}", upstream_url, err);
                    if full_batch_override {
                        if let Some(json_bytes) = synthesize_batch_response(&batch_matches, is_batch_v3) {
                            return Ok(Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "application/json")
                                .header("Content-Length", json_bytes.len().to_string())
                                .header("Cache-Control", "no-store")
                                .body(Full::new(Bytes::from(json_bytes)))
                                .unwrap());
                        }
                    }
                    return Ok(Response::builder()
                        .status(StatusCode::BAD_GATEWAY)
                        .body(Full::new(Bytes::from_static(b"Upstream body read failed")))
                        .unwrap());
                }
            };
            let mut rewrote_json = false;
            let mut decoded_passthrough = false;

            if patch_fflags && status == StatusCode::OK {
                let decoded_resp = decompress_body(&resp_bytes, resp_encoding.as_deref());
                if let Ok(mut val) = serde_json::from_slice::<Value>(&decoded_resp) {
                    if inject_custom_fflags(&mut val, &ff_state.flags, ff_state.enabled) {
                        if let Ok(patched_json) = serde_json::to_vec(&val) {
                            resp_bytes = Bytes::from(patched_json);
                            rewrote_json = true;
                        }
                    }
                }
            } else if has_batch_matches {
                let decoded_resp = decompress_body(&resp_bytes, resp_encoding.as_deref());
                if let Ok(mut val) = serde_json::from_slice::<Value>(&decoded_resp) {
                    let id_guard = state.id_map.read().await;
                    let mut process_entries = |arr: &mut Vec<Value>| {
                        let same_len = batch_total_count > 0 && arr.len() == batch_total_count;
                        for (idx, entry) in arr.iter_mut().enumerate() {
                            let req_id_opt = entry.get("requestId").and_then(|v| {
                                if let Some(n) = v.as_u64() {
                                    Some(n.to_string())
                                } else {
                                    v.as_str().map(|s| s.to_string())
                                }
                            });
                            let entry_aid = extract_item_asset_id(entry);
                            if let Some((aid, is_ktx2, kind)) = req_id_opt
                                .as_deref()
                                .and_then(|rid| batch_matches.get(rid))
                                .filter(|(aid, _, _)| {
                                    entry_aid.as_deref().map_or(true, |ea| ea == aid.as_str())
                                })
                            {
                                rewrite_batch_entry(entry, aid, *is_ktx2, *kind, is_batch_v3);
                                rewrote_json = true;
                            } else if let Some(ref aid) = entry_aid {
                                if let Some(payload) = id_guard.get(aid) {
                                    let default_ktx2 = batch_by_idx
                                        .get(&idx)
                                        .filter(|(baid, _, _)| baid.as_str() == aid.as_str())
                                        .map(|(_, ktx2, _)| *ktx2)
                                        .unwrap_or(false);
                                    rewrite_batch_entry(
                                        entry,
                                        aid,
                                        default_ktx2,
                                        payload.kind(),
                                        is_batch_v3,
                                    );
                                    rewrote_json = true;
                                }
                            } else if same_len && entry_aid.is_none() && req_id_opt.is_none() {
                                if let Some((aid, is_ktx2, kind)) = batch_by_idx.get(&idx) {
                                    rewrite_batch_entry(entry, aid, *is_ktx2, *kind, is_batch_v3);
                                    rewrote_json = true;
                                }
                            }
                        }
                    };
                    if let Some(arr) = val.as_array_mut() {
                        process_entries(arr);
                    } else if let Some(arr) = val.get_mut("assets").and_then(|v| v.as_array_mut()) {
                        process_entries(arr);
                    } else if let Some(arr) = val.get_mut("data").and_then(|v| v.as_array_mut()) {
                        process_entries(arr);
                    }
                    drop(id_guard);
                    if rewrote_json {
                        if let Ok(patched_json) = serde_json::to_vec(&val) {
                            resp_bytes = Bytes::from(patched_json);
                        }
                    }
                }

                // Only synthesize if ALL entries in the batch request were overridden
                // (never silently drop non-overridden 3D character/world assets from a mixed batch).
                if !rewrote_json && full_batch_override {
                    if let Some(json_bytes) = synthesize_batch_response(&batch_matches, is_batch_v3) {
                        return Ok(Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", "application/json")
                            .header("Content-Length", json_bytes.len().to_string())
                            .header("Cache-Control", "no-store")
                            .body(Full::new(Bytes::from(json_bytes)))
                            .unwrap());
                    }
                }
            }

            // If we forced gzip upstream for a request whose client didn't advertise gzip and
            // we didn't end up rewriting the JSON body, decompress so Roblox receives plain bytes.
            if !rewrote_json
                && force_json_encoding
                && !client_accepts_gzip
                && is_gzip_encoding(resp_encoding.as_deref())
            {
                resp_bytes = Bytes::from(decompress_body(&resp_bytes, resp_encoding.as_deref()));
                decoded_passthrough = true;
            }

            let out_status = if rewrote_json { StatusCode::OK } else { status };
            let no_body_status = out_status == StatusCode::NO_CONTENT
                || out_status == StatusCode::NOT_MODIFIED
                || out_status.is_informational();
            let mut out = Response::builder().status(out_status);
            for (name, val) in &resp_headers {
                let lower = name.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "transfer-encoding"
                        | "connection"
                        | "keep-alive"
                        | "proxy-connection"
                        | "te"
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
                if rewrote_json
                    && (lower == "content-type"
                        || lower == "content-encoding"
                        || lower == "content-length"
                        || lower == "etag"
                        || lower == "cache-control")
                {
                    continue;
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
            }
            Ok(out.body(Full::new(resp_bytes)).unwrap())
        }
        Err(err) => {
            if full_batch_override {
                if let Some(json_bytes) = synthesize_batch_response(&batch_matches, is_batch_v3) {
                    return Ok(Response::builder()
                        .status(StatusCode::OK)
                        .header("Content-Type", "application/json")
                        .header("Content-Length", json_bytes.len().to_string())
                        .header("Cache-Control", "no-store")
                        .body(Full::new(Bytes::from(json_bytes)))
                        .unwrap());
                }
            }
            warn!("Upstream passthrough failed for {}: {}", upstream_url, err);
            Ok(Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(Full::new(Bytes::from_static(b"Upstream error")))
                .unwrap())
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
            if let Ok((stream, _)) = listener.accept().await {
                let acceptor = acceptor.clone();
                let state = state.clone();
                tokio::spawn(async move {
                    match acceptor.accept(stream).await {
                        Ok(tls_stream) => {
                            let io = TokioIo::new(tls_stream);
                            let svc = service_fn(move |req| handle_request(req, state.clone()));
                            if let Err(err) = http1::Builder::new().serve_connection(io, svc).await {
                                tracing::debug!("Proxy HTTP/1 connection closed: {}", err);
                            }
                        }
                        Err(err) => {
                            tracing::debug!("Proxy TLS handshake failed: {}", err);
                        }
                    }
                });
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
        let (matches, by_idx, total) = inspect_batch_requests(&req_json, &id_map);
        assert_eq!(total, 2);
        assert_eq!(matches.len(), 1);
        assert_eq!(by_idx.len(), 1);

        let mut resp_entry = serde_json::json!({
            "requestId": "0",
            "assetId": 12307734932u64,
            "assetTypeId": 4,
            "versionNumber": 1,
            "location": "https://fts.rbxcdn.com/v2/sc6/46e6a02493d027a62cc5e9b8b387fe34"
        });
        rewrite_batch_entry(&mut resp_entry, "12307734932", false, AssetKind::Mesh, true);
        assert_eq!(
            resp_entry.get("location").and_then(|v| v.as_str()),
            Some("https://assetdelivery.roblox.com/rivals-override/12307734932")
        );
        assert!(resp_entry.get("locations").is_none());
        assert_eq!(resp_entry.get("versionNumber").and_then(|v| v.as_u64()), Some(1));

        let synth = synthesize_batch_response(&matches, true).unwrap();
        let parsed: Value = serde_json::from_slice(&synth).unwrap();
        let assets = parsed.get("assets").and_then(|v| v.as_array()).unwrap();
        assert_eq!(assets.len(), 1);
        assert_eq!(assets[0].get("assetId").and_then(|v| v.as_u64()), Some(12307734932));
        assert_eq!(assets[0].get("assetTypeId").and_then(|v| v.as_u64()), Some(4));
        assert_eq!(assets[0].get("versionNumber").and_then(|v| v.as_u64()), Some(1));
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
    }
}
