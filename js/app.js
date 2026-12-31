import {
  saveOfflineAudio,
  getOfflineAudio,
  listOfflineKeys,
  getOfflineStats,
  clearOfflineAudio,
  saveCustomTrackMeta,
  getCustomTracks,
  loadSettings,
  saveSettings
} from './storage.js';
import { parseFilenameMeta, normalizeKey, readAudioDuration } from './id3.js';

const audio = document.getElementById('audio-player');

const state = {
  tracks: [],
  filtered: [],
  queue: [],
  queuePos: -1,
  currentTrack: null,
  isPlaying: false,
  shuffle: false,
  repeat: 'all', // 'off' | 'all' | 'one'
  filter: 'all',
  sort: 'default',
  search: '',
  favorites: new Set(),
  streamBaseUrl: '',
  streamToken: '',
  gdriveFolderId: '',
  gdriveApiKey: '',
  gdriveFiles: new Map(),    // filename -> Google Drive fileId
  sessionFiles: new Map(),   // filename -> { file, objectUrl }
  offlineKeys: new Set(),    // filename keys stored in IndexedDB
  memoryCache: new Map(),    // filename -> { url, size, at } (LRU pre-buffered audio blobs)
  inflightFetch: new Map(),  // filename -> Promise<string|null>
  preloadedNext: null,       // { track, url, revokeOnSwap } for seamless iOS background auto-advance
  currentObjectUrl: null,
  isBuffering: false,
  prefetchTimer: null,
  sleepTimerId: null,
  sleepEndOfTrack: false,
  consecutiveErrors: 0,
  deferredInstallPrompt: null,
  queueOpen: false
};

// DOM elements
const els = {
  subtitle: document.getElementById('playlist-subtitle'),
  sourceDot: document.getElementById('source-dot'),
  sourceLabel: document.getElementById('source-label'),
  setupBanner: document.getElementById('setup-banner'),
  trackList: document.getElementById('track-list'),
  emptyState: document.getElementById('empty-state'),
  searchInput: document.getElementById('search-input'),
  sortSelect: document.getElementById('sort-select'),
  countAll: document.getElementById('count-all'),
  countPlayable: document.getElementById('count-playable'),
  countFavorites: document.getElementById('count-favorites'),
  countOffline: document.getElementById('count-offline'),
  playerSheet: document.getElementById('player-sheet'),
  playerMainView: document.getElementById('player-main-view'),
  queueView: document.getElementById('queue-view'),
  queueList: document.getElementById('queue-list'),
  queueSummary: document.getElementById('queue-summary'),
  artworkFrame: document.getElementById('artwork-frame'),
  npArtwork: document.getElementById('np-artwork'),
  npTitle: document.getElementById('np-title'),
  npArtist: document.getElementById('np-artist'),
  npSourceTag: document.getElementById('np-source-tag'),
  btnNpFav: document.getElementById('btn-np-fav'),
  seekSlider: document.getElementById('seek-slider'),
  timeCurrent: document.getElementById('time-current'),
  timeDuration: document.getElementById('time-duration'),
  btnPlayPause: document.getElementById('btn-play-pause'),
  btnPrev: document.getElementById('btn-prev'),
  btnNext: document.getElementById('btn-next'),
  btnShuffle: document.getElementById('btn-shuffle'),
  btnRepeat: document.getElementById('btn-repeat'),
  repeatOneBadge: document.getElementById('repeat-one-badge'),
  volumeSlider: document.getElementById('volume-slider'),
  btnMute: document.getElementById('btn-mute'),
  sleepSelect: document.getElementById('sleep-select'),
  miniArtwork: document.getElementById('mini-artwork'),
  miniTitle: document.getElementById('mini-title'),
  miniArtist: document.getElementById('mini-artist'),
  miniProgressFill: document.getElementById('mini-progress-fill'),
  miniPlayPause: document.getElementById('mini-play-pause'),
  sourcesModal: document.getElementById('sources-modal'),
  gdriveFolderInput: document.getElementById('gdrive-folder-input'),
  gdriveKeyInput: document.getElementById('gdrive-key-input'),
  gdriveStatus: document.getElementById('gdrive-status'),
  gdriveShareBox: document.getElementById('gdrive-share-box'),
  gdriveShareInput: document.getElementById('gdrive-share-input'),
  btnResyncGdrive: document.getElementById('btn-resync-gdrive'),
  streamUrlInput: document.getElementById('stream-url-input'),
  streamTokenInput: document.getElementById('stream-token-input'),
  shareLinkBox: document.getElementById('share-link-box'),
  shareLinkInput: document.getElementById('share-link-input'),
  chkSaveOffline: document.getElementById('chk-save-offline'),
  offlineStats: document.getElementById('offline-stats'),
  inputFolder: document.getElementById('input-folder'),
  inputFiles: document.getElementById('input-files'),
  btnInstallPwa: document.getElementById('btn-install-pwa'),
  toast: document.getElementById('toast')
};

