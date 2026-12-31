const DB_NAME = 'DengarLahDB';
const DB_VERSION = 1;
const STORE_AUDIO = 'offlineAudio';
const STORE_CUSTOM = 'customTracks';
const SETTINGS_KEY = 'dengarlah_settings_v1';

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_AUDIO)) {
        db.createObjectStore(STORE_AUDIO, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_CUSTOM)) {
        db.createObjectStore(STORE_CUSTOM, { keyPath: 'filename' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export async function saveOfflineAudio(key, blob, meta = {}) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_AUDIO, 'readwrite');
    tx.objectStore(STORE_AUDIO).put({
      key,
      blob,
      size: blob.size,
      type: blob.type || 'audio/mpeg',
      savedAt: Date.now(),
      ...meta
    });
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getOfflineAudio(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_AUDIO, 'readonly');
    const req = tx.objectStore(STORE_AUDIO).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function listOfflineKeys() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_AUDIO, 'readonly');
    const req = tx.objectStore(STORE_AUDIO).getAllKeys();
    req.onsuccess = () => resolve(new Set(req.result || []));
    req.onerror = () => reject(req.error);
  });
}

export async function getOfflineStats() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_AUDIO, 'readonly');
    const req = tx.objectStore(STORE_AUDIO).openCursor();
    let count = 0;
    let totalBytes = 0;
    req.onsuccess = (e) => {
      const cursor = e.target.result;
      if (cursor) {
        count++;
        totalBytes += cursor.value.size || (cursor.value.blob ? cursor.value.blob.size : 0);
        cursor.continue();
      } else {
        resolve({ count, totalBytes });
      }
    };
    req.onerror = () => reject(req.error);
  });
}

export async function clearOfflineAudio() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_AUDIO, STORE_CUSTOM], 'readwrite');
    tx.objectStore(STORE_AUDIO).clear();
    tx.objectStore(STORE_CUSTOM).clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveCustomTrackMeta(track) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CUSTOM, 'readwrite');
    tx.objectStore(STORE_CUSTOM).put(track);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getCustomTracks() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CUSTOM, 'readonly');
    const req = tx.objectStore(STORE_CUSTOM).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function saveSettings(patch) {
  try {
    const cur = loadSettings();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...cur, ...patch }));
  } catch {
    // ignore storage quota errors
  }
}
