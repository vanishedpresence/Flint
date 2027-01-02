import { inDesktop, pickFiles, pickPaths, readPath } from '../utils/filePicker';
import { useState } from 'react';
import type { RankChoice } from '../types/studio';
import { RANKS } from '../utils/extras';
import { fetchExternalAsset } from '../utils/desktopBridge';

interface Props {
  choices: Record<string, RankChoice>;
  onChange: (next: Record<string, RankChoice>) => void;
}

/** Any image becomes a PNG of at most 256px, which keeps profiles small. */
async function toPng(blob: Blob): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

function RankRow({ rank, choice, set }: { rank: (typeof RANKS)[number]; choice?: RankChoice; set: (c?: RankChoice) => void }) {
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [custom, setCustom] = useState(false);

  const otherRank = choice?.type === 'asset' ? RANKS.find((r) => r.assetId === choice.assetId) : undefined;
  const value = !choice ? (custom ? 'custom' : '') : otherRank ? otherRank.assetId : 'custom';

  const loadImage = async (load: () => Promise<Blob>) => {
    setBusy(true);
    setError('');
    try {
      set({ type: 'image', dataUrl: await toPng(await load()) });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const chooseFile = async () => {
    setError('');
    try {
      if (!inDesktop()) {
        const [file] = await pickFiles('image');
        if (file) await loadImage(async () => file);
        return;
      }
      const [path] = await pickPaths('image');
      if (!path) return;
      // PNG and JPG are used from where they are; other formats are converted.
      if (/\.(png|jpe?g)$/i.test(path)) set({ type: 'file', path });
      else await loadImage(() => readPath(path));
    } catch (err) {
      setError(String(err));
    }
  };

  const useLink = () => {
    const input = link.trim();
    const id = input.match(/^(?:rbxassetid:\/\/)?(\d+)$/)?.[1];
    if (id === rank.assetId) return setError(`That is the ${rank.name} icon itself.`);
    if (id) {
      setError('');
      return set({ type: 'asset', assetId: id });
    }
    if (input) {
      void loadImage(async () => {
        const asset = await fetchExternalAsset(input);
        return new Blob([asset.bytes.slice()], { type: asset.mimeType });
      });
    }
  };

  return (
    <div className="py-2.5 flex flex-wrap items-center gap-2 text-xs">
      <span className="w-24 shrink-0">{rank.name}</span>
      <select
        aria-label={`Replace ${rank.name} with`}
        value={value}
        onChange={(e) => {
          const next = e.target.value;
          setCustom(next === 'custom');
          setError('');
          set(next && next !== 'custom' ? { type: 'asset', assetId: next } : undefined);
        }}
        className="fl-input px-2 py-1.5 w-44"
      >
        <option value="">Keep original</option>
        <option value="custom">Custom image</option>
        {RANKS.filter((r) => r.assetId !== rank.assetId).map((r) => (
          <option key={r.assetId} value={r.assetId}>{r.name}</option>
        ))}
      </select>
      {value === 'custom' && (
        <>
          <button type="button" onClick={chooseFile} className="fl-btn-secondary px-2.5 py-1.5 cursor-pointer">
            Choose file
          </button>
          <input
            value={link}
            onChange={(e) => setLink(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && useLink()}
            placeholder="Image link or rbxassetid"
            aria-label={`Image link or asset ID for ${rank.name}`}
            className="fl-input px-2 py-1.5 flex-1 min-w-40"
          />
          <button type="button" disabled={busy || !link.trim()} onClick={useLink} className="fl-btn-secondary px-2.5 py-1.5 cursor-pointer disabled:opacity-50">
            {busy ? 'Loading…' : 'Use'}
          </button>
          {choice?.type === 'image' && <img src={choice.dataUrl} alt={`New ${rank.name} icon`} className="h-8 w-8 object-contain" />}
          {choice?.type === 'file' && (
            <span className="w-full text-[var(--fl-muted)] break-all">{choice.path}</span>
          )}
          {choice?.type === 'asset' && <span className="text-[var(--fl-muted)]">ID {choice.assetId}</span>}
        </>
      )}
      {error && <span className="w-full text-[#f0cf88]">{error}</span>}
    </div>
  );
}

const TIERS = [...new Set(RANKS.map((r) => r.name.split(' ')[0]))];

export function RankIcons({ choices, onChange }: Props) {
  const set = (assetId: string) => (choice?: RankChoice) => {
    const next = { ...choices };
    if (choice) next[assetId] = choice;
    else delete next[assetId];
    onChange(next);
  };

  return (
    <div className="space-y-4 max-w-3xl">
      <div className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Rank icons</h1>
          <p className="text-xs text-[var(--fl-muted)] mt-1">Swap an icon for another rank or your own image, then press Apply.</p>
        </div>
        {Object.keys(choices).length > 0 && (
          <button type="button" onClick={() => onChange({})} className="fl-btn-secondary px-3 py-1.5 text-xs cursor-pointer">
            Reset all
          </button>
        )}
      </div>
      {TIERS.map((tier) => (
        <section key={tier} className="fl-panel px-4 divide-y divide-[var(--fl-rim)]">
          {RANKS.filter((r) => r.name.split(' ')[0] === tier).map((rank) => (
            <RankRow key={rank.assetId} rank={rank} choice={choices[rank.assetId]} set={set(rank.assetId)} />
          ))}
        </section>
      ))}
    </div>
  );
}
