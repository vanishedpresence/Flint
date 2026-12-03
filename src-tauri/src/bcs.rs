use crate::rbx_cache;
use crate::servers::{build_rivals_uri, launch_roblox_uri, JoinServerResponse, RIVALS_PLACE_ID};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};

pub const RIVALS_PLACE_ID_NUM: u64 = 17625359962;
pub const RIVALS_UNIVERSE_ID_NUM: u64 = 6035872082;
#[cfg(windows)]
const FLINT_TOAST_AUMID: &str = "Flint.Desktop";

/// Complete 38 Bounty Charms roster sourced from https://robloxrivals.fandom.com/wiki/Charms
pub const BOUNTY_CHARM_CREATORS: [(&str, &str, &str); 38] = [
    ("8sty", "8sty", "Content Creator"),
    ("Applino", "RealApplino", "Content Creator"),
    ("atorix", "a2rix", "Content Creator"),
    ("Bandites", "Bandites", "Content Creator"),
    ("Blizmid", "Blizmid", "Content Creator"),
    ("BobbVX", "BobbVX", "Content Creator"),
    ("Brian1KB", "Brian1KB", "Content Creator"),
    ("CarbonMeister", "CarbonMeister", "Content Creator"),
    ("Chex", "chexworldwide", "Content Creator"),
    ("Cruz", "ReallyCruz", "Content Creator"),
    ("D_reamz", "D_reamz", "Content Creator"),
    ("Darktru", "AtDarkTru", "Content Creator"),
    ("DV", "DVwastaken", "Content Creator"),
    ("elixir", "SniperDude9167", "Content Creator"),
    ("enriquebruv", "enriquebruv", "Content Creator"),
    ("GreatGuyBoom", "GreatGuyBoom", "Content Creator"),
    ("Hoopie", "EHoopie", "Content Creator"),
    ("hoppy819", "h0ppy819", "Content Creator"),
    ("KaiM", "KaiMemory", "Content Creator"),
    ("Karful", "Karfulol", "Content Creator"),
    ("Kashy", "kashycod", "Content Creator"),
    ("Kaye", "swaglord_KAYE", "Content Creator"),
    ("Khayri", "Khxyri", "Content Creator"),
    ("Milo", "YT_MiloBlox", "Content Creator"),
    ("MiniBloxia", "SubToMiniBloxia", "Content Creator"),
    ("Mixedify", "mixedify", "Content Creator"),
    ("Mud", "DunkinMud", "Content Creator"),
    ("nekoanims", "nekoanims", "Developer"),
    ("Nosniy", "Nosniy", "Developer"),
    ("oPixel", "PixelCat5", "Content Creator"),
    ("philhood", "philhood", "Content Creator"),
    ("SenseiWarrior", "SenseiWarrior", "Developer"),
    ("ShadowTrojan", "ShadowTrojan", "Developer"),
    ("SharkTactics", "SharkTactics", "Content Creator"),
    ("Stefan", "StefanBloxxxxx", "Content Creator"),
    ("TanqR", "TanqR", "Content Creator"),
    ("viecti", "viecti", "Content Creator"),
    ("WE1RD", "its_WE1RD", "Content Creator"),
];