// ---------------- UTILITIES ----------------
let toastTimer = null;
function showToast(msg, ms = 2800) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), ms);
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem < 10 ? '0' : ''}${rem}`;
}

function normalizeBaseUrl(raw) {
  return (raw || '').trim().replace(/\/+$/, '');
}

function extractDriveFolderId(raw) {
  const s = (raw || '').trim();
  const m = s.match(/\/folders\/([a-zA-Z0-9_-]{10,})/) || s.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m) return m[1];
  return /^[a-zA-Z0-9_-]{10,}$/.test(s) ? s : '';
}

function getTrackSourceType(track) {
  if (!track) return 'none';
  if (state.sessionFiles.has(track.filename)) return 'local';
  if (state.offlineKeys.has(track.filename)) return 'offline';
  if (state.gdriveApiKey && state.gdriveFiles.has(track.filename)) return 'gdrive';
  if (state.streamBaseUrl && !track.isCustom) return 'stream';
  return 'none';
}

function buildStreamUrl(track) {
  const base = state.streamBaseUrl;
  const encoded = encodeURIComponent(track.filename);
  const tokenParam = state.streamToken ? `?token=${encodeURIComponent(state.streamToken)}` : '';
  return `${base}/${encoded}${tokenParam}`;
}

function buildGdriveUrl(fileId) {
  return `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(state.gdriveApiKey)}`;
}

const MAX_MEMORY_CACHE_TRACKS = 8;

function getMemoryCachedUrl(filename) {
  const hit = state.memoryCache.get(filename);
  if (!hit) return null;
  // Refresh LRU order
  state.memoryCache.delete(filename);
  state.memoryCache.set(filename, hit);
  return hit.url;
}

function putMemoryCachedUrl(filename, blob) {
  if (state.memoryCache.has(filename)) return state.memoryCache.get(filename).url;
  const url = URL.createObjectURL(blob);
  state.memoryCache.set(filename, { url, size: blob.size || 0, at: Date.now() });
  while (state.memoryCache.size > MAX_MEMORY_CACHE_TRACKS) {
    const oldestKey = state.memoryCache.keys().next().value;
    if (state.currentTrack && oldestKey === state.currentTrack.filename) {
      // Keep currently playing track; move it to newest
      const cur = state.memoryCache.get(oldestKey);
      state.memoryCache.delete(oldestKey);
      state.memoryCache.set(oldestKey, cur);
      continue;
    }
    const evicted = state.memoryCache.get(oldestKey);
    state.memoryCache.delete(oldestKey);
    if (evicted && evicted.url) URL.revokeObjectURL(evicted.url);
  }
  return url;
}

async function prefetchTrackAudio(track) {
  if (!track) return null;
  const srcType = getTrackSourceType(track);
  if (srcType !== 'gdrive' && srcType !== 'stream') return null;

  const existing = getMemoryCachedUrl(track.filename);
  if (existing) return existing;

  if (state.inflightFetch.has(track.filename)) {
    return state.inflightFetch.get(track.filename);
  }

  const remoteUrl = srcType === 'gdrive'
    ? buildGdriveUrl(state.gdriveFiles.get(track.filename))
    : buildStreamUrl(track);

  const p = fetch(remoteUrl, { mode: 'cors' })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.blob();
    })
    .then((blob) => {
      if (!blob || blob.size < 1024) return null;
      return putMemoryCachedUrl(track.filename, blob);
    })
    .catch(() => null)
    .finally(() => {
      state.inflightFetch.delete(track.filename);
    });

  state.inflightFetch.set(track.filename, p);
  return p;
}

function scheduleUpcomingPrefetch() {
  clearTimeout(state.prefetchTimer);
  // Wait briefly so current track gets 100% of initial bandwidth
  state.prefetchTimer = setTimeout(async () => {
    const next1Idx = peekNextQueueIndex();
    if (next1Idx >= 0 && state.queue[next1Idx]) {
      const t1 = state.queue[next1Idx];
      const url1 = await prefetchTrackAudio(t1);
      if (url1) {
        state.preloadedNext = { idx: next1Idx, track: t1, url: url1, srcType: getTrackSourceType(t1), revokeOnSwap: false, fromMemory: true };
      }
      // Also pre-buffer track after next + previous track for instant Bluetooth/CarPlay skip
      const next2Idx = (next1Idx + 1 < state.queue.length)
        ? next1Idx + 1
        : (state.repeat === 'all' ? 0 : -1);
      if (next2Idx >= 0 && next2Idx !== next1Idx && state.queue[next2Idx]) {
        prefetchTrackAudio(state.queue[next2Idx]);
      }
    }
    const prevIdx = peekPrevQueueIndex();
    if (prevIdx >= 0 && state.queue[prevIdx]) {
      prefetchTrackAudio(state.queue[prevIdx]);
    }
  }, 1200);
}

// Synchronous fast-path resolution for Bluetooth/CarPlay/Lock-screen controls (avoids async microtask drop on iOS)
function resolveTrackUrlSync(track) {
  const srcType = getTrackSourceType(track);
  if (srcType === 'local') {
    const entry = state.sessionFiles.get(track.filename);
    if (!entry.objectUrl) entry.objectUrl = URL.createObjectURL(entry.file);
    return { url: entry.objectUrl, srcType: 'local', revokeOnSwap: false, fromMemory: true };
  }
  if (srcType === 'gdrive' || srcType === 'stream') {
    const cachedUrl = getMemoryCachedUrl(track.filename);
    if (cachedUrl) {
      return { url: cachedUrl, srcType, revokeOnSwap: false, fromMemory: true };
    }
    const remoteUrl = srcType === 'gdrive'
      ? buildGdriveUrl(state.gdriveFiles.get(track.filename))
      : buildStreamUrl(track);
    return { url: remoteUrl, srcType, revokeOnSwap: false, fromMemory: false };
  }
  return null;
}

async function resolveTrackUrl(track) {
  const srcType = getTrackSourceType(track);
  if (srcType === 'local') {
    const entry = state.sessionFiles.get(track.filename);
    if (!entry.objectUrl) entry.objectUrl = URL.createObjectURL(entry.file);
    return { url: entry.objectUrl, srcType: 'local', revokeOnSwap: false };
  }
  if (srcType === 'offline') {
    const record = await getOfflineAudio(track.filename);
    if (record && record.blob) {
      return { url: URL.createObjectURL(record.blob), srcType: 'offline', revokeOnSwap: true };
    }
  }
  if (srcType === 'gdrive' || srcType === 'stream') {
    const cachedUrl = getMemoryCachedUrl(track.filename);
    if (cachedUrl) {
      return { url: cachedUrl, srcType, revokeOnSwap: false, fromMemory: true };
    }
    const remoteUrl = srcType === 'gdrive'
      ? buildGdriveUrl(state.gdriveFiles.get(track.filename))
      : buildStreamUrl(track);
    return { url: remoteUrl, srcType, revokeOnSwap: false };
  }
  return null;
}

async function syncGoogleDriveFolder(folderId, apiKey, { silent = false } = {}) {
  if (!folderId || !apiKey) return { ok: false, error: 'Missing Folder ID or API key' };
  if (!silent) els.gdriveStatus.textContent = 'Scanning Google Drive folder…';

  const allFiles = [];
  let pageToken = '';
  try {
    do {
      const q = `'${folderId}' in parents and trashed = false`;
      const u = new URL('https://www.googleapis.com/drive/v3/files');
      u.searchParams.set('q', q);
      u.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size)');
      u.searchParams.set('pageSize', '1000');
      u.searchParams.set('key', apiKey);
      if (pageToken) u.searchParams.set('pageToken', pageToken);

      const res = await fetch(u.toString());
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j && j.error && j.error.message) detail = j.error.message;
        } catch {}
        throw new Error(detail);
      }
      const data = await res.json();
      if (Array.isArray(data.files)) allFiles.push(...data.files);
      pageToken = data.nextPageToken || '';
    } while (pageToken);
  } catch (err) {
    const msg = `Google Drive error: ${err.message}`;
    if (!silent) {
      els.gdriveStatus.textContent = msg;
      showToast(msg, 4500);
    }
    return { ok: false, error: msg };
  }

  const audioFiles = allFiles.filter((f) =>
    (f.mimeType && f.mimeType.startsWith('audio/')) || /\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i.test(f.name || '')
  );

  const byExact = new Map(state.tracks.map((t) => [t.filename.toLowerCase(), t]));
  const byNorm = new Map(state.tracks.map((t) => [normalizeKey(t.filename), t]));
  const nextMap = new Map();
  let matched = 0;
  let added = 0;

  for (const df of audioFiles) {
    let target = byExact.get(df.name.toLowerCase()) || byNorm.get(normalizeKey(df.name));
    if (target) {
      matched++;
    } else {
      const parsed = parseFilenameMeta(df.name);
      target = {
        id: state.tracks.length + 1,
        ytId: '',
        title: parsed.title,
        artist: parsed.artist,
        duration: 0,
        size: Number(df.size || 0),
        filename: df.name,
        artwork: '',
        isCustom: true,
        fromGdrive: true
      };
      state.tracks.push(target);
      byExact.set(df.name.toLowerCase(), target);
      added++;
    }
    nextMap.set(target.filename, df.id);
  }

  state.gdriveFolderId = folderId;
  state.gdriveApiKey = apiKey;
  state.gdriveFiles = nextMap;

  saveSettings({
    gdriveFolderId: folderId,
    gdriveApiKey: apiKey,
    gdriveFileMap: Object.fromEntries(nextMap)
  });

  els.gdriveStatus.textContent = `Connected: ${matched + added} songs ready from Google Drive.`;
  els.btnResyncGdrive.classList.remove('hidden');
  updateSourceStatusUI();
  applyFilterAndSort();
  rebuildQueue(state.currentTrack);
  return { ok: true, count: matched + added };
}

// ---------------- MEDIA SESSION API (BLUETOOTH, CARPLAY, ANDROID AUTO & LOCK-SCREEN) ----------------
function buildMediaArtwork(track) {
  const fallback512 = new URL('./icons/icon-512.png', window.location.href).href;
  const fallback192 = new URL('./icons/icon-192.png', window.location.href).href;
  if (track && track.artwork) {
    const isPng = /\.png(\?|$)/i.test(track.artwork);
    const mime = isPng ? 'image/png' : 'image/jpeg';
    return [
      { src: track.artwork, sizes: '480x360', type: mime },
      { src: fallback512, sizes: '512x512', type: 'image/png' }
    ];
  }
  return [
    { src: fallback192, sizes: '192x192', type: 'image/png' },
    { src: fallback512, sizes: '512x512', type: 'image/png' }
  ];
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator) || !track) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || 'Unknown Title',
      artist: track.artist || 'Unknown Artist',
      album: 'Rap Baru • DengarLah',
      artwork: buildMediaArtwork(track)
    });
  } catch {
    // Fallback if MediaMetadata fails on older browsers
  }
  // Re-bind handlers on track update so iOS Safari / CarPlay / Bluetooth AVRCP always retain Prev/Next
  setupMediaSessionHandlers();
  syncMediaSessionPlayback();
}

function syncMediaSessionPlayback() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
  } catch {}
}

function syncMediaSessionPosition() {
  if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
  const dur = audio.duration;
  const pos = audio.currentTime;
  if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(pos) || pos < 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: dur,
      playbackRate: audio.playbackRate || 1,
      position: Math.min(pos, dur)
    });
  } catch {}
}

function setupMediaSessionHandlers() {
  if (!('mediaSession' in navigator)) return;
  const bind = (action, fn) => {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch {}
  };
  bind('play', () => resumePlayback());
  bind('pause', () => pausePlayback());
  bind('previoustrack', () => playPrevious());
  bind('nexttrack', () => playNext(false));
  // Explicitly clear seekbackward/seekforward so iOS CarPlay & AirPods show Next/Prev Track instead of ±10s podcast buttons
  bind('seekbackward', null);
  bind('seekforward', null);
  bind('seekto', (details) => {
    if (details && Number.isFinite(details.seekTime)) {
      if (details.fastSeek && typeof audio.fastSeek === 'function') {
        audio.fastSeek(details.seekTime);
      } else {
        audio.currentTime = details.seekTime;
      }
      syncMediaSessionPosition();
    }
  });
  bind('stop', () => {
    pausePlayback();
    audio.currentTime = 0;
    syncMediaSessionPosition();
  });
}

// ---------------- QUEUE & SHUFFLE ----------------
function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function rebuildQueue(anchorTrack = null) {
  const playable = state.filtered.filter((t) => getTrackSourceType(t) !== 'none');
  const pool = playable.length > 0 ? playable : [...state.filtered];

  if (state.shuffle) {
    if (anchorTrack) {
      const rest = pool.filter((t) => t.filename !== anchorTrack.filename);
      state.queue = [anchorTrack, ...shuffleArray(rest)];
      state.queuePos = 0;
    } else {
      state.queue = shuffleArray(pool);
      state.queuePos = state.queue.length ? 0 : -1;
    }
  } else {
    state.queue = pool;
    state.queuePos = anchorTrack
      ? state.queue.findIndex((t) => t.filename === anchorTrack.filename)
      : (state.queue.length ? 0 : -1);
  }
  renderQueue();
  preResolveNextTrack();
}

function peekNextQueueIndex(forceAdvance = false) {
  if (!state.queue.length) return -1;
  if (!forceAdvance && state.repeat === 'one') return state.queuePos;
  const next = state.queuePos + 1;
  if (next < state.queue.length) return next;
  if (state.repeat === 'all' || forceAdvance) return 0;
  return -1;
}

function peekPrevQueueIndex() {
  if (!state.queue.length) return -1;
  const prev = state.queuePos - 1;
  if (prev >= 0) return prev;
  if (state.repeat === 'all') return state.queue.length - 1;
  return 0;
}

// Pre-resolving next track ensures 100% synchronous src swap inside `ended` for iOS Safari lock-screen playback!
async function preResolveNextTrack() {
  if (state.preloadedNext && state.preloadedNext.revokeOnSwap) {
    URL.revokeObjectURL(state.preloadedNext.url);
  }
  state.preloadedNext = null;
  const nextIdx = peekNextQueueIndex();
  if (nextIdx < 0) return;
  const nextTrack = state.queue[nextIdx];
  if (!nextTrack) return;
  const resolved = await resolveTrackUrl(nextTrack);
  if (resolved) {
    state.preloadedNext = { idx: nextIdx, track: nextTrack, ...resolved };
  }
}

// ---------------- PLAYBACK CORE ----------------
function playTrack(track, { fromQueueIdx = null, autoPlay = true } = {}) {
  if (!track) return;
  const srcType = getTrackSourceType(track);
  if (srcType === 'none') {
    openSourcesModal('gdrive');
    showToast('Connect Google Drive, a Stream URL, or load your MP3 files first.');
    return;
  }

  if (fromQueueIdx !== null) {
    state.queuePos = fromQueueIdx;
  } else {
    const existingIdx = state.queue.findIndex((t) => t.filename === track.filename);
    if (existingIdx >= 0) {
      state.queuePos = existingIdx;
    } else {
      rebuildQueue(track);
    }
  }

  // Synchronous fast-path keeps iOS/CarPlay/Bluetooth hardware triggers inside the user/media gesture
  const syncResolved = resolveTrackUrlSync(track);
  if (syncResolved) {
    applyResolvedPlayback(track, syncResolved, autoPlay);
    return;
  }

  // Async fallback only needed for IndexedDB offline cache
  resolveTrackUrl(track).then((resolved) => {
    if (!resolved) {
      showToast(`Could not load "${track.title}"`);
      return;
    }
    applyResolvedPlayback(track, resolved, autoPlay);
  });
}

function setBuffering(flag) {
  state.isBuffering = flag;
  els.btnPlayPause.classList.toggle('buffering', flag);
  els.miniPlayPause.classList.toggle('buffering', flag);
}

function applyResolvedPlayback(track, resolved, autoPlay = true) {
  if (state.currentObjectUrl) {
    URL.revokeObjectURL(state.currentObjectUrl);
    state.currentObjectUrl = null;
  }
  if (resolved.revokeOnSwap) {
    state.currentObjectUrl = resolved.url;
  }

  state.currentTrack = track;
  setBuffering(autoPlay && !resolved.fromMemory && resolved.srcType !== 'local' && resolved.srcType !== 'offline');
  audio.src = resolved.url;

  updateNowPlayingUI(track, resolved.srcType);
  updateMediaSession(track);
  saveSettings({ lastFilename: track.filename });
  renderQueue();
  highlightActiveRow();

  if (autoPlay) {
    const p = audio.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        state.consecutiveErrors = 0;
        setBuffering(false);
        preResolveNextTrack();
        scheduleUpcomingPrefetch();
        // Also cache current track in background so clicking Previous later is instant
        if (!resolved.fromMemory) prefetchTrackAudio(track);
      }).catch((err) => {
        setBuffering(false);
        if (err && err.name === 'NotAllowedError') {
          showToast('Tap Play to start audio');
        }
      });
    }
  } else {
    setBuffering(false);
    preResolveNextTrack();
  }
}

function resumePlayback() {
  if (!state.currentTrack) {
    const firstPlayable = state.filtered.find((t) => getTrackSourceType(t) !== 'none');
    if (firstPlayable) {
      rebuildQueue(firstPlayable);
      playTrack(firstPlayable, { fromQueueIdx: 0 });
    } else {
      openSourcesModal('stream');
      showToast('Load MP3s or connect your Stream URL to listen');
    }
    return;
  }
  audio.play().catch(() => {});
}

function pausePlayback() {
  audio.pause();
}

function togglePlayPause() {
  if (audio.paused) resumePlayback();
  else pausePlayback();
}

function playNext(fromEnded = false) {
  if (fromEnded && state.sleepEndOfTrack) {
    state.sleepEndOfTrack = false;
    els.sleepSelect.value = '0';
    pausePlayback();
    showToast('Sleep timer: stopped at end of track');
    return;
  }

  if (fromEnded && state.repeat === 'one' && state.currentTrack) {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }

  // Fast synchronous path for iOS/Android background lock-screen auto-advance
  if (fromEnded && state.preloadedNext && state.preloadedNext.track) {
    const next = state.preloadedNext;
    state.preloadedNext = null;
    state.queuePos = next.idx;
    applyResolvedPlayback(next.track, next, true);
    return;
  }

  const nextIdx = peekNextQueueIndex(!fromEnded);
  if (nextIdx < 0) {
    pausePlayback();
    return;
  }
  state.queuePos = nextIdx;
  playTrack(state.queue[nextIdx], { fromQueueIdx: nextIdx, autoPlay: true });
}

function playPrevious() {
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
    syncMediaSessionPosition();
    return;
  }
  if (!state.queue.length) return;
  const prevIdx = peekPrevQueueIndex();
  if (prevIdx < 0) return;
  state.queuePos = prevIdx;
  playTrack(state.queue[prevIdx], { fromQueueIdx: prevIdx, autoPlay: true });
}

// ---------------- UI UPDATES ----------------
function updatePlayIcons() {
  const btns = [els.btnPlayPause, els.miniPlayPause];
  for (const btn of btns) {
    btn.querySelector('.icon-play').classList.toggle('hidden', state.isPlaying);
    btn.querySelector('.icon-pause').classList.toggle('hidden', !state.isPlaying);
  }
  els.artworkFrame.classList.toggle('playing', state.isPlaying);
  highlightActiveRow();
}

function updateNowPlayingUI(track, srcType) {
  const art = track.artwork || './icons/icon-512.png';
  els.npArtwork.src = art;
  els.miniArtwork.src = art;
  els.npTitle.textContent = track.title;
  els.npArtist.textContent = track.artist;
  els.miniTitle.textContent = track.title;
  els.miniArtist.textContent = track.artist;
  els.timeDuration.textContent = formatTime(track.duration);
  document.title = `${track.title} — DengarLah`;

  const labels = { local: 'Local File', offline: 'Offline Cache', gdrive: 'Google Drive', stream: 'Streaming', none: 'Not loaded' };
  els.npSourceTag.textContent = labels[srcType] || 'Ready';

  const liked = state.favorites.has(track.filename);
  els.btnNpFav.classList.toggle('liked', liked);
}

function updateSourceStatusUI() {
  const playableCount = state.tracks.filter((t) => getTrackSourceType(t) !== 'none').length;
  const offlineCount = state.tracks.filter((t) => state.offlineKeys.has(t.filename)).length;
  const favCount = state.tracks.filter((t) => state.favorites.has(t.filename)).length;

  els.countAll.textContent = state.tracks.length;
  els.countPlayable.textContent = playableCount;
  els.countFavorites.textContent = favCount;
  els.countOffline.textContent = offlineCount;
  els.subtitle.textContent = `Rap Baru • ${state.tracks.length} songs${playableCount ? ` (${playableCount} ready)` : ''}`;

  const connected = playableCount > 0;
  els.sourceDot.classList.toggle('online', connected);
  els.setupBanner.classList.toggle('hidden', connected);

  if (state.gdriveFiles.size > 0 && state.gdriveApiKey) {
    els.sourceLabel.textContent = `Drive (${state.gdriveFiles.size})`;
  } else if (state.streamBaseUrl && state.sessionFiles.size > 0) {
    els.sourceLabel.textContent = `Stream + ${state.sessionFiles.size} Local`;
  } else if (state.streamBaseUrl) {
    els.sourceLabel.textContent = 'Stream Connected';
  } else if (state.sessionFiles.size > 0) {
    els.sourceLabel.textContent = `${state.sessionFiles.size} Local MP3s`;
  } else if (offlineCount > 0) {
    els.sourceLabel.textContent = `${offlineCount} Offline`;
  } else {
    els.sourceLabel.textContent = 'Connect Audio';
  }

  updateShareBox();
}

function updateShareBox() {
  if (state.streamBaseUrl) {
    const u = new URL(window.location.href.split('?')[0]);
    u.searchParams.set('src', state.streamBaseUrl);
    if (state.streamToken) u.searchParams.set('token', state.streamToken);
    els.shareLinkInput.value = u.href;
    els.shareLinkBox.classList.remove('hidden');
  } else {
    els.shareLinkBox.classList.add('hidden');
  }

  if (state.gdriveFolderId && state.gdriveApiKey) {
    const u = new URL(window.location.href.split('?')[0]);
    u.searchParams.set('gdrive', state.gdriveFolderId);
    u.searchParams.set('gkey', state.gdriveApiKey);
    els.gdriveShareInput.value = u.href;
    els.gdriveShareBox.classList.remove('hidden');
    els.btnResyncGdrive.classList.remove('hidden');
  } else {
    els.gdriveShareBox.classList.add('hidden');
    els.btnResyncGdrive.classList.add('hidden');
  }
}

function applyFilterAndSort() {
  const q = state.search.trim().toLowerCase();
  let list = state.tracks.filter((t) => {
    if (state.filter === 'playable' && getTrackSourceType(t) === 'none') return false;
    if (state.filter === 'favorites' && !state.favorites.has(t.filename)) return false;
    if (state.filter === 'offline' && !state.offlineKeys.has(t.filename)) return false;
    if (q) {
      return t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q);
    }
    return true;
  });

  if (state.sort === 'artist') {
    list.sort((a, b) => a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title));
  } else if (state.sort === 'duration-desc') {
    list.sort((a, b) => (b.duration || 0) - (a.duration || 0));
  } else if (state.sort === 'duration-asc') {
    list.sort((a, b) => (a.duration || 0) - (b.duration || 0));
  } else {
    list.sort((a, b) => a.title.localeCompare(b.title));
  }

  state.filtered = list;
  renderTrackList();
}

function renderTrackList() {
  const frag = document.createDocumentFragment();
  const activeKey = state.currentTrack ? state.currentTrack.filename : null;

  for (const track of state.filtered) {
    const srcType = getTrackSourceType(track);
    const isActive = track.filename === activeKey;
    const isLiked = state.favorites.has(track.filename);

    const row = document.createElement('div');
    row.className = `track-row${isActive ? ' active' : ''}${isActive && state.isPlaying ? ' is-playing' : ''}${srcType === 'none' ? ' unplayable' : ''}`;
    row.dataset.filename = track.filename;

    const badge = srcType === 'offline'
      ? '<span class="source-tag offline">OFFLINE</span>'
      : srcType === 'local'
        ? '<span class="source-tag">LOCAL</span>'
        : '';

    row.innerHTML = `
      <div class="track-thumb">
        <img src="${track.artwork || './icons/icon-192.png'}" alt="" loading="lazy" decoding="async" />
        <div class="eq-overlay"><span class="eq-bar"></span><span class="eq-bar"></span><span class="eq-bar"></span></div>
      </div>
      <div class="track-info">
        <div class="track-title"></div>
        <div class="track-sub"><span class="track-artist-name"></span>${badge}</div>
      </div>
      <div class="track-right">
        <span class="track-dur">${formatTime(track.duration)}</span>
        <button class="icon-btn row-fav${isLiked ? ' liked' : ''}" type="button" aria-label="Like song">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
        </button>
      </div>
    `;

    row.querySelector('.track-title').textContent = track.title;
    row.querySelector('.track-artist-name').textContent = track.artist;

    row.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.target.closest('.row-fav')) return;
      if (getTrackSourceType(track) === 'gdrive' || getTrackSourceType(track) === 'stream') {
        prefetchTrackAudio(track);
      }
    }, { passive: true });

    row.addEventListener('click', (e) => {
      if (e.target.closest('.row-fav')) {
        e.stopPropagation();
        toggleFavorite(track.filename);
        return;
      }
      rebuildQueue(track);
      playTrack(track, { fromQueueIdx: state.queuePos, autoPlay: true });
    });

    frag.appendChild(row);
  }

  els.trackList.innerHTML = '';
  els.trackList.appendChild(frag);
  els.emptyState.classList.toggle('hidden', state.filtered.length > 0);
}

function highlightActiveRow() {
  const activeKey = state.currentTrack ? state.currentTrack.filename : null;
  const rows = els.trackList.children;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const match = r.dataset.filename === activeKey;
    r.classList.toggle('active', match);
    r.classList.toggle('is-playing', match && state.isPlaying);
  }
}

function renderQueue() {
  els.queueSummary.textContent = `${state.queue.length} tracks`;
  const frag = document.createDocumentFragment();
  const start = Math.max(0, state.queuePos);
  const slice = state.queue.slice(start, start + 60);

  slice.forEach((track, offset) => {
    const idx = start + offset;
    const item = document.createElement('div');
    item.className = `queue-item${idx === state.queuePos ? ' current' : ''}`;
    item.innerHTML = `
      <img src="${track.artwork || './icons/icon-192.png'}" alt="" loading="lazy" />
      <div class="queue-item-text">
        <div class="queue-item-title"></div>
        <div class="queue-item-artist"></div>
      </div>
    `;
    item.querySelector('.queue-item-title').textContent = track.title;
    item.querySelector('.queue-item-artist').textContent = track.artist;
    item.addEventListener('click', () => playTrack(track, { fromQueueIdx: idx, autoPlay: true }));
    frag.appendChild(item);
  });

  els.queueList.innerHTML = '';
  els.queueList.appendChild(frag);
}

function toggleFavorite(filename) {
  if (state.favorites.has(filename)) state.favorites.delete(filename);
  else state.favorites.add(filename);
  saveSettings({ favorites: [...state.favorites] });
  if (state.currentTrack && state.currentTrack.filename === filename) {
    els.btnNpFav.classList.toggle('liked', state.favorites.has(filename));
  }
  updateSourceStatusUI();
  if (state.filter === 'favorites') applyFilterAndSort();
  else {
    const row = els.trackList.querySelector(`[data-filename="${CSS.escape(filename)}"] .row-fav`);
    if (row) row.classList.toggle('liked', state.favorites.has(filename));
  }
}

// ---------------- LOCAL FILE IMPORT & OFFLINE CACHE ----------------
async function handleImportedFiles(fileList) {
  const audioFiles = [...fileList].filter((f) =>
    f.type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|flac|aac|opus)$/i.test(f.name)
  );
  if (!audioFiles.length) {
    showToast('No audio files found in selection');
    return;
  }

  const byExactName = new Map(state.tracks.map((t) => [t.filename.toLowerCase(), t]));
  const byNormTitle = new Map(state.tracks.map((t) => [normalizeKey(t.filename), t]));
  const saveOffline = els.chkSaveOffline.checked;

  let matched = 0;
  let addedCustom = 0;
  let savedOfflineCount = 0;

  for (const file of audioFiles) {
    let target = byExactName.get(file.name.toLowerCase()) || byNormTitle.get(normalizeKey(file.name));
    if (target) {
      matched++;
    } else {
      const parsed = parseFilenameMeta(file.name);
      const dur = await readAudioDuration(file);
      target = {
        id: state.tracks.length + 1,
        ytId: '',
        title: parsed.title,
        artist: parsed.artist,
        duration: dur,
        size: file.size,
        filename: file.name,
        artwork: '',
        isCustom: true
      };
      state.tracks.push(target);
      byExactName.set(file.name.toLowerCase(), target);
      addedCustom++;
      if (saveOffline) await saveCustomTrackMeta(target);
    }

    state.sessionFiles.set(target.filename, { file, objectUrl: null });

    if (saveOffline) {
      try {
        await saveOfflineAudio(target.filename, file, { title: target.title, artist: target.artist });
        state.offlineKeys.add(target.filename);
        savedOfflineCount++;
      } catch {
        showToast('Browser offline storage limit reached — remaining files loaded for this session');
      }
    }
  }

  updateSourceStatusUI();
  applyFilterAndSort();

  // Sync Google Drive folder if configured via 1-tap link or refresh silently in background
  if (shouldSyncDriveNow) {
    const res = await syncGoogleDriveFolder(state.gdriveFolderId, state.gdriveApiKey);
    if (res.ok) showToast(`Google Drive connected! ${res.count} songs ready.`);
  } else if (state.gdriveFolderId && state.gdriveApiKey) {
    syncGoogleDriveFolder(state.gdriveFolderId, state.gdriveApiKey, { silent: true });
  }
  rebuildQueue(state.currentTrack);
  await refreshOfflineStats();
  closeSourcesModal();

  const summary = [`Loaded ${matched + addedCustom} songs`];
  if (savedOfflineCount) summary.push(`${savedOfflineCount} saved offline`);
  showToast(summary.join(' • '), 3600);
}

async function refreshOfflineStats() {
  try {
    const { count, totalBytes } = await getOfflineStats();
    const mb = (totalBytes / (1024 * 1024)).toFixed(1);
    els.offlineStats.textContent = `${count} songs cached (${mb} MB)`;
  } catch {
    els.offlineStats.textContent = 'Offline cache unavailable';
  }
}

// ---------------- MODAL & SHEET ----------------
function openSourcesModal(tab = 'gdrive') {
  els.sourcesModal.classList.remove('hidden');
  switchModalTab(tab);
  refreshOfflineStats();
}

function closeSourcesModal() {
  els.sourcesModal.classList.add('hidden');
}

function switchModalTab(tab) {
  document.querySelectorAll('.modal-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  document.getElementById('pane-gdrive').classList.toggle('hidden', tab !== 'gdrive');
  document.getElementById('pane-stream').classList.toggle('hidden', tab !== 'stream');
  document.getElementById('pane-local').classList.toggle('hidden', tab !== 'local');
}

function updateShuffleRepeatUI() {
  els.btnShuffle.classList.toggle('active', state.shuffle);
  els.btnRepeat.classList.toggle('active', state.repeat !== 'off');
  els.repeatOneBadge.classList.toggle('hidden', state.repeat !== 'one');
}

// ---------------- SLEEP TIMER ----------------
function setSleepTimer(val) {
  clearTimeout(state.sleepTimerId);
  state.sleepTimerId = null;
  state.sleepEndOfTrack = false;

  if (val === 'track') {
    state.sleepEndOfTrack = true;
    showToast('Sleep timer: will pause after this track');
    return;
  }
  const mins = parseInt(val, 10);
  if (mins > 0) {
    state.sleepTimerId = setTimeout(() => {
      pausePlayback();
      els.sleepSelect.value = '0';
      showToast(`Sleep timer (${mins} min): playback paused`);
    }, mins * 60 * 1000);
    showToast(`Sleep timer set for ${mins} minutes`);
  }
}

// ---------------- AUDIO EVENTS ----------------
audio.addEventListener('play', () => {
  state.isPlaying = true;
  updatePlayIcons();
  syncMediaSessionPlayback();
  syncMediaSessionPosition();
});

audio.addEventListener('playing', () => {
  setBuffering(false);
});

audio.addEventListener('waiting', () => {
  if (!audio.paused) setBuffering(true);
});

audio.addEventListener('canplay', () => {
  setBuffering(false);
});

audio.addEventListener('pause', () => {
  state.isPlaying = false;
  setBuffering(false);
  updatePlayIcons();
  syncMediaSessionPlayback();
  syncMediaSessionPosition();
});

audio.addEventListener('ended', () => {
  playNext(true);
});

let isSeeking = false;
audio.addEventListener('timeupdate', () => {
  const dur = audio.duration;
  const cur = audio.currentTime;
  els.timeCurrent.textContent = formatTime(cur);
  if (Number.isFinite(dur) && dur > 0) {
    els.timeDuration.textContent = formatTime(dur);
    const pct = (cur / dur) * 100;
    els.miniProgressFill.style.width = `${pct}%`;
    if (!isSeeking) els.seekSlider.value = pct;
  }
});

audio.addEventListener('loadedmetadata', () => {
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    els.timeDuration.textContent = formatTime(audio.duration);
    syncMediaSessionPosition();
  }
});

audio.addEventListener('durationchange', () => {
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    els.timeDuration.textContent = formatTime(audio.duration);
    syncMediaSessionPosition();
  }
});

audio.addEventListener('seeked', () => {
  syncMediaSessionPosition();
});

audio.addEventListener('ratechange', () => {
  syncMediaSessionPosition();
});

audio.addEventListener('error', () => {
  if (!state.currentTrack) return;
  state.consecutiveErrors++;
  if (state.consecutiveErrors <= 3) {
    showToast(`Couldn't play "${state.currentTrack.title}" — skipping…`);
    playNext(false);
  } else {
    state.consecutiveErrors = 0;
    pausePlayback();
    showToast('Audio failed to load. Check your Stream URL or local files.', 4000);
  }
});

