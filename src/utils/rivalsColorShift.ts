import type { ArenaTextureItem } from '../types/studio';

export const TEXTURE_SIZE = 64;
export const RIVALS_BASE_HEX = '#a1a5b5';
export const RIVALS_PATTERN_HEX = '#787b8f';

export const RIVALS_BASE_RGB = { r: 161, g: 165, b: 181 } as const;
export const RIVALS_PATTERN_RGB = { r: 120, g: 123, b: 143 } as const;

export const MIN_FOV = 70;
export const MAX_FOV = 120;

export function clampFov(fov: number): number {
  if (!Number.isFinite(fov)) return 90;
  return Math.min(MAX_FOV, Math.max(MIN_FOV, Math.round(fov)));
}

/**
 * Simulates Roblox RIVALS' automatic arena material color shift at any resolution:
 * - Transparent pixels (alpha = 0) render as #a1a5b5 (161, 165, 181)
 * - White pattern pixels (white, alpha = 255) render as #787b8f (120, 123, 143)
 * - Semi-transparent or shaded pixels interpolate proportionally.
 */
export function applyRivalsColorShift(rawRgba: Uint8ClampedArray): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rawRgba.length);
  for (let i = 0; i < rawRgba.length; i += 4) {
    const r = rawRgba[i];
    const g = rawRgba[i + 1];
    const b = rawRgba[i + 2];
    const a = rawRgba[i + 3] / 255;

    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const tintFactor = 0.72 + 0.28 * lum;
    const targetR = RIVALS_PATTERN_RGB.r * tintFactor;
    const targetG = RIVALS_PATTERN_RGB.g * tintFactor;
    const targetB = RIVALS_PATTERN_RGB.b * tintFactor;

    out[i] = Math.round(RIVALS_BASE_RGB.r * (1 - a) + targetR * a);
    out[i + 1] = Math.round(RIVALS_BASE_RGB.g * (1 - a) + targetG * a);
    out[i + 2] = Math.round(RIVALS_BASE_RGB.b * (1 - a) + targetB * a);
    out[i + 3] = 255;
  }
  return out;
}

/**
 * Converts any uploaded RGBA image at its native resolution into RIVALS-compatible format:
 * transparent background + white design details.
 */
export function normalizeToRivalsRaw(srcRgba: Uint8ClampedArray): Uint8ClampedArray {
  const out = new Uint8ClampedArray(srcRgba.length);
  let hasTransparency = false;
  let visibleCount = 0;
  let darkVisibleCount = 0;
  let lightVisibleCount = 0;

  for (let i = 0; i < srcRgba.length; i += 4) {
    const a = srcRgba[i + 3];
    if (a < 245) {
      hasTransparency = true;
    }
    if (a >= 32) {
      visibleCount++;
      const lum = (0.299 * srcRgba[i] + 0.587 * srcRgba[i + 1] + 0.114 * srcRgba[i + 2]) / 255;
      if (lum < 0.38) darkVisibleCount++;
      else if (lum > 0.68) lightVisibleCount++;
    }
  }

  const darkOnLightOpaque = !hasTransparency && lightVisibleCount >= darkVisibleCount;
  const mixedDarkInkAndLightFill =
    hasTransparency &&
    visibleCount > 0 &&
    darkVisibleCount > visibleCount * 0.12 &&
    lightVisibleCount > visibleCount * 0.12;

  for (let i = 0; i < srcRgba.length; i += 4) {
    const r = srcRgba[i];
    const g = srcRgba[i + 1];
    const b = srcRgba[i + 2];
    const a = srcRgba[i + 3];
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

    let outAlpha = a;
    if (darkOnLightOpaque || mixedDarkInkAndLightFill) {
      outAlpha = Math.round((a / 255) * (1 - lum) * 255);
    } else if (!hasTransparency) {
      outAlpha = Math.round(lum * 255);
    }

    out[i] = 255;
    out[i + 1] = 255;
    out[i + 2] = 255;
    out[i + 3] = outAlpha;
  }
  return out;
}

export function createBlank64(): Uint8ClampedArray {
  return new Uint8ClampedArray(TEXTURE_SIZE * TEXTURE_SIZE * 4);
}

function setPixel(buf: Uint8ClampedArray, x: number, y: number, alpha = 255) {
  if (x < 0 || x >= TEXTURE_SIZE || y < 0 || y >= TEXTURE_SIZE) return;
  const idx = (y * TEXTURE_SIZE + x) * 4;
  buf[idx] = 255;
  buf[idx + 1] = 255;
  buf[idx + 2] = 255;
  buf[idx + 3] = alpha;
}

