//! Asset ID -> cache content fingerprinting (`IdMap` + DoH-pinned AssetDelivery lookup).

use super::format;
use super::integrity;
use super::originals::Fingerprint;
use super::store::{Entry, Store};
use super::texture;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const KTX2_FIRST: &str = "W3siZm9ybWF0Ijoia3R4MiIsIm1ham9yVmVyc2lvbiI6IjgiLCJmaWRlbGl0eSI6Ii8vLy8vQUU9In0seyJmb3JtYXQiOiJrdHgyIiwibWFqb3JWZXJzaW9uIjoiN3JkbyIsImZpZGVsaXR5IjoiLy8vLy9BRT0ifV0%3D";
const LIMIT: u64 = 128 << 20;
const WORKERS: usize = 6;
const RIVALS_DEFAULT_PLACE_ID: u64 = 17625359962;
const IDMAP_SCHEMA_VERSION: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetMediaKind {
    Image,
    Audio,
    Mesh,
}

static PLACE: Mutex<Option<u64>> = Mutex::new(None);
static DOH_CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();

pub fn set_place(place: Option<u64>) {
    if let Ok(mut slot) = PLACE.lock() {
        *slot = Some(place.unwrap_or(RIVALS_DEFAULT_PLACE_ID));
    }
}

#[derive(Default, Clone, Serialize, Deserialize)]
pub struct IdMap {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub assets: BTreeMap<String, Vec<Fingerprint>>,
}

impl IdMap {
    pub fn default_path(data_dir: &Path) -> PathBuf {
        data_dir.join("idmap.json")
    }

    pub fn load(path: &Path) -> Result<Self> {
        let mut map: Self = match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text)
                .with_context(|| format!("reading {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self {
                version: IDMAP_SCHEMA_VERSION,
                assets: BTreeMap::new(),
            },
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        let needs_reset = map.version < IDMAP_SCHEMA_VERSION;
        if needs_reset {
            // Purge stale/poisoned fingerprints created before strict URL/mesh guards.
            map.assets.clear();
            map.version = IDMAP_SCHEMA_VERSION;
        }
        // Purge any previously poisoned empty lists (e.g. creator-private audio that returned 403 earlier)
        map.assets.retain(|_, v| !v.is_empty());
        map.seed_builtin();
        if needs_reset {
            let _ = map.save(path);
        }
        Ok(map)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = path.with_extension("tmp");
        let json = serde_json::to_string_pretty(self)?;
        std::fs::write(&tmp, json)?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    }

    pub fn add(&mut self, id: u64, fp: Fingerprint) -> bool {
        let list = self.assets.entry(id.to_string()).or_default();
        if !list.contains(&fp) {
            list.push(fp);
            return true;
        }
        false
    }

