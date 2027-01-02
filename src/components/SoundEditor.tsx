import { PRESETS_BY_SLOT } from '../utils/soundPresets';
import { loadFileSound } from '../utils/fileSounds';
import { fileName, inDesktop, pickFiles, pickPaths, readPath } from '../utils/filePicker';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, Link2, Pencil, Play, Trash2, Upload, Volume2, VolumeX, X } from 'lucide-react';
import type { CustomSoundPreset, SoundPresetId, SoundSlotConfig, SoundSlotId } from '../types/studio';
import { fetchExternalAsset } from '../utils/desktopBridge';
import { parseAssetSourceInput, sanitizeImportedName } from '../utils/externalAsset';
import {
  decodeAudioBufferSafe,
  encodeWavBytes,
  loadBuiltinPresetAudio,
  processSamples,
  synthesizePresetSamples, isBuiltinSound } from '../utils/wavEncoder';

interface SoundEditorProps {
  title: string;
  sounds: SoundSlotConfig[];
  customPresets: CustomSoundPreset[];
  onUpdateSound: (id: SoundSlotId, patch: Partial<SoundSlotConfig>) => void;
  onAddCustomPreset: (preset: CustomSoundPreset) => void;
  onRenameCustomPreset: (id: string, nextName: string) => void;
  onDeleteCustomPreset: (id: string) => void;
}

const MAX_SECONDS = 8;

function shorten(audio: { samples: Float32Array; sampleRate: number }) {
  return { ...audio, samples: audio.samples.slice(0, MAX_SECONDS * audio.sampleRate) };
}

