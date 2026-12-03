import type { SkyShaderId, SkyboxConfig } from '../types/studio';

const DEFAULT_SKY_ASSET_IDS = [
  '159454299',
  '159454296',
  '159454293',
  '159454286',
  '159454300',
  '159454288',
];

export const ANIMATED_SKY_PRESETS: SkyboxConfig[] = [
  {
    id: 'sky-none',
    name: 'NONE',
    enabled: false,
    source: 'none',
    shaderId: 'none',
    description: 'Vanilla Roblox skybox left untouched with no shader override active.',
    animated: false,
    animationSpeed: 1.0,
    fps: 24,
    rotationSpeed: 0,
    brightness: 1.0,
    horizonTint: '#162033',
    palette: ['#090d16', '#162033', '#3b82f6'],
    targetAssetIds: [...DEFAULT_SKY_ASSET_IDS],
    customFaces: {},
    customFrames: [],
  },
  {
    id: 'sky-daylight',
    name: 'Alpine Daylight',
    enabled: true,
    source: 'shader',
    shaderId: 'daylight',
    description: 'Realistic crisp azure afternoon sky with warm Mie sun scattering and sunlit drifting cumulus clouds.',
    animated: true,
    animationSpeed: 1.0,
    fps: 24,
    rotationSpeed: 0,
    brightness: 1.0,
    horizonTint: '#b1d8f7',
    palette: ['#1d58c8', '#4990e9', '#f6f8fc'],
    targetAssetIds: [...DEFAULT_SKY_ASSET_IDS],
    customFaces: {},
    customFrames: [],
  },
  {
    id: 'sky-aurora',
    name: 'Aurora',
    enabled: true,
    source: 'shader',
    shaderId: 'aurora',
    recommended: true,
    description: 'Four layered luminous polar curtains blending emerald mint, aqua, and violet beneath crisp arctic stars.',
    animated: true,
    animationSpeed: 1.0,
    fps: 24,
    rotationSpeed: 0,
    brightness: 1.0,
    horizonTint: '#081b29',
    palette: ['#030816', '#14ffa3', '#9d4edd'],
    targetAssetIds: [...DEFAULT_SKY_ASSET_IDS],
    customFaces: {},
    customFrames: [],
  },
  {
    id: 'sky-eclipse',
    name: 'Solar Eclipse',
    enabled: true,
    source: 'shader',
    shaderId: 'eclipse',
    description: 'Velvet dusk twilight sky framed by an obsidian solar eclipse with a glowing amber-gold corona.',
    animated: true,
    animationSpeed: 1.0,
    fps: 24,
    rotationSpeed: 0,
    brightness: 1.0,
    horizonTint: '#421d15',
    palette: ['#05040d', '#3a1b28', '#ffad47'],
    targetAssetIds: [...DEFAULT_SKY_ASSET_IDS],
    customFaces: {},
    customFrames: [],
  },
  {
    id: 'sky-nebula',
    name: 'Celestial Nebula',
    enabled: true,
    source: 'shader',
    shaderId: 'nebula',
    description: 'Sweeping cosmic dust band in deep sapphire, amethyst, and rose-gold over dense star clusters.',
    animated: true,
    animationSpeed: 1.0,
    fps: 24,
    rotationSpeed: 0,
    brightness: 1.05,
    horizonTint: '#0a1430',
    palette: ['#030512', '#2f2975', '#f26ba8'],
    targetAssetIds: [...DEFAULT_SKY_ASSET_IDS],
    customFaces: {},
    customFrames: [],
  },
  {
    id: 'sky-dusk',
    name: 'Alpine Dusk',
    enabled: true,
    source: 'shader',
    shaderId: 'dusk',
    description: 'Clean high-clarity twilight gradient from deep cobalt zenith to soft violet-peach horizon glow.',
    animated: true,
    animationSpeed: 1.0,
    fps: 24,
    rotationSpeed: 0,
    brightness: 1.0,
    horizonTint: '#d47c59',
    palette: ['#0b1638', '#5e4578', '#e88b5a'],
    targetAssetIds: [...DEFAULT_SKY_ASSET_IDS],
    customFaces: {},
    customFrames: [],
  },
  {
    id: 'sky-crimson',
    name: 'Crimson Void',
    enabled: true,
    source: 'shader',
    shaderId: 'crimson',
    description: 'Minimalist dark obsidian arena sky with subtle crimson horizon haze and crisp distant stars.',
    animated: true,
    animationSpeed: 1.0,
    fps: 24,
    rotationSpeed: 0,
    brightness: 1.0,
    horizonTint: '#3d0912',
    palette: ['#070307', '#380912', '#e11d48'],
    targetAssetIds: [...DEFAULT_SKY_ASSET_IDS],
    customFaces: {},
    customFrames: [],
  },
];

