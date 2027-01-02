import * as THREE from 'three';
import type { SkyboxConfig } from '../types/studio';
import { SKY_DOME_FRAGMENT_SHADER, SKY_DOME_VERTEX_SHADER, shaderIdToUniformMode } from './skyShaders';

const WIDTH = 320;
const HEIGHT = 180;

/** One still of each shader sky, looking just above the horizon. */
export function renderSkyThumbnails(skies: SkyboxConfig[]): Record<string, string> {
  const out: Record<string, string> = {};
  let renderer: THREE.WebGLRenderer | null = null;
  const geometry = new THREE.SphereGeometry(200, 32, 20);
  try {
    renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true, antialias: true });
    renderer.setSize(WIDTH, HEIGHT, false);
    const camera = new THREE.PerspectiveCamera(70, WIDTH / HEIGHT, 0.1, 450);
    camera.lookAt(0, 0.28, -1);
    for (const sky of skies) {
      if (sky.source === 'none') continue;
      const material = new THREE.ShaderMaterial({
        uniforms: {
          uTime: { value: 0.35 },
          uBrightness: { value: sky.brightness },
          uHorizonTint: { value: new THREE.Color(sky.horizonTint) },
          uTintMix: { value: 0.16 },
          uRotAngle: { value: 0 },
          uResolution: { value: new THREE.Vector2(WIDTH, HEIGHT) },
          uShaderMode: { value: shaderIdToUniformMode(sky.shaderId) },
        },
        vertexShader: SKY_DOME_VERTEX_SHADER,
        fragmentShader: SKY_DOME_FRAGMENT_SHADER,
        side: THREE.BackSide,
        depthWrite: false,
      });
      const scene = new THREE.Scene();
      scene.add(new THREE.Mesh(geometry, material));
      renderer.render(scene, camera);
      out[sky.id] = renderer.domElement.toDataURL('image/jpeg', 0.9);
      material.dispose();
    }
  } catch {
    // Without WebGL the cards fall back to the preset's colors.
  } finally {
    geometry.dispose();
    renderer?.dispose();
    renderer?.forceContextLoss();
  }
  return out;
}
