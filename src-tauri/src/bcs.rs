use crate::rbx_cache;
use crate::servers::{build_rivals_uri_for_place, launch_roblox_uri, JoinServerResponse};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
#[cfg(windows)]
use tracing::warn;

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
    #[serde(default)]
    pub place_id: Option<String>,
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

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedBcsConfig {
    pub enabled: bool,
    #[serde(default)]
    pub custom_usernames: Vec<String>,
    #[serde(default)]
    pub muted_usernames: Vec<String>,
}

pub struct BcsMonitorState {
    pub identity_cache: Mutex<HashMap<String, CachedIdentity>>,
    pub watch_config: Mutex<BcsWatchConfig>,
    pub config_path: Option<PathBuf>,
    pub last_alerted: Mutex<HashMap<String, Instant>>,
    /// The user allowed the scan to use their Roblox app sign-in.
    pub use_login: std::sync::atomic::AtomicBool,
}

impl BcsMonitorState {
    pub fn new() -> Self {
        Self::with_config_path(None)
    }

    fn with_config_path(config_path: Option<PathBuf>) -> Self {
        Self {
            use_login: Default::default(),
            identity_cache: Mutex::new(HashMap::new()),
            watch_config: Mutex::new(BcsWatchConfig {
                enabled: true,
                custom_usernames: Vec::new(),
                muted_usernames: HashSet::new(),
            }),
            config_path,
            last_alerted: Mutex::new(HashMap::new()),
        }
    }

