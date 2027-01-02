import { useState } from 'react';
import type { HandSkin } from '../types/studio';

interface Props {
  skin: HandSkin;
  onChange: (next: HandSkin) => void;
  signedIn: boolean;
}

export function HandTexture({ skin, onChange, signedIn }: Props) {
  const [shirt, setShirt] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const find = async () => {
    const bridge = (window as unknown as {
      __TAURI_INTERNALS__?: { invoke: <T>(cmd: string, args: unknown) => Promise<T> };
    }).__TAURI_INTERNALS__;
    if (!bridge) return setMessage('This works in the desktop app.');
    if (!signedIn) return setMessage('Turn on "Use my Roblox sign-in" above first.');
    // Empty means the shirt the account is wearing.
    const id = shirt.match(/(?:catalog\/|^\s*)(\d+)/)?.[1];
    if (shirt.trim() && !id) return setMessage('That is not a shirt link or ID.');
    setBusy(true);
    setMessage('');
    try {
      const shirtImageId = await bridge.invoke<string>('resolve_shirt_template', { assetId: id ?? null });
      onChange({ shirtImageId });
      setMessage('Shirt found. Press Apply.');
    } catch (err) {
      setMessage(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 border-t border-[var(--fl-rim)] pt-3 text-xs">
      <p className="text-[var(--fl-muted)]">
        The game paints your shirt on the arms, so the hand texture takes its place.
        {skin.shirtImageId ? '' : ' Until Flint knows your shirt, the hands stay a plain colour.'}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={shirt}
          onChange={(e) => setShirt(e.target.value)}
          placeholder="Shirt link or ID (optional)"
          aria-label="Shirt link or ID"
          className="fl-input flex-1 min-w-40 px-2 py-1.5"
        />
        <button type="button" disabled={busy} onClick={find} className="fl-btn-secondary px-3 py-1.5 cursor-pointer disabled:opacity-50">
          {busy ? 'Looking…' : 'Find my shirt'}
        </button>
      </div>
      {skin.shirtImageId && <p className="text-[var(--fl-muted)]">Shirt image: {skin.shirtImageId}</p>}
      {message && <p>{message}</p>}
    </div>
  );
}
