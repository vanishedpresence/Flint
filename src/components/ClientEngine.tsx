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
        <section aria-labelledby="engine-host-heading" className="lg:col-span-7 rounded-xl bg-[#161618] border border-white/[0.08] p-5 flex flex-col justify-between gap-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 id="engine-host-heading" className="text-base font-semibold text-white">
                Flint Desktop Background Engine
              </h2>
              <p className="text-xs text-zinc-400 mt-1">
                Controls all active D3D11 sky shaders, native-resolution textures, WAV audio, and FFlags. Quitting Flint closes Roblox and automatically restores vanilla files.
              </p>
            </div>
            <button
              type="button"
              onClick={() => fetchHostStatus(false)}
              disabled={loadingStatus}
              aria-label="Scan local Roblox client"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-xs font-medium text-zinc-200 transition-colors cursor-pointer shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Scan PC
            </button>
          </div>

          {/* Engine Diagnostics Strip */}
          <div
            data-testid="engine-diagnostics-strip"
            className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 rounded-lg bg-[#0D0D0F] border border-white/[0.08] p-3 text-xs"
          >
            <div>
              <div className="text-zinc-400 text-[11px] flex items-center gap-1">
                <Activity className="w-3 h-3 text-zinc-300" />
                Proxy Listener
              </div>
              <div className="font-mono font-medium mt-1">
                {runningInTauri ? (
                  <span className={proxySummary.online ? 'text-emerald-400' : 'text-amber-300'}>
                    {proxySummary.label}
                  </span>
                ) : (
                  <span className="text-zinc-300">Desktop Only</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-zinc-400 text-[11px]">Hosts Redirect</div>
              <div className="font-mono font-medium mt-1">
                {runningInTauri ? (
                  hostStatus?.hostsActive ? (
                    <span className="text-emerald-400">Active</span>
                  ) : (
                    <span className="text-zinc-400">Standby</span>
                  )
                ) : (
                  <span className="text-zinc-400">Windows Hosts</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-zinc-400 text-[11px]">rbx-storage.db</div>
              <div className="font-mono font-medium mt-1">
                {hostStatus?.hasStorageDb ? (
                  <span className="text-emerald-400">Detected</span>
                ) : (
                  <span className="text-zinc-400">Pending Scan</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-zinc-400 text-[11px]">Audio Rules</div>
              <div className="font-mono font-medium mt-1 text-zinc-200">
                {activeSoundCount > 0 ? `${activeSoundCount} slot(s) armed` : 'NONE (Vanilla)'}
              </div>
            </div>
          </div>

          {runningInTauri && proxySummary.detail && (
            <div className="rounded-lg bg-amber-950/40 border border-amber-500/30 px-3 py-2 text-xs text-amber-200">
              {proxySummary.detail}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 border-b border-white/[0.08] pb-3">
            <div>
              <div className="text-xs text-zinc-400">Runtime Mode</div>
              <div className="text-xs font-mono font-medium text-zinc-100 mt-1">
                {runningInTauri
                  ? `Flint.exe (Port ${hostStatus?.proxyPort === 443 ? '443' : 'Offline'})`
                  : backgroundService.minimizeToTray
                    ? 'Tauri Desktop + Tray'
                    : 'Tauri Desktop Window'}
              </div>
            </div>
            <div>
              <div className="text-xs text-zinc-400">Roblox Version</div>
              <div className="text-xs font-mono font-medium text-zinc-100 mt-1 truncate">
                {hostStatus?.robloxVersion || (hostStatus?.detected ? hostStatus.robloxDir : 'Checked at Windows launch')}
              </div>
            </div>
            <div>
              <div className="text-xs text-zinc-400">Active Shader</div>
              <div className="text-xs font-mono font-medium text-zinc-100 mt-1">
                {skyActive ? `${skybox.name} (${(skybox.animationSpeed ?? 1.0).toFixed(2)}x)` : 'NONE (Vanilla)'}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs text-zinc-300">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={backgroundService.runInBackground}
                onChange={(e) => onUpdateBackgroundService({ runInBackground: e.target.checked })}
                className="rounded border-white/20 bg-[#0D0D0F] accent-zinc-200"
              />
              Keep Flint running in background
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={backgroundService.minimizeToTray}
                onChange={(e) => onUpdateBackgroundService({ minimizeToTray: e.target.checked })}
                className="rounded border-white/20 bg-[#0D0D0F] accent-zinc-200"
              />
              Minimize window to system tray
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={backgroundService.launchAtStartup}
                onChange={(e) => onUpdateBackgroundService({ launchAtStartup: e.target.checked })}
                className="rounded border-white/20 bg-[#0D0D0F] accent-zinc-200"
              />
              Start automatically with Windows
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={backgroundService.autoClearCache}
                onChange={(e) => onUpdateBackgroundService({ autoClearCache: e.target.checked })}
                className="rounded border-white/20 bg-[#0D0D0F] accent-zinc-200"
              />
              Flush stale HTTP download cache (preserves patched storage)
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={backgroundService.syncPlatformContent}
                onChange={(e) => onUpdateBackgroundService({ syncPlatformContent: e.target.checked })}
                className="rounded border-white/20 bg-[#0D0D0F] accent-zinc-200"
              />
              Sync PlatformContent sky textures on apply
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="toggle-remove-arms"
                checked={removeArms}
                onChange={(e) => onToggleRemoveArms(e.target.checked)}
                className="rounded border-white/20 bg-[#0D0D0F] accent-zinc-200"
              />
              <span>
                Remove Arms <span className="font-mono text-[11px] text-zinc-400">(12307734932, 12307583853)</span>
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {runningInTauri ? (
              <>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleApplyLocalHost}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-50 text-xs font-semibold text-zinc-950 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <ShieldCheck className="w-4 h-4" />
                  Apply to Roblox Now
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleFlushAudioCache}
                  className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.1] disabled:opacity-50 text-xs font-medium text-zinc-100 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Volume2 className="w-3.5 h-3.5 text-zinc-300" />
                  Flush Audio Cache &amp; Re-Sync
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleRestoreVanilla}
                  className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-white/[0.1] bg-[#0D0D0F] hover:bg-[#1E1E22] disabled:opacity-50 text-xs font-medium text-zinc-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5 text-zinc-400" />
                  Restore Vanilla
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleDownloadDesktopApp}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-50 text-xs font-semibold text-zinc-950 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Download className="w-4 h-4" />
                  Download Flint (.zip + .bat)
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={handleFlushAudioCache}
                  className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] disabled:opacity-50 text-xs font-medium text-zinc-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Volume2 className="w-3.5 h-3.5 text-zinc-300" />
                  Flush Audio Cache &amp; Re-Sync
                </button>
              </>
            )}
            {!runningInTauri && (
              <button
                type="button"
                disabled={busyAction}
                onClick={handleApplyLocalHost}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] disabled:opacity-50 text-xs font-medium text-zinc-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <ShieldCheck className="w-4 h-4 text-zinc-300" />
                Apply to Local Roblox
              </button>
            )}
            <button
              type="button"
              disabled={busyAction}
              onClick={handlePatchSelectedFolder}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-white/[0.1] bg-[#0D0D0F] hover:bg-[#1E1E22] disabled:opacity-50 text-xs font-medium text-zinc-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <FolderOpen className="w-4 h-4 text-zinc-400" />
              Select Roblox Folder
            </button>
          </div>

          {actionFeedback && (
            <div
              className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                actionFeedback.ok
                  ? 'bg-emerald-950/50 border-emerald-500/30 text-emerald-200'
                  : 'bg-amber-950/50 border-amber-500/30 text-amber-200'
              }`}
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{actionFeedback.text}</span>
            </div>
          )}
        </section>

        {/* ClientAppSettings.json FFlags Editor */}
        <section aria-labelledby="engine-fflags-heading" className="lg:col-span-5 rounded-xl bg-[#161618] border border-white/[0.08] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 id="engine-fflags-heading" className="text-sm font-semibold text-white">
                ClientAppSettings FFlags
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Applied directly to active Roblox Version/ClientSettings.
              </p>
            </div>
            <Wrench className="w-4 h-4 text-zinc-500" />
          </div>

          <div className="space-y-2.5 pt-1">
            <div>
              <label htmlFor="fflag-fps" className="block text-xs text-zinc-400 mb-1">
                DFIntTaskSchedulerTargetFps
              </label>
              <input
                id="fflag-fps"
                type="number"
                min={60}
                max={999}
                value={Number(fflags.DFIntTaskSchedulerTargetFps ?? 240)}
                onChange={(e) => onUpdateFflag('DFIntTaskSchedulerTargetFps', Number(e.target.value) || 240)}
                className="w-full rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-1.5 text-xs font-mono tabular-nums text-zinc-100 focus:outline-none focus:border-zinc-400"
              />
            </div>

            <div>
              <label htmlFor="fflag-texq" className="block text-xs text-zinc-400 mb-1">
                DFIntTextureQualityOverride
              </label>
              <select
                id="fflag-texq"
                value={Number(fflags.DFIntTextureQualityOverride ?? 3)}
                onChange={(e) => onUpdateFflag('DFIntTextureQualityOverride', Number(e.target.value))}
                className="w-full rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-1.5 text-xs font-mono text-zinc-100"
              >
                <option value={0}>0 (Lowest)</option>
                <option value={1}>1 (Low)</option>
                <option value={2}>2 (Medium)</option>
                <option value={3}>3 (High)</option>
              </select>
            </div>

            <label className="flex items-center justify-between gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-2 text-xs text-zinc-200 cursor-pointer">
              <span className="font-mono">FFlagRenderNoLowVRAMFallback</span>
              <input
                type="checkbox"
                checked={Boolean(fflags.FFlagRenderNoLowVRAMFallback)}
                onChange={(e) => onUpdateFflag('FFlagRenderNoLowVRAMFallback', e.target.checked)}
                className="accent-zinc-200"
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-2 text-xs text-zinc-200 cursor-pointer">
              <span className="font-mono">FFlagDebugGraphicsDisableDirect3D11</span>
              <input
                type="checkbox"
                checked={Boolean(fflags.FFlagDebugGraphicsDisableDirect3D11)}
                onChange={(e) => onUpdateFflag('FFlagDebugGraphicsDisableDirect3D11', e.target.checked)}
                className="accent-zinc-200"
              />
            </label>
          </div>
        </section>
      </div>

      {/* Custom FFlags (LIVE EDITING) - Disabled by default with 10s safety warning */}
      <CustomFflagsPanel config={customFflags} onChange={onUpdateCustomFflags} />

      {/* Active Asset Replacement Rules Table */}
      <section aria-labelledby="engine-rules-heading" className="rounded-xl bg-[#161618] border border-white/[0.08] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-4">
          <div>
            <h2 id="engine-rules-heading" className="text-sm font-semibold text-white">
              Active Flint Overrides
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Live interception and D3D11 shader rules managed by Flint whenever Roblox is running.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-zinc-400">
            {manifest.rules.length} active rules
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#0D0D0F] border-b border-white/[0.08] text-zinc-400 font-medium">
                <th className="py-2.5 px-4">Rule Name</th>
                <th className="py-2.5 px-4">Category</th>
                <th className="py-2.5 px-4">Mode</th>
                <th className="py-2.5 px-4">Target Asset IDs</th>
                <th className="py-2.5 px-4">Source</th>
                <th className="py-2.5 px-4 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {manifest.rules.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 px-4 text-center text-xs font-mono text-zinc-500">
                    All categories set to NONE — Roblox runs in clean vanilla mode.
                  </td>
                </tr>
              ) : (
                manifest.rules.map((rule) => (
                  <tr key={rule.name} className="hover:bg-white/[0.03]">
                    <td className="py-2.5 px-4 font-semibold text-zinc-100">{rule.name}</td>
                    <td className="py-2.5 px-4 text-zinc-400 capitalize">{rule.category}</td>
                    <td className="py-2.5 px-4 font-mono text-zinc-300">{rule.mode}</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-zinc-400 max-w-[220px] truncate">
                      {rule.replace_ids.join(', ')}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-zinc-400 max-w-[240px] truncate">
                      {rule.local_files[0] || (rule.mode === 'strip_mesh' ? 'Degenerate FileMesh v2' : 'Silent PCM WAV')}
                    </td>
                    <td className="py-2.5 px-4 text-right font-medium text-emerald-400">Active</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Quick Toggle Strip */}
        <div className="px-5 py-3 bg-[#0D0D0F] border-t border-white/[0.08] flex flex-wrap items-center gap-2 text-xs">
          <span className="text-zinc-400 font-medium mr-1">Quick Slot Toggles:</span>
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
                    ? 'bg-white/[0.08] border-zinc-300 text-zinc-100'
                    : 'bg-[#161618] border-white/[0.08] text-zinc-400 hover:border-white/[0.2]'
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