    pub fn load_or_new(data_dir: &Path) -> Self {
        let cfg_path = data_dir.join("bcs_config.json");
        let state = Self::with_config_path(Some(cfg_path.clone()));
        if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
            if let Ok(parsed) = serde_json::from_str::<PersistedBcsConfig>(&raw) {
                if let Ok(mut cfg) = state.watch_config.lock() {
                    cfg.enabled = parsed.enabled;
                    cfg.custom_usernames = parsed.custom_usernames;
                    cfg.muted_usernames = parsed
                        .muted_usernames
                        .into_iter()
                        .map(|u| u.trim().to_ascii_lowercase())
                        .filter(|u| !u.is_empty())
                        .collect();
                }
            }
        }
        state
    }

    fn save_config(&self) {
        let Some(ref cfg_path) = self.config_path else {
            return;
        };
        let payload = {
            let Ok(cfg) = self.watch_config.lock() else {
                return;
            };
            PersistedBcsConfig {
                enabled: cfg.enabled,
                custom_usernames: cfg.custom_usernames.clone(),
                muted_usernames: cfg.muted_usernames.iter().cloned().collect(),
            }
        };
        if let Some(parent) = cfg_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&payload) {
            let tmp = cfg_path.with_extension("json.tmp");
            if std::fs::write(&tmp, &json).is_ok() {
                if std::fs::rename(&tmp, cfg_path).is_err() {
                    let _ = std::fs::write(cfg_path, json);
                    let _ = std::fs::remove_file(&tmp);
                }
            }
        }
    }

    pub fn should_dispatch_toast(&self, username: &str, is_test: bool) -> bool {
        if is_test {
            return true;
        }
        let key = username.trim().to_ascii_lowercase();
        if key.is_empty() {
            return true;
        }
        let Ok(mut guard) = self.last_alerted.lock() else {
            return true;
        };
        let now = Instant::now();
        guard.retain(|_, ts| now.duration_since(*ts) < Duration::from_secs(90));
        if guard.contains_key(&key) {
            return false;
        }
        guard.insert(key, now);
        true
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

fn parse_protocol_param(raw: &str, key: &str) -> Option<String> {
    let query = raw.split_once('?')?.1;
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=')?;
        if k.eq_ignore_ascii_case(key) {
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

fn creator_profile_url(user_id: u64) -> String {
    format!("https://www.roblox.com/users/{}/profile", user_id)
}

/// Handles `--bcs-quick-join <flint://quickjoin?jobId=...&placeId=...>` invocations from Windows native toast buttons
/// BEFORE single-instance mutex checks so no "Another process running" dialog appears.
/// Never launches a random RIVALS server when `jobId` is absent.
pub fn handle_bcs_quick_join_cli() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    let idx = args.iter().position(|a| a == "--bcs-quick-join")?;
    let raw_uri = args.get(idx + 1).map(String::as_str).unwrap_or("");
    let job_id = parse_protocol_param(raw_uri, "jobId");
    let place_id = parse_protocol_param(raw_uri, "placeId");
    let user_id = parse_protocol_param(raw_uri, "userId").and_then(|s| s.parse::<u64>().ok());

    if let Some(ref job) = job_id {
        if let Ok(uri) = build_rivals_uri_for_place(place_id.as_deref(), Some(job), None) {
            if rbx_cache::store::close_player() {
                std::thread::sleep(Duration::from_millis(350));
            }
            let _ = launch_roblox_uri(&uri);
        }
    } else if let Some(uid) = user_id {
        let _ = launch_roblox_uri(&creator_profile_url(uid));
    }
    Some(0)
}

#[cfg(windows)]
fn encode_wide(s: &str) -> Vec<u16> {
    let mut wide: Vec<u16> = s.encode_utf16().collect();
    wide.push(0);
    wide
}

/// Registers Flint's explicit Windows AppUserModelID on the process early at startup and warms
/// the HKCU AppUserModelId + Start Menu shortcut in the background so Action Center delivers toasts
/// reliably even when Flint is minimized to tray or unfocused.
pub fn init_windows_toast_support() {
    #[cfg(windows)]
    {
        use libloading::Library;
        if let Ok(shell32) = unsafe { Library::new("shell32.dll") } {
            type SetAumidFn = unsafe extern "system" fn(*const u16) -> i32;
            if let Ok(set_aumid) =
                unsafe { shell32.get::<SetAumidFn>(b"SetCurrentProcessExplicitAppUserModelID\0") }
            {
                let wide = encode_wide(FLINT_TOAST_AUMID);
                let _ = unsafe { set_aumid(wide.as_ptr()) };
            }
            std::mem::forget(shell32);
        }
        std::thread::spawn(|| {
            ensure_windows_toast_registration();
        });
    }
}

/// Runs a hidden PowerShell script under the non-elevated desktop shell (explorer.exe) user token.
/// Because Flint runs as Administrator (`requireAdministrator`), Windows 10/11 silently blocks native
/// toast notifications sent directly from an elevated process; spawning the PowerShell notifier with
/// the interactive desktop shell's Medium-integrity primary token lets Action Center display toasts
/// normally when Flint is minimized, closed to tray, or in the background.
#[cfg(windows)]
fn run_powershell_hidden(ps_script: &str) {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let encoded = encode_powershell_utf16_b64(ps_script);
    if run_powershell_de_elevated_encoded(&encoded).is_ok() {
        return;
    }

    match Command::new("powershell.exe")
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
        .output()
    {
        Ok(out) if !out.status.success() => {
            let err = String::from_utf8_lossy(&out.stderr);
            warn!(
                "Windows toast PowerShell fallback exited with {:?}: {}",
                out.status.code(),
                err.trim()
            );
        }
        Err(e) => {
            warn!("Failed to spawn PowerShell for Windows toast: {}", e);
        }
        _ => {}
    }
}

#[cfg(windows)]
fn run_powershell_de_elevated_encoded(encoded_b64: &str) -> Result<(), String> {
    use libloading::Library;
    use std::ptr;

    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *const u16,
        lp_desktop: *const u16,
        lp_title: *const u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_count_chars: u32,
        dw_y_count_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *const u8,
        h_std_input: isize,
        h_std_output: isize,
        h_std_error: isize,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: isize,
        h_thread: isize,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    type GetShellWindowFn = unsafe extern "system" fn() -> isize;
    type GetWindowThreadProcessIdFn = unsafe extern "system" fn(isize, *mut u32) -> u32;
    type OpenProcessFn = unsafe extern "system" fn(u32, i32, u32) -> isize;
    type CloseHandleFn = unsafe extern "system" fn(isize) -> i32;
    type WaitForSingleObjectFn = unsafe extern "system" fn(isize, u32) -> u32;
    type GetExitCodeProcessFn = unsafe extern "system" fn(isize, *mut u32) -> i32;
    type OpenProcessTokenFn = unsafe extern "system" fn(isize, u32, *mut isize) -> i32;
    type DuplicateTokenExFn =
        unsafe extern "system" fn(isize, u32, *const u8, i32, i32, *mut isize) -> i32;
    type CreateProcessWithTokenWFn = unsafe extern "system" fn(
        isize,
        u32,
        *const u16,
        *mut u16,
        u32,
        *const u8,
        *const u16,
        *const StartupInfoW,
        *mut ProcessInformation,
    ) -> i32;

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const TOKEN_DUPLICATE: u32 = 0x0002;
    const TOKEN_QUERY: u32 = 0x0008;
    const MAXIMUM_ALLOWED: u32 = 0x0200_0000;
    const SECURITY_IMPERSONATION: i32 = 2;
    const TOKEN_PRIMARY: i32 = 1;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;

    let user32 = unsafe { Library::new("user32.dll") }.map_err(|e| e.to_string())?;
    let kernel32 = unsafe { Library::new("kernel32.dll") }.map_err(|e| e.to_string())?;
    let advapi32 = unsafe { Library::new("advapi32.dll") }.map_err(|e| e.to_string())?;

    unsafe {
        let get_shell_window = user32
            .get::<GetShellWindowFn>(b"GetShellWindow\0")
            .map_err(|e| e.to_string())?;
        let get_pid = user32
            .get::<GetWindowThreadProcessIdFn>(b"GetWindowThreadProcessId\0")
            .map_err(|e| e.to_string())?;
        let open_process = kernel32
            .get::<OpenProcessFn>(b"OpenProcess\0")
            .map_err(|e| e.to_string())?;
        let close_handle = kernel32
            .get::<CloseHandleFn>(b"CloseHandle\0")
            .map_err(|e| e.to_string())?;
        let wait_single = kernel32
            .get::<WaitForSingleObjectFn>(b"WaitForSingleObject\0")
            .map_err(|e| e.to_string())?;
        let get_exit_code = kernel32
            .get::<GetExitCodeProcessFn>(b"GetExitCodeProcess\0")
            .map_err(|e| e.to_string())?;
        let open_token = advapi32
            .get::<OpenProcessTokenFn>(b"OpenProcessToken\0")
            .map_err(|e| e.to_string())?;
        let dup_token = advapi32
            .get::<DuplicateTokenExFn>(b"DuplicateTokenEx\0")
            .map_err(|e| e.to_string())?;
        let create_proc_tok = advapi32
            .get::<CreateProcessWithTokenWFn>(b"CreateProcessWithTokenW\0")
            .map_err(|e| e.to_string())?;

        let hwnd = get_shell_window();
        if hwnd == 0 {
            return Err("No active desktop shell window".to_string());
        }
        let mut shell_pid: u32 = 0;
        get_pid(hwnd, &mut shell_pid);
        if shell_pid == 0 {
            return Err("Shell PID is 0".to_string());
        }

        let h_proc = open_process(PROCESS_QUERY_LIMITED_INFORMATION, 0, shell_pid);
        if h_proc == 0 {
            return Err("OpenProcess failed on shell".to_string());
        }

        let mut h_tok: isize = 0;
        let ok_tok = open_token(h_proc, TOKEN_DUPLICATE | TOKEN_QUERY, &mut h_tok);
        close_handle(h_proc);
        if ok_tok == 0 || h_tok == 0 {
            return Err("OpenProcessToken failed on shell".to_string());
        }

        let mut h_primary: isize = 0;
        let ok_dup = dup_token(
            h_tok,
            MAXIMUM_ALLOWED,
            ptr::null(),
            SECURITY_IMPERSONATION,
            TOKEN_PRIMARY,
            &mut h_primary,
        );
        close_handle(h_tok);
        if ok_dup == 0 || h_primary == 0 {
            return Err("DuplicateTokenEx failed".to_string());
        }

        let sys_root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let ps_path = sys_root
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let ps_app_wide = encode_wide(&ps_path.display().to_string());
        let cmd_str = format!(
            "\"{}\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand {}",
            ps_path.display(),
            encoded_b64
        );
        let mut cmd_wide = encode_wide(&cmd_str);
        let desktop_wide = encode_wide(r"winsta0\default");

        let mut si = std::mem::zeroed::<StartupInfoW>();
        si.cb = std::mem::size_of::<StartupInfoW>() as u32;
        si.lp_desktop = desktop_wide.as_ptr();
        si.dw_flags = STARTF_USESHOWWINDOW;
        si.w_show_window = 0;

        let mut pi = std::mem::zeroed::<ProcessInformation>();
        let ok_spawn = create_proc_tok(
            h_primary,
            0,
            ps_app_wide.as_ptr(),
            cmd_wide.as_mut_ptr(),
            CREATE_NO_WINDOW,
            ptr::null(),
            ptr::null(),
            &si,
            &mut pi,
        );
        close_handle(h_primary);

        if ok_spawn == 0 {
            return Err("CreateProcessWithTokenW failed".to_string());
        }

        let _ = wait_single(pi.h_process, 10_000);
        let mut exit_code: u32 = 0;
        let _ = get_exit_code(pi.h_process, &mut exit_code);
        close_handle(pi.h_thread);
        close_handle(pi.h_process);

        if exit_code != 0 {
            warn!("De-elevated PowerShell toast exited with code {}", exit_code);
        }
    }
    Ok(())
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

        // Persist Flint's toast icon PNG under LocalAppData for Action Center IconUri
        let data_dir = crate::cache::flint_data_dir();
        let _ = std::fs::create_dir_all(&data_dir);
        let icon_path = data_dir.join("flint_toast_icon.png");
        let _ = std::fs::write(&icon_path, include_bytes!("../icons/icon.png"));
        let icon_str = icon_path.display().to_string();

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
                "IconUri",
                "/t",
                "REG_SZ",
                "/d",
                &icon_str,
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

        // Create/update a Start Menu .lnk shortcut tagged with PKEY_AppUserModel_ID = Flint.Desktop
        // so Windows 10/11 Action Center recognizes Flint even when minimized or hidden to tray.
        let marker_path = data_dir.join("toast_lnk_v2.txt");
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let lnk_path = PathBuf::from(appdata)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs")
                .join("Flint.lnk");
            let needs_lnk = !lnk_path.exists()
                || std::fs::read_to_string(&marker_path)
                    .map(|s| s.trim() != exe_str)
                    .unwrap_or(true);
            if needs_lnk {
                let exe_b64 = BASE64.encode(exe_str.as_bytes());
                let lnk_b64 = BASE64.encode(lnk_path.display().to_string().as_bytes());
                let ps_lnk = format!(
                    r#"
$ErrorActionPreference = 'Stop'
$exe = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{exe_b64}'))
$lnk = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{lnk_b64}'))
$dir = [System.IO.Path]::GetDirectoryName($lnk)
if (-not (Test-Path $dir)) {{ New-Item -ItemType Directory -Path $dir -Force | Out-Null }}
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnk)
$sc.TargetPath = $exe
$sc.WorkingDirectory = [System.IO.Path]::GetDirectoryName($exe)
$sc.IconLocation = "$exe,0"
$sc.Save()

Add-Type -Language CSharp -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class FlintToastShortcut {{
    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore {{
        int GetCount(out uint cProps);
        int GetAt(uint iProp, out PROPERTYKEY pkey);
        int GetValue(ref PROPERTYKEY pkey, IntPtr pv);
        int SetValue(ref PROPERTYKEY pkey, ref PROPVARIANT pv);
        int Commit();
    }}
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PROPERTYKEY {{
        public Guid fmtid;
        public uint pid;
        public PROPERTYKEY(Guid id, uint p) {{ fmtid = id; pid = p; }}
    }}
    [StructLayout(LayoutKind.Explicit)]
    public struct PROPVARIANT {{
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public IntPtr ptr;
        [FieldOffset(16)] public ulong pad;
    }}
    public static void SetAppId(string linkPath, string appId) {{
        var t = Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046"));
        var link = Activator.CreateInstance(t);
        var pf = (IPersistFile)link;
        pf.Load(linkPath, 2);
        var ps = (IPropertyStore)link;
        var pk = new PROPERTYKEY(new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), 5);
        var pv = new PROPVARIANT();
        pv.vt = 31;
        pv.ptr = Marshal.StringToCoTaskMemUni(appId);
        try {{
            Marshal.ThrowExceptionForHR(ps.SetValue(ref pk, ref pv));
            Marshal.ThrowExceptionForHR(ps.Commit());
            pf.Save(linkPath, true);
        }} finally {{
            Marshal.FreeCoTaskMem(pv.ptr);
        }}
    }}
}}
"@
[FlintToastShortcut]::SetAppId($lnk, '{aumid}')
"#,
                    exe_b64 = exe_b64,
                    lnk_b64 = lnk_b64,
                    aumid = FLINT_TOAST_AUMID
                );
                run_powershell_hidden(&ps_lnk);
                if lnk_path.exists() {
                    let _ = std::fs::write(&marker_path, &exe_str);
                }
            }
        }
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
        ensure_windows_toast_registration();

        let protocol_uri = match alert_cloned
            .job_id
            .as_deref()
            .filter(|s| !s.is_empty() && alert_cloned.joinable)
        {
            Some(job) => match alert_cloned
                .place_id
                .as_deref()
                .filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
            {
                Some(pid) => format!("flint://quickjoin?jobId={}&placeId={}", job, pid),
                None => format!("flint://quickjoin?jobId={}", job),
            },
            None => match alert_cloned.user_id {
                Some(uid) if uid > 0 => format!("flint://quickjoin?userId={}", uid),
                _ => "flint://quickjoin".to_string(),
            },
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
                "@{} ({}) is in RIVALS (server ID hidden by Roblox). Click to open their profile.",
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
        let xml_payload_no_img = format!(
            "<toast duration=\"short\" activationType=\"protocol\" launch=\"{uri}\"><visual><binding template=\"ToastGeneric\"><text>{title}</text><text>{body}</text></binding></visual><actions><action content=\"Quick Join\" arguments=\"{uri}\" activationType=\"protocol\"/></actions></toast>",
            uri = xml_escape(&protocol_uri),
            title = xml_escape(&title),
            body = xml_escape(&body)
        );

        let xml_b64 = BASE64.encode(xml_payload.as_bytes());
        let xml_noimg_b64 = BASE64.encode(xml_payload_no_img.as_bytes());
        let ps_script = format!(
            r#"
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null
$xmlStr = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{xml_b64}'))
$xmlNoImg = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{xml_noimg_b64}'))
function Show-ToastXml([string]$rawXml, [string]$aumid) {{
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($rawXml)
  $t = [Windows.UI.Notifications.ToastNotification]::new($doc)
  $t.ExpirationTime = [System.DateTimeOffset]::Now.AddSeconds(7)
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($t)
}}
try {{
  Show-ToastXml $xmlStr '{aumid}'
}} catch {{
  try {{
    Show-ToastXml $xmlNoImg '{aumid}'
  }} catch {{
    Show-ToastXml $xmlNoImg '{{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}}\WindowsPowerShell\v1.0\powershell.exe'
  }}
}}
"#,
            xml_b64 = xml_b64,
            xml_noimg_b64 = xml_noimg_b64,
            aumid = FLINT_TOAST_AUMID
        );

        run_powershell_hidden(&ps_script);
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
        .user_agent("Flint/2.0 (Windows Desktop)")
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
    let login = state
        .use_login
        .load(std::sync::atomic::Ordering::Relaxed)
        .then(crate::roblox_login::cookie)
        .flatten();

    for chunk in all_ids.chunks(50) {
        let body = serde_json::json!({ "userIds": chunk });
        let mut request = client
            .post("https://presence.roblox.com/v1/presence/users")
            .json(&body);
        if let Some(cookie) = &login {
            request = request.header("Cookie", format!(".ROBLOSECURITY={cookie}"));
        }
        match request.send() {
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
                let code = resp.status().as_u16();
                presence_error = Some(if code == 401 {
                    if login.is_some() {
                        "Roblox did not accept your sign-in. Sign in again in the Roblox app.".to_string()
                    } else {
                        "Roblox only shows who is online to signed-in users. Turn on \"Use my Roblox sign-in\" in Settings.".to_string()
                    }
                } else {
                    format!("Roblox Presence API returned HTTP {}", code)
                });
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
                            let actual_place = if pid > 0 {
                                pid.to_string()
                            } else {
                                RIVALS_PLACE_ID_NUM.to_string()
                            };
                            (
                                "in_rivals".to_string(),
                                "In Game (RIVALS)".to_string(),
                                Some("RIVALS".to_string()),
                                Some(actual_place),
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
    use_login: Option<bool>,
    state: State<'_, Arc<BcsMonitorState>>,
) -> Result<BcsScanResponse, String> {
    state.use_login.store(
        use_login.unwrap_or(false),
        std::sync::atomic::Ordering::Relaxed,
    );
    let custom = custom_usernames.unwrap_or_default();
    let shared = state.inner().clone();
    tokio::task::spawn_blocking(move || scan_bcs_blocking(&shared, custom))
        .await
        .map_err(|e| format!("BCS scan thread error: {}", e))?
}

#[tauri::command]
pub async fn bcs_quick_join(
    job_id: Option<String>,
    place_id: Option<String>,
    user_id: Option<u64>,
    close_existing: Option<bool>,
) -> Result<JoinServerResponse, String> {
    let clean_job = job_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let clean_place = place_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(job) = clean_job else {
        if let Some(uid) = user_id.filter(|id| *id > 0) {
            let profile_url = creator_profile_url(uid);
            let _ = launch_roblox_uri(&profile_url);
            return Ok(JoinServerResponse {
                launched: false,
                uri: profile_url,
                message: "Server ID is hidden by Roblox (no cookie login or creator joins restricted). Opened their profile so you can click Join there if open.".to_string(),
            });
        }
        return Ok(JoinServerResponse {
            launched: false,
            uri: String::new(),
            message: "No specific server ID available — skipped launching so you aren't put in a random server.".to_string(),
        });
    };

    let uri = build_rivals_uri_for_place(clean_place, Some(job), None)?;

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
        message: format!("Quick-joining exact RIVALS server {}...", job),
    })
}

#[tauri::command]
pub fn show_bcs_windows_notification(
    alert: BcsNotificationItem,
    state: State<'_, Arc<BcsMonitorState>>,
    _app: AppHandle,
) -> Result<(), String> {
    if state.should_dispatch_toast(&alert.username, alert.is_test.unwrap_or(false)) {
        dispatch_windows_native_toast(&alert);
    }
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
            .filter(|u| !u.is_empty())
            .collect();
    }
    state.save_config();
    Ok(())
}