    /// Pre-seeds verified fingerprints for core Roblox RIVALS arena & skybox asset IDs
    /// so cache matching succeeds even offline or before live DNS lookup completes.
    pub fn seed_builtin(&mut self) {
        let presets: &[(u64, &[(&str, u64, Option<&str>)])] = &[
            // RIVALS Arena Stud Texture (7658055825)
            (
                7658055825,
                &[
                    ("2c2f8fa77e03cd301dac01fb461ec610", 155, None),
                    ("239685903ef30b876ec422ebcf5b9087", 1119, Some("df39dce38499b13b0773255eda0eee0f")),
                ],
            ),
            // RIVALS First-Person Arm / Fist Meshes (12307734932, 12307583853)
            (
                12307734932,
                &[
                    ("36a43104124049d68586aaa998f04750", 3753, None),
                    ("46e6a02493d027a62cc5e9b8b387fe34", 916, None),
                ],
            ),
            (
                12307583853,
                &[("36a43104124049d68586aaa998f04750", 3753, None)],
            ),
            // RIVALS Default Skybox (Battleground, Default, Docks, Iceberg, Village)
            (
                14147881792,
                &[
                    ("662fdb1c8d00bb1c1f5dbcfdc0b35051", 771316, None),
                    ("40ea87a7a691a62de93036ad541e5e8a", 3156, Some("5e49accbfe6d50ee0d9d4f2770ff81ea")),
                ],
            ),
            (
                14147882149,
                &[
                    ("3ec798a8e75f1c0cb762584a6166a0a5", 900726, None),
                    ("a4c8be976f9bef34c574d1841f7ef937", 3144, Some("37377605d61fa28732c379d382a512ff")),
                ],
            ),
            (
                14147882761,
                &[
                    ("ff37216180f9339ac3e1ab3e824ca3e0", 900891, None),
                    ("62be755e259554ac1065741c7ae58dbb", 3186, Some("cf93d49ce3be089987501a0844b14a13")),
                ],
            ),
            (
                14147883091,
                &[
                    ("e155bba82fcdafba17429efd6f06828b", 881830, None),
                    ("5e3b5dfb1319dfa5409521e924a83305", 3119, Some("706ed8c44f9dc82615e4bf2dfaec3009")),
                ],
            ),
            (
                14147882405,
                &[
                    ("4061e9d168895bc5473ae8fb88a2d128", 801236, None),
                    ("04eaff7c436e932fd36061a9dffc6031", 3094, Some("f2d7564ac90902592ff813f1479a160b")),
                ],
            ),
            (
                14147881297,
                &[
                    ("ea7b6db2132afe1d5910d9f4a3d8ee81", 710846, None),
                    ("601014ce86b45797ac3d8e493cb91c66", 2951, Some("0e182a1b6e8f4fb3cefc250e71cef57e")),
                ],
            ),
            // RIVALS Dimension Skybox
            (
                10196550937,
                &[
                    ("d95532c75bf45afeafc89ec5f4b7a31a", 375938, None),
                    ("bc7112e377d2fd98f43f529fa0822e1f", 2566, Some("d471147fb06d04f52c994526feea91ca")),
                ],
            ),
            (
                10196550667,
                &[
                    ("c36918736be91b22664d8ed7ba67766e", 61627, None),
                    ("0029756b9c99d0631b2b5556c066dd7c", 2037, Some("a7e5d7a60daa8c4609e53247b9116bb8")),
                ],
            ),
            (
                10196550367,
                &[
                    ("932121acc337241d6606f09002c09a5a", 378547, None),
                    ("88c80c2abef4a7e9b4300de437c2936a", 2571, Some("fa0d95bf60c0b8bb9029402aa94bafc6")),
                ],
            ),
            (
                10196550128,
                &[
                    ("edd0aca7b8e5bea893b3fa4decc73b62", 380881, None),
                    ("4f597cc63146bf449461faf936eeba1d", 2552, Some("8bc327c9fa78b5e91f04339353ade9c4")),
                ],
            ),
            (
                10196549902,
                &[
                    ("4a0a263644b6eee59ddba7a5c89b8f95", 390099, None),
                    ("7e655abb4bc5c621755180b0309fb1ad", 2614, Some("e3cdf6ca70871afe7be049086ec9f08c")),
                ],
            ),
            (
                10196567794,
                &[
                    ("67aff4ac9ebe07bbfd12a91abb67147c", 363713, None),
                    ("d4972a8db38315959bba51874b98690d", 2923, Some("5e3446ac119b32823eb04c3563d3f85c")),
                ],
            ),
            // RIVALS Graveyard Skybox
            (
                135908632589654,
                &[
                    ("6dcf2eaece79ca830f100fd74c6ed8ca", 649014, None),
                    ("21f7325f43620e5b1f46dc04528b0072", 1724, Some("0a1d8f0143981734217a5bd5af4c4d8e")),
                ],
            ),
            (
                103020541883227,
                &[
                    ("30378e243d117ca2939306bad80cd808", 190000, None),
                    ("0d7ea9414b090d8e10ddf69b6df11551", 903, Some("dfddc2201068ee3c47a949a59f46565c")),
                ],
            ),
            (
                72960281658487,
                &[
                    ("79ae97ff8d5c48efbfc2b5681b3218b8", 296511, None),
                    ("1d096a2522c0be3009b95c9711bfdef2", 903, Some("6375b249383914b2efa83c67ddea5b63")),
                ],
            ),
            // RIVALS Graveyard Sudden Death / Zombie Tower Skybox
            (
                84214501374682,
                &[
                    ("344549ede81dd398e194a3c2946a6098", 665983, None),
                    ("106145e1c81a3cdf7697f0fbebe7693c", 1701, Some("1a2644994009eb22b52d053f061e2226")),
                ],
            ),
            (
                89972436184102,
                &[
                    ("384b945943d2705e4d55fb3ae8f2016b", 311383, None),
                    ("6474d5504071582e9e921d62edc61c2c", 903, Some("b8ac6c31e3644c6d17ac457e1e90202c")),
                ],
            ),
            (
                92138082970751,
                &[
                    ("64763d3082f0a113890813ba97a67218", 346033, None),
                    ("9920ac735f1d8887b97de21f773d03cf", 903, Some("5b97da1610eb66d771a1b808a7866c98")),
                ],
            ),
            // RIVALS Westown Skybox
            (
                12261809766,
                &[
                    ("6afbc06e2c290a9914185d2be8e175c3", 176596, None),
                    ("6c509a36615c9b6163a4c8f2dfe5c32e", 1997, Some("a58f07bafd4fad139212d2b272d23a2c")),
                ],
            ),
            (
                12261813110,
                &[
                    ("61357cf0289d3e1c6039f740bdb244f5", 4462, None),
                    ("3f28675efb36e034cde62e2dc2cd0c39", 912, Some("eebba2f71696d055f98de38518a2c12a")),
                ],
            ),
            (
                12261813678,
                &[
                    ("906773e3b93cd8b6b11a9f41174ef22e", 16411, None),
                    ("0fccb38b334fecf9759f15ea1aa7ac7c", 935, Some("9b6dbf481ead0f0a77c77b5f44baa918")),
                ],
            ),
        ];

        for (id, fps) in presets {
            for (md5, size, tex) in *fps {
                self.add(
                    *id,
                    Fingerprint {
                        md5: (*md5).to_string(),
                        size: *size,
                        texture: tex.map(|s| s.to_string()),
                    },
                );
            }
        }
    }
}

fn resolve_doh_blocking(client: &reqwest::blocking::Client, host: &str) -> Vec<SocketAddr> {
    let urls = [
        format!("https://1.1.1.1/dns-query?name={host}&type=A"),
        format!("https://1.0.0.1/dns-query?name={host}&type=A"),
        format!("https://8.8.8.8/resolve?name={host}&type=A"),
        format!("https://dns.google/resolve?name={host}&type=A"),
    ];
    for url in urls {
        if let Ok(resp) = client.get(&url).header("Accept", "application/dns-json").send() {
            if !resp.status().is_success() {
                continue;
            }
            if let Ok(json) = serde_json::from_reader::<_, Value>(resp) {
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
    Vec::new()
}

fn client() -> &'static reqwest::blocking::Client {
    DOH_CLIENT.get_or_init(|| {
        let probe = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(6))
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new());
        let asset_addrs = resolve_doh_blocking(&probe, "assetdelivery.roblox.com");
        let fts_addrs = resolve_doh_blocking(&probe, "fts.rbxcdn.com");

        let mut builder = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(30));
        if !asset_addrs.is_empty() {
            builder = builder.resolve_to_addrs("assetdelivery.roblox.com", &asset_addrs);
        }
        if !fts_addrs.is_empty() {
            builder = builder.resolve_to_addrs("fts.rbxcdn.com", &fts_addrs);
        }
        builder
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new())
    })
}

pub enum Fetched {
    Body(Vec<u8>),
    Withheld,
    Denied(u16),
    Gone,
}

