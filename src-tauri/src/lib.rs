mod bcs;
mod cache;
mod config;
mod env_proxy;
mod overlay;
mod proxy;
pub mod files;
pub mod shirt;
pub mod engine;
pub mod roblox_login;
pub mod rbx_cache;
mod servers;
pub mod skies;
mod sky_animator;
mod tls_splice;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use config::{BackgroundServiceConfig, RivalsProfile};
use env_proxy::bind_and_run_env_proxy;
use proxy::ProxyState;
use rbx_cache::SharedCacheRules;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, State, WindowEvent};
use tracing::{info, warn};

/// Entry point for `--sky-compile-worker` shader compiler subprocesses.
pub fn sky_compile_worker() -> Option<i32> {
    skies::compile_worker()
}

/// Entry point for `--bcs-quick-join <flint://...>` Windows toast Quick Join handler.
pub fn bcs_quick_join_worker() -> Option<i32> {
    bcs::handle_bcs_quick_join_cli()
}

/// Entry point for `--flint-guardian <pid> <data_dir>` background safety watchdog.
/// If Flint is force-closed or crashes while Roblox is running, restores vanilla Roblox & closes the player.
pub fn flint_guardian_worker() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    let idx = args.iter().position(|a| a == "--flint-guardian")?;
    let pid_str = args.get(idx + 1)?;
    let data_str = args.get(idx + 2)?;
    let pid: u32 = pid_str.parse().ok()?;
    let data_dir = PathBuf::from(data_str);

    overlay::wait_for_parent_process(pid);

    if active_lock_path(&data_dir).exists() {
        let dummy_rules = rbx_cache::new_shared_rules();
        let _ = shutdown_roblox_and_restore(&data_dir, &dummy_rules);
    }
    Some(0)
}

fn active_lock_path(data_dir: &Path) -> PathBuf {
    data_dir.join("flint_active.lock")
}

fn mark_active_session(data_dir: &Path) {
    let _ = fs::create_dir_all(data_dir);
    let _ = fs::write(
        active_lock_path(data_dir),
        format!("{}", std::process::id()),
    );
}

fn spawn_guardian_process(data_dir: &Path) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        if let Ok(exe) = std::env::current_exe() {
            let pid = std::process::id().to_string();
            let dir_str = data_dir.display().to_string();
            let _ = Command::new(exe)
                .args(["--flint-guardian", &pid, &dir_str])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
        }
    }
    #[cfg(not(windows))]
    {
        let _ = data_dir;
    }
}

#[cfg(windows)]
fn encode_wide(s: &str) -> Vec<u16> {
    let mut wide: Vec<u16> = s.encode_utf16().collect();
    wide.push(0);
    wide
}

/// Ensures only one interactive Flint process runs at a time.
/// Displays a native "Another process running" dialog and refuses to open a second instance.
fn acquire_single_instance_lock(data_dir: &Path) -> bool {
    #[cfg(windows)]
    {
        use libloading::{Library, Symbol};
        use std::ptr;
        use std::sync::OnceLock;

        type CreateMutexWFn = unsafe extern "system" fn(*const u8, i32, *const u16) -> isize;
        type GetLastErrorFn = unsafe extern "system" fn() -> u32;
        type CloseHandleFn = unsafe extern "system" fn(isize) -> i32;
        type FindWindowWFn = unsafe extern "system" fn(*const u16, *const u16) -> isize;
        type ShowWindowFn = unsafe extern "system" fn(isize, i32) -> i32;
        type SetForegroundWindowFn = unsafe extern "system" fn(isize) -> i32;
        type MessageBoxWFn = unsafe extern "system" fn(isize, *const u16, *const u16, u32) -> i32;

        static MUTEX_HOLD: OnceLock<isize> = OnceLock::new();
        let _ = data_dir;

        let Ok(kernel32) = (unsafe { Library::new("kernel32.dll") }) else {
            return true;
        };
        unsafe {
            let Ok(create_mutex_w): Result<Symbol<CreateMutexWFn>, _> =
                kernel32.get(b"CreateMutexW\0")
            else {
                return true;
            };
            let Ok(get_last_error): Result<Symbol<GetLastErrorFn>, _> =
                kernel32.get(b"GetLastError\0")
            else {
                return true;
            };
            let Ok(close_handle): Result<Symbol<CloseHandleFn>, _> =
                kernel32.get(b"CloseHandle\0")
            else {
                return true;
            };

            let name = encode_wide("Local\\FlintDesktopSingleInstanceMutex");
            let handle = create_mutex_w(ptr::null(), 1, name.as_ptr());
            let err = get_last_error();
            const ERROR_ALREADY_EXISTS: u32 = 183;

            if err == ERROR_ALREADY_EXISTS {
                if handle != 0 {
                    close_handle(handle);
                }
                if let Ok(user32) = Library::new("user32.dll") {
                    if let (Ok(find_window), Ok(show_window), Ok(set_fg)) = (
                        user32.get::<FindWindowWFn>(b"FindWindowW\0"),
                        user32.get::<ShowWindowFn>(b"ShowWindow\0"),
                        user32.get::<SetForegroundWindowFn>(b"SetForegroundWindow\0"),
                    ) {
                        let title = encode_wide("Flint");
                        let hwnd = find_window(ptr::null(), title.as_ptr());
                        if hwnd != 0 {
                            const SW_RESTORE: i32 = 9;
                            show_window(hwnd, SW_RESTORE);
                            set_fg(hwnd);
                        }
                    }
                    if let Ok(msg_box) = user32.get::<MessageBoxWFn>(b"MessageBoxW\0") {
                        let body = encode_wide(
                            "Another process is already running.\n\nFlint is already open on your desktop or running in your system tray.",
                        );
                        let caption = encode_wide("Flint — Another Process Running");
                        const MB_ICONWARNING_TOPMOST: u32 = 0x0000_0030 | 0x0004_0000;
                        msg_box(0, body.as_ptr(), caption.as_ptr(), MB_ICONWARNING_TOPMOST);
                    }
                }
                return false;
            }

            if handle != 0 {
                let _ = MUTEX_HOLD.set(handle);
                std::mem::forget(kernel32);
            }
        }
        true
    }

    #[cfg(not(windows))]
    {
        let _ = fs::create_dir_all(data_dir);
        let pid_file = data_dir.join("flint_instance.pid");
        if let Ok(raw) = fs::read_to_string(&pid_file) {
            if let Ok(pid) = raw.trim().parse::<u32>() {
                if pid != std::process::id() && Path::new(&format!("/proc/{pid}")).exists() {
                    warn!("Another process running (PID {pid}). Refusing duplicate Flint instance.");
                    return false;
                }
            }
        }
        let _ = fs::write(&pid_file, format!("{}", std::process::id()));
        true
    }
}

pub fn shutdown_roblox_and_restore(
    data_dir: &Path,
    shared_cache_rules: &SharedCacheRules,
) -> RestoreResponse {
    let _ = fs::remove_file(active_lock_path(data_dir));
    // Always stop Roblox first so file locks release and player closes when Flint quits or PC shuts down.
    let closed_roblox = rbx_cache::store::close_player();
    let (restored_shaders, shader_closed) = skies::restore_vanilla().unwrap_or((0, false));
    engine::clear();
    let restored_cache_entries =
        rbx_cache::restore_all_cached(data_dir, shared_cache_rules).unwrap_or(0);
    let restored_dds_faces = cache::find_roblox_dir()
        .map(|d| {
            let _ = cache::restore_fflags(&d);
            let _ = cache::restore_roblox_cacert(&d);
            cache::restore_platform_textures(&d)
        })
        .unwrap_or(0);
    let empty_flags = HashMap::new();
    let _ = cache::sync_live_fflag_cache(false, &empty_flags, &empty_flags, false, false);
    cache::disable_hosts_redirect();
    #[cfg(not(windows))]
    let _ = fs::remove_file(data_dir.join("flint_instance.pid"));

    RestoreResponse {
        restored_shaders,
        restored_cache_entries,
        restored_dds_faces,
        closed_roblox: closed_roblox || shader_closed,
    }
}

