export type StudioTab = 'skybox' | 'texture' | 'sound' | 'servers' | 'bcs' | 'replacer' | 'font' | 'ranks' | 'tweaks';

export type SkyboxFace = 'bk' | 'dn' | 'ft' | 'lf' | 'rt' | 'up';

export type SkyShaderId =
  | 'none'
  | 'daylight'
  | 'aurora'
  | 'eclipse'
  | 'nebula'
  | 'dusk'
  | 'crimson'
  | 'custom';

export interface SkyboxConfig {
  id: string;
  name: string;
  enabled: boolean;
  source: 'none' | 'shader' | 'custom';
  shaderId: SkyShaderId;
  recommended?: boolean;
  description: string;
  animated: boolean;
  animationSpeed: number; // 0.25x - 3.0x
  fps: number;
  rotationSpeed: number; // deg/s
  brightness: number; // 0.5 - 1.6
  horizonTint: string;
  palette: [string, string, string];
  targetAssetIds: string[];
  customFaces: Partial<Record<SkyboxFace, string>>;
  customFrames: string[]; // data URLs for animated frame sequence
}

export interface ArenaTextureItem {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  sourceType: 'none' | 'builtin-image' | 'procedural' | 'studio' | 'uploaded';
  imageUrl?: string;
  width: number;
  height: number;
  /** width * height * 4 raw RGBA pixels (transparent background + white details) */
  rawPixels: Uint8ClampedArray;
  filterMode: 'nearest' | 'linear';
  studsPerTile?: number;
  targetAssetIds: string[];
}

export type SoundSlotId = 'hitmarker' | 'critical' | 'kill' | 'slide' | 'doublejump';
export type SoundPresetId =
  | 'none'
  | 'osu-hitsound'
  | 'minecraft-hitsound'
  | 'steel-dink'
  | 'mech-tick'
  | 'glass-ping'
  | 'sub-thump'
  | 'neverlose'
  | 'fortnite-dead'
  | 'mambo'
  | 'sata-andagi'
  | 'cs-go-headshot'
  | 'among-us-kill'
  | 'silent'
  | 'asset'
  | 'file';

export interface SoundSlotConfig {
  id: SoundSlotId;
  label: string;
  description: string;
  targetAssetIds: string[];
  enabled: boolean;
  presetId: SoundPresetId;
  customName?: string;
  /** Roblox audio to use when presetId is 'asset' */
  assetId?: string;
  /** MP3 or OGG on disk, used as it is when presetId is 'file' */
  filePath?: string;
  /** Mono float32 samples [-1, 1] when uploaded or decoded */
  customSamples?: Float32Array;
  sampleRate: number;
  pitch: number; // 0.5 - 2.0
  gain: number; // 0.0 - 2.0
  trimStart: number; // 0.0 - 0.95
  trimEnd: number; // 0.05 - 1.0
}

export interface CustomSoundPreset {
  id: string;
  name: string;
  samples: Float32Array;
  sampleRate: number;
}

export interface BackgroundServiceSettings {
  runInBackground: boolean;
  minimizeToTray: boolean;
  launchAtStartup: boolean;
  autoClearCache: boolean;
  syncPlatformContent: boolean;
}

export interface CustomFflagsConfig {
  enabled: boolean;
  warningAccepted: boolean;
  flags: Record<string, string>;
  disabledFlags: Record<string, string>;
}

export interface RivalsDatacenter {
  dataCenterIds: number[];
  city: string;
  country: string;
  lat: number;
  lon: number;
  distanceKm?: number;
  estimatedPingMs?: number;
}

export interface RivalsServerInfo {
  serverId: string;
  datacenterId?: number;
  city: string;
  country: string;
  regionCode?: string;
  distanceKm: number | null;
  estimatedPingMs: number | null;
  livePingMs?: number | null;
  fps?: number | null;
  playing?: number | null;
  maxPlayers?: number | null;
  firstSeen?: string | null;
}

export interface UserGeoInfo {
  city: string;
  country: string;
  lat: number;
  lon: number;
}

export type GameSessionState = 'idle' | 'public' | 'reserved';

