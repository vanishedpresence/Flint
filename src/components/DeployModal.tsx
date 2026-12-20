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
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#06070b]/80 backdrop-blur-sm p-4"
    >
      <div className="w-full max-w-2xl rounded-xl bg-[#141620] border border-[var(--fl-rim-strong)] p-6 space-y-5 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="deploy-modal-title" className="text-lg font-semibold text-[var(--fl-text)]">
              {runningInTauri ? 'Apply Changes with Flint' : 'Build & Run Flint Desktop App'}
            </h2>
            <p className="text-xs text-[var(--fl-muted)] mt-1">
              {runningInTauri
                ? 'Applies active skybox D3D11 shaders, native-resolution arena textures, and WAV audio. Categories set to NONE stay vanilla.'
                : 'Package the complete Tauri v2 Windows desktop source project and run setup_and_build.bat to compile Flint.exe into both the root folder and src-tauri\\target\\release\\.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close apply dialog"
            className="p-2 rounded-lg text-[var(--fl-muted)] hover:text-[var(--fl-text)] hover:bg-[rgba(220,230,255,0.06)] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Summary of Active Overrides */}
        <div className="grid grid-cols-2 sm:grid-cols-5 border-y border-[var(--fl-rim)] divide-y sm:divide-y-0 sm:divide-x divide-[var(--fl-rim)]">
          <div className="py-3 sm:pr-3">
            <div className="text-[11px] text-[var(--fl-muted)]">Sky Shader</div>
            <div className="text-xs font-semibold text-[var(--fl-text)] mt-1 truncate">
              {skyActive ? skybox.name : 'NONE'}
            </div>
            <div className="text-[11px] font-mono tabular-nums text-[var(--fl-muted)] mt-0.5">
              {!skyActive
                ? 'Vanilla Sky'
                : skybox.animated
                  ? `${(skybox.animationSpeed ?? 1.0).toFixed(2)}x · Animated`
                  : 'Static · All Skies'}
            </div>
          </div>
          <div className="py-3 sm:px-3">
            <div className="text-[11px] text-[var(--fl-muted)]">Arena Texture</div>
            <div className="text-xs font-semibold text-[var(--fl-text)] mt-1 truncate">
              {texActive ? activeTexture.name : 'NONE'}
            </div>
            <div className="text-[11px] font-mono tabular-nums text-[var(--fl-muted)] mt-0.5 whitespace-nowrap">
              {texActive ? `${activeTexture.width}×${activeTexture.height} PNG` : 'Vanilla Tex'}
            </div>
          </div>
          <div className="py-3 sm:px-3">
            <div className="text-[11px] text-[var(--fl-muted)]">Audio</div>
            <div className="text-xs font-semibold text-[var(--fl-text)] mt-1 font-mono tabular-nums">
              {activeSoundsCount > 0 ? `${activeSoundsCount} active` : 'NONE'}
            </div>
            <div className="text-[11px] font-mono text-[var(--fl-muted)] mt-0.5">
              {activeSoundsCount > 0 ? 'PCM WAV' : 'Vanilla Audio'}
            </div>
          </div>
          <div className="py-3 sm:px-3">
            <div className="text-[11px] text-[var(--fl-muted)]">Viewmodel Arms</div>
            <div className="text-xs font-semibold text-[var(--fl-text)] mt-1 font-mono tabular-nums">
              {removeArms ? 'Removed' : 'Vanilla'}
            </div>
            <div className="text-[11px] font-mono text-[var(--fl-muted)] mt-0.5">
              {removeArms ? '2 Mesh IDs' : 'Default'}
            </div>
          </div>
          <div className="py-3 sm:pl-3">
            <div className="text-[11px] text-[var(--fl-muted)]">Custom FFlags</div>
            <div className="text-xs font-semibold text-[var(--fl-text)] mt-1 font-mono tabular-nums">
              {customFflags.enabled ? `${customFlagCount} active` : 'Disabled'}
            </div>
            <div className="text-[11px] font-mono text-[var(--fl-muted)] mt-0.5">
              {customFflags.enabled ? 'Live Editing' : 'Vanilla FFlags'}
            </div>
          </div>
        </div>

        <div className="space-y-3">
          {!runningInTauri && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl bg-[var(--fl-accent-soft)] border border-[var(--fl-accent-rim)] p-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--fl-text)]">
                  <Monitor className="w-4 h-4 text-[var(--fl-accent)]" />
                  Flint Desktop Project (.zip + setup_and_build.bat)
                </div>
                <p className="text-xs text-[var(--fl-text-secondary)]">
                  Extract on Windows and run setup_and_build.bat (auto-checks MSVC C++ Build Tools &amp; Rust) to compile Flint.exe in both root and src-tauri\target\release\.
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={handleDownloadDesktopBundle}
                className="fl-btn-primary inline-flex items-center gap-2 px-4 py-2.5 text-xs disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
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
              className={`flex items-center gap-3 rounded-xl border p-3.5 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                runningInTauri
                  ? 'bg-[var(--fl-accent)] hover:bg-[var(--fl-accent-hover)] border-transparent text-[var(--fl-accent-ink)]'
                  : 'bg-[var(--fl-well)] hover:bg-[var(--fl-raised)] border-[var(--fl-rim)] text-[var(--fl-text)]'
              }`}
            >
              <ShieldCheck className={`w-4 h-4 shrink-0 ${runningInTauri ? 'text-[var(--fl-accent-ink)]' : 'text-[var(--fl-accent)]'}`} />
              <div>
                <div className={`text-xs font-semibold ${runningInTauri ? 'text-[var(--fl-accent-ink)]' : 'text-[var(--fl-text)]'}`}>
                  Apply to Local Roblox
                </div>
                <div className={`text-[11px] mt-0.5 ${runningInTauri ? 'text-[#0a1222]/75' : 'text-[var(--fl-muted)]'}`}>
                  Compile D3D11 sky shaders + sync cache &amp; audio
                </div>
              </div>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={handlePatchSelectedFolder}
              className="flex items-center gap-3 rounded-xl bg-[var(--fl-well)] hover:bg-[var(--fl-raised)] border border-[var(--fl-rim)] p-3.5 text-left transition-colors cursor-pointer disabled:opacity-50"
            >
              <FolderOpen className="w-4 h-4 text-[var(--fl-muted)] shrink-0" />
              <div>
                <div className="text-xs font-semibold text-[var(--fl-text)]">Select Roblox Folder</div>
                <div className="text-[11px] text-[var(--fl-muted)] mt-0.5">Write ClientAppSettings.json and textures</div>
              </div>
            </button>
          </div>
        </div>

        {statusMessage && (
          <div className="flex items-center gap-2 rounded-lg bg-[var(--fl-well)] border border-[var(--fl-rim)] px-3 py-2 text-xs text-[var(--fl-text-secondary)]">
            <Check className="w-4 h-4 text-[#5ce0a0] shrink-0" />
            <span>{statusMessage}</span>
          </div>
        )}
      </div>
    </div>
  );
}
