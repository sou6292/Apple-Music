/* =========================================================
   Apple Music Local PWA - Complete Application Engine
   (v8: Synced Lyrics + Tap-to-Sync + iOS Lock-Screen Playback)
========================================================= */

const DB_NAME = 'AppleMusicLocalPWA_DB';
const DB_VERSION = 1;
const STORE_TRACKS = 'tracks';
const STORE_AUDIO = 'audioBlobs';
const STORE_PLAYLISTS = 'playlists';
const MAX_URL_CACHE = 15;
const PRELOAD_AHEAD_COUNT = 5;

const state = {
  tracks: [],
  playlists: [],
  activeTab: 'library',
  selectedPlaylistId: null,
  playlistEditMode: false,
  playlistsOverviewEditMode: false,

  // Playback
  queue: [],
  queueIndex: -1,
  currentTrackId: null,
  isPlaying: false,
  isTransitioning: false,
  lastAutoAdvanceAt: 0,
  shuffle: false,
  repeatMode: 'off', // 'off' | 'all' | 'one'
  currentObjectUrl: null,
  currentMime: '',

  // Lyrics
  lyricsMode: false,
  parsedLyrics: { mode: 'empty', lines: [] },
  activeLyricIndex: -1,
  userLyricsScrollUntil: 0,
  lyricsRafId: null,
  lrcFileCallback: null,

  // UI & Relink
  singleRelinkTargetId: null,
  imagePickerCallback: null,
  searchQuery: '',
  isScrubbing: false,
};

let db = null;
let audio = null;

// In-memory Blob URL LRU cache for instant synchronous iOS playback
const urlCache = new Map();   // trackId -> { url, mime }
const urlPending = new Map(); // trackId -> Promise

/* =========================================================
   1. IndexedDB Persistence Layer
========================================================= */
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains(STORE_TRACKS)) {
        database.createObjectStore(STORE_TRACKS, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(STORE_AUDIO)) {
        database.createObjectStore(STORE_AUDIO, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(STORE_PLAYLISTS)) {
        database.createObjectStore(STORE_PLAYLISTS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function dbGetAll(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function dbGet(storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

function dbPut(storeName, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function dbDelete(storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function persistPlaylistOrder() {
  await Promise.all(
    state.playlists.map((pl, idx) => {
      pl.order = idx;
      return dbPut(STORE_PLAYLISTS, pl);
    })
  );
}

/* =========================================================
   2. Utilities (Formatting, MIME, Binary Storage, Icons)
========================================================= */
function generateId(prefix = 'id') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function formatLrcTime(sec) {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  const cs = Math.floor((safe - Math.floor(safe)) * 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const gb = bytes / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 ** 2);
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

function estimateStringBytes(str) {
  if (!str) return 0;
  return new Blob([str]).size;
}

function stripExtension(filename) {
  return (filename || '').replace(/\.[^/.]+$/, '').trim();
}

function normalizeText(str) {
  return (str || '').toLowerCase().replace(/[\s_\-()\[\]【】「」]/g, '');
}

function guessAudioMimeType(fileName, fallbackType) {
  if (fallbackType) return fallbackType;
  const ext = (fileName || '').split('.').pop().toLowerCase();
  const map = {
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    flac: 'audio/flac',
    ogg: 'audio/ogg',
    webm: 'audio/webm',
  };
  return map[ext] || 'audio/mpeg';
}

async function fileToPermanentAudioRecord(id, file) {
  const buffer = await file.arrayBuffer();
  const type = guessAudioMimeType(file.name, file.type);
  return { id, buffer, type, size: buffer.byteLength };
}

async function resolveAudioUrl(record, track) {
  if (!record) return { url: null, mime: '', reason: 'MISSING' };
  const mime = guessAudioMimeType(
    track.fileName,
    record.type || (record.blob && record.blob.type)
  );

  if (record.buffer && record.buffer.byteLength > 0) {
    const blob = new Blob([record.buffer], { type: mime });
    return { url: URL.createObjectURL(blob), mime, reason: null };
  }

  if (record.blob) {
    try {
      const buf = await record.blob.arrayBuffer();
      if (!buf || buf.byteLength === 0) {
        return { url: null, mime: '', reason: 'PURGED' };
      }
      await dbPut(STORE_AUDIO, {
        id: track.id,
        buffer: buf,
        type: mime,
        size: buf.byteLength,
      });
      const blob = new Blob([buf], { type: mime });
      return { url: URL.createObjectURL(blob), mime, reason: null };
    } catch {
      return { url: null, mime: '', reason: 'PURGED' };
    }
  }

  return { url: null, mime: '', reason: 'MISSING' };
}

function showToast(msg, duration = 3000) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), duration);
}

function compressImageToDataUrl(blobOrFile, maxSize = 600, quality = 0.84) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blobOrFile);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width > maxSize || height > maxSize) {
        if (width > height) {
          height = Math.round((height * maxSize) / width);
          width = maxSize;
        } else {
          width = Math.round((width * maxSize) / height);
          height = maxSize;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve('');
    };
    img.src = url;
  });
}

function generateAppleTouchIcon() {
  const canvas = document.createElement('canvas');
  canvas.width = 180;
  canvas.height = 180;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 180, 180);
  grad.addColorStop(0, '#FA586A');
  grad.addColorStop(1, '#FA243C');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 180, 180);

  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.moveTo(72, 122);
  ctx.lineTo(72, 54);
  ctx.lineTo(132, 42);
  ctx.lineTo(132, 110);
  ctx.lineTo(120, 110);
  ctx.lineTo(120, 62);
  ctx.lineTo(84, 69);
  ctx.lineTo(84, 122);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.ellipse(65, 126, 17, 13, -0.25, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.ellipse(113, 114, 17, 13, -0.25, 0, Math.PI * 2);
  ctx.fill();

  const link = document.getElementById('apple-touch-icon-link');
  if (link) link.href = canvas.toDataURL('image/png');
}

/* =========================================================
   3. Metadata Extraction (jsmediatags + Fallback)
========================================================= */
function readAudioMetadata(file) {
  return new Promise((resolve) => {
    const fallbackTitle = stripExtension(file.name) || '名称未設定の曲';
    const fallback = {
      title: fallbackTitle,
      artist: '不明なアーティスト',
      album: 'シングル',
      artwork: '',
    };

    if (!window.jsmediatags) {
      resolve(fallback);
      return;
    }

    try {
      window.jsmediatags.read(file, {
        onSuccess: async (tag) => {
          const tags = tag.tags || {};
          let artwork = '';
          if (tags.picture && tags.picture.data) {
            const bytes = new Uint8Array(tags.picture.data);
            const blob = new Blob([bytes], { type: tags.picture.format || 'image/jpeg' });
            artwork = await compressImageToDataUrl(blob, 600, 0.84);
          }
          resolve({
            title: (tags.title || '').trim() || fallbackTitle,
            artist: (tags.artist || '').trim() || '不明なアーティスト',
            album: (tags.album || '').trim() || 'シングル',
            artwork,
          });
        },
        onError: () => resolve(fallback),
      });
    } catch {
      resolve(fallback);
    }
  });
}

function probeAudioDuration(blob) {
  return new Promise((resolve) => {
    const tempAudio = document.createElement('audio');
    const url = URL.createObjectURL(blob);
    tempAudio.preload = 'metadata';
    tempAudio.onloadedmetadata = () => {
      const d = Number.isFinite(tempAudio.duration) ? tempAudio.duration : 0;
      URL.revokeObjectURL(url);
      resolve(d);
    };
    tempAudio.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(0);
    };
    tempAudio.src = url;
  });
}

/* =========================================================
   4. Dynamic Mesh Gradient Color Extraction
========================================================= */
function updateDynamicMeshColors(artworkDataUrl) {
  const root = document.documentElement;
  if (!artworkDataUrl) {
    root.style.setProperty('--mesh-c1', '#6b1d36');
    root.style.setProperty('--mesh-c2', '#1d2744');
    root.style.setProperty('--mesh-c3', '#3e1a36');
    return;
  }

  const img = new Image();
  img.onload = () => {
    const canvas = document.getElementById('color-canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, 32, 32);

    const sampleRegion = (sx, sy, sw, sh) => {
      const data = ctx.getImageData(sx, sy, sw, sh).data;
      let r = 0, g = 0, b = 0, count = 0;
      for (let i = 0; i < data.length; i += 4) {
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
        count++;
      }
      if (!count) return '#2c2c34';
      r = Math.min(210, Math.round((r / count) * 0.92));
      g = Math.min(210, Math.round((g / count) * 0.92));
      b = Math.min(210, Math.round((b / count) * 0.92));
      return `rgb(${r}, ${g}, ${b})`;
    };

    root.style.setProperty('--mesh-c1', sampleRegion(0, 0, 16, 16));
    root.style.setProperty('--mesh-c2', sampleRegion(16, 16, 16, 16));
    root.style.setProperty('--mesh-c3', sampleRegion(16, 0, 16, 16));
  };
  img.src = artworkDataUrl;
}

/* =========================================================
   4.5. Synced & Plain Lyrics Engine (LRC + Plain Text)
========================================================= */
function parseLyrics(rawText) {
  const normalized = (rawText || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return { mode: 'empty', lines: [] };
  }

  const rawLines = normalized.split('\n');
  const timeTagRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const metaTagRegex = /^\[(ti|ar|al|au|length|by|re|ve):.*\]$/i;
  const offsetRegex = /^\[offset:\s*([+-]?\d+)\s*\]$/i;

  let offsetSec = 0;
  const syncedLines = [];

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    const offsetMatch = trimmed.match(offsetRegex);
    if (offsetMatch) {
      offsetSec = parseInt(offsetMatch[1], 10) / 1000;
      continue;
    }
    if (metaTagRegex.test(trimmed)) continue;

    timeTagRegex.lastIndex = 0;
    const timestamps = [];
    let m;
    while ((m = timeTagRegex.exec(rawLine)) !== null) {
      const mins = parseInt(m[1], 10);
      const secs = parseInt(m[2], 10);
      const fracStr = m[3] || '0';
      const frac = fracStr.length === 3
        ? parseInt(fracStr, 10) / 1000
        : fracStr.length === 2
          ? parseInt(fracStr, 10) / 100
          : parseInt(fracStr, 10) / 10;
      timestamps.push(Math.max(0, mins * 60 + secs + frac - offsetSec));
    }

    if (timestamps.length > 0) {
      const text = rawLine.replace(timeTagRegex, '').trim();
      for (const t of timestamps) {
        syncedLines.push({
          time: t,
          text: text || '• • •',
          isBreak: !text,
        });
      }
    }
  }

  if (syncedLines.length > 0) {
    syncedLines.sort((a, b) => a.time - b.time);
    return { mode: 'synced', lines: syncedLines };
  }

  const plainLines = rawLines.map((line) => ({
    time: null,
    text: line.trim(),
    isBreak: false,
  }));

  return { mode: 'plain', lines: plainLines };
}

