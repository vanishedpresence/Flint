import * as THREE from 'three';
import type { SkyboxConfig, SkyboxFace } from '../types/studio';
import {
  bakeFallbackSkyFrame,
  computeSkyMovementClock,
  SKY_DOME_FRAGMENT_SHADER,
  SKY_DOME_VERTEX_SHADER,
  SKY_SHADER_CYCLE_SECONDS,
  shaderIdToUniformMode,
} from './skyShaders';

export interface NamedSkyImage {
  filename: string;
  dataBase64: string;
}

const CUBEMAP_FACE_VIEWS: Array<{
  face: SkyboxFace;
  target: [number, number, number];
  up: [number, number, number];
}> = [
  { face: 'ft', target: [0, 0, -1], up: [0, 1, 0] },
  { face: 'bk', target: [0, 0, 1], up: [0, 1, 0] },
  { face: 'lf', target: [-1, 0, 0], up: [0, 1, 0] },
  { face: 'rt', target: [1, 0, 0], up: [0, 1, 0] },
  { face: 'up', target: [0, 1, 0], up: [0, 0, 1] },
  { face: 'dn', target: [0, -1, 0], up: [0, 0, -1] },
];

/**
 * Renders 6 512x512 cubemap faces (sky_bk..sky_up) from the live GLSL shader sky dome
 * so Roblox PlatformContent sky textures match the exact selected skybox.
 */
export function bakeSkyCubemapFaces(sky: SkyboxConfig): NamedSkyImage[] {
  if (!sky.enabled || sky.source === 'none' || sky.shaderId === 'none') {
    return [];
  }

  const hasAnyCustomFace = Object.values(sky.customFaces).some(Boolean);
  if (hasAnyCustomFace) {
    const fallback = Object.values(sky.customFaces).find(Boolean)!;
    return CUBEMAP_FACE_VIEWS.map(({ face }) => ({
      filename: `sky_${face}.png`,
      dataBase64: sky.customFaces[face] || fallback,
    }));
  }

  if (sky.customFrames.length > 0) {
    const first = sky.customFrames[0];
    return CUBEMAP_FACE_VIEWS.map(({ face }) => ({
      filename: `sky_${face}.png`,
      dataBase64: first,
    }));
  }

  const size = 512;
  let renderer: THREE.WebGLRenderer | null = null;
  let geo: THREE.SphereGeometry | null = null;
  let mat: THREE.ShaderMaterial | null = null;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.setSize(size, size, false);

    const scene = new THREE.Scene();
    const uniforms = {
      uTime: { value: 0.35 },
      uBrightness: { value: sky.brightness },
      uHorizonTint: { value: new THREE.Color(sky.horizonTint || '#081b29') },
      uTintMix: { value: 0.16 },
      uRotAngle: { value: 0 },
      uResolution: { value: new THREE.Vector2(size, size) },
      uShaderMode: { value: shaderIdToUniformMode(sky.shaderId) },
    };

    geo = new THREE.SphereGeometry(200, 32, 20);
    mat = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: SKY_DOME_VERTEX_SHADER,
      fragmentShader: SKY_DOME_FRAGMENT_SHADER,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    scene.add(new THREE.Mesh(geo, mat));

    const cam = new THREE.PerspectiveCamera(90, 1, 0.1, 450);
    cam.position.set(0, 0, 0);

    return CUBEMAP_FACE_VIEWS.map(({ face, target, up }) => {
      cam.up.set(up[0], up[1], up[2]);
      cam.lookAt(target[0], target[1], target[2]);
      cam.updateMatrixWorld();
      renderer!.render(scene, cam);
      return {
        filename: `sky_${face}.png`,
        dataBase64: canvas.toDataURL('image/png'),
      };
    });
  } catch {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    bakeFallbackSkyFrame(ctx, size, size, sky, 0);
    const url = c.toDataURL('image/png');
    return CUBEMAP_FACE_VIEWS.map(({ face }) => ({
      filename: `sky_${face}.png`,
      dataBase64: url,
    }));
  } finally {
    geo?.dispose();
    mat?.dispose();
    renderer?.dispose();
  }
}

/**
 * Renders animated skybox sequence frames directly from the GLSL shader for custom fallback.
 */
export function bakeAnimatedShaderFrames(sky: SkyboxConfig, count: number): NamedSkyImage[] {
  if (!sky.enabled || sky.source === 'none' || sky.shaderId === 'none') {
    return [];
  }

  const size = 512;
  let renderer: THREE.WebGLRenderer | null = null;
  let geo: THREE.SphereGeometry | null = null;
  let mat: THREE.ShaderMaterial | null = null;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.setSize(size, size, false);

    const scene = new THREE.Scene();
    const uniforms = {
      uTime: { value: 0 },
      uBrightness: { value: sky.brightness },
      uHorizonTint: { value: new THREE.Color(sky.horizonTint || '#081b29') },
      uTintMix: { value: 0.16 },
      uRotAngle: { value: 0 },
      uResolution: { value: new THREE.Vector2(size, size) },
      uShaderMode: { value: shaderIdToUniformMode(sky.shaderId) },
    };

    geo = new THREE.SphereGeometry(200, 32, 20);
    mat = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: SKY_DOME_VERTEX_SHADER,
      fragmentShader: SKY_DOME_FRAGMENT_SHADER,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    scene.add(new THREE.Mesh(geo, mat));

    const cam = new THREE.PerspectiveCamera(90, 1, 0.1, 450);
    cam.position.set(0, 0, 0);
    cam.lookAt(0, 0, -1);

    return Array.from({ length: count }, (_, i) => {
      const cycleElapsed = (i / Math.max(1, count)) * SKY_SHADER_CYCLE_SECONDS;
      uniforms.uTime.value = computeSkyMovementClock(
        cycleElapsed,
        sky.animated,
        SKY_SHADER_CYCLE_SECONDS,
        sky.animationSpeed ?? 1.0,
      );
      uniforms.uRotAngle.value = sky.animated
        ? THREE.MathUtils.degToRad((i / Math.max(1, count)) * sky.rotationSpeed)
        : 0;
      renderer!.render(scene, cam);
      return {
        filename: `frame_${String(i).padStart(2, '0')}.png`,
        dataBase64: canvas.toDataURL('image/png'),
      };
    });
  } catch {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    return Array.from({ length: count }, (_, i) => {
      bakeFallbackSkyFrame(ctx, size, size, sky, (i / Math.max(1, count)) * Math.PI * 2);
      return {
        filename: `frame_${String(i).padStart(2, '0')}.png`,
        dataBase64: c.toDataURL('image/png'),
      };
    });
  } finally {
    geo?.dispose();
    mat?.dispose();
    renderer?.dispose();
  }
}
