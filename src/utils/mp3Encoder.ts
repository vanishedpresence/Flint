import { Mp3Encoder } from '@breezystack/lamejs';

const RATE = 44100;

/** Mono MP3, the kind of audio Roblox itself serves. */
export function encodeMp3Bytes(samples: Float32Array, sampleRate: number): Uint8Array {
  // Devices can decode at 96 or 192 kHz, which MP3 does not support.
  const length = Math.max(1, Math.round((samples.length * RATE) / sampleRate));
  const pcm = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    const at = (i * sampleRate) / RATE;
    const left = Math.floor(at);
    const a = samples[left] ?? 0;
    const b = samples[left + 1] ?? a;
    const value = Math.max(-1, Math.min(1, a + (b - a) * (at - left)));
    pcm[i] = Math.round(value * 32767);
  }

  const encoder = new Mp3Encoder(1, RATE, 192);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < pcm.length; i += 1152) {
    chunks.push(new Uint8Array(encoder.encodeBuffer(pcm.subarray(i, i + 1152))));
  }
  chunks.push(new Uint8Array(encoder.flush()));

  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