function renderFullPlayerLyrics(track) {
  const miniTitle = document.getElementById('fp-lyrics-mini-title');
  const miniArtist = document.getElementById('fp-lyrics-mini-artist');
  const miniImg = document.getElementById('fp-lyrics-mini-art-img');
  const miniPh = document.getElementById('fp-lyrics-mini-art-ph');
  const scrollEl = document.getElementById('fp-lyrics-scroll');
  const emptyEl = document.getElementById('fp-lyrics-empty');
  const lyricsBtn = document.getElementById('fp-btn-lyrics');

  if (!track || !scrollEl || !emptyEl) return;

  miniTitle.textContent = track.title;
  miniArtist.textContent = track.artist;
  if (track.artwork) {
    miniImg.src = track.artwork;
    miniImg.classList.remove('hidden');
    miniPh.classList.add('hidden');
  } else {
    miniImg.classList.add('hidden');
    miniPh.classList.remove('hidden');
  }

  const parsed = parseLyrics(track.lyrics || '');
  state.parsedLyrics = parsed;
  state.activeLyricIndex = -1;
  state.userLyricsScrollUntil = 0;

  if (lyricsBtn) {
    lyricsBtn.classList.toggle('has-lyrics', parsed.mode !== 'empty');
  }

  scrollEl.innerHTML = '';

  if (parsed.mode === 'empty') {
    scrollEl.classList.add('hidden');
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  scrollEl.classList.remove('hidden');
  scrollEl.classList.toggle('is-plain', parsed.mode === 'plain');
  scrollEl.scrollTop = 0;

  if (parsed.mode === 'synced') {
    parsed.lines.forEach((line, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `lyric-line${line.isBreak ? ' is-break' : ''}`;
      btn.dataset.lyricIdx = String(idx);
      btn.textContent = line.text;
      btn.addEventListener('click', () => {
        if (!audio) return;
        state.userLyricsScrollUntil = 0;
        audio.currentTime = line.time;
        updatePositionState();
        syncActiveLyricLine(true);
        if (audio.paused && state.currentTrackId) {
          audio.play().catch(() => {});
        }
      });
      scrollEl.appendChild(btn);
    });
    syncActiveLyricLine(true);
  } else {
    parsed.lines.forEach((line) => {
      const div = document.createElement('div');
      if (!line.text) {
        div.className = 'lyric-line is-plain-gap';
      } else {
        div.className = 'lyric-line is-plain-line';
        div.textContent = line.text;
      }
      scrollEl.appendChild(div);
    });
  }
}

function syncActiveLyricLine(forceScroll = false) {
  if (state.parsedLyrics.mode !== 'synced' || !audio) return;
  const lines = state.parsedLyrics.lines;
  if (!lines.length) return;

  const cur = (audio.currentTime || 0) + 0.08;
  let newIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time <= cur) {
      newIdx = i;
    } else {
      break;
    }
  }

  if (newIdx === state.activeLyricIndex && !forceScroll) return;
  state.activeLyricIndex = newIdx;

  const scrollEl = document.getElementById('fp-lyrics-scroll');
  if (!scrollEl) return;

  const nodes = scrollEl.querySelectorAll('.lyric-line');
  let activeNode = null;
  nodes.forEach((node, idx) => {
    const isActive = idx === newIdx;
    const isPast = newIdx >= 0 && idx < newIdx;
    node.classList.toggle('is-active', isActive);
    node.classList.toggle('is-past', isPast);
    if (isActive) activeNode = node;
  });

  if (activeNode && (forceScroll || Date.now() > state.userLyricsScrollUntil)) {
    const targetTop = Math.max(
      0,
      activeNode.offsetTop - scrollEl.clientHeight * 0.34
    );
    scrollEl.scrollTo({
      top: targetTop,
      behavior: forceScroll ? 'auto' : 'smooth',
    });
  }
}

function startLyricsSyncLoop() {
  if (state.lyricsRafId) return;
  const fp = document.getElementById('full-player');
  if (!fp || !fp.classList.contains('open') || !state.lyricsMode || !state.isPlaying) return;

  const tick = () => {
    const isOpen = fp.classList.contains('open');
    if (!isOpen || !state.lyricsMode || !state.isPlaying) {
      state.lyricsRafId = null;
      return;
    }
    syncActiveLyricLine(false);
    state.lyricsRafId = requestAnimationFrame(tick);
  };
  state.lyricsRafId = requestAnimationFrame(tick);
}

function stopLyricsSyncLoop() {
  if (state.lyricsRafId) {
    cancelAnimationFrame(state.lyricsRafId);
    state.lyricsRafId = null;
  }
}

function toggleLyricsMode(forceValue = null) {
  state.lyricsMode = typeof forceValue === 'boolean' ? forceValue : !state.lyricsMode;
  const fp = document.getElementById('full-player');
  const btn = document.getElementById('fp-btn-lyrics');
  if (fp) fp.classList.toggle('lyrics-mode', state.lyricsMode);
  if (btn) btn.classList.toggle('active', state.lyricsMode);

  if (state.lyricsMode) {
    const track = getTrackById(state.currentTrackId);
    if (track) renderFullPlayerLyrics(track);
    requestAnimationFrame(() => {
      syncActiveLyricLine(true);
      startLyricsSyncLoop();
    });
  } else {
    stopLyricsSyncLoop();
    requestAnimationFrame(() => {
      applyMarqueeIfOverflow('fp-title-marquee', 'fp-title');
      applyMarqueeIfOverflow('fp-artist-marquee', 'fp-artist');
    });
  }
}

/* =========================================================
   5. Clean Audio Element, URL LRU Cache & Synchronous Playback
========================================================= */
function createCleanAudioElement() {
  const existing = document.getElementById('audio-engine');
  const el = document.createElement('audio');
  el.id = 'audio-engine';
  el.preload = 'auto';
  el.playsInline = true;
  el.setAttribute('playsinline', '');
  el.setAttribute('webkit-playsinline', '');
  el.style.cssText =
    'position:fixed;bottom:0;left:0;width:1px;height:1px;opacity:0.001;pointer-events:none;';
  if (existing && existing.parentNode) {
    existing.parentNode.replaceChild(el, existing);
  } else {
    document.body.appendChild(el);
  }
  return el;
}

function getTrackById(id) {
  return state.tracks.find((t) => t.id === id) || null;
}

function getPlayableTracks(trackIds) {
  return trackIds.filter((id) => {
    const t = getTrackById(id);
    return t && t.hasAudio !== false;
  });
}

function getNextQueueIndex(autoTriggered = false) {
  if (!state.queue.length) return -1;
  let nextIdx = state.queueIndex + 1;
  if (nextIdx >= state.queue.length) {
    if (state.repeatMode === 'all' || !autoTriggered) {
      return 0;
    }
    return -1;
  }
  return nextIdx;
}

function getProtectedTrackIds() {
  const keep = new Set();
  if (state.currentTrackId) keep.add(state.currentTrackId);
  if (state.queue.length) {
    const lookAhead = Math.min(PRELOAD_AHEAD_COUNT, state.queue.length - 1);
    for (let offset = 1; offset <= lookAhead; offset++) {
      const idx = (state.queueIndex + offset) % state.queue.length;
      keep.add(state.queue[idx]);
    }
    const prevIdx = (state.queueIndex - 1 + state.queue.length) % state.queue.length;
    keep.add(state.queue[prevIdx]);
  }
  return keep;
}

function touchUrlCache(trackId) {
  if (!urlCache.has(trackId)) return null;
  const entry = urlCache.get(trackId);
  urlCache.delete(trackId);
  urlCache.set(trackId, entry);
  return entry;
}

function evictUrlCacheIfNeeded() {
  if (urlCache.size <= MAX_URL_CACHE) return;
  const protectedIds = getProtectedTrackIds();

  for (const [id, entry] of urlCache.entries()) {
    if (urlCache.size <= MAX_URL_CACHE) break;
    if (protectedIds.has(id)) continue;
    URL.revokeObjectURL(entry.url);
    urlCache.delete(id);
  }
}

function removeFromUrlCache(trackId) {
  const entry = urlCache.get(trackId);
  if (entry) {
    URL.revokeObjectURL(entry.url);
    urlCache.delete(trackId);
  }
}

function warmTrackUrl(trackId) {
  if (!trackId) return Promise.resolve(null);
  const cached = touchUrlCache(trackId);
  if (cached) return Promise.resolve(cached);
  if (urlPending.has(trackId)) return urlPending.get(trackId);

  const track = getTrackById(trackId);
  if (!track || track.hasAudio === false) return Promise.resolve(null);

  const task = (async () => {
    try {
      const record = await dbGet(STORE_AUDIO, trackId);
      const resolved = await resolveAudioUrl(record, track);
      if (!resolved.url) {
        return { url: null, mime: '', reason: resolved.reason };
      }
      const entry = { url: resolved.url, mime: resolved.mime };
      urlCache.set(trackId, entry);
      evictUrlCacheIfNeeded();
      return entry;
    } catch {
      return null;
    } finally {
      urlPending.delete(trackId);
    }
  })();

  urlPending.set(trackId, task);
  return task;
}

function warmInitialTracks(listIds, count = 5) {
  const playable = getPlayableTracks(listIds).slice(0, count);
  playable.forEach((id) => warmTrackUrl(id));
}

function preloadNeighbors() {
  if (!state.queue.length) return;
  const lookAhead = Math.min(PRELOAD_AHEAD_COUNT, state.queue.length - 1);
  for (let offset = 1; offset <= lookAhead; offset++) {
    const idx = (state.queueIndex + offset) % state.queue.length;
    warmTrackUrl(state.queue[idx]);
  }
  if (state.queue.length > 1) {
    const prevIdx = (state.queueIndex - 1 + state.queue.length) % state.queue.length;
    warmTrackUrl(state.queue[prevIdx]);
  }
}

function startPlaybackWithEntrySync(track, entry) {
  state.isTransitioning = true;
  state.currentObjectUrl = entry.url;
  state.currentMime = entry.mime;
  state.currentTrackId = track.id;

  audio.muted = false;
  audio.volume = 1;
  audio.loop = state.repeatMode === 'one';

  if (audio.src !== entry.url) {
    audio.src = entry.url;
  } else {
    audio.currentTime = 0;
  }

  // Call play() synchronously inside the tap / transition stack
  const playPromise = audio.play();

  updatePlayerVisuals(track);
  renderTrackHighlightStates();

  if (playPromise && typeof playPromise.then === 'function') {
    playPromise
      .then(() => {
        state.isTransitioning = false;
        state.isPlaying = true;
        updatePlayPauseIcons();
        updateMediaSession(track);
        updatePositionState();
        preloadNeighbors();
        startLyricsSyncLoop();
      })
      .catch((err) => {
        state.isTransitioning = false;
        if (err && err.name === 'AbortError') return;
        state.isPlaying = false;
        updatePlayPauseIcons();
        if (!document.hidden) {
          showToast('もう一度再生ボタンを押してください', 2600);
        }
      });
  } else {
    state.isTransitioning = false;
    state.isPlaying = true;
    updatePlayPauseIcons();
    updateMediaSession(track);
    updatePositionState();
    preloadNeighbors();
    startLyricsSyncLoop();
  }
}

function playTrackFromList(trackId, listIds, forceShuffle = false) {
  const playable = getPlayableTracks(listIds);
  if (!playable.length) {
    showToast('再生可能な音声ファイルがありません');
    return;
  }

  let ordered = [...playable];
  if (forceShuffle || state.shuffle) {
    state.shuffle = true;
    ordered = shuffleArray(ordered, trackId);
  }

  const idx = trackId ? ordered.indexOf(trackId) : 0;
  state.queue = ordered;
  state.queueIndex = idx >= 0 ? idx : 0;

  const targetId = state.queue[state.queueIndex];
  const track = getTrackById(targetId);
  if (!track) return;

  const cached = touchUrlCache(targetId);
  if (cached && cached.url) {
    startPlaybackWithEntrySync(track, cached);
    return;
  }

  loadAndPlayCurrentAsync();
}

function shuffleArray(arr, firstItem = null) {
  const copy = arr.filter((item) => item !== firstItem);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return firstItem && arr.includes(firstItem) ? [firstItem, ...copy] : copy;
}

async function loadAndPlayCurrentAsync() {
  const trackId = state.queue[state.queueIndex];
  const track = getTrackById(trackId);
  if (!track) {
    state.isTransitioning = false;
    return;
  }

  if (track.hasAudio === false) {
    state.isTransitioning = false;
    showToast('音声ファイルが未復元です。「管理・移行」から復元してください');
    return;
  }

  state.isTransitioning = true;
  const result = await warmTrackUrl(track.id);
  if (!result || !result.url) {
    state.isTransitioning = false;
    track.hasAudio = false;
    await dbPut(STORE_TRACKS, track);
    renderAll();
    if (result && result.reason === 'PURGED') {
      showToast(
        '仮保存の音声が切れました。「管理・移行」のStep 2から選び直すと永久保存されます',
        5000
      );
    } else {
      showToast('音声データが見つかりません。「管理・移行」から復元してください', 4000);
    }
    return;
  }

  if (state.queue[state.queueIndex] !== track.id) return;
  startPlaybackWithEntrySync(track, result);
}

function togglePlayPause() {
  if (!state.currentTrackId) {
    const allIds = state.tracks.map((t) => t.id);
    if (allIds.length) playTrackFromList(allIds[0], allIds);
    return;
  }
  state.isTransitioning = false;
  audio.muted = false;
  audio.volume = 1;
  if (audio.paused) {
    const track = getTrackById(state.currentTrackId);
    audio
      .play()
      .then(() => {
        if (track) updateMediaSession(track);
      })
      .catch((err) => {
        if (err && err.name !== 'AbortError') {
          showToast(`再生エラー: ${err.name}`);
        }
      });
  } else {
    audio.pause();
  }
}

function playNext(autoTriggered = false) {
  if (!state.queue.length) return;

  if (autoTriggered && state.repeatMode === 'one') {
    state.isTransitioning = true;
    audio.currentTime = 0;
    audio
      .play()
      .then(() => {
        state.isTransitioning = false;
      })
      .catch(() => {
        state.isTransitioning = false;
      });
    return;
  }

  const nextIdx = getNextQueueIndex(autoTriggered);
  if (nextIdx < 0) {
    state.isTransitioning = false;
    state.isPlaying = false;
    updatePlayPauseIcons();
    return;
  }

  state.isTransitioning = true;
  state.queueIndex = nextIdx;
  const nextTrackId = state.queue[nextIdx];
  const track = getTrackById(nextTrackId);
  if (!track) {
    state.isTransitioning = false;
    return;
  }

  const cached = touchUrlCache(nextTrackId);
  if (cached && cached.url) {
    startPlaybackWithEntrySync(track, cached);
    return;
  }

  loadAndPlayCurrentAsync();
}

