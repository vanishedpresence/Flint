import { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Download,
  FolderOpen,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Volume2,
  Wrench,
} from 'lucide-react';
import type {
  ArenaTextureItem,
  BackgroundServiceSettings,
  CustomFflagsConfig,
  SkyboxConfig,
  SoundSlotConfig,
} from '../types/studio';
import { buildRivalsManifest } from '../utils/clientProfile';
import { rgbaToPngDataUrl, uint8ArrayToBase64 } from '../utils/canvasHelpers';
import {
  applyOverridesToRoblox,
  flushAudioCacheResync,
  formatProxyListenerSummary,
  isTauriDesktop,
  restoreRobloxDefaults,
  scanHostRoblox,
  type HostRobloxStatus,
} from '../utils/desktopBridge';
import { bakeAnimatedShaderFrames, bakeSkyCubemapFaces } from '../utils/skyCubemapBaker';
import { encodeWavBytes, processSamples, synthesizePresetSamples } from '../utils/wavEncoder';
import { CustomFflagsPanel } from './CustomFflagsPanel';

interface ClientEngineProps {
  skybox: SkyboxConfig;
  activeTexture: ArenaTextureItem;
  sounds: SoundSlotConfig[];
  fflags: Record<string, string | number | boolean>;
  customFflags: CustomFflagsConfig;
  backgroundService: BackgroundServiceSettings;
  removeArms: boolean;
  onUpdateBackgroundService: (patch: Partial<BackgroundServiceSettings>) => void;
  onUpdateFflag: (key: string, value: string | number | boolean) => void;
  onUpdateCustomFflags: (next: CustomFflagsConfig) => void;
  onUpdateSound: (id: SoundSlotConfig['id'], patch: Partial<SoundSlotConfig>) => void;
  onToggleRemoveArms: (next: boolean) => void;
}

