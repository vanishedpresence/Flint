import type { SoundPresetId, SoundSlotConfig } from '../types/studio';

export const BUILTIN_SOUND_ASSET_URLS: Partial<Record<SoundPresetId, string>> = {
  'osu-hitsound': '/assets/sfx-osu-hitsound.wav',
  'minecraft-hitsound': '/assets/sfx-minecraft-hitsound.wav',
  neverlose: '/assets/sounds/neverlose.wav',
  'fortnite-dead': '/assets/sounds/fortnite-dead.wav',
  mambo: '/assets/sounds/mambo.mp3',
  'sata-andagi': '/assets/sounds/sata-andagi.mp3',
  'cs-go-headshot': '/assets/sounds/cs-go-headshot.mp3',
  'among-us-kill': '/assets/sounds/among-us-kill.mp3',
};

export const isBuiltinSound = (id: SoundPresetId) => id in BUILTIN_SOUND_ASSET_URLS;

export const INITIAL_SOUND_SLOTS: SoundSlotConfig[] = [
  {
    id: 'hitmarker',
    label: 'Hitmarker',
    description: 'Played when landing a body shot on an opponent.',
    targetAssetIds: ['13110130082'],
    enabled: false,
    presetId: 'none',
    sampleRate: 44100,
    pitch: 1.0,
    gain: 1.0,
    trimStart: 0,
    trimEnd: 1,
  },
  {
    id: 'critical',
    label: 'Critical',
    description: 'Played on critical headshots and sniper precision hits.',
    targetAssetIds: ['16537337310'],
    enabled: false,
    presetId: 'none',
    sampleRate: 44100,
    pitch: 1.0,
    gain: 1.0,
    trimStart: 0,
    trimEnd: 1,
  },
  {
    id: 'kill',
    label: 'Kill',
    description: 'Played when eliminating an opponent in a round (multi-ID target).',
    targetAssetIds: ['16530229616', '16530229541', '16530229695'],
    enabled: false,
    presetId: 'none',
    sampleRate: 44100,
    pitch: 1.0,
    gain: 1.0,
    trimStart: 0,
    trimEnd: 1,
  },
  {
    id: 'slide',
    label: 'Slide',
    description: 'Played while sliding.',
    targetAssetIds: ['16737738420'],
    enabled: false,
    presetId: 'none',
    sampleRate: 44100,
    pitch: 1.0,
    gain: 1.0,
    trimStart: 0,
    trimEnd: 1,
  },
  {
    id: 'doublejump',
    label: 'Double Jump',
    description: 'Played on the second jump.',
    targetAssetIds: ['16770456156'],
    enabled: false,
    presetId: 'none',
    sampleRate: 44100,
    pitch: 1.0,
    gain: 1.0,
    trimStart: 0,
    trimEnd: 1,
  },
];

const MS_ADPCM_ADAPTATION_TABLE = [
  230, 230, 230, 230, 307, 409, 512, 614,
  768, 614, 512, 409, 307, 230, 230, 230,
];

const MS_ADPCM_DEFAULT_COEF: Array<[number, number]> = [
  [256, 0],
  [512, -256],
  [0, 0],
  [192, 64],
  [240, 0],
  [460, -208],
  [392, -232],
];

/**
 * Decodes an MS-ADPCM (`formatTag === 2`) RIFF/WAVE buffer into mono Float32Array samples [-1, 1].
 * Returns `null` if the buffer is not MS-ADPCM or lacks valid RIFF headers.
 */
