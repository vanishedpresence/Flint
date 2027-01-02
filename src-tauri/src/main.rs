// Prevents an extra console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = flint_lib::sky_compile_worker() {
        std::process::exit(code);
    }
    if let Some(code) = flint_lib::flint_guardian_worker() {
        std::process::exit(code);
    }
    if let Some(code) = flint_lib::bcs_quick_join_worker() {
        std::process::exit(code);
    }
    flint_lib::run();
}