/**
 * Roblox `FogColor_GlobalForceFieldTime` (`G[19].w`) completes one 0 -> 1 wrap roughly
 * every 1.45s. Both the in-app Three.js dome and compiled D3D11 HLSL shaders share this cadence.
 */
export const SKY_SHADER_CYCLE_SECONDS = 1.45;

/**
 * Normalized 0..1 forward animation clock shared 1:1 between Three.js preview and D3D11 HLSL shaders.
 */
export function computeSkyMovementClock(
  elapsedSec: number,
  animated: boolean,
  cycleSeconds = SKY_SHADER_CYCLE_SECONDS,
  animationSpeed = 1.0,
): number {
  if (!animated) return 0;
  const speed = Math.max(0.1, Math.min(4.0, Number.isFinite(animationSpeed) ? animationSpeed : 1.0));
  const scaledElapsed = elapsedSec * speed;
  const period = Math.max(0.5, cycleSeconds);
  return ((scaledElapsed / period) % 1 + 1) % 1;
}

/**
 * Selects the current frame index for uploaded animated sky sequences / GIFs.
 */
export function computeCustomFrameIndex(
  elapsedSec: number,
  fps: number,
  frameCount: number,
  animated: boolean,
  animationSpeed = 1.0,
): number {
  if (frameCount <= 1 || !animated) return 0;
  const cycleSeconds = Math.max(1.2, frameCount / Math.max(1, fps));
  const clock = computeSkyMovementClock(elapsedSec, animated, cycleSeconds, animationSpeed);
  const idx = Math.floor(clock * (frameCount - 0.0001));
  return Math.max(0, Math.min(frameCount - 1, idx));
}

export const SKY_DOME_VERTEX_SHADER = `
varying vec3 vLocalDir;
void main() {
  vLocalDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const COMMON_GLSL = `
precision highp float;
varying vec3 vLocalDir;
uniform float uTime; // normalized 0..1 SkyClock
uniform float uBrightness;
uniform vec3 uHorizonTint;
uniform float uTintMix;
uniform float uRotAngle;
uniform vec2 uResolution;
uniform int uShaderMode;

#define TAU 6.2831853
#define PI 3.14159265

float hash3(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }

float noise3(vec3 p) {
  vec3 cell = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = mix(hash3(cell), hash3(cell + vec3(1.0, 0.0, 0.0)), f.x);
  float b = mix(hash3(cell + vec3(0.0, 1.0, 0.0)), hash3(cell + vec3(1.0, 1.0, 0.0)), f.x);
  float c = mix(hash3(cell + vec3(0.0, 0.0, 1.0)), hash3(cell + vec3(1.0, 0.0, 1.0)), f.x);
  float d = mix(hash3(cell + vec3(0.0, 1.0, 1.0)), hash3(cell + vec3(1.0, 1.0, 1.0)), f.x);
  return mix(mix(a, b, f.y), mix(c, d, f.y), f.z);
}

