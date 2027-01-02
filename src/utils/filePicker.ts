export type FileKind = 'audio' | 'image' | 'media' | 'font' | 'json' | 'replace';

const ACCEPT: Record<FileKind, string> = {
  audio: 'audio/*',
  image: 'image/*',
  media: 'image/*,video/*',
  font: '.ttf,.otf',
  json: '.json',
  replace: '*/*',
};

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp',
  gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};

interface Bridge {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

// The same object desktopBridge.ts uses. window.__TAURI__ is not enabled in this app.
function bridge(): Bridge | undefined {
  return (window as unknown as { __TAURI_INTERNALS__?: Bridge }).__TAURI_INTERNALS__;
}

export const inDesktop = () => Boolean(bridge());

export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** Desktop only: paths chosen in the Windows file chooser. */
export async function pickPaths(kind: FileKind, multiple = false): Promise<string[]> {
  return (await bridge()?.invoke<string[]>('pick_files', { kind, multiple })) ?? [];
}

export async function readPath(path: string): Promise<File> {
  const base64 = await bridge()!.invoke<string>('read_picked_file', { path });
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  return new File([bytes], fileName(path), { type: MIME[extension] ?? '' });
}

/** File contents, from the Windows chooser or, in a browser, a detached input. */
export async function pickFiles(kind: FileKind, multiple = false): Promise<File[]> {
  if (inDesktop()) return Promise.all((await pickPaths(kind, multiple)).map(readPath));
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ACCEPT[kind];
    input.multiple = multiple;
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.click();
  });
}
