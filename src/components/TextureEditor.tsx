import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Eye, Link2, Pencil, Trash2, Upload, X } from 'lucide-react';
import type { ArenaTextureItem, SkyboxConfig } from '../types/studio';
import { fetchExternalAsset } from '../utils/desktopBridge';
import { parseAssetSourceInput, sanitizeImportedName } from '../utils/externalAsset';
import {
  applyRivalsColorShift,
  normalizeToRivalsRaw,
  RIVALS_BASE_HEX,
  RIVALS_PATTERN_HEX,
} from '../utils/rivalsColorShift';
import { RivalsViewport3D } from './RivalsViewport3D';

interface TextureEditorProps {
  skybox: SkyboxConfig;
  textures: ArenaTextureItem[];
  activeTexture: ArenaTextureItem;
  fov: number;
  onFovChange: (fov: number) => void;
  onSelectTexture: (id: string) => void;
  onUpdateFilter: (id: string, filterMode: 'nearest' | 'linear') => void;
  onAddUploadedTexture: (item: ArenaTextureItem) => void;
  onRenameTexture: (id: string, nextName: string) => void;
  onDeleteTexture: (id: string) => void;
}

const MAX_UPLOAD_DIM = 1024;

export function TextureEditor({
  skybox,
  textures,
  activeTexture,
  fov,
  onFovChange,
  onSelectTexture,
  onUpdateFilter,
  onAddUploadedTexture,
  onRenameTexture,
  onDeleteTexture,
}: TextureEditorProps) {
  const [showShifted, setShowShifted] = useState<boolean>(true);
  const [uploadInfo, setUploadInfo] = useState<string>('');
  const [importError, setImportError] = useState<string | null>(null);
  const [sourceInput, setSourceInput] = useState<string>('');
  const [importingSource, setImportingSource] = useState<boolean>(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<string>('');

  const orderedTextures = useMemo(() => {
    const noneItem = textures.find((t) => t.id === 'none');
    const rest = textures.filter((t) => t.id !== 'none');
    return noneItem ? [noneItem, ...rest] : rest;
  }, [textures]);

  const rawPreviewRef = useRef<HTMLCanvasElement | null>(null);
  const shiftedPreviewRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const texWidth = Math.max(1, activeTexture.width || 64);
  const texHeight = Math.max(1, activeTexture.height || 64);
  const isNone = !activeTexture.enabled || activeTexture.id === 'none';

  useEffect(() => {
    const expectedLen = texWidth * texHeight * 4;
    if (activeTexture.rawPixels.length !== expectedLen) return;

    const rawCanvas = rawPreviewRef.current;
    if (rawCanvas) {
      const ctx = rawCanvas.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, texWidth, texHeight);
        const img = new ImageData(
          new Uint8ClampedArray(activeTexture.rawPixels),
          texWidth,
          texHeight,
        );
        ctx.putImageData(img, 0, 0);
      }
    }

    const shiftedCanvas = shiftedPreviewRef.current;
    if (shiftedCanvas) {
      const ctx = shiftedCanvas.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, texWidth, texHeight);
        const shifted = applyRivalsColorShift(activeTexture.rawPixels);
        const img = new ImageData(new Uint8ClampedArray(shifted), texWidth, texHeight);
        ctx.putImageData(img, 0, 0);
      }
    }
  }, [activeTexture.rawPixels, activeTexture.id, texWidth, texHeight]);

  const decodeBlobToArenaTexture = (
    blob: Blob,
    displayName: string,
    descriptionLabel: string,
  ): Promise<{ width: number; height: number }> =>
    new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(blob);
      img.onload = () => {
        const natW = Math.max(1, img.naturalWidth || img.width || 64);
        const natH = Math.max(1, img.naturalHeight || img.height || 64);
        const scale =
          Math.max(natW, natH) > MAX_UPLOAD_DIM ? MAX_UPLOAD_DIM / Math.max(natW, natH) : 1;
        const outW = Math.max(1, Math.round(natW * scale));
        const outH = Math.max(1, Math.round(natH * scale));

        const off = document.createElement('canvas');
        off.width = outW;
        off.height = outH;
        const ctx = off.getContext('2d');
        URL.revokeObjectURL(url);
        if (!ctx) {
          reject(new Error('Could not initialize image canvas.'));
          return;
        }
        ctx.imageSmoothingEnabled = false;
        ctx.clearRect(0, 0, outW, outH);
        ctx.drawImage(img, 0, 0, outW, outH);
        const raw = normalizeToRivalsRaw(ctx.getImageData(0, 0, outW, outH).data);
        onAddUploadedTexture({
          id: `uploaded-${Date.now()}`,
          name: displayName,
          description: `${descriptionLabel} · ${outW}×${outH} native resolution`,
          enabled: true,
          sourceType: 'uploaded',
          width: outW,
          height: outH,
          rawPixels: raw,
          filterMode: outW > 128 ? 'linear' : 'nearest',
          targetAssetIds: ['7658055825', '17756478594', '17756480112', '11653528991'],
        });
        resolve({ width: outW, height: outH });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('File could not be decoded as a PNG, JPEG, WebP, or GIF image.'));
      };
      img.src = url;
    });

  const handleUploadImage = async (file: File | undefined) => {
    if (!file) return;
    setImportError(null);
    try {
      const dims = await decodeBlobToArenaTexture(
        file,
        sanitizeImportedName(file.name, 'Custom Texture'),
        'Uploaded PNG',
      );
      setUploadInfo(`Loaded ${file.name} at native ${dims.width}×${dims.height} resolution.`);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to load image file.');
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleImportFromSource = async () => {
    const parsed = parseAssetSourceInput(sourceInput);
    if (parsed.kind === 'invalid') {
      setImportError(parsed.error);
      return;
    }

    setImportingSource(true);
    setImportError(null);
    try {
      const fetched = await fetchExternalAsset(sourceInput);
      const exactBuf = fetched.bytes.buffer.slice(
        fetched.bytes.byteOffset,
        fetched.bytes.byteOffset + fetched.bytes.byteLength,
      ) as ArrayBuffer;
      const blob = new Blob([exactBuf], { type: fetched.mimeType || 'image/png' });
      const cleanName =
        parsed.kind === 'roblox'
          ? `Roblox #${parsed.id}`
          : sanitizeImportedName(fetched.filename, 'Imported Texture');
      const dims = await decodeBlobToArenaTexture(
        blob,
        cleanName,
        parsed.kind === 'roblox' ? `Roblox ID ${parsed.id}` : 'Imported from URL',
      );
      setSourceInput('');
      setUploadInfo(`Imported "${cleanName}" at native ${dims.width}×${dims.height} resolution.`);
    } catch (err) {
      setImportError(
        err instanceof Error ? err.message : 'Failed to import texture from Roblox ID or link.',
      );
    } finally {
      setImportingSource(false);
    }
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
      {/* Left: 3D Single Block Preview */}
      <div className="xl:col-span-6 xl:sticky xl:top-0 h-[calc(100vh-5.5rem)] max-h-[760px] min-h-[460px] flex flex-col">
        <RivalsViewport3D
          mode="texture"
          skybox={skybox}
          arenaTexture={activeTexture}
          showShiftedTexture={showShifted}
          fov={fov}
          onFovChange={onFovChange}
        />
      </div>

      {/* Right: Arena Texture Presets & Native-Resolution Upload */}
      <div className="xl:col-span-6 flex flex-col gap-4">
        <section aria-labelledby="texture-presets-heading" className="fl-panel p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 id="texture-presets-heading" className="text-sm font-semibold text-[var(--fl-text)]">
                Arena Textures
              </h2>
              <p className="text-xs text-[var(--fl-muted)] mt-0.5">
                Asset 7658055825 · Native resolution preserved (128×128, 256×256, etc.).
              </p>
            </div>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 fl-btn-primary text-xs cursor-pointer shrink-0 whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              Import PNG
            </button>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="texture-source-input" className="block text-[11px] text-[var(--fl-muted)]">
              Import by Roblox Asset ID or direct image link
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Link2 className="w-3.5 h-3.5 text-[var(--fl-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="texture-source-input"
                  data-testid="texture-source-input"
                  type="text"
                  value={sourceInput}
                  onChange={(e) => setSourceInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !importingSource) {
                      handleImportFromSource();
                    }
                  }}
                  placeholder="rbxassetid://7658055825 or https://github.com/..."
                  className="w-full fl-input pl-8 pr-2.5 py-1.5 text-xs font-mono"
                />
              </div>
              <button
                type="button"
                data-testid="texture-source-import-btn"
                disabled={importingSource}
                onClick={handleImportFromSource}
                className="px-3 py-1.5 fl-btn-secondary disabled:opacity-50 text-xs whitespace-nowrap shrink-0 cursor-pointer"
              >
                {importingSource ? 'Loading...' : 'Import'}
              </button>
            </div>
            {importError && (
              <p data-testid="texture-source-error" className="text-[11px] font-mono text-[#e6b450]">
                {importError}
              </p>
            )}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/webp,image/*"
            className="hidden"
            onChange={(e) => handleUploadImage(e.target.files?.[0])}
          />

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {orderedTextures.map((item) => {
              const selected = item.id === activeTexture.id;
              const isCustom = item.sourceType === 'uploaded';
              const isEditing = editingId === item.id;
              return (
                <div
                  key={item.id}
                  className={`rounded-lg border p-2.5 transition-colors flex flex-col justify-between gap-1.5 ${
                    selected
                      ? 'border-[var(--fl-accent-rim)] bg-[var(--fl-accent-soft)]'
                      : 'border-[var(--fl-rim)] bg-[var(--fl-well)] hover:border-[var(--fl-rim-strong)]'
                  }`}
                >
                  {isEditing ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        aria-label={`Rename texture ${item.name}`}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            onRenameTexture(item.id, editDraft);
                            setEditingId(null);
                          } else if (e.key === 'Escape') {
                            setEditingId(null);
                          }
                        }}
                        autoFocus
                        className="w-full min-w-0 fl-input px-1.5 py-0.5 text-xs"
                      />
                      <button
                        type="button"
                        aria-label={`Save name for ${item.name}`}
                        onClick={() => {
                          onRenameTexture(item.id, editDraft);
                          setEditingId(null);
                        }}
                        className="p-1 fl-btn-primary cursor-pointer shrink-0"
                      >
                        <Check className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Cancel renaming ${item.name}`}
                        onClick={() => setEditingId(null)}
                        className="p-1 fl-btn-secondary cursor-pointer shrink-0"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-1">
                      <button
                        type="button"
                        onClick={() => onSelectTexture(item.id)}
                        className="text-left min-w-0 flex-1 cursor-pointer"
                      >
                        <div className={`text-xs font-medium truncate ${selected ? 'text-[var(--fl-accent)]' : 'text-[var(--fl-text)]'}`}>
                          {item.name}
                        </div>
                        <div className="text-[11px] font-mono text-[var(--fl-muted)] mt-0.5 truncate">
                          {item.id === 'none'
                            ? 'Vanilla'
                            : `${item.width}×${item.height} · ${item.filterMode === 'nearest' ? 'Nearest' : 'Smooth'}`}
                        </div>
                      </button>
                      {isCustom && (
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            aria-label={`Rename ${item.name}`}
                            title="Rename custom texture"
                            onClick={() => {
                              setEditingId(item.id);
                              setEditDraft(item.name);
                            }}
                            className="p-1 rounded hover:bg-white/[0.06] text-[var(--fl-muted)] hover:text-[var(--fl-text)] cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete ${item.name}`}
                            title="Delete custom texture"
                            onClick={() => onDeleteTexture(item.id)}
                            className="p-1 rounded hover:bg-red-500/15 text-[var(--fl-muted)] hover:text-red-300 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {uploadInfo && (
            <p className="text-xs font-mono text-[var(--fl-text-secondary)]">{uploadInfo}</p>
          )}
        </section>

        {/* Texture Inspector */}
        <section aria-labelledby="texture-canvas-heading" className="fl-panel p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 id="texture-canvas-heading" className="text-sm font-semibold text-[var(--fl-text)]">
                {isNone ? 'Vanilla Material Active' : `Inspector · ${activeTexture.name}`}
              </h3>
              <p className="text-xs text-[var(--fl-muted)] mt-0.5">{activeTexture.description}</p>
            </div>
            <span className="text-xs font-mono tabular-nums text-[var(--fl-text-secondary)]">
              {isNone ? 'NONE' : `${texWidth}×${texHeight} px`}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-start">
            <div className="space-y-1.5">
              <div className="text-[11px] text-[var(--fl-muted)] font-medium">
                Source Map ({texWidth}×{texHeight})
              </div>
              <div className="checkerboard-bg rounded-lg border border-[var(--fl-rim)] p-2 h-56 flex items-center justify-center">
                <canvas
                  ref={rawPreviewRef}
                  data-testid="texture-source-preview"
                  width={texWidth}
                  height={texHeight}
                  className="max-w-full max-h-52 w-52 h-52 object-contain border border-white/[0.12]"
                  style={{ imageRendering: activeTexture.filterMode === 'nearest' ? 'pixelated' : 'auto' }}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] text-[var(--fl-muted)] font-medium">
                In-Game Color-Shifted Preview
              </div>
              <div className="rounded-lg border border-[var(--fl-rim)] bg-[var(--fl-well)] p-2 h-56 flex items-center justify-center">
                <canvas
                  ref={shiftedPreviewRef}
                  data-testid="texture-shifted-preview"
                  width={texWidth}
                  height={texHeight}
                  className="max-w-full max-h-52 w-52 h-52 object-contain border border-[var(--fl-rim)]"
                  style={{ imageRendering: activeTexture.filterMode === 'nearest' ? 'pixelated' : 'auto' }}
                />
              </div>
            </div>
          </div>

          {/* Palette Mapping + Filter Controls */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-[var(--fl-rim)] text-xs">
            <div className="flex flex-wrap items-center gap-3 text-[var(--fl-text-secondary)]">
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px]">
                <span className="w-3 h-3 rounded-sm border border-white/20" style={{ backgroundColor: RIVALS_BASE_HEX }} />
                Base {RIVALS_BASE_HEX}
              </span>
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px]">
                <span className="w-3 h-3 rounded-sm border border-white/20" style={{ backgroundColor: RIVALS_PATTERN_HEX }} />
                Pattern {RIVALS_PATTERN_HEX}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isNone}
                onClick={() =>
                  onUpdateFilter(
                    activeTexture.id,
                    activeTexture.filterMode === 'nearest' ? 'linear' : 'nearest',
                  )
                }
                className="px-2.5 py-1 fl-btn-secondary disabled:opacity-40 text-xs cursor-pointer"
              >
                Filter: {activeTexture.filterMode === 'nearest' ? 'Nearest' : 'Linear'}
              </button>

              <button
                type="button"
                onClick={() => setShowShifted((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 fl-btn-secondary text-xs cursor-pointer"
              >
                <Eye className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
                {showShifted ? 'Shifted View' : 'Raw View'}
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