fn extract_batch_location_v3(val: &Value) -> Option<&str> {
    let assets = val.get("assets")?.as_array()?;
    let entry = assets.first()?;
    entry
        .get("location")
        .and_then(|v| v.as_str())
        .or_else(|| {
            entry
                .get("locations")
                .and_then(|l| l.as_array())
                .and_then(|arr| arr.first())
                .and_then(|x| x.get("location"))
                .and_then(|v| v.as_str())
        })
}

fn extract_batch_location_v1(val: &Value) -> Option<&str> {
    let entry = val.as_array()?.first()?;
    entry
        .get("location")
        .and_then(|v| v.as_str())
        .or_else(|| {
            entry
                .get("locations")
                .and_then(|l| l.as_array())
                .and_then(|arr| arr.first())
                .and_then(|x| x.get("location"))
                .and_then(|v| v.as_str())
        })
}

fn fetch_batch_location(id: u64, place: u64) -> Option<String> {
    let v3_payload = serde_json::json!({
        "assets": [{
            "requestId": id.to_string(),
            "asset": { "assetId": id },
            "version": { "stable": {} }
        }]
    });
    if let Ok(resp) = client()
        .post("https://assetdelivery.roblox.com/v3/assets/batch")
        .header("User-Agent", "Roblox/WinInet")
        .header("Roblox-Place-Id", place.to_string())
        .json(&v3_payload)
        .send()
    {
        if resp.status().is_success() {
            if let Ok(val) = serde_json::from_reader::<_, Value>(resp) {
                if let Some(loc) = extract_batch_location_v3(&val) {
                    return Some(loc.to_string());
                }
            }
        }
    }

    let v1_payload = serde_json::json!([{
        "requestId": id.to_string(),
        "assetId": id,
    }]);
    let resp = client()
        .post("https://assetdelivery.roblox.com/v1/assets/batch")
        .header("User-Agent", "Roblox/WinInet")
        .header("Roblox-Place-Id", place.to_string())
        .json(&v1_payload)
        .send()
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val: Value = serde_json::from_reader(resp).ok()?;
    extract_batch_location_v1(&val).map(|s| s.to_string())
}

fn fetch_via_batch(id: u64, place: u64, allow_mesh: bool) -> Option<Vec<u8>> {
    let loc = fetch_batch_location(id, place)?;
    let cdn_resp = client().get(&loc).send().ok()?;
    if !cdn_resp.status().is_success() {
        return None;
    }
    let asset_type = cdn_resp
        .headers()
        .get("roblox-assettypeid")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u32>().ok());
    let mut reader = cdn_resp.take(LIMIT + 1);
    let mut body = Vec::new();
    reader.read_to_end(&mut body).ok()?;
    if body.is_empty() || body.len() as u64 > LIMIT {
        return None;
    }
    if allow_mesh
        && !asset_type.is_some_and(|t| !matches!(t, 4 | 40))
        && (matches!(asset_type, Some(4 | 40))
            || matches!(integrity::body_verdict(&body), integrity::Verdict::Mesh))
    {
        return Some(body);
    }
    integrity::clear_download(asset_type, body).ok()
}

pub fn fetch(id: u64, ktx2: bool) -> Result<Fetched> {
    fetch_for_cache(id, ktx2, false)
}

pub fn fetch_for_cache(id: u64, ktx2: bool, allow_mesh: bool) -> Result<Fetched> {
    let mut url = format!("https://assetdelivery.roblox.com/v1/asset/?id={id}");
    if ktx2 {
        url.push_str("&contentRepresentationPriorityList=");
        url.push_str(KTX2_FIRST);
    }
    let place = PLACE
        .lock()
        .ok()
        .and_then(|p| *p)
        .unwrap_or(RIVALS_DEFAULT_PLACE_ID);
    let resp = client()
        .get(&url)
        .header("User-Agent", "Roblox/WinInet")
        .header("Roblox-Place-Id", place.to_string())
        .send()
        .with_context(|| format!("looking up asset {id}"))?;
    let status = resp.status().as_u16();
    if status == 401 || status == 403 {
        if !ktx2 {
            if let Some(body) = fetch_via_batch(id, place, allow_mesh) {
                return Ok(Fetched::Body(body));
            }
        }
        return Ok(Fetched::Denied(status));
    }
    if status == 400 || status == 404 {
        return Ok(Fetched::Gone);
    }
    let asset_type = resp
        .headers()
        .get("roblox-assettypeid")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u32>().ok());
    let mut reader = resp.take(LIMIT + 1);
    let mut body = Vec::new();
    reader
        .by_ref()
        .take(64)
        .read_to_end(&mut body)
        .with_context(|| format!("reading asset {id} header"))?;
    let mesh_start_allowed = allow_mesh
        && (matches!(asset_type, Some(4 | 40))
            || matches!(integrity::body_verdict(&body), integrity::Verdict::Mesh));
    if !mesh_start_allowed && integrity::screen_start(asset_type, &body).is_err() {
        return Ok(Fetched::Withheld);
    }
    reader
        .read_to_end(&mut body)
        .with_context(|| format!("reading asset {id} body"))?;
    anyhow::ensure!(body.len() as u64 <= LIMIT, "asset {id} exceeds 128 MB");
    if allow_mesh
        && (matches!(asset_type, Some(4 | 40))
            || matches!(integrity::body_verdict(&body), integrity::Verdict::Mesh))
    {
        return Ok(Fetched::Body(body));
    }
    match integrity::clear_download(asset_type, body) {
        Ok(b) => Ok(Fetched::Body(b)),
        Err(_) => Ok(Fetched::Withheld),
    }
}

