import { useRef, useState } from 'react';
import { Film, ImagePlus, Sparkles } from 'lucide-react';
import type {
  ArenaTextureItem,
  SkyboxConfig,
  SkyboxFace,
} from '../types/studio';
import { ANIMATED_SKY_PRESETS } from '../utils/skyShaders';
import { RivalsViewport3D } from './RivalsViewport3D';

interface SkyboxEditorProps {
  skybox: SkyboxConfig;
  activeTexture: ArenaTextureItem;
  fov: number;
  onFovChange: (fov: number) => void;
  onSelectPreset: (preset: SkyboxConfig) => void;
  onUpdateSkybox: (patch: Partial<SkyboxConfig>) => void;
}

const FACE_ORDER: Array<{ key: SkyboxFace; label: string }> = [
  { key: 'ft', label: 'Front (FT)' },
  { key: 'bk', label: 'Back (BK)' },
  { key: 'lf', label: 'Left (LF)' },
  { key: 'rt', label: 'Right (RT)' },
  { key: 'up', label: 'Up (UP)' },
  { key: 'dn', label: 'Down (DN)' },
];

async function extractGifFramesBrowser(file: File): Promise<string[]> {
  const DecoderCtor = (
    window as unknown as {
      ImageDecoder?: new (init: { data: BufferSource; type: string }) => {
        tracks: { ready: Promise<void>; selectedTrack?: { frameCount: number } | null };
        decode: (opts: { frameIndex: number }) => Promise<{ image: CanvasImageSource & { close?: () => void } }>;
        close: () => void;
      };
    }
  ).ImageDecoder;

  if (!DecoderCtor) return [];

  try {
    const buf = await file.arrayBuffer();
    const decoder = new DecoderCtor({ data: buf, type: 'image/gif' });
    await decoder.tracks.ready;
    const total = Math.min(24, decoder.tracks.selectedTrack?.frameCount ?? 0);
    if (total <= 1) {
      decoder.close();
      return [];
    }

    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 512;
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.imageSmoothingQuality = 'high';
    const frames: string[] = [];

    for (let i = 0; i < total; i++) {
      const res = await decoder.decode({ frameIndex: i });
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
      ctx?.drawImage(res.image, 0, 0, canvas.width, canvas.height);
      res.image.close?.();
      frames.push(canvas.toDataURL('image/png'));
    }
    decoder.close();
    return frames;
  } catch {
    return [];
  }
}