// ---------------- EVENT BINDINGS ----------------
function bindEvents() {
  // Header & Banner
  document.getElementById('btn-open-sources').addEventListener('click', () => openSourcesModal('gdrive'));
  document.getElementById('banner-connect-gdrive').addEventListener('click', () => openSourcesModal('gdrive'));
  document.getElementById('banner-connect-url').addEventListener('click', () => openSourcesModal('stream'));
  document.getElementById('banner-load-files').addEventListener('click', () => openSourcesModal('local'));
  document.getElementById('btn-close-sources').addEventListener('click', closeSourcesModal);
  els.sourcesModal.addEventListener('click', (e) => {
    if (e.target === els.sourcesModal) closeSourcesModal();
  });

  document.querySelectorAll('.modal-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchModalTab(btn.dataset.tab));
  });

  // Google Drive connect / refresh / disconnect
  document.getElementById('btn-save-gdrive').addEventListener('click', async () => {
    const folderId = extractDriveFolderId(els.gdriveFolderInput.value);
    const apiKey = els.gdriveKeyInput.value.trim();
    if (!folderId) {
      showToast('Paste a valid Google Drive folder URL or Folder ID');
      return;
    }
    if (!apiKey) {
      showToast('Enter your free Google Drive API Key');
      return;
    }
    const res = await syncGoogleDriveFolder(folderId, apiKey);
    if (res.ok) {
      showToast(`Google Drive connected! ${res.count} songs ready to play.`);
    }
  });

  els.btnResyncGdrive.addEventListener('click', async () => {
    if (!state.gdriveFolderId || !state.gdriveApiKey) return;
    const res = await syncGoogleDriveFolder(state.gdriveFolderId, state.gdriveApiKey);
    if (res.ok) showToast(`Refreshed Google Drive (${res.count} songs)`);
  });

  document.getElementById('btn-clear-gdrive').addEventListener('click', () => {
    state.gdriveFolderId = '';
    state.gdriveApiKey = '';
    state.gdriveFiles.clear();
    els.gdriveFolderInput.value = '';
    els.gdriveKeyInput.value = '';
    els.gdriveStatus.textContent = '';
    saveSettings({ gdriveFolderId: '', gdriveApiKey: '', gdriveFileMap: {} });
    updateSourceStatusUI();
    applyFilterAndSort();
    showToast('Google Drive disconnected');
  });

  document.getElementById('btn-copy-gdrive-share').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.gdriveShareInput.value);
      showToast('1-tap Google Drive mobile link copied!');
    } catch {
      els.gdriveShareInput.select();
      document.execCommand('copy');
      showToast('Link copied!');
    }
  });

  // Stream URL save/disconnect
  document.getElementById('btn-save-stream').addEventListener('click', () => {
    const url = normalizeBaseUrl(els.streamUrlInput.value);
    const token = els.streamTokenInput.value.trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      showToast('Enter a valid http:// or https:// base URL');
      return;
    }
    state.streamBaseUrl = url;
    state.streamToken = token;
    saveSettings({ streamBaseUrl: url, streamToken: token });
    updateSourceStatusUI();
    applyFilterAndSort();
    rebuildQueue(state.currentTrack);
    closeSourcesModal();
    showToast('Stream URL connected! All 388 songs ready to play.');
  });

  document.getElementById('btn-clear-stream').addEventListener('click', () => {
    state.streamBaseUrl = '';
    state.streamToken = '';
    els.streamUrlInput.value = '';
    els.streamTokenInput.value = '';
    saveSettings({ streamBaseUrl: '', streamToken: '' });
    updateSourceStatusUI();
    applyFilterAndSort();
    showToast('Stream URL disconnected');
  });

  document.getElementById('btn-copy-share').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.shareLinkInput.value);
      showToast('1-tap mobile link copied!');
    } catch {
      els.shareLinkInput.select();
      document.execCommand('copy');
      showToast('Link copied!');
    }
  });

  // Local pickers
  document.getElementById('btn-pick-folder').addEventListener('click', () => els.inputFolder.click());
  document.getElementById('btn-pick-files').addEventListener('click', () => els.inputFiles.click());
  els.inputFolder.addEventListener('change', (e) => handleImportedFiles(e.target.files));
  els.inputFiles.addEventListener('change', (e) => handleImportedFiles(e.target.files));

  document.getElementById('btn-clear-offline').addEventListener('click', async () => {
    await clearOfflineAudio();
    state.offlineKeys.clear();
    state.tracks = state.tracks.filter((t) => !t.isCustom || state.sessionFiles.has(t.filename));
    await refreshOfflineStats();
    updateSourceStatusUI();
    applyFilterAndSort();
    showToast('Offline browser cache cleared');
  });

  // Playlist Hero Controls
  document.getElementById('btn-play-all').addEventListener('click', () => {
    state.shuffle = false;
    updateShuffleRepeatUI();
    saveSettings({ shuffle: false });
    rebuildQueue(null);
    if (state.queue.length) playTrack(state.queue[0], { fromQueueIdx: 0, autoPlay: true });
  });

  document.getElementById('btn-shuffle-all').addEventListener('click', () => {
    state.shuffle = true;
    updateShuffleRepeatUI();
    saveSettings({ shuffle: true });
    rebuildQueue(null);
    if (state.queue.length) playTrack(state.queue[0], { fromQueueIdx: 0, autoPlay: true });
  });

  // Search, Filters, Sort
  let searchTimer = null;
  els.searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = els.searchInput.value;
      applyFilterAndSort();
    }, 120);
  });

  document.querySelectorAll('.chip[data-filter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.chip[data-filter]').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.filter = chip.dataset.filter;
      applyFilterAndSort();
    });
  });

  els.sortSelect.addEventListener('change', () => {
    state.sort = els.sortSelect.value;
    applyFilterAndSort();
  });

  // Player controls
  els.btnPlayPause.addEventListener('click', togglePlayPause);
  els.miniPlayPause.addEventListener('click', togglePlayPause);
  els.btnNext.addEventListener('click', () => playNext(false));
  document.getElementById('mini-next').addEventListener('click', () => playNext(false));
  els.btnPrev.addEventListener('click', playPrevious);
  document.getElementById('mini-prev').addEventListener('click', playPrevious);

  els.btnShuffle.addEventListener('click', () => {
    state.shuffle = !state.shuffle;
    updateShuffleRepeatUI();
    saveSettings({ shuffle: state.shuffle });
    rebuildQueue(state.currentTrack);
    showToast(state.shuffle ? 'Shuffle On' : 'Shuffle Off');
  });

  els.btnRepeat.addEventListener('click', () => {
    const order = ['all', 'one', 'off'];
    state.repeat = order[(order.indexOf(state.repeat) + 1) % order.length];
    updateShuffleRepeatUI();
    saveSettings({ repeat: state.repeat });
    preResolveNextTrack();
    showToast(`Repeat: ${state.repeat === 'one' ? 'Current Song' : state.repeat === 'all' ? 'Playlist' : 'Off'}`);
  });

  els.btnNpFav.addEventListener('click', () => {
    if (state.currentTrack) toggleFavorite(state.currentTrack.filename);
  });

  // Seeking
  els.seekSlider.addEventListener('input', () => {
    isSeeking = true;
    if (Number.isFinite(audio.duration)) {
      els.timeCurrent.textContent = formatTime((els.seekSlider.value / 100) * audio.duration);
    }
  });
  els.seekSlider.addEventListener('change', () => {
    if (Number.isFinite(audio.duration)) {
      audio.currentTime = (els.seekSlider.value / 100) * audio.duration;
      syncMediaSessionPosition();
    }
    isSeeking = false;
  });

  // Volume & Mute
  els.volumeSlider.addEventListener('input', () => {
    audio.volume = parseFloat(els.volumeSlider.value);
    audio.muted = audio.volume === 0;
    saveSettings({ volume: audio.volume });
  });
  els.btnMute.addEventListener('click', () => {
    audio.muted = !audio.muted;
    els.volumeSlider.value = audio.muted ? 0 : audio.volume;
  });

  // Sleep Timer
  els.sleepSelect.addEventListener('change', () => setSleepTimer(els.sleepSelect.value));

  // Mobile sheet expand/collapse & Queue toggle
  document.getElementById('btn-expand-sheet').addEventListener('click', () => {
    els.playerSheet.classList.add('open');
  });
  document.getElementById('btn-close-sheet').addEventListener('click', () => {
    els.playerSheet.classList.remove('open');
  });
  document.getElementById('btn-toggle-queue').addEventListener('click', () => {
    state.queueOpen = !state.queueOpen;
    els.playerMainView.classList.toggle('hidden', state.queueOpen);
    els.queueView.classList.toggle('hidden', !state.queueOpen);
    if (state.queueOpen) renderQueue();
  });

  // Desktop keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlayPause(); }
    else if (e.key === 'n' || e.key === 'N') playNext(false);
    else if (e.key === 'p' || e.key === 'P') playPrevious();
    else if (e.key === 's' || e.key === 'S') els.btnShuffle.click();
    else if (e.key === 'r' || e.key === 'R') els.btnRepeat.click();
    else if (e.key === 'ArrowRight') { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10); }
    else if (e.key === 'ArrowLeft') { audio.currentTime = Math.max(0, audio.currentTime - 10); }
    else if (e.key === '/') { e.preventDefault(); els.searchInput.focus(); }
  });

  // PWA Install Prompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    els.btnInstallPwa.classList.remove('hidden');
  });
  els.btnInstallPwa.addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    els.btnInstallPwa.classList.add('hidden');
  });
}