pub(crate) fn url_matches_asset_id(url: &str, id: u64) -> bool {
    let needle = id.to_string();
    let normalized = url
        .replace("%3d", "=")
        .replace("%3D", "=")
        .replace("%26", "&")
        .replace("%2f", "/")
        .replace("%2F", "/");
    let lower = normalized.to_ascii_lowercase();
    for prefix in ["/assetid/", "/rivals-override/", "/assets/", "/asset/"] {
        if let Some(pos) = lower.find(prefix) {
            let rest = &normalized[pos + prefix.len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if digits == needle {
                let after = &rest[digits.len()..];
                if after.is_empty() || matches!(after.as_bytes()[0], b'/' | b'?' | b'&' | b'#') {
                    return true;
                }
            }
        }
    }
    if let Some((_, query)) = normalized.split_once('?') {
        for pair in query.split('&') {
            let (k, v) = match pair.split_once('=') {
                Some((k, v)) => (k, v),
                None => continue,
            };
            if k.eq_ignore_ascii_case("id") || k.eq_ignore_ascii_case("assetid") {
                let v_clean = v.split('#').next().unwrap_or(v);
                if v_clean == needle {
                    return true;
                }
            }
        }
    }
    false
}

fn strip_scheme(url: &str) -> &str {
    url.split_once("://").map(|(_, rest)| rest).unwrap_or(url)
}

fn cdn_base_key(no_scheme: &str) -> Option<&str> {
    let (base, query) = no_scheme.split_once('?')?;
    let lower_query = query.to_ascii_lowercase();
    for identifying_param in [
        "id=",
        "assetid=",
        "hash=",
        "contenthash=",
        "assetversionid=",
        "key=",
        "md5=",
        "sha256=",
    ] {
        if lower_query.contains(identifying_param) {
            return None;
        }
    }
    let trimmed = base.trim_end_matches('/');
    let host = trimmed.split('/').next().unwrap_or("");
    if !host.contains('.') {
        return None;
    }
    let lower_base = trimmed.to_ascii_lowercase();
    if lower_base.ends_with("/asset")
        || lower_base.ends_with("/assetid")
        || lower_base.ends_with("/assets")
        || lower_base.ends_with("/content")
        || lower_base.ends_with("/batch")
    {
        return None;
    }
    let last_seg = trimmed.rsplit('/').next().unwrap_or("");
    if last_seg.len() < 24
        || !last_seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    Some(base)
}

fn extract_location_header(headers: &str) -> Option<String> {
    for line in headers.lines() {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("location") {
                let target = val.trim();
                if !target.is_empty() {
                    return Some(target.to_string());
                }
            }
        }
    }
    None
}

pub(crate) fn extract_roblox_asset_id_header(headers: &str) -> Option<u64> {
    for line in headers.lines() {
        if let Some((name, val)) = line.split_once(':') {
            let key = name.trim();
            if key.eq_ignore_ascii_case("roblox-assetid")
                || key.eq_ignore_ascii_case("x-roblox-assetid")
            {
                let digits: String = val.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
                if let Ok(id) = digits.parse::<u64>() {
                    if id > 0 {
                        return Some(id);
                    }
                }
            }
        }
    }
    None
}

fn extract_numeric_id_value(v: &Value) -> Option<String> {
    if let Some(n) = v.as_u64() {
        if n > 0 {
            return Some(n.to_string());
        }
        return None;
    }
    let s = v.as_str()?.trim();
    let clean = s
        .strip_prefix("rbxassetid://")
        .unwrap_or(s)
        .trim();
    if !clean.is_empty() && clean.chars().all(|c| c.is_ascii_digit()) {
        Some(clean.to_string())
    } else {
        None
    }
}

fn collect_batch_entry_locations(val: &Value, batch_locations: &mut HashMap<String, Vec<String>>) {
    let items_opt = if let Some(arr) = val.as_array() {
        Some(arr)
    } else {
        val.get("assets")
            .and_then(|v| v.as_array())
            .or_else(|| val.get("data").and_then(|v| v.as_array()))
    };
    let Some(items) = items_opt else {
        return;
    };

    for entry in items {
        let mut candidate_ids: Vec<String> = Vec::new();
        for key in ["assetId", "id", "targetId"] {
            if let Some(cid) = entry.get(key).and_then(extract_numeric_id_value) {
                if !candidate_ids.contains(&cid) {
                    candidate_ids.push(cid);
                }
            }
        }
        if let Some(nested) = entry.get("asset") {
            for key in ["assetId", "id"] {
                if let Some(cid) = nested.get(key).and_then(extract_numeric_id_value) {
                    if !candidate_ids.contains(&cid) {
                        candidate_ids.push(cid);
                    }
                }
            }
        }
        if candidate_ids.is_empty() {
            if let Some(cid) = entry
                .get("requestId")
                .and_then(extract_numeric_id_value)
                .filter(|s| s.parse::<u64>().is_ok_and(|n| n >= 100_000))
            {
                candidate_ids.push(cid);
            }
        }
        if candidate_ids.is_empty() {
            continue;
        }

        let mut locs: Vec<String> = Vec::new();
        if let Some(loc) = entry.get("location").and_then(|v| v.as_str()) {
            if !loc.is_empty() {
                locs.push(loc.to_string());
            }
        }
        if let Some(arr) = entry.get("locations").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(loc) = item.get("location").and_then(|v| v.as_str()) {
                    if !loc.is_empty() && !locs.iter().any(|x| x == loc) {
                        locs.push(loc.to_string());
                    }
                }
            }
        }
        if locs.is_empty() {
            continue;
        }

        for cid in candidate_ids {
            let bucket = batch_locations.entry(cid).or_default();
            for loc in &locs {
                if !bucket.iter().any(|x| x == loc) {
                    bucket.push(loc.clone());
                }
            }
        }
    }
}

fn decompress_cached_body(raw: &[u8]) -> Vec<u8> {
    if raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
        let mut decoder = flate2::read::GzDecoder::new(raw);
        let mut out = Vec::new();
        if decoder.read_to_end(&mut out).is_ok() && !out.is_empty() {
            return out;
        }
    }
    if raw.starts_with(b"\x28\xb5\x2f\xfd") {
        if let Ok(mut decoder) = ruzstd::decoding::StreamingDecoder::new(raw) {
            let mut out = Vec::new();
            if decoder.read_to_end(&mut out).is_ok() && !out.is_empty() {
                return out;
            }
        }
    }
    raw.to_vec()
}

