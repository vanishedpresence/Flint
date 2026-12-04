export type StudioTab = 'skybox' | 'texture' | 'sound' | 'servers' | 'bcs' | 'engine';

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

export type SoundSlotId = 'hitmarker' | 'critical' | 'kill';
export type SoundPresetId =
  | 'none'
  | 'osu-hitsound'
  | 'minecraft-hitsound'
  | 'steel-dink'
  | 'mech-tick'
  | 'glass-ping'
  | 'sub-thump'
  | 'silent';

export interface SoundSlotConfig {
  id: SoundSlotId;
  label: string;
  description: string;
  targetAssetIds: string[];
  enabled: boolean;
  presetId: SoundPresetId;
  customName?: string;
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
  category: 'skybox' | 'texture' | 'sound' | 'arms';
  replace_ids: string[];
  mode: 'local' | 'animated_cycle' | 'strip' | 'strip_mesh' | 'hlsl_shader';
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
  removeArms?: boolean;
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

