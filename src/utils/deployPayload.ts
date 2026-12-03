import type {
  ArenaTextureItem,
  BackgroundServiceSettings,
  CustomFflagsConfig,
  SkyboxConfig,
  SoundSlotConfig,
} from '../types/studio';
import type { ApplyClientPayload } from './desktopBridge';
import { buildRivalsManifest } from './clientProfile';
import { bakeAnimatedShaderFrames, bakeSkyCubemapFaces } from './skyCubemapBaker';
import { rgbaToPngDataUrl, uint8ArrayToBase64 } from './canvasHelpers';
import { encodeWavBytes, processSamples, synthesizePresetSamples } from './wavEncoder';

export interface DeployPayloadInput {
  skybox: SkyboxConfig;
  activeTexture: ArenaTextureItem;
  sounds: SoundSlotConfig[];
  fflags: Record<string, string | number | boolean>;
  customFflags: CustomFflagsConfig;
  backgroundService: BackgroundServiceSettings;
  removeArms?: boolean;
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

export function buildDeployPayload(input: DeployPayloadInput): ApplyClientPayload {
  const {
    skybox,
    activeTexture,
    sounds,
    fflags,
    customFflags,
    backgroundService,
    removeArms = false,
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
    removeArms,
  });

  const arenaTextureBase64 = texActive
    ? rgbaToPngDataUrl(activeTexture.rawPixels, activeTexture.width, activeTexture.height)
    : '';

  const soundsBase64 = sounds
    .filter((s) => s.enabled && s.presetId !== 'none' && s.presetId !== 'silent')
    .map((s) => {
      const raw = s.customSamples ?? synthesizePresetSamples(s.presetId, s.sampleRate);
      const proc = processSamples(raw, s.pitch, s.gain, s.trimStart, s.trimEnd);
      const wav = encodeWavBytes(proc, s.sampleRate);
      return {
        filename: `${s.id}.wav`,
        dataBase64: uint8ArrayToBase64(wav),
      };
    });

  return {
    manifest,
    fflags,
    customFflags,
    skyboxFramesBase64,
    arenaTextureBase64,
    soundsBase64,
    clearCache: backgroundService.autoClearCache,
    patchPlatformContent: backgroundService.syncPlatformContent,
  };
}
