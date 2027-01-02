import type { ClientAssetRule, FontChoice, HandsChoice, HandSkin, RankChoice } from '../types/studio';
import { REMOVE_ARMS_ASSET_IDS } from './clientProfile';
import { uint8ArrayToBase64 } from './canvasHelpers';

export const FONT_ASSET_IDS = [
  '12187323909', '12187320363', '12187354260', '12187342816', '12187280273', '12187303601',
  '12187262242', '12187288714', '12187341500', '12187271237', '12187341020',
];

export const BUILTIN_FONTS = [
  { id: 'minecraft', name: 'Minecraft', url: '/assets/fonts/Minecraft.ttf' },
  { id: 'montserrat', name: 'Montserrat', url: '/assets/fonts/Montserrat.ttf' },
];

export const DEFAULT_FONT: FontChoice = { id: 'none' };

export const RANKS: Array<{ name: string; assetId: string }> = [
  ['Unranked', '111599878354131'],
  ['Bronze 1', '106623367501544'], ['Bronze 2', '131795064007344'], ['Bronze 3', '73543520622815'],
  ['Silver 1', '80716950169934'], ['Silver 2', '136100661820261'], ['Silver 3', '107898816876115'],
  ['Gold 1', '134520747948636'], ['Gold 2', '114166096331502'], ['Gold 3', '90039594400813'],
  ['Platinum 1', '133903971285645'], ['Platinum 2', '82834564754747'], ['Platinum 3', '73345783863790'],
  ['Diamond 1', '113997689031026'], ['Diamond 2', '88059506918419'], ['Diamond 3', '112183171942172'],
  ['Onyx 1', '104871954739030'], ['Onyx 2', '109012386782238'], ['Onyx 3', '127982903682334'],
  ['Nemesis', '116941545385923'], ['Archnemesis', '133793956251748'],
].map(([name, assetId]) => ({ name, assetId }));

const builtinData = new Map<string, string>();

/** Built-in font bytes have to be in memory before a payload can be built. */
export async function preloadBuiltinFonts(): Promise<void> {
  await Promise.all(
    BUILTIN_FONTS.filter((f) => !builtinData.has(f.id)).map(async (f) => {
      const resp = await fetch(f.url);
      if (resp.ok) builtinData.set(f.id, uint8ArrayToBase64(new Uint8Array(await resp.arrayBuffer())));
    }),
  );
}

/** Short content hash, so a changed file gets a new path and the game cache is refreshed. */
function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
}

export const HAND_OPTIONS: Array<{ id: HandsChoice; name: string }> = [
  { id: 'default', name: 'Default' },
  { id: 'remove', name: 'Remove' },
  { id: 'valorant', name: 'Valorant' },
  { id: 'sosiski', name: 'Sosiski' },
];

const HAND_MESHES = ['valorant', 'sosiski'] as const;
const handData = new Map<string, string>();

export async function preloadHands(): Promise<void> {
  const files = HAND_MESHES.flatMap((set) => [`${set}-left.obj`, `${set}-right.obj`]);
  await Promise.all(
    [...files, 'valorant.png', 'sosiski.png'].filter((f) => !handData.has(f)).map(async (file) => {
      const resp = await fetch(`/assets/hands/${file}`);
      if (resp.ok) handData.set(file, uint8ArrayToBase64(new Uint8Array(await resp.arrayBuffer())));
    }),
  );
}

export function buildExtras(
  font: FontChoice,
  rankIcons: Record<string, RankChoice>,
  hands: HandsChoice = 'default',
  swapHands = false,
  handSkin: HandSkin = {},
) {
  const rules: ClientAssetRule[] = [];
  const files: Array<{ filename: string; dataBase64: string }> = [];
  const addFile = (prefix: string, ext: string, dataBase64: string) => {
    const filename = `${prefix}_${hash(dataBase64)}.${ext}`;
    files.push({ filename, dataBase64 });
    return `assets/custom/${filename}`;
  };

  const fontData = font.id === 'custom' ? font.dataBase64 : builtinData.get(font.id);
  const fontFile = font.id === 'custom' && font.filePath ? font.filePath : null;
  if (font.id !== 'none' && (fontFile || fontData)) {
    rules.push({
      name: 'Font',
      category: 'font',
      replace_ids: [...FONT_ASSET_IDS],
      mode: 'local',
      local_files: [fontFile ?? addFile('font', 'ttf', fontData!)],
      enabled: true,
    });
  }

  if (hands === 'valorant' || hands === 'sosiski') {
    const [first, second] = swapHands ? ['right', 'left'] : ['left', 'right'];
    [first, second].forEach((side, i) => {
      const obj = handData.get(`${hands}-${side}.obj`);
      // With a texture the model keeps its UVs. Without one, point them at the shirt's empty
      // corner so the hands stay a plain colour.
      const skinned = Boolean(handSkin.shirtImageId);
      const data = obj && (skinned ? obj : btoa(atob(obj).replace(/^vt .*$/gm, 'vt 0.001 0.001')));
      if (!data) throw new Error('The hand models are still loading. Try again.');
      rules.push({
        name: `Hands: ${side}`,
        category: 'arms',
        replace_ids: [REMOVE_ARMS_ASSET_IDS[i]],
        mode: 'local',
        local_files: [addFile(`hands_${hands}_${side}`, 'obj', data)],
        enabled: true,
      });
    });
  }

  const skin = handData.get(`${hands}.png`);
  if (handSkin.shirtImageId && skin) {
    rules.push({
      name: 'Hands: texture',
      category: 'arms',
      replace_ids: [handSkin.shirtImageId],
      mode: 'local',
      local_files: [addFile(`hands_${hands}`, 'png', skin)],
      enabled: true,
    });
  }

  for (const rank of RANKS) {
    const choice = rankIcons[rank.assetId];
    if (!choice) continue;
    const base = { name: `Rank: ${rank.name}`, category: 'rank' as const, replace_ids: [rank.assetId], enabled: true };
    if (choice.type === 'asset') {
      if (choice.assetId !== rank.assetId) rules.push({ ...base, mode: 'id', with_id: choice.assetId, local_files: [] });
    } else if (choice.type === 'file') {
      rules.push({ ...base, mode: 'local', local_files: [choice.path] });
    } else {
      const data = choice.dataUrl.slice(choice.dataUrl.indexOf(',') + 1);
      rules.push({ ...base, mode: 'local', local_files: [addFile(`rank_${rank.assetId}`, 'png', data)] });
    }
  }
  return { rules, files };
}
