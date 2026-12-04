import type { SkyboxConfig } from '../types/studio';

export const ARENA_GLTF_URL = '/assets/rivals_arena.gltf';
export const ARENA_STUDS_PER_TILE = 5;

/**
 * Shifts loaded glTF scene so the "Extra" folder's Floor top surface rests cleanly at Y = 0
 * around (0, 0) in XZ (Arena root translation [-21.3385296, 17.5000648, 5] + offset -> [0, 12.5, 0],
 * Floor at y_extra = -15 with height 5 -> top face at Y = 0.0).
 */
export const ARENA_GLTF_SCENE_OFFSET: [number, number, number] = [21.3385296, -5.0, -5.0];

export const ARENA_CAMERA_POS_Y0 = {
  x: 25.0,
  yTexture: 24.4,
  ySkybox: 22.8,
  z: 41.5,
} as const;

// Look vector from (+25, y, +41.5) across foreground slit wall (+15, +25.5) and Gazebo (0, 0) toward (-4, -4)
export const ARENA_BASE_YAW_RAD = Math.atan2(29, 45.5); // ~0.5674 rad
export const ARENA_MAX_YAW_OFFSET_RAD = (44 * Math.PI) / 180; // +/-44 deg: cannot turn around to look back

export const ARENA_PITCH_LIMITS: Record<'skybox' | 'texture', { min: number; max: number; defaultPitch: number }> = {
  texture: {
    min: (-32 * Math.PI) / 180,
    max: (28 * Math.PI) / 180,
    defaultPitch: (-13 * Math.PI) / 180,
  },
  skybox: {
    min: (-22 * Math.PI) / 180,
    max: (48 * Math.PI) / 180,
    defaultPitch: (9 * Math.PI) / 180,
  },
};

export interface ArenaCameraAngles {
  yawOffset: number;
  pitch: number;
}

export function getDefaultArenaCameraAngles(mode: 'skybox' | 'texture'): ArenaCameraAngles {
  return {
    yawOffset: 0,
    pitch: ARENA_PITCH_LIMITS[mode].defaultPitch,
  };
}

/**
 * Clamps camera yaw offset to a strict forward viewing cone so the user
 * cannot rotate backward away from the RIVALS Arena vista, and clamps pitch
 * within comfortable inspection bounds per preview mode.
 */
export function clampArenaCameraAngles(
  yawOffset: number,
  pitch: number,
  mode: 'skybox' | 'texture',
): ArenaCameraAngles {
  const safeYaw = Number.isFinite(yawOffset) ? yawOffset : 0;
  const limits = ARENA_PITCH_LIMITS[mode];
  const safePitch = Number.isFinite(pitch) ? pitch : limits.defaultPitch;
  return {
    yawOffset: Math.max(-ARENA_MAX_YAW_OFFSET_RAD, Math.min(ARENA_MAX_YAW_OFFSET_RAD, safeYaw)),
    pitch: Math.max(limits.min, Math.min(limits.max, safePitch)),
  };
}

/**
 * Computes seamless stud-space planar UVs (1 tile = 5 studs) so multi-part RIVALS glTF meshes
 * (Gazebo 4x4 roof, 6-tile walls, slit-window lintel+posts, and angled ramp wedges) tile uniformly
 * without stretching across different node scales.
 */
export function computeStudPlanarUV(
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  sx: number,
  sy: number,
  sz: number,
  offsetX = 0,
  offsetY = 0,
  offsetZ = 0,
  studsPerTile = ARENA_STUDS_PER_TILE,
): [number, number] {
  const wx = px * sx + offsetX;
  const wy = py * sy + offsetY;
  const wz = pz * sz + offsetZ;
  const anx = Math.abs(nx);
  const any = Math.abs(ny);
  const anz = Math.abs(nz);

  // Wedge ramp slope face (~45 deg normal in YZ): compute distance along the actual slope direction
  if (any > 0.35 && anz > 0.35 && anx < 0.3) {
    const slopeCoord =
      ny * nz < 0
        ? Math.hypot((py + 0.5) * sy, (pz + 0.5) * sz)
        : Math.hypot((0.5 - py) * sy, (0.5 + pz) * sz);
    return [wx / studsPerTile, slopeCoord / studsPerTile];
  }

  if (any >= anx && any >= anz) {
    return [wx / studsPerTile, wz / studsPerTile];
  }
  if (anx >= anz) {
    return [wz / studsPerTile, wy / studsPerTile];
  }
  return [wx / studsPerTile, wy / studsPerTile];
}

/**
 * Computes seam-aligned stud offsets for each glTF node so:
 * - Vertical V is anchored to the arena floor (Y = 0) across all heights (walls, gazebo, slit walls)
 * - Horizontal U/V starts cleanly at integer tile boundaries on every standalone part and rotated outer wall
 * - Slit-wall compound sub-parts share continuous parent-local coordinates across posts, lintel, and base
 */
export function computeArenaPartUvOffset(
  meshPos: { x: number; y: number; z: number },
  meshScale: { x: number; y: number; z: number },
  parentName: string | undefined,
  parentPos: { x: number; y: number; z: number },
): [number, number, number] {
  const isCompoundSlitPart = parentName === 'Model' && Math.abs(meshScale.y - 15) > 0.25;
  const offsetY =
    parentName === 'Model'
      ? meshPos.y + parentPos.y + 12.5
      : meshPos.y + 12.5;

  if (isCompoundSlitPart) {
    return [
      meshPos.x + 10,
      offsetY,
      0.5 * meshScale.z,
    ];
  }

  return [
    0.5 * meshScale.x,
    offsetY,
    0.5 * meshScale.z,
  ];
}

/**
 * Generates a crisp 128x128 vanilla Roblox RIVALS Arena surface tile matching
 * the default cool-grey plastic + subtle "+" corner crosshairs shown in reference screenshots.
 */
export function generateVanillaRivalsArenaTile(size = 128): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(size * size * 4);
  const baseR = 198;
  const baseG = 203;
  const baseB = 216;
  const lineR = 172;
  const lineG = 179;
  const lineB = 196;
  const crossR = 114;
  const crossG = 122;
  const crossB = 144;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = Math.min(x, size - 1 - x);
      const dy = Math.min(y, size - 1 - y);
      const inCornerCross =
        (dx <= 1 && dy <= 10) ||
        (dy <= 1 && dx <= 10);
      const onEdgeSeam = dx === 0 || dy === 0;

      if (inCornerCross) {
        buf[idx] = crossR;
        buf[idx + 1] = crossG;
        buf[idx + 2] = crossB;
      } else if (onEdgeSeam) {
        buf[idx] = lineR;
        buf[idx + 1] = lineG;
        buf[idx + 2] = lineB;
      } else {
        buf[idx] = baseR;
        buf[idx + 1] = baseG;
        buf[idx + 2] = baseB;
      }
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

export function getArenaSkyAmbientMultiplier(skybox: SkyboxConfig): number {
  if (!skybox.enabled || skybox.source === 'none' || skybox.shaderId === 'none') {
    return 1.0;
  }
  return Math.max(0.65, Math.min(1.25, 0.78 + skybox.brightness * 0.22));
}
