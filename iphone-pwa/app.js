const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const audio = $('#audioPlayer');
const state = { stations: [], genre: 'all', query: '', favorites: new Set(), currentId: null, currentType: null, toastTimer: 0, volume: 1, tvoeFmTrack: null, installPrompt: null, vkToken: '', vkUserId: '', vkMode: 'mine', vkTracks: [], vkOffset: 0, vkTotal: 0, vkPlaylists: [], vkSelectedPlaylist: null, vkSearchQuery: '', vkQueue: [], vkQueueIndex: -1, vkJsonpSeq: 0, vkRefreshPending: false, vkInitialized: false };
const themeKeys = ['midnight', 'neon', 'emerald', 'sunset', 'arctic'];
const themeColors = { midnight: '#0b0c12', neon: '#0d0915', emerald: '#08110f', sunset: '#120d0b', arctic: '#edf2fb' };
let activeTheme = 'midnight';
try { const storedTheme = localStorage.getItem('mex-web-theme'); if (themeKeys.includes(storedTheme)) activeTheme = storedTheme; } catch { /* optional */ }
document.documentElement.dataset.theme = activeTheme;

function applyTheme(theme) {
  if (!themeKeys.includes(theme)) return;
  activeTheme = theme;
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColors[theme]);
  $$('.theme-option').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.themeChoice === theme)));
  try { localStorage.setItem('mex-web-theme', theme); } catch { /* private browsing can disable storage */ }
}

try { state.favorites = new Set(JSON.parse(localStorage.getItem('mex-iphone-favorites') || '[]')); } catch { state.favorites = new Set(); }
try { state.vkToken = localStorage.getItem('mex-iphone-vk-token') || ''; state.vkUserId = localStorage.getItem('mex-iphone-vk-user') || ''; } catch { /* private browsing can disable storage */ }
try { const storedVolume = Number(localStorage.getItem('mex-iphone-volume')); if (Number.isFinite(storedVolume)) state.volume = Math.max(0, Math.min(1, storedVolume)); } catch { /* optional */ }

const canSetAudioVolume = (() => {
  const probe = document.createElement('audio');
  try { probe.volume = 0.5; return Math.abs(probe.volume - 0.5) < 0.01; }
  catch { return false; }
})();
if (canSetAudioVolume) audio.volume = state.volume;

const icons = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5h3v14H8zM15 5h3v14h-3z"/></svg>'
};

