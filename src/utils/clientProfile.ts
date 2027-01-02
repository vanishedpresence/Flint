import { isEdited } from './fileSounds';
import type {
  HandsChoice,
  ArenaTextureItem,
  BackgroundServiceSettings,
  ClientAssetRule,
  CustomFflagsConfig,
  RivalsProfileManifest,
  SkyboxConfig,
  SoundSlotConfig,
} from '../types/studio';

export const REMOVE_ARMS_ASSET_IDS = ['12307734932', '12307583853'];

export const DEFAULT_ROBLOX_FFLAGS: Record<string, string | number | boolean> = {
  DFIntTaskSchedulerTargetFps: 240,
  FFlagDebugGraphicsDisableDirect3D11: false,
  FFlagHandleAltEnterFullscreenManually: false,
  DFIntTextureQualityOverride: 3,
  FFlagRenderNoLowVRAMFallback: true,
};

export const DEFAULT_CUSTOM_FFLAGS_CONFIG: CustomFflagsConfig = {
  enabled: false,
  warningAccepted: false,
  flags: {},
  disabledFlags: {},
};

export const DEFAULT_BACKGROUND_SERVICE: BackgroundServiceSettings = {
  runInBackground: true,
  minimizeToTray: true,
  launchAtStartup: false,
  autoClearCache: true,
  syncPlatformContent: true,
};

export function buildRivalsManifest(params: {
  skybox: SkyboxConfig;
  skyboxFrameCount: number;
  activeTexture: ArenaTextureItem;
  sounds: SoundSlotConfig[];
  fflags?: Record<string, string | number | boolean>;
  backgroundService?: BackgroundServiceSettings;
  hands?: HandsChoice;
}): RivalsProfileManifest {
  const {
    skybox,
    skyboxFrameCount,
    activeTexture,
    sounds,
    fflags,
    backgroundService,
    hands = 'default',
  } = params;

  const skyActive = skybox.enabled && skybox.source !== 'none' && skybox.shaderId !== 'none';
  const usingShader = skyActive && skybox.source === 'shader' && skybox.shaderId !== 'custom';
  const skyFiles = usingShader
    ? [`src/skies/hlsl/${skybox.shaderId}_effect.hlsl`]
    : skybox.animated
      ? Array.from({ length: Math.max(1, skyboxFrameCount) }, (_, idx) => `assets/skybox/frame_${String(idx).padStart(2, '0')}.png`)
      : ['assets/skybox/sky_bk.png', 'assets/skybox/sky_dn.png', 'assets/skybox/sky_ft.png', 'assets/skybox/sky_lf.png', 'assets/skybox/sky_rt.png', 'assets/skybox/sky_up.png'];

  const textureActive = activeTexture.enabled && activeTexture.id !== 'none';

  const rules: ClientAssetRule[] = [
    ...(skyActive
      ? [
          {
            name: `Skybox: ${skybox.name}`,
            category: 'skybox' as const,
            replace_ids: skybox.targetAssetIds,
            mode: (usingShader ? 'hlsl_shader' : skybox.animated ? 'animated_cycle' : 'local') as ClientAssetRule['mode'],
            local_files: skyFiles,
            fps: skybox.animated ? skybox.fps : undefined,
            shader: usingShader ? skybox.shaderId : undefined,
            enabled: true,
          },
        ]
      : []),
    ...(textureActive
      ? [
          {
            name: `Arena Texture: ${activeTexture.name} (${activeTexture.width}×${activeTexture.height})`,
            category: 'texture' as const,
            replace_ids: activeTexture.targetAssetIds,
            mode: 'local' as const,
            local_files: ['assets/textures/arena_texture.png'],
            enabled: true,
          },
        ]
      : []),
    ...sounds
      .filter((s) => s.enabled && s.presetId !== 'none' && s.targetAssetIds.length > 0)
      .map((s): ClientAssetRule => ({
        name: `Sound: ${s.label}`,
        category: 'sound',
        replace_ids: s.targetAssetIds,
        mode: s.presetId === 'silent' ? 'strip' : s.presetId === 'asset' ? 'id' : 'local',
        with_id: s.presetId === 'asset' ? s.assetId : undefined,
        local_files:
          s.presetId === 'silent' || s.presetId === 'asset'
            ? []
            : [s.presetId === 'file' && s.filePath && !isEdited(s) ? s.filePath : `assets/sounds/${s.id}.mp3`],
        enabled: true,
      })),
    ...(hands === 'remove'
      ? [
          {
            name: 'Remove First-Person Arms',
            category: 'arms' as const,
            replace_ids: [...REMOVE_ARMS_ASSET_IDS],
            mode: 'strip_mesh' as const,
            local_files: [],
            enabled: true,
          },
        ]
      : []),
  ];

  return {
    version: '2.0.0',
    engine: 'flint-desktop',
    game: 'Roblox RIVALS',
    generatedAt: new Date().toISOString(),
    backgroundService: { ...(backgroundService ?? DEFAULT_BACKGROUND_SERVICE) },
    animatedShaderSky: {
      enabled: skyActive ? skybox.animated : false,
      shaderId: skyActive ? skybox.shaderId : 'none',
      animationSpeed: skybox.animationSpeed ?? 1.0,
      fps: skybox.fps,
      rotationSpeed: skybox.rotationSpeed,
      brightness: skybox.brightness,
      horizonTint: skybox.horizonTint,
      frameCount: skyActive && skybox.animated ? Math.max(1, skyboxFrameCount) : 1,
      targetIds: skybox.targetAssetIds,
    },
    rules,
    fflags: { ...(fflags ?? DEFAULT_ROBLOX_FFLAGS) },
  };
}