float fbm3(vec3 p) {
  float sum = 0.0;
  float w = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += w * noise3(p);
    p = p * 2.04 + 7.13;
    w *= 0.5;
  }
  return sum;
}
`;

const SHADER_BODIES = `
// 0: NONE / Default Vanilla Roblox clean daylight sky dome
vec3 renderDefaultDome(vec3 n) {
  float up = clamp(n.y, 0.0, 1.0);
  vec3 hor = vec3(0.73, 0.81, 0.92);
  vec3 mid = vec3(0.51, 0.66, 0.86);
  vec3 zen = vec3(0.32, 0.50, 0.77);
  vec3 col = mix(hor, mid, smoothstep(0.0, 0.28, up));
  col = mix(col, zen, smoothstep(0.24, 0.85, up));
  if (n.y < 0.0) {
    col = mix(hor * 0.92, vec3(0.45, 0.53, 0.64), smoothstep(0.0, 0.45, clamp(-n.y, 0.0, 1.0)));
  }
  return col;
}

// 1: Aurora (matches aurora_effect.hlsl 1:1)
vec3 renderAurora(vec3 n, float clock) {
  float phase = clock * TAU;
  float SPEED = 0.58;
  float TOP = 64.0;
  vec3 swing = vec3(sin(phase), cos(phase + 0.9), sin(phase * 2.0 + 0.4)) * SPEED;

  float phi = atan(n.z, n.x);
  float u = phi / TAU;
  float e = asin(clamp(n.y, -1.0, 1.0)) / radians(TOP);

  float up = clamp(n.y, 0.0, 1.0);
  vec3 zenith = vec3(0.006, 0.012, 0.036);
  vec3 midSky = vec3(0.014, 0.035, 0.088);
  vec3 horizonCol = vec3(0.025, 0.085, 0.145);
  vec3 night = mix(horizonCol, midSky, smoothstep(0.0, 0.26, up));
  night = mix(night, zenith, smoothstep(0.20, 0.92, up));

  if (n.y < 0.0) {
    float below = clamp(-n.y, 0.0, 1.0);
    night = mix(horizonCol * 0.72, vec3(0.008, 0.015, 0.032), smoothstep(0.0, 0.45, below));
  }

  vec4 SHAPE[4];
  SHAPE[0] = vec4(0.11, 0.055, 0.14, 1.05);
  SHAPE[1] = vec4(0.20, 0.075, 0.19, 0.85);
  SHAPE[2] = vec4(0.31, 0.065, 0.24, 0.65);
  SHAPE[3] = vec4(0.42, 0.048, 0.28, 0.42);

  vec4 PHASE_A[4];
  PHASE_A[0] = vec4(0.7, 2.9, 5.1, 1.3);
  PHASE_A[1] = vec4(3.8, 0.4, 2.2, 4.6);
  PHASE_A[2] = vec4(5.6, 1.9, 3.3, 0.2);
  PHASE_A[3] = vec4(1.4, 4.3, 0.9, 3.7);

  vec4 PHASE_B[4];
  PHASE_B[0] = vec4(4.1, 0.9, 2.7, 5.8);
  PHASE_B[1] = vec4(1.5, 3.6, 5.0, 0.6);
  PHASE_B[2] = vec4(2.4, 4.9, 0.3, 3.1);
  PHASE_B[3] = vec4(5.1, 1.2, 4.4, 2.0);

  vec3 light = vec3(0.0);
  for (int k = 0; k < 4; k++) {
    vec4 shape = SHAPE[k];
    vec4 a = PHASE_A[k];
    vec4 b = PHASE_B[k];
    float way = (k == 1 || k == 3) ? -1.0 : 1.0;

    float foot = shape.x + shape.y * (
      sin(TAU * u + a.x + way * 0.32 * swing.x)
      + 0.55 * sin(TAU * 2.0 * u + a.y - way * 0.65 * swing.y)
      + 0.28 * sin(TAU * 5.0 * u + a.z + way * 0.95 * swing.z)
    );

    float above = e - foot;
    float body = exp(-max(above, 0.0) / shape.z) * clamp((above + 0.008) / 0.014, 0.0, 1.0);

    float rays = 0.34 * sin(TAU * 8.0 * u + a.w + way * 0.45 * swing.y)
      + 0.24 * sin(TAU * 15.0 * u + b.x - way * 0.65 * swing.x)
      + 0.20 * sin(TAU * 26.0 * u + b.y + way * 0.85 * swing.z)
      + 0.14 * sin(TAU * 43.0 * u + b.z - way * 1.05 * swing.y)
      + 0.08 * sin(TAU * 68.0 * u + b.w + way * 1.25 * swing.x);

    float shimmer = 0.52 + 0.48 * sin(TAU * 3.0 * u + b.x * 1.4 + way * 0.50 * swing.x);
    float rise = clamp(above / (shape.z * 2.35), 0.0, 1.0);

    vec3 lowEdge = vec3(0.10, 1.00, 0.58);
    vec3 midAqua = vec3(0.14, 0.82, 0.94);
    vec3 topViolet = vec3(0.68, 0.24, 0.96);
    vec3 ribbonCol = mix(lowEdge, midAqua, smoothstep(0.0, 0.42, rise));
    ribbonCol = mix(ribbonCol, topViolet, smoothstep(0.38, 0.95, rise));

    float coreBoost = 1.0 + 0.65 * exp(-max(above, 0.0) / 0.025);
    light += body * (0.58 + 0.42 * rays) * shimmer * coreBoost * shape.w * ribbonCol;
  }

  light *= clamp((1.05 - e) / 0.16, 0.0, 1.0) * smoothstep(-0.02, 0.05, n.y);
  light = 1.0 - exp(-light * 1.48);

  if (n.y < 0.02) {
    float reflMask = exp(-max(-n.y, 0.0) * 7.0);
    night += vec3(0.04, 0.24, 0.20) * reflMask * 0.45;
  }

  vec3 grid = n * 165.0;
  vec3 box = floor(grid);
  vec3 centre = box + 0.5 + (vec3(hash3(box), hash3(box + 7.1), hash3(box + 13.7)) - 0.5) * 0.58;
  float size = hash3(box + 3.3);
  float star = step(0.945, hash3(box + 21.3)) * (1.0 - smoothstep(0.0, 0.13 + 0.12 * size, length(grid - centre)));
  float twinkle = 0.78 + 0.22 * cos(size * TAU + phase);
  float dimmed = 1.0 - 0.68 * max(light.x, max(light.y, light.z));
  vec3 starTint = mix(vec3(0.75, 0.88, 1.0), vec3(1.0, 0.95, 0.85), hash3(box + 31.1));
  night += star * (0.35 + 0.75 * size * size) * twinkle * dimmed * smoothstep(0.01, 0.16, n.y) * 0.85 * starTint;

  return night + light;
}