function playPrev() {
  if (!state.queue.length) return;
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
    syncActiveLyricLine(true);
    return;
  }
  state.isTransitioning = true;
  state.queueIndex = (state.queueIndex - 1 + state.queue.length) % state.queue.length;
  const prevTrackId = state.queue[state.queueIndex];
  const track = getTrackById(prevTrackId);
  if (!track) {
    state.isTransitioning = false;
    return;
  }

  const cached = touchUrlCache(prevTrackId);
  if (cached && cached.url) {
    startPlaybackWithEntrySync(track, cached);
    return;
  }

  loadAndPlayCurrentAsync();
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator)) return;
  const artwork = track.artwork
    ? [{ src: track.artwork, sizes: '512x512', type: 'image/jpeg' }]
    : [];

  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title,
    artist: track.artist,
    album: track.album || '',
    artwork,
  });

  navigator.mediaSession.setActionHandler('play', () => {
    state.isTransitioning = false;
    audio.play().catch(() => {});
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    state.isTransitioning = false;
    audio.pause();
  });
  navigator.mediaSession.setActionHandler('previoustrack', () => playPrev());
  navigator.mediaSession.setActionHandler('nexttrack', () => playNext(false));
  navigator.mediaSession.setActionHandler('seekto', (details) => {
    if (details.seekTime != null && Number.isFinite(audio.duration)) {
      audio.currentTime = Math.max(0, Math.min(audio.duration, details.seekTime));
      updatePositionState();
      syncActiveLyricLine(true);
    }
  });
}

function updatePositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  if (!audio || audio.paused) return;
  if (Number.isFinite(audio.duration) && audio.duration > 0) {
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(audio.currentTime || 0, audio.duration),
      });
    } catch {}
  }
}

function updatePlayerVisuals(track) {
  document.getElementById('mini-player').classList.remove('hidden');

  document.getElementById('mini-title').textContent = track.title;
  document.getElementById('mini-artist').textContent = track.artist;
  const miniImg = document.getElementById('mini-art-img');
  const miniPh = document.getElementById('mini-art-placeholder');
  if (track.artwork) {
    miniImg.src = track.artwork;
    miniImg.classList.remove('hidden');
    miniPh.classList.add('hidden');
  } else {
    miniImg.classList.add('hidden');
    miniPh.classList.remove('hidden');
  }

  const fpTitle = document.getElementById('fp-title');
  const fpArtist = document.getElementById('fp-artist');
  fpTitle.textContent = track.title;
  fpArtist.textContent = track.artist;

  const fpImg = document.getElementById('fp-art-img');
  const fpPh = document.getElementById('fp-art-placeholder');
  if (track.artwork) {
    fpImg.src = track.artwork;
    fpImg.classList.remove('hidden');
    fpPh.classList.add('hidden');
  } else {
    fpImg.classList.add('hidden');
    fpPh.classList.remove('hidden');
  }

  updateDynamicMeshColors(track.artwork);
  renderFullPlayerLyrics(track);

  requestAnimationFrame(() => {
    applyMarqueeIfOverflow('fp-title-marquee', 'fp-title');
    applyMarqueeIfOverflow('fp-artist-marquee', 'fp-artist');
  });
}

function applyMarqueeIfOverflow(containerId, textId) {
  const container = document.getElementById(containerId);
  const textEl = document.getElementById(textId);
  if (!container || !textEl) return;
  textEl.classList.remove('marquee-active');
  const diff = textEl.scrollWidth - container.clientWidth;
  if (diff > 8) {
    textEl.style.setProperty('--marquee-shift', `-${diff + 24}px`);
    textEl.style.setProperty('--marquee-duration', `${Math.max(8, diff / 22)}s`);
    textEl.classList.add('marquee-active');
  }
}

function updatePlayPauseIcons() {
  const playing = state.isPlaying;
  document.getElementById('mini-icon-play').classList.toggle('hidden', playing);
  document.getElementById('mini-icon-pause').classList.toggle('hidden', !playing);
  document.getElementById('fp-icon-play').classList.toggle('hidden', playing);
  document.getElementById('fp-icon-pause').classList.toggle('hidden', !playing);
  document.getElementById('fp-artwork-card').classList.toggle('playing', playing);

  document.getElementById('fp-btn-shuffle').classList.toggle('active', state.shuffle);
  document.getElementById('fp-btn-repeat').classList.toggle('active', state.repeatMode !== 'off');
  document.getElementById('fp-repeat-one-badge').classList.toggle('hidden', state.repeatMode !== 'one');

  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  }
  renderTrackHighlightStates();
}

function renderTrackHighlightStates() {
  document.querySelectorAll('.track-row').forEach((row) => {
    const id = row.dataset.trackId;
    const isCurrent = id === state.currentTrackId;
    row.classList.toggle('is-current', isCurrent);
    const eq = row.querySelector('.playing-eq');
    if (eq) {
      eq.classList.toggle('hidden', !isCurrent);
      eq.classList.toggle('paused', !state.isPlaying);
    }
  });
}

/* =========================================================
   5.5. Built-in Version & Audio Diagnostic Card (v8)
========================================================= */
function mountAudioDiagnosticCard() {
  const manageView = document.getElementById('view-manage');
  if (!manageView || document.getElementById('audio-diag-card')) return;

  const card = document.createElement('div');
  card.id = 'audio-diag-card';
  card.className = 'ios-card';
  card.innerHTML = `
    <div class="card-badge">アプリ状態（v8）</div>
    <h3 class="migration-title">音声エンジン診断</h3>
    <p class="migration-desc">v8（同期歌詞・タップ同期・ロック画面連続再生・5曲先読み対応）で動作中です。</p>
    <div style="display:flex;flex-direction:column;gap:10px;">
      <button class="secondary-action-btn full-width" id="btn-diag-beep">テスト音（ピッ）を鳴らす</button>
      <button class="secondary-action-btn full-width" id="btn-diag-native">選択中の曲を標準プレイヤーで確認</button>
    </div>
    <div id="diag-output" style="margin-top:12px;font-size:12px;color:var(--text-secondary);line-height:1.5;display:none;"></div>
    <div id="diag-native-wrap" style="margin-top:10px;display:none;"></div>
  `;

  const storageCard = manageView.querySelector('.storage-card');
  if (storageCard) {
    manageView.insertBefore(card, storageCard);
  } else {
    manageView.appendChild(card);
  }

  document.getElementById('btn-diag-beep').addEventListener('click', () => {
    const out = document.getElementById('diag-output');
    out.style.display = 'block';
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') ctx.resume();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 440;
      gain.gain.value = 0.35;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.45);
      out.textContent = `テスト音（440Hz）を再生しました（AudioContext: ${ctx.state}）`;
    } catch (e) {
      out.textContent = `テスト音エラー: ${e.message}`;
    }
  });

  document.getElementById('btn-diag-native').addEventListener('click', () => {
    const out = document.getElementById('diag-output');
    const wrap = document.getElementById('diag-native-wrap');
    out.style.display = 'block';
    wrap.style.display = 'block';

    const track = getTrackById(state.currentTrackId) || state.tracks[0];
    if (!track || !state.currentObjectUrl) {
      out.textContent = '先にライブラリから1曲タップしてからこのボタンを押してください。';
      wrap.innerHTML = '';
      return;
    }

    const nextIdx = getNextQueueIndex(true);
    const nextReady = nextIdx >= 0 && urlCache.has(state.queue[nextIdx]) ? 'OK' : '未準備';
    out.textContent = `曲: ${track.title} / キュー: ${state.queueIndex + 1}/${state.queue.length} / 次曲先読み: ${nextReady}（計${urlCache.size}曲） / リピート: ${state.repeatMode}`;
    wrap.innerHTML = '';
    const testEl = document.createElement('audio');
    testEl.controls = true;
    testEl.playsInline = true;
    testEl.style.width = '100%';
    testEl.src = state.currentObjectUrl;
    wrap.appendChild(testEl);
  });
}

/* =========================================================
   6. Import Audio Files (Permanent Binary Storage)
========================================================= */
async function handleImportAudioFiles(files) {
  if (!files || !files.length) return;
  const arr = Array.from(files);
  showToast(`${arr.length}曲を読み込み中...`, 4000);

  let added = 0;
  for (const file of arr) {
    const meta = await readAudioMetadata(file);
    const duration = await probeAudioDuration(file);
    const id = generateId('trk');
    const artworkBytes = estimateStringBytes(meta.artwork);
    const audioRecord = await fileToPermanentAudioRecord(id, file);

    const trackObj = {
      id,
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      artwork: meta.artwork,
      artworkBytes,
      lyrics: '',
      fileName: file.name,
      fileSize: audioRecord.size || file.size,
      duration,
      hasAudio: true,
      addedAt: Date.now() + added,
    };

    await dbPut(STORE_AUDIO, audioRecord);
    await dbPut(STORE_TRACKS, trackObj);
    state.tracks.unshift(trackObj);
    added++;
  }

  renderAll();
  warmInitialTracks(state.tracks.map((t) => t.id), 5);
  showToast(`${added}曲をライブラリに追加しました`);
}

/* =========================================================
   7. Storage Visualization Engine (iOS Settings Style)
========================================================= */
async function updateStorageView() {
  let audioBytes = 0;
  let metaArtBytes = 0;

  for (const t of state.tracks) {
    if (t.hasAudio !== false) {
      audioBytes += t.fileSize || 0;
    }
    metaArtBytes += t.artworkBytes || estimateStringBytes(t.artwork);
    metaArtBytes += estimateStringBytes(t.lyrics || '');
    metaArtBytes += estimateStringBytes(JSON.stringify({
      title: t.title, artist: t.artist, album: t.album, fileName: t.fileName
    }));
  }
  for (const pl of state.playlists) {
    metaArtBytes += estimateStringBytes(pl.cover || '') + 256;
  }

  const actualUsed = audioBytes + metaArtBytes;

  let quota = 0;
  let browserUsage = 0;
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      quota = est.quota || 0;
      browserUsage = est.usage || 0;
    } catch {}
  }

  let quotaIsEstimatedFallback = false;
  if (!quota || quota < actualUsed + 10 * 1024 * 1024) {
    quota = Math.max(actualUsed * 4, 2 * 1024 ** 3);
    quotaIsEstimatedFallback = true;
  }

  const displayedUsed = Math.max(actualUsed, 0);
  const freeBytes = Math.max(0, quota - Math.max(displayedUsed, browserUsage));

  const audioPctRaw = quota > 0 ? (audioBytes / quota) * 100 : 0;
  const metaPctRaw = quota > 0 ? (metaArtBytes / quota) * 100 : 0;
  const totalPct = Math.min(100, audioPctRaw + metaPctRaw);

  const barAudioPct = audioBytes > 0 ? Math.max(1.8, Math.min(96, audioPctRaw)) : 0;
  const barMetaPct = metaArtBytes > 0 ? Math.max(1.2, Math.min(98 - barAudioPct, metaPctRaw)) : 0;

  document.getElementById('storage-used-text').textContent = `${formatBytes(displayedUsed)} 使用中`;
  document.getElementById('storage-quota-text').textContent = quotaIsEstimatedFallback
    ? `上限目安 約 ${formatBytes(quota)}（端末空き容量に応じて拡張）`
    : `上限目安 約 ${formatBytes(quota)}`;

  document.getElementById('bar-seg-audio').style.width = `${barAudioPct}%`;
  document.getElementById('bar-seg-meta').style.width = `${barMetaPct}%`;

  const C = 163.36;
  const audioArcLen = (Math.min(100, audioPctRaw) / 100) * C;
  const combinedArcLen = (totalPct / 100) * C;
  document.getElementById('ring-audio-arc').style.strokeDashoffset = `${C - audioArcLen}`;
  document.getElementById('ring-meta-arc').style.strokeDashoffset = `${C - combinedArcLen}`;
  document.getElementById('storage-percent-label').textContent =
    totalPct > 0 && totalPct < 1 ? '<1%' : `${Math.round(totalPct)}%`;

  const pctStr = (p) => (p > 0 && p < 0.1 ? '<0.1%' : `${p.toFixed(1)}%`);
  document.getElementById('legend-audio-val').textContent = `${formatBytes(audioBytes)} (${pctStr(audioPctRaw)})`;
  document.getElementById('legend-meta-val').textContent = `${formatBytes(metaArtBytes)} (${pctStr(metaPctRaw)})`;
  document.getElementById('legend-free-val').textContent = formatBytes(freeBytes);

  const tracksWithAudio = state.tracks.filter((t) => t.hasAudio !== false && t.fileSize > 0);
  const avgSize = tracksWithAudio.length
    ? tracksWithAudio.reduce((sum, t) => sum + t.fileSize, 0) / tracksWithAudio.length
    : 5 * 1024 * 1024;
  const estMoreSongs = Math.floor(freeBytes / Math.max(avgSize, 1024 * 1024));

  document.getElementById('capacity-songs-text').textContent =
    `あと約 ${estMoreSongs.toLocaleString()} 曲 保存できます`;
  document.getElementById('capacity-basis-text').textContent = tracksWithAudio.length
    ? `現在の平均 1曲＝${formatBytes(avgSize)} から算出`
    : '標準 1曲＝5.0 MB 換算（曲を追加すると実測値で再計算）';

  renderHeavyTracksList();
}

