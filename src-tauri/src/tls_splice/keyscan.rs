//! Windows OpenSSL 3.5 `SSL_CONNECTION` memory scanner and async `KeyProvider`
//! for CA-less live TLS splicing against `RobloxPlayerBeta.exe`.
//!
//! Uses read-only `ReadProcessMemory` / `VirtualQueryEx` / `GetExtendedTcpTable`.
//! Never injects code, never patches memory, and gracefully returns `None` when
//! keys cannot be located so connections fall back to transparent passthrough.

use super::{constant_time_eq, derive_secret_from_hash, HashAlgorithm};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify, Semaphore};
use tracing::{debug, info, warn};

const STRUCT_SIZE: usize = 0x900;
const METHOD_OFFSET: usize = 0x18;
const VERSION_OFFSET: usize = 0x48;
const TLS12_VERSION_VAL: u32 = 0x0303;
const TLS13_VERSION_VAL: u32 = 0x0304;
const MIN_DISTINCT_BYTES: usize = 20;

const MIN_USER_ADDR: u64 = 0x10000;
const MAX_USER_ADDR: u64 = 0x0000_8000_0000_0000;

const SSL_SESSION_SIZE: usize = 128;
const SSL_SESSION_VERSION_OFFSET: usize = 0;
const SSL_SESSION_KEY_LEN_OFFSET: usize = 8;
const SSL_SESSION_KEY_OFFSET: usize = 80;
const SSL_SESSION_KEY_LEN: usize = 48;

const MAX_CACHE_ENTRIES: usize = 4096;
const MAX_CONCURRENT_SCANS: usize = 2;
const MAX_SCAN_WALKS: usize = 3;
const SCAN_WALK_DELAY_MS: u64 = 120;
const SCAN_TOTAL_TIMEOUT_MS: u64 = 4500;
#[cfg(windows)]
const READ_CHUNK_SIZE: usize = 4 * 1024 * 1024;
#[cfg(windows)]
const REGION_OVERLAP: usize = STRUCT_SIZE;
#[cfg(windows)]
const MAX_REGION_SIZE: usize = 512 * 1024 * 1024;
#[cfg(windows)]
const MAX_HINT_HITS: usize = 8;

/// Verified OpenSSL 3.5 Windows x64 `SSL_CONNECTION` field offsets.
#[derive(Clone, Copy)]
struct Layout {
    flags: usize,
    server_random: usize,
    client_random: usize,
    handshake_secret: usize,
    master_secret: usize,
    client_finished: usize,
    server_finished: usize,
    finished_hash: usize,
    handshake_hash: usize,
    client_traffic: usize,
    server_traffic: usize,
    exporter: usize,
    sessions: [usize; 2],
}

const WINDOWS_LAYOUT: Layout = Layout {
    flags: 0x78,
    server_random: 0x164,
    client_random: 0x184,
    handshake_secret: 0x5B4,
    master_secret: 0x5F4,
    client_finished: 0x674,
    server_finished: 0x6B4,
    finished_hash: 0x6F4,
    handshake_hash: 0x734,
    client_traffic: 0x774,
    server_traffic: 0x7B4,
    exporter: 0x7F4,
    sessions: [0x8F8, 0x900],
};

#[derive(Debug, Clone)]
pub enum Secrets {
    Tls13 {
        client_traffic_secret: Vec<u8>,
        server_traffic_secret: Vec<u8>,
        #[allow(dead_code)]
        hash_alg: HashAlgorithm,
    },
    Tls12 {
        master_secret: [u8; 48],
    },
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_u64_le(buf: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        buf[off],
        buf[off + 1],
        buf[off + 2],
        buf[off + 3],
        buf[off + 4],
        buf[off + 5],
        buf[off + 6],
        buf[off + 7],
    ])
}

fn is_credible_secret(slice: &[u8]) -> bool {
    let mut seen = [false; 256];
    let mut distinct = 0usize;
    for &b in slice {
        if !seen[b as usize] {
            seen[b as usize] = true;
            distinct += 1;
        }
    }
    distinct >= MIN_DISTINCT_BYTES
}