// 2: Solar Eclipse (matches eclipse_effect.hlsl 1:1)
vec3 renderEclipse(vec3 n, float clock) {
  float phase = clock * TAU;
  float up = clamp(n.y, 0.0, 1.0);

  vec3 zenith = vec3(0.015, 0.014, 0.036);
  vec3 midSky = vec3(0.068, 0.036, 0.088);
  vec3 horSky = vec3(0.260, 0.115, 0.085);
  vec3 col = mix(horSky, midSky, smoothstep(0.0, 0.25, up));
  col = mix(col, zenith, smoothstep(0.18, 0.85, up));
  if (n.y < 0.0) {
    col = mix(horSky * 0.65, vec3(0.015, 0.010, 0.022), smoothstep(0.0, 0.45, clamp(-n.y, 0.0, 1.0)));
  }

  vec3 sunDir = normalize(vec3(0.62, 0.34, -0.70));
  float cosAng = clamp(dot(n, sunDir), -1.0, 1.0);
  float ang = acos(cosAng);
  float radius = 0.085;
  float moonDisc = 1.0 - smoothstep(radius - 0.003, radius + 0.002, ang);
  float rim = exp(-abs(ang - radius) / 0.011);

  vec3 around = normalize(cross(sunDir, vec3(0.0, 1.0, 0.0)));
  vec3 upSun = cross(around, sunDir);
  float sunPhi = atan(dot(n, upSun), dot(n, around));
  float streamer = 0.68 + 0.32 * sin(sunPhi * 5.0 + phase) + 0.18 * cos(sunPhi * 11.0 - phase * 2.0);
  float corona = exp(-max(ang - radius, 0.0) / 0.055) * streamer;
  float wideHalo = exp(-max(ang - radius, 0.0) / 0.24) * 0.32;

  col += vec3(1.0, 0.68, 0.28) * (rim * 1.45 + corona * 0.72);
  col += vec3(0.85, 0.32, 0.18) * wideHalo;
  col = mix(col, vec3(0.012, 0.010, 0.020), moonDisc);

  float cloudBand = smoothstep(-0.04, 0.14, n.y) * (1.0 - smoothstep(0.32, 0.75, n.y));
  float drift = 0.12 * sin(phase);
  float cloud = smoothstep(0.46, 0.76, fbm3(n * 3.8 + vec3(drift, 0.0, -drift * 0.7)));
  vec3 cloudCol = mix(vec3(0.08, 0.045, 0.095), vec3(0.75, 0.34, 0.20), pow(clamp(cosAng * 0.5 + 0.5, 0.0, 1.0), 3.0));
  col = mix(col, cloudCol, cloud * cloudBand * 0.55);

  vec3 grid = n * 155.0;
  vec3 box = floor(grid);
  vec3 centre = box + 0.5 + (vec3(hash3(box), hash3(box + 7.1), hash3(box + 13.7)) - 0.5) * 0.55;
  float size = hash3(box + 3.3);
  float star = step(0.955, hash3(box + 21.3)) * (1.0 - smoothstep(0.0, 0.14 + 0.10 * size, length(grid - centre)));
  float twinkle = 0.80 + 0.20 * cos(size * TAU + phase);
  col += star * twinkle * smoothstep(0.10, 0.50, up) * (1.0 - moonDisc) * (1.0 - cloud * 0.7) * vec3(0.95, 0.90, 0.88);
  return col;
}

