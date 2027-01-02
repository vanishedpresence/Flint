"""Flint's headless engine: replaces assets with no window, tray icon or dialogs of its own.

Flint writes the rules to ``configs/Flint.json`` and starts this process. It runs
until Flint exits or writes the stop file. Modified from Fleasion (GPL-3.0).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import traceback
from pathlib import Path

RULES_CONFIG = 'Flint'


def _alive(pid: int) -> bool:
    if sys.platform == 'win32':
        import ctypes

        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == 0x102  # still running
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def main() -> None:
    # Imported here so that a missing DLL is logged instead of raising an error box.
    from PySide6.QtCore import QTimer
    from PySide6.QtWidgets import QApplication

    from fleasion.app.roblox_launch import (
        arm_windows_gdk_env_proxy_when_ready,
        create_env_proxy_lifecycle,
    )
    from fleasion.app.roblox_monitor import RobloxExitMonitor
    from fleasion.config.app_config import AppConfig
    from fleasion.config.types import ProxyMode
    from fleasion.modifications import ModificationManager
    from fleasion.proxy.master import ProxyMaster
    from fleasion.proxy.replacement_index import ReplacementIndex
    from fleasion.utils.logging import log_buffer
    from fleasion.utils.paths import CONFIG_DIR

    stop_file = CONFIG_DIR / 'stop'
    parser = argparse.ArgumentParser()
    parser.add_argument('--parent-pid', type=int)
    parser.add_argument('--check', action='store_true', help='load everything, then exit')
    args, _ = parser.parse_known_args()
    if args.check:
        return
    if args.parent_pid is None:
        sys.exit('--parent-pid is required')

    stop_file.unlink(missing_ok=True)
    app = QApplication(sys.argv[:1])
    app.setQuitOnLastWindowClosed(False)

    config = AppConfig.load()
    settings = config.settings
    settings.enabled_configs = [RULES_CONFIG]
    settings.proxy_mode = ProxyMode.ENV
    settings.proxy_features_enabled = True
    settings.clear_cache_on_launch = True
    settings.run_on_boot = False
    settings.desktop_integration = False
    config.state.first_time_setup_complete = True
    config.profiles.reconcile()

    proxy = ProxyMaster(
        settings,
        ReplacementIndex(config.profiles),
        on_proxy_start_error=lambda code, details: log_buffer.log('Flint', f'{code}: {details}'),
        settings_file=config.file,
    )
    mods = ModificationManager(cache_scraper=proxy.cache_scraper, read_only_lock_enabled=False)
    proxy.start()
    if sys.platform == 'win32':
        arm_windows_gdk_env_proxy_when_ready(proxy)

    lifecycle = create_env_proxy_lifecycle(config, proxy)
    monitor = RobloxExitMonitor(config, proxy, mods, lifecycle)
    fflags_file = CONFIG_DIR / 'fflags.json'
    applied_fflags = ''

    def load_fflags() -> None:
        nonlocal applied_fflags
        try:
            text = fflags_file.read_text(encoding='utf-8')
            if text == applied_fflags:
                return
            data = json.loads(text)
        except (OSError, ValueError):
            return
        applied_fflags = text
        config.state.custom_fflags_warning_accepted = True
        settings.custom_fflags = data.get('flags', {})
        settings.custom_fflags_enabled = bool(data.get('enabled'))
        proxy.refresh_custom_fflag_interception()

    load_fflags()
    fflags_timer = QTimer()
    fflags_timer.timeout.connect(load_fflags)
    fflags_timer.start(1000)

    roblox_timer = QTimer()
    roblox_timer.timeout.connect(monitor.check_roblox_status)
    roblox_timer.start(500)

    def check_owner() -> None:
        if stop_file.exists() or not _alive(args.parent_pid):
            app.quit()

    owner_timer = QTimer()
    owner_timer.timeout.connect(check_owner)
    owner_timer.start(1000)

    try:
        app.exec()
    finally:
        lifecycle.cancel()
        monitor.stop()
        mods.clear_managed_file_read_only()
        proxy.stop()
        mods.restore_all()
        proxy.profile_picture_spoofer.shutdown()
        config.file.flush()
        stop_file.unlink(missing_ok=True)


def _record_crash(*exc_info) -> None:
    """Write errors to a file; Flint never shows the engine's own error boxes."""
    if sys.platform == 'win32':
        base = Path(os.environ.get('LOCALAPPDATA', Path.home())) / 'Flint' / 'engine'
    else:
        base = Path.home() / '.config' / 'Flint' / 'engine'
    base.mkdir(parents=True, exist_ok=True)
    with (base / 'crash.log').open('a', encoding='utf-8') as log:
        traceback.print_exception(*exc_info, file=log)


if __name__ == '__main__':
    sys.excepthook = _record_crash
    threading.excepthook = lambda a: _record_crash(a.exc_type, a.exc_value, a.exc_traceback)
    try:
        main()
    except Exception:
        _record_crash(*sys.exc_info())
        sys.exit(1)
