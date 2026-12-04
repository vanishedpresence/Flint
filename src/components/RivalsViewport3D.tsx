import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { ArenaTextureItem, SkyboxConfig, SkyboxFace } from '../types/studio';
import {
  ARENA_BASE_YAW_RAD,
  ARENA_CAMERA_POS_Y0,
  ARENA_GLTF_SCENE_OFFSET,
  ARENA_GLTF_URL,
  ARENA_PITCH_LIMITS,
  ARENA_STUDS_PER_TILE,
  clampArenaCameraAngles,
  computeArenaPartUvOffset,
  computeStudPlanarUV,
  generateVanillaRivalsArenaTile,
  getArenaSkyAmbientMultiplier,
  getDefaultArenaCameraAngles,
} from '../utils/arenaModel';
import { applyRivalsColorShift, clampFov, TEXTURE_SIZE } from '../utils/rivalsColorShift';
import {
  bakeFallbackSkyFrame,
  computeCustomFrameIndex,
  computeSkyMovementClock,
  CUSTOM_SKY_FRAGMENT_SHADER,
  SKY_DOME_FRAGMENT_SHADER,
  SKY_DOME_VERTEX_SHADER,
  SKY_SHADER_CYCLE_SECONDS,
  shaderIdToUniformMode,
} from '../utils/skyShaders';

interface RivalsViewport3DProps {
  mode: 'skybox' | 'texture';
  skybox: SkyboxConfig;
  arenaTexture: ArenaTextureItem;
  showShiftedTexture?: boolean;
  fov: number;
  onFovChange: (nextFov: number) => void;
}

const _lookTarget = new THREE.Vector3();
const _tintColor = new THREE.Color();

/**
 * Clones a loaded glTF mesh geometry, strips baked COLOR_0 vertex darkening,
 * and computes seamless 5-stud planar UVs in local part space aligned to its structural offset.
 */
function prepareArenaMeshGeometry(mesh: THREE.Mesh, nodeScale: THREE.Vector3, nodeOffset: THREE.Vector3): THREE.BufferGeometry {
  const geo = mesh.geometry.clone();
  if (geo.hasAttribute('color')) {
    geo.deleteAttribute('color');
  }

  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  if (pos && norm) {
    const uvs = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      const [u, v] = computeStudPlanarUV(
        pos.getX(i),
        pos.getY(i),
        pos.getZ(i),
        norm.getX(i),
        norm.getY(i),
        norm.getZ(i),
        nodeScale.x,
        nodeScale.y,
        nodeScale.z,
        nodeOffset.x,
        nodeOffset.y,
        nodeOffset.z,
        ARENA_STUDS_PER_TILE,
      );
      uvs[i * 2] = u;
      uvs[i * 2 + 1] = v;
    }
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }
  return geo;
}