// 3: Celestial Nebula (matches nebula_effect.hlsl 1:1)
vec3 renderNebula(vec3 n, float clock) {
  float phase = clock * TAU;
  float up = clamp(n.y, 0.0, 1.0);
  vec3 col = mix(vec3(0.018, 0.025, 0.068), vec3(0.005, 0.007, 0.022), smoothstep(0.0, 0.70, up));
  if (n.y < 0.0) {
    col = mix(vec3(0.018, 0.025, 0.068), vec3(0.006, 0.008, 0.020), smoothstep(0.0, 0.55, clamp(-n.y, 0.0, 1.0)));
  }

  vec3 pole = normalize(vec3(0.36, 0.54, 0.76));
  float lat = asin(clamp(dot(n, pole), -1.0, 1.0));
  float ribbon = exp(-(lat * lat) / (0.28 * 0.28));

  vec3 drift = vec3(0.18 * sin(phase), 0.10 * cos(phase), -0.14 * sin(phase));
  float gasA = fbm3(n * 3.2 + drift);
  float gasB = fbm3(n * 6.5 - drift * 0.6 + gasA * 1.1);
  float core = clamp((gasA * 0.8 + gasB * 0.6) - 0.32, 0.0, 1.0) * ribbon;

  vec3 sapphire = vec3(0.12, 0.38, 0.92);
  vec3 amethyst = vec3(0.55, 0.20, 0.88);
  vec3 roseCore = vec3(0.95, 0.42, 0.68);
  vec3 nebCol = mix(sapphire, amethyst, smoothstep(0.25, 0.72, gasA));
  nebCol = mix(nebCol, roseCore, smoothstep(0.55, 0.92, gasB));

  float dust = smoothstep(0.46, 0.72, gasB) * exp(-(lat * lat) / (0.09 * 0.09));
  col += nebCol * core * (1.25 - 0.65 * dust);

  vec3 g1 = n * 145.0;
  vec3 b1 = floor(g1);
  vec3 c1 = b1 + 0.5 + (vec3(hash3(b1), hash3(b1 + 5.1), hash3(b1 + 9.7)) - 0.5) * 0.55;
  float s1 = hash3(b1 + 2.3);
  float star1 = step(0.935 - ribbon * 0.04, hash3(b1 + 19.3)) * (1.0 - smoothstep(0.0, 0.14 + 0.10 * s1, length(g1 - c1)));
  float tw1 = 0.78 + 0.22 * cos(s1 * TAU + phase);
  vec3 sCol = mix(vec3(0.70, 0.85, 1.0), vec3(1.0, 0.86, 0.94), hash3(b1 + 41.0));
  col += star1 * (0.35 + 0.75 * s1 * s1) * tw1 * sCol;
  return col;
}