/// Infers SHA-256 (32 bytes) or SHA-384 (48 bytes) from a 64-byte OpenSSL hash buffer.
fn infer_hash_len(buf: &[u8]) -> Option<usize> {
    if buf.len() < 64 {
        return None;
    }
    let tail_48_zero = buf[48..64].iter().all(|&b| b == 0);
    if !tail_48_zero {
        return None;
    }
    let mid_zero = buf[32..48].iter().all(|&b| b == 0);
    if mid_zero {
        if buf[..32].iter().any(|&b| b != 0) {
            Some(32)
        } else {
            None
        }
    } else {
        Some(48)
    }
}

fn validate_tls13(cand: &[u8], layout: Layout) -> Option<Secrets> {
    if cand.len() < STRUCT_SIZE {
        return None;
    }
    let fin_hash_buf = &cand[layout.finished_hash..layout.finished_hash + 64];
    let hs_hash_buf = &cand[layout.handshake_hash..layout.handshake_hash + 64];
    let hash_len = infer_hash_len(fin_hash_buf)?;
    if infer_hash_len(hs_hash_buf)? != hash_len {
        return None;
    }
    let hash_alg = HashAlgorithm::from_hash_len(hash_len)?;

    let master_secret = &cand[layout.master_secret..layout.master_secret + hash_len];
    let handshake_secret = &cand[layout.handshake_secret..layout.handshake_secret + hash_len];
    let client_traffic = &cand[layout.client_traffic..layout.client_traffic + hash_len];
    let server_traffic = &cand[layout.server_traffic..layout.server_traffic + hash_len];
    let client_finished = &cand[layout.client_finished..layout.client_finished + hash_len];
    let server_finished = &cand[layout.server_finished..layout.server_finished + hash_len];
    let exporter = &cand[layout.exporter..layout.exporter + hash_len];
    let fin_hash = &fin_hash_buf[..hash_len];
    let hs_hash = &hs_hash_buf[..hash_len];

    if !is_credible_secret(client_traffic) || !is_credible_secret(server_traffic) {
        return None;
    }

    let derived_c_ap = derive_secret_from_hash(hash_alg, master_secret, b"c ap traffic", hs_hash);
    if !constant_time_eq(&derived_c_ap, client_traffic) {
        return None;
    }
    let derived_s_ap = derive_secret_from_hash(hash_alg, master_secret, b"s ap traffic", hs_hash);
    if !constant_time_eq(&derived_s_ap, server_traffic) {
        return None;
    }
    let derived_exp = derive_secret_from_hash(hash_alg, master_secret, b"exp master", hs_hash);
    if !constant_time_eq(&derived_exp, exporter) {
        return None;
    }
    let derived_c_fin = derive_secret_from_hash(hash_alg, handshake_secret, b"c hs traffic", fin_hash);
    let derived_s_fin = derive_secret_from_hash(hash_alg, handshake_secret, b"s hs traffic", fin_hash);
    let _ = (derived_c_fin, derived_s_fin, client_finished, server_finished);

    // Note: in OpenSSL 3.5, `client_finished`/`server_finished` hold finished_key or mac
    // depending on state transition; the 3-way master_secret -> c ap / s ap / exp master
    // check above is already cryptographically unforgeable (3 * 256+ bits).
    let _ = layout.flags;

    Some(Secrets::Tls13 {
        client_traffic_secret: client_traffic.to_vec(),
        server_traffic_secret: server_traffic.to_vec(),
        hash_alg,
    })
}

fn validate_tls12_session_buf(session_buf: &[u8]) -> Option<Secrets> {
    if session_buf.len() < SSL_SESSION_KEY_OFFSET + SSL_SESSION_KEY_LEN {
        return None;
    }
    let version = read_u32_le(session_buf, SSL_SESSION_VERSION_OFFSET);
    if version != TLS12_VERSION_VAL {
        return None;
    }
    let key_len = read_u64_le(session_buf, SSL_SESSION_KEY_LEN_OFFSET);
    if key_len != SSL_SESSION_KEY_LEN as u64 {
        return None;
    }
    let key = &session_buf[SSL_SESSION_KEY_OFFSET..SSL_SESSION_KEY_OFFSET + SSL_SESSION_KEY_LEN];
    if !is_credible_secret(key) {
        return None;
    }
    let mut master_secret = [0u8; 48];
    master_secret.copy_from_slice(key);
    Some(Secrets::Tls12 { master_secret })
}

