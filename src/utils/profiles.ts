import { PRESETS_BY_SLOT } from './soundPresets';
import { normalizeReplacers } from './replacers';
import type {
  FontChoice,
  HandsChoice,
  HandSkin,
  ReplacerProfile,
  SoundPresetId,
  SoundSlotId,
  RankChoice,
  ArenaTextureItem,
  BackgroundServiceSettings,
  CustomFflagsConfig,
  CustomSoundPreset,
  FlintExportedProfileFile,
  FlintProfile,
  FlintProfileData,
  FlintProfilesStore,
  SerializedCustomSoundPreset,
  SerializedSoundSlot,
  SerializedTextureItem,
  SkyboxConfig,
  SoundSlotConfig,
} from '../types/studio';
import {
  DEFAULT_BACKGROUND_SERVICE,
  DEFAULT_CUSTOM_FFLAGS_CONFIG,
  DEFAULT_ROBLOX_FFLAGS,
} from './clientProfile';
import { clampFov, INITIAL_ARENA_TEXTURES } from './rivalsColorShift';
import { ANIMATED_SKY_PRESETS } from './skyShaders';
import { INITIAL_SOUND_SLOTS } from './wavEncoder';

export const PROFILES_STORAGE_KEY = 'flint_profiles_store_v1';

function keepPreset(slot: SoundSlotId, saved: { presetId?: SoundPresetId; customName?: string }): boolean {
  const { presetId, customName } = saved;
  if (!presetId || customName || presetId === 'asset' || presetId === 'file') return true;
  return PRESETS_BY_SLOT[slot].some((p) => p.id === presetId);
}

function readHands(data: { hands?: unknown; removeArms?: unknown }): HandsChoice {
  const known: HandsChoice[] = ['default', 'remove', 'valorant', 'sosiski'];
  return known.find((h) => h === data.hands) ?? (data.removeArms ? 'remove' : 'default');
}

export function uint8ToBase64(bytes: Uint8Array | Uint8ClampedArray): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

export function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function float32ToBase64(samples: Float32Array): string {
  const view = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  return uint8ToBase64(view);
}

export function base64ToFloat32(b64: string): Float32Array {
  const bytes = base64ToUint8(b64);
  const alignedLen = bytes.byteLength - (bytes.byteLength % 4);
  const copy = new Uint8Array(alignedLen);
  copy.set(bytes.subarray(0, alignedLen));
  return new Float32Array(copy.buffer);
}

function cloneSkybox(sky: SkyboxConfig): SkyboxConfig {
  return {
    ...sky,
    palette: [...sky.palette] as [string, string, string],
    targetAssetIds: [...sky.targetAssetIds],
    customFaces: { ...sky.customFaces },
    customFrames: [...sky.customFrames],
  };
}

export function createDefaultProfileData(): FlintProfileData {
  return {
    skybox: cloneSkybox(ANIMATED_SKY_PRESETS[0]),
    activeTextureId: INITIAL_ARENA_TEXTURES[0]?.id || 'none',
    textureFilters: {},
    uploadedTextures: [],
    sounds: INITIAL_SOUND_SLOTS.map((s) => ({
      id: s.id,
      enabled: s.enabled,
      presetId: s.presetId,
      customName: s.customName,
      sampleRate: s.sampleRate,
      pitch: s.pitch,
      gain: s.gain,
      trimStart: s.trimStart,
      trimEnd: s.trimEnd,
    })),
    customSoundPresets: [],
    fflags: { ...DEFAULT_ROBLOX_FFLAGS },
    customFflags: {
      ...DEFAULT_CUSTOM_FFLAGS_CONFIG,
      flags: { ...DEFAULT_CUSTOM_FFLAGS_CONFIG.flags },
      disabledFlags: { ...DEFAULT_CUSTOM_FFLAGS_CONFIG.disabledFlags },
    },
    backgroundService: { ...DEFAULT_BACKGROUND_SERVICE },
    fov: 90,
    hands: 'default',
    swapHands: false,
    handSkin: {},
    replacers: [],
    font: { id: 'none' },
    rankIcons: {},
  };
}