// 4: Alpine Dusk (matches dusk_effect.hlsl 1:1)
vec3 renderDusk(vec3 n, float clock) {
  float phase = clock * TAU;
  float up = clamp(n.y, 0.0, 1.0);
  vec3 zenith = vec3(0.045, 0.088, 0.220);
  vec3 midSky = vec3(0.185, 0.195, 0.380);
  vec3 roseBand = vec3(0.560, 0.320, 0.440);
  vec3 warmHorizon = vec3(0.860, 0.520, 0.360);

  vec3 col = mix(warmHorizon, roseBand, smoothstep(0.0, 0.14, up));
  col = mix(col, midSky, smoothstep(0.12, 0.40, up));
  col = mix(col, zenith, smoothstep(0.36, 0.92, up));

  if (n.y < 0.0) {
    col = mix(warmHorizon * 0.70, vec3(0.06, 0.075, 0.13), smoothstep(0.0, 0.35, clamp(-n.y, 0.0, 1.0)));
  }

  vec3 drift = vec3(0.22 * sin(phase), 0.0, 0.12 * cos(phase));
  float cloudMask = smoothstep(0.04, 0.24, up) * (1.0 - smoothstep(0.45, 0.85, up));
  float cirrus = smoothstep(0.48, 0.78, fbm3(vec3(n.x * 4.5, n.y * 10.0, n.z * 4.5) + drift));
  vec3 cirrusLit = mix(vec3(0.75, 0.52, 0.66), vec3(1.0, 0.78, 0.62), 1.0 - smoothstep(0.0, 0.35, up));
  col = mix(col, cirrusLit, cirrus * cloudMask * 0.48);

  vec3 grid = n * 150.0;
  vec3 box = floor(grid);
  vec3 centre = box + 0.5;
  float star = step(0.968, hash3(box + 21.3)) * (1.0 - smoothstep(0.0, 0.15, length(grid - centre)));
  col += star * 0.45 * smoothstep(0.35, 0.78, up) * vec3(0.92, 0.95, 1.0);
  return col;
}

