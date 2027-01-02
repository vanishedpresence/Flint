import { useState } from 'react';
import type { BackgroundServiceSettings, CustomFflagsConfig, HandsChoice, HandSkin } from '../types/studio';
import { restoreRobloxDefaults } from '../utils/desktopBridge';
import { HAND_OPTIONS } from '../utils/extras';
import { HandTexture } from './HandTexture';
import { CustomFflagsPanel } from './CustomFflagsPanel';

interface Props {
  hands: HandsChoice;
  onChangeHands: (next: HandsChoice) => void;
  swapHands: boolean;
  handSkin: HandSkin;
  useLogin: boolean;
  onToggleUseLogin: (next: boolean) => void;
  onChangeHandSkin: (next: HandSkin) => void;
  onToggleSwapHands: (next: boolean) => void;
  fflags: Record<string, string | number | boolean>;
  onUpdateFflag: (key: string, value: string | number | boolean) => void;
  customFflags: CustomFflagsConfig;
  onUpdateCustomFflags: (next: CustomFflagsConfig) => void;
  backgroundService: BackgroundServiceSettings;
  onUpdateBackgroundService: (patch: Partial<BackgroundServiceSettings>) => void;
}

const APP_OPTIONS: Array<[keyof BackgroundServiceSettings, string]> = [
  ['runInBackground', 'Keep running in the background'],
  ['minimizeToTray', 'Minimize to the system tray'],
  ['launchAtStartup', 'Start with Windows'],
  ['autoClearCache', 'Clear the game cache when applying'],
  ['syncPlatformContent', 'Also update Roblox’s built-in sky textures'],
];

export function TweaksTab(props: Props) {
  const [message, setMessage] = useState('');
  const check = 'flex items-center gap-2 text-xs cursor-pointer';

  const restore = async () => {
    try {
      const res = await restoreRobloxDefaults();
      setMessage(res ? 'Original game files restored.' : 'Restore works in the desktop app.');
    } catch {
      setMessage('Could not restore the game files. Close Roblox and try again.');
    }
  };

  return (
    <div className="space-y-5 max-w-3xl">
      <h1 className="text-lg font-semibold">Settings</h1>

      <section className="fl-panel p-5">
        <label className="flex items-start gap-2 text-xs cursor-pointer">
          <input type="checkbox" className="mt-0.5" checked={props.useLogin} onChange={(e) => props.onToggleUseLogin(e.target.checked)} />
          <span>
            Use my Roblox sign-in
            <span className="block text-[var(--fl-muted)]">
              For BCS and hand textures. Read from the Roblox app on this PC and sent only to Roblox.
            </span>
          </span>
        </label>
      </section>

      <section className="fl-panel p-5 space-y-3">
        <label className="flex items-center justify-between gap-3 text-xs">
          First-person hands
          <select
            data-testid="hands-select"
            value={props.hands}
            onChange={(e) => props.onChangeHands(e.target.value as HandsChoice)}
            className="fl-input w-40 px-2 py-1.5"
          >
            {HAND_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>{o.name}</option>
            ))}
          </select>
        </label>
        {(props.hands === 'valorant' || props.hands === 'sosiski') && (
          <label className={check}>
            <input type="checkbox" checked={props.swapHands} onChange={(e) => props.onToggleSwapHands(e.target.checked)} />
            Swap left and right (if they look mirrored)
          </label>
        )}
        {(props.hands === 'valorant' || props.hands === 'sosiski') && (
          <HandTexture skin={props.handSkin} onChange={props.onChangeHandSkin} signedIn={props.useLogin} />
        )}
      </section>

      <section className="fl-panel p-5 space-y-3">
        <h2 className="text-sm font-semibold">Graphics</h2>
        <label className="flex items-center justify-between gap-3 text-xs">
          FPS limit
          <input
            type="number"
            min={60}
            max={999}
            value={Number(props.fflags.DFIntTaskSchedulerTargetFps ?? 240)}
            onChange={(e) => props.onUpdateFflag('DFIntTaskSchedulerTargetFps', Number(e.target.value) || 240)}
            className="fl-input w-28 px-2 py-1.5"
          />
        </label>
        <label className="flex items-center justify-between gap-3 text-xs">
          Texture quality
          <select
            value={Number(props.fflags.DFIntTextureQualityOverride ?? 3)}
            onChange={(e) => props.onUpdateFflag('DFIntTextureQualityOverride', Number(e.target.value))}
            className="fl-input w-28 px-2 py-1.5"
          >
            {['Lowest', 'Low', 'Medium', 'High'].map((label, i) => (
              <option key={label} value={i}>{label}</option>
            ))}
          </select>
        </label>
      </section>

      <CustomFflagsPanel config={props.customFflags} onChange={props.onUpdateCustomFflags} />

      <section className="fl-panel p-5 space-y-2.5">
        <h2 className="text-sm font-semibold">App</h2>
        {APP_OPTIONS.map(([key, label]) => (
          <label key={key} className={check}>
            <input type="checkbox" checked={props.backgroundService[key]} onChange={(e) => props.onUpdateBackgroundService({ [key]: e.target.checked })} />
            {label}
          </label>
        ))}
        <div className="flex items-center gap-3 pt-2">
          <button type="button" onClick={restore} className="fl-btn-secondary px-3 py-2 text-xs cursor-pointer">
            Restore original files
          </button>
          {message && <span className="text-xs text-[var(--fl-muted)]">{message}</span>}
        </div>
      </section>
    </div>
  );
}