function safeText(value) {
  const span = document.createElement('span');
  span.textContent = String(value ?? '');
  return span.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function activeSourceId() { return state.currentId; }

function updateTransportControls() {
  const canSkip = state.currentType === 'vk' && state.vkQueue.length > 1;
  $('#previousButton').disabled = !canSkip;
  $('#nextButton').disabled = !canSkip;
  $('#volumeButton').classList.toggle('muted', canSetAudioVolume && state.volume === 0);
}

function setPlayerVolume(value) {
  state.volume = Math.max(0, Math.min(1, Number(value)));
  if (!canSetAudioVolume) return;
  audio.volume = state.volume;
  try { localStorage.setItem('mex-iphone-volume', String(state.volume)); } catch { /* optional */ }
  $('#volumeSlider').value = String(Math.round(state.volume * 100));
  updateTransportControls();
}

function showVolumePanel(show = true) {
  const panel = $('#volumePopover');
  panel.classList.toggle('hidden', !show);
  $('#volumeButton').setAttribute('aria-expanded', String(show));
}

function configureVolumeControls() {
  const slider = $('#volumeSlider');
  const row = $('#volumeSliderRow');
  if (canSetAudioVolume) {
    slider.value = String(Math.round(state.volume * 100));
    $('#volumeNote').textContent = 'Измените громкость ползунком или кнопками.';
  } else {
    row.classList.add('hidden');
    const volumeHelp = /Android/i.test(navigator.userAgent)
      ? 'Этот браузер не даёт менять громкость из плеера. Используйте кнопки громкости телефона.'
      : 'Safari на iPhone не даёт веб-приложениям менять системную громкость. Используйте боковые кнопки iPhone или ползунок в Пункте управления.';
    $('#volumeButton').title = 'Изменить системную громкость';
    $('#volumeButton').setAttribute('aria-label', 'Громкость управляется устройством');
    $('#volumeNote').textContent = volumeHelp;
  }
}

function updatePlayerButtons() {
  const playing = !audio.paused && !audio.ended;
  const oldIcon = $('#playIcon');
  if (oldIcon) oldIcon.outerHTML = `${icons[playing ? 'pause' : 'play']}`.replace('<svg', '<svg id="playIcon"');
  $('#playButton').setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
  $$('.station-card').forEach(card => {
    const active = card.dataset.id === activeSourceId();
    card.classList.toggle('playing', active && playing);
    const button = $('.station-play', card);
    if (button) button.innerHTML = `<i class="fa-solid ${active && playing ? 'fa-pause' : 'fa-play'}" aria-hidden="true"></i>`;
  });
  updateTransportControls();
}

function stationCard(station) {
  const active = station.id === state.currentId;
  const isPlaying = active && !audio.paused;
  return `<article class="station-card${isPlaying ? ' playing' : ''}" data-id="${safeText(station.id)}">
    <div class="station-cover"><img src="${safeText(station.cover)}" alt="" loading="lazy" onerror="this.style.display='none'"><span class="station-badge">${safeText(station.badge || 'RADIO')}</span>
      <button class="station-play" data-action="play" aria-label="Слушать ${safeText(station.title)}"><i class="fa-solid ${isPlaying ? 'fa-pause' : 'fa-play'}" aria-hidden="true"></i></button>
    </div>
    <button class="station-favorite${state.favorites.has(station.id) ? ' active' : ''}" data-action="favorite" aria-label="${state.favorites.has(station.id) ? 'Убрать из' : 'Добавить в'} избранное"><i class="${state.favorites.has(station.id) ? 'fa-solid' : 'fa-regular'} fa-heart" aria-hidden="true"></i></button>
    <div class="station-meta"><span class="station-title">${safeText(station.title)}</span><span class="station-subtitle">${safeText(station.subtitle)}</span>${station.id === 'tvoefm' && state.tvoeFmTrack ? `<span class="station-now-playing">♫ ${safeText(state.tvoeFmTrack.artist ? `${state.tvoeFmTrack.artist} — ` : '')}${safeText(state.tvoeFmTrack.title)}</span>` : ''}</div>
  </article>`;
}

function renderStations() {
  const filtered = state.stations.filter(station => {
    const genreMatch = state.genre === 'all' || (state.genre === 'fav' ? state.favorites.has(station.id) : station.genre === state.genre);
    const q = state.query.trim().toLocaleLowerCase('ru');
    return genreMatch && (!q || `${station.title} ${station.subtitle}`.toLocaleLowerCase('ru').includes(q));
  });
  $('#stationGrid').innerHTML = filtered.map(stationCard).join('');
  $('#stationCount').textContent = `${state.stations.length} станций`;
  $('#emptyRadio').classList.toggle('hidden', filtered.length > 0);
  const favorites = state.stations.filter(s => state.favorites.has(s.id));
  $('#favoriteGrid').innerHTML = favorites.map(stationCard).join('');
  $('#emptyFavorites').classList.toggle('hidden', favorites.length > 0);
}

function setView(view) {
  $$('.tab').forEach(tab => tab.classList.toggle('active', tab.dataset.view === view));
  $$('.view').forEach(section => section.classList.toggle('active', section.id === `${view}View`));
  if (view === 'favorites') { state.genre = 'fav'; renderStations(); }
  else if (state.genre === 'fav') { state.genre = 'all'; setGenreButton('all'); renderStations(); }
  if (view === 'vk' && state.vkToken && !state.vkInitialized) setVkConnected(true);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setGenreButton(genre) {
  $$('.filter').forEach(button => button.classList.toggle('active', button.dataset.genre === genre));
}

async function playStation(station) {
  if (state.currentId === station.id && !audio.paused) { audio.pause(); return; }
  state.currentId = station.id;
  state.currentType = 'radio';
  audio.src = station.src;
  $('#playerArt').src = station.cover;
  const liveTrack = station.id === 'tvoefm' ? state.tvoeFmTrack : null;
  $('#playerTitle').textContent = liveTrack?.title || station.title;
  $('#playerSubtitle').textContent = liveTrack ? `${liveTrack.artist ? `${liveTrack.artist} · ` : ''}${station.title}` : station.subtitle;
  $('#liveLabel').textContent = 'ПРЯМОЙ ЭФИР · LIVE';
  $('#playButton').disabled = false;
  setMediaSession(liveTrack?.title || station.title, liveTrack ? `${liveTrack.artist ? `${liveTrack.artist} · ` : ''}${station.title}` : station.subtitle, station.cover);
  renderStations();
  try { await audio.play(); }
  catch { toast('Нажмите «Воспроизвести», чтобы начать эфир.'); }
  updatePlayerButtons();
}

async function refreshTvoeFmTrack() {
  try {
    const response = await fetch('https://tvoefm.fun/api/now', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    const title = String(data.title || data.raw_title || '').trim();
    if (!title || data.online === false) return;
    const track = { title, artist: String(data.artist || '').trim() };
    if (state.tvoeFmTrack?.title === track.title && state.tvoeFmTrack?.artist === track.artist) return;
    state.tvoeFmTrack = track;
    if (state.stations.length) renderStations();
    if (state.currentType === 'radio' && state.currentId === 'tvoefm') {
      const station = state.stations.find(item => item.id === 'tvoefm');
      if (station) {
        const subtitle = `${track.artist ? `${track.artist} · ` : ''}${station.title}`;
        $('#playerTitle').textContent = track.title;
        $('#playerSubtitle').textContent = subtitle;
        setMediaSession(track.title, subtitle, station.cover);
      }
    }
  } catch { /* The station API must allow CORS for the PWA origin. */ }
}

function setMediaSession(title, artist, artwork) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album: 'Mex Player', artwork: [{ src: artwork, sizes: '512x512' }] });
    navigator.mediaSession.setActionHandler('play', () => audio.play().catch(() => {}));
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('nexttrack', playNextTrack);
    navigator.mediaSession.setActionHandler('previoustrack', playPreviousTrack);
  } catch { /* Older Safari versions expose only part of Media Session. */ }
}