export interface ReservedServerInfo {
  found: boolean;
  placeId: string;
  jobId?: string;
  accessCode?: string;
  isReserved: boolean;
  sessionState?: GameSessionState;
  lastReservedAccessCode?: string;
  sourceLog?: string;
  message: string;
}

export interface RivalsMetaInfo {
  placeId: string;
  universeId: string;
  name: string;
  iconUrl: string | null;
  thumbnailUrl: string | null;
}

export interface ClientAssetRule {
  name: string;
  category: 'skybox' | 'texture' | 'sound' | 'arms' | 'font' | 'rank' | 'custom';
  with_id?: string;
  replace_ids: string[];
  mode: 'local' | 'animated_cycle' | 'strip' | 'strip_mesh' | 'hlsl_shader' | 'id' | 'cdn';
  local_files: string[];
  fps?: number;
  shader?: SkyShaderId;
  enabled: boolean;
}

export interface RivalsProfileManifest {
  version: string;
  engine: 'flint-desktop';
  game: 'Roblox RIVALS';
  generatedAt: string;
  backgroundService: BackgroundServiceSettings;
  animatedShaderSky: {
    enabled: boolean;
    shaderId: SkyShaderId;
    animationSpeed: number;
    fps: number;
    rotationSpeed: number;
    brightness: number;
    horizonTint: string;
    frameCount: number;
    targetIds: string[];
  };
  rules: ClientAssetRule[];
  fflags: Record<string, string | number | boolean>;
}

export interface SerializedTextureItem {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  sourceType: 'uploaded';
  width: number;
  height: number;
  rawPixelsBase64: string;
  filterMode: 'nearest' | 'linear';
  targetAssetIds: string[];
}

export interface SerializedSoundSlot {
  id: SoundSlotId;
  enabled: boolean;
  presetId: SoundPresetId;
  customName?: string;
  assetId?: string;
  filePath?: string;
  customSamplesBase64?: string;
  sampleRate: number;
  pitch: number;
  gain: number;
  trimStart: number;
  trimEnd: number;
}

export interface SerializedCustomSoundPreset {
  id: string;
  name: string;
  samplesBase64: string;
  sampleRate: number;
}

export interface FlintProfileData {
  skybox: SkyboxConfig;
  activeTextureId: string;
  textureFilters: Record<string, 'nearest' | 'linear'>;
  uploadedTextures: SerializedTextureItem[];
  sounds: SerializedSoundSlot[];
  customSoundPresets: SerializedCustomSoundPreset[];
  fflags: Record<string, string | number | boolean>;
  customFflags: CustomFflagsConfig;
  backgroundService: BackgroundServiceSettings;
  fov: number;
  hands?: HandsChoice;
  swapHands?: boolean;
  handSkin?: HandSkin;
  replacers?: ReplacerProfile[];
  font?: FontChoice;
  rankIcons?: Record<string, RankChoice>;
}

export interface FlintProfile {
  id: string;
  name: string;
  updatedAt: string;
  data: FlintProfileData;
}

export interface FlintProfilesStore {
  version: 1;
  activeProfileId: string;
  profiles: FlintProfile[];
}

export interface FlintExportedProfileFile {
  format: 'flint-profile';
  version: 1;
  exportedAt: string;
  profile: {
    name: string;
    updatedAt: string;
    data: FlintProfileData;
  };
}


/** id is 'none', 'custom' or the id of a built-in font. */
export interface FontChoice {
  id: string;
  name?: string;
  /** Font file on disk, used as it is */
  filePath?: string;
  dataBase64?: string;
}

export type RankChoice = { type: 'file'; path: string } | { type: 'asset'; assetId: string } | { type: 'image'; dataUrl: string };

export type HandsChoice = 'default' | 'remove' | 'valorant' | 'sosiski';

/** The game draws the worn shirt on the arms, so a hand texture replaces that shirt's image. */
export interface HandSkin {
  shirtImageId?: string;
}

export interface ReplacerEntry {
  id: string;
  name: string;
  assetIds: string;
  replaceWith: string;
  enabled: boolean;
}

export interface ReplacerProfile {
  id: string;
  name: string;
  enabled: boolean;
  entries: ReplacerEntry[];
}
