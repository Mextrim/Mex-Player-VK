const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const audio = $('#audioPlayer');
const state = { stations: [], genre: 'all', query: '', favorites: new Set(), currentId: null, localFiles: [], localIndex: -1, toastTimer: 0 };

try { state.favorites = new Set(JSON.parse(localStorage.getItem('mex-iphone-favorites') || '[]')); } catch { state.favorites = new Set(); }

const icons = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5h3v14H8zM15 5h3v14h-3z"/></svg>'
};

function safeText(value) {
  const span = document.createElement('span');
  span.textContent = String(value ?? '');
  return span.innerHTML;
}

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function activeSourceId() { return state.currentId; }

function updatePlayerButtons() {
  const playing = !audio.paused && !audio.ended;
  $('#playIcon').outerHTML = `${icons[playing ? 'pause' : 'play']}`.replace('<svg', '<svg id="playIcon"');
  $('#playButton').setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
  $$('.station-card').forEach(card => {
    const active = card.dataset.id === activeSourceId();
    card.classList.toggle('playing', active && playing);
    const button = $('.station-play', card);
    if (button) button.innerHTML = active && playing ? icons.pause : icons.play;
  });
  $$('.local-row').forEach(row => {
    const active = Number(row.dataset.index) === state.localIndex;
    row.classList.toggle('active', active && playing);
    const button = $('.local-play', row);
    if (button) button.textContent = active && playing ? 'Ⅱ' : '▶';
  });
}

function stationCard(station) {
  const active = station.id === state.currentId;
  const isPlaying = active && !audio.paused;
  return `<article class="station-card${isPlaying ? ' playing' : ''}" data-id="${safeText(station.id)}">
    <div class="station-cover"><img src="${safeText(station.cover)}" alt="" loading="lazy" onerror="this.style.display='none'"><span class="station-badge">${safeText(station.badge || 'RADIO')}</span>
      <button class="station-play" data-action="play" aria-label="Слушать ${safeText(station.title)}">${isPlaying ? icons.pause : icons.play}</button>
    </div>
    <button class="station-favorite${state.favorites.has(station.id) ? ' active' : ''}" data-action="favorite" aria-label="${state.favorites.has(station.id) ? 'Убрать из' : 'Добавить в'} избранное">${state.favorites.has(station.id) ? '♥' : '♡'}</button>
    <div class="station-meta"><span class="station-title">${safeText(station.title)}</span><span class="station-subtitle">${safeText(station.subtitle)}</span></div>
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
  if (view === 'files') renderLocalFiles();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setGenreButton(genre) {
  $$('.filter').forEach(button => button.classList.toggle('active', button.dataset.genre === genre));
}

async function playStation(station) {
  if (state.currentId === station.id && !audio.paused) { audio.pause(); return; }
  state.currentId = station.id;
  state.localIndex = -1;
  audio.src = station.src;
  $('#playerArt').src = station.cover;
  $('#playerTitle').textContent = station.title;
  $('#playerSubtitle').textContent = station.subtitle;
  $('#liveLabel').textContent = 'ПРЯМОЙ ЭФИР · LIVE';
  $('#playButton').disabled = false;
  setMediaSession(station.title, station.subtitle, station.cover);
  renderStations();
  try { await audio.play(); }
  catch { toast('Нажмите «Воспроизвести», чтобы начать эфир.'); }
  updatePlayerButtons();
}

function setMediaSession(title, artist, artwork) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album: 'Mex Player', artwork: [{ src: artwork, sizes: '512x512' }] });
    navigator.mediaSession.setActionHandler('play', () => audio.play().catch(() => {}));
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('nexttrack', playNextLocal);
    navigator.mediaSession.setActionHandler('previoustrack', playPreviousLocal);
  } catch { /* Older Safari versions expose only part of Media Session. */ }
}

function formatBytes(bytes) {
  if (!bytes) return '';
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} КБ` : `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

function renderLocalFiles() {
  const list = $('#localList');
  list.innerHTML = state.localFiles.map((file, index) => `<div class="local-row${index === state.localIndex && !audio.paused ? ' active' : ''}" data-index="${index}">
    <span class="local-art">♫</span><span class="local-info"><strong>${safeText(file.name.replace(/\.[^.]+$/, ''))}</strong><small>${formatBytes(file.size)}</small></span>
    <button class="local-play" data-index="${index}" aria-label="Слушать ${safeText(file.name)}">${index === state.localIndex && !audio.paused ? 'Ⅱ' : '▶'}</button>
  </div>`).join('');
  $('#emptyFiles').classList.toggle('hidden', state.localFiles.length > 0);
}

function playLocal(index) {
  const file = state.localFiles[index];
  if (!file) return;
  if (state.localIndex === index && !audio.paused) { audio.pause(); return; }
  state.currentId = null;
  state.localIndex = index;
  audio.src = URL.createObjectURL(file);
  $('#playerArt').src = './icon-180.png';
  $('#playerTitle').textContent = file.name.replace(/\.[^.]+$/, '');
  $('#playerSubtitle').textContent = 'Локальный файл · iPhone';
  $('#liveLabel').textContent = 'ВАША МУЗЫКА';
  $('#playButton').disabled = false;
  setMediaSession(file.name.replace(/\.[^.]+$/, ''), 'Mex Player', './icon-512.png');
  audio.play().catch(() => toast('Нажмите «Воспроизвести», чтобы запустить файл.'));
  renderLocalFiles();
}

function playNextLocal() {
  if (!state.localFiles.length) return;
  playLocal((state.localIndex + 1 + state.localFiles.length) % state.localFiles.length);
}
function playPreviousLocal() {
  if (!state.localFiles.length) return;
  playLocal((state.localIndex - 1 + state.localFiles.length) % state.localFiles.length);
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
$('#localList').addEventListener('click', event => {
  const button = event.target.closest('.local-play');
  if (button) playLocal(Number(button.dataset.index));
});
$('#audioFiles').addEventListener('change', event => {
  const incoming = [...event.target.files].filter(file => file.type.startsWith('audio/') || /\.(mp3|m4a|aac|wav|flac|ogg)$/i.test(file.name));
  state.localFiles = [...state.localFiles, ...incoming];
  renderLocalFiles();
  if (incoming.length) toast(`Добавлено файлов: ${incoming.length}`);
  event.target.value = '';
});

audio.addEventListener('play', updatePlayerButtons);
audio.addEventListener('pause', updatePlayerButtons);
audio.addEventListener('ended', () => {
  if (state.localIndex >= 0) playNextLocal(); else updatePlayerButtons();
});
audio.addEventListener('error', () => { if (audio.src) toast('Не удалось подключиться к потоку. Попробуйте другую станцию.'); });

function showInstallHelp() {
  $('#installCard').classList.remove('collapsed');
  $('#installCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
}
$('#installHelp').addEventListener('click', showInstallHelp);
$('#installButton').addEventListener('click', showInstallHelp);
$('#dismissInstall').addEventListener('click', () => $('#installCard').classList.add('collapsed'));

async function boot() {
  try {
    const response = await fetch('./radio-stations.json');
    if (!response.ok) throw new Error('Station list unavailable');
    state.stations = await response.json();
    renderStations();
  } catch {
    toast('Не удалось загрузить список радио. Проверьте интернет.');
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }
}

boot();