// 5: Crimson Void (matches crimson_effect.hlsl 1:1)
vec3 renderCrimson(vec3 n, float clock) {
  float phase = clock * TAU;
  float up = clamp(n.y, 0.0, 1.0);
  vec3 zenith = vec3(0.012, 0.006, 0.014);
  vec3 midSky = vec3(0.055, 0.012, 0.025);
  vec3 horizonCol = vec3(0.220, 0.035, 0.052);
  vec3 col = mix(horizonCol, midSky, smoothstep(0.0, 0.24, up));
  col = mix(col, zenith, smoothstep(0.18, 0.80, up));

  if (n.y < 0.0) {
    col = mix(horizonCol * 0.65, vec3(0.012, 0.006, 0.010), smoothstep(0.0, 0.40, clamp(-n.y, 0.0, 1.0)));
  }

  float phi = atan(n.z, n.x);
  float pulse = 0.78 + 0.22 * sin(phi * 2.0 + phase);
  float mist = noise3(n * 4.5 + vec3(0.15 * sin(phase), 0.05 * cos(phase), 0.0));
  float horizonGlow = exp(-abs(n.y) * 5.2) * (0.65 + 0.35 * mist) * pulse;
  col += vec3(0.68, 0.11, 0.14) * horizonGlow * 0.65;

  vec3 grid = n * 160.0;
  vec3 box = floor(grid);
  vec3 centre = box + 0.5 + (vec3(hash3(box), hash3(box + 7.1), hash3(box + 13.7)) - 0.5) * 0.52;
  float size = hash3(box + 3.3);
  float star = step(0.955, hash3(box + 21.3)) * (1.0 - smoothstep(0.0, 0.13 + 0.10 * size, length(grid - centre)));
  float twinkle = 0.80 + 0.20 * cos(size * TAU + phase);
  col += star * twinkle * smoothstep(0.05, 0.35, up) * vec3(1.0, 0.84, 0.86);
  return col;
}

// 6: Alpine Daylight (matches daylight_effect.hlsl 1:1)
vec3 renderDaylight(vec3 n, float clock) {
  float phase = clock * TAU;
  float up = clamp(n.y, 0.0, 1.0);

  vec3 zenith = vec3(0.115, 0.345, 0.785);
  vec3 midSky = vec3(0.285, 0.565, 0.915);
  vec3 horizonSky = vec3(0.695, 0.845, 0.965);

  vec3 col = mix(horizonSky, midSky, smoothstep(0.0, 0.28, up));
  col = mix(col, zenith, smoothstep(0.24, 0.92, up));

  if (n.y < 0.0) {
    float below = clamp(-n.y, 0.0, 1.0);
    col = mix(horizonSky * 0.88, vec3(0.24, 0.34, 0.46), smoothstep(0.0, 0.45, below));
  }

  vec3 sunDir = normalize(vec3(0.54, 0.58, -0.61));
  float cosSun = clamp(dot(n, sunDir), 0.0, 1.0);
  float sunDisc = smoothstep(0.9986, 0.9995, cosSun);
  float sunGlow = pow(cosSun, 12.0) * 0.26 + pow(cosSun, 128.0) * 0.45;
  col += vec3(1.0, 0.94, 0.82) * sunGlow;
  col = mix(col, vec3(1.0, 0.99, 0.95), sunDisc);

  vec3 drift = vec3(0.26 * sin(phase), 0.03 * cos(phase), -0.18 * sin(phase));
  vec3 cloudCoord = vec3(n.x * 3.4, n.y * 6.8, n.z * 3.4) + drift;
  float baseCloud = fbm3(cloudCoord);
  float detailCloud = fbm3(cloudCoord * 2.1 - drift * 0.5);
  float puff = smoothstep(0.47, 0.77, baseCloud * 0.74 + detailCloud * 0.28);
  float cloudBand = smoothstep(0.015, 0.16, up) * (1.0 - smoothstep(0.58, 0.95, up));

  float sunLit = smoothstep(0.32, 0.78, baseCloud + cosSun * 0.22);
  vec3 cloudShadow = vec3(0.68, 0.77, 0.88);
  vec3 cloudBright = vec3(0.99, 0.985, 0.97) + vec3(0.06, 0.04, 0.0) * pow(cosSun, 6.0);
  vec3 cloudCol = mix(cloudShadow, cloudBright, sunLit);

  col = mix(col, cloudCol, puff * cloudBand * 0.86);

  float horizonMist = exp(-abs(n.y) * 14.0) * 0.12;
  col = mix(col, vec3(0.82, 0.90, 0.97), horizonMist);

  return col;
}
`;

export const SKY_DOME_FRAGMENT_SHADER = `
${COMMON_GLSL}
${SHADER_BODIES}