/// Fast, non-blocking restore used inside Windows WM_QUERYENDSESSION / WM_ENDSESSION / console shutdown hooks
/// so Windows never shows a forced-termination / unresponsive app dialog during reboot or shutdown.
pub fn fast_shutdown_roblox_and_restore(data_dir: &Path, shared_cache_rules: &SharedCacheRules) {
    let _ = fs::remove_file(active_lock_path(data_dir));
    let _ = rbx_cache::store::fast_kill_player();
    let _ = skies::restore_vanilla_fast();
    let _ = rbx_cache::fast_restore_all_cached(data_dir, shared_cache_rules);
    if let Some(d) = cache::find_roblox_dir() {
        let _ = cache::restore_fflags(&d);
        let _ = cache::restore_roblox_cacert(&d);
        let _ = cache::restore_platform_textures(&d);
    }
    let empty_flags = HashMap::new();
    let _ = cache::sync_live_fflag_cache(false, &empty_flags, &empty_flags, false, false);
    cache::disable_hosts_redirect_direct_only();
    #[cfg(not(windows))]
    let _ = fs::remove_file(data_dir.join("flint_instance.pid"));
}

/// Spawns a dedicated Windows hidden message window + console control handler so OS shutdown,
/// restart, or user sign-out while Flint is running immediately restores vanilla Roblox.
fn install_os_shutdown_hooks(
    data_dir: PathBuf,
    shared_cache_rules: SharedCacheRules,
    cleaned: Arc<AtomicBool>,
    shutdown_flag: Arc<AtomicBool>,
) {
    #[cfg(windows)]
    {
        use libloading::Library;
        use std::ptr;
        use std::sync::OnceLock;

        static HOOK_CTX: OnceLock<(PathBuf, SharedCacheRules, Arc<AtomicBool>, Arc<AtomicBool>)> =
            OnceLock::new();
        let _ = HOOK_CTX.set((
            data_dir.clone(),
            shared_cache_rules.clone(),
            cleaned.clone(),
            shutdown_flag.clone(),
        ));

        fn trigger_hook_cleanup() {
            if let Some((dir, rules, flag, shut)) = HOOK_CTX.get() {
                shut.store(true, Ordering::SeqCst);
                if flag
                    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    fast_shutdown_roblox_and_restore(dir, rules);
                }
            }
        }

        // 1. Register SetConsoleCtrlHandler for CTRL_SHUTDOWN_EVENT (6) / CTRL_LOGOFF_EVENT (5) / CTRL_CLOSE_EVENT (2)
        unsafe extern "system" fn console_ctrl_handler(ctrl_type: u32) -> i32 {
            if ctrl_type == 2 || ctrl_type == 5 || ctrl_type == 6 {
                trigger_hook_cleanup();
            }
            0
        }

        type SetConsoleCtrlHandlerFn =
            unsafe extern "system" fn(Option<unsafe extern "system" fn(u32) -> i32>, i32) -> i32;

        if let Ok(kernel32) = unsafe { Library::new("kernel32.dll") } {
            if let Ok(set_handler) =
                unsafe { kernel32.get::<SetConsoleCtrlHandlerFn>(b"SetConsoleCtrlHandler\0") }
            {
                unsafe {
                    set_handler(Some(console_ctrl_handler), 1);
                }
            }
            std::mem::forget(kernel32);
        }

        // 2. Hidden Win32 message window listening for WM_QUERYENDSESSION (0x0011) & WM_ENDSESSION (0x0016)
        std::thread::spawn(move || {
            #[repr(C)]
            struct WndClassW {
                style: u32,
                lpfn_wnd_proc: unsafe extern "system" fn(isize, u32, usize, isize) -> isize,
                cb_cls_extra: i32,
                cb_wnd_extra: i32,
                h_instance: isize,
                h_icon: isize,
                h_cursor: isize,
                hbr_background: isize,
                lpsz_menu_name: *const u16,
                lpsz_class_name: *const u16,
            }
            #[repr(C)]
            struct Msg {
                hwnd: isize,
                message: u32,
                w_param: usize,
                l_param: isize,
                time: u32,
                pt_x: i32,
                pt_y: i32,
            }

            const WM_QUERYENDSESSION: u32 = 0x0011;
            const WM_ENDSESSION: u32 = 0x0016;

            static DEF_WND_PROC: OnceLock<
                unsafe extern "system" fn(isize, u32, usize, isize) -> isize,
            > = OnceLock::new();
            static POST_QUIT: OnceLock<unsafe extern "system" fn(i32)> = OnceLock::new();

            unsafe extern "system" fn wnd_proc(
                hwnd: isize,
                msg: u32,
                w_param: usize,
                l_param: isize,
            ) -> isize {
                if msg == WM_QUERYENDSESSION {
                    if let Some((dir, _, _, shut)) = HOOK_CTX.get() {
                        shut.store(true, Ordering::SeqCst);
                        let _ = fs::remove_file(active_lock_path(dir));
                    }
                    return 1;
                }
                if msg == WM_ENDSESSION {
                    if w_param != 0 {
                        trigger_hook_cleanup();
                        if let Some(post_quit) = POST_QUIT.get() {
                            post_quit(0);
                        }
                        std::process::exit(0);
                    }
                    return 0;
                }
                if let Some(def) = DEF_WND_PROC.get() {
                    return def(hwnd, msg, w_param, l_param);
                }
                0
            }

            type RegisterClassWFn = unsafe extern "system" fn(*const WndClassW) -> u16;
            type CreateWindowExWFn = unsafe extern "system" fn(
                u32,
                *const u16,
                *const u16,
                u32,
                i32,
                i32,
                i32,
                i32,
                isize,
                isize,
                isize,
                *const u8,
            ) -> isize;
            type GetMessageWFn = unsafe extern "system" fn(*mut Msg, isize, u32, u32) -> i32;
            type TranslateMessageFn = unsafe extern "system" fn(*const Msg) -> i32;
            type DispatchMessageWFn = unsafe extern "system" fn(*const Msg) -> isize;
            type DefWindowProcWFn = unsafe extern "system" fn(isize, u32, usize, isize) -> isize;
            type PostQuitMessageFn = unsafe extern "system" fn(i32);
            type GetModuleHandleWFn = unsafe extern "system" fn(*const u16) -> isize;

            let Ok(user32) = (unsafe { Library::new("user32.dll") }) else {
                return;
            };
            let Ok(kernel32) = (unsafe { Library::new("kernel32.dll") }) else {
                return;
            };

            unsafe {
                let (
                    Ok(register_class),
                    Ok(create_window),
                    Ok(get_msg),
                    Ok(translate_msg),
                    Ok(dispatch_msg),
                    Ok(def_proc),
                    Ok(get_mod),
                ) = (
                    user32.get::<RegisterClassWFn>(b"RegisterClassW\0"),
                    user32.get::<CreateWindowExWFn>(b"CreateWindowExW\0"),
                    user32.get::<GetMessageWFn>(b"GetMessageW\0"),
                    user32.get::<TranslateMessageFn>(b"TranslateMessage\0"),
                    user32.get::<DispatchMessageWFn>(b"DispatchMessageW\0"),
                    user32.get::<DefWindowProcWFn>(b"DefWindowProcW\0"),
                    kernel32.get::<GetModuleHandleWFn>(b"GetModuleHandleW\0"),
                ) else {
                    return;
                };

                if let Ok(pq) = user32.get::<PostQuitMessageFn>(b"PostQuitMessage\0") {
                    let _ = POST_QUIT.set(*pq);
                }
                let _ = DEF_WND_PROC.set(*def_proc);
                let h_instance = get_mod(ptr::null());
                let class_name = encode_wide("FlintShutdownWatcherWindow");
                let wc = WndClassW {
                    style: 0,
                    lpfn_wnd_proc: wnd_proc,
                    cb_cls_extra: 0,
                    cb_wnd_extra: 0,
                    h_instance,
                    h_icon: 0,
                    h_cursor: 0,
                    hbr_background: 0,
                    lpsz_menu_name: ptr::null(),
                    lpsz_class_name: class_name.as_ptr(),
                };
                register_class(&wc);
                let hwnd = create_window(
                    0,
                    class_name.as_ptr(),
                    class_name.as_ptr(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    h_instance,
                    ptr::null(),
                );
                if hwnd != 0 {
                    let mut msg = std::mem::zeroed::<Msg>();
                    while get_msg(&mut msg, 0, 0, 0) > 0 {
                        translate_msg(&msg);
                        dispatch_msg(&msg);
                    }
                }
            }
            std::mem::forget(user32);
            std::mem::forget(kernel32);
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (data_dir, shared_cache_rules, cleaned, shutdown_flag);
    }
}

pub struct EngineState {
    pub data_dir: PathBuf,
    pub proxy_state: Arc<ProxyState>,
    pub proxy_port: AtomicU16,
    pub proxy_bind_ip: Mutex<String>,
    pub proxy_error: Mutex<Option<String>>,
    pub proxy_init_mutex: tokio::sync::Mutex<()>,
    pub minimize_to_tray: AtomicBool,
    #[allow(dead_code)]
    pub ca_pem: Mutex<Option<String>>,
    #[allow(dead_code)]
    pub ca_trusted: AtomicBool,
    pub shared_cache_rules: SharedCacheRules,
    pub cleaned_on_exit: Arc<AtomicBool>,
    pub shutdown_flag: Arc<AtomicBool>,
    pub boot_applied: AtomicBool,
    pub apply_mutex: tokio::sync::Mutex<()>,
}

impl EngineState {
    fn cleanup_once(&self) {
        self.shutdown_flag.store(true, Ordering::SeqCst);
        if self
            .cleaned_on_exit
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            let _ = shutdown_roblox_and_restore(&self.data_dir, &self.shared_cache_rules);
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RobloxHostStatus {
    pub detected: bool,
    pub platform: String,
    pub roblox_dir: Option<String>,
    pub roblox_version: Option<String>,
    pub version_dirs: Vec<String>,
    pub has_storage_db: bool,
    pub has_http_cache: bool,
    pub desktop_app: bool,
    pub proxy_port: u16,
    pub proxy_bind_ip: String,
    pub proxy_error: Option<String>,
    pub hosts_active: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResponse {
    pub restored_shaders: usize,
    pub restored_cache_entries: usize,
    pub restored_dds_faces: usize,
    pub closed_roblox: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedBase64File {
    pub filename: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CustomFflagsPayload {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub warning_accepted: bool,
    #[serde(default)]
    pub flags: HashMap<String, Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyPayload {
    pub manifest: RivalsProfile,
    pub fflags: HashMap<String, Value>,
    #[serde(default)]
    pub custom_fflags: Option<CustomFflagsPayload>,
    #[serde(default)]
    pub skybox_frames_base64: Vec<NamedBase64File>,
    pub arena_texture_base64: String,
    #[serde(default)]
    pub sounds_base64: Vec<NamedBase64File>,
    #[serde(default)]
    pub extra_files: Vec<NamedBase64File>,
    #[serde(default = "default_true")]
    pub clear_cache: bool,
    #[serde(default = "default_true")]
    pub patch_platform_content: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LastApplyMeta {
    pub fflags: HashMap<String, Value>,
    #[serde(default)]
    pub custom_fflags: Option<CustomFflagsPayload>,
    #[serde(default = "default_true")]
    pub clear_cache: bool,
    #[serde(default = "default_true")]
    pub patch_platform_content: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomFflagsSyncResult {
    pub enabled: bool,
    pub active_count: usize,
    pub proxy_armed: bool,
    pub hosts_active: bool,
    pub cache_primed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResponse {
    pub patched: bool,
    pub patched_version_count: usize,
    pub cleared_entries: usize,
    pub dds_faces_written: usize,
    pub cacert_patched: usize,
    pub hosts_active: bool,
    pub closed_roblox: bool,
    pub proxy_rules_loaded: usize,
    pub proxy_port: u16,
    pub proxy_bind_ip: String,
    pub proxy_error: Option<String>,
    pub cache_patched_entries: usize,
    pub cache_matched_targets: usize,
    pub cache_waiting_targets: usize,
    pub evicted_audio_entries: usize,
    pub watcher_active: bool,
    pub shader_packs_patched: usize,
    pub shader_effect: String,
    pub shader_error: Option<String>,
    pub roblox_dir: Option<String>,
    pub roblox_version: Option<String>,
    pub hint: Option<String>,
}

fn decode_base64_payload(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = match raw.find("base64,") {
        Some(idx) => &raw[idx + 7..],
        None => raw,
    };
    BASE64
        .decode(trimmed.trim())
        .map_err(|e| format!("Invalid base64 payload: {}", e))
}

fn safe_basename(name: &str) -> String {
    Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("asset.bin")
        .to_string()
}

async fn ensure_proxy_started(state: &EngineState) -> (u16, String, Option<String>) {
    // The engine owns interception now; two proxies would fight over Roblox.
    if true {
        return (0, String::new(), None);
    }
    let existing_port = state.proxy_port.load(Ordering::Relaxed);
    if existing_port > 0 {
        let bind_ip = state
            .proxy_bind_ip
            .lock()
            .ok()
            .map(|g| g.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let err = state.proxy_error.lock().ok().and_then(|g| g.clone());
        return (existing_port, bind_ip, err);
    }

    let _init_guard = state.proxy_init_mutex.lock().await;
    let double_check = state.proxy_port.load(Ordering::Relaxed);
    if double_check > 0 {
        let bind_ip = state
            .proxy_bind_ip
            .lock()
            .ok()
            .map(|g| g.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let err = state.proxy_error.lock().ok().and_then(|g| g.clone());
        return (double_check, bind_ip, err);
    }

    // Heal any leftover legacy hosts-file redirect or cacert.pem CA block from older Flint builds.
    let _ = tokio::task::spawn_blocking(|| {
        cache::disable_hosts_redirect_direct_only();
        if let Some(roblox_dir) = cache::find_roblox_dir() {
            let _ = cache::restore_roblox_cacert(&roblox_dir);
        }
    })
    .await;

    // Pre-resolve real upstream Roblox asset & CDN IPs via OS DNS / UDP DNS / DoH.
    let _ = state.proxy_state.pre_resolve_upstreams().await;

    match bind_and_run_env_proxy(state.proxy_state.clone(), state.shutdown_flag.clone()).await {
        Ok(info) => {
            if let Ok(mut g) = state.proxy_bind_ip.lock() {
                *g = info.bind_ip.clone();
            }
            if let Ok(mut e) = state.proxy_error.lock() {
                *e = None;
            }
            state.proxy_port.store(info.port, Ordering::SeqCst);
            info!(
                "Flint CA-less Env Proxy listening on http://{}:{}",
                info.bind_ip, info.port
            );
            (info.port, info.bind_ip, None)
        }
        Err(err_msg) => {
            if let Ok(mut e) = state.proxy_error.lock() {
                *e = Some(err_msg.clone());
            }
            state.proxy_port.store(0, Ordering::SeqCst);
            (0, "127.0.0.1".to_string(), Some(err_msg))
        }
    }
}

fn build_roblox_status(
    proxy_port: u16,
    proxy_bind_ip: String,
    proxy_error: Option<String>,
) -> RobloxHostStatus {
    let roblox_dir = cache::find_roblox_dir();
    let version_dirs = roblox_dir
        .as_ref()
        .map(|d| cache::find_version_dirs(d))
        .unwrap_or_default();
    let roblox_version = roblox_dir
        .as_ref()
        .and_then(|d| cache::active_roblox_version(d));
    let hosts_active = cache::is_hosts_redirect_active_for_ip(&proxy_bind_ip);

    RobloxHostStatus {
        detected: roblox_dir.is_some(),
        platform: std::env::consts::OS.to_string(),
        roblox_dir: roblox_dir.as_ref().map(|p| p.display().to_string()),
        roblox_version,
        version_dirs: version_dirs.iter().map(|p| p.display().to_string()).collect(),
        has_storage_db: !rbx_cache::store::Store::find_cache_dirs().is_empty(),
        has_http_cache: roblox_dir
            .as_ref()
            .map(|d| d.join("http").exists())
            .unwrap_or(false),
        desktop_app: true,
        proxy_port,
        proxy_bind_ip,
        proxy_error,
        hosts_active,
    }
}

#[tauri::command]
async fn scan_roblox_host(state: State<'_, EngineState>) -> Result<RobloxHostStatus, String> {
    let (proxy_port, proxy_bind_ip, proxy_error) = ensure_proxy_started(&state).await;
    Ok(build_roblox_status(proxy_port, proxy_bind_ip, proxy_error))
}

#[tauri::command]
fn set_background_settings(
    settings: BackgroundServiceConfig,
    state: State<'_, EngineState>,
) -> Result<(), String> {
    state
        .minimize_to_tray
        .store(settings.minimize_to_tray, Ordering::Relaxed);
    cache::set_windows_startup(settings.launch_at_startup);
    Ok(())
}

#[tauri::command]
fn load_profiles_store(state: State<'_, EngineState>) -> Result<Option<String>, String> {
    let path = state.data_dir.join("profiles.json");
    if !path.exists() {
        return Ok(None);
    }
    fs::read_to_string(&path)
        .map(Some)
        .map_err(|e| format!("Failed to read profiles store: {}", e))
}

#[tauri::command]
fn save_profiles_store(store_json: String, state: State<'_, EngineState>) -> Result<(), String> {
    fs::create_dir_all(&state.data_dir).map_err(|e| e.to_string())?;
    let target = state.data_dir.join("profiles.json");
    let tmp = state.data_dir.join("profiles.json.tmp");
    fs::write(&tmp, store_json.as_bytes()).map_err(|e| e.to_string())?;
    if target.exists() {
        let _ = fs::remove_file(&target);
    }
    fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn sync_custom_fflags(
    enabled: bool,
    flags: HashMap<String, Value>,
    base_fflags: Option<HashMap<String, Value>>,
    state: State<'_, EngineState>,
) -> Result<CustomFflagsSyncResult, String> {
    let active_count = flags.len();
    engine::write_fflags(enabled, &flags)?;
    state
        .proxy_state
        .reload_custom_fflags(enabled, flags.clone())
        .await;
    let _has_id_overrides = !state.proxy_state.id_map.read().await.is_empty();
    let (proxy_port, _bind_ip, _) = ensure_proxy_started(&state).await;
    let proxy_up = proxy_port > 0;
    let hosts_active = false;
    let proxy_armed = proxy_up && state.proxy_state.splice_verified.load(Ordering::Acquire);

    let profile_path = state.data_dir.join("profile").join("rivals_profile.json");
    let effective_base = base_fflags.unwrap_or_else(|| {
        RivalsProfile::load(&profile_path)
            .map(|p| p.fflags)
            .unwrap_or_default()
    });
    let cache_primed = cache::sync_live_fflag_cache(
        enabled,
        &effective_base,
        &flags,
        proxy_armed,
        _has_id_overrides,
    );

    Ok(CustomFflagsSyncResult {
        enabled,
        active_count,
        proxy_armed,
        hosts_active,
        cache_primed,
    })
}

#[tauri::command]
async fn flush_audio_cache_resync(state: State<'_, EngineState>) -> Result<ApplyResponse, String> {
    let profile_dir = state.data_dir.join("profile");
    let profile_path = profile_dir.join("rivals_profile.json");
    let profile = RivalsProfile::load(&profile_path)
        .map_err(|_| "Click 'Apply to Roblox Now' once first to save active sound rules.".to_string())?;
    let pre_closed = rbx_cache::store::close_player();
    let proxy_rules_loaded = state.proxy_state.reload(&profile_dir, &profile).await;
    let (proxy_port, bind_ip, proxy_error) = ensure_proxy_started(&state).await;
    let hosts_active = false;
    let cache_report = rbx_cache::sync_profile_to_cache_with_proxy(
        &state.data_dir,
        &profile_dir,
        &profile,
        &state.shared_cache_rules,
        false,
        true,
    );
    let mut cleared_entries = 0usize;
    let mut closed_roblox = pre_closed;
    let mut roblox_version = None;
    let mut roblox_dir_str = None;
    let cacert_patched = 0usize;
    if let Some(roblox_dir) = cache::find_roblox_dir() {
        roblox_dir_str = Some(roblox_dir.display().to_string());
        roblox_version = cache::active_roblox_version(&roblox_dir);
        let (cleared, closed) = cache::clear_http_cache(&roblox_dir).unwrap_or((0, false));
        cleared_entries = cleared;
        closed_roblox = pre_closed || closed;
        let _ = cache::restore_roblox_cacert(&roblox_dir);
    }

    let hint = if proxy_rules_loaded > 0 && proxy_port == 0 {
        Some(match &proxy_error {
            Some(err) => format!("Env Proxy offline: {}.", err),
            None => "Local Env Proxy could not bind a loopback port.".to_string(),
        })
    } else {
        None
    };

    Ok(ApplyResponse {
        patched: roblox_dir_str.is_some(),
        patched_version_count: 0,
        cleared_entries,
        dds_faces_written: 0,
        cacert_patched,
        hosts_active,
        closed_roblox,
        proxy_rules_loaded,
        proxy_port,
        proxy_bind_ip: bind_ip,
        proxy_error,
        cache_patched_entries: cache_report.patched_entries,
        cache_matched_targets: cache_report.matched_targets,
        cache_waiting_targets: cache_report.waiting_targets,
        evicted_audio_entries: cache_report.evicted_audio_entries,
        watcher_active: true,
        shader_packs_patched: 0,
        shader_effect: "Current".to_string(),
        shader_error: None,
        roblox_dir: roblox_dir_str,
        roblox_version,
        hint,
    })
}

#[tauri::command]
async fn restore_roblox_defaults(state: State<'_, EngineState>) -> Result<RestoreResponse, String> {
    Ok(shutdown_roblox_and_restore(
        &state.data_dir,
        &state.shared_cache_rules,
    ))
}

async fn execute_apply_internal(
    payload: &ApplyPayload,
    state: &EngineState,
    persist_incoming_assets: bool,
) -> Result<ApplyResponse, String> {
    let _apply_guard = state.apply_mutex.lock().await;
    state.boot_applied.store(true, Ordering::SeqCst);

    let profile_dir = state.data_dir.join("profile");
    let tex_dir = profile_dir.join("assets").join("textures");
    let sky_dir = profile_dir.join("assets").join("skybox");
    let snd_dir = profile_dir.join("assets").join("sounds");

    for dir in [&tex_dir, &sky_dir, &snd_dir] {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }

    let mut custom_shader_frames: Vec<Vec<u8>> = Vec::new();
    let mut cubemap_faces: [Vec<u8>; 6] = Default::default();

    if persist_incoming_assets {
        if let Ok(existing) = fs::read_dir(&sky_dir) {
            for entry in existing.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) == Some("png") {
                    let _ = fs::remove_file(path);
                }
            }
        }

        if !payload.arena_texture_base64.trim().is_empty() {
            let tex_bytes = decode_base64_payload(&payload.arena_texture_base64)?;
            fs::write(tex_dir.join("arena_texture.png"), &tex_bytes).map_err(|e| e.to_string())?;
            fs::write(tex_dir.join("arena_64x64.png"), tex_bytes).map_err(|e| e.to_string())?;
        }

        for frame in &payload.skybox_frames_base64 {
            if let Ok(bytes) = decode_base64_payload(&frame.data_base64) {
                let base = safe_basename(&frame.filename);
                if base.starts_with("frame_") {
                    custom_shader_frames.push(bytes.clone());
                } else {
                    match base.as_str() {
                        "sky_ft.png" => cubemap_faces[0] = bytes.clone(),
                        "sky_bk.png" => cubemap_faces[1] = bytes.clone(),
                        "sky_rt.png" => cubemap_faces[2] = bytes.clone(),
                        "sky_lf.png" => cubemap_faces[3] = bytes.clone(),
                        "sky_up.png" => cubemap_faces[4] = bytes.clone(),
                        "sky_dn.png" => cubemap_faces[5] = bytes.clone(),
                        _ => {}
                    }
                }
                let _ = fs::write(sky_dir.join(base), bytes);
            }
        }

        let custom_dir = profile_dir.join("assets").join("custom");
        fs::create_dir_all(&custom_dir).map_err(|e| e.to_string())?;
        for file in &payload.extra_files {
            let bytes = decode_base64_payload(&file.data_base64).map_err(|e| e.to_string())?;
            fs::write(custom_dir.join(safe_basename(&file.filename)), bytes)
                .map_err(|e| e.to_string())?;
        }

        for snd in &payload.sounds_base64 {
            if let Ok(bytes) = decode_base64_payload(&snd.data_base64) {
                let _ = fs::write(snd_dir.join(safe_basename(&snd.filename)), bytes);
            }
        }

        let manifest_json =
            serde_json::to_string_pretty(&payload.manifest).map_err(|e| e.to_string())?;
        fs::write(profile_dir.join("rivals_profile.json"), manifest_json)
            .map_err(|e| e.to_string())?;

        let meta = LastApplyMeta {
            fflags: payload.fflags.clone(),
            custom_fflags: payload.custom_fflags.clone(),
            clear_cache: payload.clear_cache,
            patch_platform_content: payload.patch_platform_content,
        };
        if let Ok(meta_json) = serde_json::to_string_pretty(&meta) {
            let _ = fs::write(state.data_dir.join("last_apply_meta.json"), meta_json);
        }
    } else if let Ok(entries) = fs::read_dir(&sky_dir) {
        let mut frame_entries: Vec<(String, Vec<u8>)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("png") {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
                continue;
            };
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            if name.starts_with("frame_") {
                frame_entries.push((name, bytes));
            } else {
                match name.as_str() {
                    "sky_ft.png" => cubemap_faces[0] = bytes,
                    "sky_bk.png" => cubemap_faces[1] = bytes,
                    "sky_rt.png" => cubemap_faces[2] = bytes,
                    "sky_lf.png" => cubemap_faces[3] = bytes,
                    "sky_up.png" => cubemap_faces[4] = bytes,
                    "sky_dn.png" => cubemap_faces[5] = bytes,
                    _ => {}
                }
            }
        }
        frame_entries.sort_by(|a, b| a.0.cmp(&b.0));
        custom_shader_frames = frame_entries.into_iter().map(|(_, b)| b).collect();
    }

    state.minimize_to_tray.store(
        payload.manifest.background_service.minimize_to_tray,
        Ordering::Relaxed,
    );
    cache::set_windows_startup(payload.manifest.background_service.launch_at_startup);

    mark_active_session(&state.data_dir);

    // 1. Reload local HTTPS proxy rules + ensure port 443 is bound + hosts redirect FIRST so CA & proxy state are armed
    let proxy_rules_loaded = state.proxy_state.reload(&profile_dir, &payload.manifest).await;
    let (proxy_port, bind_ip, proxy_error) = ensure_proxy_started(state).await;
    let custom_active = payload
        .custom_fflags
        .as_ref()
        .is_some_and(|c| c.enabled && c.warning_accepted);
    let custom_flags_map = payload
        .custom_fflags
        .as_ref()
        .map(|c| c.flags.clone())
        .unwrap_or_default();

    state
        .proxy_state
        .reload_custom_fflags(custom_active, custom_flags_map.clone())
        .await;

    if proxy_port > 0 && (proxy_rules_loaded > 0 || custom_active) {
        let _ = state.proxy_state.pre_resolve_upstreams().await;
    }
    // CA-less Env Proxy mode: never edit Windows hosts or ssl/cacert.pem.
    cache::disable_hosts_redirect_direct_only();
    let hosts_active = false;
    let proxy_armed = proxy_port > 0 && state.proxy_state.splice_verified.load(Ordering::Acquire);

    let merged_fflags = cache::build_effective_fflags(
        &payload.fflags,
        custom_active,
        &custom_flags_map,
        proxy_armed,
        proxy_rules_loaded > 0 || custom_active,
    );
    let _ = cache::sync_live_fflag_cache(
        custom_active,
        &payload.fflags,
        &custom_flags_map,
        proxy_armed,
        proxy_rules_loaded > 0 || custom_active,
    );

    // 2. Compile D3D11 HLSL skybox shader pack BEFORE cache sync / Roblox close
    let sky_rule = payload
        .manifest
        .rules
        .iter()
        .find(|r| r.category == "skybox" && r.enabled);
    let sky_effect = match sky_rule {
        Some(r) if r.mode == "hlsl_shader" => {
            skies::Effect::from_shader_id(&payload.manifest.animated_shader_sky.shader_id)
        }
        Some(r) if r.mode == "animated_cycle" && !custom_shader_frames.is_empty() => {
            skies::Effect::CustomFrames
        }
        Some(_) if cubemap_faces.iter().any(|f| !f.is_empty()) => skies::Effect::CustomCubemap,
        Some(_) if !custom_shader_frames.is_empty() => skies::Effect::CustomFrames,
        _ => skies::Effect::Off,
    };
    let sky_options = skies::SkyShaderOptions {
        brightness: payload.manifest.animated_shader_sky.brightness,
        rotation_speed: payload.manifest.animated_shader_sky.rotation_speed,
        animated: payload.manifest.animated_shader_sky.enabled,
        animation_speed: payload.manifest.animated_shader_sky.animation_speed,
        horizon_tint: skies::parse_hex_color(&payload.manifest.animated_shader_sky.horizon_tint),
        horizon_tint_mix: 0.16,
    };
    let shader_res = skies::apply(sky_effect, &custom_shader_frames, &cubemap_faces, sky_options);

    // Ensure running Roblox releases audio memory, rbx-storage.db locks, cacert.pem, and ClientSettings
    let pre_closed_roblox = if (proxy_rules_loaded > 0 || custom_active) && !shader_res.closed_roblox {
        rbx_cache::store::close_player()
    } else {
        false
    };

    // Sounds and arm meshes already in Roblox's cache are never requested again, so the
    // proxy never sees them. Delete the cache (as Fleasion does) so they are re-downloaded.
    // Also refetch after turning replacements off, so the originals come back.
    let needs_refetch = payload.clear_cache
        && (engine::has_rules()
            || payload.manifest.rules.iter().any(|r| r.enabled && r.category != "skybox"));
    if needs_refetch {
        rbx_cache::store::close_player();
        // Make the cache watcher drop its open database handles, or Windows refuses the delete.
        if let Ok(mut shared) = state.shared_cache_rules.lock() {
            shared.rules.clear();
        }
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        for dir in rbx_cache::store::Store::find_cache_dirs() {
            for name in ["rbx-storage.db", "rbx-storage.db-wal", "rbx-storage.db-shm"] {
                let path = dir.join(name);
                if let Err(e) = fs::remove_file(&path) {
                    if e.kind() != std::io::ErrorKind::NotFound {
                        warn!("Could not delete {}: {}", path.display(), e);
                    }
                }
            }
            for name in ["rbx-storage", "rbx-storage-sc"] {
                let _ = fs::remove_dir_all(dir.join(name));
            }
        }
    }

    let engine_result = engine::sync(&profile_dir, &payload.manifest);

    // 3. Restore any rows Flint patched in rbx-storage.db mip packs, arm mesh strips, and cached audio
    // alongside the CA-less Env Proxy so replacements never silently vanish if TLS splice
    // encounters HTTP/2 or updated OpenSSL offsets (no rows are ever deleted).
    let cache_report = rbx_cache::sync_profile_to_cache_with_proxy(
        &state.data_dir,
        &profile_dir,
        &payload.manifest,
        &state.shared_cache_rules,
        false,
        false,
    );

    let proxy_hint = match engine_result {
        Ok(()) => None,
        Err(err) => return Err(format!("Flint engine: {err}")),
    };

    if let Some(roblox_dir) = cache::find_roblox_dir() {
        let roblox_version = cache::active_roblox_version(&roblox_dir);
        let (cleared_entries, cache_closed) = if payload.clear_cache {
            cache::clear_http_cache(&roblox_dir).unwrap_or((0, false))
        } else {
            (0, false)
        };

        let patched_version_count =
            cache::patch_fflags(&roblox_dir, &merged_fflags).unwrap_or(0);

        let dds_faces_written = if sky_effect != skies::Effect::Off && payload.patch_platform_content {
            cache::patch_platform_textures(&roblox_dir, &profile_dir).unwrap_or(0)
        } else if sky_effect == skies::Effect::Off {
            let _ = cache::restore_platform_textures(&roblox_dir);
            0
        } else {
            0
        };

        // CA-less Env Proxy mode: clean up any leftover Flint CA block instead of patching cacert.pem.
        let _ = cache::restore_roblox_cacert(&roblox_dir);
        let cacert_patched = 0usize;

        return Ok(ApplyResponse {
            patched: true,
            patched_version_count,
            cleared_entries,
            dds_faces_written,
            cacert_patched,
            hosts_active,
            closed_roblox: shader_res.closed_roblox || cache_closed || pre_closed_roblox,
            proxy_rules_loaded,
            proxy_port,
            proxy_bind_ip: bind_ip,
            proxy_error,
            cache_patched_entries: cache_report.patched_entries,
            cache_matched_targets: cache_report.matched_targets,
            cache_waiting_targets: cache_report.waiting_targets,
            evicted_audio_entries: cache_report.evicted_audio_entries,
            watcher_active: true,
            shader_packs_patched: shader_res.patched_packs,
            shader_effect: shader_res.effect_name,
            shader_error: shader_res.error,
            roblox_dir: Some(roblox_dir.display().to_string()),
            roblox_version,
            hint: proxy_hint,
        });
    }

    Ok(ApplyResponse {
        patched: false,
        patched_version_count: 0,
        cleared_entries: 0,
        dds_faces_written: 0,
        cacert_patched: 0,
        hosts_active,
        closed_roblox: shader_res.closed_roblox,
        proxy_rules_loaded,
        proxy_port,
        proxy_bind_ip: bind_ip,
        proxy_error,
        cache_patched_entries: cache_report.patched_entries,
        cache_matched_targets: cache_report.matched_targets,
        cache_waiting_targets: cache_report.waiting_targets,
        evicted_audio_entries: cache_report.evicted_audio_entries,
        watcher_active: true,
        shader_packs_patched: shader_res.patched_packs,
        shader_effect: shader_res.effect_name,
        shader_error: shader_res.error,
        roblox_dir: None,
        roblox_version: None,
        hint: Some("Profile saved to Flint background engine, but no Roblox installation was found yet. Launch Roblox once and click Apply again.".to_string()),
    })
}

async fn auto_apply_saved_profile_on_boot(handle: &AppHandle, start_minimized: bool) {
    if !start_minimized {
        tokio::time::sleep(std::time::Duration::from_millis(1400)).await;
    }

    let st = handle.state::<EngineState>();
    if st.boot_applied.load(Ordering::SeqCst) {
        return;
    }

    let profile_path = st.data_dir.join("profile").join("rivals_profile.json");
    let Ok(manifest) = RivalsProfile::load(&profile_path) else {
        return;
    };

    let meta_path = st.data_dir.join("last_apply_meta.json");
    let meta = fs::read_to_string(&meta_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<LastApplyMeta>(&raw).ok());

    let (fflags, custom_fflags, clear_cache, patch_platform_content) = match meta {
        Some(m) => (
            if m.fflags.is_empty() {
                manifest.fflags.clone()
            } else {
                m.fflags
            },
            m.custom_fflags,
            m.clear_cache,
            m.patch_platform_content,
        ),
        None => (
            manifest.fflags.clone(),
            None,
            manifest.background_service.auto_clear_cache,
            manifest.background_service.sync_platform_content,
        ),
    };

    let payload = ApplyPayload {
        manifest,
        fflags,
        custom_fflags,
        skybox_frames_base64: Vec::new(),
        arena_texture_base64: String::new(),
        sounds_base64: Vec::new(),
        extra_files: Vec::new(),
        clear_cache,
        patch_platform_content,
    };

    match execute_apply_internal(&payload, &st, false).await {
        Ok(res) => {
            info!(
                "Auto-applied saved Flint profile on launch (patched={}, shaders={}, cache={})",
                res.patched, res.shader_packs_patched, res.cache_patched_entries
            );
        }
        Err(err) => warn!("Auto-apply on launch skipped: {}", err),
    }
}

#[tauri::command]
async fn apply_to_roblox(
    payload: ApplyPayload,
    _app: AppHandle,
    state: State<'_, EngineState>,
) -> Result<ApplyResponse, String> {
    execute_apply_internal(&payload, &state, true).await
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let is_max = win.is_maximized().unwrap_or(false);
        if is_max {
            let _ = win.unmaximize();
            return false;
        } else {
            let _ = win.maximize();
            return true;
        }
    }
    false
}

#[tauri::command]
fn window_is_maximized(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|win| win.is_maximized().ok())
        .unwrap_or(false)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchedExternalAsset {
    pub filename: String,
    pub mime_type: String,
    pub data_base64: String,
    pub resolved_url: String,
}

const MAX_EXTERNAL_ASSET_BYTES: usize = 25 * 1024 * 1024;

fn is_public_routable_ipv4(ip: Ipv4Addr) -> bool {
    if ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_documentation()
    {
        return false;
    }
    let o = ip.octets();
    // 0.0.0.0/8, 100.64.0.0/10 (CGNAT), 192.0.0.0/24, 198.18.0.0/15, >= 240.0.0.0
    if o[0] == 0
        || (o[0] == 100 && (64..=127).contains(&o[1]))
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || o[0] >= 240
    {
        return false;
    }
    true
}

fn is_public_routable_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_routable_ipv4(v4),
        IpAddr::V6(v6) => {
            let segs = v6.segments();
            // Handle IPv4-mapped IPv6 ::ffff:a.b.c.d
            if segs[0..6] == [0, 0, 0, 0, 0, 0xffff] {
                let v4 = Ipv4Addr::new(
                    (segs[6] >> 8) as u8,
                    segs[6] as u8,
                    (segs[7] >> 8) as u8,
                    segs[7] as u8,
                );
                return is_public_routable_ipv4(v4);
            }
            if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                return false;
            }
            // Unique local fc00::/7 or link-local fe80::/10
            if (segs[0] & 0xfe00) == 0xfc00 || (segs[0] & 0xffc0) == 0xfe80 {
                return false;
            }
            true
        }
    }
}

fn is_blocked_hostname(host: &str) -> bool {
    let lower = host.trim().trim_end_matches('.').to_ascii_lowercase();
    lower.is_empty()
        || lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower.ends_with(".localdomain")
        || lower == "metadata.google.internal"
}

fn normalize_github_raw_url(url: &reqwest::Url) -> String {
    if url
        .host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case("github.com") || h.eq_ignore_ascii_case("www.github.com"))
    {
        let segs: Vec<&str> = url.path().split('/').filter(|s| !s.is_empty()).collect();
        if segs.len() >= 5 && segs[2] == "blob" {
            return format!(
                "https://raw.githubusercontent.com/{}/{}/{}/{}",
                segs[0],
                segs[1],
                segs[3],
                segs[4..].join("/")
            );
        }
    }
    url.to_string()
}

fn extract_roblox_asset_id_input(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("rbxassetid://") {
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        return digits.parse::<u64>().ok().filter(|&id| id > 0);
    }
    if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()) {
        return trimmed.parse::<u64>().ok().filter(|&id| id > 0);
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host == "roblox.com" || host.ends_with(".roblox.com") {
        let path = parsed.path().to_ascii_lowercase();
        if host == "assetdelivery.roblox.com" {
            for (k, v) in parsed.query_pairs() {
                if k.eq_ignore_ascii_case("id") {
                    if let Ok(id) = v.trim().parse::<u64>() {
                        if id > 0 {
                            return Some(id);
                        }
                    }
                }
            }
        }
        let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        for win in segs.windows(2) {
            if matches!(win[0], "library" | "catalog" | "asset" | "assetid") {
                if let Ok(id) = win[1].parse::<u64>() {
                    if id > 0 {
                        return Some(id);
                    }
                }
            }
        }
    }
    None
}

fn extract_embedded_roblox_id(bytes: &[u8]) -> Option<u64> {
    let head = std::str::from_utf8(&bytes[..bytes.len().min(4096)]).ok()?;
    if !head.trim_start().starts_with("<roblox") {
        return None;
    }
    if let Some(pos) = head.find("rbxassetid://") {
        let digits: String = head[pos + 13..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let Ok(id) = digits.parse::<u64>() {
            if id > 0 {
                return Some(id);
            }
        }
    }
    if let Some(pos) = head.find("?id=").or_else(|| head.find("&id=")) {
        let digits: String = head[pos + 4..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let Ok(id) = digits.parse::<u64>() {
            if id > 0 {
                return Some(id);
            }
        }
    }
    None
}

fn detect_asset_mime_and_ext(bytes: &[u8], content_type: Option<&str>) -> (&'static str, &'static str) {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return ("image/png", "png");
    }
    if bytes.len() >= 3 && &bytes[..3] == b"\xff\xd8\xff" {
        return ("image/jpeg", "jpg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return ("image/webp", "webp");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return ("image/gif", "gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return ("audio/wav", "wav");
    }
    if bytes.len() >= 4 && &bytes[..4] == b"OggS" {
        return ("audio/ogg", "ogg");
    }
    if bytes.len() >= 4 && &bytes[..4] == b"fLaC" {
        return ("audio/flac", "flac");
    }
    if (bytes.len() >= 3 && &bytes[..3] == b"ID3")
        || (bytes.len() >= 2 && bytes[0] == 0xff && (bytes[1] & 0xe0) == 0xe0)
    {
        return ("audio/mpeg", "mp3");
    }
    let ct = content_type.unwrap_or("").to_ascii_lowercase();
    if ct.contains("png") {
        return ("image/png", "png");
    }
    if ct.contains("jpeg") || ct.contains("jpg") {
        return ("image/jpeg", "jpg");
    }
    if ct.contains("webp") {
        return ("image/webp", "webp");
    }
    if ct.contains("wav") {
        return ("audio/wav", "wav");
    }
    if ct.contains("ogg") {
        return ("audio/ogg", "ogg");
    }
    if ct.contains("mpeg") || ct.contains("mp3") {
        return ("audio/mpeg", "mp3");
    }
    ("application/octet-stream", "bin")
}

async fn validate_and_resolve_public_url(raw_url: &str) -> Result<(reqwest::Url, Vec<SocketAddr>), String> {
    let parsed = reqwest::Url::parse(raw_url).map_err(|_| "Invalid URL format.".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("Only http:// and https:// URLs are supported.".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URLs containing credentials are not permitted.".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL is missing a hostname.".to_string())?;
    if is_blocked_hostname(host) {
        return Err("Local or internal hostnames cannot be fetched.".to_string());
    }
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "Unsupported URL port.".to_string())?;

    let host_clean = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host_clean.parse::<IpAddr>() {
        if !is_public_routable_ip(ip) {
            return Err("Private or local network IP addresses cannot be fetched.".to_string());
        }
        return Ok((parsed, vec![SocketAddr::new(ip, port)]));
    }

    let lookup_res = tokio::net::lookup_host((host_clean, port))
        .await
        .map_err(|e| format!("Failed to resolve host {}: {}", host_clean, e))?;
    let mut addrs = Vec::new();
    for addr in lookup_res {
        if !is_public_routable_ip(addr.ip()) {
            return Err("Host resolved to a non-public or internal IP address.".to_string());
        }
        addrs.push(addr);
    }
    if addrs.is_empty() {
        return Err("Host did not resolve to any public IP address.".to_string());
    }
    Ok((parsed, addrs))
}

#[tauri::command]
async fn fetch_external_asset(input: String) -> Result<FetchedExternalAsset, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Enter a Roblox asset ID (e.g. rbxassetid://12345) or an HTTPS link.".to_string());
    }

    if let Some(id) = extract_roblox_asset_id_input(trimmed) {
        let raw_bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
            let fetched = rbx_cache::resolve::fetch(id, false)
                .map_err(|e| format!("Failed to fetch Roblox asset {}: {}", id, e))?;
            let bytes = match fetched {
                rbx_cache::resolve::Fetched::Body(b) => b,
                rbx_cache::resolve::Fetched::Denied(code) => {
                    return Err(format!("Roblox returned HTTP {} for asset {} (may be private/off-sale).", code, id));
                }
                rbx_cache::resolve::Fetched::Gone => {
                    return Err(format!("Roblox asset {} was not found.", id));
                }
                rbx_cache::resolve::Fetched::Withheld => {
                    return Err(format!("Roblox withheld asset {}.", id));
                }
            };
            if let Some(inner_id) = extract_embedded_roblox_id(&bytes).filter(|&nid| nid != id) {
                if let Ok(rbx_cache::resolve::Fetched::Body(inner)) =
                    rbx_cache::resolve::fetch(inner_id, false)
                {
                    return Ok(inner);
                }
            }
            Ok(bytes)
        })
        .await
        .map_err(|e| format!("Background asset lookup failed: {}", e))??;

        if raw_bytes.len() > MAX_EXTERNAL_ASSET_BYTES {
            return Err("Asset exceeds 25 MB limit.".to_string());
        }
        let (mime, ext) = detect_asset_mime_and_ext(&raw_bytes, None);
        return Ok(FetchedExternalAsset {
            filename: format!("roblox_{}.{}", id, ext),
            mime_type: mime.to_string(),
            data_base64: BASE64.encode(&raw_bytes),
            resolved_url: format!("https://assetdelivery.roblox.com/v1/asset/?id={}", id),
        });
    }

    let initial_url = reqwest::Url::parse(trimmed)
        .map_err(|_| "Enter a valid Roblox ID (e.g. rbxassetid://12345) or http(s):// link.".to_string())?;
    let mut current_url = normalize_github_raw_url(&initial_url);

    for hop in 0..=4 {
        let (parsed, addrs) = validate_and_resolve_public_url(&current_url).await?;
        let host_clean = parsed
            .host_str()
            .unwrap_or_default()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_string();
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(15));
        if host_clean.parse::<IpAddr>().is_err() && !host_clean.is_empty() {
            builder = builder.resolve_to_addrs(&host_clean, &addrs);
        }
        let client = builder
            .build()
            .map_err(|e| format!("HTTP client error: {}", e))?;

        let mut resp = client
            .get(parsed.clone())
            .header("User-Agent", "Flint/2.0")
            .send()
            .await
            .map_err(|e| format!("Request failed: {}", e))?;

        let status = resp.status();
        if status.is_redirection() {
            if hop == 4 {
                return Err("Too many HTTP redirects.".to_string());
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "Redirect response missing Location header.".to_string())?;
            let next_url = parsed
                .join(loc)
                .map_err(|_| "Invalid redirect Location URL.".to_string())?;
            current_url = normalize_github_raw_url(&next_url);
            continue;
        }

        if !status.is_success() {
            return Err(format!("Remote server returned HTTP {}.", status.as_u16()));
        }

        if let Some(len) = resp.content_length() {
            if len as usize > MAX_EXTERNAL_ASSET_BYTES {
                return Err("Remote file exceeds the 25 MB limit.".to_string());
            }
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());

        let mut body = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Failed reading remote body: {}", e))?
        {
            if body.len().saturating_add(chunk.len()) > MAX_EXTERNAL_ASSET_BYTES {
                return Err("Remote file exceeds the 25 MB limit.".to_string());
            }
            body.extend_from_slice(&chunk);
        }

        let (mime, ext) = detect_asset_mime_and_ext(&body, content_type.as_deref());
        let path_name = parsed
            .path_segments()
            .and_then(|s| s.last())
            .filter(|s| !s.is_empty())
            .map(safe_basename)
            .unwrap_or_else(|| format!("imported.{}", ext));

        return Ok(FetchedExternalAsset {
            filename: path_name,
            mime_type: mime.to_string(),
            data_base64: BASE64.encode(&body),
            resolved_url: parsed.to_string(),
        });
    }

    Err("Failed to download asset.".to_string())
}

#[tauri::command]
fn window_close(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.eval("window.dispatchEvent(new Event('flint:autosave'));");
        let st = app.state::<EngineState>();
        if st.minimize_to_tray.load(Ordering::Relaxed) {
            let _ = win.hide();
        } else {
            st.shutdown_flag.store(true, Ordering::SeqCst);
            st.cleanup_once();
            app.exit(0);
        }
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed != "https://github.com/vanishedpresence/Flint" {
        return Err("External URL not allowlisted.".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed opening external URL: {}", e))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed opening external URL: {}", e))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed opening external URL: {}", e))?;
        return Ok(());
    }
}

#[tauri::command]
fn window_start_dragging(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.start_dragging();
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let data_dir = cache::flint_data_dir();
    let _ = fs::create_dir_all(&data_dir);
    let log_path = data_dir.join("flint.log");
    let truncate = fs::metadata(&log_path)
        .map(|m| m.len() > 5 * 1024 * 1024)
        .unwrap_or(false);
    let file_res = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(truncate)
        .append(!truncate)
        .open(&log_path);
    if let Ok(log_file) = file_res {
        let _ = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(std::sync::Mutex::new(log_file))
            .try_init();
    } else {
        let _ = tracing_subscriber::fmt().try_init();
    }
    let _ = rustls::crypto::ring::default_provider().install_default();
    info!("Flint engine starting (data_dir={})", data_dir.display());
    if !acquire_single_instance_lock(&data_dir) {
        std::process::exit(0);
    }

    let profile_dir = data_dir.join("profile");
    let _ = fs::create_dir_all(&profile_dir);
    let proxy_state = Arc::new(ProxyState::empty());
    let shared_cache_rules = rbx_cache::new_shared_rules();

    // If PC powered off or crashed previously while Flint was active, restore vanilla Roblox cleanly first
    if active_lock_path(&data_dir).exists() {
        info!("Detected stale active Flint lock from previous OS shutdown/restart — restoring vanilla Roblox first.");
        let _ = shutdown_roblox_and_restore(&data_dir, &shared_cache_rules);
    }

    if let Some(roblox_dir) = cache::find_roblox_dir() {
        if let Some(ver) = cache::active_roblox_version(&roblox_dir) {
            info!("Detected active Roblox client version: {}", ver);
        }
    }

    let cleaned_on_exit = Arc::new(AtomicBool::new(false));
    let shutdown_flag = Arc::new(AtomicBool::new(false));
    install_os_shutdown_hooks(
        data_dir.clone(),
        shared_cache_rules.clone(),
        cleaned_on_exit.clone(),
        shutdown_flag.clone(),
    );
    spawn_guardian_process(&data_dir);

    let engine_state = EngineState {
        data_dir: data_dir.clone(),
        proxy_state: proxy_state.clone(),
        proxy_port: AtomicU16::new(0),
        proxy_bind_ip: Mutex::new("127.0.0.1".to_string()),
        proxy_error: Mutex::new(None),
        proxy_init_mutex: tokio::sync::Mutex::new(()),
        minimize_to_tray: AtomicBool::new(true),
        ca_pem: Mutex::new(None),
        ca_trusted: AtomicBool::new(false),
        shared_cache_rules: shared_cache_rules.clone(),
        cleaned_on_exit,
        shutdown_flag: shutdown_flag.clone(),
        boot_applied: AtomicBool::new(false),
        apply_mutex: tokio::sync::Mutex::new(()),
    };

    bcs::init_windows_toast_support();

    let bcs_state = Arc::new(bcs::BcsMonitorState::load_or_new(&data_dir));
    let bcs_shutdown = shutdown_flag.clone();
    let watch_shutdown = shutdown_flag.clone();

    let app = tauri::Builder::default()
        .manage(engine_state)
        .manage(bcs_state.clone())
        .invoke_handler(tauri::generate_handler![
            files::pick_files,
            files::save_text_file,
            shirt::resolve_shirt_template,
            files::read_picked_file,
            scan_roblox_host,
            apply_to_roblox,
            set_background_settings,
            load_profiles_store,
            save_profiles_store,
            restore_roblox_defaults,
            sync_custom_fflags,
            flush_audio_cache_resync,
            fetch_external_asset,
            servers::search_rivals_servers,
            servers::join_rivals_server,
            servers::rejoin_reserved_server,
            servers::get_rivals_meta,
            servers::get_rivals_session_status,
            bcs::scan_bounty_creators,
            bcs::bcs_quick_join,
            bcs::show_bcs_windows_notification,
            bcs::update_bcs_watch_config,
            window_minimize,
            window_toggle_maximize,
            window_is_maximized,
            window_close,
            window_start_dragging,
            open_external_url
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            bcs::spawn_bcs_watcher(handle.clone(), bcs_state.clone(), bcs_shutdown.clone());
            let start_minimized = std::env::args().any(|a| a == "--minimized");
            if start_minimized {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }

            let open_item = MenuItem::with_id(app, "open", "Open Flint", true, None::<&str>)?;
            let reapply_item = MenuItem::with_id(
                app,
                "reapply",
                "Re-Sync Cache & Shaders",
                true,
                None::<&str>,
            )?;
            let restore_item = MenuItem::with_id(
                app,
                "restore",
                "Restore Vanilla Roblox",
                true,
                None::<&str>,
            )?;
            let quit_item = MenuItem::with_id(
                app,
                "quit",
                "Quit Flint",
                true,
                None::<&str>,
            )?;
            let menu = Menu::with_items(
                app,
                &[&open_item, &reapply_item, &restore_item, &quit_item],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Flint")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main_window(app),
                    "reapply" => {
                        let st = app.state::<EngineState>();
                        let profile_dir = st.data_dir.join("profile");
                        let profile_path = profile_dir.join("rivals_profile.json");
                        if let Ok(profile) = RivalsProfile::load(&profile_path) {
                            mark_active_session(&st.data_dir);
                            let sky_effect = profile
                                .rules
                                .iter()
                                .find(|r| r.category == "skybox" && r.enabled)
                                .map(|r| {
                                    if r.mode == "hlsl_shader" {
                                        skies::Effect::from_shader_id(&profile.animated_shader_sky.shader_id)
                                    } else {
                                        skies::Effect::CustomCubemap
                                    }
                                })
                                .unwrap_or(skies::Effect::Off);
                            let sky_opts = skies::SkyShaderOptions {
                                brightness: profile.animated_shader_sky.brightness,
                                rotation_speed: profile.animated_shader_sky.rotation_speed,
                                animated: profile.animated_shader_sky.enabled,
                                animation_speed: profile.animated_shader_sky.animation_speed,
                                horizon_tint: skies::parse_hex_color(&profile.animated_shader_sky.horizon_tint),
                                horizon_tint_mix: 0.16,
                            };
                            let _ = skies::apply(sky_effect, &[], &Default::default(), sky_opts);
                            let _ = rbx_cache::sync_profile_to_cache_with_proxy(
                                &st.data_dir,
                                &profile_dir,
                                &profile,
                                &st.shared_cache_rules,
                                false,
                                false,
                            );
                            if let Some(roblox_dir) = cache::find_roblox_dir() {
                                let _ = cache::patch_fflags(&roblox_dir, &profile.fflags);
                                if sky_effect != skies::Effect::Off {
                                    let _ = cache::patch_platform_textures(&roblox_dir, &profile_dir);
                                }
                            }
                        }
                    }
                    "restore" => {
                        let st = app.state::<EngineState>();
                        let _ = shutdown_roblox_and_restore(&st.data_dir, &st.shared_cache_rules);
                    }
                    "quit" => {
                        let st = app.state::<EngineState>();
                        st.shutdown_flag.store(true, Ordering::SeqCst);
                        st.cleanup_once();
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            // Start live incremental rbx-storage.db watcher thread
            let st_watch_data = data_dir.clone();
            let st_watch_rules = shared_cache_rules.clone();
            rbx_cache::spawn_watcher(st_watch_data, st_watch_rules, watch_shutdown.clone());

            tauri::async_runtime::spawn(async move {
                let st = handle.state::<EngineState>();
                // Bind CA-less Env Proxy (127.0.0.1:58443) FIRST so UI shows it online immediately.
                let _ = ensure_proxy_started(&st).await;

                let profile_dir = st.data_dir.join("profile");
                let profile_path = profile_dir.join("rivals_profile.json");
                if let Ok(profile) = RivalsProfile::load(&profile_path) {
                    st.minimize_to_tray
                        .store(profile.background_service.minimize_to_tray, Ordering::Relaxed);
                    mark_active_session(&st.data_dir);
                    let _ = st.proxy_state.reload(&profile_dir, &profile).await;
                }

                auto_apply_saved_profile_on_boot(&handle, start_minimized).await;
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let app = window.app_handle();
                    if let Some(wv) = app.get_webview_window("main") {
                        let _ = wv.eval("window.dispatchEvent(new Event('flint:autosave'));");
                    }
                    let st = app.state::<EngineState>();
                    if st.minimize_to_tray.load(Ordering::Relaxed) {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        st.shutdown_flag.store(true, Ordering::SeqCst);
                        st.cleanup_once();
                        app.exit(0);
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Flint");

    app.run(|app_handle, event| {
        match event {
            RunEvent::ExitRequested { .. } => {
                let st = app_handle.state::<EngineState>();
                st.shutdown_flag.store(true, Ordering::SeqCst);
                st.cleanup_once();
            }
            RunEvent::Exit => {
                let st = app_handle.state::<EngineState>();
                st.shutdown_flag.store(true, Ordering::SeqCst);
                st.cleanup_once();
                std::process::exit(0);
            }
            _ => {}
        }
    });
}
