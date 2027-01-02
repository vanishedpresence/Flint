import { fileName, inDesktop, pickFiles, pickPaths, readPath } from '../utils/filePicker';
import { useEffect, useState } from 'react';
import type { FontChoice } from '../types/studio';
import { BUILTIN_FONTS } from '../utils/extras';
import { uint8ArrayToBase64 } from '../utils/canvasHelpers';

const SAMPLE = 'The quick brown fox jumps over the lazy dog 0123456789';

function Preview({ source, text }: { source: string; text: string }) {
  const [family, setFamily] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    const name = `preview-${Math.random().toString(36).slice(2)}`;
    const face = new FontFace(name, `url("${source}")`);
    face.load().then(() => {
      if (!active) return;
      document.fonts.add(face);
      setFamily(name);
    }).catch(() => {});
    return () => {
      active = false;
      document.fonts.delete(face);
    };
  }, [source]);
  return (
    <p className="text-2xl leading-snug break-words" style={{ fontFamily: family ?? 'inherit' }}>
      {text || SAMPLE}
    </p>
  );
}

export function FontTab({ font, onChange }: { font: FontChoice; onChange: (next: FontChoice) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');

  const upload = async () => {
    setError('');
    try {
      if (inDesktop()) {
        const [path] = await pickPaths('font');
        if (path) onChange({ id: 'custom', name: fileName(path), filePath: path });
        return;
      }
      const [file] = await pickFiles('font');
      if (!file) return;
      const dataBase64 = uint8ArrayToBase64(new Uint8Array(await file.arrayBuffer()));
      onChange({ id: 'custom', name: file.name, dataBase64 });
    } catch (err) {
      setError(String(err));
    }
  };

  // A font on disk is read once so it can be previewed.
  const [fileUrl, setFileUrl] = useState('');
  useEffect(() => {
    setFileUrl('');
    if (!font.filePath) return;
    let active = true;
    let url = '';
    readPath(font.filePath)
      .then((file) => {
        url = URL.createObjectURL(file);
        if (active) setFileUrl(url);
      })
      .catch((err) => active && setError(String(err)));
    return () => {
      active = false;
      URL.revokeObjectURL(url);
    };
  }, [font.filePath]);

  const options = [
    { id: 'none', name: 'Original', source: '' },
    ...BUILTIN_FONTS.map((f) => ({ id: f.id, name: f.name, source: f.url })),
    ...(font.id === 'custom'
      ? [{ id: 'custom', name: font.name ?? 'My font', source: font.filePath ? fileUrl : `data:font/ttf;base64,${font.dataBase64}` }]
      : []),
  ];
  const selected = options.find((o) => o.id === font.id) ?? options[0];

  return (
    <div className="space-y-4 max-w-3xl">
      <div>
        <h1 className="text-lg font-semibold">Font</h1>
        <p className="text-xs text-[var(--fl-muted)] mt-1">Pick a font, then press Apply.</p>
      </div>

      <section className="fl-panel p-5 space-y-4">
        <div className="min-h-24 flex items-center">
          {selected.source ? (
            <Preview source={selected.source} text={text} />
          ) : (
            <p className="text-sm text-[var(--fl-muted)]">The game keeps its own font.</p>
          )}
        </div>
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Type here to try the font"
          aria-label="Preview text"
          className="fl-input w-full px-3 py-2 text-sm"
        />
      </section>

      <div role="radiogroup" aria-label="Game font" className="fl-panel divide-y divide-[var(--fl-rim)]">
        {options.map((option) => (
          <label key={option.id} className="flex items-center gap-3 px-4 py-3 text-sm cursor-pointer">
            <input type="radio" name="font" checked={selected.id === option.id} onChange={() => option.id !== 'custom' && onChange({ id: option.id })} />
            {option.name}
          </label>
        ))}
      </div>

      <button type="button" onClick={upload} className="fl-btn-secondary px-3 py-2 text-xs cursor-pointer">
        Choose a font file (.ttf, .otf)
      </button>
      {error && <p className="text-xs text-[#f0cf88]">{error}</p>}
    </div>
  );
}