const VK_API_VERSION = '5.199';
const VK_API_BASE = 'https://api.vk.com/method/';
const VK_AUTH_URL = 'https://oauth.vk.com/authorize?client_id=6463690&scope=1073737727&redirect_uri=https%3A%2F%2Foauth.vk.com%2Fblank.html&display=mobile&response_type=token';

function vkApi(method, params = {}, token = state.vkToken) {
  if (!token) return Promise.reject(new Error('VK_TOKEN_REQUIRED'));
  if (!/^[a-zA-Z][a-zA-Z0-9.]*$/.test(method)) return Promise.reject(new Error('VK_BAD_METHOD'));
  const callback = `__mexVkJsonp${++state.vkJsonpSeq}_${Date.now()}`;
  const script = document.createElement('script');
  const query = new URLSearchParams({ v: VK_API_VERSION, access_token: token, callback });
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  });
  script.async = true;
  script.referrerPolicy = 'no-referrer';
  script.src = `${VK_API_BASE}${method}?${query.toString()}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      delete window[callback];
      script.remove();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      cleanup();
      reject(new Error('VK_TIMEOUT'));
    }, 20000);
    window[callback] = payload => {
      if (settled) return;
      cleanup();
      if (payload?.error) {
        const error = new Error(payload.error.error_msg || 'VK_API_ERROR');
        error.code = Number(payload.error.error_code || 0);
        reject(error);
      } else {
        resolve(payload?.response);
      }
    };
    script.onerror = () => {
      if (settled) return;
      cleanup();
      reject(new Error('VK_NETWORK'));
    };
    document.head.appendChild(script);
  });
}

function formatVkError(error) {
  if (error?.code === 5 || error?.code === 15) return 'VK отклонил токен или не выданы права на аудиозаписи. Подключите аккаунт снова.';
  if (error?.code === 6 || error?.code === 9) return 'VK просит подождать перед следующим запросом. Попробуйте через несколько секунд.';
  if (error?.message === 'VK_TIMEOUT' || error?.message === 'VK_NETWORK') return 'VK не ответил. Проверьте интернет и повторите.';
  return `Ошибка VK: ${error?.message || 'не удалось выполнить запрос'}`;
}

function parseVkToken(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return null;
  const fragment = raw.includes('#') ? raw.slice(raw.indexOf('#') + 1) : raw;
  const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1).split('#')[0] : '';
  const params = new URLSearchParams(fragment.includes('access_token=') ? fragment : query);
  const token = params.get('access_token') || raw;
  if (!token || /[\s<>"']/.test(token) || token.length < 20) return null;
  return { token, userId: params.get('user_id') || '' };
}

function setVkConnected(connected) {
  $('#vkAuthCard').classList.toggle('hidden', connected);
  $('#vkLibrary').classList.toggle('hidden', !connected);
  if (connected) {
    $('#vkLoginLink').href = VK_AUTH_URL;
    if (!state.vkInitialized) {
      state.vkInitialized = true;
      loadVkProfile().finally(() => setVkMode('mine'));
    }
  } else {
    state.vkInitialized = false;
    $('#vkProfileName').textContent = 'VK подключён';
    $('#vkTrackList').replaceChildren();
    $('#vkPlaylists').replaceChildren();
  }
}

async function loadVkProfile() {
  try {
    const users = await vkApi('users.get');
    const user = Array.isArray(users) ? users[0] : null;
    if (user) {
      state.vkUserId = String(user.id || state.vkUserId || '');
      try { localStorage.setItem('mex-iphone-vk-user', state.vkUserId); } catch { /* optional */ }
      $('#vkProfileName').textContent = [user.first_name, user.last_name].filter(Boolean).join(' ') || `VK ID ${state.vkUserId}`;
    }
  } catch (error) {
    $('#vkStatus').textContent = formatVkError(error);
  }
}

function compactVkTrack(item) {
  const album = item.album || {};
  const thumbs = album.thumbs || item.thumbs || [];
  const thumb = album.thumb || thumbs[0] || {};
  return {
    id: String(item.id || ''), owner_id: String(item.owner_id || ''),
    artist: String(item.artist || 'Неизвестный исполнитель'), title: String(item.title || 'Без названия'),
    duration: Number(item.duration || 0), src: String(item.url || ''),
    cover: String(thumb.photo_300 || thumb.photo_270 || thumb.photo_68 || item.cover || ''),
    album: String(album.title || item.album_title || 'VK Музыка')
  };
}

function renderVkTracks(tracks, append = false) {
  const list = $('#vkTrackList');
  if (!append) list.replaceChildren();
  const base = append ? state.vkTracks.length - tracks.length : 0;
  const html = tracks.map((track, offset) => {
    const index = base + offset;
    const key = `${track.owner_id}_${track.id}`;
    const isPlaying = state.currentType === 'vk' && state.currentId === key && !audio.paused;
    const isMine = String(track.owner_id) === String(state.vkUserId);
    const cover = track.cover || './icon-180.png';
    return `<article class="vk-track${isPlaying ? ' playing' : ''}" data-vk-index="${index}">
      <img class="vk-track-cover" src="${safeText(cover)}" alt="" loading="lazy" onerror="this.src='./icon-180.png'">
      <span class="vk-track-info"><strong>${safeText(track.title)}</strong><small>${safeText(track.artist)}</small></span>
      <span class="vk-track-duration">${formatDuration(track.duration)}</span>
      <button class="vk-track-play" data-action="vk-play" aria-label="Слушать ${safeText(track.title)}"><i class="fa-solid ${isPlaying ? 'fa-pause' : 'fa-play'}" aria-hidden="true"></i></button>
      ${isMine ? '' : `<button class="vk-track-add" data-action="vk-add" aria-label="Добавить в мою музыку" title="Добавить в мою музыку"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>`}
    </article>`;
  }).join('');
  list.insertAdjacentHTML('beforeend', html);
  updatePlayerButtons();
}

function formatDuration(value) {
  const seconds = Math.max(0, Number(value) || 0);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function getVkItems(response) {
  if (Array.isArray(response)) return { items: response, count: response.length };
  return { items: Array.isArray(response?.items) ? response.items : [], count: Number(response?.count || 0) };
}

async function loadVkMine(append = false) {
  const status = $('#vkStatus');
  status.textContent = append ? 'Загружаем следующие треки…' : 'Загружаем вашу музыку…';
  $('#vkMoreButton').classList.add('hidden');
  try {
    if (!state.vkUserId) await loadVkProfile();
    if (!state.vkUserId) throw new Error('VK_USER_ID_MISSING');
    const offset = append ? state.vkOffset : 0;
    const response = await vkApi('audio.get', { owner_id: state.vkUserId, count: 100, offset, extended: 1 });
    const data = getVkItems(response);
    const tracks = data.items.map(compactVkTrack).filter(track => track.id && track.src);
    state.vkTotal = data.count;
    state.vkOffset = offset + data.items.length;
    state.vkTracks = append ? [...state.vkTracks, ...tracks] : tracks;
    renderVkTracks(tracks, append);
    status.textContent = state.vkTracks.length ? `${state.vkTotal || state.vkTracks.length} треков в вашей музыке` : 'В вашей музыке пока нет доступных треков.';
    $('#vkMoreButton').classList.toggle('hidden', state.vkOffset >= state.vkTotal || data.items.length === 0);
  } catch (error) {
    status.textContent = formatVkError(error);
  }
}

async function loadVkMore() {
  if ($('#vkMoreButton').disabled || state.vkOffset >= state.vkTotal) return;
  const button = $('#vkMoreButton');
  button.disabled = true;
  button.textContent = 'Загружаем…';
  const offset = state.vkOffset;
  try {
    let response;
    if (state.vkMode === 'playlist' && state.vkSelectedPlaylist) {
      const playlist = state.vkSelectedPlaylist;
      response = await vkApi('audio.get', { owner_id: playlist.owner_id, album_id: playlist.id, access_key: playlist.access_key, count: 100, offset });
    } else if (state.vkMode === 'search' && state.vkSearchQuery) {
      response = await vkApi('audio.search', { q: state.vkSearchQuery, auto_complete: 1, sort: 2, count: 100, offset });
    } else if (state.vkMode === 'popular') {
      response = await vkApi('audio.getPopular', { count: 100, offset, only_eng: 0 });
    } else if (state.vkMode === 'mine') {
      await loadVkMine(true);
      return;
    } else return;
    const data = getVkItems(response);
    const tracks = data.items.map(compactVkTrack).filter(track => track.id && track.src);
    state.vkOffset = offset + data.items.length;
    state.vkTotal = data.count || state.vkTotal;
    const previousTracks = state.vkTracks;
    state.vkTracks = [...previousTracks, ...tracks];
    if (state.currentType === 'vk' && state.vkQueue === previousTracks) state.vkQueue = state.vkTracks;
    renderVkTracks(tracks, true);
    const label = state.vkMode === 'playlist' ? state.vkSelectedPlaylist?.title : state.vkMode === 'search' ? 'Результаты поиска' : 'Популярные треки';
    $('#vkStatus').textContent = `${label ? `${label} · ` : ''}${state.vkTracks.length} из ${state.vkTotal || state.vkTracks.length} треков`;
    button.classList.toggle('hidden', state.vkOffset >= state.vkTotal || data.items.length === 0);
  } catch (error) {
    $('#vkStatus').textContent = formatVkError(error);
    button.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'Показать ещё';
  }
}

async function loadVkPlaylists() {
  const wrap = $('#vkPlaylists');
  wrap.classList.add('hidden');
  try {
    const response = await vkApi('audio.getPlaylists', { owner_id: state.vkUserId, count: 50, extended: 1 });
    const data = getVkItems(response);
    state.vkPlaylists = data.items.map(item => ({
      id: String(item.id || ''), owner_id: String(item.owner_id || state.vkUserId),
      title: String(item.title || 'Плейлист'), access_key: String(item.access_key || ''), count: Number(item.count || 0)
    })).filter(item => item.id);
    if (!state.vkPlaylists.length) return;
    wrap.innerHTML = state.vkPlaylists.map((playlist, index) => `<button class="vk-playlist" data-playlist-index="${index}">${safeText(playlist.title)} · ${playlist.count}</button>`).join('');
    wrap.classList.remove('hidden');
  } catch { /* Some tokens grant audio access without playlist access. */ }
}

async function loadVkPlaylist(playlist, button) {
  $$('.vk-playlist').forEach(item => item.classList.toggle('active', item === button));
  state.vkMode = 'playlist';
  state.vkSelectedPlaylist = playlist;
  state.vkTracks = [];
  state.vkOffset = 0;
  state.vkTotal = playlist.count;
  $('#vkStatus').textContent = `Открываем «${playlist.title}»…`;
  $('#vkMoreButton').classList.add('hidden');
  try {
    const response = await vkApi('audio.get', { owner_id: playlist.owner_id, album_id: playlist.id, access_key: playlist.access_key, count: 100, offset: 0 });
    const data = getVkItems(response);
    state.vkTracks = data.items.map(compactVkTrack).filter(track => track.id && track.src);
    state.vkOffset = data.items.length;
    state.vkTotal = data.count;
    renderVkTracks(state.vkTracks);
    $('#vkStatus').textContent = `${playlist.title} · ${state.vkTracks.length} из ${state.vkTotal || state.vkTracks.length} треков`;
    $('#vkMoreButton').classList.toggle('hidden', state.vkOffset >= state.vkTotal || data.items.length === 0);
  } catch (error) { $('#vkStatus').textContent = formatVkError(error); }
}

async function loadVkPopular() {
  state.vkMode = 'popular';
  state.vkSelectedPlaylist = null;
  $('#vkStatus').textContent = 'Загружаем популярные треки VK…';
  $('#vkMoreButton').classList.add('hidden');
  try {
    const response = await vkApi('audio.getPopular', { count: 100, offset: 0, only_eng: 0 });
    const data = getVkItems(response);
    state.vkTracks = data.items.map(compactVkTrack).filter(track => track.id && track.src);
    state.vkOffset = state.vkTracks.length;
    state.vkTotal = data.count || state.vkTracks.length;
    renderVkTracks(state.vkTracks);
    $('#vkStatus').textContent = `${state.vkTracks.length} из ${state.vkTotal || state.vkTracks.length} популярных треков`;
    $('#vkMoreButton').classList.toggle('hidden', state.vkOffset >= state.vkTotal);
  } catch (error) { $('#vkStatus').textContent = formatVkError(error); }
}

async function searchVk(query) {
  if (!query.trim()) return;
  state.vkMode = 'search';
  state.vkSelectedPlaylist = null;
  state.vkSearchQuery = query.trim();
  $('#vkStatus').textContent = 'Ищем в VK…';
  $('#vkMoreButton').classList.add('hidden');
  try {
    const response = await vkApi('audio.search', { q: state.vkSearchQuery, auto_complete: 1, sort: 2, count: 100, offset: 0 });
    const data = getVkItems(response);
    state.vkTracks = data.items.map(compactVkTrack).filter(track => track.id && track.src);
    state.vkTotal = data.count || state.vkTracks.length;
    state.vkOffset = data.items.length;
    renderVkTracks(state.vkTracks);
    $('#vkStatus').textContent = state.vkTracks.length ? `${state.vkTracks.length} из ${state.vkTotal} результатов` : 'Ничего не найдено.';
    $('#vkMoreButton').classList.toggle('hidden', state.vkOffset >= state.vkTotal);
  } catch (error) { $('#vkStatus').textContent = formatVkError(error); }
}

function setVkMode(mode) {
  state.vkMode = mode;
  $$('.vk-subtab').forEach(button => button.classList.toggle('active', button.dataset.vkMode === mode));
  $('#vkSearchForm').classList.toggle('hidden', mode !== 'search');
  $('#vkPlaylists').classList.add('hidden');
  if (mode === 'mine') { loadVkMine(); loadVkPlaylists(); }
  else if (mode === 'popular') loadVkPopular();
  else { state.vkTracks = []; $('#vkTrackList').replaceChildren(); $('#vkStatus').textContent = 'Введите название трека или исполнителя.'; $('#vkSearchInput').focus({ preventScroll: true }); }
}

function playVkTrack(track, queue = state.vkTracks) {
  if (!track?.src) { toast('VK не вернул ссылку воспроизведения для этого трека.'); return; }
  const key = `${track.owner_id}_${track.id}`;
  if (state.currentType === 'vk' && state.currentId === key && !audio.paused) { audio.pause(); return; }
  state.currentId = key;
  state.currentType = 'vk';
  state.vkQueue = queue;
  state.vkQueueIndex = queue.findIndex(item => `${item.owner_id}_${item.id}` === key);
  state.vkRefreshPending = false;
  audio.src = track.src;
  $('#playerArt').src = track.cover || './icon-180.png';
  $('#playerTitle').textContent = track.title;
  $('#playerSubtitle').textContent = track.artist;
  $('#liveLabel').textContent = 'VK МУЗЫКА';
  $('#playButton').disabled = false;
  setMediaSession(track.title, track.artist, track.cover || './icon-512.png');
  renderVkTracks(state.vkTracks);
  audio.play().catch(() => toast('VK не открыл этот трек. Попробуйте обновить список или выбрать другой.'));
}

function playNextVkTrack(direction) {
  if (!state.vkQueue.length) return;
  state.vkQueueIndex = (state.vkQueueIndex + direction + state.vkQueue.length) % state.vkQueue.length;
  playVkTrack(state.vkQueue[state.vkQueueIndex], state.vkQueue);
}

function playNextTrack() {
  if (state.currentType === 'vk') playNextVkTrack(1);
}
function playPreviousTrack() {
  if (state.currentType === 'vk') playNextVkTrack(-1);
}

async function refreshVkStream() {
  if (state.currentType !== 'vk' || state.vkRefreshPending || !state.vkToken) return;
  state.vkRefreshPending = true;
  const key = state.currentId;
  toast('Обновляю ссылку VK…');
  try {
    const response = await vkApi('audio.getById', { audios: key });
    const item = Array.isArray(response) ? response[0] : null;
    if (!item?.url || state.currentId !== key) throw new Error('VK_STREAM_REFRESH_FAILED');
    const updated = compactVkTrack(item);
    state.vkQueue = state.vkQueue.map(track => `${track.owner_id}_${track.id}` === key ? updated : track);
    if (state.vkQueueIndex >= 0) state.vkQueue[state.vkQueueIndex] = updated;
    audio.src = updated.src;
    await audio.play();
  } catch { toast('VK не обновил ссылку. Выберите трек ещё раз.'); }
  finally { state.vkRefreshPending = false; }
}

async function connectVk() {
  const parsed = parseVkToken($('#vkTokenInput').value);
  if (!parsed) { toast('Вставьте access token или адрес возврата VK.'); return; }
  const button = $('#vkConnectButton');
  button.disabled = true;
  button.textContent = 'Проверяем токен…';
  try {
    const users = await vkApi('users.get', {}, parsed.token);
    const user = Array.isArray(users) ? users[0] : null;
    if (!user?.id) throw new Error('VK_TOKEN_INVALID');
    state.vkToken = parsed.token;
    state.vkUserId = String(parsed.userId || user.id);
    try {
      localStorage.setItem('mex-iphone-vk-token', state.vkToken);
      localStorage.setItem('mex-iphone-vk-user', state.vkUserId);
    } catch { toast('VK подключён до закрытия страницы; браузер не разрешил сохранить токен.'); }
    setVkConnected(true);
    toast('VK подключён. Загружаю музыку…');
  } catch (error) {
    $('#vkStatus').textContent = formatVkError(error);
    toast(error?.code === 5 ? 'Токен не подходит. Проверьте адрес возврата VK.' : 'Не удалось проверить токен VK.');
  } finally { button.disabled = false; button.textContent = 'Подключить аккаунт'; }
}

async function addVkTrack(track) {
  try {
    await vkApi('audio.add', { audio_id: track.id, owner_id: track.owner_id });
    toast(`Добавлено в «Моя музыка»: ${track.title}`);
  } catch (error) { toast(formatVkError(error)); }
}

$('#stationGrid').addEventListener('click', event => {
  const card = event.target.closest('.station-card');
  if (!card) return;
  const station = state.stations.find(item => item.id === card.dataset.id);
  if (!station) return;
  if (event.target.closest('[data-action="favorite"]')) {
    if (state.favorites.has(station.id)) state.favorites.delete(station.id); else state.favorites.add(station.id);
    localStorage.setItem('mex-iphone-favorites', JSON.stringify([...state.favorites]));
    renderStations();
  } else if (event.target.closest('[data-action="play"]')) playStation(station);
});

$('#favoriteGrid').addEventListener('click', event => {
  const card = event.target.closest('.station-card');
  if (!card) return;
  const station = state.stations.find(item => item.id === card.dataset.id);
  if (!station) return;
  if (event.target.closest('[data-action="favorite"]')) {
    state.favorites.delete(station.id);
    localStorage.setItem('mex-iphone-favorites', JSON.stringify([...state.favorites]));
    renderStations();
  } else if (event.target.closest('[data-action="play"]')) playStation(station);
});

$('#filters').addEventListener('click', event => {
  const button = event.target.closest('.filter');
  if (!button) return;
  state.genre = button.dataset.genre;
  setGenreButton(state.genre);
  renderStations();
});
$('#stationSearch').addEventListener('input', event => { state.query = event.target.value; renderStations(); });
$$('.tab').forEach(tab => tab.addEventListener('click', () => setView(tab.dataset.view)));
$('#playButton').addEventListener('click', () => audio.paused ? audio.play().catch(() => {}) : audio.pause());
$('#previousButton').addEventListener('click', playPreviousTrack);
$('#nextButton').addEventListener('click', playNextTrack);
$('#volumeButton').addEventListener('click', event => {
  event.stopPropagation();
  showVolumePanel($('#volumePopover').classList.contains('hidden'));
});
$('#closeVolume').addEventListener('click', () => showVolumePanel(false));
$('#volumeSlider').addEventListener('input', event => setPlayerVolume(Number(event.target.value) / 100));
$('#volumeDown').addEventListener('click', () => setPlayerVolume(state.volume - 0.1));
$('#volumeUp').addEventListener('click', () => setPlayerVolume(state.volume + 0.1));
$('#volumePopover').addEventListener('click', event => event.stopPropagation());
const themeMenu = $('#themeMenu');
applyTheme(activeTheme);
$('#themeToggle').addEventListener('click', event => {
  const isOpen = themeMenu.classList.toggle('hidden') === false;
  $('#themeToggle').setAttribute('aria-expanded', String(isOpen));
  showVolumePanel(false);
});
themeMenu.addEventListener('click', event => event.stopPropagation());
themeMenu.addEventListener('click', event => {
  const option = event.target.closest('[data-theme-choice]');
  if (!option) return;
  applyTheme(option.dataset.themeChoice);
  themeMenu.classList.add('hidden');
  $('#themeToggle').setAttribute('aria-expanded', 'false');
});
document.addEventListener('click', event => {
  if (!event.target.closest('.player')) showVolumePanel(false);
  if (!event.target.closest('.theme-picker')) {
    themeMenu.classList.add('hidden');
    $('#themeToggle').setAttribute('aria-expanded', 'false');
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !themeMenu.classList.contains('hidden')) {
    themeMenu.classList.add('hidden');
    $('#themeToggle').setAttribute('aria-expanded', 'false');
    $('#themeToggle').focus();
  }
});
$('#vkConnectButton').addEventListener('click', connectVk);
$('#vkTokenInput').addEventListener('keydown', event => { if (event.key === 'Enter') connectVk(); });
$('#vkDisconnectButton').addEventListener('click', () => {
  if (state.currentType === 'vk') {
    audio.pause(); audio.removeAttribute('src'); state.currentType = null; state.currentId = null;
    $('#playerTitle').textContent = 'Выберите станцию'; $('#playerSubtitle').textContent = 'Mex Player';
    $('#playerArt').src = './icon-180.png'; $('#liveLabel').textContent = 'ГОТОВ К ВОСПРОИЗВЕДЕНИЮ'; $('#playButton').disabled = true;
  }
  state.vkToken = ''; state.vkUserId = ''; state.vkTracks = []; state.vkPlaylists = []; state.vkQueue = []; state.vkOffset = 0;
  try { localStorage.removeItem('mex-iphone-vk-token'); localStorage.removeItem('mex-iphone-vk-user'); } catch { /* optional */ }
  setVkConnected(false);
  toast('Аккаунт VK отключён на этом устройстве.');
});
$('#vkSubtabs').addEventListener('click', event => {
  const button = event.target.closest('.vk-subtab');
  if (button) setVkMode(button.dataset.vkMode);
});
$('#vkSearchForm').addEventListener('submit', event => {
  event.preventDefault();
  searchVk($('#vkSearchInput').value);
});
$('#vkPlaylists').addEventListener('click', event => {
  const button = event.target.closest('[data-playlist-index]');
  if (button) loadVkPlaylist(state.vkPlaylists[Number(button.dataset.playlistIndex)], button);
});
$('#vkTrackList').addEventListener('click', event => {
  const row = event.target.closest('.vk-track');
  const track = row ? state.vkTracks[Number(row.dataset.vkIndex)] : null;
  if (!track) return;
  if (event.target.closest('[data-action="vk-play"]')) playVkTrack(track);
  else if (event.target.closest('[data-action="vk-add"]')) addVkTrack(track);
});
$('#vkMoreButton').addEventListener('click', () => {
  loadVkMore();
});

audio.addEventListener('play', updatePlayerButtons);
audio.addEventListener('pause', updatePlayerButtons);
audio.addEventListener('volumechange', () => {
  if (!canSetAudioVolume) return;
  state.volume = audio.volume;
  $('#volumeSlider').value = String(Math.round(state.volume * 100));
  updateTransportControls();
});
audio.addEventListener('ended', () => {
  if (state.currentType === 'vk' && state.vkQueue.length > 1) playNextVkTrack(1);
  else updatePlayerButtons();
});
audio.addEventListener('error', () => {
  if (!audio.src) return;
  if (state.currentType === 'vk') refreshVkStream();
  else toast('Не удалось подключиться к потоку. Попробуйте другую станцию.');
});

function showInstallHelp() {
  $('#installCard').classList.remove('collapsed');
  $('#installCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
}
$('#installHelp').addEventListener('click', showInstallHelp);
$('#installButton').addEventListener('click', async () => {
  if (!state.installPrompt) {
    if (/Android/i.test(navigator.userAgent)) toast('Откройте меню браузера ⋮ и выберите «Установить приложение».');
    else showInstallHelp();
    return;
  }
  state.installPrompt.prompt();
  const choice = await state.installPrompt.userChoice.catch(() => null);
  state.installPrompt = null;
  if (choice?.outcome === 'accepted') $('#installCard').classList.add('collapsed');
});
$('#dismissInstall').addEventListener('click', () => $('#installCard').classList.add('collapsed'));

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  state.installPrompt = event;
  $('#installButton').innerHTML = '<i class="fa-solid fa-download" aria-hidden="true"></i> Установить приложение';
  $('#installNote').textContent = 'Нажмите кнопку — Android установит Mex Player как приложение.';
});
window.addEventListener('appinstalled', () => {
  state.installPrompt = null;
  $('#installCard').classList.add('collapsed');
});

async function boot() {
  configureVolumeControls();
  const isInstalled = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (isInstalled) $('#installCard').classList.add('collapsed');
  else if (/Android/i.test(navigator.userAgent)) {
    $('#installButton').innerHTML = '<i class="fa-solid fa-download" aria-hidden="true"></i> Установить приложение';
    $('#installNote').textContent = 'Откройте меню браузера ⋮ и выберите «Установить приложение» или «Добавить на главный экран».';
  } else if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    $('#installButton').innerHTML = '<i class="fa-solid fa-share-nodes" aria-hidden="true"></i> Добавить на экран «Домой»';
    $('#installNote').textContent = 'Откройте эту страницу в Safari → «Поделиться» → «На экран Домой».';
  }
  try {
    const response = await fetch('./radio-stations.json');
    if (!response.ok) throw new Error('Station list unavailable');
    state.stations = await response.json();
    renderStations();
    refreshTvoeFmTrack();
    setInterval(refreshTvoeFmTrack, 20000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshTvoeFmTrack();
    });
  } catch {
    toast('Не удалось загрузить список радио. Проверьте интернет.');
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }
}

boot();