export function decodeMsAdpcmWav(
  arrayBuffer: ArrayBuffer,
): { samples: Float32Array; sampleRate: number } | null {
  if (arrayBuffer.byteLength < 44) return null;
  const view = new DataView(arrayBuffer);
  const str = (off: number, len: number) =>
    String.fromCharCode(...new Uint8Array(arrayBuffer, off, len));

  if (str(0, 4) !== 'RIFF' || str(8, 4) !== 'WAVE') return null;

  let formatTag = 0;
  let channels = 1;
  let sampleRate = 44100;
  let blockAlign = 0;
  let samplesPerBlock = 0;
  const coefs: Array<[number, number]> = [...MS_ADPCM_DEFAULT_COEF];
  let dataOffset = -1;
  let dataSize = 0;

  let off = 12;
  while (off + 8 <= arrayBuffer.byteLength) {
    const chunkId = str(off, 4);
    const chunkSize = view.getUint32(off + 4, true);
    const bodyOff = off + 8;
    if (bodyOff + chunkSize > arrayBuffer.byteLength) break;

    if (chunkId === 'fmt ' && chunkSize >= 16) {
      formatTag = view.getUint16(bodyOff, true);
      channels = view.getUint16(bodyOff + 2, true);
      sampleRate = view.getUint32(bodyOff + 4, true);
      blockAlign = view.getUint16(bodyOff + 12, true);
      if (formatTag === 2 && chunkSize >= 22) {
        samplesPerBlock = view.getUint16(bodyOff + 18, true);
        const numCoef = view.getUint16(bodyOff + 20, true);
        if (numCoef > 0 && chunkSize >= 22 + numCoef * 4) {
          coefs.length = 0;
          for (let c = 0; c < numCoef; c++) {
            const c1 = view.getInt16(bodyOff + 22 + c * 4, true);
            const c2 = view.getInt16(bodyOff + 22 + c * 4 + 2, true);
            coefs.push([c1, c2]);
          }
        }
      }
    } else if (chunkId === 'data') {
      dataOffset = bodyOff;
      dataSize = chunkSize;
    }

    off = bodyOff + chunkSize + (chunkSize % 2);
  }

  if (formatTag !== 2 || dataOffset < 0 || blockAlign <= 7 * channels || channels < 1 || channels > 2) {
    return null;
  }

  const blockCount = Math.floor(dataSize / blockAlign);
  if (blockCount <= 0) return null;

  const estSamplesPerBlock =
    samplesPerBlock > 2 ? samplesPerBlock : 2 + Math.floor(((blockAlign - 7 * channels) * 2) / channels);
  const out = new Float32Array(blockCount * estSamplesPerBlock);
  let writeIdx = 0;

  const clamp16 = (v: number) => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);

  for (let b = 0; b < blockCount; b++) {
    const base = dataOffset + b * blockAlign;
    const predIdx = new Array<number>(channels);
    const delta = new Array<number>(channels);
    const samp1 = new Array<number>(channels);
    const samp2 = new Array<number>(channels);

    for (let ch = 0; ch < channels; ch++) {
      predIdx[ch] = Math.min(coefs.length - 1, view.getUint8(base + ch));
    }
    for (let ch = 0; ch < channels; ch++) {
      delta[ch] = view.getInt16(base + channels + ch * 2, true);
    }
    for (let ch = 0; ch < channels; ch++) {
      samp1[ch] = view.getInt16(base + channels * 3 + ch * 2, true);
    }
    for (let ch = 0; ch < channels; ch++) {
      samp2[ch] = view.getInt16(base + channels * 5 + ch * 2, true);
    }

    // Chronological order: samp2 first, then samp1
    const pushMixed = (sPerCh: number[]) => {
      if (writeIdx >= out.length) return;
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) sum += sPerCh[ch];
      out[writeIdx++] = Math.max(-1, Math.min(1, sum / (32768 * channels)));
    };

    pushMixed(samp2);
    pushMixed(samp1);

    let bytePos = base + 7 * channels;
    const blockEnd = base + blockAlign;
    const stepSample = (ch: number, unsignedNib: number): number => {
      const signedNib = unsignedNib >= 8 ? unsignedNib - 16 : unsignedNib;
      const [c1, c2] = coefs[predIdx[ch]];
      const predicted = ((samp1[ch] * c1 + samp2[ch] * c2) >> 8) + signedNib * delta[ch];
      const next = clamp16(predicted);
      samp2[ch] = samp1[ch];
      samp1[ch] = next;
      delta[ch] = Math.max(16, (delta[ch] * MS_ADPCM_ADAPTATION_TABLE[unsignedNib]) >> 8);
      return next;
    };

    if (channels === 1) {
      while (bytePos < blockEnd && writeIdx < out.length) {
        const byte = view.getUint8(bytePos++);
        pushMixed([stepSample(0, (byte >> 4) & 0x0f)]);
        pushMixed([stepSample(0, byte & 0x0f)]);
      }
    } else {
      while (bytePos < blockEnd && writeIdx < out.length) {
        const byte = view.getUint8(bytePos++);
        const left = stepSample(0, (byte >> 4) & 0x0f);
        const right = stepSample(1, byte & 0x0f);
        pushMixed([left, right]);
      }
    }
  }

  return {
    samples: writeIdx === out.length ? out : out.subarray(0, writeIdx),
    sampleRate,
  };
}

/**
 * Decodes an arbitrary ArrayBuffer (MS-ADPCM WAV or PCM/MP3/OGG via Web Audio).
 */
export async function decodeAudioBufferSafe(
  arr: ArrayBuffer,
): Promise<{ samples: Float32Array; sampleRate: number }> {
  const adpcm = decodeMsAdpcmWav(arr);
  if (adpcm) return adpcm;

  const ctx = new AudioContext();
  try {
    const decoded = await ctx.decodeAudioData(arr.slice(0));
    const mono = new Float32Array(decoded.length);
    const chCount = decoded.numberOfChannels;
    for (let ch = 0; ch < chCount; ch++) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < decoded.length; i++) {
        mono[i] += data[i] / chCount;
      }
    }
    return { samples: mono, sampleRate: decoded.sampleRate };
  } finally {
    await ctx.close().catch(() => {});
  }
}