function renderHeavyTracksList() {
  const list = document.getElementById('heavy-tracks-list');
  const empty = document.getElementById('heavy-tracks-empty');
  const sorted = state.tracks
    .filter((t) => t.hasAudio !== false && t.fileSize > 0)
    .sort((a, b) => (b.fileSize || 0) - (a.fileSize || 0))
    .slice(0, 10);

  list.innerHTML = '';
  empty.classList.toggle('hidden', sorted.length > 0);

  sorted.forEach((t) => {
    const li = document.createElement('li');
    li.className = 'heavy-row';
    li.innerHTML = `
      <div class="heavy-info">
        <div class="heavy-title">${escapeHtml(t.title)}</div>
        <div class="heavy-size">${escapeHtml(t.artist)} ・ ${formatBytes(t.fileSize)}</div>
      </div>
      <button class="heavy-del-btn" data-id="${t.id}">削除</button>
    `;
    li.querySelector('.heavy-del-btn').addEventListener('click', () => deleteTrackCompletely(t.id));
    list.appendChild(li);
  });
}

/* =========================================================
   8. Smart Migration & Device Transfer Wizard
========================================================= */
function exportBackupFile() {
  const payload = {
    app: 'AppleMusicLocalPWA',
    version: 4,
    exportedAt: new Date().toISOString(),
    tracks: state.tracks.map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist,
      album: t.album,
      artwork: t.artwork || '',
      artworkBytes: t.artworkBytes || 0,
      lyrics: t.lyrics || '',
      fileName: t.fileName || '',
      fileSize: t.fileSize || 0,
      duration: t.duration || 0,
      addedAt: t.addedAt || Date.now(),
    })),
    playlists: state.playlists.map((p, idx) => ({
      id: p.id,
      name: p.name,
      cover: p.cover || '',
      trackIds: p.trackIds || [],
      order: typeof p.order === 'number' ? p.order : idx,
      createdAt: p.createdAt || Date.now(),
    })),
  };

  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const fileName = `Music_Backup_${ymd}.json`;
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  showToast(`バックアップ「${fileName}」を保存しました`);
}

async function handleImportBackupFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!Array.isArray(data.tracks) || !Array.isArray(data.playlists)) {
      throw new Error('形式が正しくありません');
    }

    let restoredTracks = 0;
    for (const incoming of data.tracks) {
      const existing = getTrackById(incoming.id);
      const existingAudio = existing ? await dbGet(STORE_AUDIO, incoming.id) : null;
      const hasValidAudio = Boolean(
        existingAudio && (existingAudio.buffer || existingAudio.blob)
      );
      const trackObj = {
        ...incoming,
        lyrics: incoming.lyrics || (existing && existing.lyrics) || '',
        hasAudio: hasValidAudio,
      };
      await dbPut(STORE_TRACKS, trackObj);
      restoredTracks++;
    }

    for (let i = 0; i < data.playlists.length; i++) {
      const pl = { ...data.playlists[i] };
      if (typeof pl.order !== 'number') pl.order = i;
      await dbPut(STORE_PLAYLISTS, pl);
    }

    await reloadStateFromDB();
    renderAll();

    const missingCount = state.tracks.filter((t) => t.hasAudio === false).length;
    showToast(`構成を復元しました（${restoredTracks}曲 / プレイリスト${data.playlists.length}個）`, 3500);

    if (missingCount > 0) {
      const box = document.getElementById('restore-progress-box');
      box.classList.remove('hidden');
      document.getElementById('restore-progress-title').textContent = `Step 1 完了：残り${missingCount}曲の音声ファイルを選んでください`;
      document.getElementById('restore-progress-pct').textContent = '0%';
      document.getElementById('restore-progress-fill').style.width = '0%';
      document.getElementById('restore-progress-detail').textContent =
        'Step 2のボタンから音声ファイルをまとめて選ぶと、元のプレイリストへ自動紐付けします。';
    }
  } catch {
    showToast('バックアップファイルの読み込みに失敗しました');
  }
}

async function handleBulkRelinkFiles(files) {
  if (!files || !files.length) return;
  const missingTracks = state.tracks.filter((t) => t.hasAudio === false);
  const targetTracks = missingTracks.length ? missingTracks : state.tracks;

  if (!targetTracks.length) {
    await handleImportAudioFiles(files);
    return;
  }

  const fileList = Array.from(files);
  const progressBox = document.getElementById('restore-progress-box');
  const titleEl = document.getElementById('restore-progress-title');
  const pctEl = document.getElementById('restore-progress-pct');
  const fillEl = document.getElementById('restore-progress-fill');
  const detailEl = document.getElementById('restore-progress-detail');

  progressBox.classList.remove('hidden');
  const totalTargets = targetTracks.length;
  let matchedCount = 0;
  const unmatchedTracks = new Set(targetTracks.map((t) => t.id));

  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    const baseName = normalizeText(stripExtension(file.name));

    let candidate = null;
    const candidatesPool = state.tracks.filter((t) => unmatchedTracks.has(t.id));

    candidate = candidatesPool.find((t) => t.fileName && t.fileName === file.name);

    if (!candidate) {
      candidate = candidatesPool.find((t) => normalizeText(stripExtension(t.fileName)) === baseName);
    }

    if (!candidate) {
      candidate = candidatesPool.find((t) => normalizeText(t.title) === baseName);
    }

    if (!candidate) {
      const meta = await readAudioMetadata(file);
      const normTitle = normalizeText(meta.title);
      candidate = candidatesPool.find((t) => normalizeText(t.title) === normTitle);
    }

    if (!candidate && file.size > 0) {
      const sameSize = candidatesPool.filter((t) => t.fileSize === file.size);
      if (sameSize.length === 1) candidate = sameSize[0];
    }

    if (candidate) {
      const duration = candidate.duration || (await probeAudioDuration(file));
      const audioRecord = await fileToPermanentAudioRecord(candidate.id, file);
      candidate.hasAudio = true;
      candidate.fileSize = audioRecord.size || file.size;
      candidate.fileName = file.name;
      candidate.duration = duration;
      await dbPut(STORE_AUDIO, audioRecord);
      await dbPut(STORE_TRACKS, candidate);
      removeFromUrlCache(candidate.id);
      unmatchedTracks.delete(candidate.id);
      matchedCount++;
    }

    const pct = Math.round(((i + 1) / fileList.length) * 100);
    titleEl.textContent = `復元処理中... (${matchedCount} / ${totalTargets}曲)`;
    pctEl.textContent = `${pct}%`;
    fillEl.style.width = `${pct}%`;
    detailEl.textContent = `保存中: ${file.name}`;
  }

  await reloadStateFromDB();
  renderAll();
  warmInitialTracks(state.tracks.map((t) => t.id), 5);

  const remaining = state.tracks.filter((t) => t.hasAudio === false).length;
  const doneTotal = totalTargets - remaining;
  const finalPct = totalTargets > 0 ? Math.round((Math.min(doneTotal, totalTargets) / totalTargets) * 100) : 100;

  titleEl.textContent = remaining === 0
    ? `${matchedCount}曲の復元・永久保存が完了しました！`
    : `${totalTargets}曲中 ${doneTotal}曲の復元が完了しました`;
  pctEl.textContent = `${finalPct}%`;
  fillEl.style.width = `${finalPct}%`;
  detailEl.textContent = remaining === 0
    ? 'すべての曲とプレイリストがオフライン再生できる状態です。'
    : `あと${remaining}曲が未復元です。下のリストから個別に紐付けできます。`;

  showToast(remaining === 0 ? 'すべての曲の復元が完了しました！' : `${matchedCount}曲を自動復元しました`);
}

async function handleSingleRelinkFile(file) {
  if (!file || !state.singleRelinkTargetId) return;
  const track = getTrackById(state.singleRelinkTargetId);
  state.singleRelinkTargetId = null;
  if (!track) return;

  const duration = track.duration || (await probeAudioDuration(file));
  const audioRecord = await fileToPermanentAudioRecord(track.id, file);
  track.hasAudio = true;
  track.fileName = file.name;
  track.fileSize = audioRecord.size || file.size;
  track.duration = duration;
  await dbPut(STORE_AUDIO, audioRecord);
  await dbPut(STORE_TRACKS, track);
  removeFromUrlCache(track.id);

  await reloadStateFromDB();
  renderAll();
  showToast(`「${track.title}」を復元しました`);
}

/* =========================================================
   9. Rendering UI Views
========================================================= */
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderAll() {
  renderLibraryView();
  renderPlaylistsView();
  renderSearchView();
  renderManageSummaryAndMissing();
  updateStorageView();
  updateTopNavBar();
}

function renderLibraryView() {
  const empty = document.getElementById('library-empty');
  const quick = document.getElementById('library-quick-actions');
  const recentSec = document.getElementById('recent-section');
  const recentGrid = document.getElementById('recent-grid');
  const listEl = document.getElementById('library-track-list');
  const badge = document.getElementById('library-count-badge');

  badge.textContent = `${state.tracks.length}曲`;
  const hasTracks = state.tracks.length > 0;
  empty.classList.toggle('hidden', hasTracks);
  quick.classList.toggle('hidden', !hasTracks);
  recentSec.classList.toggle('hidden', !hasTracks);

  recentGrid.innerHTML = '';
  const allIds = state.tracks.map((t) => t.id);
  state.tracks.slice(0, 4).forEach((track) => {
    const btn = document.createElement('button');
    btn.className = 'album-card';
    btn.innerHTML = `
      <div class="album-art-sq">
        ${track.artwork
          ? `<img src="${track.artwork}" alt="">`
          : `<div class="art-placeholder"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg></div>`}
      </div>
      <div class="album-card-title">${escapeHtml(track.title)}</div>
      <div class="album-card-sub">${escapeHtml(track.artist)}</div>
    `;
    btn.addEventListener('touchstart', () => warmTrackUrl(track.id), { passive: true });
    btn.addEventListener('pointerdown', () => warmTrackUrl(track.id), { passive: true });
    btn.addEventListener('click', () => playTrackFromList(track.id, allIds));
    recentGrid.appendChild(btn);
  });

  listEl.innerHTML = '';
  state.tracks.forEach((track) => {
    listEl.appendChild(createTrackRowElement(track, allIds, { editMode: false }));
  });
}

function createTrackRowElement(track, listIds, { editMode = false, onRemoveFromPlaylist = null } = {}) {
  const li = document.createElement('li');
  const isCurrent = track.id === state.currentTrackId;
  const isMissing = track.hasAudio === false;
  li.className = `track-row${isCurrent ? ' is-current' : ''}${isMissing ? ' missing-audio' : ''}`;
  li.dataset.trackId = track.id;

  const deleteBtnHtml = editMode
    ? `<button class="row-delete-btn" aria-label="プレイリストから削除"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><line x1="6" y1="12" x2="18" y2="12"/></svg></button>`
    : '';

  const rightControlHtml = editMode
    ? `<div class="drag-handle" aria-label="並び替えハンドル" style="touch-action:none;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg></div>`
    : `<button class="track-more-btn" aria-label="メニュー"><svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>`;

  const cloudIcon = isMissing
    ? `<svg class="cloud-missing-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>`
    : '';

  li.innerHTML = `
    ${deleteBtnHtml}
    <div class="track-art">
      ${track.artwork
        ? `<img src="${track.artwork}" alt="">`
        : `<div class="art-placeholder mini"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg></div>`}
      <div class="playing-eq${isCurrent ? '' : ' hidden'}${state.isPlaying ? '' : ' paused'}">
        <span class="eq-bar"></span><span class="eq-bar"></span><span class="eq-bar"></span>
      </div>
    </div>
    <div class="track-meta">
      <div class="track-title">${escapeHtml(track.title)}</div>
      <div class="track-sub">${cloudIcon}<span>${escapeHtml(track.artist)}${isMissing ? ' ・ 未復元' : ''}</span></div>
    </div>
    ${rightControlHtml}
  `;

  if (!editMode) {
    const warm = () => warmTrackUrl(track.id);
    li.addEventListener('touchstart', warm, { passive: true });
    li.addEventListener('pointerdown', warm, { passive: true });

    li.querySelector('.track-art').addEventListener('click', () => playTrackFromList(track.id, listIds));
    li.querySelector('.track-meta').addEventListener('click', () => playTrackFromList(track.id, listIds));
    li.querySelector('.track-more-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      openTrackActionModal(track);
    });
  } else {
    li.querySelector('.row-delete-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      if (onRemoveFromPlaylist) onRemoveFromPlaylist(track.id);
    });
  }

  return li;
}