fn collect_single_locator_json(url: &str, val: &Value, batch_locations: &mut HashMap<String, Vec<String>>) {
    let Some(obj) = val.as_object() else {
        return;
    };
    let mut locs: Vec<String> = Vec::new();
    if let Some(loc) = obj.get("location").and_then(|v| v.as_str()) {
        if !loc.is_empty() {
            locs.push(loc.to_string());
        }
    }
    if let Some(arr) = obj.get("locations").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(loc) = item.get("location").and_then(|v| v.as_str()) {
                if !loc.is_empty() && !locs.iter().any(|x| x == loc) {
                    locs.push(loc.to_string());
                }
            }
        }
    }
    if locs.is_empty() {
        return;
    }

    let mut matched_id: Option<String> = None;
    for key in ["assetId", "id", "targetId"] {
        if let Some(cid) = obj.get(key).and_then(extract_numeric_id_value) {
            matched_id = Some(cid);
            break;
        }
    }
    if matched_id.is_none() {
        matched_id = obj
            .get("requestId")
            .and_then(extract_numeric_id_value)
            .filter(|s| s.parse::<u64>().is_ok_and(|n| n >= 100_000));
    }
    if matched_id.is_none() {
        let lower = url.to_ascii_lowercase();
        if let Some(pos) = lower.find("/assetid/") {
            let rest = &url[pos + "/assetid/".len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            let after = &rest[digits.len()..];
            if !digits.is_empty()
                && (after.is_empty() || matches!(after.as_bytes()[0], b'/' | b'?' | b'&' | b'#'))
            {
                matched_id = Some(digits);
            }
        } else if let Some((_, query)) = url.split_once('?') {
            for pair in query.split('&') {
                if let Some((k, v)) = pair.split_once('=') {
                    if k.eq_ignore_ascii_case("id") || k.eq_ignore_ascii_case("assetid") {
                        let v_clean = v.split('#').next().unwrap_or(v);
                        if !v_clean.is_empty() && v_clean.chars().all(|c| c.is_ascii_digit()) {
                            matched_id = Some(v_clean.to_string());
                            break;
                        }
                    }
                }
            }
        }
    }
    if let Some(cid) = matched_id {
        let bucket = batch_locations.entry(cid).or_default();
        for loc in locs {
            if !bucket.iter().any(|x| x == &loc) {
                bucket.push(loc);
            }
        }
    }
}

fn match_location_urls(
    loc: &str,
    by_url: &HashMap<String, Vec<usize>>,
    by_no_scheme: &HashMap<String, Vec<usize>>,
    by_no_scheme_base: &HashMap<String, Vec<usize>>,
    out: &mut Vec<usize>,
) {
    if let Some(target_idxs) = by_url.get(loc) {
        out.extend(target_idxs.iter().copied());
        return;
    }
    let clean = strip_scheme(loc);
    if let Some(target_idxs) = by_no_scheme.get(clean) {
        out.extend(target_idxs.iter().copied());
        return;
    }
    if let Some(base) = cdn_base_key(clean) {
        if let Some(target_idxs) = by_no_scheme_base.get(base) {
            out.extend(target_idxs.iter().copied());
        }
    }
}

/// Read-only lookup: extracts exact CDN `location` URLs belonging ONLY to `target_ids`
/// from cached JSON locators (`/assets/batch`, `/v2/asset`, `/assetid/`, `category == 29`).
/// Shared locator rows themselves are never deleted.
pub(crate) fn collect_target_locator_urls(
    store: &Store,
    entries: &[Entry],
    target_ids: &[u64],
) -> Vec<String> {
    if target_ids.is_empty() || entries.is_empty() {
        return Vec::new();
    }
    let mut batch_locations: HashMap<String, Vec<String>> = HashMap::new();
    for e in entries {
        let url_l = e.url.to_ascii_lowercase();
        let is_locator = url_l.contains("/assets/batch")
            || url_l.contains("/v2/asset")
            || url_l.contains("/assetid/")
            || e.category == 29
            || e.kind == "asset-map"
            || e.kind == "json";
        if is_locator && e.kind != "redirect" {
            if let Ok(raw_body) = store.read_body(&e.id) {
                let body = decompress_cached_body(&raw_body);
                if let Ok(val) = serde_json::from_slice::<Value>(&body) {
                    collect_batch_entry_locations(&val, &mut batch_locations);
                    collect_single_locator_json(&e.url, &val, &mut batch_locations);
                }
            }
        }
    }

    let mut out: Vec<String> = Vec::new();
    for &id in target_ids {
        if let Some(locs) = batch_locations.get(&id.to_string()) {
            for loc in locs {
                if !loc.contains("/rivals-override/") && !out.iter().any(|x| x == loc) {
                    out.push(loc.clone());
                }
            }
        }
        for e in entries {
            if (e.kind == "redirect" || (300..400).contains(&e.status))
                && url_matches_asset_id(&e.url, id)
            {
                if let Ok((_, Some(hdr))) = store.read_parsed(&e.id) {
                    if let Some(location) = extract_location_header(&hdr.headers) {
                        if !location.contains("/rivals-override/")
                            && !out.iter().any(|x| x == &location)
                        {
                            out.push(location);
                        }
                    }
                }
            }
        }
    }
    out
}

pub(crate) fn url_matches_any_location(entry_url: &str, locations: &[String]) -> bool {
    if entry_url.is_empty() || locations.is_empty() {
        return false;
    }
    let entry_no_scheme = strip_scheme(entry_url);
    let entry_base = cdn_base_key(entry_no_scheme);
    for loc in locations {
        if entry_url == loc {
            return true;
        }
        let loc_no_scheme = strip_scheme(loc);
        if entry_no_scheme == loc_no_scheme {
            return true;
        }
        if let (Some(eb), Some(lb)) = (entry_base, cdn_base_key(loc_no_scheme)) {
            if eb == lb {
                return true;
            }
        }
    }
    false
}