const decodedAudioCache = new Map<
  string,
  Promise<{ samples: Float32Array; sampleRate: number }>
>();

/**
 * Fetches & decodes built-in WAV presets (Osu! Hitsound / Minecraft Hitsound)
 * in the browser/WebView2 without hitting Chromium MS-ADPCM decodeAudioData errors.
 */
export async function loadBuiltinPresetAudio(
  presetId: SoundPresetId,
): Promise<{ samples: Float32Array; sampleRate: number } | null> {
  const url = BUILTIN_SOUND_ASSET_URLS[presetId];
  if (!url || typeof window === 'undefined') {
    return null;
  }
  let pending = decodedAudioCache.get(url);
  if (!pending) {
    pending = (async () => {
      const resp = await fetch(url);
      if (!resp.ok) {
        throw new Error(`Failed to load ${url}`);
      }
      const arr = await resp.arrayBuffer();
      return decodeAudioBufferSafe(arr);
    })();
    decodedAudioCache.set(url, pending);
  }
  return pending;
}

export function synthesizePresetSamples(
  presetId: SoundPresetId,
  sampleRate = 44100,
): Float32Array {
  if (presetId === 'none' || presetId === 'silent') {
    return new Float32Array(Math.floor(sampleRate * 0.08));
  }

  const duration =
    presetId === 'glass-ping'
      ? 0.28
      : presetId === 'sub-thump'
        ? 0.32
        : presetId === 'steel-dink'
          ? 0.18
          : presetId === 'osu-hitsound'
            ? 0.14
            : presetId === 'minecraft-hitsound'
              ? 0.16
              : 0.11;

  const length = Math.floor(sampleRate * duration);
  const out = new Float32Array(length);

  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const env = Math.exp(
      -t *
        (presetId === 'glass-ping'
          ? 16
          : presetId === 'sub-thump'
            ? 12
            : presetId === 'osu-hitsound'
              ? 28
              : 34),
    );
    let sample = 0;

    if (presetId === 'osu-hitsound') {
      const freq = 1040 * Math.exp(-t * 18) + 320;
      sample = 0.72 * Math.sin(2 * Math.PI * freq * t) + 0.22 * Math.sin(2 * Math.PI * 2180 * t);
    } else if (presetId === 'minecraft-hitsound') {
      const freq = 1380 * Math.exp(-t * 24) + 460;
      sample = 0.65 * Math.sin(2 * Math.PI * freq * t) + 0.25 * Math.sin(2 * Math.PI * 1950 * t);
    } else if (presetId === 'steel-dink') {
      sample =
        0.55 * Math.sin(2 * Math.PI * 2420 * t) +
        0.35 * Math.sin(2 * Math.PI * 3680 * t) +
        0.2 * Math.sin(2 * Math.PI * 5120 * t);
    } else if (presetId === 'mech-tick') {
      const clickEnv = Math.exp(-t * 95);
      sample = (Math.sin(2 * Math.PI * 1450 * t) + 0.5 * Math.sin(2 * Math.PI * 3200 * t)) * clickEnv;
      out[i] = Math.max(-1, Math.min(1, sample));
      continue;
    } else if (presetId === 'sub-thump') {
      const freq = 150 * Math.exp(-t * 10) + 48;
      sample = Math.sin(2 * Math.PI * freq * t) * 0.9;
    } else if (presetId === 'glass-ping') {
      sample =
        0.6 * Math.sin(2 * Math.PI * 1760 * t) +
        0.35 * Math.sin(2 * Math.PI * 2637 * t) +
        0.15 * Math.sin(2 * Math.PI * 4186 * t);
    }

    out[i] = Math.max(-1, Math.min(1, sample * env));
  }
  return out;
}

export function processSamples(
  source: Float32Array,
  pitch: number,
  gain: number,
  trimStart: number,
  trimEnd: number,
): Float32Array {
  const startIdx = Math.max(0, Math.min(source.length - 1, Math.floor(source.length * trimStart)));
  const endIdx = Math.max(startIdx + 1, Math.min(source.length, Math.floor(source.length * trimEnd)));
  const sliceLen = endIdx - startIdx;
  const clampedPitch = Math.max(0.5, Math.min(2.0, pitch));
  const outLen = Math.max(1, Math.floor(sliceLen / clampedPitch));
  const out = new Float32Array(outLen);

  for (let i = 0; i < outLen; i++) {
    const srcPos = startIdx + i * clampedPitch;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(endIdx - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const val = source[idx0] * (1 - frac) + source[idx1] * frac;
    out[i] = Math.max(-1, Math.min(1, val * gain));
  }
  return out;
}

export function encodeWavBytes(samples: Float32Array, sampleRate = 44100): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = samples.length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}
