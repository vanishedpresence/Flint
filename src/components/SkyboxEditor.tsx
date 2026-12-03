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
      <div className="xl:col-span-5 flex flex-col gap-3.5">
        <section aria-labelledby="sky-shaders-heading" className="rounded-xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
          <div>
            <h2 id="sky-shaders-heading" className="text-sm font-semibold text-white">
              Skybox Overwrite (All Roblox Skies)
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Compiles to D3D11 HLSL and replaces every Roblox skybox, or set NONE to keep vanilla skies.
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
                  className={`group text-left rounded-lg border p-2.5 transition-colors cursor-pointer ${
                    selected
                      ? 'border-zinc-300 bg-white/[0.08]'
                      : 'border-white/[0.08] bg-[#0D0D0F] hover:border-white/[0.2]'
                  }`}
                >
                  <div
                    className="h-7 w-full rounded-md mb-1.5 border border-white/[0.1]"
                    style={{
                      background:
                        preset.source === 'none'
                          ? 'repeating-linear-gradient(135deg, #0d0d0f, #0d0d0f 6px, #1e1e22 6px, #1e1e22 12px)'
                          : `linear-gradient(135deg, ${preset.palette[0]} 0%, ${preset.palette[1]} 55%, ${preset.palette[2]} 100%)`,
                    }}
                  />
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-semibold text-zinc-100 truncate">
                      {preset.name}
                    </span>
                    {preset.recommended && (
                      <Sparkles className="w-3 h-3 text-amber-300 shrink-0" aria-label="Recommended preset" />
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-zinc-500 mt-0.5 truncate">
                    {preset.source === 'none' ? 'Vanilla Roblox' : `${preset.fps} FPS · Shader`}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Playback Controls */}
        <section aria-labelledby="sky-params-heading" className="rounded-xl bg-[#161618] border border-white/[0.08] p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 id="sky-params-heading" className="text-sm font-semibold text-white">
                Skybox Animation
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Plays smoothly forward from start to end and loops continuously.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={skybox.animated}
              aria-label="Animate Skybox"
              disabled={isNone}
              onClick={() => onUpdateSkybox({ animated: !skybox.animated })}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 ${
                skybox.animated && !isNone
                  ? 'bg-zinc-100 border-zinc-100 text-zinc-950'
                  : 'bg-[#0D0D0F] border-white/[0.1] text-zinc-300 hover:border-white/[0.25]'
              }`}
            >
              Animate Skybox: {skybox.animated ? 'On' : 'Off'}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs pt-1 border-t border-white/[0.08]">
            <label className="space-y-1 pt-1 col-span-2">
              <div className="flex justify-between text-zinc-400">
                <span>Animation Speed</span>
                <span className="font-mono tabular-nums text-zinc-200">{(skybox.animationSpeed ?? 1.0).toFixed(2)}x</span>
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
                className="w-full accent-zinc-200 cursor-pointer disabled:opacity-40"
              />
            </label>

            <label className="space-y-1">
              <div className="flex justify-between text-zinc-400">
                <span>Frame Rate</span>
                <span className="font-mono tabular-nums text-zinc-200">{skybox.fps} FPS</span>
              </div>
              <input
                type="range"
                min={1}
                max={30}
                value={skybox.fps}
                disabled={isNone}
                onChange={(e) => onUpdateSkybox({ fps: Number(e.target.value) })}
                className="w-full accent-zinc-200 cursor-pointer disabled:opacity-40"
              />
            </label>

            <label className="space-y-1 pt-1">
              <div className="flex justify-between text-zinc-400">
                <span>Spin Rotation</span>
                <span className="font-mono tabular-nums text-zinc-200">{skybox.rotationSpeed.toFixed(1)}°/s</span>
              </div>
              <input
                type="range"
                min={0}
                max={18}
                step={0.5}
                value={skybox.rotationSpeed}
                disabled={isNone}
                onChange={(e) => onUpdateSkybox({ rotationSpeed: Number(e.target.value) })}
                className="w-full accent-zinc-200 cursor-pointer disabled:opacity-40"
              />
            </label>

            <label className="space-y-1">
              <div className="flex justify-between text-zinc-400">
                <span>Brightness</span>
                <span className="font-mono tabular-nums text-zinc-200">{skybox.brightness.toFixed(2)}x</span>
              </div>
              <input
                type="range"
                min={0.5}
                max={1.6}
                step={0.05}
                value={skybox.brightness}
                disabled={isNone}
                onChange={(e) => onUpdateSkybox({ brightness: Number(e.target.value) })}
                className="w-full accent-zinc-200 cursor-pointer disabled:opacity-40"
              />
            </label>

            <label className="space-y-1">
              <div className="flex justify-between text-zinc-400">
                <span>Horizon Tint</span>
                <span className="font-mono text-zinc-200">{skybox.horizonTint}</span>
              </div>
              <input
                type="color"
                value={skybox.horizonTint}
                disabled={isNone}
                onChange={(e) => onUpdateSkybox({ horizonTint: e.target.value })}
                className="h-7 w-full rounded bg-[#0D0D0F] border border-white/[0.1] cursor-pointer disabled:opacity-40"
              />
            </label>
          </div>
        </section>

        {/* Custom Upload (Animated GIF/Video Frames / 6-Face Cubemap) */}
        <section aria-labelledby="sky-custom-heading" className="rounded-xl bg-[#161618] border border-white/[0.08] p-4 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 id="sky-custom-heading" className="text-sm font-semibold text-white">
                Custom GIF / Animated Skybox
              </h3>
              <p className="text-xs text-zinc-400 mt-0.5">
                Import a GIF, video, or PNG frame sequence, or assign 6 cubemap faces.
              </p>
            </div>
            <button
              type="button"
              disabled={uploading}
              onClick={() => seqInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-xs font-medium text-zinc-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Film className="w-3.5 h-3.5" />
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
                      ? 'border-zinc-300 bg-white/[0.08] text-zinc-100'
                      : 'border-white/[0.08] bg-[#0D0D0F] text-zinc-300 hover:border-white/[0.2]'
                  }`}
                >
                  <ImagePlus className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </div>

          {uploadNote && (
            <p className="text-xs font-mono text-zinc-300">{uploadNote}</p>
          )}
        </section>
      </div>
    </div>
  );
}