fn entry_compatible_for_id(entry: &Entry, body: &[u8], media_kind: TargetMediaKind) -> bool {
    if body.is_empty() {
        return false;
    }
    if body == crate::proxy::degenerate_filemesh_v2_bytes().as_slice()
        || body == crate::proxy::silent_wav_bytes().as_slice()
    {
        return false;
    }
    let verdict = integrity::body_verdict(body);
    let sniffed = format::sniff(body);
    match media_kind {
        TargetMediaKind::Mesh => {
            if entry.asset_type.is_some_and(|t| !matches!(t, 4 | 40)) {
                return false;
            }
            matches!(verdict, integrity::Verdict::Mesh)
        }
        TargetMediaKind::Audio => {
            if entry.asset_type.is_some_and(|t| t != 3) {
                return false;
            }
            if verdict.refused() {
                return false;
            }
            format::is_audio(sniffed) || format::is_audio(entry.kind)
        }
        TargetMediaKind::Image => {
            if entry.asset_type.is_some_and(|t| !matches!(t, 1 | 13)) {
                return false;
            }
            if verdict.refused() {
                return false;
            }
            format::is_image(sniffed) || format::is_image(entry.kind)
        }
    }
}

/// Resolves asset IDs directly from local `rbx-storage.db` URL records, cached `/assets/batch` + `/v2/asset` JSON maps
/// (including unwrapped category-29 asset-map entries), and 3xx redirect chains.
fn resolve_from_local_cache(
    store: &Store,
    entries: &[Entry],
    idmap: &mut IdMap,
    ids: &[u64],
    target_kinds: &HashMap<u64, TargetMediaKind>,
) -> bool {
    if ids.is_empty() || entries.is_empty() {
        return false;
    }

    let wanted_ids: HashSet<u64> = ids.iter().copied().collect();
    let mut by_url: HashMap<String, Vec<usize>> = HashMap::new();
    let mut by_no_scheme: HashMap<String, Vec<usize>> = HashMap::new();
    let mut by_no_scheme_base: HashMap<String, Vec<usize>> = HashMap::new();
    let mut by_header_id: HashMap<u64, Vec<usize>> = HashMap::new();
    let mut redirects: Vec<usize> = Vec::new();
    let mut batch_locations: HashMap<String, Vec<String>> = HashMap::new();

    for (i, e) in entries.iter().enumerate() {
        let url_l = e.url.to_ascii_lowercase();
        let is_locator = url_l.contains("/assets/batch")
            || url_l.contains("/v2/asset")
            || url_l.contains("/assetid/")
            || e.category == 29
            || e.kind == "asset-map"
            || e.kind == "json";

        if is_locator && e.kind != "redirect" {
            if let Ok(raw_body) = store.read_body(&e.id) {
                let body = decompress_cached_body(&raw_body);
                if let Ok(val) = serde_json::from_slice::<Value>(&body) {
                    collect_batch_entry_locations(&val, &mut batch_locations);
                    collect_single_locator_json(&e.url, &val, &mut batch_locations);
                }
            }
        }

        if !e.wrapped {
            continue;
        }
        if e.kind == "redirect" || (300..400).contains(&e.status) {
            redirects.push(i);
        } else if e.kind != "missing"
            && !e.url.is_empty()
            && !e.url.contains("/rivals-override/")
        {
            by_url.entry(e.url.clone()).or_default().push(i);
            let clean = strip_scheme(&e.url);
            by_no_scheme
                .entry(clean.to_string())
                .or_default()
                .push(i);
            if let Some(base) = cdn_base_key(clean) {
                by_no_scheme_base
                    .entry(base.to_string())
                    .or_default()
                    .push(i);
            }

            // Check Roblox-AssetId response header only if URL isn't already a locator
            if !url_matches_any_known(&e.url, &wanted_ids) && (format::is_audio(e.kind) || e.kind == "mesh" || e.asset_type.is_some()) {
                if let Ok((_, Some(hdr))) = store.read_parsed(&e.id) {
                    if let Some(hid) = extract_roblox_asset_id_header(&hdr.headers) {
                        if wanted_ids.contains(&hid) {
                            by_header_id.entry(hid).or_default().push(i);
                        }
                    }
                }
            }
        }
    }

    let mut dirty = false;
    for &id in ids {
        let mut matched_indices: Vec<usize> = Vec::new();

        // 1. Direct cache entry URL matching `?id=<id>` / `&id=<id>` / `/assetId/<id>`
        for (url, idxs) in &by_url {
            if url_matches_asset_id(url, id) {
                matched_indices.extend(idxs.iter().copied());
            }
        }

        // 1b. Direct header Roblox-AssetId match
        if let Some(hidxs) = by_header_id.get(&id) {
            matched_indices.extend(hidxs.iter().copied());
        }

        // 2. Follow 3xx redirect entries in rbx-storage.db (`assetdelivery.roblox.com/v1/asset/?id=<id>` -> CDN Location header)
        for &r_idx in &redirects {
            if !url_matches_asset_id(&entries[r_idx].url, id) {
                continue;
            }
            if let Ok((_, Some(hdr))) = store.read_parsed(&entries[r_idx].id) {
                if let Some(location) = extract_location_header(&hdr.headers) {
                    match_location_urls(
                        &location,
                        &by_url,
                        &by_no_scheme,
                        &by_no_scheme_base,
                        &mut matched_indices,
                    );
                }
            }
        }

        // 3. Follow cached `/assets/batch` and category-29 JSON mappings (`assetId`/`requestId` -> CDN `location` URLs)
        if let Some(locs) = batch_locations.get(&id.to_string()) {
            for loc in locs {
                match_location_urls(
                    loc,
                    &by_url,
                    &by_no_scheme,
                    &by_no_scheme_base,
                    &mut matched_indices,
                );
            }
        }

        matched_indices.sort_unstable();
        matched_indices.dedup();
        let media_kind = target_kinds
            .get(&id)
            .copied()
            .unwrap_or(TargetMediaKind::Image);
        for idx in matched_indices {
            if let Ok(body) = store.read_body(&entries[idx].id) {
                if !entry_compatible_for_id(&entries[idx], &body, media_kind) {
                    continue;
                }
                let mut fp = Fingerprint::of(&body);
                fp.texture = if media_kind == TargetMediaKind::Image {
                    texture::hash_of(store, &entries[idx])
                } else {
                    None
                };
                if idmap.add(id, fp) {
                    dirty = true;
                }
            }
        }
    }
    dirty
}

