import type { SoundSlotConfig } from '../types/studio';
import { readPath } from './filePicker';
import { decodeAudioBufferSafe } from './wavEncoder';

/** A file is handed to the game untouched unless a slider was moved. */
export const isEdited = (s: SoundSlotConfig) =>
  s.gain !== 1 || s.pitch !== 1 || s.trimStart !== 0 || s.trimEnd !== 1;

const cache = new Map<string, { samples: Float32Array; sampleRate: number }>();

export const decodedFile = (path: string) => cache.get(path);

export async function loadFileSound(path: string) {
  const file = await readPath(path);
  const audio = await decodeAudioBufferSafe(await file.arrayBuffer());
  cache.set(path, audio);
  return audio;
}

/** Edited files must be decoded before a payload can be built. */
export async function preloadFileSounds(sounds: SoundSlotConfig[]): Promise<void> {
  await Promise.all(
    sounds
      .filter((s) => s.enabled && s.presetId === 'file' && s.filePath && isEdited(s))
      .map((s) => loadFileSound(s.filePath!)),
  );
}
