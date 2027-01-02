import type {
  HandsChoice,
  HandSkin,
  ReplacerProfile,
  ArenaTextureItem,
  BackgroundServiceSettings,
  CustomFflagsConfig,
  FontChoice,
  RankChoice,
  SkyboxConfig,
  SoundSlotConfig,
} from '../types/studio';
import type { ApplyClientPayload } from './desktopBridge';
import { encodeMp3Bytes } from './mp3Encoder';
import { decodedFile, isEdited } from './fileSounds';
import { replacerRules } from './replacers';
import { buildExtras, DEFAULT_FONT } from './extras';
import { buildRivalsManifest } from './clientProfile';
import { bakeAnimatedShaderFrames, bakeSkyCubemapFaces } from './skyCubemapBaker';
import { rgbaToPngDataUrl, uint8ArrayToBase64 } from './canvasHelpers';
import {  processSamples, synthesizePresetSamples } from './wavEncoder';

export interface DeployPayloadInput {
  skybox: SkyboxConfig;
  activeTexture: ArenaTextureItem;
  sounds: SoundSlotConfig[];
  fflags: Record<string, string | number | boolean>;
  customFflags: CustomFflagsConfig;
  backgroundService: BackgroundServiceSettings;
  hands?: HandsChoice;
  swapHands?: boolean;
  handSkin?: HandSkin;
  replacers?: ReplacerProfile[];
  font?: FontChoice;
  rankIcons?: Record<string, RankChoice>;
}

export function generateSkyboxPngFrames(
  skybox: SkyboxConfig,
): Array<{ filename: string; dataBase64: string }> {
  const skyActive = skybox.enabled && skybox.source !== 'none' && skybox.shaderId !== 'none';
  if (!skyActive) return [];

  const cubemapFaces = bakeSkyCubemapFaces(skybox);

  if (skybox.customFrames.length > 0) {
    const frames = skybox.customFrames.map((dataUrl, i) => ({
      filename: `frame_${String(i).padStart(2, '0')}.png`,
      dataBase64: dataUrl,
    }));
    return [...cubemapFaces, ...frames];
  }

  if (skybox.animated) {
    const count = Math.min(8, Math.max(4, Math.round(skybox.fps / 3)));
    const frames = bakeAnimatedShaderFrames(skybox, count);
    return [...cubemapFaces, ...frames];
  }

  return cubemapFaces;
}

function fileAudio(s: SoundSlotConfig) {
  const audio = decodedFile(s.filePath ?? '');
  if (!audio) throw new Error(`${s.label}: the sound file is not loaded yet.`);
  return audio;
}

export function buildDeployPayload(input: DeployPayloadInput): ApplyClientPayload {
  const {
    skybox,
    activeTexture,
    sounds,
    fflags,
    customFflags,
    backgroundService,
    hands = 'default',
    swapHands = false,
    handSkin = {},
    replacers = [],
    font = DEFAULT_FONT,
    rankIcons = {},
  } = input;
  const texActive = activeTexture.enabled && activeTexture.id !== 'none';

  const skyboxFramesBase64 = generateSkyboxPngFrames(skybox);
  const animatedCount = skyboxFramesBase64.filter((f) => f.filename.startsWith('frame_')).length;
  const manifest = buildRivalsManifest({
    skybox,
    skyboxFrameCount: Math.max(1, animatedCount),
    activeTexture,
    sounds,
    fflags,
    backgroundService,
    hands,
  });

  const extras = buildExtras(font, rankIcons, hands, swapHands, handSkin);
  manifest.rules.push(...extras.rules, ...replacerRules(replacers));

  const arenaTextureBase64 = texActive
    ? rgbaToPngDataUrl(activeTexture.rawPixels, activeTexture.width, activeTexture.height)
    : '';

  const soundsBase64 = sounds
    .filter((s) => s.enabled && s.presetId !== 'none' && s.presetId !== 'silent' && s.presetId !== 'asset' && (s.presetId !== 'file' || isEdited(s)))
    .map((s) => {
      const file = s.presetId === 'file' ? fileAudio(s) : null;
      const rate = file?.sampleRate ?? s.sampleRate;
      const raw = file?.samples ?? s.customSamples ?? synthesizePresetSamples(s.presetId, s.sampleRate);
      const proc = processSamples(raw, s.pitch, s.gain, s.trimStart, s.trimEnd);
      const mp3 = encodeMp3Bytes(proc, rate);
      return {
        filename: `${s.id}.mp3`,
        dataBase64: uint8ArrayToBase64(mp3),
      };
    });

  return {
    manifest,
    fflags,
    customFflags,
    skyboxFramesBase64,
    arenaTextureBase64,
    soundsBase64,
    extraFiles: extras.files,
    clearCache: backgroundService.autoClearCache,
    patchPlatformContent: backgroundService.syncPlatformContent,
  };
}