/// Spawns background BCS watcher so native Windows toast notifications fire even when minimized to tray or unfocused.
pub fn spawn_bcs_watcher(app: AppHandle, state: Arc<BcsMonitorState>, shutdown: Arc<AtomicBool>) {
    tauri::async_runtime::spawn(async move {
        let mut prev_statuses: HashMap<String, String> = HashMap::new();
        let mut initialized = false;

        loop {
            let wait_secs = if initialized { 20 } else { 3 };
            for _ in 0..wait_secs {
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
            let mut alerts_to_send: Vec<BcsNotificationItem> = Vec::new();

            for c in &res.creators {
                let key = c.username.to_ascii_lowercase();
                next_statuses.insert(key.clone(), c.status.clone());
                if initialized && c.status == "in_rivals" {
                    let was_in_rivals = prev_statuses
                        .get(&key)
                        .is_some_and(|s| s == "in_rivals");
                    if !was_in_rivals && !muted.contains(&key) && alerts_to_send.len() < 3 {
                        alerts_to_send.push(BcsNotificationItem {
                            id: format!("bg-{}-{}", key, chrono_iso_now()),
                            charm_name: c.charm_name.clone(),
                            username: c.username.clone(),
                            display_name: c.display_name.clone(),
                            avatar_url: c.avatar_url.clone(),
                            user_id: c.user_id,
                            place_id: c.place_id.clone(),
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
            for alert in alerts_to_send {
                if state.should_dispatch_toast(&alert.username, false) {
                    dispatch_windows_native_toast(&alert);
                }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_protocol_param_extracts_job_place_and_user_ids() {
        let uri = "flint://quickjoin?jobId=abc-12345678&placeId=17625359962&userId=42";
        assert_eq!(parse_protocol_param(uri, "jobId").as_deref(), Some("abc-12345678"));
        assert_eq!(parse_protocol_param(uri, "placeId").as_deref(), Some("17625359962"));
        assert_eq!(parse_protocol_param(uri, "userId").as_deref(), Some("42"));
        assert_eq!(parse_protocol_param("flint://quickjoin?userId=99", "jobId"), None);
    }

    #[test]
    fn build_rivals_uri_for_place_preserves_subplace_id() {
        let uri = build_rivals_uri_for_place(Some("9988776655"), Some("srv-12345678"), None).unwrap();
        assert_eq!(
            uri,
            "roblox://experiences/start?placeId=9988776655&gameInstanceId=srv-12345678"
        );
        let fallback = build_rivals_uri_for_place(Some("bad!"), Some("srv-12345678"), None).unwrap();
        assert_eq!(
            fallback,
            "roblox://experiences/start?placeId=17625359962&gameInstanceId=srv-12345678"
        );
    }
}
