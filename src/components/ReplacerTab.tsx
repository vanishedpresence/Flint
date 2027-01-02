import { useState } from 'react';
import type { ReplacerEntry } from '../types/studio';
import { inDesktop, pickPaths } from '../utils/filePicker';
import { parseAssetIds } from '../utils/replacers';

interface Props {
  entries: ReplacerEntry[];
  onChange: (next: ReplacerEntry[]) => void;
}

const EMPTY = { name: '', assetIds: '', replaceWith: '' };

export function ReplacerTab({ entries, onChange }: Props) {
  const [form, setForm] = useState(EMPTY);
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const button = 'fl-btn-secondary px-3 py-2 text-xs cursor-pointer disabled:opacity-40 disabled:cursor-default';
  const current = entries.find((e) => e.id === selected);

  const read = () => {
    if (parseAssetIds(form.assetIds).length === 0) {
      setMessage('Enter at least one asset ID.');
      return null;
    }
    setMessage('');
    return { ...form, name: form.name.trim() || `Replacer ${entries.length + 1}` };
  };

  const add = () => {
    const values = read();
    if (!values) return;
    onChange([...entries, { ...values, id: `r${Date.now()}`, enabled: true }]);
    setForm(EMPTY);
    setSelected(null);
  };

  const update = () => {
    const values = read();
    if (values) onChange(entries.map((e) => (e.id === selected ? { ...e, ...values } : e)));
  };

  const load = () => {
    if (current) setForm({ name: current.name, assetIds: current.assetIds, replaceWith: current.replaceWith });
  };

  const browse = async () => {
    if (!inDesktop()) return setMessage('Browse works in the desktop app.');
    const [path] = await pickPaths('replace');
    if (path) setForm((f) => ({ ...f, replaceWith: path }));
  };

  const field = (key: keyof typeof EMPTY, label: string, placeholder: string) => (
    <label className="block text-xs space-y-1">
      <span>{label}</span>
      <input
        value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        placeholder={placeholder}
        className="fl-input w-full px-3 py-2"
      />
    </label>
  );

  return (
    <div className="space-y-4 max-w-3xl">
      <div>
        <h1 className="text-lg font-semibold">General Replacer</h1>
        <p className="text-xs text-[var(--fl-muted)] mt-1">Replace any asset in the game, then press Apply.</p>
      </div>

      <section className="fl-panel divide-y divide-[var(--fl-rim)]">
        {entries.length === 0 && <p className="p-5 text-xs text-[var(--fl-muted)]">No replacers yet.</p>}
        {entries.map((entry) => (
          <div
            key={entry.id}
            className={`flex items-center gap-3 px-4 py-2.5 text-xs ${entry.id === selected ? 'bg-[var(--fl-accent-soft)]' : ''}`}
          >
            <input
              type="checkbox"
              aria-label={`Use ${entry.name}`}
              checked={entry.enabled}
              onChange={(e) => onChange(entries.map((x) => (x.id === entry.id ? { ...x, enabled: e.target.checked } : x)))}
            />
            <button
              type="button"
              aria-pressed={entry.id === selected}
              onClick={() => setSelected(entry.id)}
              className="flex-1 min-w-0 text-left cursor-pointer"
            >
              <span className="block font-medium">{entry.name}</span>
              <span className="block truncate text-[var(--fl-muted)]">
                {entry.assetIds} → {entry.replaceWith || 'removed'}
              </span>
            </button>
            <button
              type="button"
              className={button}
              onClick={() => {
                onChange(entries.filter((x) => x.id !== entry.id));
                if (selected === entry.id) setSelected(null);
              }}
            >
              Delete
            </button>
          </div>
        ))}
      </section>

      <section className="fl-panel p-5 space-y-3">
        {field('name', 'Profile Name', 'My replacer')}
        {field('assetIds', 'Asset ID(s)', '123456, 789012')}
        <div className="flex items-end gap-2">
          <div className="flex-1">{field('replaceWith', 'Replace with', 'Asset ID, link or file. Empty removes it.')}</div>
          <button type="button" onClick={browse} className={button}>Browse...</button>
        </div>
        <div className="flex flex-wrap gap-2 pt-1">
          <button type="button" onClick={add} className={button}>Add New</button>
          <button type="button" onClick={load} disabled={!current} className={button}>Load Selected</button>
          <button type="button" onClick={update} disabled={!current} className={button}>Update Selected</button>
        </div>
        {message && <p className="text-xs text-[#f0cf88]">{message}</p>}
      </section>
    </div>
  );
}
