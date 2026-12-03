//! Provides the parent-PID wait primitive used by `--flint-guardian`.

#[cfg(windows)]
mod win32 {
    use libloading::{Library, Symbol};

    type OpenProcessFn = unsafe extern "system" fn(u32, i32, u32) -> isize;
    type WaitForSingleObjectFn = unsafe extern "system" fn(isize, u32) -> u32;
    type CloseHandleFn = unsafe extern "system" fn(isize) -> i32;

    pub fn wait_for_pid_exit(pid: u32) {
        let Ok(kernel32) = (unsafe { Library::new("kernel32.dll") }) else {
            return;
        };
        unsafe {
            let Ok(open_process): Result<Symbol<OpenProcessFn>, _> =
                kernel32.get(b"OpenProcess\0")
            else {
                return;
            };
            let Ok(wait_for_single_object): Result<Symbol<WaitForSingleObjectFn>, _> =
                kernel32.get(b"WaitForSingleObject\0")
            else {
                return;
            };
            let Ok(close_handle): Result<Symbol<CloseHandleFn>, _> =
                kernel32.get(b"CloseHandle\0")
            else {
                return;
            };

            const SYNCHRONIZE: u32 = 0x0010_0000;
            const INFINITE: u32 = 0xFFFF_FFFF;
            let handle = open_process(SYNCHRONIZE, 0, pid);
            if handle != 0 {
                wait_for_single_object(handle, INFINITE);
                close_handle(handle);
            }
        }
    }
}

#[cfg(windows)]
pub fn wait_for_parent_process(pid: u32) {
    win32::wait_for_pid_exit(pid);
}

#[cfg(not(windows))]
pub fn wait_for_parent_process(_pid: u32) {}
