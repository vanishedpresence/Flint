import { useState } from 'react';
import type { ReplacerEntry, ReplacerProfile } from '../types/studio';
import { inDesktop, pickFiles, pickPaths, saveTextFile } from '../utils/filePicker';
import { exportFleasionConfig, importFleasionConfig, newId, parseAssetIds } from '../utils/replacers';

interface Props {
  profiles: ReplacerProfile[];
  onChange: (next: ReplacerProfile[]) => void;
}

const EMPTY = { name: '', assetIds: '', replaceWith: '' };
const BUTTON = 'fl-btn-secondary px-3 py-2 text-xs cursor-pointer disabled:opacity-40 disabled:cursor-default';

export function ReplacerTab({ profiles, onChange }: Props) {
  const [profileId, setProfileId] = useState<string | null>(null);
  const [entryId, setEntryId] = useState<string | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [message, setMessage] = useState('');

  const profile = profiles.find((p) => p.id === profileId) ?? profiles[0];
  const entry = profile?.entries.find((e) => e.id === entryId);

  const change = (id: string, patch: Partial<ReplacerProfile>) =>
    onChange(profiles.map((p) => (p.id === id ? { ...p, ...patch } : p)));

  const open = (id: string) => {
    setProfileId(id);
    setEntryId(null);
    setForm(EMPTY);
    setMessage('');
  };

  const addProfile = () => {
    const created = { id: newId(), name: `Profile ${profiles.length + 1}`, enabled: true, entries: [] };
    onChange([...profiles, created]);
    open(created.id);
  };

  const importConfig = async () => {
    try {
      const [file] = await pickFiles('json');
      if (!file) return;
      const result = importFleasionConfig(await file.text(), file.name);
      onChange([...profiles, ...result.profiles]);
      open(result.profiles[0].id);
      const notes = [`Imported ${result.profiles.reduce((n, p) => n + p.entries.length, 0)} replacements.`];
      if (result.skipped) notes.push(`${result.skipped} could not be read.`);
      if (result.repeated.length) {
        notes.push(`Asset ${result.repeated.join(', ')} is listed twice, so only the lower one applies.`);
      }
      setMessage(notes.join(' '));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const exportProfile = async () => {
    try {
      if (await saveTextFile(`${profile.name}.json`, exportFleasionConfig(profile))) setMessage('Profile saved.');
    } catch (err) {
      setMessage(String(err));
    }
  };

  const read = () => {
    if (parseAssetIds(form.assetIds).length === 0) {
      setMessage('Enter at least one asset ID.');
      return null;
    }
    setMessage('');
    return { ...form, name: form.name.trim() || `Replacement ${profile.entries.length + 1}` };
  };

  const setEntries = (entries: ReplacerEntry[]) => change(profile.id, { entries });

  const add = () => {
    const values = read();
    if (!values) return;
    setEntries([...profile.entries, { ...values, id: newId(), enabled: true }]);
    setForm(EMPTY);
  };

  const update = () => {
    const values = read();
    if (values) setEntries(profile.entries.map((e) => (e.id === entryId ? { ...e, ...values } : e)));
  };

  const load = () => {
    if (entry) setForm({ name: entry.name, assetIds: entry.assetIds, replaceWith: entry.replaceWith });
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
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">General Replacer</h1>
          <p className="text-xs text-[var(--fl-muted)] mt-1">Switch profiles on or off, then press Apply.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={addProfile} className={BUTTON}>New profile</button>
          <button type="button" onClick={importConfig} className={BUTTON}>Import Fleasion config</button>
        </div>
      </div>
      {message && <p role="status" className="text-xs text-[#f0cf88]">{message}</p>}

      {!profile ? (
        <p className="fl-panel p-5 text-xs text-[var(--fl-muted)]">No profiles yet.</p>
      ) : (
        <>
          <section className="fl-panel divide-y divide-[var(--fl-rim)]">
            {profiles.map((p) => (
              <div key={p.id} className={`flex items-center gap-3 px-4 py-2.5 text-xs ${p.id === profile.id ? 'bg-[var(--fl-accent-soft)]' : ''}`}>
                <input type="checkbox" aria-label={`Use profile ${p.name}`} checked={p.enabled} onChange={(e) => change(p.id, { enabled: e.target.checked })} />
                <button type="button" aria-pressed={p.id === profile.id} onClick={() => open(p.id)} className="flex-1 min-w-0 flex justify-between gap-3 text-left cursor-pointer">
                  <span className="font-medium truncate">{p.name}</span>
                  <span className="text-[var(--fl-muted)] shrink-0">{p.entries.length} replacements</span>
                </button>
              </div>
            ))}
          </section>

          <section className="fl-panel p-5 space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={profile.name}
                onChange={(e) => change(profile.id, { name: e.target.value })}
                aria-label="Profile name"
                className="fl-input flex-1 min-w-40 px-3 py-2 text-sm font-medium"
              />
              <button type="button" onClick={exportProfile} className={BUTTON}>Export</button>
              <button
                type="button"
                className={BUTTON}
                onClick={() => {
                  onChange(profiles.filter((p) => p.id !== profile.id));
                  setEntryId(null);
                }}
              >
                Delete profile
              </button>
            </div>

            {field('name', 'Name', 'Bow body')}
            {field('assetIds', 'Asset ID(s)', '123456, 789012')}
            <div className="flex items-end gap-2">
              <div className="flex-1">{field('replaceWith', 'Replace with', 'Asset ID, link or file. Empty removes it.')}</div>
              <button type="button" onClick={browse} className={BUTTON}>Browse...</button>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={add} className={BUTTON}>Add New</button>
              <button type="button" onClick={load} disabled={!entry} className={BUTTON}>Load Selected</button>
              <button type="button" onClick={update} disabled={!entry} className={BUTTON}>Update Selected</button>
            </div>

            <div className="divide-y divide-[var(--fl-rim)] border-y border-[var(--fl-rim)]">
              {profile.entries.length === 0 && <p className="py-3 text-xs text-[var(--fl-muted)]">Nothing here yet. Add one above.</p>}
              {profile.entries.map((item) => (
                <div key={item.id} className={`flex items-center gap-3 px-2 py-2 text-xs ${item.id === entryId ? 'bg-[var(--fl-accent-soft)]' : ''}`}>
                  <input
                    type="checkbox"
                    aria-label={`Use ${item.name}`}
                    checked={item.enabled}
                    onChange={(e) => setEntries(profile.entries.map((x) => (x.id === item.id ? { ...x, enabled: e.target.checked } : x)))}
                  />
                  <button type="button" aria-pressed={item.id === entryId} onClick={() => setEntryId(item.id)} className="flex-1 min-w-0 text-left cursor-pointer">
                    <span className="block font-medium">{item.name}</span>
                    <span className="block truncate text-[var(--fl-muted)]">
                      {item.assetIds} → {item.replaceWith || 'removed'}
                    </span>
                  </button>
                  <button type="button" className={BUTTON} onClick={() => setEntries(profile.entries.filter((x) => x.id !== item.id))}>
                    Delete
                  </button>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
