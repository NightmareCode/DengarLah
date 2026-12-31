// Lightweight filename + basic ID3v2 parser for user-imported extra audio files
export function parseFilenameMeta(filename) {
  const clean = filename.replace(/\.[^.]+$/, '').trim();
  const sepIdx = clean.lastIndexOf(' - ');
  if (sepIdx > 0) {
    return {
      title: clean.slice(0, sepIdx).trim(),
      artist: clean.slice(sepIdx + 3).trim()
    };
  }
  return { title: clean, artist: 'Local File' };
}

export function normalizeKey(str) {
  return (str || '')
    .toLowerCase()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function readAudioDuration(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = new Audio();
    a.preload = 'metadata';
    const done = (dur) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(dur) ? Math.round(dur) : 0);
    };
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(0);
    a.src = url;
  });
}
