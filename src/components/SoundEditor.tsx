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
  synthesizePresetSamples,
} from '../utils/wavEncoder';

interface SoundEditorProps {
  sounds: SoundSlotConfig[];
  customPresets: CustomSoundPreset[];
  onUpdateSound: (id: SoundSlotId, patch: Partial<SoundSlotConfig>) => void;
  onAddCustomPreset: (preset: CustomSoundPreset) => void;
  onRenameCustomPreset: (id: string, nextName: string) => void;
  onDeleteCustomPreset: (id: string) => void;
}

const SOUND_PRESETS: Array<{ id: SoundPresetId; label: string }> = [
  { id: 'none', label: 'NONE' },
  { id: 'osu-hitsound', label: 'Osu! Hitsound' },
  { id: 'minecraft-hitsound', label: 'Minecraft Hitsound' },
  { id: 'steel-dink', label: 'Steel Dink' },
  { id: 'mech-tick', label: 'Mechanical Tick' },
  { id: 'glass-ping', label: 'Glass Ping' },
  { id: 'sub-thump', label: 'Sub Thump' },
  { id: 'silent', label: 'Strip (Silent)' },
];

export function SoundEditor({
  sounds,
  customPresets,
  onUpdateSound,
  onAddCustomPreset,
  onRenameCustomPreset,
  onDeleteCustomPreset,
}: SoundEditorProps) {
  const [selectedId, setSelectedId] = useState<SoundSlotId>('hitmarker');
  const [isPlaying, setIsPlaying] = useState(false);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [sourceInput, setSourceInput] = useState('');
  const [importingSource, setImportingSource] = useState(false);
  const [importFeedback, setImportFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const waveformCanvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const activeSlot = sounds.find((s) => s.id === selectedId) ?? sounds[0];
  const isNone = !activeSlot.enabled || activeSlot.presetId === 'none';

  const processedSamples = useMemo(() => {
    const raw =
      activeSlot.customSamples ??
      synthesizePresetSamples(activeSlot.presetId, activeSlot.sampleRate);
    return processSamples(
      raw,
      activeSlot.pitch,
      activeSlot.gain,
      activeSlot.trimStart,
      activeSlot.trimEnd,
    );
  }, [activeSlot]);

  useEffect(() => {
    const canvas = waveformCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#09090B';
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

    if (isNone || activeSlot.presetId === 'silent') {
      ctx.fillStyle = 'rgba(161,161,170,0.75)';
      ctx.font = '12px JetBrains Mono, monospace';
      ctx.fillText(
        activeSlot.presetId === 'silent' && activeSlot.enabled
          ? 'Stripped (Silent Output)'
          : 'NONE — Vanilla Roblox Sound Untouched',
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
      ctx.fillStyle = isPlaying ? '#ffffff' : '#d4d4d8';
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

    if (presetId === 'osu-hitsound' || presetId === 'minecraft-hitsound') {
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
    const nextPreset: SoundPresetId = slot.presetId === 'none' ? 'osu-hitsound' : slot.presetId;
    onUpdateSound(slot.id, { enabled: true, presetId: nextPreset });
    if ((nextPreset === 'osu-hitsound' || nextPreset === 'minecraft-hitsound') && !slot.customSamples) {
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
    if (isNone || activeSlot.presetId === 'silent') return;
    try {
      const ctx = audioCtxRef.current ?? new AudioContext();
      audioCtxRef.current = ctx;
      if (ctx.state === 'suspended') await ctx.resume();

      const buffer = ctx.createBuffer(1, processedSamples.length, activeSlot.sampleRate);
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

  const handleUploadAudio = async (file?: File) => {
    if (!file) return;
    setImportFeedback(null);
    try {
      const arrayBuf = await file.arrayBuffer();
      const decoded = await decodeAudioBufferSafe(arrayBuf);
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
      setImportFeedback({ ok: true, text: `Loaded local audio preset "${cleanName}".` });
    } catch {
      setImportFeedback({
        ok: false,
        text: 'Could not decode uploaded file as WAV, OGG, MP3, or FLAC audio.',
      });
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleImportFromSource = async () => {
    const parsed = parseAssetSourceInput(sourceInput);
    if (parsed.kind === 'invalid') {
      setImportFeedback({ ok: false, text: parsed.error });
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
      const cleanName =
        parsed.kind === 'roblox'
          ? `Roblox #${parsed.id}`
          : sanitizeImportedName(fetched.filename, 'Imported SFX');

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
        text: `Imported "${cleanName}" onto ${activeSlot.label}.`,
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

  const durationMs = Math.round((processedSamples.length / activeSlot.sampleRate) * 1000);
  const presetDisplay = (p: SoundPresetId) => SOUND_PRESETS.find((x) => x.id === p)?.label ?? p;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      {/* Left: Sound Slots & DSP Controls */}
      <div className="lg:col-span-5 flex flex-col gap-4">
        <section aria-labelledby="sound-slots-heading" className="rounded-xl bg-[#161618] border border-white/[0.08] p-4">
          <h2 id="sound-slots-heading" className="text-sm font-semibold text-white mb-3">
            RIVALS Audio Slots
          </h2>
          <div className="space-y-2">
            {sounds.map((slot) => {
              const selected = slot.id === activeSlot.id;
              const slotActive = slot.enabled && slot.presetId !== 'none';
              return (
                <div
                  key={slot.id}
                  className={`flex items-center justify-between gap-2 rounded-lg p-3 border transition-colors ${
                    selected
                      ? 'bg-white/[0.08] border-zinc-300'
                      : 'bg-[#0D0D0F] border-white/[0.08] hover:border-white/[0.2]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(slot.id)}
                    className="flex-1 text-left min-w-0 cursor-pointer"
                  >
                    <div className="text-xs font-semibold text-zinc-100 truncate">{slot.label}</div>
                    <div className="text-[11px] font-mono tabular-nums text-zinc-400 truncate">
                      ID {slot.targetAssetIds.join(', ')} · {slot.customName || presetDisplay(slot.presetId)}
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label={`${slotActive ? 'Disable' : 'Enable'} ${slot.label}`}
                    onClick={() => handleToggleSlot(slot)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      slotActive
                        ? 'bg-zinc-100 text-zinc-950 font-semibold'
                        : 'bg-[#1E1E22] text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    {slotActive ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
                    {slotActive ? 'Active' : 'NONE'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>

        <section aria-labelledby="sound-dsp-heading" className="rounded-xl bg-[#161618] border border-white/[0.08] p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 id="sound-dsp-heading" className="text-sm font-semibold text-white">
              Sound Preset and DSP
            </h2>
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/wav,audio/ogg,audio/mpeg,audio/*"
                className="hidden"
                onChange={(e) => handleUploadAudio(e.target.files?.[0])}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] border border-white/[0.08] text-xs font-medium text-zinc-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Upload className="w-3.5 h-3.5 text-zinc-300" />
                Upload Audio
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="sound-source-input" className="block text-[11px] text-zinc-400">
              Import by Roblox Asset ID or Direct Link (GitHub / WAV / OGG / MP3)
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Link2 className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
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
                  className="w-full rounded-lg bg-[#0D0D0F] border border-white/[0.1] pl-8 pr-2.5 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-400"
                />
              </div>
              <button
                type="button"
                data-testid="sound-source-import-btn"
                disabled={importingSource}
                onClick={handleImportFromSource}
                className="px-3 py-1.5 rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-50 text-xs font-semibold text-zinc-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {importingSource ? 'Loading...' : 'Import'}
              </button>
            </div>
            {importFeedback && (
              <p
                data-testid="sound-source-feedback"
                className={`text-[11px] font-mono ${
                  importFeedback.ok ? 'text-zinc-300' : 'text-amber-300'
                }`}
              >
                {importFeedback.text}
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {/* NONE strictly first */}
            {(() => {
              const nonePreset = SOUND_PRESETS[0];
              const noneActive = isNone && !activeSlot.customName;
              return (
                <button
                  key={nonePreset.id}
                  type="button"
                  onClick={() => handleSelectPreset(nonePreset.id)}
                  className={`px-2.5 py-2 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                    noneActive
                      ? 'bg-white/[0.08] border-zinc-300 text-zinc-100'
                      : 'bg-[#0D0D0F] border-white/[0.08] text-zinc-300 hover:border-white/[0.2]'
                  }`}
                >
                  {nonePreset.label}
                </button>
              );
            })()}

            {/* User uploaded custom presets with Rename & Delete */}
            {customPresets.map((cp) => {
              const active = activeSlot.enabled && activeSlot.customName === cp.name;
              const isEditing = editingPresetId === cp.id;
              return (
                <div
                  key={cp.id}
                  className={`px-2 py-1.5 rounded-lg border transition-colors flex items-center justify-between gap-1 ${
                    active
                      ? 'bg-white/[0.08] border-zinc-300 text-zinc-100'
                      : 'bg-[#0D0D0F] border-white/[0.08] text-zinc-300 hover:border-white/[0.2]'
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
                        className="w-full min-w-0 rounded bg-[#0D0D0F] border border-zinc-400 px-1.5 py-0.5 text-xs text-white focus:outline-none"
                      />
                      <button
                        type="button"
                        aria-label={`Save name for ${cp.name}`}
                        onClick={() => {
                          onRenameCustomPreset(cp.id, editDraft);
                          setEditingPresetId(null);
                        }}
                        className="p-0.5 rounded bg-zinc-100 hover:bg-white text-zinc-950 cursor-pointer shrink-0"
                      >
                        <Check className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Cancel renaming ${cp.name}`}
                        onClick={() => setEditingPresetId(null)}
                        className="p-0.5 rounded bg-[#1E1E22] text-zinc-300 cursor-pointer shrink-0"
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
                          className="p-1 rounded hover:bg-white/[0.08] text-zinc-400 hover:text-zinc-100 cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete ${cp.name}`}
                          title="Delete custom sound"
                          onClick={() => onDeleteCustomPreset(cp.id)}
                          className="p-1 rounded hover:bg-red-500/20 text-zinc-400 hover:text-red-300 cursor-pointer"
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
            {SOUND_PRESETS.slice(1).map((preset) => {
              const active = !activeSlot.customName && activeSlot.enabled && activeSlot.presetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handleSelectPreset(preset.id)}
                  className={`px-2.5 py-2 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'bg-white/[0.08] border-zinc-300 text-zinc-100'
                      : 'bg-[#0D0D0F] border-white/[0.08] text-zinc-300 hover:border-white/[0.2]'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
            <div>
              <div className="flex justify-between text-xs mb-1">
                <label htmlFor="snd-pitch" className="text-zinc-400">Pitch Shift</label>
                <span className="font-mono tabular-nums text-zinc-200">{activeSlot.pitch.toFixed(2)}x</span>
              </div>
              <input
                id="snd-pitch"
                type="range"
                min={0.5}
                max={2.0}
                step={0.05}
                disabled={isNone}
                value={activeSlot.pitch}
                onChange={(e) => onUpdateSound(activeSlot.id, { pitch: Number(e.target.value) })}
                className="w-full accent-zinc-200 cursor-pointer disabled:opacity-40"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <label htmlFor="snd-gain" className="text-zinc-400">Output Gain</label>
                <span className="font-mono tabular-nums text-zinc-200">{Math.round(activeSlot.gain * 100)}%</span>
              </div>
              <input
                id="snd-gain"
                type="range"
                min={0.1}
                max={2.0}
                step={0.05}
                disabled={isNone}
                value={activeSlot.gain}
                onChange={(e) => onUpdateSound(activeSlot.id, { gain: Number(e.target.value) })}
                className="w-full accent-zinc-200 cursor-pointer disabled:opacity-40"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <label htmlFor="snd-trim-start" className="text-zinc-400">Trim Start</label>
                <span className="font-mono tabular-nums text-zinc-200">{Math.round(activeSlot.trimStart * 100)}%</span>
              </div>
              <input
                id="snd-trim-start"
                type="range"
                min={0}
                max={0.8}
                step={0.02}
                disabled={isNone}
                value={activeSlot.trimStart}
                onChange={(e) =>
                  onUpdateSound(activeSlot.id, {
                    trimStart: Math.min(Number(e.target.value), activeSlot.trimEnd - 0.05),
                  })
                }
                className="w-full accent-zinc-200 cursor-pointer disabled:opacity-40"
              />
            </div>

            <div>
              <div className="flex justify-between text-xs mb-1">
                <label htmlFor="snd-trim-end" className="text-zinc-400">Trim End</label>
                <span className="font-mono tabular-nums text-zinc-200">{Math.round(activeSlot.trimEnd * 100)}%</span>
              </div>
              <input
                id="snd-trim-end"
                type="range"
                min={0.1}
                max={1.0}
                step={0.02}
                disabled={isNone}
                value={activeSlot.trimEnd}
                onChange={(e) =>
                  onUpdateSound(activeSlot.id, {
                    trimEnd: Math.max(Number(e.target.value), activeSlot.trimStart + 0.05),
                  })
                }
                className="w-full accent-zinc-200 cursor-pointer disabled:opacity-40"
              />
            </div>
          </div>

          <div className="pt-2 border-t border-white/[0.08] space-y-1.5">
            <label htmlFor="snd-target-id" className="block text-xs font-medium text-zinc-300">
              Target Roblox Sound Asset IDs (comma-separated)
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
              className="w-full rounded-lg bg-[#0D0D0F] border border-white/[0.1] px-3 py-1.5 text-xs font-mono text-zinc-200 focus:outline-none focus:border-zinc-400"
            />
          </div>
        </section>
      </div>

      {/* Right: Real-Time Audio Waveform Monitor */}
      <div className="lg:col-span-7 rounded-xl bg-[#161618] border border-white/[0.08] p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-white">
              Real-Time Audio Monitor: {activeSlot.label}
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              {activeSlot.description}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePlayPreview}
              disabled={isNone || activeSlot.presetId === 'silent'}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-100 hover:bg-white disabled:opacity-40 text-xs font-semibold text-zinc-950 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              Play Preview
            </button>
            <button
              type="button"
              onClick={handleExportWav}
              disabled={isNone}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1E1E22] hover:bg-[#27272C] disabled:opacity-40 border border-white/[0.08] text-xs font-medium text-zinc-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Export WAV
            </button>
          </div>
        </div>

        <div className="rounded-xl overflow-hidden border border-white/[0.1] bg-[#09090B]">
          <canvas
            ref={waveformCanvasRef}
            data-testid="sound-waveform-canvas"
            width={720}
            height={260}
            className="w-full h-[260px]"
          />
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1 border-t border-white/[0.08]">
          <div className="pt-2">
            <div className="text-xs text-zinc-400">Target Asset IDs</div>
            <div className="text-xs font-mono tabular-nums font-semibold text-zinc-100 mt-1 truncate">
              {activeSlot.targetAssetIds.join(', ')}
            </div>
          </div>
          <div className="pt-2">
            <div className="text-xs text-zinc-400">Duration</div>
            <div className="text-xs font-mono tabular-nums font-semibold text-zinc-100 mt-1">
              {isNone ? 'NONE' : `${durationMs} ms`}
            </div>
          </div>
          <div className="pt-2">
            <div className="text-xs text-zinc-400">Sample Rate</div>
            <div className="text-xs font-mono tabular-nums font-semibold text-zinc-100 mt-1">{activeSlot.sampleRate} Hz</div>
          </div>
          <div className="pt-2">
            <div className="text-xs text-zinc-400">Format</div>
            <div className="text-xs font-mono tabular-nums font-semibold text-zinc-100 mt-1">PCM 16-bit WAV</div>
          </div>
        </div>
      </div>
    </div>
  );
}
