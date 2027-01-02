import { pickFiles } from '../utils/filePicker';
import { renderSkyThumbnails } from '../utils/skyThumbnails';
import { useEffect, useState } from 'react';
import { Film, ImagePlus, Check } from 'lucide-react';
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

  const isNone = !skybox.enabled || skybox.source === 'none' || skybox.shaderId === 'none';
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  useEffect(() => setThumbnails(renderSkyThumbnails(ANIMATED_SKY_PRESETS)), []);

  const setFaces = (faces: SkyboxConfig['customFaces'], note: string) => {
    onUpdateSkybox({
      enabled: true,
      source: 'custom',
      shaderId: 'custom',
      name: 'Custom Cubemap Sky',
      animated: false,
      customFaces: faces,
      customFrames: [],
    });
    setUploadNote(note);
  };

  const readDataUrl = (file: File) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });

  const importFiles = async (load: () => Promise<void>) => {
    try {
      await load();
    } catch (err) {
      setUploadNote(String(err));
    }
  };

  const handleFaceUpload = (face: SkyboxFace) =>
    importFiles(async () => {
      const [file] = await pickFiles('image');
      if (!file) return;
      setFaces(
        { ...skybox.customFaces, [face]: await readDataUrl(file) },
        `${face.toUpperCase()} side set to ${file.name}.`,
      );
    });

  const handleOneImage = () =>
    importFiles(async () => {
      const [file] = await pickFiles('image');
      if (!file) return;
      const url = await readDataUrl(file);
      setFaces(
        Object.fromEntries(FACE_ORDER.map(({ key }) => [key, url])),
        `${file.name} is used on every side.`,
      );
    });

  const onSequenceUpload = async (files: File[]) => {
    if (files.length === 0) return;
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
              Skybox
            </h2>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {ANIMATED_SKY_PRESETS.map((preset) => {
              const original = preset.source === 'none';
              const selected = original ? isNone : !isNone && skybox.id === preset.id && skybox.source === 'shader';
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onSelectPreset(preset)}
                  className={`relative aspect-video overflow-hidden rounded-xl cursor-pointer text-left ring-offset-2 ring-offset-[var(--fl-panel)] transition-shadow ${
                    selected ? 'ring-2 ring-[var(--fl-accent)]' : 'ring-1 ring-white/10 hover:ring-white/35'
                  }`}
                  style={{
                    background: original
                      ? 'var(--fl-well)'
                      : `linear-gradient(${preset.palette[0]}, ${preset.palette[1]})`,
                  }}
                >
                  {thumbnails[preset.id] && (
                    <img src={thumbnails[preset.id]} alt="" className="absolute inset-0 h-full w-full object-cover" />
                  )}
                  <span className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/80 to-transparent px-2.5 pb-1.5 pt-5 text-xs font-medium text-white">
                    <span className="truncate">{original ? 'Original sky' : preset.name}</span>
                    {selected && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </span>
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
                Your own sky
              </h3>
              <p className="text-xs text-[var(--fl-muted)] mt-0.5">
                GIF, video, image sequence or six cube faces.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={uploading}
              onClick={() => importFiles(async () => onSequenceUpload(await pickFiles('media', true)))}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 fl-btn-secondary text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <Film className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
              {uploading ? 'Baking...' : 'GIF, video or images'}
            </button>
            <button
              type="button"
              onClick={handleOneImage}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 fl-btn-secondary text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <ImagePlus className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
              One image for every side
            </button>
            </div>
          </div>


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