#[derive(Debug, Clone)]
pub struct CachedIdentity {
    pub user_id: u64,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub expires_at: Instant,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BcsCreatorState {
    pub charm_name: String,
    pub username: String,
    pub role: String,
    pub user_id: Option<u64>,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub status: String,
    pub status_label: String,
    pub game_name: Option<String>,
    pub place_id: Option<String>,
    pub job_id: Option<String>,
    pub joinable: bool,
    pub last_updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BcsCounts {
    pub in_rivals: usize,
    pub in_other_game: usize,
    pub online: usize,
    pub offline: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BcsScanResponse {
    pub creators: Vec<BcsCreatorState>,
    pub checked_at: String,
    pub counts: BcsCounts,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BcsNotificationItem {
    pub id: String,
    pub charm_name: String,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub user_id: Option<u64>,
    pub job_id: Option<String>,
    pub joinable: bool,
    pub detected_at: String,
    #[serde(default)]
    pub read: bool,
    #[serde(default)]
    pub is_test: Option<bool>,
}

pub struct BcsWatchConfig {
    pub enabled: bool,
    pub custom_usernames: Vec<String>,
    pub muted_usernames: HashSet<String>,
}

pub struct BcsMonitorState {
    pub identity_cache: Mutex<HashMap<String, CachedIdentity>>,
    pub watch_config: Mutex<BcsWatchConfig>,
}

impl BcsMonitorState {
    pub fn new() -> Self {
        Self {
            identity_cache: Mutex::new(HashMap::new()),
            watch_config: Mutex::new(BcsWatchConfig {
                enabled: true,
                custom_usernames: Vec::new(),
                muted_usernames: HashSet::new(),
            }),
        }
    }
}

fn is_valid_handle(raw: &str) -> bool {
    let len = raw.len();
    (3..=20).contains(&len) && raw.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn status_rank(status: &str) -> u8 {
    match status {
        "in_rivals" => 0,
        "in_other_game" => 1,
        "online" => 2,
        _ => 3,
    }
}

fn parse_job_id_from_protocol_uri(raw: &str) -> Option<String> {
    let query = raw.split_once('?')?.1;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=')?;
        if k.eq_ignore_ascii_case("jobid") {
            let clean: String = v
                .trim()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect();
            if !clean.is_empty() {
                return Some(clean);
            }
        }
    }
    None
}

/// Handles `--bcs-quick-join <flint://quickjoin?jobId=...>` invocations from Windows native toast buttons
/// BEFORE single-instance mutex checks so no "Another process running" dialog appears.
pub fn handle_bcs_quick_join_cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    let idx = args.iter().position(|a| a == "--bcs-quick-join")?;
    let job_id = args
        .get(idx + 1)
        .and_then(|uri| parse_job_id_from_protocol_uri(uri));

    if let Ok(uri) = build_rivals_uri(job_id.as_deref(), None) {
        if rbx_cache::store::close_player() {
            std::thread::sleep(Duration::from_millis(350));
        }
        let _ = launch_roblox_uri(&uri);
    }
    Some(0)
}

#[cfg(windows)]
fn ensure_windows_toast_registration() {
    static REGISTERED: OnceLock<()> = OnceLock::new();
    REGISTERED.get_or_init(|| {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        let exe_str = exe.display().to_string();

        // Register unpackaged AppUserModelId for Windows native Action Center / Toast notifications
        let aumid_key = format!(r"HKCU\Software\Classes\AppUserModelId\{}", FLINT_TOAST_AUMID);
        let _ = Command::new("reg.exe")
            .args([
                "add",
                &aumid_key,
                "/v",
                "DisplayName",
                "/t",
                "REG_SZ",
                "/d",
                "Flint",
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        let _ = Command::new("reg.exe")
            .args([
                "add",
                &aumid_key,
                "/v",
                "ShowInSettings",
                "/t",
                "REG_DWORD",
                "/d",
                "1",
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        // Register flint:// protocol handler so clicking Quick Join inside the Windows toast
        // invokes Flint cleanly without blocking on the single-instance lock.
        let _ = Command::new("reg.exe")
            .args([
                "add",
                r"HKCU\Software\Classes\flint",
                "/ve",
                "/t",
                "REG_SZ",
                "/d",
                "URL:Flint Protocol",
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        let _ = Command::new("reg.exe")
            .args([
                "add",
                r"HKCU\Software\Classes\flint",
                "/v",
                "URL Protocol",
                "/t",
                "REG_SZ",
                "/d",
                "",
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        let cmd_val = format!("\"{}\" --bcs-quick-join \"%1\"", exe_str);
        let _ = Command::new("reg.exe")
            .args([
                "add",
                r"HKCU\Software\Classes\flint\shell\open\command",
                "/ve",
                "/t",
                "REG_SZ",
                "/d",
                &cmd_val,
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    });
}

#[cfg(windows)]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(windows)]
fn download_avatar_to_temp(alert: &BcsNotificationItem) -> Option<String> {
    let url = alert.avatar_url.as_deref()?.trim();
    if !url.starts_with("https://") {
        return None;
    }
    let key: String = alert
        .username
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    let cache_dir = std::env::temp_dir().join("FlintBcsAvatars");
    let _ = std::fs::create_dir_all(&cache_dir);
    let path = cache_dir.join(format!("{}.png", if key.is_empty() { "creator" } else { &key }));

    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 100 {
            return Some(path.display().to_string());
        }
    }

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .ok()?;
    let resp = client.get(url).send().ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().ok()?;
    if bytes.is_empty() {
        return None;
    }
    std::fs::write(&path, &bytes).ok()?;
    Some(path.display().to_string())
}

#[cfg(windows)]
fn encode_powershell_utf16_b64(script: &str) -> String {
    let utf16: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    BASE64.encode(utf16)
}

#[cfg(windows)]
pub fn dispatch_windows_native_toast(alert: &BcsNotificationItem) {
    let alert_cloned = alert.clone();
    std::thread::spawn(move || {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        ensure_windows_toast_registration();

        let protocol_uri = match alert_cloned
            .job_id
            .as_deref()
            .filter(|s| !s.is_empty() && alert_cloned.joinable)
        {
            Some(job) => format!("flint://quickjoin?jobId={}", job),
            None => "flint://quickjoin".to_string(),
        };

        let title = if alert_cloned.is_test.unwrap_or(false) {
            format!("{} is in RIVALS! (Test)", alert_cloned.charm_name)
        } else {
            format!("{} joined RIVALS!", alert_cloned.charm_name)
        };
        let body = if alert_cloned.joinable && alert_cloned.job_id.is_some() {
            format!(
                "@{} ({}) is in an open RIVALS server. Click Quick Join to hop straight in.",
                alert_cloned.username, alert_cloned.display_name
            )
        } else {
            format!(
                "@{} ({}) launched RIVALS (joins restricted). Click Quick Join to launch RIVALS.",
                alert_cloned.username, alert_cloned.display_name
            )
        };

        let avatar_tag = download_avatar_to_temp(&alert_cloned)
            .map(|p| {
                let file_uri = format!("file:///{}", p.replace('\\', "/"));
                format!(
                    "<image placement=\"appLogoOverride\" hint-crop=\"circle\" src=\"{}\"/>",
                    xml_escape(&file_uri)
                )
            })
            .unwrap_or_default();

        let xml_payload = format!(
            "<toast duration=\"short\" activationType=\"protocol\" launch=\"{uri}\"><visual><binding template=\"ToastGeneric\"><text>{title}</text><text>{body}</text>{avatar}</binding></visual><actions><action content=\"Quick Join\" arguments=\"{uri}\" activationType=\"protocol\"/></actions></toast>",
            uri = xml_escape(&protocol_uri),
            title = xml_escape(&title),
            body = xml_escape(&body),
            avatar = avatar_tag
        );

        let xml_b64 = BASE64.encode(xml_payload.as_bytes());
        let ps_script = format!(
            r#"
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null
$xmlStr = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{xml_b64}'))
$doc = New-Object Windows.Data.Xml.Dom.XmlDocument
$doc.LoadXml($xmlStr)
$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)
$toast.ExpirationTime = [System.DateTimeOffset]::Now.AddSeconds(7)
try {{
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{aumid}').Show($toast)
}} catch {{
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}}\WindowsPowerShell\v1.0\powershell.exe').Show($toast)
}}
"#,
            xml_b64 = xml_b64,
            aumid = FLINT_TOAST_AUMID
        );

        let encoded = encode_powershell_utf16_b64(&ps_script);
        let _ = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-EncodedCommand",
                &encoded,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    });
}

#[cfg(not(windows))]
pub fn dispatch_windows_native_toast(_alert: &BcsNotificationItem) {}

fn scan_bcs_blocking(
    state: &BcsMonitorState,
    custom_usernames: Vec<String>,
) -> Result<BcsScanResponse, String> {
    let mut seeds: Vec<(String, String, String)> = BOUNTY_CHARM_CREATORS
        .iter()
        .map(|(charm, uname, role)| (charm.to_string(), uname.to_string(), role.to_string()))
        .collect();
    let mut seen: HashSet<String> = seeds.iter().map(|(_, u, _)| u.to_ascii_lowercase()).collect();

    for raw in custom_usernames {
        let clean = raw.trim().trim_start_matches('@').trim();
        if is_valid_handle(clean) && seen.insert(clean.to_ascii_lowercase()) {
            seeds.push((clean.to_string(), clean.to_string(), "Custom".to_string()));
        }
    }

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(7))
        .user_agent("Flint/2.0 (Roblox RIVALS Studio)")
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let now = Instant::now();
    let missing_usernames: Vec<String> = {
        let guard = state
            .identity_cache
            .lock()
            .map_err(|_| "BCS lock error".to_string())?;
        seeds
            .iter()
            .filter_map(|(_, uname, _)| {
                let k = uname.to_ascii_lowercase();
                match guard.get(&k) {
                    Some(c) if c.expires_at > now => None,
                    _ => Some(uname.clone()),
                }
            })
            .collect()
    };

    for chunk in missing_usernames.chunks(50) {
        let payload = serde_json::json!({
            "usernames": chunk,
            "excludeBannedUsers": false
        });
        if let Ok(resp) = client
            .post("https://users.roblox.com/v1/usernames/users")
            .json(&payload)
            .send()
        {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>() {
                    if let Some(arr) = val.get("data").and_then(|v| v.as_array()) {
                        if let Ok(mut cache) = state.identity_cache.lock() {
                            for row in arr {
                                let Some(uid) = row.get("id").and_then(|v| v.as_u64()) else {
                                    continue;
                                };
                                let Some(name) = row.get("name").and_then(|v| v.as_str()) else {
                                    continue;
                                };
                                let req_name = row
                                    .get("requestedUsername")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or(name);
                                let disp = row
                                    .get("displayName")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or(name);
                                let key = req_name.to_ascii_lowercase();
                                let prev_avatar =
                                    cache.get(&key).and_then(|c| c.avatar_url.clone());
                                cache.insert(
                                    key,
                                    CachedIdentity {
                                        user_id: uid,
                                        username: name.to_string(),
                                        display_name: disp.to_string(),
                                        avatar_url: prev_avatar,
                                        expires_at: Instant::now() + Duration::from_secs(1800),
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    let need_avatar_ids: Vec<u64> = {
        let guard = state
            .identity_cache
            .lock()
            .map_err(|_| "BCS lock error".to_string())?;
        seeds
            .iter()
            .filter_map(|(_, uname, _)| {
                guard
                    .get(&uname.to_ascii_lowercase())
                    .filter(|c| c.user_id > 0 && c.avatar_url.is_none())
                    .map(|c| c.user_id)
            })
            .collect()
    };

    for chunk in need_avatar_ids.chunks(50) {
        let id_csv = chunk
            .iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let url = format!(
            "https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds={}&size=150x150&format=Png&isCircular=false",
            id_csv
        );
        if let Ok(resp) = client.get(&url).send() {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>() {
                    if let Some(items) = val.get("data").and_then(|v| v.as_array()) {
                        if let Ok(mut cache) = state.identity_cache.lock() {
                            for item in items {
                                let Some(tid) = item.get("targetId").and_then(|v| v.as_u64()) else {
                                    continue;
                                };
                                let Some(img) = item.get("imageUrl").and_then(|v| v.as_str()) else {
                                    continue;
                                };
                                for entry in cache.values_mut() {
                                    if entry.user_id == tid {
                                        entry.avatar_url = Some(img.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let all_ids: Vec<u64> = {
        let guard = state
            .identity_cache
            .lock()
            .map_err(|_| "BCS lock error".to_string())?;
        seeds
            .iter()
            .filter_map(|(_, uname, _)| {
                guard
                    .get(&uname.to_ascii_lowercase())
                    .map(|c| c.user_id)
                    .filter(|id| *id > 0)
            })
            .collect()
    };

    let mut presence_by_id: HashMap<u64, Value> = HashMap::new();
    let mut presence_error: Option<String> = None;

    for chunk in all_ids.chunks(50) {
        let body = serde_json::json!({ "userIds": chunk });
        match client
            .post("https://presence.roblox.com/v1/presence/users")
            .json(&body)
            .send()
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(val) = resp.json::<Value>() {
                    if let Some(arr) = val.get("userPresences").and_then(|v| v.as_array()) {
                        for item in arr {
                            if let Some(uid) = item.get("userId").and_then(|v| v.as_u64()) {
                                presence_by_id.insert(uid, item.clone());
                            }
                        }
                    }
                }
            }
            Ok(resp) => {
                presence_error = Some(format!(
                    "Roblox Presence API returned HTTP {}",
                    resp.status().as_u16()
                ));
            }
            Err(_) => {
                presence_error = Some("Timed out querying Roblox Presence API.".to_string());
            }
        }
    }

    let checked_at = chrono_iso_now();
    let cache_snapshot = state
        .identity_cache
        .lock()
        .map_err(|_| "BCS lock error".to_string())?
        .clone();

    let mut creators: Vec<BcsCreatorState> = Vec::with_capacity(seeds.len());
    let mut in_rivals = 0usize;
    let mut in_other_game = 0usize;
    let mut online = 0usize;
    let mut offline = 0usize;

    for (charm_name, seed_username, role) in seeds {
        let cached = cache_snapshot.get(&seed_username.to_ascii_lowercase());
        let uid = cached.map(|c| c.user_id);
        let username = cached
            .map(|c| c.username.clone())
            .unwrap_or_else(|| seed_username.clone());
        let display_name = cached
            .map(|c| c.display_name.clone())
            .unwrap_or_else(|| seed_username.clone());
        let avatar_url = cached.and_then(|c| c.avatar_url.clone());

        let (status, status_label, game_name, place_id, job_id, joinable) =
            match uid.and_then(|id| presence_by_id.get(&id)) {
                Some(p) => {
                    let ptype = p
                        .get("userPresenceType")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    let pid = p.get("placeId").and_then(|v| v.as_u64()).unwrap_or(0);
                    let root_pid = p.get("rootPlaceId").and_then(|v| v.as_u64()).unwrap_or(0);
                    let univ_id = p.get("universeId").and_then(|v| v.as_u64()).unwrap_or(0);
                    let raw_job = p
                        .get("gameId")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from);
                    let last_loc = p
                        .get("lastLocation")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && *s != "Website")
                        .map(String::from);

                    if ptype == 2 {
                        let is_rivals = pid == RIVALS_PLACE_ID_NUM
                            || root_pid == RIVALS_PLACE_ID_NUM
                            || univ_id == RIVALS_UNIVERSE_ID_NUM;
                        if is_rivals {
                            in_rivals += 1;
                            let can_join = raw_job.is_some();
                            (
                                "in_rivals".to_string(),
                                "In Game (RIVALS)".to_string(),
                                Some("RIVALS".to_string()),
                                Some(RIVALS_PLACE_ID_NUM.to_string()),
                                raw_job,
                                can_join,
                            )
                        } else {
                            in_other_game += 1;
                            let other_place = if pid > 0 {
                                Some(pid.to_string())
                            } else if root_pid > 0 {
                                Some(root_pid.to_string())
                            } else {
                                None
                            };
                            (
                                "in_other_game".to_string(),
                                "In other game".to_string(),
                                last_loc,
                                other_place,
                                raw_job,
                                false,
                            )
                        }
                    } else if ptype == 1 || ptype == 3 {
                        online += 1;
                        let lbl = if ptype == 3 {
                            "Online (Studio)"
                        } else {
                            "Online"
                        };
                        (
                            "online".to_string(),
                            lbl.to_string(),
                            None,
                            None,
                            None,
                            false,
                        )
                    } else {
                        offline += 1;
                        (
                            "offline".to_string(),
                            "Offline".to_string(),
                            None,
                            None,
                            None,
                            false,
                        )
                    }
                }
                None => {
                    offline += 1;
                    (
                        "offline".to_string(),
                        "Offline".to_string(),
                        None,
                        None,
                        None,
                        false,
                    )
                }
            };

        creators.push(BcsCreatorState {
            charm_name,
            username,
            role,
            user_id: uid,
            display_name,
            avatar_url,
            status,
            status_label,
            game_name,
            place_id,
            job_id,
            joinable,
            last_updated_at: checked_at.clone(),
        });
    }

    creators.sort_by(|a, b| {
        status_rank(&a.status)
            .cmp(&status_rank(&b.status))
            .then_with(|| {
                if a.status == "in_rivals" {
                    b.joinable.cmp(&a.joinable)
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| {
                a.charm_name
                    .to_ascii_lowercase()
                    .cmp(&b.charm_name.to_ascii_lowercase())
            })
    });

    Ok(BcsScanResponse {
        creators,
        checked_at,
        counts: BcsCounts {
            in_rivals,
            in_other_game,
            online,
            offline,
        },
        error: presence_error,
    })
}

fn chrono_iso_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{}", secs)
}

#[tauri::command]
pub async fn scan_bounty_creators(
    custom_usernames: Option<Vec<String>>,
    state: State<'_, Arc<BcsMonitorState>>,
) -> Result<BcsScanResponse, String> {
    let custom = custom_usernames.unwrap_or_default();
    let shared = state.inner().clone();
    tokio::task::spawn_blocking(move || scan_bcs_blocking(&shared, custom))
        .await
        .map_err(|e| format!("BCS scan thread error: {}", e))?
}

#[tauri::command]
pub async fn bcs_quick_join(
    job_id: Option<String>,
    close_existing: Option<bool>,
) -> Result<JoinServerResponse, String> {
    let clean_job = job_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let uri = build_rivals_uri(clean_job, None)?;

    if close_existing.unwrap_or(true) {
        let closed = rbx_cache::store::close_player();
        if closed {
            std::thread::sleep(Duration::from_millis(350));
        }
    }

    launch_roblox_uri(&uri)?;
    Ok(JoinServerResponse {
        launched: true,
        uri,
        message: if let Some(job) = clean_job {
            format!("Quick-joining RIVALS server {}...", job)
        } else {
            format!("Launching ROBLOX RIVALS ({})...", RIVALS_PLACE_ID)
        },
    })
}

#[tauri::command]
pub fn show_bcs_windows_notification(
    alert: BcsNotificationItem,
    _app: AppHandle,
) -> Result<(), String> {
    dispatch_windows_native_toast(&alert);
    Ok(())
}

#[tauri::command]
pub fn update_bcs_watch_config(
    enabled: bool,
    custom_usernames: Vec<String>,
    muted_usernames: Vec<String>,
    state: State<'_, Arc<BcsMonitorState>>,
) -> Result<(), String> {
    if let Ok(mut cfg) = state.watch_config.lock() {
        cfg.enabled = enabled;
        cfg.custom_usernames = custom_usernames;
        cfg.muted_usernames = muted_usernames
            .into_iter()
            .map(|u| u.trim().to_ascii_lowercase())
            .collect();
    }
    Ok(())
}

/// Spawns background BCS watcher so native Windows toast notifications fire even when minimized to tray.
pub fn spawn_bcs_watcher(app: AppHandle, state: Arc<BcsMonitorState>, shutdown: Arc<AtomicBool>) {
    tauri::async_runtime::spawn(async move {
        let mut prev_statuses: HashMap<String, String> = HashMap::new();
        let mut initialized = false;

        loop {
            for _ in 0..25 {
                if shutdown.load(Ordering::Relaxed) {
                    return;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            if shutdown.load(Ordering::Relaxed) {
                return;
            }

            let (enabled, custom, muted) = match state.watch_config.lock() {
                Ok(cfg) => (
                    cfg.enabled,
                    cfg.custom_usernames.clone(),
                    cfg.muted_usernames.clone(),
                ),
                Err(_) => continue,
            };

            if !enabled {
                continue;
            }

            let shared = state.clone();
            let Ok(Ok(res)) = tokio::task::spawn_blocking(move || scan_bcs_blocking(&shared, custom)).await
            else {
                continue;
            };
            if shutdown.load(Ordering::Relaxed) {
                return;
            }

            let mut next_statuses: HashMap<String, String> = HashMap::new();
            let mut newest_alert: Option<BcsNotificationItem> = None;

            for c in &res.creators {
                let key = c.username.to_ascii_lowercase();
                next_statuses.insert(key.clone(), c.status.clone());
                if initialized && c.status == "in_rivals" {
                    let was_in_rivals = prev_statuses
                        .get(&key)
                        .is_some_and(|s| s == "in_rivals");
                    if !was_in_rivals && !muted.contains(&key) && newest_alert.is_none() {
                        newest_alert = Some(BcsNotificationItem {
                            id: format!("bg-{}-{}", key, chrono_iso_now()),
                            charm_name: c.charm_name.clone(),
                            username: c.username.clone(),
                            display_name: c.display_name.clone(),
                            avatar_url: c.avatar_url.clone(),
                            user_id: c.user_id,
                            job_id: c.job_id.clone(),
                            joinable: c.joinable,
                            detected_at: res.checked_at.clone(),
                            read: false,
                            is_test: Some(false),
                        });
                    }
                }
            }

            initialized = true;
            prev_statuses = next_statuses;

            if shutdown.load(Ordering::Relaxed) {
                return;
            }
            if let Some(alert) = newest_alert {
                dispatch_windows_native_toast(&alert);
                if let Some(main_win) = app.get_webview_window("main") {
                    if let Ok(json) = serde_json::to_string(&alert) {
                        let script = format!(
                            "window.dispatchEvent(new CustomEvent('flint:bcs-alert', {{ detail: {} }}));",
                            json
                        );
                        let _ = main_win.eval(&script);
                    }
                }
            }
        }
    });
}