export interface LiveStudioSnapshotInput {
  skybox: SkyboxConfig;
  activeTextureId: string;
  textures: ArenaTextureItem[];
  sounds: SoundSlotConfig[];
  customSoundPresets: CustomSoundPreset[];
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

export function captureProfileData(input: LiveStudioSnapshotInput): FlintProfileData {
  const textureFilters: Record<string, 'nearest' | 'linear'> = {};
  const uploadedTextures: SerializedTextureItem[] = [];

  for (const tex of input.textures) {
    textureFilters[tex.id] = tex.filterMode;
    if (tex.sourceType === 'uploaded') {
      uploadedTextures.push({
        id: tex.id,
        name: tex.name,
        description: tex.description,
        enabled: tex.enabled,
        sourceType: 'uploaded',
        width: tex.width,
        height: tex.height,
        rawPixelsBase64: uint8ToBase64(tex.rawPixels),
        filterMode: tex.filterMode,
        targetAssetIds: [...tex.targetAssetIds],
      });
    }
  }

  const serializedSounds: SerializedSoundSlot[] = input.sounds.map((s) => ({
    id: s.id,
    enabled: s.enabled,
    presetId: s.presetId,
    ...(s.customName ? { customName: s.customName } : {}),
    ...(s.assetId ? { assetId: s.assetId } : {}),
    ...(s.filePath ? { filePath: s.filePath } : {}),
    ...(s.customSamples ? { customSamplesBase64: float32ToBase64(s.customSamples) } : {}),
    sampleRate: s.sampleRate,
    pitch: s.pitch,
    gain: s.gain,
    trimStart: s.trimStart,
    trimEnd: s.trimEnd,
  }));

  const serializedCustomSounds: SerializedCustomSoundPreset[] = input.customSoundPresets.map((p) => ({
    id: p.id,
    name: p.name,
    samplesBase64: float32ToBase64(p.samples),
    sampleRate: p.sampleRate,
  }));

  return {
    skybox: cloneSkybox(input.skybox),
    activeTextureId: input.activeTextureId || 'none',
    textureFilters,
    uploadedTextures,
    sounds: serializedSounds,
    customSoundPresets: serializedCustomSounds,
    fflags: { ...input.fflags },
    customFflags: {
      enabled: Boolean(input.customFflags.enabled) && Boolean(input.customFflags.warningAccepted),
      warningAccepted: Boolean(input.customFflags.warningAccepted),
      flags: { ...input.customFflags.flags },
      disabledFlags: { ...input.customFflags.disabledFlags },
    },
    backgroundService: { ...input.backgroundService },
    fov: clampFov(input.fov),
    hands: input.hands ?? 'default',
    swapHands: Boolean(input.swapHands),
    handSkin: { ...input.handSkin },
    replacers: normalizeReplacers(input.replacers),
    font: input.font ?? { id: 'none' },
    rankIcons: { ...input.rankIcons },
  };
}

export interface HydratedStudioState {
  skybox: SkyboxConfig;
  textures: ArenaTextureItem[];
  activeTextureId: string;
  sounds: SoundSlotConfig[];
  customSoundPresets: CustomSoundPreset[];
  fflags: Record<string, string | number | boolean>;
  customFflags: CustomFflagsConfig;
  backgroundService: BackgroundServiceSettings;
  fov: number;
  hands: HandsChoice;
  swapHands: boolean;
  handSkin: HandSkin;
  replacers: ReplacerProfile[];
  font: FontChoice;
  rankIcons: Record<string, RankChoice>;
}

export function hydrateProfileData(
  data: FlintProfileData,
  builtinTextures: ArenaTextureItem[] = INITIAL_ARENA_TEXTURES,
): HydratedStudioState {
  const normalizedSky = normalizeSkyboxConfig(data.skybox);

  const hydratedBuiltins = builtinTextures.map((item) => ({
    ...item,
    filterMode: data.textureFilters?.[item.id] ?? item.filterMode,
  }));

  const hydratedUploaded: ArenaTextureItem[] = (data.uploadedTextures || []).flatMap((u) => {
    try {
      const rawBytes = base64ToUint8(u.rawPixelsBase64);
      const expectedLen = Math.max(1, u.width) * Math.max(1, u.height) * 4;
      if (rawBytes.length !== expectedLen) return [];
      return [
        {
          id: u.id,
          name: u.name || 'Custom Texture',
          description: u.description || 'User-uploaded texture',
          enabled: true,
          sourceType: 'uploaded' as const,
          width: u.width,
          height: u.height,
          rawPixels: new Uint8ClampedArray(rawBytes),
          filterMode: u.filterMode === 'linear' ? 'linear' : 'nearest',
          targetAssetIds:
            Array.isArray(u.targetAssetIds) && u.targetAssetIds.length > 0
              ? [...u.targetAssetIds]
              : [...(builtinTextures[1]?.targetAssetIds ?? [])],
        },
      ];
    } catch {
      return [];
    }
  });

  // Always keep 'none' strictly first
  const noneItem = hydratedBuiltins.find((t) => t.id === 'none');
  const otherBuiltins = hydratedBuiltins.filter((t) => t.id !== 'none');
  const mergedTextures = noneItem
    ? [noneItem, ...hydratedUploaded, ...otherBuiltins]
    : [...hydratedUploaded, ...otherBuiltins];

  const hasActive = mergedTextures.some((t) => t.id === data.activeTextureId);
  const activeTextureId = hasActive ? data.activeTextureId : 'none';

  const soundById = new Map((data.sounds || []).map((s) => [s.id, s]));
  const hydratedSounds: SoundSlotConfig[] = INITIAL_SOUND_SLOTS.map((base) => {
    const saved = soundById.get(base.id);
    if (!saved) return { ...base };
    let decodedSamples: Float32Array | undefined;
    if (saved.customSamplesBase64) {
      try {
        decodedSamples = base64ToFloat32(saved.customSamplesBase64);
      } catch {
        decodedSamples = undefined;
      }
    }
    return {
      ...base,
      enabled: Boolean(saved.enabled),
      presetId: keepPreset(base.id, saved) ? saved.presetId || 'none' : 'none',
      ...(keepPreset(base.id, saved) ? {} : { enabled: false }),
      assetId: saved.assetId,
      filePath: saved.filePath,
      customName: saved.customName,
      customSamples: decodedSamples,
      sampleRate: Number.isFinite(saved.sampleRate) && saved.sampleRate > 0 ? saved.sampleRate : base.sampleRate,
      pitch: Number.isFinite(saved.pitch) ? Math.min(2.0, Math.max(0.5, saved.pitch)) : 1.0,
      gain: Number.isFinite(saved.gain) ? Math.min(2.0, Math.max(0, saved.gain)) : 1.0,
      trimStart: Number.isFinite(saved.trimStart) ? Math.min(0.95, Math.max(0, saved.trimStart)) : 0,
      trimEnd: Number.isFinite(saved.trimEnd) ? Math.min(1.0, Math.max(0.05, saved.trimEnd)) : 1,
    };
  });

  const hydratedCustomSoundPresets: CustomSoundPreset[] = (data.customSoundPresets || []).flatMap((p) => {
    try {
      const samples = base64ToFloat32(p.samplesBase64);
      if (samples.length === 0) return [];
      return [
        {
          id: p.id,
          name: p.name || 'Custom Sound',
          samples,
          sampleRate: Number.isFinite(p.sampleRate) && p.sampleRate > 0 ? p.sampleRate : 44100,
        },
      ];
    } catch {
      return [];
    }
  });

  return {
    skybox: normalizedSky,
    textures: mergedTextures,
    activeTextureId,
    sounds: hydratedSounds,
    customSoundPresets: hydratedCustomSoundPresets,
    fflags: {
      ...DEFAULT_ROBLOX_FFLAGS,
      ...(data.fflags && typeof data.fflags === 'object' ? data.fflags : {}),
    },
    customFflags: {
      enabled: Boolean(data.customFflags?.enabled) && Boolean(data.customFflags?.warningAccepted),
      warningAccepted: Boolean(data.customFflags?.warningAccepted),
      flags:
        data.customFflags?.flags && typeof data.customFflags.flags === 'object'
          ? { ...data.customFflags.flags }
          : {},
      disabledFlags:
        data.customFflags?.disabledFlags && typeof data.customFflags.disabledFlags === 'object'
          ? { ...data.customFflags.disabledFlags }
          : {},
    },
    backgroundService: {
      ...DEFAULT_BACKGROUND_SERVICE,
      ...(data.backgroundService && typeof data.backgroundService === 'object'
        ? data.backgroundService
        : {}),
    },
    fov: clampFov(data.fov ?? 90),
    hands: readHands(data),
    swapHands: Boolean(data.swapHands),
    handSkin: { ...data.handSkin },
    replacers: normalizeReplacers(data.replacers),
    font: data.font?.id ? data.font : { id: 'none' },
    rankIcons: { ...data.rankIcons },
  };
}

function normalizeSkyboxConfig(raw: Partial<SkyboxConfig> | undefined): SkyboxConfig {
  const base = cloneSkybox(ANIMATED_SKY_PRESETS[0]);
  if (!raw || typeof raw !== 'object') return base;
  const presetMatch = ANIMATED_SKY_PRESETS.find(
    (p) => p.id === raw.id || (raw.shaderId && p.shaderId === raw.shaderId),
  );
  const template = presetMatch ? cloneSkybox(presetMatch) : base;
  return {
    ...template,
    ...raw,
    palette:
      Array.isArray(raw.palette) && raw.palette.length === 3
        ? ([String(raw.palette[0]), String(raw.palette[1]), String(raw.palette[2])] as [
            string,
            string,
            string,
          ])
        : template.palette,
    targetAssetIds:
      Array.isArray(raw.targetAssetIds) && raw.targetAssetIds.length > 0
        ? raw.targetAssetIds.map(String)
        : template.targetAssetIds,
    customFaces: raw.customFaces && typeof raw.customFaces === 'object' ? { ...raw.customFaces } : {},
    customFrames: Array.isArray(raw.customFrames) ? raw.customFrames.map(String) : [],
  };
}

export function generateProfileId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `profile-${Date.now().toString(36)}-${rand}`;
}