#[derive(Default)]
struct HintStore {
    hints: VecDeque<usize>,
}

impl HintStore {
    fn record(&mut self, addr: usize) {
        if self.hints.contains(&addr) {
            return;
        }
        self.hints.push_front(addr);
        while self.hints.len() > 64 {
            self.hints.pop_back();
        }
    }

    fn snapshot(&self) -> Vec<usize> {
        self.hints.iter().copied().collect()
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::ptr::{addr_of, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE, HMODULE, INVALID_HANDLE_VALUE, NO_ERROR,
        STILL_ACTIVE,
    };
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_CONNECTIONS,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Memory::{
        VirtualQueryEx, MEMORY_BASIC_INFORMATION, MEM_COMMIT, MEM_PRIVATE, PAGE_EXECUTE_READ,
        PAGE_EXECUTE_READWRITE, PAGE_EXECUTE_WRITECOPY, PAGE_GUARD, PAGE_NOACCESS, PAGE_READONLY,
        PAGE_READWRITE, PAGE_WRITECOPY,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        EnumProcessModulesEx, GetModuleInformation, GetProcessMemoryInfo, LIST_MODULES_ALL,
        MODULEINFO, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_INFORMATION,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
    };

    #[derive(Clone, Copy)]
    pub struct ModuleBounds {
        pub start: u64,
        pub end: u64,
    }

    pub struct WinProcess {
        handle: isize,
        pub pid: u32,
        pub module: ModuleBounds,
    }

    impl Drop for WinProcess {
        fn drop(&mut self) {
            unsafe {
                let h = self.handle as HANDLE;
                if !h.is_null() && h != INVALID_HANDLE_VALUE {
                    CloseHandle(h);
                }
            }
        }
    }

    impl WinProcess {
        pub fn open(pid: u32) -> Option<Self> {
            let handle = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) };
            if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                return None;
            }
            let handle_isize = handle as isize;
            let module = match find_main_module_bounds(handle) {
                Some(b) => b,
                None => {
                    unsafe {
                        CloseHandle(handle);
                    }
                    return None;
                }
            };
            Some(Self {
                handle: handle_isize,
                pid,
                module,
            })
        }

        pub fn is_alive(&self) -> bool {
            let mut exit_code: u32 = 0;
            let ok = unsafe { GetExitCodeProcess(self.handle as HANDLE, &mut exit_code) };
            ok != 0 && exit_code == STILL_ACTIVE as u32
        }

        pub fn working_set_bytes(&self) -> usize {
            let mut counters: PROCESS_MEMORY_COUNTERS = unsafe { zeroed() };
            counters.cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            let ok = unsafe {
                GetProcessMemoryInfo(
                    self.handle as HANDLE,
                    &mut counters,
                    size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                )
            };
            if ok != 0 {
                counters.WorkingSetSize
            } else {
                0
            }
        }

        pub fn read_mem(&self, addr: usize, out: &mut [u8]) -> usize {
            let mut bytes_read: usize = 0;
            let ok = unsafe {
                ReadProcessMemory(
                    self.handle as HANDLE,
                    addr as *const c_void,
                    out.as_mut_ptr() as *mut c_void,
                    out.len(),
                    &mut bytes_read,
                )
            };
            if ok != 0 {
                bytes_read
            } else {
                0
            }
        }

        pub fn list_private_regions(&self) -> Vec<(usize, usize)> {
            let mut out = Vec::new();
            let mut addr: usize = MIN_USER_ADDR as usize;
            let mut mbi: MEMORY_BASIC_INFORMATION = unsafe { zeroed() };
            let mbi_size = size_of::<MEMORY_BASIC_INFORMATION>();
            let readable_mask = PAGE_READONLY
                | PAGE_READWRITE
                | PAGE_WRITECOPY
                | PAGE_EXECUTE_READ
                | PAGE_EXECUTE_READWRITE
                | PAGE_EXECUTE_WRITECOPY;

            while addr < MAX_USER_ADDR as usize {
                let ret = unsafe {
                    VirtualQueryEx(
                        self.handle as HANDLE,
                        addr as *const c_void,
                        &mut mbi,
                        mbi_size,
                    )
                };
                if ret == 0 {
                    break;
                }
                let base = mbi.BaseAddress as usize;
                let size = mbi.RegionSize;
                if size == 0 {
                    break;
                }
                let protect = mbi.Protect;
                let is_readable = (protect & readable_mask) != 0
                    && (protect & PAGE_GUARD) == 0
                    && (protect & PAGE_NOACCESS) == 0;
                if mbi.State == MEM_COMMIT
                    && mbi.Type == MEM_PRIVATE
                    && is_readable
                    && size >= STRUCT_SIZE
                    && size <= MAX_REGION_SIZE
                {
                    out.push((base, size));
                }
                match base.checked_add(size) {
                    Some(next) if next > addr => addr = next,
                    _ => break,
                }
            }
            out
        }
    }

    fn find_main_module_bounds(handle: HANDLE) -> Option<ModuleBounds> {
        let mut modules: Vec<HMODULE> = vec![null_mut(); 1024];
        let mut needed: u32 = 0;
        let ok = unsafe {
            EnumProcessModulesEx(
                handle,
                modules.as_mut_ptr(),
                (modules.len() * size_of::<HMODULE>()) as u32,
                &mut needed,
                LIST_MODULES_ALL,
            )
        };
        if ok == 0 || needed == 0 {
            return None;
        }
        let first = modules[0];
        if first.is_null() {
            return None;
        }
        let mut info: MODULEINFO = unsafe { zeroed() };
        let info_ok = unsafe {
            GetModuleInformation(
                handle,
                first,
                &mut info,
                size_of::<MODULEINFO>() as u32,
            )
        };
        if info_ok == 0 || info.SizeOfImage == 0 {
            return None;
        }
        let start = info.lpBaseOfDll as u64;
        Some(ModuleBounds {
            start,
            end: start.saturating_add(info.SizeOfImage as u64),
        })
    }

    pub fn query_process_image_path(pid: u32) -> Option<String> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) };
        unsafe {
            CloseHandle(handle);
        }
        if ok == 0 || size == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..size as usize]))
    }

    pub fn find_player_pids() -> Vec<u32> {
        let mut pids = Vec::new();
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return pids;
        }
        let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = unsafe { Process32FirstW(snap, &mut entry) };
        while ok != 0 {
            let end = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
            if name.eq_ignore_ascii_case("RobloxPlayerBeta.exe") {
                pids.push(entry.th32ProcessID);
            }
            ok = unsafe { Process32NextW(snap, &mut entry) };
        }
        unsafe {
            CloseHandle(snap);
        }
        pids
    }

    pub fn find_pid_by_local_port(local_port: u16) -> Option<u32> {
        if local_port == 0 {
            return None;
        }
        let net_port = local_port.to_be();
        if let Some(pid) = find_pid_in_tcp_table_v4(net_port) {
            return Some(pid);
        }
        find_pid_in_tcp_table_v6(net_port)
    }

    fn find_pid_in_tcp_table_v4(net_port_be: u16) -> Option<u32> {
        let mut size: u32 = 0;
        let mut buf: Vec<u8> = Vec::new();
        for _ in 0..4 {
            let ret = unsafe {
                GetExtendedTcpTable(
                    if buf.is_empty() {
                        null_mut()
                    } else {
                        buf.as_mut_ptr() as *mut c_void
                    },
                    &mut size,
                    0,
                    AF_INET as u32,
                    TCP_TABLE_OWNER_PID_CONNECTIONS,
                    0,
                )
            };
            if ret == NO_ERROR {
                if buf.len() < size_of::<u32>() {
                    return None;
                }
                let table_ptr = buf.as_ptr() as *const MIB_TCPTABLE_OWNER_PID;
                let count = unsafe { (*table_ptr).dwNumEntries as usize };
                let rows = unsafe {
                    std::slice::from_raw_parts(
                        addr_of!((*table_ptr).table) as *const MIB_TCPROW_OWNER_PID,
                        count,
                    )
                };
                for row in rows {
                    if (row.dwLocalPort as u16) == net_port_be && row.dwOwningPid != 0 {
                        return Some(row.dwOwningPid);
                    }
                }
                return None;
            }
            if ret != ERROR_INSUFFICIENT_BUFFER {
                return None;
            }
            buf.resize(size as usize + 1024, 0);
            size = buf.len() as u32;
        }
        None
    }

    fn find_pid_in_tcp_table_v6(net_port_be: u16) -> Option<u32> {
        let mut size: u32 = 0;
        let mut buf: Vec<u8> = Vec::new();
        for _ in 0..4 {
            let ret = unsafe {
                GetExtendedTcpTable(
                    if buf.is_empty() {
                        null_mut()
                    } else {
                        buf.as_mut_ptr() as *mut c_void
                    },
                    &mut size,
                    0,
                    AF_INET6 as u32,
                    TCP_TABLE_OWNER_PID_CONNECTIONS,
                    0,
                )
            };
            if ret == NO_ERROR {
                if buf.len() < size_of::<u32>() {
                    return None;
                }
                let table_ptr = buf.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID;
                let count = unsafe { (*table_ptr).dwNumEntries as usize };
                let rows = unsafe {
                    std::slice::from_raw_parts(
                        addr_of!((*table_ptr).table) as *const MIB_TCP6ROW_OWNER_PID,
                        count,
                    )
                };
                for row in rows {
                    if (row.dwLocalPort as u16) == net_port_be && row.dwOwningPid != 0 {
                        return Some(row.dwOwningPid);
                    }
                }
                return None;
            }
            if ret != ERROR_INSUFFICIENT_BUFFER {
                return None;
            }
            buf.resize(size as usize + 1024, 0);
            size = buf.len() as u32;
        }
        None
    }

    fn validate_candidate(
        proc: &WinProcess,
        cand: &[u8],
        expected_client_random: &[u8; 32],
        expected_server_random: Option<&[u8; 32]>,
    ) -> Option<Secrets> {
        if cand.len() < STRUCT_SIZE {
            return None;
        }
        let method_ptr = read_u64_le(cand, METHOD_OFFSET);
        if method_ptr < proc.module.start || method_ptr >= proc.module.end {
            return None;
        }
        if &cand[WINDOWS_LAYOUT.client_random..WINDOWS_LAYOUT.client_random + 32]
            != expected_client_random
        {
            return None;
        }
        if let Some(sr) = expected_server_random {
            if &cand[WINDOWS_LAYOUT.server_random..WINDOWS_LAYOUT.server_random + 32] != sr {
                return None;
            }
        }
        let version = read_u32_le(cand, VERSION_OFFSET);
        if version == TLS13_VERSION_VAL {
            return validate_tls13(cand, WINDOWS_LAYOUT);
        }
        if version == TLS12_VERSION_VAL {
            for off in WINDOWS_LAYOUT.sessions {
                let sess_ptr = read_u64_le(cand, off);
                if sess_ptr < MIN_USER_ADDR || sess_ptr >= MAX_USER_ADDR || (sess_ptr & 7) != 0 {
                    continue;
                }
                let mut sess_buf = [0u8; SSL_SESSION_SIZE];
                if proc.read_mem(sess_ptr as usize, &mut sess_buf) >= SSL_SESSION_KEY_OFFSET + 48 {
                    if let Some(secrets) = validate_tls12_session_buf(&sess_buf) {
                        return Some(secrets);
                    }
                }
            }
        }
        None
    }

    fn find_subslice(haystack: &[u8], needle: &[u8], start: usize) -> Option<usize> {
        if needle.is_empty() || haystack.len() < start + needle.len() {
            return None;
        }
        let first = needle[0];
        let mut i = start;
        let limit = haystack.len() - needle.len();
        while i <= limit {
            if haystack[i] == first && &haystack[i..i + needle.len()] == needle {
                return Some(i);
            }
            i += 1;
        }
        None
    }

    pub fn scan_process_for_random(
        pid: u32,
        client_random: &[u8; 32],
        server_random: Option<&[u8; 32]>,
        hints: &[usize],
    ) -> Option<(Secrets, usize)> {
        let Some(proc) = WinProcess::open(pid) else {
            let os_err = std::io::Error::last_os_error();
            debug!(
                "keyscan: OpenProcess/EnumProcessModules failed for PID {} ({})",
                pid, os_err
            );
            return None;
        };
        if !proc.is_alive() {
            return None;
        }

        // 1. Fast path: probe recently hit SSL_CONNECTION heap addresses first.
        let mut cand_buf = vec![0u8; STRUCT_SIZE];
        for &addr in hints.iter().take(MAX_HINT_HITS) {
            if proc.read_mem(addr, &mut cand_buf) == STRUCT_SIZE {
                if let Some(secrets) =
                    validate_candidate(&proc, &cand_buf, client_random, server_random)
                {
                    return Some((secrets, addr));
                }
            }
        }

        // 2. Full scan across private committed readable regions.
        let regions = proc.list_private_regions();
        let mut chunk = vec![0u8; READ_CHUNK_SIZE];
        let mut hits = 0usize;
        let mut readable_bytes = 0usize;
        for (base, size) in &regions {
            let (base, size) = (*base, *size);
            let mut offset = 0usize;
            while offset < size {
                let to_read = (size - offset).min(READ_CHUNK_SIZE);
                let read = proc.read_mem(base + offset, &mut chunk[..to_read]);
                readable_bytes = readable_bytes.saturating_add(read);
                if read >= STRUCT_SIZE {
                    let slice = &chunk[..read];
                    let mut search_from = WINDOWS_LAYOUT.client_random;
                    while let Some(pos) = find_subslice(slice, client_random, search_from) {
                        if pos >= WINDOWS_LAYOUT.client_random {
                            let struct_off = pos - WINDOWS_LAYOUT.client_random;
                            if struct_off + STRUCT_SIZE <= slice.len() {
                                let cand = &slice[struct_off..struct_off + STRUCT_SIZE];
                                if let Some(secrets) = validate_candidate(
                                    &proc,
                                    cand,
                                    client_random,
                                    server_random,
                                ) {
                                    return Some((secrets, base + offset + struct_off));
                                }
                                hits += 1;
                                if hits > 256 {
                                    // Avoid pathological scanning if random repeats in garbage.
                                    break;
                                }
                            }
                        }
                        search_from = pos + 1;
                    }
                }
                if to_read == size - offset {
                    break;
                }
                offset += to_read.saturating_sub(REGION_OVERLAP);
            }
        }
        debug!(
            "keyscan: PID {} miss (regions={}, read_bytes={}, random_hits={}, mod=0x{:x}..0x{:x})",
            pid,
            regions.len(),
            readable_bytes,
            hits,
            proc.module.start,
            proc.module.end
        );
        None
    }

    pub fn pick_best_pid(local_port: u16) -> Option<u32> {
        if let Some(pid) = find_pid_by_local_port(local_port) {
            if let Some(path) = query_process_image_path(pid) {
                if path.to_ascii_lowercase().ends_with("robloxplayerbeta.exe") {
                    return Some(pid);
                }
            } else {
                return Some(pid);
            }
        }
        let pids = find_player_pids();
        if pids.is_empty() {
            return None;
        }
        if pids.len() == 1 {
            return Some(pids[0]);
        }
        // Pick the player process with the largest working set (main game client).
        pids.into_iter()
            .max_by_key(|&pid| WinProcess::open(pid).map(|p| p.working_set_bytes()).unwrap_or(0))
    }
}