export function ClientEngine({
  skybox,
  activeTexture,
  sounds,
  fflags,
  customFflags,
  backgroundService,
  removeArms,
  onUpdateBackgroundService,
  onUpdateFflag,
  onUpdateCustomFflags,
  onUpdateSound,
  onToggleRemoveArms,
}: ClientEngineProps) {
  const [hostStatus, setHostStatus] = useState<HostRobloxStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const runningInTauri = isTauriDesktop();

  const fetchHostStatus = async (silent = false) => {
    if (!silent) {
      setLoadingStatus(true);
    }
    try {
      setHostStatus(await scanHostRoblox());
    } catch {
      // Ignore transient probe errors
    } finally {
      if (!silent) {
        setLoadingStatus(false);
      }
    }
  };

  useEffect(() => {
    fetchHostStatus();
  }, []);

  useEffect(() => {
    if (!runningInTauri || hostStatus?.proxyPort === 443) {
      return;
    }
    const timer = window.setInterval(() => {
      fetchHostStatus(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [runningInTauri, hostStatus?.proxyPort]);

  const proxySummary = formatProxyListenerSummary(hostStatus, runningInTauri);

  const skyActive = skybox.enabled && skybox.source !== 'none' && skybox.shaderId !== 'none';
  const texActive = activeTexture.enabled && activeTexture.id !== 'none';
  const activeSoundCount = sounds.filter((s) => s.enabled && s.presetId !== 'none').length;

  const assembleClientPayload = () => {
    let skyboxFramesBase64: Array<{ filename: string; dataBase64: string }> = [];
    if (skyActive) {
      const cubemapFaces = bakeSkyCubemapFaces(skybox);
      if (skybox.customFrames.length > 0) {
        skyboxFramesBase64 = [
          ...cubemapFaces,
          ...skybox.customFrames.map((dataUrl, i) => ({
            filename: `frame_${String(i).padStart(2, '0')}.png`,
            dataBase64: dataUrl,
          })),
        ];
      } else if (skybox.animated) {
        const count = Math.min(8, Math.max(4, Math.round(skybox.fps / 3)));
        skyboxFramesBase64 = [...cubemapFaces, ...bakeAnimatedShaderFrames(skybox, count)];
      } else {
        skyboxFramesBase64 = cubemapFaces;
      }
    }

    const animatedCount = skyboxFramesBase64.filter((f) => f.filename.startsWith('frame_')).length;
    const manifest = buildRivalsManifest({
      skybox,
      skyboxFrameCount: Math.max(1, animatedCount),
      activeTexture,
      sounds,
      fflags,
      backgroundService,
      removeArms,
    });

    const arenaTextureBase64 = texActive
      ? rgbaToPngDataUrl(activeTexture.rawPixels, activeTexture.width, activeTexture.height)
      : '';

    const soundsBase64 = sounds
      .filter((s) => s.enabled && s.presetId !== 'none' && s.presetId !== 'silent')
      .map((s) => {
        const raw = s.customSamples ?? synthesizePresetSamples(s.presetId, s.sampleRate);
        const proc = processSamples(raw, s.pitch, s.gain, s.trimStart, s.trimEnd);
        const wav = encodeWavBytes(proc, s.sampleRate);
        return {
          filename: `${s.id}.wav`,
          dataBase64: uint8ArrayToBase64(wav),
        };
      });

    return {
      manifest,
      fflags,
      customFflags,
      skyboxFramesBase64,
      arenaTextureBase64,
      soundsBase64,
      clearCache: backgroundService.autoClearCache,
      patchPlatformContent: backgroundService.syncPlatformContent,
    };
  };

  const handleApplyLocalHost = async () => {
    setBusyAction(true);
    setActionFeedback(null);
    try {
      const payload = assembleClientPayload();
      const data = await applyOverridesToRoblox(payload);
      if (!data.patched) {
        setActionFeedback({
          ok: false,
          text:
            data.hint ||
            data.error ||
            'Download Desktop App (.zip) and run setup_and_build.bat on Windows to launch Flint.exe.',
        });
      } else {
        const shaderSummary = data.shaderPacksPatched
          ? `Compiled ${data.shaderEffect || 'sky'} shader into ${data.shaderPacksPatched} pack(s)`
          : data.shaderError
            ? `Shader compile note: ${data.shaderError}`
            : skyActive
              ? `${data.ddsFacesWritten ?? 0} DDS sky faces`
              : 'Vanilla sky restored';
        const audioNote =
          data.evictedAudioEntries && data.evictedAudioEntries > 0
            ? ` Evicted ${data.evictedAudioEntries} stale audio entry(s) so RIVALS re-fetches custom sounds.`
            : '';
        const cacheSummary = `${data.cachePatchedEntries ?? 0} cache KTX2/asset entries patched (${data.watcherActive ? 'live watcher active' : 'static sync'}).${audioNote}`;
        const route = data.hostsActive
          ? `Proxy active (${data.proxyBindIp || '127.0.0.1'}:${data.proxyPort ?? 443})`
          : `${data.proxyRulesLoaded ?? 0} proxy rules armed`;
        const restartNote = data.closedRoblox ? ' Closed running Roblox to apply shaders & cache — launch Roblox now.' : '';
        const hintNote = data.hint
          ? ` ${data.hint}`
          : data.proxyPort !== 443 && data.proxyError
            ? ` ${data.proxyError}`
            : '';
        const needsAdminForSfx = Boolean(
          data.proxyRulesLoaded && data.proxyRulesLoaded > 0 && (data.proxyPort !== 443 || !data.hostsActive),
        );
        setActionFeedback({
          ok: !needsAdminForSfx,
          text: `${shaderSummary}. ${cacheSummary} ${route}.${restartNote}${hintNote}`,
        });
        fetchHostStatus();
      }
    } catch {
      setActionFeedback({ ok: false, text: 'Could not reach Flint background service.' });
    } finally {
      setBusyAction(false);
    }
  };

  const handleFlushAudioCache = async () => {
    setBusyAction(true);
    setActionFeedback(null);
    try {
      const res = await flushAudioCacheResync();
      if (!res) {
        setActionFeedback({
          ok: false,
          text: 'Audio cache flushing runs inside the native Windows desktop engine (Flint.exe).',
        });
      } else {
        const needsAdminForSfx = Boolean(
          res.proxyRulesLoaded && res.proxyRulesLoaded > 0 && (res.proxyPort !== 443 || !res.hostsActive),
        );
        const hintNote = res.hint
          ? ` ${res.hint}`
          : res.proxyPort !== 443 && res.proxyError
            ? ` ${res.proxyError}`
            : '';
        setActionFeedback({
          ok: !needsAdminForSfx,
          text: `Flushed ${res.evictedAudioEntries ?? 0} cached audio/manifest entry(s) and re-synced ${res.cachePatchedEntries ?? 0} cache item(s). ${
            res.closedRoblox ? 'Closed running Roblox — relaunch RIVALS to load new sounds.' : 'Launch or rejoin RIVALS to load custom sounds.'
          }${hintNote}`,
        });
        fetchHostStatus();
      }
    } catch (err) {
      setActionFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Could not flush audio cache.',
      });
    } finally {
      setBusyAction(false);
    }
  };

  const handleRestoreVanilla = async () => {
    setBusyAction(true);
    setActionFeedback(null);
    try {
      const res = await restoreRobloxDefaults();
      if (!res) {
        setActionFeedback({ ok: false, text: 'Restore Vanilla runs automatically inside Flint.exe on Windows.' });
      } else {
        setActionFeedback({
          ok: true,
          text: `Restored ${res.restoredShaders} vanilla shader pack(s), ${res.restoredCacheEntries} cached asset(s), and ${res.restoredDdsFaces} DDS sky texture(s).`,
        });
        fetchHostStatus();
      }
    } catch {
      setActionFeedback({ ok: false, text: 'Failed to restore vanilla Roblox files.' });
    } finally {
      setBusyAction(false);
    }
  };

  const handlePatchSelectedFolder = async () => {
    const picker = (
      window as unknown as { showDirectoryPicker?: (opts?: { mode?: string }) => Promise<FileSystemDirectoryHandle> }
    ).showDirectoryPicker;
    if (!picker) {
      setActionFeedback({
        ok: false,
        text: 'Folder picker unavailable here; run Flint.exe natively on Windows.',
      });
      return;
    }

    setBusyAction(true);
    setActionFeedback(null);
    try {
      const rootDir = await picker({ mode: 'readwrite' });
      const payload = assembleClientPayload();

      const mergedFlags: Record<string, string | number | boolean> = { ...fflags };
      if (customFflags.enabled && customFflags.warningAccepted) {
        mergedFlags.DFIntSecondsBetweenDynamicVariableReloading = 2;
        for (const [k, v] of Object.entries(customFflags.flags)) {
          mergedFlags[k] = v;
        }
      }

      const clientSettings = await rootDir.getDirectoryHandle('ClientSettings', { create: true });
      const fflagsFile = await clientSettings.getFileHandle('ClientAppSettings.json', { create: true });
      const fw = await fflagsFile.createWritable();
      await fw.write(JSON.stringify(mergedFlags, null, 2));
      await fw.close();

      const assetsDir = await rootDir.getDirectoryHandle('Flint_Assets', { create: true });
      const profileHandle = await assetsDir.getFileHandle('rivals_profile.json', { create: true });
      const pw = await profileHandle.createWritable();
      await pw.write(JSON.stringify(payload.manifest, null, 2));
      await pw.close();

      if (payload.arenaTextureBase64) {
        const texHandle = await assetsDir.getFileHandle('arena_texture.png', { create: true });
        const texBin = await (await fetch(payload.arenaTextureBase64)).blob();
        const tw = await texHandle.createWritable();
        await tw.write(texBin);
        await tw.close();
      }

      setActionFeedback({
        ok: true,
        text: 'Wrote ClientAppSettings.json, rivals_profile.json, and active assets into your Roblox folder.',
      });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setActionFeedback({
          ok: false,
          text: 'Could not write to selected folder. Choose your active Roblox version directory.',
        });
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleDownloadDesktopApp = async () => {
    setBusyAction(true);
    setActionFeedback(null);
    try {
      const payload = assembleClientPayload();
      const resp = await fetch('/api/export-desktop-project', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) throw new Error(`Packaging failed (${resp.status})`);
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Flint-Desktop.zip';
      a.click();
      URL.revokeObjectURL(url);
      setActionFeedback({
        ok: true,
        text: 'Downloaded Flint-Desktop.zip. Extract on Windows and double-click setup_and_build.bat to build & launch Flint.exe.',
      });
    } catch (err) {
      setActionFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to build Windows desktop project package.',
      });
    } finally {
      setBusyAction(false);
    }
  };

  const manifest = buildRivalsManifest({
    skybox,
    skyboxFrameCount: skyActive && skybox.animated ? Math.min(12, Math.max(4, skybox.fps)) : 1,
    activeTexture,
    sounds,
    fflags,
    backgroundService,
    removeArms,
  });

  return (
    <div className="space-y-5">
      {/* Top Row: Background Service + FFlags */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        <section aria-labelledby="engine-host-heading" className="lg:col-span-7 fl-panel p-5 flex flex-col justify-between gap-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 id="engine-host-heading" className="text-base font-semibold text-[var(--fl-text)]">
                Desktop Engine
              </h2>
              <p className="text-xs text-[var(--fl-muted)] mt-1">
                Manages D3D11 sky shaders, arena textures, WAV audio overrides, and FFlags. Quitting Flint closes Roblox and restores vanilla files.
              </p>
            </div>
            <button
              type="button"
              onClick={() => fetchHostStatus(false)}
              disabled={loadingStatus}
              aria-label="Scan local Roblox client"
              className="fl-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs cursor-pointer shrink-0 disabled:opacity-50"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Scan PC
            </button>
          </div>

          {/* Engine Diagnostics Strip — flattened hairline layout */}
          <div
            data-testid="engine-diagnostics-strip"
            className="grid grid-cols-2 sm:grid-cols-4 border-y border-[var(--fl-rim)] divide-y sm:divide-y-0 sm:divide-x divide-[var(--fl-rim)] text-xs"
          >
            <div className="py-2.5 sm:pr-3">
              <div className="text-[var(--fl-muted)] text-[11px] flex items-center gap-1.5">
                <Activity className="w-3 h-3" />
                Proxy Listener
              </div>
              <div className="font-mono font-medium mt-1">
                {runningInTauri ? (
                  <span className={proxySummary.online ? 'text-[#5ce0a0]' : 'text-[#e6b450]'}>
                    {proxySummary.label}
                  </span>
                ) : (
                  <span className="text-[var(--fl-text-secondary)]">Desktop Only</span>
                )}
              </div>
            </div>
            <div className="py-2.5 sm:px-3">
              <div className="text-[var(--fl-muted)] text-[11px]">Hosts Redirect</div>
              <div className="font-mono font-medium mt-1">
                {runningInTauri ? (
                  hostStatus?.hostsActive ? (
                    <span className="text-[#5ce0a0]">Active</span>
                  ) : (
                    <span className="text-[var(--fl-muted)]">Standby</span>
                  )
                ) : (
                  <span className="text-[var(--fl-text-secondary)]">Windows Hosts</span>
                )}
              </div>
            </div>
            <div className="py-2.5 sm:px-3">
              <div className="text-[var(--fl-muted)] text-[11px]">rbx-storage.db</div>
              <div className="font-mono font-medium mt-1">
                {hostStatus?.hasStorageDb ? (
                  <span className="text-[#5ce0a0]">Detected</span>
                ) : (
                  <span className="text-[var(--fl-muted)]">Pending Scan</span>
                )}
              </div>
            </div>
            <div className="py-2.5 sm:pl-3">
              <div className="text-[var(--fl-muted)] text-[11px]">Audio Rules</div>
              <div className="font-mono tabular-nums font-medium mt-1 text-[var(--fl-text)]">
                {activeSoundCount > 0 ? `${activeSoundCount} slot(s) armed` : 'Vanilla'}
              </div>
            </div>
          </div>

          {runningInTauri && proxySummary.detail && (
            <div className="rounded-lg bg-[#e6b450]/[0.08] border border-[#e6b450]/25 px-3 py-2 text-xs text-[#f0cf88]">
              {proxySummary.detail}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 border-b border-[var(--fl-rim)] pb-3.5">
            <div>
              <div className="text-[11px] text-[var(--fl-muted)]">Runtime Mode</div>
              <div className="text-xs font-mono font-medium text-[var(--fl-text)] mt-1">
                {runningInTauri
                  ? `Flint.exe (Port ${hostStatus?.proxyPort === 443 ? '443' : 'Offline'})`
                  : backgroundService.minimizeToTray
                    ? 'Tauri Desktop + Tray'
                    : 'Tauri Desktop Window'}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-[var(--fl-muted)]">Roblox Version</div>
              <div className="text-xs font-mono font-medium text-[var(--fl-text)] mt-1 truncate">
                {hostStatus?.robloxVersion || (hostStatus?.detected ? hostStatus.robloxDir : 'Checked at Windows launch')}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-[var(--fl-muted)]">Active Shader</div>
              <div className="text-xs font-mono font-medium text-[var(--fl-text)] mt-1">
                {skyActive ? `${skybox.name} (${(skybox.animationSpeed ?? 1.0).toFixed(2)}x)` : 'Vanilla'}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs text-[var(--fl-text-secondary)]">
            <label className="inline-flex items-center gap-2 cursor-pointer hover:text-[var(--fl-text)] transition-colors">
              <input
                type="checkbox"
                checked={backgroundService.runInBackground}
                onChange={(e) => onUpdateBackgroundService({ runInBackground: e.target.checked })}
                className="rounded"
              />
              Keep Flint running in background
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer hover:text-[var(--fl-text)] transition-colors">
              <input
                type="checkbox"
                checked={backgroundService.minimizeToTray}
                onChange={(e) => onUpdateBackgroundService({ minimizeToTray: e.target.checked })}
                className="rounded"
              />
              Minimize window to system tray
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer hover:text-[var(--fl-text)] transition-colors">
              <input
                type="checkbox"
                checked={backgroundService.launchAtStartup}
                onChange={(e) => onUpdateBackgroundService({ launchAtStartup: e.target.checked })}
                className="rounded"
              />
              Start automatically with Windows
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer hover:text-[var(--fl-text)] transition-colors">
              <input
                type="checkbox"
                checked={backgroundService.autoClearCache}
                onChange={(e) => onUpdateBackgroundService({ autoClearCache: e.target.checked })}
                className="rounded"
              />
              Flush stale HTTP download cache (preserves patched storage)
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer hover:text-[var(--fl-text)] transition-colors">
              <input
                type="checkbox"
                checked={backgroundService.syncPlatformContent}
                onChange={(e) => onUpdateBackgroundService({ syncPlatformContent: e.target.checked })}
                className="rounded"
              />
              Sync PlatformContent sky textures on apply
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer hover:text-[var(--fl-text)] transition-colors">
              <input
                type="checkbox"
                data-testid="toggle-remove-arms"
                checked={removeArms}
                onChange={(e) => onToggleRemoveArms(e.target.checked)}
                className="rounded"
              />
              <span>
                Remove Arms <span className="font-mono text-[11px] text-[var(--fl-muted)]">(12307734932, 12307583853)</span>
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {runningInTauri ? (
              <>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleApplyLocalHost}
                  className="fl-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Apply to Roblox
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleFlushAudioCache}
                  className="fl-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Volume2 className="w-3.5 h-3.5 text-[var(--fl-text-secondary)]" />
                  Flush Audio &amp; Re-Sync
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleRestoreVanilla}
                  className="fl-btn-ghost inline-flex items-center gap-1.5 px-3 py-2 text-xs disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
                  Restore Vanilla
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleDownloadDesktopApp}
                  className="fl-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download Flint (.zip)
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleFlushAudioCache}
                  className="fl-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Volume2 className="w-3.5 h-3.5 text-[var(--fl-text-secondary)]" />
                  Flush Audio &amp; Re-Sync
                </button>
              </>
            )}
            {!runningInTauri && (
              <button
                type="button"
                disabled={busyAction}
                onClick={handleApplyLocalHost}
                className="fl-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-[var(--fl-text-secondary)]" />
                Apply Locally
              </button>
            )}
            <button
              type="button"
              disabled={busyAction}
              onClick={handlePatchSelectedFolder}
              className="fl-btn-ghost inline-flex items-center gap-1.5 px-3 py-2 text-xs disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
              Select Folder
            </button>
          </div>

          {actionFeedback && (
            <div
              className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                actionFeedback.ok
                  ? 'bg-[#5ce0a0]/[0.08] border-[#5ce0a0]/25 text-[#9eecc5]'
                  : 'bg-[#e6b450]/[0.08] border-[#e6b450]/25 text-[#f0cf88]'
              }`}
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{actionFeedback.text}</span>
            </div>
          )}
        </section>

        {/* ClientAppSettings.json FFlags Editor */}
        <section aria-labelledby="engine-fflags-heading" className="lg:col-span-5 fl-panel p-5 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 id="engine-fflags-heading" className="text-sm font-semibold text-[var(--fl-text)]">
                ClientAppSettings FFlags
              </h2>
              <p className="text-xs text-[var(--fl-muted)] mt-0.5">
                Written directly to active Roblox ClientSettings.
              </p>
            </div>
            <Wrench className="w-4 h-4 text-[var(--fl-muted)]" />
          </div>

          <div className="space-y-3 pt-1">
            <div>
              <label htmlFor="fflag-fps" className="block text-xs text-[var(--fl-text-secondary)] mb-1">
                DFIntTaskSchedulerTargetFps
              </label>
              <input
                id="fflag-fps"
                type="number"
                min={60}
                max={999}
                value={Number(fflags.DFIntTaskSchedulerTargetFps ?? 240)}
                onChange={(e) => onUpdateFflag('DFIntTaskSchedulerTargetFps', Number(e.target.value) || 240)}
                className="fl-input w-full px-3 py-1.5 text-xs font-mono tabular-nums"
              />
            </div>

            <div>
              <label htmlFor="fflag-texq" className="block text-xs text-[var(--fl-text-secondary)] mb-1">
                DFIntTextureQualityOverride
              </label>
              <select
                id="fflag-texq"
                value={Number(fflags.DFIntTextureQualityOverride ?? 3)}
                onChange={(e) => onUpdateFflag('DFIntTextureQualityOverride', Number(e.target.value))}
                className="fl-input w-full px-3 py-1.5 text-xs font-mono"
              >
                <option value={0}>0 (Lowest)</option>
                <option value={1}>1 (Low)</option>
                <option value={2}>2 (Medium)</option>
                <option value={3}>3 (High)</option>
              </select>
            </div>

            <div className="border-t border-[var(--fl-rim)] pt-2 divide-y divide-[var(--fl-rim)]">
              <label className="flex items-center justify-between gap-2 py-2.5 text-xs text-[var(--fl-text-secondary)] hover:text-[var(--fl-text)] cursor-pointer transition-colors">
                <span className="font-mono">FFlagRenderNoLowVRAMFallback</span>
                <input
                  type="checkbox"
                  checked={Boolean(fflags.FFlagRenderNoLowVRAMFallback)}
                  onChange={(e) => onUpdateFflag('FFlagRenderNoLowVRAMFallback', e.target.checked)}
                />
              </label>

              <label className="flex items-center justify-between gap-2 py-2.5 text-xs text-[var(--fl-text-secondary)] hover:text-[var(--fl-text)] cursor-pointer transition-colors">
                <span className="font-mono">FFlagDebugGraphicsDisableDirect3D11</span>
                <input
                  type="checkbox"
                  checked={Boolean(fflags.FFlagDebugGraphicsDisableDirect3D11)}
                  onChange={(e) => onUpdateFflag('FFlagDebugGraphicsDisableDirect3D11', e.target.checked)}
                />
              </label>
            </div>
          </div>
        </section>
      </div>

      {/* Custom FFlags (LIVE EDITING) - Disabled by default with 10s safety warning */}
      <CustomFflagsPanel config={customFflags} onChange={onUpdateCustomFflags} />

      {/* Active Asset Replacement Rules Table */}
      <section aria-labelledby="engine-rules-heading" className="fl-panel overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--fl-rim)] flex items-center justify-between gap-4">
          <div>
            <h2 id="engine-rules-heading" className="text-sm font-semibold text-[var(--fl-text)]">
              Active Overrides
            </h2>
            <p className="text-xs text-[var(--fl-muted)] mt-0.5">
              Live interception and D3D11 shader rules applied while Roblox runs.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-[var(--fl-muted)]">
            {manifest.rules.length} active
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--fl-well)]/70 border-b border-[var(--fl-rim)] text-[var(--fl-muted)] font-medium">
                <th className="py-2.5 px-4">Rule Name</th>
                <th className="py-2.5 px-4">Category</th>
                <th className="py-2.5 px-4">Mode</th>
                <th className="py-2.5 px-4">Target Asset IDs</th>
                <th className="py-2.5 px-4">Source</th>
                <th className="py-2.5 px-4 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fl-rim)]">
              {manifest.rules.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 px-4 text-center text-xs font-mono text-[var(--fl-muted)]">
                    All categories set to NONE — Roblox runs in clean vanilla mode.
                  </td>
                </tr>
              ) : (
                manifest.rules.map((rule) => (
                  <tr key={rule.name} className="hover:bg-[rgba(220,230,255,0.03)] transition-colors">
                    <td className="py-2.5 px-4 font-semibold text-[var(--fl-text)]">{rule.name}</td>
                    <td className="py-2.5 px-4 text-[var(--fl-text-secondary)] capitalize">{rule.category}</td>
                    <td className="py-2.5 px-4 font-mono text-[var(--fl-text-secondary)]">{rule.mode}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-[var(--fl-muted)] max-w-[220px] truncate">
                      {rule.replace_ids.join(', ')}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[var(--fl-muted)] max-w-[240px] truncate">
                      {rule.local_files[0] || (rule.mode === 'strip_mesh' ? 'Degenerate FileMesh v2' : 'Silent PCM WAV')}
                    </td>
                    <td className="py-2.5 px-4 text-right font-medium text-[#5ce0a0]">Active</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Quick Toggle Strip */}
        <div className="px-5 py-3 bg-[var(--fl-well)]/60 border-t border-[var(--fl-rim)] flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[var(--fl-muted)] font-medium mr-1">Quick Slot Toggles:</span>
          {sounds.map((s) => {
            const active = s.enabled && s.presetId !== 'none';
            return (
              <button
                key={s.id}
                type="button"
                onClick={() =>
                  onUpdateSound(s.id, {
                    enabled: !active,
                    presetId: !active && s.presetId === 'none' ? 'osu-hitsound' : s.presetId,
                  })
                }
                className={`px-2.5 py-1 rounded-md border text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-[var(--fl-accent-soft)] border-[var(--fl-accent-rim)] text-[var(--fl-accent)]'
                    : 'bg-transparent border-[var(--fl-rim)] text-[var(--fl-muted)] hover:border-[var(--fl-rim-strong)] hover:text-[var(--fl-text-secondary)]'
                }`}
              >
                {s.label}: {active ? 'On' : 'NONE'}
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