void main() {
  float c = cos(uRotAngle);
  float s = sin(uRotAngle);
  vec3 dir = normalize(vLocalDir);
  vec3 n = normalize(vec3(dir.x * c - dir.z * s, dir.y, dir.x * s + dir.z * c));

  vec3 col;
  if (uShaderMode == 0) col = renderDefaultDome(n);
  else if (uShaderMode == 1) col = renderAurora(n, uTime);
  else if (uShaderMode == 2) col = renderEclipse(n, uTime);
  else if (uShaderMode == 3) col = renderNebula(n, uTime);
  else if (uShaderMode == 4) col = renderDusk(n, uTime);
  else if (uShaderMode == 5) col = renderCrimson(n, uTime);
  else col = renderDaylight(n, uTime);

  if (uShaderMode != 0) {
    float horizonBand = exp(-abs(n.y) * 5.5);
    col = mix(col, uHorizonTint, horizonBand * uTintMix);
    col = clamp(col * uBrightness, 0.0, 1.0);
  }
  gl_FragColor = vec4(col, 1.0);
}
`;

/**
 * Matches HLSL `gif_effect.hlsl` projection (`atan2(n.z, n.x)` / `asin(n.y)`),
 * `pixel.hlsl` brightness scaling, and `HORIZON_TINT` mix 1:1 for accurate preview.
 */
export const CUSTOM_SKY_FRAGMENT_SHADER = `
precision highp float;
varying vec3 vLocalDir;
uniform sampler2D uMap;
uniform float uBrightness;
uniform vec3 uHorizonTint;
uniform float uTintMix;
uniform float uRotAngle;

#define TAU 6.2831853
#define PI 3.14159265

void main() {
  float c = cos(uRotAngle);
  float s = sin(uRotAngle);
  vec3 dir = normalize(vLocalDir);
  vec3 n = normalize(vec3(dir.x * c - dir.z * s, dir.y, dir.x * s + dir.z * c));

  float u = (atan(n.z, n.x) / TAU) + 0.5;
  float v = 0.5 + (asin(clamp(n.y, -1.0, 1.0)) / PI);
  vec3 col = texture2D(uMap, vec2(u, v)).rgb;

  float horizonBand = exp(-abs(n.y) * 5.5);
  col = mix(col, uHorizonTint, horizonBand * uTintMix);
  col = clamp(col * uBrightness, 0.0, 1.0);
  gl_FragColor = vec4(col, 1.0);
}
`;

export function shaderIdToUniformMode(shaderId: SkyShaderId): number {
  switch (shaderId) {
    case 'none':
      return 0;
    case 'aurora':
      return 1;
    case 'eclipse':
      return 2;
    case 'nebula':
      return 3;
    case 'dusk':
      return 4;
    case 'crimson':
      return 5;
    case 'daylight':
      return 6;
    default:
      return 0;
  }
}

export function bakeFallbackSkyFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  sky: SkyboxConfig,
  phase: number,
) {
  const [deep, mid, accent] = sky.palette;
  const g = ctx.createLinearGradient(0, 0, 0, height);
  g.addColorStop(0, deep);
  g.addColorStop(0.55, mid);
  g.addColorStop(0.75, sky.horizonTint || mid);
  g.addColorStop(1, deep);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = `${accent}44`;
  const waveY = height * 0.42 + Math.sin(phase) * height * 0.04;
  ctx.fillRect(0, waveY, width, height * 0.08);
}
