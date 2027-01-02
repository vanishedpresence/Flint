import type { ClientAssetRule, ReplacerEntry } from '../types/studio';

export const parseAssetIds = (text: string) =>
  text.split(/[\s,;]+/).map((p) => p.replace(/^rbxassetid:\/\//i, '')).filter((p) => /^\d+$/.test(p));

/** "Replace with" may be empty (remove), an asset ID, a link or a file on this PC. */
export function replacerRules(entries: ReplacerEntry[]): ClientAssetRule[] {
  return entries.flatMap<ClientAssetRule>((entry) => {
    const replace_ids = parseAssetIds(entry.assetIds);
    if (!entry.enabled || replace_ids.length === 0) return [];
    const target = entry.replaceWith.trim().replace(/^"(.*)"$/, '$1');
    const base = { name: entry.name, category: 'custom' as const, replace_ids, enabled: true };
    const id = target.match(/^(?:rbxassetid:\/\/)?(\d+)$/i)?.[1];
    if (!target) return [{ ...base, mode: 'strip' as const, local_files: [] }];
    if (id) return [{ ...base, mode: 'id' as const, with_id: id, local_files: [] }];
    const mode = /^https?:\/\//i.test(target) ? ('cdn' as const) : ('local' as const);
    return [{ ...base, mode, local_files: [target] }];
  });
}