function renderPlaylistsView() {
  const overview = document.getElementById('playlists-overview');
  const detail = document.getElementById('playlist-detail');

  if (state.selectedPlaylistId) {
    const pl = state.playlists.find((p) => p.id === state.selectedPlaylistId);
    if (!pl) {
      state.selectedPlaylistId = null;
      state.playlistEditMode = false;
    } else {
      overview.classList.add('hidden');
      detail.classList.remove('hidden');
      renderPlaylistDetail(pl);
      return;
    }
  }

  overview.classList.remove('hidden');
  detail.classList.add('hidden');

  if (state.playlists.length < 2) {
    state.playlistsOverviewEditMode = false;
  }
  const isOverviewEdit = state.playlistsOverviewEditMode;

  const empty = document.getElementById('playlists-empty');
  const listEl = document.getElementById('playlist-list');
  empty.classList.toggle('hidden', state.playlists.length > 0);

  let hintEl = document.getElementById('playlists-overview-reorder-hint');
  if (!hintEl && listEl && listEl.parentNode) {
    hintEl = document.createElement('p');
    hintEl.id = 'playlists-overview-reorder-hint';
    hintEl.style.cssText =
      'font-size:12px;color:var(--text-secondary);margin:0 0 10px 4px;';
    hintEl.textContent = '右側の ≡ を上下にドラッグして順番を入れ替えられます';
    listEl.parentNode.insertBefore(hintEl, listEl);
  }
  if (hintEl) {
    hintEl.classList.toggle('hidden', !isOverviewEdit);
  }

  listEl.innerHTML = '';

  state.playlists.forEach((pl) => {
    const validTracks = (pl.trackIds || []).map(getTrackById).filter(Boolean);
    const coverSrc = pl.cover || (validTracks[0] && validTracks[0].artwork) || '';
    const li = document.createElement('li');
    li.className = 'playlist-row';
    li.dataset.playlistId = pl.id;

    const rightIconHtml = isOverviewEdit
      ? `<div class="drag-handle" aria-label="プレイリスト並び替えハンドル" style="touch-action:none;cursor:grab;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg></div>`
      : `<svg class="playlist-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><polyline points="9 18 15 12 9 6"/></svg>`;

    li.innerHTML = `
      <div class="playlist-thumb">
        ${coverSrc
          ? `<img src="${coverSrc}" alt="">`
          : `<div class="art-placeholder mini"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg></div>`}
      </div>
      <div class="playlist-row-info">
        <div class="playlist-row-name">${escapeHtml(pl.name)}</div>
        <div class="playlist-row-count">${validTracks.length}曲</div>
      </div>
      ${rightIconHtml}
    `;

    if (!isOverviewEdit) {
      li.addEventListener('click', () => {
        state.selectedPlaylistId = pl.id;
        state.playlistEditMode = false;
        renderPlaylistsView();
        updateTopNavBar();
        document.getElementById('main-scroll').scrollTop = 0;
      });
    }

    listEl.appendChild(li);
  });

  if (isOverviewEdit) {
    attachPlaylistReorderHandlers(listEl);
  }
}

function renderPlaylistDetail(pl) {
  const validTracks = (pl.trackIds || []).map(getTrackById).filter(Boolean);
  const coverSrc = pl.cover || (validTracks[0] && validTracks[0].artwork) || '';

  const img = document.getElementById('pl-detail-cover-img');
  const ph = document.getElementById('pl-detail-cover-placeholder');
  if (coverSrc) {
    img.src = coverSrc;
    img.classList.remove('hidden');
    ph.classList.add('hidden');
  } else {
    img.classList.add('hidden');
    ph.classList.remove('hidden');
  }

  document.getElementById('pl-detail-name').textContent = pl.name;
  document.getElementById('pl-detail-meta').textContent = `${validTracks.length}曲`;

  const isEdit = state.playlistEditMode;
  document.getElementById('pl-normal-actions').classList.toggle('hidden', isEdit);
  document.getElementById('pl-edit-actions').classList.toggle('hidden', !isEdit);
  document.getElementById('btn-pl-change-cover').classList.toggle('hidden', !isEdit);
  document.getElementById('pl-reorder-hint').classList.toggle('hidden', !isEdit || validTracks.length < 2);

  const listEl = document.getElementById('pl-track-list');
  const emptyEl = document.getElementById('pl-tracks-empty');
  listEl.innerHTML = '';
  emptyEl.classList.toggle('hidden', validTracks.length > 0);

  const ids = validTracks.map((t) => t.id);
  warmInitialTracks(ids, 4);

  validTracks.forEach((track) => {
    const row = createTrackRowElement(track, ids, {
      editMode: isEdit,
      onRemoveFromPlaylist: async (tid) => {
        pl.trackIds = pl.trackIds.filter((id) => id !== tid);
        await dbPut(STORE_PLAYLISTS, pl);
        renderPlaylistDetail(pl);
      },
    });
    listEl.appendChild(row);
  });

  if (isEdit) {
    attachTouchReorderHandlers(listEl, pl);
  }
}

/* =========================================================
   10. iOS Handle-Only Touch Reordering (Tracks & Playlists)
========================================================= */
function attachTouchReorderHandlers(listEl, playlist) {
  let draggingRow = null;
  let startY = 0;

  listEl.querySelectorAll('.drag-handle').forEach((handle) => {
    const onStart = (clientY) => {
      draggingRow = handle.closest('.track-row');
      if (!draggingRow) return;
      startY = clientY;
      draggingRow.classList.add('is-dragging');
    };

    const onMove = (clientY) => {
      if (!draggingRow) return;
      const dy = clientY - startY;
      draggingRow.style.transform = `translateY(${dy}px)`;

      const siblings = Array.from(listEl.children).filter((el) => el !== draggingRow);
      const dragRect = draggingRow.getBoundingClientRect();
      const dragMid = dragRect.top + dragRect.height / 2;

      for (const sib of siblings) {
        const sibRect = sib.getBoundingClientRect();
        const sibMid = sibRect.top + sibRect.height / 2;
        if (dy > 0 && dragMid > sibMid && draggingRow.compareDocumentPosition(sib) & Node.DOCUMENT_POSITION_FOLLOWING) {
          sib.after(draggingRow);
          startY = clientY;
          draggingRow.style.transform = 'translateY(0px)';
          break;
        } else if (dy < 0 && dragMid < sibMid && draggingRow.compareDocumentPosition(sib) & Node.DOCUMENT_POSITION_PRECEDING) {
          sib.before(draggingRow);
          startY = clientY;
          draggingRow.style.transform = 'translateY(0px)';
          break;
        }
      }
    };

    const onEnd = async () => {
      if (!draggingRow) return;
      draggingRow.classList.remove('is-dragging');
      draggingRow.style.transform = '';
      draggingRow = null;

      playlist.trackIds = Array.from(listEl.children).map((el) => el.dataset.trackId);
      await dbPut(STORE_PLAYLISTS, playlist);
    };

    handle.addEventListener('touchstart', (e) => {
      e.preventDefault();
      onStart(e.touches[0].clientY);
    }, { passive: false });

    handle.addEventListener('touchmove', (e) => {
      if (!draggingRow) return;
      e.preventDefault();
      onMove(e.touches[0].clientY);
    }, { passive: false });

    handle.addEventListener('touchend', onEnd);
    handle.addEventListener('touchcancel', onEnd);

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      onStart(e.clientY);
      const moveListener = (me) => onMove(me.clientY);
      const upListener = () => {
        window.removeEventListener('mousemove', moveListener);
        window.removeEventListener('mouseup', upListener);
        onEnd();
      };
      window.addEventListener('mousemove', moveListener);
      window.addEventListener('mouseup', upListener);
    });
  });
}

function attachPlaylistReorderHandlers(listEl) {
  let draggingRow = null;
  let startY = 0;

  listEl.querySelectorAll('.drag-handle').forEach((handle) => {
    const onStart = (clientY) => {
      draggingRow = handle.closest('.playlist-row');
      if (!draggingRow) return;
      startY = clientY;
      draggingRow.classList.add('is-dragging');
      draggingRow.style.position = 'relative';
      draggingRow.style.zIndex = '20';
      draggingRow.style.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.14)';
      draggingRow.style.borderRadius = '12px';
      draggingRow.style.background = 'var(--surface, #ffffff)';
    };

    const onMove = (clientY) => {
      if (!draggingRow) return;
      const dy = clientY - startY;
      draggingRow.style.transform = `translateY(${dy}px)`;

      const siblings = Array.from(listEl.children).filter((el) => el !== draggingRow);
      const dragRect = draggingRow.getBoundingClientRect();
      const dragMid = dragRect.top + dragRect.height / 2;

      for (const sib of siblings) {
        const sibRect = sib.getBoundingClientRect();
        const sibMid = sibRect.top + sibRect.height / 2;
        if (dy > 0 && dragMid > sibMid && draggingRow.compareDocumentPosition(sib) & Node.DOCUMENT_POSITION_FOLLOWING) {
          sib.after(draggingRow);
          startY = clientY;
          draggingRow.style.transform = 'translateY(0px)';
          break;
        } else if (dy < 0 && dragMid < sibMid && draggingRow.compareDocumentPosition(sib) & Node.DOCUMENT_POSITION_PRECEDING) {
          sib.before(draggingRow);
          startY = clientY;
          draggingRow.style.transform = 'translateY(0px)';
          break;
        }
      }
    };

    const onEnd = async () => {
      if (!draggingRow) return;
      draggingRow.classList.remove('is-dragging');
      draggingRow.style.transform = '';
      draggingRow.style.position = '';
      draggingRow.style.zIndex = '';
      draggingRow.style.boxShadow = '';
      draggingRow.style.borderRadius = '';
      draggingRow.style.background = '';
      draggingRow = null;

      const orderedIds = Array.from(listEl.children).map((el) => el.dataset.playlistId);
      const byId = new Map(state.playlists.map((p) => [p.id, p]));
      state.playlists = orderedIds.map((id) => byId.get(id)).filter(Boolean);
      await persistPlaylistOrder();
    };

    handle.addEventListener('touchstart', (e) => {
      e.preventDefault();
      onStart(e.touches[0].clientY);
    }, { passive: false });

    handle.addEventListener('touchmove', (e) => {
      if (!draggingRow) return;
      e.preventDefault();
      onMove(e.touches[0].clientY);
    }, { passive: false });

    handle.addEventListener('touchend', onEnd);
    handle.addEventListener('touchcancel', onEnd);

    handle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      onStart(e.clientY);
      const moveListener = (me) => onMove(me.clientY);
      const upListener = () => {
        window.removeEventListener('mousemove', moveListener);
        window.removeEventListener('mouseup', upListener);
        onEnd();
      };
      window.addEventListener('mousemove', moveListener);
      window.addEventListener('mouseup', upListener);
    });
  });
}

function renderSearchView() {
  const q = state.searchQuery.trim().toLowerCase();
  const listEl = document.getElementById('search-track-list');
  const emptyEl = document.getElementById('search-empty');
  listEl.innerHTML = '';

  const filtered = q
    ? state.tracks.filter(
        (t) =>
          (t.title || '').toLowerCase().includes(q) ||
          (t.artist || '').toLowerCase().includes(q) ||
          (t.album || '').toLowerCase().includes(q)
      )
    : state.tracks;

  emptyEl.classList.toggle('hidden', filtered.length > 0 || state.tracks.length === 0);
  const ids = filtered.map((t) => t.id);
  filtered.forEach((track) => {
    listEl.appendChild(createTrackRowElement(track, ids, { editMode: false }));
  });
}