export function SkyboxEditor({
  skybox,
  activeTexture,
  fov,
  onFovChange,
  onSelectPreset,
  onUpdateSkybox,
}: SkyboxEditorProps) {
  const [uploading, setUploading] = useState(false);
  const [uploadNote, setUploadNote] = useState<string>('');
  const faceInputRef = useRef<HTMLInputElement | null>(null);
  const seqInputRef = useRef<HTMLInputElement | null>(null);
  const [activeFaceTarget, setActiveFaceTarget] = useState<SkyboxFace>('ft');

  const isNone = !skybox.enabled || skybox.source === 'none' || skybox.shaderId === 'none';

  const handleFaceUpload = (face: SkyboxFace) => {
    setActiveFaceTarget(face);
    faceInputRef.current?.click();
  };

  const onFaceFileSelected = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      onUpdateSkybox({
        enabled: true,
        source: 'custom',
        shaderId: 'custom',
        name: 'Custom Cubemap Sky',
        customFaces: { ...skybox.customFaces, [activeFaceTarget]: result },
      });
      setUploadNote(`Uploaded ${activeFaceTarget.toUpperCase()} face (${file.name}).`);
    };
    reader.readAsDataURL(file);
  };

  const onSequenceUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const fileArr = Array.from(files).sort((a, b) => a.name.localeCompare(b.name));
      let frames: string[] = [];

      if (fileArr.length === 1 && fileArr[0].type.startsWith('video/')) {
        const video = document.createElement('video');
        video.src = URL.createObjectURL(fileArr[0]);
        video.muted = true;
        await new Promise<void>((resolve) => {
          video.onloadeddata = () => resolve();
        });
        const totalFrames = Math.min(16, Math.max(6, Math.floor(video.duration * 6)));
        const canvas = document.createElement('canvas');
        canvas.width = 1024;
        canvas.height = 512;
        const ctx = canvas.getContext('2d');
        if (ctx) ctx.imageSmoothingQuality = 'high';
        for (let i = 0; i < totalFrames; i++) {
          video.currentTime = (i / totalFrames) * video.duration;
          await new Promise<void>((r) => {
            video.onseeked = () => r();
          });
          ctx?.drawImage(video, 0, 0, canvas.width, canvas.height);
          frames.push(canvas.toDataURL('image/png'));
        }
        URL.revokeObjectURL(video.src);
      } else if (
        fileArr.length === 1 &&
        (fileArr[0].type === 'image/gif' || fileArr[0].name.toLowerCase().endsWith('.gif'))
      ) {
        frames = await extractGifFramesBrowser(fileArr[0]);
        if (frames.length === 0) {
          const dataUrl = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.readAsDataURL(fileArr[0]);
          });
          frames = [dataUrl];
        }
      } else {
        for (const f of fileArr.slice(0, 24)) {
          const dataUrl = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.readAsDataURL(f);
          });
          frames.push(dataUrl);
        }
      }

      if (frames.length > 0) {
        onUpdateSkybox({
          enabled: true,
          source: 'custom',
          shaderId: 'custom',
          name: 'Custom Animated Sky',
          animated: true,
          customFaces: {},
          customFrames: frames,
        });
        setUploadNote(`Loaded ${frames.length} animated sky frame${frames.length > 1 ? 's' : ''} at 1024×512.`);
      }
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
      {/* Left: 3D Skybox Preview */}
      <div className="xl:col-span-7 xl:sticky xl:top-0 h-[calc(100vh-5.5rem)] max-h-[760px] min-h-[460px] flex flex-col">
        <RivalsViewport3D
          mode="skybox"
          skybox={skybox}
          arenaTexture={activeTexture}
          showShiftedTexture={true}
          fov={fov}
          onFovChange={onFovChange}
        />
      </div>

      {/* Right: Curated Sky Presets + Playback Controls */}
      <div className="xl:col-span-5 flex flex-col gap-4">
        <section aria-labelledby="sky-shaders-heading" className="fl-panel p-4 space-y-3.5">
          <div>
            <h2 id="sky-shaders-heading" className="text-sm font-semibold text-[var(--fl-text)]">
              Skybox Overwrite
            </h2>
            <p className="text-xs text-[var(--fl-muted)] mt-0.5">
              Compiles to D3D11 HLSL and replaces every Roblox skybox, or keep NONE for vanilla.
            </p>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {ANIMATED_SKY_PRESETS.map((preset) => {
              const selected =
                preset.source === 'none'
                  ? isNone
                  : !isNone && skybox.id === preset.id && skybox.source === 'shader';
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => onSelectPreset(preset)}
                  className={`group text-left rounded-lg border p-2 transition-colors cursor-pointer ${
                    selected
                      ? 'border-[var(--fl-accent-rim)] bg-[var(--fl-accent-soft)]'
                      : 'border-[var(--fl-rim)] bg-[var(--fl-well)] hover:border-[var(--fl-rim-strong)]'
                  }`}
                >
                  <div
                    className="h-7 w-full rounded-md mb-1.5 border border-white/[0.08]"
                    style={{
                      background:
                        preset.source === 'none'
                          ? 'repeating-linear-gradient(135deg, #0b0d13, #0b0d13 6px, #1a1d29 6px, #1a1d29 12px)'
                          : `linear-gradient(135deg, ${preset.palette[0]} 0%, ${preset.palette[1]} 55%, ${preset.palette[2]} 100%)`,
                    }}
                  />
                  <div className="flex items-center justify-between gap-1">
                    <span className={`text-xs font-medium truncate ${selected ? 'text-[var(--fl-accent)]' : 'text-[var(--fl-text)]'}`}>
                      {preset.name}
                    </span>
                    {preset.recommended && (
                      <Sparkles className="w-3 h-3 text-[#e6b450] shrink-0" aria-label="Recommended preset" />
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--fl-muted)] mt-0.5 truncate">
                    {preset.source === 'none' ? 'Vanilla' : `${preset.fps} FPS · Shader`}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Playback Controls */}
        <section aria-labelledby="sky-params-heading" className="fl-panel p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 id="sky-params-heading" className="text-sm font-semibold text-[var(--fl-text)]">
                Animation
              </h3>
              <p className="text-xs text-[var(--fl-muted)] mt-0.5">
                Loops smoothly in-game and in the preview viewport.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={skybox.animated}
              aria-label="Animate Skybox"
              disabled={isNone}
              onClick={() => onUpdateSkybox({ animated: !skybox.animated })}
              className={`px-3 py-1.5 text-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 ${
                skybox.animated && !isNone ? 'fl-btn-primary' : 'fl-btn-secondary'
              }`}
            >
              Animate Skybox: {skybox.animated ? 'On' : 'Off'}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3.5 text-xs pt-3 border-t border-[var(--fl-rim)]">
            <label className="space-y-1.5 col-span-2">
              <div className="flex justify-between text-[var(--fl-text-secondary)]">
                <span>Animation Speed</span>
                <span className="font-mono tabular-nums text-[var(--fl-text)]">{(skybox.animationSpeed ?? 1.0).toFixed(2)}x</span>
              </div>
              <input
                type="range"
                aria-label="Animation Speed"
                min={0.25}
                max={3.0}
                step={0.25}
                value={skybox.animationSpeed ?? 1.0}
                disabled={isNone || !skybox.animated}
                onChange={(e) => onUpdateSkybox({ animationSpeed: Number(e.target.value) })}
                className="w-full cursor-pointer disabled:opacity-40"
              />
            </label>

            <label className="space-y-1.5">
              <div className="flex justify-between text-[var(--fl-text-secondary)]">
                <span>Frame Rate</span>
                <span className="font-mono tabular-nums text-[var(--fl-text)]">{skybox.fps} FPS</span>
              </div>
              <input
                type="range"
                min={1}
                max={30}
                value={skybox.fps}
                disabled={isNone}
                onChange={(e) => onUpdateSkybox({ fps: Number(e.target.value) })}
                className="w-full cursor-pointer disabled:opacity-40"
              />
            </label>

            <label className="space-y-1.5">
              <div className="flex justify-between text-[var(--fl-text-secondary)]">
                <span>Spin Rotation</span>
                <span className="font-mono tabular-nums text-[var(--fl-text)]">{skybox.rotationSpeed.toFixed(1)}°/s</span>
              </div>
              <input
                type="range"
                min={0}
                max={18}
                step={0.5}
                value={skybox.rotationSpeed}
                disabled={isNone}
                onChange={(e) => onUpdateSkybox({ rotationSpeed: Number(e.target.value) })}
                className="w-full cursor-pointer disabled:opacity-40"
              />
            </label>

            <label className="space-y-1.5">
              <div className="flex justify-between text-[var(--fl-text-secondary)]">
                <span>Brightness</span>
                <span className="font-mono tabular-nums text-[var(--fl-text)]">{skybox.brightness.toFixed(2)}x</span>
              </div>
              <input
                type="range"
                min={0.5}
                max={1.6}
                step={0.05}
                value={skybox.brightness}
                disabled={isNone}
                onChange={(e) => onUpdateSkybox({ brightness: Number(e.target.value) })}
                className="w-full cursor-pointer disabled:opacity-40"
              />
            </label>

            <label className={`space-y-1.5 block ${isNone ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer'}`}>
              <div className="flex justify-between text-[var(--fl-text-secondary)]">
                <span>Horizon Tint</span>
                <span className="font-mono text-[var(--fl-text)]">{skybox.horizonTint}</span>
              </div>
              <div
                className="relative h-7 w-full rounded-md border border-[var(--fl-rim-strong)] overflow-hidden"
                style={{ backgroundColor: skybox.horizonTint }}
              >
                <input
                  type="color"
                  value={skybox.horizonTint}
                  disabled={isNone}
                  onChange={(e) => onUpdateSkybox({ horizonTint: e.target.value })}
                  className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
                />
              </div>
            </label>
          </div>
        </section>

        {/* Custom Upload */}
        <section aria-labelledby="sky-custom-heading" className="fl-panel p-4 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 id="sky-custom-heading" className="text-sm font-semibold text-[var(--fl-text)]">
                Custom GIF / Cubemap
              </h3>
              <p className="text-xs text-[var(--fl-muted)] mt-0.5">
                Import a GIF, video, frame sequence, or 6 cubemap faces.
              </p>
            </div>
            <button
              type="button"
              disabled={uploading}
              onClick={() => seqInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 fl-btn-secondary text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <Film className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
              {uploading ? 'Baking...' : 'Import GIF / Frames'}
            </button>
          </div>

          <input
            ref={seqInputRef}
            type="file"
            multiple
            accept="image/*,video/*,.gif"
            className="hidden"
            onChange={(e) => onSequenceUpload(e.target.files)}
          />
          <input
            ref={faceInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => onFaceFileSelected(e.target.files?.[0])}
          />

          <div className="grid grid-cols-3 gap-2">
            {FACE_ORDER.map(({ key, label }) => {
              const hasFace = Boolean(skybox.customFaces[key]);
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => handleFaceUpload(key)}
                  className={`flex items-center justify-center gap-1.5 px-2 py-2 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
                    hasFace
                      ? 'border-[var(--fl-accent-rim)] bg-[var(--fl-accent-soft)] text-[var(--fl-accent)]'
                      : 'border-[var(--fl-rim)] bg-[var(--fl-well)] text-[var(--fl-text-secondary)] hover:border-[var(--fl-rim-strong)] hover:text-[var(--fl-text)]'
                  }`}
                >
                  <ImagePlus className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </div>

          {uploadNote && (
            <p className="text-xs font-mono text-[var(--fl-text-secondary)]">{uploadNote}</p>
          )}
        </section>
      </div>
    </div>
  );
}