export function resolveUniqueProfileName(existingNames: string[], desired: string): string {
  const base = desired.trim() || 'Untitled Profile';
  const taken = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  let counter = 2;
  while (taken.has(`${base} (${counter})`.toLowerCase())) {
    counter += 1;
  }
  return `${base} (${counter})`;
}

export function createInitialProfilesStore(nowIso = new Date().toISOString()): FlintProfilesStore {
  const defaultProfile: FlintProfile = {
    id: 'default',
    name: 'Default',
    updatedAt: nowIso,
    data: createDefaultProfileData(),
  };
  return {
    version: 1,
    activeProfileId: defaultProfile.id,
    profiles: [defaultProfile],
  };
}

export function getActiveProfile(store: FlintProfilesStore): FlintProfile {
  return (
    store.profiles.find((p) => p.id === store.activeProfileId) ??
    store.profiles[0] ?? {
      id: 'default',
      name: 'Default',
      updatedAt: new Date().toISOString(),
      data: createDefaultProfileData(),
    }
  );
}

export function upsertProfileSnapshot(
  store: FlintProfilesStore,
  profileId: string,
  data: FlintProfileData,
  nowIso = new Date().toISOString(),
): FlintProfilesStore {
  const exists = store.profiles.some((p) => p.id === profileId);
  if (!exists) return store;
  return {
    ...store,
    profiles: store.profiles.map((p) =>
      p.id === profileId ? { ...p, updatedAt: nowIso, data } : p,
    ),
  };
}