fn url_matches_any_known(url: &str, ids: &HashSet<u64>) -> bool {
    ids.iter().any(|&id| url_matches_asset_id(url, id))
}

struct Cache<'a> {
    store: &'a Store,
    entries: &'a [Entry],
    by_size: HashMap<u64, Vec<usize>>,
    md5s: HashMap<usize, String>,
    textures: Option<HashSet<String>>,
}

impl<'a> Cache<'a> {
    fn new(store: &'a Store, entries: &'a [Entry]) -> Self {
        let mut by_size: HashMap<u64, Vec<usize>> = HashMap::new();
        for (i, e) in entries.iter().enumerate() {
            if e.wrapped && e.kind != "redirect" {
                by_size.entry(e.body_len).or_default().push(i);
            }
        }
        Self {
            store,
            entries,
            by_size,
            md5s: HashMap::new(),
            textures: None,
        }
    }

    fn find(&mut self, fp: &Fingerprint) -> Option<usize> {
        let candidates = self.by_size.get(&fp.size)?.clone();
        for i in candidates {
            let md5 = match self.md5s.get(&i) {
                Some(m) => m.clone(),
                None => {
                    let body = self.store.read_body(&self.entries[i].id).ok()?;
                    let m = Fingerprint::of(&body).md5;
                    self.md5s.insert(i, m.clone());
                    m
                }
            };
            if md5 == fp.md5 {
                return Some(i);
            }
        }
        None
    }

    fn holds(&mut self, fp: &Fingerprint) -> bool {
        if self.find(fp).is_some() {
            return true;
        }
        let Some(hash) = &fp.texture else {
            return false;
        };
        let (store, entries) = (self.store, self.entries);
        self.textures
            .get_or_insert_with(|| {
                entries
                    .iter()
                    .filter_map(|e| texture::hash_of(store, e))
                    .collect()
            })
            .contains(hash)
    }

    fn completed(&mut self, fp: &Fingerprint) -> Option<Fingerprint> {
        if fp.texture.is_some() {
            return None;
        }
        let i = self.find(fp)?;
        let texture = texture::hash_of(self.store, &self.entries[i])?;
        Some(Fingerprint {
            texture: Some(texture),
            ..fp.clone()
        })
    }
}

fn parallel<T: Sync, R: Send>(items: &[T], job: impl Fn(&T) -> R + Sync) -> Vec<R> {
    if items.is_empty() {
        return Vec::new();
    }
    let chunk = ((items.len() + WORKERS - 1) / WORKERS).max(1);
    let job_ref = &job;
    std::thread::scope(|scope| {
        let handles: Vec<_> = items
            .chunks(chunk)
            .map(|part| scope.spawn(move || part.iter().map(job_ref).collect::<Vec<R>>()))
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().expect("lookup worker panicked"))
            .collect()
    })
}

/// Identifies unknown asset IDs locally from `rbx-storage.db` and remotely via AssetDelivery (DoH-pinned),
/// updating `idmap` without poisoning unresolved IDs. Returns `true` if `idmap` changed.
pub fn identify(store: &Store, entries: &[Entry], idmap: &mut IdMap, ids: &[u64]) -> bool {
    let empty_kinds = HashMap::new();
    identify_with_targets(store, entries, idmap, ids, &empty_kinds)
}

pub fn identify_with_mesh_targets(
    store: &Store,
    entries: &[Entry],
    idmap: &mut IdMap,
    ids: &[u64],
    mesh_ids: &HashSet<u64>,
) -> bool {
    let target_kinds: HashMap<u64, TargetMediaKind> = mesh_ids
        .iter()
        .map(|&id| (id, TargetMediaKind::Mesh))
        .collect();
    identify_with_targets(store, entries, idmap, ids, &target_kinds)
}

pub fn identify_with_targets(
    store: &Store,
    entries: &[Entry],
    idmap: &mut IdMap,
    ids: &[u64],
    target_kinds: &HashMap<u64, TargetMediaKind>,
) -> bool {
    let mut cache = Cache::new(store, entries);
    let mut unknown = Vec::new();
    let mut dirty = false;
    for &id in ids {
        let prints = idmap.assets.get(&id.to_string()).cloned().unwrap_or_default();
        let media_kind = target_kinds
            .get(&id)
            .copied()
            .unwrap_or(TargetMediaKind::Image);
        if media_kind == TargetMediaKind::Image {
            for fp in &prints {
                if let Some(completed) = cache.completed(fp) {
                    if idmap.add(id, completed) {
                        dirty = true;
                    }
                }
            }
        }
        if prints.is_empty() {
            unknown.push(id);
        }
    }
    if unknown.is_empty() {
        return dirty;
    }

    // Step 1: Resolve from local rbx-storage.db headers/redirects first (succeeds for private game audio!).
    if resolve_from_local_cache(store, entries, idmap, &unknown, target_kinds) {
        dirty = true;
    }

    let still_unknown: Vec<u64> = unknown
        .into_iter()
        .filter(|id| {
            idmap
                .assets
                .get(&id.to_string())
                .map_or(true, |v| v.is_empty())
        })
        .collect();
    if still_unknown.is_empty() {
        return dirty;
    }

    // Step 2: Query public AssetDelivery (direct + batch fallback) for remaining IDs.
    let fetched = parallel(&still_unknown, |&id| {
        let is_mesh = target_kinds
            .get(&id)
            .copied()
            .unwrap_or(TargetMediaKind::Image)
            == TargetMediaKind::Mesh;
        (id, fetch_for_cache(id, false, is_mesh))
    });
    let mut images = Vec::new();
    for (id, result) in fetched {
        if let Ok(Fetched::Body(body)) = result {
            if body.is_empty() {
                continue;
            }
            let media_kind = target_kinds
                .get(&id)
                .copied()
                .unwrap_or(TargetMediaKind::Image);
            let verdict = integrity::body_verdict(&body);
            let sniffed = format::sniff(&body);
            let compatible = match media_kind {
                TargetMediaKind::Mesh => matches!(verdict, integrity::Verdict::Mesh),
                TargetMediaKind::Audio => !verdict.refused() && format::is_audio(sniffed),
                TargetMediaKind::Image => !verdict.refused() && format::is_image(sniffed),
            };
            if !compatible {
                continue;
            }
            let mut fp = Fingerprint::of(&body);
            if media_kind != TargetMediaKind::Image {
                fp.texture = None;
            }
            let cached = cache.holds(&fp);
            if media_kind == TargetMediaKind::Image && !cached && format::is_image(sniffed) {
                images.push((id, fp));
            } else if idmap.add(id, fp) {
                dirty = true;
            }
        }
    }

    for ((id, original), result) in parallel(&images, |(id, original)| {
        ((*id, original.clone()), fetch_for_cache(*id, true, false))
    }) {
        match result {
            Ok(Fetched::Body(body)) => {
                if integrity::body_verdict(&body).refused()
                    || !format::is_image(format::sniff(&body))
                {
                    if idmap.add(id, original) {
                        dirty = true;
                    }
                    continue;
                }
                let pack = Fingerprint::of(&body);
                if idmap.add(id, original) {
                    dirty = true;
                }
                if idmap.add(id, pack) {
                    dirty = true;
                }
            }
            _ => {
                if idmap.add(id, original) {
                    dirty = true;
                }
            }
        }
    }
    dirty
}