export function RivalsViewport3D({
  mode,
  skybox,
  arenaTexture,
  showShiftedTexture = true,
  fov,
  onFovChange,
}: RivalsViewport3DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);

  const initialAngles = getDefaultArenaCameraAngles(mode);
  const [cameraReadout, setCameraReadout] = useState({
    yaw: Math.round(THREE.MathUtils.radToDeg(initialAngles.yawOffset)),
    pitch: Math.round(THREE.MathUtils.radToDeg(initialAngles.pitch)),
  });
  const [contextLost, setContextLost] = useState(false);

  const propsRef = useRef({
    mode,
    skybox,
    arenaTexture,
    showShiftedTexture,
    fov,
    onFovChange,
  });
  propsRef.current = {
    mode,
    skybox,
    arenaTexture,
    showShiftedTexture,
    fov,
    onFovChange,
  };

  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const camAnglesRef = useRef({
    yawOffset: initialAngles.yawOffset,
    pitch: initialAngles.pitch,
  });
  const draggingRef = useRef(false);
  const lastPointerRef = useRef({ x: 0, y: 0 });

  useEffect(() => {
    const clamped = clampArenaCameraAngles(
      camAnglesRef.current.yawOffset,
      getDefaultArenaCameraAngles(mode).pitch,
      mode,
    );
    camAnglesRef.current = clamped;
    setCameraReadout({
      yaw: Math.round(THREE.MathUtils.radToDeg(clamped.yawOffset)),
      pitch: Math.round(THREE.MathUtils.radToDeg(clamped.pitch)),
    });
  }, [mode]);

  useEffect(() => {
    const cam = cameraRef.current;
    if (cam && Math.abs(cam.fov - fov) > 0.05) {
      cam.fov = clampFov(fov);
      cam.updateProjectionMatrix();
    }
  }, [fov]);

  useEffect(() => {
    const mount = mountRef.current;
    const container = containerRef.current;
    if (!mount || !container) return;

    const isSoftwareGl = (() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      if (!gl) return true;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
      const gpu = String(gl.getParameter(param));
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();

    const width = Math.max(320, mount.clientWidth || 800);
    const height = Math.max(240, mount.clientHeight || 520);
    const pixelRatio = isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 2);

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.80;
    renderer.setPixelRatio(pixelRatio);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.setSize(width, height);
    mount.appendChild(renderer.domElement);

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const handleContextRestored = () => {
      setContextLost(false);
    };
    renderer.domElement.addEventListener('webglcontextlost', handleContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', handleContextRestored);

    const scene = new THREE.Scene();

    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTarget = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envTarget.texture;
    pmrem.dispose();

    const camera = new THREE.PerspectiveCamera(clampFov(propsRef.current.fov), width / height, 0.25, 1200);
    cameraRef.current = camera;

    // Arena outdoor courtyard lighting scaled to full glTF stud dimensions (100x140 studs)
    const hemiLight = new THREE.HemisphereLight(0xe4ecff, 0x3b4256, 0.30);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfffaf2, 0.74);
    keyLight.position.set(42, 88, 34);
    if (!isSoftwareGl) {
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(2048, 2048);
      keyLight.shadow.camera.left = -80;
      keyLight.shadow.camera.right = 80;
      keyLight.shadow.camera.top = 85;
      keyLight.shadow.camera.bottom = -85;
      keyLight.shadow.camera.near = 5;
      keyLight.shadow.camera.far = 220;
      keyLight.shadow.bias = -0.0005;
      keyLight.shadow.normalBias = 0.08;
    }
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xb8c6e6, 0.14);
    fillLight.position.set(-48, 30, -45);
    scene.add(fillLight);

    // 1. Live Animated Shader Sky Dome (synced 1:1 with HLSL pixel shaders)
    const shaderUniforms = {
      uTime: { value: 0 },
      uBrightness: { value: 1.0 },
      uHorizonTint: { value: new THREE.Color('#081b29') },
      uTintMix: { value: 0.16 },
      uRotAngle: { value: 0 },
      uResolution: { value: new THREE.Vector2(width, height) },
      uShaderMode: { value: 0 },
    };

    const skyShaderGeo = new THREE.SphereGeometry(500, 36, 24);
    const skyShaderMat = new THREE.ShaderMaterial({
      uniforms: shaderUniforms,
      vertexShader: SKY_DOME_VERTEX_SHADER,
      fragmentShader: SKY_DOME_FRAGMENT_SHADER,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    const skyShaderDome = new THREE.Mesh(skyShaderGeo, skyShaderMat);
    scene.add(skyShaderDome);

    // 2. Custom Frame Sequence Sphere
    const customSkyCanvas = document.createElement('canvas');
    customSkyCanvas.width = 1024;
    customSkyCanvas.height = 512;
    const customSkyCtx = customSkyCanvas.getContext('2d')!;
    const customSkyTex = new THREE.CanvasTexture(customSkyCanvas);
    customSkyTex.colorSpace = THREE.SRGBColorSpace;
    customSkyTex.wrapS = THREE.RepeatWrapping;
    customSkyTex.wrapT = THREE.ClampToEdgeWrapping;
    customSkyTex.minFilter = THREE.LinearFilter;
    customSkyTex.magFilter = THREE.LinearFilter;

    const customUniforms = {
      uMap: { value: customSkyTex },
      uBrightness: { value: 1.0 },
      uHorizonTint: { value: new THREE.Color('#081b29') },
      uTintMix: { value: 0.16 },
      uRotAngle: { value: 0 },
    };
    const customSkyMat = new THREE.ShaderMaterial({
      uniforms: customUniforms,
      vertexShader: SKY_DOME_VERTEX_SHADER,
      fragmentShader: CUSTOM_SKY_FRAGMENT_SHADER,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    const customSkyDome = new THREE.Mesh(skyShaderGeo, customSkyMat);
    customSkyDome.visible = false;
    scene.add(customSkyDome);

    // 3. Optional 6-Face Cubemap Box
    const faceOrder: SkyboxFace[] = ['rt', 'lf', 'up', 'dn', 'ft', 'bk'];
    const faceMaterials = faceOrder.map(
      () =>
        new THREE.MeshBasicMaterial({
          side: THREE.BackSide,
          depthWrite: false,
          fog: false,
          toneMapped: false,
          color: 0xffffff,
        }),
    );
    const skyBoxGeo = new THREE.BoxGeometry(740, 740, 740);
    const skyBoxMesh = new THREE.Mesh(skyBoxGeo, faceMaterials);
    skyBoxMesh.visible = false;
    scene.add(skyBoxMesh);

    const loadedFaceUrls: Record<string, string> = {};
    const texLoader = new THREE.TextureLoader();

    // Arena shared tiled texture (defaults to vanilla RIVALS grey-white "+" grid when NONE)
    const maxAnisotropy = renderer.capabilities.getMaxAnisotropy();
    const vanillaPixels = generateVanillaRivalsArenaTile(128);
    let currentTexW = 128;
    let currentTexH = 128;

    const createDynamicArenaTex = (w: number, h: number, useNearest: boolean) => {
      const tex = new THREE.DataTexture(
        new Uint8Array(w * h * 4),
        w,
        h,
        THREE.RGBAFormat,
      );
      tex.flipY = true;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.magFilter = useNearest ? THREE.NearestFilter : THREE.LinearFilter;
      tex.minFilter = useNearest ? THREE.NearestFilter : THREE.LinearMipmapLinearFilter;
      tex.generateMipmaps = !useNearest;
      tex.anisotropy = maxAnisotropy;
      tex.needsUpdate = true;
      return tex;
    };

    let currentUseNearest = false;
    let arenaTex = createDynamicArenaTex(currentTexW, currentTexH, currentUseNearest);

    const arenaMat = new THREE.MeshStandardMaterial({
      map: arenaTex,
      color: 0xffffff,
      roughness: 0.85,
      metalness: 0.03,
      envMapIntensity: 0.08,
    });
    const arenaAccentMat = new THREE.MeshStandardMaterial({
      map: arenaTex,
      color: 0xd4d9e6,
      roughness: 0.86,
      metalness: 0.03,
      envMapIntensity: 0.08,
    });

    const arenaGroup = new THREE.Group();
    scene.add(arenaGroup);

    const disposableGeometries: THREE.BufferGeometry[] = [];
    const disposableGltfMaterials: THREE.Material[] = [];
    let disposed = false;

    const gltfLoader = new GLTFLoader();
    gltfLoader.load(
      ARENA_GLTF_URL,
      (gltf) => {
        if (disposed) {
          gltf.scene.traverse((obj) => {
            if ((obj as THREE.Mesh).isMesh) {
              const m = obj as THREE.Mesh;
              m.geometry?.dispose();
              if (Array.isArray(m.material)) {
                m.material.forEach((mat) => mat.dispose());
              } else {
                m.material?.dispose();
              }
            }
          });
          return;
        }

        const root = gltf.scene;
        root.position.set(
          ARENA_GLTF_SCENE_OFFSET[0],
          ARENA_GLTF_SCENE_OFFSET[1],
          ARENA_GLTF_SCENE_OFFSET[2],
        );
        root.updateMatrixWorld(true);

        const originalMats = new Set<THREE.Material>();
        const origGeos = new Set<THREE.BufferGeometry>();

        root.traverse((obj) => {
          if (!(obj as THREE.Mesh).isMesh) return;
          const mesh = obj as THREE.Mesh;
          origGeos.add(mesh.geometry);
          if (Array.isArray(mesh.material)) {
            mesh.material.forEach((m) => originalMats.add(m));
          } else if (mesh.material) {
            originalMats.add(mesh.material);
          }

          // Check whether this mesh uses glTF darker material 1 (baseColorFactor ~0.52 vs ~0.59)
          const singleMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
          let isAccentCover = false;
          if (singleMat && (singleMat as THREE.MeshStandardMaterial).color) {
            const c = (singleMat as THREE.MeshStandardMaterial).color;
            if (c.r < 0.55) {
              isAccentCover = true;
            }
          }

          // Align UVs to part stud coordinates & floor Y=0 across walls, gazebo, slit walls, and ramps
          const parentPos = mesh.parent ? mesh.parent.position : new THREE.Vector3();
          const [ox, oy, oz] = computeArenaPartUvOffset(
            mesh.position,
            mesh.scale,
            mesh.parent?.name,
            parentPos,
          );
          const uvOffset = new THREE.Vector3(ox, oy, oz);

          const remapped = prepareArenaMeshGeometry(mesh, mesh.scale, uvOffset);
          disposableGeometries.push(remapped);
          mesh.geometry = remapped;
          mesh.material = isAccentCover ? arenaAccentMat : arenaMat;

          const isFloor = mesh.scale.x >= 95 && mesh.scale.z >= 130;
          mesh.castShadow = !isSoftwareGl && !isFloor;
          mesh.receiveShadow = !isSoftwareGl;
        });

        origGeos.forEach((g) => g.dispose());
        originalMats.forEach((m) => disposableGltfMaterials.push(m));
        disposableGltfMaterials.forEach((m) => m.dispose());
        disposableGltfMaterials.length = 0;

        arenaGroup.add(root);
        renderer.render(scene, camera);
      },
      undefined,
      () => {
        // Ignore transient unload cancellation
      },
    );

    // Sync Arena Texture onto entire map (NONE = vanilla RIVALS '+' tile, Custom/Preset = native resolution)
    let lastTexId = '';
    let lastIsVanilla = true;
    let lastShifted = true;
    let lastFilterMode = 'linear';
    let lastRawPixelsRef: Uint8ClampedArray | null = null;
    let lastTexW = 0;
    let lastTexH = 0;
    let lastStudsPerTile = ARENA_STUDS_PER_TILE;
    let lastAmbientMult = -1;
    function syncArenaTexture() {
      const { arenaTexture: texItem, showShiftedTexture: shifted, skybox: curSky } = propsRef.current;
      const isVanilla = !texItem.enabled || texItem.id === 'none';

      const targetW = isVanilla ? 128 : Math.max(1, texItem.width || TEXTURE_SIZE);
      const targetH = isVanilla ? 128 : Math.max(1, texItem.height || TEXTURE_SIZE);
      const filterMode = isVanilla ? 'linear' : texItem.filterMode;
      const effectiveStudsPerTile = isVanilla
        ? ARENA_STUDS_PER_TILE
        : Math.max(1, texItem.studsPerTile || ARENA_STUDS_PER_TILE);

      const changed =
        texItem.id !== lastTexId ||
        isVanilla !== lastIsVanilla ||
        shifted !== lastShifted ||
        filterMode !== lastFilterMode ||
        texItem.rawPixels !== lastRawPixelsRef ||
        targetW !== lastTexW ||
        targetH !== lastTexH ||
        effectiveStudsPerTile !== lastStudsPerTile;

      if (changed) {
        lastTexId = texItem.id;
        lastIsVanilla = isVanilla;
        lastShifted = shifted;
        lastFilterMode = filterMode;
        lastRawPixelsRef = texItem.rawPixels;
        lastTexW = targetW;
        lastTexH = targetH;
        lastStudsPerTile = effectiveStudsPerTile;

        const srcPixels = isVanilla
          ? vanillaPixels
          : shifted
            ? applyRivalsColorShift(texItem.rawPixels)
            : texItem.rawPixels;

        const useNearest = filterMode === 'nearest';
        if (targetW !== currentTexW || targetH !== currentTexH || useNearest !== currentUseNearest) {
          arenaTex.dispose();
          currentTexW = targetW;
          currentTexH = targetH;
          currentUseNearest = useNearest;
          arenaTex = createDynamicArenaTex(targetW, targetH, useNearest);
          arenaMat.map = arenaTex;
          arenaAccentMat.map = arenaTex;
          arenaMat.needsUpdate = true;
          arenaAccentMat.needsUpdate = true;
        }

        const repeatScale = ARENA_STUDS_PER_TILE / effectiveStudsPerTile;
        arenaTex.repeat.set(repeatScale, repeatScale);

        const img = arenaTex.image as unknown as { data: Uint8Array };
        if (srcPixels.length === img.data.length) {
          img.data.set(srcPixels);
        }
        arenaTex.needsUpdate = true;
      }

      const ambientMult = getArenaSkyAmbientMultiplier(curSky);
      if (ambientMult !== lastAmbientMult) {
        lastAmbientMult = ambientMult;
        hemiLight.intensity = 0.30 * ambientMult;
        keyLight.intensity = 0.74 * ambientMult;
      }
    }

    // Sync Skybox (NONE, 6-face cubemap, custom frames, or animated GLSL shader)
    let lastSkyFrameIdx = -1;
    let lastSkyFrameSig = '';
    const loadedFramesCache = new Map<string, HTMLImageElement>();

    function syncSkybox(elapsed: number) {
      const sky = propsRef.current.skybox;

      if (!sky.enabled || sky.source === 'none' || sky.shaderId === 'none') {
        skyBoxMesh.visible = false;
        customSkyDome.visible = false;
        skyShaderDome.visible = true;
        shaderUniforms.uShaderMode.value = 0;
        shaderUniforms.uRotAngle.value = 0;
        shaderUniforms.uTime.value = 0;
        return;
      }

      const rotRad = sky.animated ? THREE.MathUtils.degToRad(elapsed * sky.rotationSpeed) : 0;
      _tintColor.set(sky.horizonTint || '#081b29');

      const hasAllCustomFaces = faceOrder.every((f) => Boolean(sky.customFaces[f]));
      if (hasAllCustomFaces) {
        skyShaderDome.visible = false;
        customSkyDome.visible = false;
        skyBoxMesh.visible = true;
        faceOrder.forEach((face, idx) => {
          const url = sky.customFaces[face]!;
          if (loadedFaceUrls[face] !== url) {
            loadedFaceUrls[face] = url;
            texLoader.load(url, (tex) => {
              tex.colorSpace = THREE.SRGBColorSpace;
              faceMaterials[idx].map = tex;
              faceMaterials[idx].needsUpdate = true;
            });
          }
        });
        skyBoxMesh.rotation.y = rotRad;
        return;
      }

      skyBoxMesh.visible = false;

      if (sky.customFrames.length > 0) {
        skyShaderDome.visible = false;
        customSkyDome.visible = true;
        const frameIdx = computeCustomFrameIndex(
          elapsed,
          sky.fps,
          sky.customFrames.length,
          sky.animated,
          sky.animationSpeed ?? 1.0,
        );
        const url = sky.customFrames[frameIdx];
        if (frameIdx !== lastSkyFrameIdx || lastSkyFrameSig !== url) {
          lastSkyFrameIdx = frameIdx;
          lastSkyFrameSig = url;
          let img = loadedFramesCache.get(url);
          if (!img) {
            img = new Image();
            img.src = url;
            loadedFramesCache.set(url, img);
          }
          if (img.complete && img.naturalWidth > 0) {
            customSkyCtx.drawImage(img, 0, 0, customSkyCanvas.width, customSkyCanvas.height);
            customSkyTex.needsUpdate = true;
          } else {
            bakeFallbackSkyFrame(customSkyCtx, customSkyCanvas.width, customSkyCanvas.height, sky, elapsed);
            customSkyTex.needsUpdate = true;
          }
        }
        customUniforms.uBrightness.value = sky.brightness;
        customUniforms.uHorizonTint.value.copy(_tintColor);
        customUniforms.uTintMix.value = 0.16;
        customUniforms.uRotAngle.value = rotRad;
        return;
      }

      skyShaderDome.visible = true;
      customSkyDome.visible = false;
      const clock = computeSkyMovementClock(
        elapsed,
        sky.animated,
        SKY_SHADER_CYCLE_SECONDS,
        sky.animationSpeed ?? 1.0,
      );
      shaderUniforms.uTime.value = clock;
      shaderUniforms.uBrightness.value = sky.brightness;
      shaderUniforms.uHorizonTint.value.copy(_tintColor);
      shaderUniforms.uTintMix.value = 0.16;
      shaderUniforms.uRotAngle.value = rotRad;
      shaderUniforms.uShaderMode.value = shaderIdToUniformMode(sky.shaderId);
    }

    function updateCameraTransform() {
      const { mode: currentMode } = propsRef.current;
      const clamped = clampArenaCameraAngles(
        camAnglesRef.current.yawOffset,
        camAnglesRef.current.pitch,
        currentMode,
      );
      const totalYaw = ARENA_BASE_YAW_RAD + clamped.yawOffset;

      const camX = ARENA_CAMERA_POS_Y0.x;
      const camY = currentMode === 'texture' ? ARENA_CAMERA_POS_Y0.yTexture : ARENA_CAMERA_POS_Y0.ySkybox;
      const camZ = ARENA_CAMERA_POS_Y0.z;

      camera.position.set(camX, camY, camZ);
      const lookDist = 60;
      _lookTarget.set(
        camX - Math.sin(totalYaw) * Math.cos(clamped.pitch) * lookDist,
        camY + Math.sin(clamped.pitch) * lookDist,
        camZ - Math.cos(totalYaw) * Math.cos(clamped.pitch) * lookDist,
      );
      camera.lookAt(_lookTarget);
    }

    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 0 || e.button === 1) {
        e.preventDefault();
        draggingRef.current = true;
        lastPointerRef.current = { x: e.clientX, y: e.clientY };
      }
    };

    const onWindowMouseMove = (e: MouseEvent) => {
      if (!draggingRef.current) return;
      const dx = e.clientX - lastPointerRef.current.x;
      const dy = e.clientY - lastPointerRef.current.y;
      lastPointerRef.current = { x: e.clientX, y: e.clientY };

      const currentMode = propsRef.current.mode;
      const next = clampArenaCameraAngles(
        camAnglesRef.current.yawOffset - dx * 0.0052,
        camAnglesRef.current.pitch - dy * 0.0042,
        currentMode,
      );
      camAnglesRef.current = next;
      setCameraReadout({
        yaw: Math.round(THREE.MathUtils.radToDeg(next.yawOffset)),
        pitch: Math.round(THREE.MathUtils.radToDeg(next.pitch)),
      });
    };

    const onWindowMouseUp = () => {
      draggingRef.current = false;
    };

    const onAuxClick = (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = Math.sign(e.deltaY) * 3;
      const nextFov = clampFov(propsRef.current.fov + step);
      if (nextFov !== propsRef.current.fov) {
        propsRef.current.onFovChange(nextFov);
      }
    };

    const domElem = renderer.domElement;
    domElem.addEventListener('mousedown', onMouseDown);
    domElem.addEventListener('auxclick', onAuxClick);
    domElem.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('mousemove', onWindowMouseMove);
    window.addEventListener('mouseup', onWindowMouseUp);

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        const h = Math.floor(entry.contentRect.height);
        if (w < 10 || h < 10) continue;
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
        shaderUniforms.uResolution.value.set(w, h);
        updateCameraTransform();
        renderer.render(scene, camera);
      }
    });
    resizeObserver.observe(mount);

    let frameId = 0;
    let lastTime = performance.now();
    let elapsed = 0;

    function afterDraw(cb: () => void) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (disposed) return;
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    }

    function tick() {
      if (disposed) return;
      const now = performance.now();
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;
      elapsed += dt;

      syncSkybox(elapsed);
      syncArenaTexture();

      updateCameraTransform();
      renderer.render(scene, camera);

      if (isSoftwareGl) afterDraw(tick);
      else frameId = requestAnimationFrame(tick);
    }

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }
    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      resizeObserver.disconnect();
      domElem.removeEventListener('mousedown', onMouseDown);
      domElem.removeEventListener('auxclick', onAuxClick);
      domElem.removeEventListener('wheel', onWheel);
      window.removeEventListener('mousemove', onWindowMouseMove);
      window.removeEventListener('mouseup', onWindowMouseUp);
      renderer.domElement.removeEventListener('webglcontextlost', handleContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', handleContextRestored);

      skyShaderGeo.dispose();
      skyShaderMat.dispose();
      customSkyMat.dispose();
      customSkyTex.dispose();
      skyBoxGeo.dispose();
      faceMaterials.forEach((m) => {
        m.map?.dispose();
        m.dispose();
      });
      disposableGeometries.forEach((g) => g.dispose());
      arenaMat.dispose();
      arenaAccentMat.dispose();
      arenaTex.dispose();
      envTarget.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === mount) {
        mount.removeChild(renderer.domElement);
      }
    };
  }, []);

  const pitchDefaultDeg = Math.round(THREE.MathUtils.radToDeg(ARENA_PITCH_LIMITS[mode].defaultPitch));

  return (
    <div
      ref={containerRef}
      data-testid="rivals-3d-viewport"
      data-fov={fov}
      data-yaw={cameraReadout.yaw}
      data-pitch={cameraReadout.pitch}
      data-sky-animated={String(skybox.animated)}
      data-tex-size={`${arenaTexture.width}x${arenaTexture.height}`}
      className="relative w-full h-full min-h-[420px] rounded-xl overflow-hidden border border-white/[0.08] bg-[#09090B] select-none"
    >
      <div ref={mountRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

      {contextLost && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#09090B]/90 text-sm text-zinc-200">
          Restoring WebGL preview context...
        </div>
      )}

      <div className="pointer-events-none absolute top-3 left-3 flex items-center gap-3 rounded-lg bg-[#0B0B0C]/92 border border-white/[0.12] px-3 py-1.5 text-xs text-zinc-100">
        <span className="font-semibold text-white">
          {mode === 'skybox' ? 'RIVALS Arena Skybox' : 'RIVALS Arena 3D Map'}
        </span>
        <span className="text-zinc-600" aria-hidden="true">/</span>
        <span className="font-mono tabular-nums text-zinc-200">FOV {fov}°</span>
        <span className="text-zinc-600" aria-hidden="true">/</span>
        <span className="font-mono tabular-nums text-zinc-300">
          Yaw {cameraReadout.yaw}° (±44° lock)
        </span>
      </div>

      <div className="absolute bottom-3 left-3 right-3 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-[#111113]/95 border border-white/[0.1] px-3.5 py-2 text-xs text-zinc-300">
        <span className="text-zinc-400">
          Drag <strong className="text-zinc-100 font-semibold">Left or Middle Mouse</strong> to look around Arena (forward cone locked) · Scroll for <strong className="text-zinc-100 font-semibold">FOV</strong>
        </span>
        <div className="flex items-center gap-2.5">
          <label htmlFor="viewport-fov-range" className="text-zinc-400 font-medium whitespace-nowrap">
            FOV
          </label>
          <input
            id="viewport-fov-range"
            type="range"
            min={70}
            max={120}
            step={1}
            value={fov}
            onChange={(e) => onFovChange(clampFov(Number(e.target.value)))}
            className="w-24 accent-zinc-200 cursor-pointer"
          />
          <button
            type="button"
            onClick={() => {
              const reset = getDefaultArenaCameraAngles(mode);
              camAnglesRef.current = reset;
              setCameraReadout({ yaw: 0, pitch: pitchDefaultDeg });
              onFovChange(90);
            }}
            className="px-2.5 py-1 rounded-md border border-white/[0.1] bg-[#1E1E22] hover:bg-[#27272C] text-zinc-200 font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Reset View
          </button>
        </div>
      </div>
    </div>
  );
}