export function addProfileToStore(
  store: FlintProfilesStore,
  name: string,
  sourceData: FlintProfileData,
  nowIso = new Date().toISOString(),
): { store: FlintProfilesStore; profile: FlintProfile } {
  const uniqueName = resolveUniqueProfileName(
    store.profiles.map((p) => p.name),
    name,
  );
  const profile: FlintProfile = {
    id: generateProfileId(),
    name: uniqueName,
    updatedAt: nowIso,
    data: sourceData,
  };
  return {
    profile,
    store: {
      ...store,
      activeProfileId: profile.id,
      profiles: [...store.profiles, profile],
    },
  };
}

export function renameProfileInStore(
  store: FlintProfilesStore,
  profileId: string,
  nextName: string,
  nowIso = new Date().toISOString(),
): FlintProfilesStore {
  const clean = nextName.trim();
  if (!clean) return store;
  const others = store.profiles.filter((p) => p.id !== profileId).map((p) => p.name);
  const uniqueName = resolveUniqueProfileName(others, clean);
  return {
    ...store,
    profiles: store.profiles.map((p) =>
      p.id === profileId ? { ...p, name: uniqueName, updatedAt: nowIso } : p,
    ),
  };
}

export function deleteProfileFromStore(
  store: FlintProfilesStore,
  profileId: string,
): FlintProfilesStore {
  if (store.profiles.length <= 1) return store;
  const remaining = store.profiles.filter((p) => p.id !== profileId);
  if (remaining.length === store.profiles.length) return store;
  const nextActiveId =
    store.activeProfileId === profileId ? remaining[0].id : store.activeProfileId;
  return {
    ...store,
    activeProfileId: nextActiveId,
    profiles: remaining,
  };
}

