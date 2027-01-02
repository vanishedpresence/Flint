import type { ClientAssetRule, ReplacerEntry, ReplacerProfile } from '../types/studio';

export const newId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export const parseAssetIds = (text: string) =>
  text.split(/[\s,;]+/).map((p) => p.replace(/^rbxassetid:\/\//i, '')).filter((p) => /^\d+$/.test(p));

/** "Replace with" may be empty (remove), an asset ID, a link or a file on this PC. */
function target(replaceWith: string) {
  const value = replaceWith.trim().replace(/^"(.*)"$/, '$1');
  const id = value.match(/^(?:rbxassetid:\/\/)?(\d+)$/i)?.[1];
  if (!value) return { mode: 'strip' as const, value };
  if (id) return { mode: 'id' as const, value: id };
  return { mode: /^https?:\/\//i.test(value) ? ('cdn' as const) : ('local' as const), value };
}

export function replacerRules(profiles: ReplacerProfile[]): ClientAssetRule[] {
  return profiles
    .filter((profile) => profile.enabled)
    .flatMap((profile) =>
      profile.entries.flatMap<ClientAssetRule>((entry) => {
        const replace_ids = parseAssetIds(entry.assetIds);
        if (!entry.enabled || replace_ids.length === 0) return [];
        const { mode, value } = target(entry.replaceWith);
        const base = { name: `${profile.name}: ${entry.name}`, category: 'custom' as const, replace_ids, enabled: true };
        if (mode === 'strip') return [{ ...base, mode, local_files: [] }];
        if (mode === 'id') return [{ ...base, mode, with_id: value, local_files: [] }];
        return [{ ...base, mode, local_files: [value] }];
      }),
    );
}

/** Reads saved profiles, including the earlier flat list of replacers. */
export function normalizeReplacers(saved: unknown): ReplacerProfile[] {
  if (!Array.isArray(saved) || saved.length === 0) return [];
  const isProfile = (x: unknown): x is ReplacerProfile =>
    Boolean(x) && Array.isArray((x as ReplacerProfile).entries);
  if (saved.every(isProfile)) return saved;
  return [{ id: newId(), name: 'My replacers', enabled: true, entries: saved as ReplacerEntry[] }];
}

type Json = Record<string, unknown>;

const isObject = (x: unknown): x is Json => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

function readRule(rule: Json): ReplacerEntry | null {
  const ids = (Array.isArray(rule.replace_ids) ? rule.replace_ids : []).map(String).filter((id) => /^\d+$/.test(id));
  if (ids.length === 0) return null;
  const mode = rule.mode ?? (rule.remove ? 'remove' : 'id');
  const text = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');
  let replaceWith: string;
  if (mode === 'remove') replaceWith = '';
  // Like Fleasion, a rule without a target removes the asset.
  else if (mode === 'id') replaceWith = text(rule.with_id);
  else if (mode === 'cdn') replaceWith = text(rule.cdn_url);
  else if (mode === 'local') replaceWith = text(rule.local_path);
  else return null;
  return {
    id: newId(),
    name: text(rule.name) || ids[0],
    assetIds: ids.join(', '),
    replaceWith,
    enabled: rule.enabled !== false,
  };
}

/** A Fleasion config becomes one profile; each group inside it becomes its own. */
export function importFleasionConfig(json: string, fileName: string) {
  const data: unknown = JSON.parse(json);
  if (!isObject(data) || !Array.isArray(data.replacement_rules)) {
    throw new Error('That is not a Fleasion replacement config.');
  }
  const profiles: ReplacerProfile[] = [];
  let skipped = 0;
  const read = (rules: unknown[], name: string) => {
    const profile: ReplacerProfile = { id: newId(), name, enabled: true, entries: [] };
    profiles.push(profile);
    for (const rule of rules) {
      if (isObject(rule) && rule.type === 'group') {
        read(Array.isArray(rule.children) ? rule.children : [], String(rule.name || 'Group'));
        continue;
      }
      const entry = isObject(rule) ? readRule(rule) : null;
      if (entry) profile.entries.push(entry);
      else skipped += 1;
    }
  };
  read(data.replacement_rules, fileName.replace(/\.json$/i, ''));
  const filled = profiles.filter((p) => p.entries.length > 0);
  if (filled.length === 0) throw new Error('No usable rules in that config.');

  // Fleasion lets the later of two rules for the same asset win, and so does Flint.
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const id of filled.flatMap((p) => p.entries).flatMap((e) => parseAssetIds(e.assetIds))) {
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return { profiles: filled, skipped, repeated: [...repeated] };
}

/** The same format Fleasion reads. */
export function exportFleasionConfig(profile: ReplacerProfile): string {
  const replacement_rules = profile.entries.map((entry) => {
    const { mode, value } = target(entry.replaceWith);
    const rule = { name: entry.name, replace_ids: parseAssetIds(entry.assetIds).map(Number), enabled: entry.enabled };
    if (mode === 'strip') return { ...rule, mode: 'remove' };
    if (mode === 'id') return { ...rule, mode, with_id: Number(value) };
    return { ...rule, mode, [mode === 'cdn' ? 'cdn_url' : 'local_path']: value };
  });
  return JSON.stringify({ replacement_rules }, null, 2);
}
