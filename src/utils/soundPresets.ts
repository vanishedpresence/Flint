import type { SoundPresetId, SoundSlotId } from '../types/studio';

type Preset = { id: SoundPresetId; label: string };

const ORIGINAL: Preset = { id: 'none', label: 'Original' };
const SILENT: Preset = { id: 'silent', label: 'Silent' };

const HIT: Preset[] = [
  ORIGINAL,
  { id: 'osu-hitsound', label: 'osu!' },
  { id: 'minecraft-hitsound', label: 'Minecraft Hit' },
  { id: 'neverlose', label: 'Neverlose' },
  { id: 'steel-dink', label: 'Steel Dink' },
  { id: 'mech-tick', label: 'Mechanical Tick' },
  { id: 'glass-ping', label: 'Glass Ping' },
  { id: 'sub-thump', label: 'Sub Thump' },
  SILENT,
];

const KILL: Preset[] = [
  ORIGINAL,
  { id: 'fortnite-dead', label: 'Fortnite Dead' },
  { id: 'mambo', label: 'Mambo' },
  { id: 'sata-andagi', label: 'Sata Andagi' },
  { id: 'cs-go-headshot', label: 'CS:GO Headshot' },
  { id: 'among-us-kill', label: 'Among Us Kill' },
  SILENT,
];

export const PRESETS_BY_SLOT: Record<SoundSlotId, Preset[]> = {
  hitmarker: HIT,
  critical: HIT,
  kill: KILL,
  slide: [ORIGINAL, SILENT],
  doublejump: [ORIGINAL, SILENT],
};