export function generateDefaultGrid64(): Uint8ClampedArray {
  const buf = createBlank64();
  for (let y = 0; y < TEXTURE_SIZE; y++) {
    for (let x = 0; x < TEXTURE_SIZE; x++) {
      const onOuter = x === 0 || y === 0 || x === 63 || y === 63;
      const onInner = x === 1 || y === 1 || x === 62 || y === 62;
      const onSubGrid = x === 31 || y === 31;
      if (onOuter) {
        setPixel(buf, x, y, 240);
      } else if (onInner) {
        setPixel(buf, x, y, 90);
      } else if (onSubGrid && (x + y) % 4 < 2) {
        setPixel(buf, x, y, 70);
      }
    }
  }
  return buf;
}

export function generateMinimalCrosshair64(): Uint8ClampedArray {
  const buf = createBlank64();
  for (let i = 0; i < 7; i++) {
    setPixel(buf, i, 0, 230);
    setPixel(buf, 0, i, 230);
    setPixel(buf, 63 - i, 0, 230);
    setPixel(buf, 63, i, 230);
    setPixel(buf, i, 63, 230);
    setPixel(buf, 0, 63 - i, 230);
    setPixel(buf, 63 - i, 63, 230);
    setPixel(buf, 63, 63 - i, 230);
  }
  for (let d = -3; d <= 3; d++) {
    if (d !== 0) {
      setPixel(buf, 31 + d, 31, 140);
      setPixel(buf, 31, 31 + d, 140);
    }
  }
  return buf;
}

export function generateCleanStuds64(): Uint8ClampedArray {
  const buf = createBlank64();
  for (let i = 0; i < TEXTURE_SIZE; i++) {
    setPixel(buf, i, 0, 140);
    setPixel(buf, i, 63, 140);
    setPixel(buf, 0, i, 140);
    setPixel(buf, 63, i, 140);
  }
  const centers = [8, 24, 40, 56];
  for (const cy of centers) {
    for (const cx of centers) {
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const dist = Math.hypot(dx, dy);
          if (dist >= 2.2 && dist <= 3.3) {
            setPixel(buf, cx + dx, cy + dy, 130);
          }
        }
      }
    }
  }
  return buf;
}

export function generateMicroChecker64(): Uint8ClampedArray {
  const buf = createBlank64();
  for (let y = 0; y < TEXTURE_SIZE; y++) {
    for (let x = 0; x < TEXTURE_SIZE; x++) {
      const edge = x === 0 || y === 0 || x === 63 || y === 63;
      const cell = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 === 0;
      if (edge) {
        setPixel(buf, x, y, 210);
      } else if (cell && (x % 16 === 8 || y % 16 === 8)) {
        setPixel(buf, x, y, 55);
      }
    }
  }
  return buf;
}

export function generateInvertedFallback64(): Uint8ClampedArray {
  const buf = createBlank64();
  for (let y = 0; y < TEXTURE_SIZE; y++) {
    for (let x = 0; x < TEXTURE_SIZE; x++) {
      const dx = Math.min(x, 63 - x);
      const dy = Math.min(y, 63 - y);
      const inOuterBorder = dx === 0 || dy === 0;
      const inCornerCut = (dx < 2 && dy < 7) || (dy < 2 && dx < 7);
      if (!inOuterBorder && !inCornerCut) {
        setPixel(buf, x, y, 255);
      }
    }
  }
  return buf;
}

export function generateRobloxGridFallback64(): Uint8ClampedArray {
  const buf = createBlank64();
  const drawQuad = (ox: number, oy: number) => {
    for (let cy = 0; cy < 4; cy++) {
      for (let cx = 0; cx < 4; cx++) {
        const bx = ox + cx * 8;
        const by = oy + cy * 8;
        for (let i = 1; i <= 6; i++) {
          setPixel(buf, bx + i, by + 1, 210);
          setPixel(buf, bx + i, by + 6, 210);
          setPixel(buf, bx + 1, by + i, 210);
          setPixel(buf, bx + 6, by + i, 210);
        }
      }
    }
  };
  drawQuad(32, 0);
  drawQuad(0, 32);
  return buf;
}

export function generateBlurryDefaultFallback64(): Uint8ClampedArray {
  const buf = createBlank64();
  for (let y = 0; y < TEXTURE_SIZE; y++) {
    for (let x = 0; x < TEXTURE_SIZE; x++) {
      const edgeDist = Math.min(x, y, 63 - x, 63 - y);
      if (edgeDist < 12) {
        const alpha = Math.round(Math.pow(1 - edgeDist / 12, 1.8) * 190);
        if (alpha > 4) setPixel(buf, x, y, alpha);
      }
    }
  }
  return buf;
}

export function generateThinGridFallback64(): Uint8ClampedArray {
  const buf = createBlank64();
  for (let i = 0; i < TEXTURE_SIZE; i++) {
    setPixel(buf, i, 0, 235);
    setPixel(buf, i, 63, 235);
    setPixel(buf, 0, i, 235);
    setPixel(buf, 63, i, 235);
    setPixel(buf, i, 31, 225);
    setPixel(buf, 31, i, 225);
  }
  return buf;
}