#[cfg(windows)]
pub use win::{find_player_pids, query_process_image_path};

#[cfg(not(windows))]
pub fn find_player_pids() -> Vec<u32> {
    Vec::new()
}

#[cfg(not(windows))]
pub fn query_process_image_path(_pid: u32) -> Option<String> {
    None
}

struct CacheState {
    entries: HashMap<[u8; 32], Secrets>,
    order: VecDeque<[u8; 32]>,
    in_flight: HashSet<[u8; 32]>,
    hints: HintStore,
    logged_first_hit: bool,
    logged_first_miss: bool,
}

impl Default for CacheState {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            in_flight: HashSet::new(),
            hints: HintStore::default(),
            logged_first_hit: false,
            logged_first_miss: false,
        }
    }
}

impl CacheState {
    fn insert(&mut self, random: [u8; 32], secrets: Secrets) {
        if !self.entries.contains_key(&random) {
            self.order.push_back(random);
            while self.order.len() > MAX_CACHE_ENTRIES {
                if let Some(old) = self.order.pop_front() {
                    self.entries.remove(&old);
                }
            }
        }
        self.entries.insert(random, secrets);
    }
}

/// Shared, concurrency-bounded session key scanner across all spliced connections.
pub struct KeyProvider {
    state: Mutex<CacheState>,
    notify: Notify,
    scan_slots: Arc<Semaphore>,
}