/// Fast incremental resolver used by the background watcher on newly written cache entries only.
pub fn resolve_written_locally(
    store: &Store,
    written: &[Entry],
    idmap: &mut IdMap,
    ids: &[u64],
    target_kinds: &HashMap<u64, TargetMediaKind>,
) -> bool {
    let missing: Vec<u64> = ids
        .iter()
        .copied()
        .filter(|id| {
            idmap
                .assets
                .get(&id.to_string())
                .map_or(true, |v| v.is_empty())
        })
        .collect();
    if missing.is_empty() || written.is_empty() {
        return false;
    }
    resolve_from_local_cache(store, written, idmap, &missing, target_kinds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cdn_base_key_rejects_contentdelivery_and_query_hash_urls() {
        assert_eq!(
            cdn_base_key("contentdelivery.roblox.com/v1/content?hash=abc123def456"),
            None
        );
        assert_eq!(
            cdn_base_key("contentdelivery.roblox.com/v1/content?contentHash=abc123def456"),
            None
        );
        assert_eq!(
            cdn_base_key("assetdelivery.roblox.com/v1/asset/?id=12307734932"),
            None
        );
        assert_eq!(
            cdn_base_key("fts.rbxcdn.com/v2/sc0/1439b50bf4bcb5db340eab8693349d9a?expiry=123&sig=abc"),
            Some("fts.rbxcdn.com/v2/sc0/1439b50bf4bcb5db340eab8693349d9a")
        );
    }

    #[test]
    fn entry_compatible_for_id_isolates_media_kinds() {
        let base_entry = Entry {
            id: [0u8; 16],
            id_hex: String::new(),
            size: 16,
            hits: 0,
            atime: 0,
            category: 0,
            ttl: 0,
            inline: true,
            kind: "binary",
            wrapped: true,
            url: String::new(),
            status: 200,
            asset_type: None,
            body_len: 16,
        };
        let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR";
        let ogg_bytes = b"OggS\x00\x02\x00\x00";
        let mesh_bytes = b"version 2.00\n\x0c\x00";
        let model_bytes = br#"<roblox version="4"><Item class="Part"></Item></roblox>"#;

        assert!(entry_compatible_for_id(
            &Entry { kind: "png", asset_type: Some(1), ..base_entry.clone() },
            png_bytes,
            TargetMediaKind::Image
        ));
        assert!(!entry_compatible_for_id(
            &Entry { kind: "ogg", asset_type: Some(3), ..base_entry.clone() },
            ogg_bytes,
            TargetMediaKind::Image
        ));
        assert!(entry_compatible_for_id(
            &Entry { kind: "ogg", asset_type: Some(3), ..base_entry.clone() },
            ogg_bytes,
            TargetMediaKind::Audio
        ));
        assert!(!entry_compatible_for_id(
            &Entry { kind: "png", asset_type: Some(1), ..base_entry.clone() },
            png_bytes,
            TargetMediaKind::Audio
        ));
        assert!(entry_compatible_for_id(
            &Entry { kind: "mesh", asset_type: Some(4), ..base_entry.clone() },
            mesh_bytes,
            TargetMediaKind::Mesh
        ));
        assert!(!entry_compatible_for_id(
            &Entry { kind: "rbxmx", asset_type: Some(10), ..base_entry },
            model_bytes,
            TargetMediaKind::Mesh
        ));
    }

    #[test]
    fn url_matches_any_location_matches_signed_cdn_hash_safely() {
        let locs = vec![
            "https://fts.rbxcdn.com/v2/sc6/46e6a02493d027a62cc5e9b8b387fe34?encoding=gzip&__token__=aaa"
                .to_string(),
        ];
        assert!(url_matches_any_location(
            "https://fts.rbxcdn.com/v2/sc6/46e6a02493d027a62cc5e9b8b387fe34?encoding=gzip&__token__=bbb",
            &locs
        ));
        assert!(!url_matches_any_location(
            "https://fts.rbxcdn.com/v2/sc5/21e8d2f09806ea6c6a193061578f5bc9?encoding=gzip&__token__=bbb",
            &locs
        ));
        assert!(!url_matches_any_location(
            "https://contentdelivery.roblox.com/v1/content?hash=abc123def456",
            &locs
        ));
    }
}