export function generateScribbleFallback64(): Uint8ClampedArray {
  const buf = createBlank64();
  for (let i = 0; i < 220; i++) {
    const t = (i / 220) * Math.PI * 2;
    const x1 = Math.round(31.5 + 22 * Math.cos(t * 2 + 0.4) + 6 * Math.sin(t * 5));
    const y1 = Math.round(31.5 + 22 * Math.sin(t * 3) + 6 * Math.cos(t * 4));
    setPixel(buf, (x1 + 64) % 64, (y1 + 64) % 64, 240);
    setPixel(buf, (x1 + 65) % 64, (y1 + 64) % 64, 170);
  }
  return buf;
}

export const DEFAULT_ARENA_ASSET_IDS = [
  '7658055825',  // Primary Roblox RIVALS Arena Texture ID
  '17756478594', // RIVALS Arena Floor / Block Base Texture
  '17756480112', // RIVALS Arena Ramp / Trim Texture
  '11653528991', // Default Competitive Grid Overlay
];

export const INITIAL_ARENA_TEXTURES: ArenaTextureItem[] = [
  {
    id: 'none',
    name: 'NONE',
    description: 'Vanilla Roblox arena material left untouched (no texture replacement applied).',
    enabled: false,
    sourceType: 'none',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateDefaultGrid64(),
    filterMode: 'nearest',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'inverted',
    name: 'Inverted',
    description: 'Solid white body with notched transparent perimeter; renders dark #787b8f tiles with crisp #a1a5b5 seams.',
    enabled: true,
    sourceType: 'builtin-image',
    imageUrl: '/assets/aistudio/arenaTex_9d929647.png',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateInvertedFallback64(),
    filterMode: 'nearest',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'roblox-grid',
    name: 'Roblox Grid',
    description: 'Alternating quadrant 4×4 cutout grid lines matching clean classic Roblox surface tiling.',
    enabled: true,
    sourceType: 'builtin-image',
    imageUrl: '/assets/aistudio/textt_b9851193.png',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateRobloxGridFallback64(),
    filterMode: 'linear',
    studsPerTile: 10,
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'blurry-default',
    name: 'Blurry Default',
    description: 'Soft ambient edge-vignette border that smooths block seams without harsh grid lines.',
    enabled: true,
    sourceType: 'builtin-image',
    imageUrl: '/assets/aistudio/blurry_f336e3ae.png',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateBlurryDefaultFallback64(),
    filterMode: 'linear',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'thin-grid',
    name: 'Thin Grid',
    description: 'Razor-sharp 2×2 thin crosshairs and outer hairline seams for maximum visibility.',
    enabled: true,
    sourceType: 'builtin-image',
    imageUrl: '/assets/aistudio/thinG_71c4bcb8.png',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateThinGridFallback64(),
    filterMode: 'nearest',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'scribble',
    name: 'Scribble',
    description: 'High-resolution seamless organic scribble line pattern over clean arena base panels.',
    enabled: true,
    sourceType: 'builtin-image',
    imageUrl: '/assets/aistudio/scribble_2d1a881b.png',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateScribbleFallback64(),
    filterMode: 'linear',
    studsPerTile: 10,
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'default-grid',
    name: 'Default Grid',
    description: 'Classic RIVALS transparent tile with crisp white border lines and 32px sub-grid.',
    enabled: true,
    sourceType: 'procedural',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateDefaultGrid64(),
    filterMode: 'nearest',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'minimal-crosshair',
    name: 'Minimal Crosshair',
    description: 'High-clarity competitive tile with corner brackets and subtle center alignment.',
    enabled: true,
    sourceType: 'procedural',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateMinimalCrosshair64(),
    filterMode: 'nearest',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'clean-studs',
    name: 'Clean Studs',
    description: 'Subtle classic Roblox stud rings with soft outer frame for spatial depth.',
    enabled: true,
    sourceType: 'procedural',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateCleanStuds64(),
    filterMode: 'linear',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'micro-checker',
    name: 'Micro Checker',
    description: '16px quadrant accents for quick distance and movement gauging.',
    enabled: true,
    sourceType: 'procedural',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: generateMicroChecker64(),
    filterMode: 'nearest',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
  {
    id: 'solid-slate',
    name: 'Solid Slate',
    description: '100% transparent texture — renders pure uniform #a1a5b5 arena surfaces.',
    enabled: true,
    sourceType: 'procedural',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    rawPixels: createBlank64(),
    filterMode: 'linear',
    targetAssetIds: [...DEFAULT_ARENA_ASSET_IDS],
  },
];