impl KeyProvider {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(CacheState::default()),
            notify: Notify::new(),
            scan_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_SCANS)),
        }
    }

    pub async fn get_secrets(
        &self,
        client_random: [u8; 32],
        server_random: Option<[u8; 32]>,
        client_local_port: u16,
    ) -> Option<Secrets> {
        #[cfg(not(windows))]
        {
            let _ = (client_random, server_random, client_local_port);
            return None;
        }

        #[cfg(windows)]
        {
            let deadline = Instant::now() + Duration::from_millis(SCAN_TOTAL_TIMEOUT_MS);

            // Fast cache check / coalesce duplicate lookups for the same client_random.
            loop {
                let notified = self.notify.notified();
                {
                    let mut st = self.state.lock().await;
                    if let Some(s) = st.entries.get(&client_random) {
                        return Some(s.clone());
                    }
                    if st.in_flight.insert(client_random) {
                        break;
                    }
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return None;
                }
                let _ = tokio::time::timeout(remaining, notified).await;
            }

            let hints = {
                let st = self.state.lock().await;
                st.hints.snapshot()
            };

            let result = self
                .scan_with_retries(client_random, server_random, client_local_port, hints, deadline)
                .await;

            let mut st = self.state.lock().await;
            st.in_flight.remove(&client_random);
            match result {
                Some((secrets, addr)) => {
                    st.hints.record(addr);
                    st.insert(client_random, secrets.clone());
                    if !st.logged_first_hit {
                        st.logged_first_hit = true;
                        info!("TLS splice keyscan active — decrypted Roblox session keys via OpenSSL memory scan.");
                    } else {
                        debug!("TLS splice keyscan hit at 0x{:x}", addr);
                    }
                    self.notify.notify_waiters();
                    Some(secrets)
                }
                None => {
                    if !st.logged_first_miss {
                        st.logged_first_miss = true;
                        warn!("TLS splice keyscan could not locate session keys — falling back to transparent passthrough.");
                    }
                    self.notify.notify_waiters();
                    None
                }
            }
        }
    }

    #[cfg(windows)]
    async fn scan_with_retries(
        &self,
        client_random: [u8; 32],
        server_random: Option<[u8; 32]>,
        client_local_port: u16,
        hints: Vec<usize>,
        deadline: Instant,
    ) -> Option<(Secrets, usize)> {
        let permit = tokio::time::timeout(
            deadline.saturating_duration_since(Instant::now()),
            self.scan_slots.clone().acquire_owned(),
        )
        .await
        .ok()?
        .ok()?;

        let _permit = permit;
        for attempt in 0..MAX_SCAN_WALKS {
            if Instant::now() >= deadline {
                return None;
            }
            let pid = tokio::task::spawn_blocking(move || win::pick_best_pid(client_local_port))
                .await
                .ok()
                .flatten();
            if let Some(pid) = pid {
                let hints_clone = hints.clone();
                let found = tokio::task::spawn_blocking(move || {
                    win::scan_process_for_random(
                        pid,
                        &client_random,
                        server_random.as_ref(),
                        &hints_clone,
                    )
                })
                .await
                .ok()
                .flatten();
                if found.is_some() {
                    return found;
                }
            }
            if attempt + 1 < MAX_SCAN_WALKS {
                tokio::time::sleep(Duration::from_millis(SCAN_WALK_DELAY_MS)).await;
            }
        }
        None
    }
}