function renderManageSummaryAndMissing() {
  const missing = state.tracks.filter((t) => t.hasAudio === false);
  document.getElementById('manage-track-count').textContent = `${state.tracks.length}曲`;
  document.getElementById('manage-playlist-count').textContent = `${state.playlists.length}個`;
  document.getElementById('manage-missing-count').textContent = `${missing.length}曲`;

  const box = document.getElementById('missing-tracks-box');
  const list = document.getElementById('missing-tracks-list');
  const heading = document.getElementById('missing-tracks-heading');

  box.classList.toggle('hidden', missing.length === 0);
  heading.textContent = `未復元の曲（残り ${missing.length}曲）`;
  list.innerHTML = '';

  missing.forEach((t) => {
    const li = document.createElement('li');
    li.className = 'missing-row';
    li.innerHTML = `
      <div class="missing-row-info">
        <div class="missing-row-title">${escapeHtml(t.title)}</div>
        <div class="missing-row-file">${escapeHtml(t.fileName || t.artist)}</div>
      </div>
      <button class="relink-single-btn">ファイルを選ぶ</button>
    `;
    li.querySelector('.relink-single-btn').addEventListener('click', () => {
      state.singleRelinkTargetId = t.id;
      document.getElementById('input-relink-single').value = '';
      document.getElementById('input-relink-single').click();
    });
    list.appendChild(li);
  });
}