export function switchActiveProfileInStore(
  store: FlintProfilesStore,
  currentLiveData: FlintProfileData,
  nextProfileId: string,
  nowIso = new Date().toISOString(),
): { store: FlintProfilesStore; target: FlintProfile } {
  const savedStore = upsertProfileSnapshot(store, store.activeProfileId, currentLiveData, nowIso);
  const target =
    savedStore.profiles.find((p) => p.id === nextProfileId) ?? getActiveProfile(savedStore);
  return {
    target,
    store: {
      ...savedStore,
      activeProfileId: target.id,
    },
  };
}

export function sanitizeProfileFilename(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'flint-profile'}.flint.json`;
}

export function serializeProfileForExport(
  profile: FlintProfile,
  nowIso = new Date().toISOString(),
): string {
  const payload: FlintExportedProfileFile = {
    format: 'flint-profile',
    version: 1,
    exportedAt: nowIso,
    profile: {
      name: profile.name,
      updatedAt: profile.updatedAt,
      data: profile.data,
    },
  };
  return JSON.stringify(payload, null, 2);
}

export function parseImportedProfileJson(rawJson: string): { name: string; data: FlintProfileData } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('Selected file is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Profile file must contain a JSON object.');
  }

  const obj = parsed as Record<string, unknown>;
  let rawProfile: Record<string, unknown> | null = null;

  if (obj.format === 'flint-profile' && obj.profile && typeof obj.profile === 'object') {
    rawProfile = obj.profile as Record<string, unknown>;
  } else if (obj.data && typeof obj.data === 'object' && typeof obj.name === 'string') {
    rawProfile = obj;
  } else if (obj.skybox && typeof obj.skybox === 'object') {
    rawProfile = { name: typeof obj.name === 'string' ? obj.name : 'Imported Profile', data: obj };
  }

  if (!rawProfile || !rawProfile.data || typeof rawProfile.data !== 'object') {
    throw new Error('Missing Flint profile configuration data in JSON file.');
  }

  const rawData = rawProfile.data as Partial<FlintProfileData>;
  if (!rawData.skybox || typeof rawData.skybox !== 'object') {
    throw new Error('Imported profile is missing skybox settings.');
  }

  const fallback = createDefaultProfileData();
  const normalizedData: FlintProfileData = {
    skybox: normalizeSkyboxConfig(rawData.skybox),
    activeTextureId:
      typeof rawData.activeTextureId === 'string' && rawData.activeTextureId.trim()
        ? rawData.activeTextureId
        : fallback.activeTextureId,
    textureFilters:
      rawData.textureFilters && typeof rawData.textureFilters === 'object'
        ? { ...rawData.textureFilters }
        : {},
    uploadedTextures: Array.isArray(rawData.uploadedTextures)
      ? rawData.uploadedTextures.filter(
          (t): t is SerializedTextureItem =>
            Boolean(t) &&
            typeof t === 'object' &&
            typeof t.id === 'string' &&
            typeof t.rawPixelsBase64 === 'string' &&
            typeof t.width === 'number' &&
            typeof t.height === 'number',
        )
      : [],
    sounds: Array.isArray(rawData.sounds)
      ? rawData.sounds.filter(
          (s): s is SerializedSoundSlot =>
            Boolean(s) && typeof s === 'object' && typeof s.id === 'string',
        )
      : fallback.sounds,
    customSoundPresets: Array.isArray(rawData.customSoundPresets)
      ? rawData.customSoundPresets.filter(
          (p): p is SerializedCustomSoundPreset =>
            Boolean(p) &&
            typeof p === 'object' &&
            typeof p.id === 'string' &&
            typeof p.samplesBase64 === 'string',
        )
      : [],
    fflags:
      rawData.fflags && typeof rawData.fflags === 'object'
        ? { ...DEFAULT_ROBLOX_FFLAGS, ...rawData.fflags }
        : fallback.fflags,
    customFflags:
      rawData.customFflags && typeof rawData.customFflags === 'object'
        ? {
            enabled:
              Boolean(rawData.customFflags.enabled) && Boolean(rawData.customFflags.warningAccepted),
            warningAccepted: Boolean(rawData.customFflags.warningAccepted),
            flags:
              rawData.customFflags.flags && typeof rawData.customFflags.flags === 'object'
                ? { ...rawData.customFflags.flags }
                : {},
            disabledFlags:
              rawData.customFflags.disabledFlags &&
              typeof rawData.customFflags.disabledFlags === 'object'
                ? { ...rawData.customFflags.disabledFlags }
                : {},
          }
        : fallback.customFflags,
    backgroundService:
      rawData.backgroundService && typeof rawData.backgroundService === 'object'
        ? { ...DEFAULT_BACKGROUND_SERVICE, ...rawData.backgroundService }
        : fallback.backgroundService,
    fov: clampFov(typeof rawData.fov === 'number' ? rawData.fov : 90),
    hands: readHands(rawData),
    swapHands: Boolean(rawData.swapHands),
    handSkin: { ...rawData.handSkin },
    replacers: normalizeReplacers(rawData.replacers),
    font: typeof rawData.font?.id === 'string' ? rawData.font : { id: 'none' },
    rankIcons: rawData.rankIcons && typeof rawData.rankIcons === 'object' ? { ...rawData.rankIcons } : {},
  };

  const name =
    typeof rawProfile.name === 'string' && rawProfile.name.trim()
      ? rawProfile.name.trim()
      : 'Imported Profile';

  return { name, data: normalizedData };
}

export function importProfileIntoStore(
  store: FlintProfilesStore,
  rawJson: string,
  nowIso = new Date().toISOString(),
): { store: FlintProfilesStore; profile: FlintProfile } {
  const imported = parseImportedProfileJson(rawJson);
  return addProfileToStore(store, imported.name, imported.data, nowIso);
}

export function validateProfilesStore(raw: unknown): FlintProfilesStore | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<FlintProfilesStore>;
  if (!Array.isArray(obj.profiles) || obj.profiles.length === 0) return null;

  const validProfiles: FlintProfile[] = [];
  for (const item of obj.profiles) {
    if (!item || typeof item !== 'object') continue;
    try {
      const parsed = parseImportedProfileJson(
        JSON.stringify({ name: item.name || 'Profile', data: item.data }),
      );
      validProfiles.push({
        id: typeof item.id === 'string' && item.id.trim() ? item.id : generateProfileId(),
        name: parsed.name,
        updatedAt:
          typeof item.updatedAt === 'string' && item.updatedAt
            ? item.updatedAt
            : new Date().toISOString(),
        data: parsed.data,
      });
    } catch {
      // Skip corrupted profile entry rather than failing entire store
    }
  }

  if (validProfiles.length === 0) return null;
  const activeId = validProfiles.some((p) => p.id === obj.activeProfileId)
    ? (obj.activeProfileId as string)
    : validProfiles[0].id;

  return {
    version: 1,
    activeProfileId: activeId,
    profiles: validProfiles,
  };
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export function readProfilesStoreFromStorage(
  storage: StorageLike | null = typeof window !== 'undefined' ? window.localStorage : null,
): FlintProfilesStore | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(PROFILES_STORAGE_KEY);
    if (!raw) return null;
    return validateProfilesStore(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeProfilesStoreToStorage(
  store: FlintProfilesStore,
  storage: StorageLike | null = typeof window !== 'undefined' ? window.localStorage : null,
): { ok: boolean; error?: string } {
  if (!storage) return { ok: false, error: 'Local storage unavailable.' };
  try {
    storage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(store));
    return { ok: true };
  } catch (err) {
    (storage as Partial<Storage>).removeItem?.(PROFILES_STORAGE_KEY);
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Storage quota exceeded while saving profile.',
    };
  }
}