export function SoundEditor({
  title,
  sounds,
  customPresets,
  onUpdateSound,
  onAddCustomPreset,
  onRenameCustomPreset,
  onDeleteCustomPreset,
}: SoundEditorProps) {
  const [selectedId, setSelectedId] = useState<SoundSlotId>(sounds[0].id);
  const [isPlaying, setIsPlaying] = useState(false);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [sourceInput, setSourceInput] = useState('');
  const [importingSource, setImportingSource] = useState(false);
  const [importFeedback, setImportFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const waveformCanvasRef = useRef<HTMLCanvasElement>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const activeSlot = sounds.find((s) => s.id === selectedId) ?? sounds[0];
  const isNone = !activeSlot.enabled || activeSlot.presetId === 'none';

  // Waveform and playback for a file on disk; the game gets the file itself.
  const isFile = activeSlot.presetId === 'file';
  const [fileAudio, setFileAudio] = useState<{ path: string; samples: Float32Array; sampleRate: number } | null>(null);
  useEffect(() => {
    const path = activeSlot.filePath;
    if (!isFile || !path) return;
    let active = true;
    loadFileSound(path)
      .then((audio) => active && setFileAudio({ path, ...audio }))
      .catch((err) => active && setImportFeedback({ ok: false, text: String(err) }));
    return () => {
      active = false;
    };
  }, [isFile, activeSlot.filePath]);
  const preview = isFile && fileAudio?.path === activeSlot.filePath ? fileAudio : null;
  const previewRate = preview?.sampleRate ?? activeSlot.sampleRate;

  const processedSamples = useMemo(() => {
    if (activeSlot.presetId === 'file' && !preview) return new Float32Array(1);
    const raw = preview
      ? preview.samples
      :
      activeSlot.customSamples ??
      synthesizePresetSamples(activeSlot.presetId, activeSlot.sampleRate);
    return processSamples(
      raw,
      activeSlot.pitch,
      activeSlot.gain,
      activeSlot.trimStart,
      activeSlot.trimEnd,
    );
  }, [activeSlot, preview]);

  useEffect(() => {
    const canvas = waveformCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#0d0d0f';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.moveTo(0, h * 0.25);
    ctx.lineTo(w, h * 0.25);
    ctx.moveTo(0, h * 0.75);
    ctx.lineTo(w, h * 0.75);
    ctx.stroke();

    if (isNone || activeSlot.presetId === 'silent' || activeSlot.presetId === 'asset') {
      ctx.fillStyle = 'rgba(124,132,153,0.85)';
      ctx.font = '12px JetBrains Mono, monospace';
      ctx.fillText(
        activeSlot.presetId === 'asset' && activeSlot.enabled
          ? `Roblox sound ${activeSlot.assetId} (no preview)`
          : activeSlot.presetId === 'silent' && activeSlot.enabled
          ? 'Stripped (Silent Output)'
          : 'Original game sound',
        16,
        h / 2 - 10,
      );
      return;
    }

    const barCount = 96;
    const step = Math.max(1, Math.floor(processedSamples.length / barCount));
    const barW = w / barCount;

    for (let i = 0; i < barCount; i++) {
      let peak = 0;
      const start = i * step;
      for (let j = 0; j < step && start + j < processedSamples.length; j++) {
        peak = Math.max(peak, Math.abs(processedSamples[start + j]));
      }
      const barH = Math.max(2, peak * (h * 0.82));
      ctx.fillStyle = isPlaying ? '#ffffff' : 'rgba(212, 212, 216, 0.72)';
      ctx.fillRect(i * barW + 1, (h - barH) / 2, Math.max(2, barW - 2), barH);
    }
  }, [processedSamples, isNone, activeSlot.enabled, activeSlot.presetId, isPlaying]);

  const handleSelectPreset = async (presetId: SoundPresetId) => {
    const slotId = activeSlot.id;
    if (presetId === 'none') {
      onUpdateSound(slotId, {
        enabled: false,
        presetId: 'none',
        customSamples: undefined,
        customName: undefined,
      });
      return;
    }

    onUpdateSound(slotId, {
      enabled: true,
      presetId,
      customSamples: undefined,
      customName: undefined,
      trimStart: 0,
      trimEnd: 1,
    });

    if (isBuiltinSound(presetId)) {
      const decoded = await loadBuiltinPresetAudio(presetId);
      if (decoded) {
        onUpdateSound(slotId, {
          enabled: true,
          presetId,
          customSamples: decoded.samples,
          sampleRate: decoded.sampleRate,
          customName: undefined,
        });
      }
    }
  };

  const handleToggleSlot = async (slot: SoundSlotConfig) => {
    if (slot.enabled) {
      onUpdateSound(slot.id, { enabled: false });
      return;
    }
    const nextPreset: SoundPresetId = slot.presetId === 'none' ? PRESETS_BY_SLOT[slot.id][1].id : slot.presetId;
    onUpdateSound(slot.id, { enabled: true, presetId: nextPreset });
    if (isBuiltinSound(nextPreset) && !slot.customSamples) {
      const decoded = await loadBuiltinPresetAudio(nextPreset);
      if (decoded) {
        onUpdateSound(slot.id, {
          enabled: true,
          presetId: nextPreset,
          customSamples: decoded.samples,
          sampleRate: decoded.sampleRate,
        });
      }
    }
  };

  const handlePlayPreview = async () => {
    if (isNone || activeSlot.presetId === 'silent' || activeSlot.presetId === 'asset') return;
    try {
      const ctx = audioCtxRef.current ?? new AudioContext();
      audioCtxRef.current = ctx;
      if (ctx.state === 'suspended') await ctx.resume();

      const buffer = ctx.createBuffer(1, processedSamples.length, previewRate);
      buffer.getChannelData(0).set(processedSamples);

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      setIsPlaying(true);
      src.onended = () => setIsPlaying(false);
      src.start();
    } catch {
      setIsPlaying(false);
    }
  };

  const handleSelectCustomPreset = (preset: CustomSoundPreset) => {
    onUpdateSound(activeSlot.id, {
      enabled: true,
      presetId: 'osu-hitsound',
      customName: preset.name,
      customSamples: preset.samples,
      sampleRate: preset.sampleRate,
      trimStart: 0,
      trimEnd: 1,
    });
  };

  const handleChooseFile = async () => {
    setImportFeedback(null);
    try {
      if (!inDesktop()) {
        const [file] = await pickFiles('audio');
        return void (await handleUploadAudio(file));
      }
      const [path] = await pickPaths('audio');
      if (!path) return;
      if (/\.(mp3|ogg)$/i.test(path)) {
        onUpdateSound(activeSlot.id, {
          enabled: true,
          presetId: 'file',
          filePath: path,
          customName: fileName(path),
          customSamples: undefined,
        });
        setImportFeedback({ ok: true, text: `${activeSlot.label} will use ${path}. Press Apply.` });
        return;
      }
      // The game plays MP3 and OGG, so anything else is converted.
      await handleUploadAudio(await readPath(path));
    } catch (err) {
      setImportFeedback({ ok: false, text: String(err) });
    }
  };

  const handleUploadAudio = async (file?: File) => {
    if (!file) return;
    setImportFeedback(null);
    try {
      const arrayBuf = await file.arrayBuffer();
      const decoded = shorten(await decodeAudioBufferSafe(arrayBuf));
      const cleanName = file.name.replace(/\.[^.]+$/, '') || 'Custom Sound';
      const preset: CustomSoundPreset = {
        id: `custom-sfx-${Date.now()}`,
        name: cleanName,
        samples: decoded.samples,
        sampleRate: decoded.sampleRate,
      };
      onAddCustomPreset(preset);
      onUpdateSound(activeSlot.id, {
        enabled: true,
        presetId: 'osu-hitsound',
        customName: cleanName,
        customSamples: decoded.samples,
        sampleRate: decoded.sampleRate,
        trimStart: 0,
        trimEnd: 1,
      });
      setImportFeedback({ ok: true, text: `"${cleanName}" added. Press Apply.` });
    } catch {
      setImportFeedback({
        ok: false,
        text: 'Could not decode uploaded file as WAV, OGG, MP3, or FLAC audio.',
      });
    } finally {
    }
  };

  const handleImportFromSource = async () => {
    const parsed = parseAssetSourceInput(sourceInput);
    if (parsed.kind === 'invalid') {
      setImportFeedback({ ok: false, text: parsed.error });
      return;
    }

    // Roblox no longer lets apps download audio by ID, so the game is pointed at it instead.
    if (parsed.kind === 'roblox') {
      onUpdateSound(activeSlot.id, {
        enabled: true,
        presetId: 'asset',
        assetId: parsed.id,
        customName: `Roblox ${parsed.id}`,
        customSamples: undefined,
      });
      setSourceInput('');
      setImportFeedback({ ok: true, text: `${activeSlot.label} will use sound ${parsed.id}. Press Apply.` });
      return;
    }

    setImportingSource(true);
    setImportFeedback(null);
    try {
      const fetched = await fetchExternalAsset(sourceInput);
      const buf = fetched.bytes.buffer.slice(
        fetched.bytes.byteOffset,
        fetched.bytes.byteOffset + fetched.bytes.byteLength,
      ) as ArrayBuffer;
      const decoded = await decodeAudioBufferSafe(buf).catch(() => {
        throw new Error('Fetched file is not a valid WAV, OGG, MP3, or FLAC audio file.');
      });
      decoded.samples = shorten(decoded).samples;
      const cleanName = sanitizeImportedName(fetched.filename, 'Imported sound');

      const preset: CustomSoundPreset = {
        id: `custom-sfx-${Date.now()}`,
        name: cleanName,
        samples: decoded.samples,
        sampleRate: decoded.sampleRate,
      };
      onAddCustomPreset(preset);
      onUpdateSound(activeSlot.id, {
        enabled: true,
        presetId: 'osu-hitsound',
        customName: cleanName,
        customSamples: decoded.samples,
        sampleRate: decoded.sampleRate,
        trimStart: 0,
        trimEnd: 1,
      });
      setSourceInput('');
      setImportFeedback({
        ok: true,
        text: `"${cleanName}" added to ${activeSlot.label}. Press Apply.`,
      });
    } catch (err) {
      setImportFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Failed to import sound from ID or link.',
      });
    } finally {
      setImportingSource(false);
    }
  };

  const handleExportWav = () => {
    const wav = encodeWavBytes(processedSamples, activeSlot.sampleRate);
    const blob = new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flint_${activeSlot.id}.wav`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const durationMs = Math.round((processedSamples.length / previewRate) * 1000);
  const presetDisplay = (p: SoundPresetId) => Object.values(PRESETS_BY_SLOT).flat().find((x) => x.id === p)?.label ?? p;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      {/* Left: Sound Slots & DSP Controls */}
      <div className="lg:col-span-5 flex flex-col gap-4">
        <section aria-labelledby="sound-slots-heading" className="fl-panel p-4">
          <h2 id="sound-slots-heading" className="text-sm font-semibold text-[var(--fl-text)] mb-3">
            Sounds
          </h2>
          <div className="space-y-1.5">
            {sounds.map((slot) => {
              const selected = slot.id === activeSlot.id;
              const slotActive = slot.enabled && slot.presetId !== 'none';
              return (
                <div
                  key={slot.id}
                  className={`flex items-center justify-between gap-2 rounded-lg p-2.5 border transition-colors ${
                    selected
                      ? 'bg-[var(--fl-accent-soft)] border-[var(--fl-accent-rim)]'
                      : 'bg-[var(--fl-well)] border-[var(--fl-rim)] hover:border-[var(--fl-rim-strong)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(slot.id)}
                    className="flex-1 text-left min-w-0 cursor-pointer"
                  >
                    <div className={`text-xs font-medium truncate ${selected ? 'text-[var(--fl-accent)]' : 'text-[var(--fl-text)]'}`}>
                      {slot.label}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-[var(--fl-muted)] truncate mt-0.5">
                      {slot.customName || presetDisplay(slot.presetId)}
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label={`${slotActive ? 'Disable' : 'Enable'} ${slot.label}`}
                    onClick={() => handleToggleSlot(slot)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      slotActive ? 'fl-btn-primary' : 'fl-btn-secondary text-[var(--fl-muted)]'
                    }`}
                  >
                    {slotActive ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
                    {slotActive ? 'On' : 'Off'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>

        <section aria-labelledby="sound-dsp-heading" className="fl-panel p-4 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 id="sound-dsp-heading" className="text-sm font-semibold text-[var(--fl-text)]">
              Sound
            </h2>
            <div>
              <button
                type="button"
                onClick={handleChooseFile}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 fl-btn-secondary text-xs cursor-pointer whitespace-nowrap shrink-0"
              >
                <Upload className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
                Choose file
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="sound-source-input" className="block text-[11px] text-[var(--fl-muted)]">
              Or paste a link or Roblox asset ID
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Link2 className="w-3.5 h-3.5 text-[var(--fl-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="sound-source-input"
                  data-testid="sound-source-input"
                  type="text"
                  value={sourceInput}
                  onChange={(e) => setSourceInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !importingSource) {
                      handleImportFromSource();
                    }
                  }}
                  placeholder="rbxassetid://123456 or https://github.com/..."
                  className="w-full fl-input pl-8 pr-2.5 py-1.5 text-xs font-mono"
                />
              </div>
              <button
                type="button"
                data-testid="sound-source-import-btn"
                disabled={importingSource}
                onClick={handleImportFromSource}
                className="px-3 py-1.5 fl-btn-secondary disabled:opacity-50 text-xs whitespace-nowrap shrink-0 cursor-pointer"
              >
                {importingSource ? 'Loading...' : 'Import'}
              </button>
            </div>
            {importFeedback && (
              <p
                data-testid="sound-source-feedback"
                className={`text-[11px] font-mono ${
                  importFeedback.ok ? 'text-[var(--fl-text-secondary)]' : 'text-[#e6b450]'
                }`}
              >
                {importFeedback.text}
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {/* NONE strictly first */}
            {(() => {
              const nonePreset = PRESETS_BY_SLOT[activeSlot.id][0];
              const noneActive = isNone && !activeSlot.customName;
              return (
                <button
                  key={nonePreset.id}
                  type="button"
                  onClick={() => handleSelectPreset(nonePreset.id)}
                  className={`px-2.5 py-2 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                    noneActive
                      ? 'bg-[var(--fl-accent-soft)] border-[var(--fl-accent-rim)] text-[var(--fl-accent)]'
                      : 'bg-[var(--fl-well)] border-[var(--fl-rim)] text-[var(--fl-text-secondary)] hover:border-[var(--fl-rim-strong)] hover:text-[var(--fl-text)]'
                  }`}
                >
                  {nonePreset.label}
                </button>
              );
            })()}

            {/* User uploaded custom presets */}
            {customPresets.map((cp) => {
              const active = activeSlot.enabled && activeSlot.customName === cp.name;
              const isEditing = editingPresetId === cp.id;
              return (
                <div
                  key={cp.id}
                  className={`px-2 py-1.5 rounded-lg border transition-colors flex items-center justify-between gap-1 ${
                    active
                      ? 'bg-[var(--fl-accent-soft)] border-[var(--fl-accent-rim)] text-[var(--fl-accent)]'
                      : 'bg-[var(--fl-well)] border-[var(--fl-rim)] text-[var(--fl-text-secondary)] hover:border-[var(--fl-rim-strong)]'
                  }`}
                >
                  {isEditing ? (
                    <div className="flex items-center gap-1 w-full">
                      <input
                        type="text"
                        aria-label={`Rename sound ${cp.name}`}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            onRenameCustomPreset(cp.id, editDraft);
                            setEditingPresetId(null);
                          } else if (e.key === 'Escape') {
                            setEditingPresetId(null);
                          }
                        }}
                        autoFocus
                        className="w-full min-w-0 fl-input px-1.5 py-0.5 text-xs"
                      />
                      <button
                        type="button"
                        aria-label={`Save name for ${cp.name}`}
                        onClick={() => {
                          onRenameCustomPreset(cp.id, editDraft);
                          setEditingPresetId(null);
                        }}
                        className="p-0.5 fl-btn-primary cursor-pointer shrink-0"
                      >
                        <Check className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Cancel renaming ${cp.name}`}
                        onClick={() => setEditingPresetId(null)}
                        className="p-0.5 fl-btn-secondary cursor-pointer shrink-0"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => handleSelectCustomPreset(cp)}
                        className="text-left text-xs font-medium truncate flex-1 cursor-pointer"
                      >
                        {cp.name}
                      </button>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          aria-label={`Rename ${cp.name}`}
                          title="Rename custom sound"
                          onClick={() => {
                            setEditingPresetId(cp.id);
                            setEditDraft(cp.name);
                          }}
                          className="p-1 rounded hover:bg-white/[0.06] text-[var(--fl-muted)] hover:text-[var(--fl-text)] cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete ${cp.name}`}
                          title="Delete custom sound"
                          onClick={() => onDeleteCustomPreset(cp.id)}
                          className="p-1 rounded hover:bg-red-500/15 text-[var(--fl-muted)] hover:text-red-300 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}

            {/* Built-in presets */}
            {PRESETS_BY_SLOT[activeSlot.id].slice(1).map((preset) => {
              const active = !activeSlot.customName && activeSlot.enabled && activeSlot.presetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handleSelectPreset(preset.id)}
                  className={`px-2.5 py-2 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-[var(--fl-accent-soft)] border-[var(--fl-accent-rim)] text-[var(--fl-accent)]'
                      : 'bg-[var(--fl-well)] border-[var(--fl-rim)] text-[var(--fl-text-secondary)] hover:border-[var(--fl-rim-strong)] hover:text-[var(--fl-text)]'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
            <button
              type="button"
              onClick={handleChooseFile}
              className={`px-2.5 py-2 rounded-lg text-xs font-medium border cursor-pointer ${
                activeSlot.enabled && (isFile || activeSlot.customName)
                  ? 'bg-[var(--fl-accent-soft)] border-[var(--fl-accent-rim)] text-[var(--fl-accent)]'
                  : 'bg-[var(--fl-well)] border-[var(--fl-rim)] text-[var(--fl-text-secondary)] hover:border-[var(--fl-rim-strong)]'
              }`}
            >
              Custom
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-[var(--fl-rim)]">
            <div>
              <div className="flex justify-between text-xs mb-1">
                <label htmlFor="snd-pitch" className="text-[var(--fl-text-secondary)]">Pitch Shift</label>
                <span className="font-mono tabular-nums text-[var(--fl-text)]">{activeSlot.pitch.toFixed(2)}x</span>
              </div>
              <input
                id="snd-pitch"
                type="range"
                min={0.5}
                max={2.0}
                step={0.05}
                disabled={isNone || activeSlot.presetId === 'asset'}
                value={activeSlot.pitch}
                onChange={(e) => onUpdateSound(activeSlot.id, { pitch: Number(e.target.value) })}
                className="w-full cursor-pointer disabled:opacity-40"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <label htmlFor="snd-gain" className="text-[var(--fl-text-secondary)]">Volume</label>
                <span className="font-mono tabular-nums text-[var(--fl-text)]">{Math.round(activeSlot.gain * 100)}%</span>
              </div>
              <input
                id="snd-gain"
                type="range"
                min={0}
                max={2.0}
                step={0.05}
                disabled={isNone || activeSlot.presetId === 'asset'}
                value={activeSlot.gain}
                onChange={(e) => onUpdateSound(activeSlot.id, { gain: Number(e.target.value) })}
                className="w-full cursor-pointer disabled:opacity-40"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <label htmlFor="snd-trim-start" className="text-[var(--fl-text-secondary)]">Trim Start</label>
                <span className="font-mono tabular-nums text-[var(--fl-text)]">{Math.round(activeSlot.trimStart * 100)}%</span>
              </div>
              <input
                id="snd-trim-start"
                type="range"
                min={0}
                max={0.8}
                step={0.02}
                disabled={isNone || activeSlot.presetId === 'asset'}
                value={activeSlot.trimStart}
                onChange={(e) =>
                  onUpdateSound(activeSlot.id, {
                    trimStart: Math.min(Number(e.target.value), activeSlot.trimEnd - 0.05),
                  })
                }
                className="w-full cursor-pointer disabled:opacity-40"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <label htmlFor="snd-trim-end" className="text-[var(--fl-text-secondary)]">Trim End</label>
                <span className="font-mono tabular-nums text-[var(--fl-text)]">{Math.round(activeSlot.trimEnd * 100)}%</span>
              </div>
              <input
                id="snd-trim-end"
                type="range"
                min={0.1}
                max={1.0}
                step={0.02}
                disabled={isNone || activeSlot.presetId === 'asset'}
                value={activeSlot.trimEnd}
                onChange={(e) =>
                  onUpdateSound(activeSlot.id, {
                    trimEnd: Math.max(Number(e.target.value), activeSlot.trimStart + 0.05),
                  })
                }
                className="w-full cursor-pointer disabled:opacity-40"
              />
            </div>
          </div>

          <div className="pt-3 border-t border-[var(--fl-rim)] space-y-1.5">
            <label htmlFor="snd-target-id" className="block text-xs font-medium text-[var(--fl-text-secondary)]">
              Sound asset IDs (comma separated)
            </label>
            <input
              id="snd-target-id"
              type="text"
              value={activeSlot.targetAssetIds.join(', ')}
              onChange={(e) =>
                onUpdateSound(activeSlot.id, {
                  targetAssetIds: e.target.value
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
              className="w-full fl-input px-3 py-1.5 text-xs font-mono"
            />
          </div>
        </section>
      </div>

      {/* Right: Real-Time Audio Waveform Monitor */}
      <div className="lg:col-span-7 fl-panel p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[var(--fl-text)]">
              {activeSlot.label}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePlayPreview}
              disabled={isNone || activeSlot.presetId === 'silent' || activeSlot.presetId === 'asset'}
              className="inline-flex items-center gap-2 px-3.5 py-2 fl-btn-primary disabled:opacity-40 text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              Play
            </button>
            <button
              type="button"
              onClick={handleExportWav}
              disabled={isNone || activeSlot.presetId === 'asset' || isFile}
              className="inline-flex items-center gap-1.5 px-3 py-2 fl-btn-secondary disabled:opacity-40 text-xs cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5 text-[var(--fl-muted)]" />
              Export WAV
            </button>
          </div>
        </div>

        <div className="rounded-xl overflow-hidden border border-[var(--fl-rim)] bg-[var(--fl-well)]">
          <canvas
            ref={waveformCanvasRef}
            data-testid="sound-waveform-canvas"
            width={720}
            height={260}
            className="w-full h-[260px]"
          />
        </div>
      </div>
    </div>
  );
}