/* =========================================================
   11. Navigation Bar & Tab Switching
========================================================= */
function updateTopNavBar() {
  const nav = document.getElementById('top-nav');
  const left = document.getElementById('nav-left-slot');
  const right = document.getElementById('nav-right-slot');
  const title = document.getElementById('nav-compact-title');
  left.innerHTML = '';
  right.innerHTML = '';
  nav.classList.remove('force-title');

  const tabTitles = {
    library: 'ライブラリ',
    playlists: 'プレイリスト',
    search: '検索',
    manage: '管理・移行',
  };
  title.textContent = tabTitles[state.activeTab] || 'Music';

  if (state.activeTab === 'playlists' && state.selectedPlaylistId) {
    const pl = state.playlists.find((p) => p.id === state.selectedPlaylistId);
    if (pl) {
      title.textContent = pl.name;
      const backBtn = document.createElement('button');
      backBtn.className = 'nav-text-btn';
      backBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><polyline points="15 18 9 12 15 6"/></svg><span>戻る</span>`;
      backBtn.addEventListener('click', () => {
        state.selectedPlaylistId = null;
        state.playlistEditMode = false;
        renderPlaylistsView();
        updateTopNavBar();
      });
      left.appendChild(backBtn);

      const editBtn = document.createElement('button');
      editBtn.className = `nav-text-btn${state.playlistEditMode ? ' bold' : ''}`;
      editBtn.textContent = state.playlistEditMode ? '完了' : '編集';
      editBtn.addEventListener('click', () => {
        state.playlistEditMode = !state.playlistEditMode;
        renderPlaylistsView();
        updateTopNavBar();
      });
      right.appendChild(editBtn);
    }
  } else if (state.activeTab === 'playlists' && state.playlists.length >= 2) {
    const editBtn = document.createElement('button');
    editBtn.className = `nav-text-btn${state.playlistsOverviewEditMode ? ' bold' : ''}`;
    editBtn.textContent = state.playlistsOverviewEditMode ? '完了' : '編集';
    editBtn.addEventListener('click', () => {
      state.playlistsOverviewEditMode = !state.playlistsOverviewEditMode;
      renderPlaylistsView();
      updateTopNavBar();
    });
    right.appendChild(editBtn);
  }
}

function switchTab(tabName) {
  state.activeTab = tabName;
  if (tabName !== 'playlists') {
    state.playlistEditMode = false;
    state.playlistsOverviewEditMode = false;
  }

  document.querySelectorAll('.tab-view').forEach((v) => v.classList.remove('active'));
  document.getElementById(`view-${tabName}`).classList.add('active');

  document.querySelectorAll('.tab-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });

  const mainScroll = document.getElementById('main-scroll');
  mainScroll.scrollTop = 0;
  document.getElementById('top-nav').classList.remove('scrolled');
  updateTopNavBar();

  if (tabName === 'manage') {
    updateStorageView();
  }
}

/* =========================================================
   12. Modals (Track Edit, Lyrics Editor & Tap-Sync, Playlists)
========================================================= */
let modalDoneHandler = null;
let modalCloseCleanup = null;

function openModal({ title, bodyHtml, doneLabel = '完了', showDone = true, onDone = null, onClose = null }) {
  if (modalCloseCleanup) {
    try { modalCloseCleanup(); } catch {}
    modalCloseCleanup = null;
  }
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = bodyHtml;
  const doneBtn = document.getElementById('modal-btn-done');
  doneBtn.textContent = doneLabel;
  doneBtn.classList.toggle('hidden', !showDone);
  modalDoneHandler = onDone;
  modalCloseCleanup = onClose;
  document.getElementById('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  if (modalCloseCleanup) {
    try { modalCloseCleanup(); } catch {}
    modalCloseCleanup = null;
  }
  document.getElementById('modal-backdrop').classList.add('hidden');
  modalDoneHandler = null;
}

function openTrackActionModal(track) {
  openModal({
    title: track.title,
    showDone: false,
    bodyHtml: `
      <div class="modal-action-list">
        <button class="modal-action-item" id="act-add-pl">プレイリストに追加</button>
        <button class="modal-action-item" id="act-edit-lyrics">歌詞を編集・同期</button>
        <button class="modal-action-item" id="act-edit-track">曲情報・ジャケットを編集</button>
        <button class="modal-action-item danger" id="act-delete-track">ライブラリから削除</button>
      </div>
    `,
  });
  document.getElementById('act-add-pl').onclick = () => {
    closeModal();
    openPickPlaylistForTrackModal(track);
  };
  document.getElementById('act-edit-lyrics').onclick = () => {
    closeModal();
    openLyricsEditorModal(track);
  };
  document.getElementById('act-edit-track').onclick = () => {
    closeModal();
    openEditTrackModal(track);
  };
  document.getElementById('act-delete-track').onclick = async () => {
    closeModal();
    await deleteTrackCompletely(track.id);
  };
}

function openLyricsEditorModal(track) {
  let activePane = 'text'; // 'text' | 'sync'
  let syncItems = [];
  let syncCursor = 0;
  let clockTimer = null;

  const parseRawToSyncItems = (raw) => {
    const lines = (raw || '').replace(/\r\n?/g, '\n').split('\n');
    const tagRe = /^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]\s*/;
    const out = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^\[(ti|ar|al|au|length|by|re|ve|offset):.*\]$/i.test(trimmed)) continue;
      const m = trimmed.match(tagRe);
      if (m) {
        const mins = parseInt(m[1], 10);
        const secs = parseInt(m[2], 10);
        const fracStr = m[3] || '0';
        const frac = fracStr.length === 3
          ? parseInt(fracStr, 10) / 1000
          : fracStr.length === 2
            ? parseInt(fracStr, 10) / 100
            : parseInt(fracStr, 10) / 10;
        const text = trimmed.replace(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g, '').trim();
        out.push({ time: mins * 60 + secs + frac, text: text || '• • •' });
      } else {
        out.push({ time: null, text: trimmed });
      }
    }
    return out;
  };

  const serializeSyncItemsToLrc = (items) => {
    return items
      .map((item) => {
        const cleanText = item.text === '• • •' ? '' : item.text;
        if (item.time !== null && Number.isFinite(item.time)) {
          return `[${formatLrcTime(item.time)}]${cleanText ? ' ' + cleanText : ''}`;
        }
        return cleanText;
      })
      .join('\n');
  };

  openModal({
    title: `歌詞：${track.title}`,
    doneLabel: '保存',
    bodyHtml: `
      <div class="lyrics-mode-tabs">
        <button type="button" class="lyrics-mode-tab active" id="tab-lyrics-text">テキスト編集</button>
        <button type="button" class="lyrics-mode-tab" id="tab-lyrics-sync">タップで簡単同期</button>
      </div>

      <!-- Pane 1: Text Editor -->
      <div id="pane-lyrics-text" class="lyrics-pane">
        <div class="lyrics-toolbar-row">
          <button type="button" class="lyrics-mini-btn accent" id="btn-import-lrc">.lrc / .txt 読込</button>
          <button type="button" class="lyrics-mini-btn" id="btn-clear-lyrics">クリア</button>
        </div>
        <textarea id="lyrics-textarea" class="lyrics-textarea" placeholder="ここに歌詞を貼り付けてください。&#10;&#10;時間付き（LRC形式）もそのまま使えます：&#10;[00:12.50] 最初のフレーズ&#10;[00:18.20] 次のフレーズ"></textarea>
        <p class="lyrics-help-note">普通の歌詞を貼ってから上の「タップで簡単同期」を開くと、曲を流しながらボタンひとつで同期歌詞を作れます。</p>
      </div>

      <!-- Pane 2: Tap-to-Sync Studio -->
      <div id="pane-lyrics-sync" class="lyrics-pane hidden">
        <div class="sync-transport-bar">
          <div class="sync-transport-btns">
            <button type="button" class="lyrics-mini-btn accent" id="btn-sync-play">再生 / 一時停止</button>
            <button type="button" class="lyrics-mini-btn" id="btn-sync-back3">-3秒</button>
            <button type="button" class="lyrics-mini-btn" id="btn-sync-reset">時刻リセット</button>
          </div>
          <span class="sync-time-readout" id="sync-time-readout">00:00.00</span>
        </div>
        <div class="sync-lines-box" id="sync-lines-box"></div>
        <div class="sync-action-row">
          <button type="button" class="sync-undo-btn" id="btn-sync-undo">1行戻す</button>
          <button type="button" class="sync-stamp-btn" id="btn-sync-stamp">この行をタイミング記録</button>
        </div>
        <p class="lyrics-help-note">歌い出しに合わせて赤いボタンをタップ。行をタップするとその行からやり直せます。</p>
      </div>
    `,
    onDone: async () => {
      const ta = document.getElementById('lyrics-textarea');
      const finalLyrics = activePane === 'sync'
        ? serializeSyncItemsToLrc(syncItems).trim()
        : (ta ? ta.value.trim() : '');

      track.lyrics = finalLyrics;
      await dbPut(STORE_TRACKS, track);
      if (state.currentTrackId === track.id) {
        renderFullPlayerLyrics(track);
        syncActiveLyricLine(true);
      }
      updateStorageView();
      closeModal();
      showToast(finalLyrics ? '歌詞を保存しました' : '歌詞を削除しました');
    },
    onClose: () => {
      if (clockTimer) {
        clearInterval(clockTimer);
        clockTimer = null;
      }
    },
  });

  const ta = document.getElementById('lyrics-textarea');
  const tabText = document.getElementById('tab-lyrics-text');
  const tabSync = document.getElementById('tab-lyrics-sync');
  const paneText = document.getElementById('pane-lyrics-text');
  const paneSync = document.getElementById('pane-lyrics-sync');
  const syncBox = document.getElementById('sync-lines-box');
  const timeReadout = document.getElementById('sync-time-readout');
  const stampBtn = document.getElementById('btn-sync-stamp');

  ta.value = track.lyrics || '';

  const renderSyncList = () => {
    syncBox.innerHTML = '';
    if (!syncItems.length) {
      syncBox.innerHTML = '<div style="padding:20px;text-align:center;font-size:13px;color:var(--text-secondary);">先に「テキスト編集」に歌詞を貼り付けてください</div>';
      stampBtn.disabled = true;
      stampBtn.style.opacity = '0.5';
      return;
    }

    stampBtn.disabled = false;
    stampBtn.style.opacity = '1';

    syncItems.forEach((item, idx) => {
      const row = document.createElement('div');
      const isCursor = idx === syncCursor;
      const isStamped = item.time !== null;
      row.className = `sync-line-row${isCursor ? ' is-cursor' : ''}${isStamped ? ' is-stamped' : ''}`;
      row.innerHTML = `
        <span class="sync-line-badge">${isStamped ? formatLrcTime(item.time) : '未設定'}</span>
        <span class="sync-line-text">${escapeHtml(item.text)}</span>
      `;
      row.addEventListener('click', () => {
        syncCursor = idx;
        renderSyncList();
      });
      syncBox.appendChild(row);
    });

    const curRow = syncBox.querySelector('.sync-line-row.is-cursor');
    if (curRow) {
      const targetTop = Math.max(0, curRow.offsetTop - syncBox.clientHeight * 0.32);
      syncBox.scrollTo({ top: targetTop, behavior: 'smooth' });
    }
  };

  const ensureThisTrackLoaded = () => {
    if (state.currentTrackId === track.id) return true;
    const allIds = state.tracks.map((t) => t.id);
    playTrackFromList(track.id, allIds, false);
    return false;
  };

  const switchEditorPane = (nextPane) => {
    if (nextPane === activePane) return;
    if (nextPane === 'sync') {
      syncItems = parseRawToSyncItems(ta.value);
      const firstUnstamped = syncItems.findIndex((item) => item.time === null);
      syncCursor = firstUnstamped >= 0 ? firstUnstamped : 0;
      renderSyncList();
    } else {
      if (syncItems.length) {
        ta.value = serializeSyncItemsToLrc(syncItems);
      }
    }
    activePane = nextPane;
    tabText.classList.toggle('active', activePane === 'text');
    tabSync.classList.toggle('active', activePane === 'sync');
    paneText.classList.toggle('hidden', activePane !== 'text');
    paneSync.classList.toggle('hidden', activePane !== 'sync');
  };

  tabText.addEventListener('click', () => switchEditorPane('text'));
  tabSync.addEventListener('click', () => switchEditorPane('sync'));

  document.getElementById('btn-clear-lyrics').addEventListener('click', () => {
    ta.value = '';
    ta.focus();
  });

  document.getElementById('btn-import-lrc').addEventListener('click', () => {
    state.lrcFileCallback = (text) => {
      ta.value = text;
      showToast('歌詞ファイルを読み込みました');
    };
    const input = document.getElementById('input-lrc-file');
    input.value = '';
    input.click();
  });

  document.getElementById('btn-sync-play').addEventListener('click', () => {
    const alreadyLoaded = ensureThisTrackLoaded();
    if (alreadyLoaded) togglePlayPause();
  });

  document.getElementById('btn-sync-back3').addEventListener('click', () => {
    if (state.currentTrackId !== track.id) return;
    audio.currentTime = Math.max(0, (audio.currentTime || 0) - 3);
    updatePositionState();
  });

  document.getElementById('btn-sync-reset').addEventListener('click', () => {
    syncItems.forEach((item) => { item.time = null; });
    syncCursor = 0;
    if (state.currentTrackId === track.id) {
      audio.currentTime = 0;
    }
    renderSyncList();
    showToast('タイミングをリセットしました', 1600);
  });

  document.getElementById('btn-sync-undo').addEventListener('click', () => {
    if (!syncItems.length) return;
    const target = Math.max(0, syncCursor - 1);
    syncItems[target].time = null;
    syncCursor = target;
    renderSyncList();
  });

  stampBtn.addEventListener('click', () => {
    if (!syncItems.length) return;
    if (state.currentTrackId !== track.id) {
      ensureThisTrackLoaded();
    } else if (audio.paused) {
      audio.play().catch(() => {});
    }

    if (syncCursor >= syncItems.length) {
      showToast('すべての行を記録済みです。「保存」を押してください');
      return;
    }

    syncItems[syncCursor].time = Math.max(0, audio.currentTime || 0);
    syncCursor++;
    renderSyncList();

    if (syncCursor >= syncItems.length) {
      showToast('最後の行まで記録しました！右上の「保存」を押してください', 3000);
    }
  });

  clockTimer = setInterval(() => {
    if (!timeReadout) return;
    const t = state.currentTrackId === track.id ? (audio.currentTime || 0) : 0;
    timeReadout.textContent = formatLrcTime(t);
  }, 60);
}

function openEditTrackModal(track) {
  let pendingArtwork = track.artwork || '';
  openModal({
    title: '曲情報を編集',
    doneLabel: '保存',
    bodyHtml: `
      <div class="modal-art-editor">
        <div class="modal-art-preview" id="edit-art-preview">
          ${pendingArtwork
            ? `<img src="${pendingArtwork}" alt="">`
            : `<div class="art-placeholder mini"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg></div>`}
        </div>
        <button class="secondary-pill-btn" id="btn-edit-art-pick">ジャケット画像を変更</button>
      </div>
      <div class="form-group">
        <label>曲名</label>
        <input type="text" id="edit-track-title" class="ios-input" value="${escapeHtml(track.title)}">
      </div>
      <div class="form-group">
        <label>アーティスト</label>
        <input type="text" id="edit-track-artist" class="ios-input" value="${escapeHtml(track.artist)}">
      </div>
      <div class="form-group">
        <label>アルバム</label>
        <input type="text" id="edit-track-album" class="ios-input" value="${escapeHtml(track.album || '')}">
      </div>
    `,
    onDone: async () => {
      track.title = document.getElementById('edit-track-title').value.trim() || track.title;
      track.artist = document.getElementById('edit-track-artist').value.trim() || '不明なアーティスト';
      track.album = document.getElementById('edit-track-album').value.trim() || 'シングル';
      track.artwork = pendingArtwork;
      track.artworkBytes = estimateStringBytes(pendingArtwork);
      await dbPut(STORE_TRACKS, track);
      if (state.currentTrackId === track.id) {
        updatePlayerVisuals(track);
        updateMediaSession(track);
      }
      renderAll();
      closeModal();
      showToast('曲情報を更新しました');
    },
  });

  document.getElementById('btn-edit-art-pick').onclick = () => {
    pickImageFile(async (dataUrl) => {
      pendingArtwork = dataUrl;
      document.getElementById('edit-art-preview').innerHTML = `<img src="${dataUrl}" alt="">`;
    });
  };
}

function openCreatePlaylistModal() {
  state.playlistsOverviewEditMode = false;
  openModal({
    title: '新規プレイリスト',
    doneLabel: '作成',
    bodyHtml: `
      <div class="form-group">
        <label>プレイリスト名</label>
        <input type="text" id="input-pl-name" class="ios-input" placeholder="例：通勤お気に入り" autofocus>
      </div>
    `,
    onDone: async () => {
      const name = document.getElementById('input-pl-name').value.trim();
      if (!name) {
        showToast('プレイリスト名を入力してください');
        return;
      }
      const pl = {
        id: generateId('pl'),
        name,
        cover: '',
        trackIds: [],
        order: 0,
        createdAt: Date.now(),
      };
      state.playlists.unshift(pl);
      await persistPlaylistOrder();
      closeModal();
      renderAll();
      showToast(`「${name}」を作成しました`);
    },
  });
}

function openRenamePlaylistModal(pl) {
  openModal({
    title: 'プレイリスト名を変更',
    doneLabel: '保存',
    bodyHtml: `
      <div class="form-group">
        <label>新しい名前</label>
        <input type="text" id="input-pl-rename" class="ios-input" value="${escapeHtml(pl.name)}">
      </div>
    `,
    onDone: async () => {
      const name = document.getElementById('input-pl-rename').value.trim();
      if (!name) return;
      pl.name = name;
      await dbPut(STORE_PLAYLISTS, pl);
      closeModal();
      renderAll();
      showToast('名前を変更しました');
    },
  });
}

function openPickPlaylistForTrackModal(track) {
  if (!state.playlists.length) {
    showToast('先にプレイリストを作成してください');
    openCreatePlaylistModal();
    return;
  }

  openModal({
    title: 'プレイリストに追加',
    showDone: false,
    bodyHtml: `
      <div class="modal-action-list" id="pick-pl-list">
        ${state.playlists
          .map(
            (p) => `<button class="modal-action-item" data-pl-id="${p.id}">
              <span>${escapeHtml(p.name)}</span>
              <span style="color:var(--text-secondary);font-size:13px">${(p.trackIds || []).length}曲</span>
            </button>`
          )
          .join('')}
      </div>
    `,
  });

  document.querySelectorAll('#pick-pl-list [data-pl-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pl = state.playlists.find((p) => p.id === btn.dataset.plId);
      if (!pl) return;
      if (!pl.trackIds.includes(track.id)) {
        pl.trackIds.push(track.id);
        await dbPut(STORE_PLAYLISTS, pl);
        renderAll();
        showToast(`「${pl.name}」に追加しました`);
      } else {
        showToast('すでに追加されています');
      }
      closeModal();
    });
  });
}

function openAddSongsToPlaylistModal(pl) {
  const selected = new Set(pl.trackIds || []);
  openModal({
    title: 'プレイリストの曲を選択',
    doneLabel: '完了',
    bodyHtml: state.tracks.length
      ? state.tracks
          .map(
            (t) => `<div class="pick-track-row${selected.has(t.id) ? ' selected' : ''}" data-tid="${t.id}">
              <div class="pick-checkbox"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><polyline points="20 6 9 17 4 12"/></svg></div>
              <div style="min-width:0;flex:1">
                <div style="font-size:15px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(t.title)}</div>
                <div style="font-size:12px;color:var(--text-secondary)">${escapeHtml(t.artist)}</div>
              </div>
            </div>`
          )
          .join('')
      : '<p style="text-align:center;color:var(--text-secondary)">ライブラリに曲がありません</p>',
    onDone: async () => {
      const preserved = (pl.trackIds || []).filter((id) => selected.has(id));
      const newlyAdded = Array.from(selected).filter((id) => !preserved.includes(id));
      pl.trackIds = [...preserved, ...newlyAdded];
      await dbPut(STORE_PLAYLISTS, pl);
      closeModal();
      renderAll();
    },
  });

  document.querySelectorAll('.pick-track-row').forEach((row) => {
    row.addEventListener('click', () => {
      const tid = row.dataset.tid;
      if (selected.has(tid)) {
        selected.delete(tid);
        row.classList.remove('selected');
      } else {
        selected.add(tid);
        row.classList.add('selected');
      }
    });
  });
}

async function deleteTrackCompletely(trackId) {
  await dbDelete(STORE_TRACKS, trackId);
  await dbDelete(STORE_AUDIO, trackId);
  removeFromUrlCache(trackId);
  state.tracks = state.tracks.filter((t) => t.id !== trackId);

  for (const pl of state.playlists) {
    if (pl.trackIds.includes(trackId)) {
      pl.trackIds = pl.trackIds.filter((id) => id !== trackId);
      await dbPut(STORE_PLAYLISTS, pl);
    }
  }

  state.queue = state.queue.filter((id) => id !== trackId);

  if (state.currentTrackId === trackId) {
    state.isTransitioning = false;
    audio.pause();
    state.isPlaying = false;
    state.currentTrackId = null;
    state.currentObjectUrl = null;
    document.getElementById('mini-player').classList.add('hidden');
    closeFullPlayer();
  } else {
    preloadNeighbors();
  }

  renderAll();
  showToast('曲を削除しました');
}

function pickImageFile(callback) {
  state.imagePickerCallback = callback;
  const input = document.getElementById('input-image-picker');
  input.value = '';
  input.click();
}

/* =========================================================
   13. Fullscreen Player Gestures & iOS Scrubbing Bar
========================================================= */
function openFullPlayer() {
  if (!state.currentTrackId) return;
  const fp = document.getElementById('full-player');
  fp.classList.add('open');
  fp.setAttribute('aria-hidden', 'false');
  requestAnimationFrame(() => {
    applyMarqueeIfOverflow('fp-title-marquee', 'fp-title');
    applyMarqueeIfOverflow('fp-artist-marquee', 'fp-artist');
    if (state.lyricsMode) {
      syncActiveLyricLine(true);
      startLyricsSyncLoop();
    }
  });
}

function closeFullPlayer() {
  const fp = document.getElementById('full-player');
  fp.classList.remove('open', 'dragging');
  fp.style.transform = '';
  fp.setAttribute('aria-hidden', 'true');
  stopLyricsSyncLoop();
}

function setupFullPlayerGestures() {
  const fp = document.getElementById('full-player');
  const seekSection = document.getElementById('fp-seek-section');
  const seekTrack = document.getElementById('fp-seek-track');
  const lyricsScroll = document.getElementById('fp-lyrics-scroll');

  let startY = 0;
  let currentDy = 0;
  let swipeActive = false;

  if (lyricsScroll) {
    const pauseAutoScroll = () => {
      state.userLyricsScrollUntil = Date.now() + 4000;
    };
    lyricsScroll.addEventListener('touchstart', pauseAutoScroll, { passive: true });
    lyricsScroll.addEventListener('wheel', pauseAutoScroll, { passive: true });
  }

  fp.addEventListener('touchstart', (e) => {
    if (
      e.target.closest('#fp-seek-section') ||
      e.target.closest('#fp-lyrics-stage') ||
      e.target.closest('button')
    ) return;
    startY = e.touches[0].clientY;
    currentDy = 0;
    swipeActive = true;
    fp.classList.add('dragging');
  }, { passive: true });

  fp.addEventListener('touchmove', (e) => {
    if (!swipeActive) return;
    const dy = e.touches[0].clientY - startY;
    if (dy > 0) {
      currentDy = dy;
      fp.style.transform = `translateY(${dy}px)`;
    }
  }, { passive: true });

  fp.addEventListener('touchend', () => {
    if (!swipeActive) return;
    swipeActive = false;
    fp.classList.remove('dragging');
    if (currentDy > 110) {
      closeFullPlayer();
    } else {
      fp.style.transform = '';
    }
  });

  const updateSeekFromClientX = (clientX, commit = false) => {
    const rect = seekTrack.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    document.getElementById('fp-seek-fill').style.width = `${ratio * 100}%`;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      const targetTime = ratio * audio.duration;
      document.getElementById('fp-time-current').textContent = formatTime(targetTime);
      document.getElementById('fp-time-remaining').textContent = `-${formatTime(audio.duration - targetTime)}`;
      if (commit) {
        audio.currentTime = targetTime;
        updatePositionState();
        state.userLyricsScrollUntil = 0;
        syncActiveLyricLine(true);
      }
    }
  };

  seekSection.addEventListener('touchstart', (e) => {
    e.stopPropagation();
    state.isScrubbing = true;
    seekSection.classList.add('scrubbing');
    updateSeekFromClientX(e.touches[0].clientX, false);
  }, { passive: true });

  seekSection.addEventListener('touchmove', (e) => {
    if (!state.isScrubbing) return;
    e.preventDefault();
    updateSeekFromClientX(e.touches[0].clientX, false);
  }, { passive: false });

  seekSection.addEventListener('touchend', (e) => {
    if (!state.isScrubbing) return;
    const touch = e.changedTouches[0];
    updateSeekFromClientX(touch.clientX, true);
    state.isScrubbing = false;
    seekSection.classList.remove('scrubbing');
  });

  seekSection.addEventListener('mousedown', (e) => {
    state.isScrubbing = true;
    seekSection.classList.add('scrubbing');
    updateSeekFromClientX(e.clientX, false);
    const onMove = (me) => updateSeekFromClientX(me.clientX, false);
    const onUp = (ue) => {
      updateSeekFromClientX(ue.clientX, true);
      state.isScrubbing = false;
      seekSection.classList.remove('scrubbing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

/* =========================================================
   14. Event Binding & Initialization
========================================================= */
async function reloadStateFromDB() {
  const [tracks, playlists] = await Promise.all([
    dbGetAll(STORE_TRACKS),
    dbGetAll(STORE_PLAYLISTS),
  ]);
  state.tracks = tracks.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  state.playlists = playlists.sort((a, b) => {
    const hasOrderA = typeof a.order === 'number';
    const hasOrderB = typeof b.order === 'number';
    if (hasOrderA && hasOrderB) return a.order - b.order;
    if (hasOrderA) return -1;
    if (hasOrderB) return 1;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
}

function bindEvents() {
  const mainScroll = document.getElementById('main-scroll');
  const topNav = document.getElementById('top-nav');
  mainScroll.addEventListener('scroll', () => {
    topNav.classList.toggle('scrolled', mainScroll.scrollTop > 36);
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopLyricsSyncLoop();
    } else if (state.isPlaying) {
      preloadNeighbors();
      startLyricsSyncLoop();
    }
  });

  document.querySelectorAll('.tab-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  const triggerAddAudio = () => {
    const input = document.getElementById('input-audio-files');
    input.value = '';
    input.click();
  };
  document.getElementById('btn-add-tracks-top').addEventListener('click', triggerAddAudio);
  document.getElementById('btn-add-tracks-empty').addEventListener('click', triggerAddAudio);
  document.getElementById('input-audio-files').addEventListener('change', (e) => {
    handleImportAudioFiles(e.target.files);
  });

  document.getElementById('btn-play-all').addEventListener('click', () => {
    state.shuffle = false;
    const ids = state.tracks.map((t) => t.id);
    if (ids.length) playTrackFromList(ids[0], ids, false);
  });
  document.getElementById('btn-shuffle-all').addEventListener('click', () => {
    const ids = state.tracks.map((t) => t.id);
    if (ids.length) playTrackFromList(null, ids, true);
  });

  document.getElementById('btn-create-playlist').addEventListener('click', openCreatePlaylistModal);
  document.getElementById('btn-create-playlist-empty').addEventListener('click', openCreatePlaylistModal);

  const getCurrentPl = () => state.playlists.find((p) => p.id === state.selectedPlaylistId);

  document.getElementById('btn-pl-play').addEventListener('click', () => {
    const pl = getCurrentPl();
    if (pl && pl.trackIds.length) {
      state.shuffle = false;
      playTrackFromList(pl.trackIds[0], pl.trackIds, false);
    }
  });
  document.getElementById('btn-pl-shuffle').addEventListener('click', () => {
    const pl = getCurrentPl();
    if (pl && pl.trackIds.length) playTrackFromList(null, pl.trackIds, true);
  });
  document.getElementById('btn-pl-add-songs').addEventListener('click', () => {
    const pl = getCurrentPl();
    if (pl) openAddSongsToPlaylistModal(pl);
  });
  document.getElementById('btn-pl-add-songs-empty').addEventListener('click', () => {
    const pl = getCurrentPl();
    if (pl) openAddSongsToPlaylistModal(pl);
  });
  document.getElementById('btn-pl-rename').addEventListener('click', () => {
    const pl = getCurrentPl();
    if (pl) openRenamePlaylistModal(pl);
  });
  document.getElementById('btn-pl-delete').addEventListener('click', async () => {
    const pl = getCurrentPl();
    if (!pl) return;
    await dbDelete(STORE_PLAYLISTS, pl.id);
    state.playlists = state.playlists.filter((p) => p.id !== pl.id);
    await persistPlaylistOrder();
    state.selectedPlaylistId = null;
    state.playlistEditMode = false;
    renderAll();
    showToast('プレイリストを削除しました');
  });
  document.getElementById('btn-pl-change-cover').addEventListener('click', () => {
    const pl = getCurrentPl();
    if (!pl) return;
    pickImageFile(async (dataUrl) => {
      pl.cover = dataUrl;
      await dbPut(STORE_PLAYLISTS, pl);
      renderAll();
      showToast('カバー画像を変更しました');
    });
  });

  const searchInput = document.getElementById('search-input');
  const clearBtn = document.getElementById('btn-search-clear');
  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    clearBtn.classList.toggle('hidden', !state.searchQuery);
    renderSearchView();
  });
  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    state.searchQuery = '';
    clearBtn.classList.add('hidden');
    renderSearchView();
  });

  document.getElementById('btn-toggle-heavy-tracks').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    const panel = document.getElementById('heavy-tracks-panel');
    const isHidden = panel.classList.toggle('hidden');
    btn.classList.toggle('open', !isHidden);
  });

  document.getElementById('btn-export-backup').addEventListener('click', exportBackupFile);
  document.getElementById('btn-import-backup').addEventListener('click', () => {
    const input = document.getElementById('input-backup-file');
    input.value = '';
    input.click();
  });
  document.getElementById('input-backup-file').addEventListener('change', (e) => {
    handleImportBackupFile(e.target.files[0]);
  });

  document.getElementById('btn-bulk-relink').addEventListener('click', () => {
    const input = document.getElementById('input-relink-bulk');
    input.value = '';
    input.click();
  });
  document.getElementById('input-relink-bulk').addEventListener('change', (e) => {
    handleBulkRelinkFiles(e.target.files);
  });
  document.getElementById('input-relink-single').addEventListener('change', (e) => {
    handleSingleRelinkFile(e.target.files[0]);
  });

  document.getElementById('input-image-picker').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file && state.imagePickerCallback) {
      const dataUrl = await compressImageToDataUrl(file, 600, 0.85);
      state.imagePickerCallback(dataUrl);
      state.imagePickerCallback = null;
    }
  });

  document.getElementById('input-lrc-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (file && state.lrcFileCallback) {
      const text = await file.text();
      state.lrcFileCallback(text);
      state.lrcFileCallback = null;
    }
  });

  document.getElementById('mini-open-trigger').addEventListener('click', openFullPlayer);
  document.getElementById('fp-grabber-zone').addEventListener('click', closeFullPlayer);
  document.getElementById('mini-btn-play').addEventListener('click', togglePlayPause);
  document.getElementById('mini-btn-next').addEventListener('click', () => playNext(false));
  document.getElementById('fp-btn-play').addEventListener('click', togglePlayPause);
  document.getElementById('fp-btn-next').addEventListener('click', () => playNext(false));
  document.getElementById('fp-btn-prev').addEventListener('click', playPrev);

  document.getElementById('fp-btn-lyrics').addEventListener('click', () => toggleLyricsMode());

  const openCurrentTrackLyrics = () => {
    const track = getTrackById(state.currentTrackId);
    if (track) openLyricsEditorModal(track);
  };
  document.getElementById('fp-btn-edit-lyrics').addEventListener('click', openCurrentTrackLyrics);
  document.getElementById('fp-btn-add-lyrics-empty').addEventListener('click', openCurrentTrackLyrics);

  document.getElementById('fp-btn-shuffle').addEventListener('click', () => {
    state.shuffle = !state.shuffle;
    if (state.shuffle && state.queue.length > 1) {
      state.queue = shuffleArray(state.queue, state.currentTrackId);
      state.queueIndex = 0;
      preloadNeighbors();
    }
    updatePlayPauseIcons();
    showToast(state.shuffle ? 'シャッフル：オン' : 'シャッフル：オフ', 1500);
  });

  document.getElementById('fp-btn-repeat').addEventListener('click', () => {
    const order = ['off', 'all', 'one'];
    state.repeatMode = order[(order.indexOf(state.repeatMode) + 1) % order.length];
    audio.loop = state.repeatMode === 'one';
    updatePlayPauseIcons();
    preloadNeighbors();
    const labels = { off: 'リピート：オフ', all: '全曲リピート', one: '1曲リピート' };
    showToast(labels[state.repeatMode], 1500);
  });

  document.getElementById('fp-btn-more').addEventListener('click', () => {
    const track = getTrackById(state.currentTrackId);
    if (track) openTrackActionModal(track);
  });
  document.getElementById('fp-btn-add-pl').addEventListener('click', () => {
    const track = getTrackById(state.currentTrackId);
    if (track) openPickPlaylistForTrackModal(track);
  });

  document.getElementById('modal-btn-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });
  document.getElementById('modal-btn-done').addEventListener('click', () => {
    if (modalDoneHandler) modalDoneHandler();
  });

  // Audio Engine Events
  audio.addEventListener('playing', () => {
    state.isTransitioning = false;
    state.isPlaying = true;
    updatePlayPauseIcons();
    updatePositionState();
    preloadNeighbors();
    startLyricsSyncLoop();
  });
  audio.addEventListener('canplay', () => {
    if (state.isTransitioning && audio.paused) {
      audio.play().catch(() => {});
    }
  });
  audio.addEventListener('durationchange', updatePositionState);
  audio.addEventListener('seeked', () => {
    syncActiveLyricLine(true);
  });
  audio.addEventListener('pause', () => {
    // Keep iOS background audio session alive during track-end / track-switch
    if (state.isTransitioning || audio.ended) return;
    state.isPlaying = false;
    stopLyricsSyncLoop();
    updatePlayPauseIcons();
  });
  audio.addEventListener('ended', () => {
    if (Date.now() - state.lastAutoAdvanceAt < 1500) return;
    state.lastAutoAdvanceAt = Date.now();
    playNext(true);
  });
  audio.addEventListener('error', () => {
    state.isTransitioning = false;
    if (!state.currentTrackId) return;
    const code = audio.error ? audio.error.code : 0;
    showToast(`音声の読み込みに失敗しました（コード: ${code}）`, 4000);
  });
  audio.addEventListener('timeupdate', () => {
    if (state.isScrubbing) return;
    const dur = audio.duration;
    const cur = audio.currentTime || 0;
    if (Number.isFinite(dur) && dur > 0) {
      document.getElementById('fp-seek-fill').style.width = `${(cur / dur) * 100}%`;
      document.getElementById('fp-time-current').textContent = formatTime(cur);
      document.getElementById('fp-time-remaining').textContent = `-${formatTime(Math.max(0, dur - cur))}`;

      if (state.lyricsMode) {
        syncActiveLyricLine(false);
      }

      // Pre-end handoff while screen is locked / in background so iOS never suspends the session
      if (
        document.hidden &&
        !state.isTransitioning &&
        state.isPlaying &&
        state.repeatMode !== 'one' &&
        dur > 3 &&
        dur - cur <= 0.45 &&
        Date.now() - state.lastAutoAdvanceAt > 1500
      ) {
        const nextIdx = getNextQueueIndex(true);
        if (nextIdx >= 0 && urlCache.has(state.queue[nextIdx])) {
          state.lastAutoAdvanceAt = Date.now();
          playNext(true);
        }
      }
    }
  });
}

async function initApp() {
  generateAppleTouchIcon();
  audio = createCleanAudioElement();
  db = await openDB();
  await reloadStateFromDB();
  bindEvents();
  setupFullPlayerGestures();
  mountAudioDiagnosticCard();
  renderAll();
  warmInitialTracks(state.tracks.map((t) => t.id), 5);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

document.addEventListener('DOMContentLoaded', initApp);