// ---------------- INIT ----------------
async function init() {
  bindEvents();
  setupMediaSessionHandlers();

  // Register Service Worker for PWA installability & offline shell
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Restore saved preferences
  const saved = loadSettings();
  if (Array.isArray(saved.favorites)) state.favorites = new Set(saved.favorites);
  if (typeof saved.shuffle === 'boolean') state.shuffle = saved.shuffle;
  if (saved.repeat) state.repeat = saved.repeat;
  const isCoarseTouch = window.matchMedia && window.matchMedia('(max-width: 919px) and (pointer: coarse)').matches;
  if (isCoarseTouch) {
    // Keep software volume at 100% on mobile so hardware / Bluetooth / CarPlay volume buttons have full range
    audio.volume = 1;
    els.volumeSlider.value = 1;
  } else if (typeof saved.volume === 'number') {
    audio.volume = saved.volume;
    els.volumeSlider.value = saved.volume;
  }
  if (saved.streamBaseUrl) state.streamBaseUrl = saved.streamBaseUrl;
  if (saved.streamToken) state.streamToken = saved.streamToken;
  if (saved.gdriveFolderId) state.gdriveFolderId = saved.gdriveFolderId;
  if (saved.gdriveApiKey) state.gdriveApiKey = saved.gdriveApiKey;
  if (saved.gdriveFileMap && typeof saved.gdriveFileMap === 'object') {
    state.gdriveFiles = new Map(Object.entries(saved.gdriveFileMap));
  }

  // Check URL query params for 1-tap mobile connection (?src=... or ?gdrive=...&gkey=...)
  const params = new URLSearchParams(window.location.search);
  let shouldSyncDriveNow = false;
  if (params.has('gdrive') && params.has('gkey')) {
    const fId = extractDriveFolderId(params.get('gdrive'));
    const gKey = (params.get('gkey') || '').trim();
    if (fId && gKey) {
      state.gdriveFolderId = fId;
      state.gdriveApiKey = gKey;
      saveSettings({ gdriveFolderId: fId, gdriveApiKey: gKey });
      shouldSyncDriveNow = true;
      window.history.replaceState({}, '', window.location.pathname);
    }
  } else if (params.has('src')) {
    const srcUrl = normalizeBaseUrl(params.get('src'));
    const token = (params.get('token') || '').trim();
    if (/^https?:\/\//i.test(srcUrl)) {
      state.streamBaseUrl = srcUrl;
      state.streamToken = token;
      saveSettings({ streamBaseUrl: srcUrl, streamToken: token });
      window.history.replaceState({}, '', window.location.pathname);
      showToast('Connected to your private audio stream!');
    }
  }

  els.streamUrlInput.value = state.streamBaseUrl;
  els.streamTokenInput.value = state.streamToken;
  els.gdriveFolderInput.value = state.gdriveFolderId;
  els.gdriveKeyInput.value = state.gdriveApiKey;
  if (state.gdriveFiles.size > 0) {
    els.gdriveStatus.textContent = `Connected: ${state.gdriveFiles.size} songs ready from Google Drive.`;
  }
  updateShuffleRepeatUI();

  // Load offline cached keys + custom tracks
  try {
    state.offlineKeys = await listOfflineKeys();
  } catch {
    state.offlineKeys = new Set();
  }

  // Load 388-track catalog
  try {
    const res = await fetch('./data/tracks.json');
    const data = await res.json();
    state.tracks = Array.isArray(data.tracks) ? data.tracks : [];
  } catch {
    state.tracks = [];
    showToast('Could not load playlist catalog');
  }

  // Append any offline custom tracks
  try {
    const custom = await getCustomTracks();
    const existing = new Set(state.tracks.map((t) => t.filename));
    for (const c of custom) {
      if (!existing.has(c.filename)) state.tracks.push(c);
    }
  } catch {}

  updateSourceStatusUI();
  applyFilterAndSort();

  // Sync Google Drive folder if configured via 1-tap link or refresh silently in background
  if (shouldSyncDriveNow) {
    const res = await syncGoogleDriveFolder(state.gdriveFolderId, state.gdriveApiKey);
    if (res.ok) showToast(`Google Drive connected! ${res.count} songs ready.`);
  } else if (state.gdriveFolderId && state.gdriveApiKey) {
    syncGoogleDriveFolder(state.gdriveFolderId, state.gdriveApiKey, { silent: true });
  }

  // Restore last played track metadata (without auto-playing)
  const lastTrack = saved.lastFilename
    ? state.tracks.find((t) => t.filename === saved.lastFilename)
    : state.tracks[0];

  if (lastTrack) {
    rebuildQueue(lastTrack);
    state.currentTrack = lastTrack;
    updateNowPlayingUI(lastTrack, getTrackSourceType(lastTrack));
    highlightActiveRow();
  }
}

init();
