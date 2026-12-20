import { useState } from 'react';
import { Check, Download, FolderOpen, Monitor, ShieldCheck, X } from 'lucide-react';
import type {
  ArenaTextureItem,
  BackgroundServiceSettings,
  CustomFflagsConfig,
  SkyboxConfig,
  SoundSlotConfig,
} from '../types/studio';
import { applyOverridesToRoblox, isTauriDesktop } from '../utils/desktopBridge';
import { buildDeployPayload } from '../utils/deployPayload';

interface DeployModalProps {
  open: boolean;
  onClose: () => void;
  skybox: SkyboxConfig;
  activeTexture: ArenaTextureItem;
  sounds: SoundSlotConfig[];
  fflags: Record<string, string | number | boolean>;
  customFflags: CustomFflagsConfig;
  backgroundService: BackgroundServiceSettings;
  removeArms: boolean;
}

export function DeployModal({
  open,
  onClose,
  skybox,
  activeTexture,
  sounds,
  fflags,
  customFflags,
  backgroundService,
  removeArms,
}: DeployModalProps) {
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const runningInTauri = isTauriDesktop();

  if (!open) return null;

  const skyActive = skybox.enabled && skybox.source !== 'none' && skybox.shaderId !== 'none';
  const texActive = activeTexture.enabled && activeTexture.id !== 'none';

  const buildPayload = () =>
    buildDeployPayload({
      skybox,
      activeTexture,
      sounds,
      fflags,
      customFflags,
      backgroundService,
      removeArms,
    });

  const handlePatchLocalHost = async () => {
    setBusy(true);
    setStatusMessage('Compiling D3D11 sky shaders and syncing 7658055825 KTX2 cache packs & audio rules...');
    try {
      const data = await applyOverridesToRoblox(buildPayload());
      if (!data.patched) {
        setStatusMessage(
          data.hint ||
            data.error ||
            'Download Flint-Desktop.zip above and run setup_and_build.bat on Windows to build Flint.exe.',
        );
      } else {
        const parts = [
          data.shaderPacksPatched
            ? `${data.shaderPacksPatched} D3D11 shader pack(s) (${data.shaderEffect || 'sky'})`
            : skyActive
              ? `${data.ddsFacesWritten ?? 0} DDS sky faces`
              : 'Vanilla sky active',
          `${data.cachePatchedEntries ?? 0} cache KTX2 entries`,
          `${data.proxyRulesLoaded ?? 0} proxy rules`,
        ];
        if (data.evictedAudioEntries && data.evictedAudioEntries > 0) {
          parts.push(`flushed ${data.evictedAudioEntries} audio entry(s)`);
        }
        const route = data.watcherActive
          ? 'Live cache watcher + in-engine D3D11 shaders active'
          : data.hostsActive
            ? `Hosts proxy active (${data.proxyBindIp || '127.0.0.1'}:443)`
            : 'FFlags & cache synced';
        const shaderWarn = data.shaderError ? ` (Shader warning: ${data.shaderError})` : '';
        const restartNote = data.closedRoblox ? ' Closed running Roblox — launch Roblox now.' : ' Launch or rejoin Roblox now.';
        const hintNote = data.hint
          ? ` ${data.hint}`
          : data.proxyPort !== 443 && data.proxyError
            ? ` ${data.proxyError}`
            : '';
        setStatusMessage(`Applied (${parts.join(', ')}). ${route}${shaderWarn}.${restartNote}${hintNote}`);
      }
    } catch {
      setStatusMessage('Failed to reach Flint background service.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadDesktopBundle = async () => {
    setBusy(true);
    setStatusMessage('Packaging full Flint Tauri desktop app project (src, src-tauri, setup_and_build.bat, and edited assets)...');
    try {
      const resp = await fetch('/api/export-desktop-project', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPayload()),
      });
      if (!resp.ok) throw new Error(`Export failed (${resp.status})`);
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Flint-Desktop.zip';
      a.click();
      URL.revokeObjectURL(url);
      setStatusMessage('Downloaded Flint-Desktop.zip. Extract on Windows and double-click setup_and_build.bat to compile and launch Flint.exe.');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Failed to package desktop project.');
    } finally {
      setBusy(false);
    }
  };

  const handlePatchSelectedFolder = async () => {
    const picker = (window as unknown as { showDirectoryPicker?: (opts?: { mode?: string }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
    if (!picker) {
      setStatusMessage('Direct folder picking requires desktop Chromium; use setup_and_build.bat for Flint.exe.');
      return;
    }

    setBusy(true);
    try {
      const rootDir = await picker({ mode: 'readwrite' });
      const payload = buildPayload();

      const clientSettings = await rootDir.getDirectoryHandle('ClientSettings', { create: true });
      const fflagsFile = await clientSettings.getFileHandle('ClientAppSettings.json', { create: true });
      const writable = await fflagsFile.createWritable();
      await writable.write(JSON.stringify(fflags, null, 2));
      await writable.close();

      if (payload.arenaTextureBase64) {
        const outDir = await rootDir.getDirectoryHandle('Flint_Assets', { create: true });
        const texHandle = await outDir.getFileHandle('arena_texture.png', { create: true });
        const texBin = await (await fetch(payload.arenaTextureBase64)).blob();
        const texW = await texHandle.createWritable();
        await texW.write(texBin);
        await texW.close();
      }

      setStatusMessage('Patched ClientAppSettings.json and wrote Flint_Assets directly into your selected Roblox folder.');
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setStatusMessage('Could not write to selected folder. Ensure you selected your Roblox version folder.');
      }
    } finally {
      setBusy(false);
    }
  };

  const activeSoundsCount = sounds.filter((s) => s.enabled && s.presetId !== 'none').length;
  const customFlagCount = Object.keys(customFflags.flags).length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="deploy-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
    >
      <div className="w-full max-w-2xl rounded-xl bg-[#161618] border border-white/[0.1] p-6 space-y-5 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="deploy-modal-title" className="text-lg font-semibold text-white">
              {runningInTauri ? 'Apply Changes with Flint' : 'Build & Run Flint Desktop App'}
            </h2>
            <p className="text-xs text-zinc-400 mt-1">
              {runningInTauri
                ? 'Applies active skybox D3D11 shaders, native-resolution arena textures, and WAV audio. Categories set to NONE stay vanilla.'
                : 'Package the complete Tauri v2 Windows desktop source project and run setup_and_build.bat to compile Flint.exe into both the root folder and src-tauri\\target\\release\\.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close apply dialog"
            className="p-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] text-zinc-400 hover:text-white transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Summary of Active Overrides */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 border-y border-white/[0.08] py-3">
          <div>
            <div className="text-xs text-zinc-400">Universal Sky Shader</div>
            <div className="text-xs font-semibold text-white mt-1 truncate">
              {skyActive ? skybox.name : 'NONE'}
            </div>
            <div className="text-[11px] font-mono tabular-nums text-zinc-400 mt-0.5">
              {!skyActive
                ? 'Vanilla Sky'
                : skybox.animated
                  ? `${(skybox.animationSpeed ?? 1.0).toFixed(2)}x · Animated`
                  : 'Static · All Skies'}
            </div>
          </div>
          <div>
            <div className="text-xs text-zinc-400">Arena Texture</div>
            <div className="text-xs font-semibold text-white mt-1 truncate">
              {texActive ? activeTexture.name : 'NONE'}
            </div>
            <div className="text-[11px] font-mono tabular-nums text-zinc-400 mt-0.5">
              {texActive ? `${activeTexture.width}×${activeTexture.height} PNG` : 'Vanilla Material'}
            </div>
          </div>
          <div>
            <div className="text-xs text-zinc-400">Audio Overrides</div>
            <div className="text-xs font-semibold text-white mt-1 font-mono tabular-nums">
              {activeSoundsCount > 0 ? `${activeSoundsCount} active` : 'NONE'}
            </div>
            <div className="text-[11px] font-mono text-zinc-400 mt-0.5">
              {activeSoundsCount > 0 ? 'PCM WAV' : 'Vanilla Audio'}
            </div>
          </div>
          <div>
            <div className="text-xs text-zinc-400">Viewmodel Arms</div>
            <div className="text-xs font-semibold text-white mt-1 font-mono tabular-nums">
              {removeArms ? 'Removed' : 'Vanilla'}
            </div>
            <div className="text-[11px] font-mono text-zinc-400 mt-0.5">
              {removeArms ? '2 Mesh IDs' : 'Default'}
            </div>
          </div>
          <div>
            <div className="text-xs text-zinc-400">Custom FFlags (Live)</div>
            <div className="text-xs font-semibold text-white mt-1 font-mono tabular-nums">
              {customFflags.enabled ? `${customFlagCount} active` : 'Disabled'}
            </div>
            <div className="text-[11px] font-mono text-zinc-400 mt-0.5">
              {customFflags.enabled ? 'Live Editing' : 'Vanilla FFlags'}
            </div>
          </div>
        </div>

        <div className="space-y-3">
          {!runningInTauri && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl bg-white/[0.04] border border-white/[0.12] p-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <Monitor className="w-4 h-4 text-zinc-300" />
                  Flint Desktop Project (.zip + setup_and_build.bat)
                </div>
                <p className="text-xs text-zinc-300">
                  Extract on Windows and run setup_and_build.bat (auto-checks MSVC C++ Build Tools &amp; Rust) to compile Flint.exe in both root and src-tauri\target\release\.
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={handleDownloadDesktopBundle}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-50 text-xs font-semibold text-zinc-950 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Download className="w-4 h-4" />
                Download Flint
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={handlePatchLocalHost}
              className={`flex items-center gap-3 rounded-xl border p-3.5 text-left transition-colors cursor-pointer ${
                runningInTauri
                  ? 'bg-zinc-100 hover:bg-white border-zinc-100 text-zinc-950'
                  : 'bg-[#0D0D0F] hover:bg-[#1E1E22] border-white/[0.08]'
              }`}
            >
              <ShieldCheck className={`w-4 h-4 shrink-0 ${runningInTauri ? 'text-zinc-950' : 'text-zinc-300'}`} />
              <div>
                <div className={`text-xs font-semibold ${runningInTauri ? 'text-zinc-950' : 'text-white'}`}>
                  Apply to Local Roblox
                </div>
                <div className={`text-[11px] mt-0.5 ${runningInTauri ? 'text-zinc-700' : 'text-zinc-400'}`}>
                  Compile D3D11 sky shaders + sync cache &amp; audio
                </div>
              </div>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={handlePatchSelectedFolder}
              className="flex items-center gap-3 rounded-xl bg-[#0D0D0F] hover:bg-[#1E1E22] border border-white/[0.08] p-3.5 text-left transition-colors cursor-pointer"
            >
              <FolderOpen className="w-4 h-4 text-zinc-400 shrink-0" />
              <div>
                <div className="text-xs font-semibold text-white">Select Roblox Folder</div>
                <div className="text-[11px] text-zinc-400 mt-0.5">Write ClientAppSettings.json and textures</div>
              </div>
            </button>
          </div>
        </div>

        {statusMessage && (
          <div className="flex items-center gap-2 rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-2 text-xs text-zinc-200">
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{statusMessage}</span>
          </div>
        )}
      </div>
    </div>
  );
}
