/**
 * Mex Player - Core Frontend & Audio Engine
 */

const LOCAL_API_BASE = window.MexAndroid && window.MexAndroid.getApiBaseUrl
  ? String(window.MexAndroid.getApiBaseUrl())
  : 'http://127.0.0.1:37456';

// --- Global State ---
let currentTrack = null;
let currentPlaylist = [];
let currentIndex = -1;
let isPlaying = false;
let isShuffle = false;
let repeatMode = 0; // 0: off, 1: repeat-all, 2: repeat-one
let volume = 0.8;
let isMuted = false;
let isVisualizerActive = false;
let sleepTimerInterval = null;
let sleepTimeRemaining = 0;
let isMiniMode = false;
let currentRadioFilter = 'all';
let liveRadioTracks = {};
let activeRadioPollerTimer = null;
let radioMetadataRequestId = 0;

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Web Audio API & Equalizer Nodes
let audioCtx = null;
let audioSourceNode = null;
let analyserNode = null;
let eqFilters = [];
const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

// Unified Audio Engine: Direct WASAPI/DirectSound playback without WebAudio CORS muting
const audio = document.getElementById('audioElement');
const btnPlayPause = document.getElementById('btnPlayPause');
const playIcon = document.getElementById('playIcon');
const seekbarFill = document.getElementById('seekbarFill');
const seekbarThumb = document.getElementById('seekbarThumb');
const currentTimeLabel = document.getElementById('currentTimeLabel');
const durationLabel = document.getElementById('durationLabel');
const trackTitle = document.getElementById('trackTitle');
const trackArtist = document.getElementById('trackArtist');
const trackCoverImg = document.getElementById('trackCoverImg');
const volSlider = document.getElementById('volSlider');
const volIcon = document.getElementById('volIcon');
const sleepBadge = document.getElementById('sleepBadge');
const visPane = document.getElementById('visPane');
const visCanvas = document.getElementById('visCanvas');

// --- IPC Bridge with Core Backend ---
function ipcSend(action, payload = {}) {
  if (window.MexAndroid) {
    try {
      if (action === 'open_url' && payload.url) {
        window.MexAndroid.openExternalUrl(String(payload.url));
        return;
      }
      if (action === 'open_vk_login') {
        if (window.MexAndroid.openVkLogin) {
          window.MexAndroid.openVkLogin();
        } else {
          window.MexAndroid.openExternalUrl('https://oauth.vk.com/authorize?client_id=6463690&scope=1073737727&redirect_uri=https://oauth.vk.com/blank.html&display=mobile&response_type=token&revoke=1');
        }
        return;
      }
      if (action === 'save_token' && payload.token) {
        fetch('/api/save_token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }).then(() => setTimeout(() => { if (window.loadSavedSession) window.loadSavedSession(); }, 450)).catch(() => {});
        return;
      }
      if (action === 'disconnect_vk') {
        fetch('/api/disconnect_vk', { method: 'POST' })
          .then(() => { if (window.applySession) window.applySession({ connected: false, token: '' }); })
          .catch(() => {});
        return;
      }
      if (action === 'fetch_vk_tracks') {
        fetch('/api/fetch_vk_tracks', { method: 'POST' })
          .then(() => setTimeout(() => { if (window.loadSavedSession) window.loadSavedSession(); }, 600))
          .catch(() => {});
        return;
      }
      if (action === 'get_local_music') {
        fetch('/api/local_music')
          .then(r => r.json())
          .then(d => { if (window.onCoreMessage) window.onCoreMessage(d); })
          .catch(() => {});
        return;
      }
      if (action === 'save_track' && payload.url) {
        // Native MP3 download is handled via /api/download_mp3
        return;
      }
      if (action === 'track_state') {
        const cov = String(payload.cover || '');
        const durSec = Math.round(Number(payload.duration) || 0);
        if (window.MexAndroid.updatePlaybackMetadata) {
          window.MexAndroid.updatePlaybackMetadata(
            String(payload.title || 'Mex Player'),
            String(payload.artist || ''),
            String(payload.station_name || ''),
            !!payload.is_playing,
            !!payload.is_radio,
            cov,
            durSec
          );
        } else if (window.MexAndroid.updatePlaybackFull) {
          window.MexAndroid.updatePlaybackFull(
            String(payload.title || 'Mex Player'),
            String(payload.artist || ''),
            !!payload.is_playing,
            !!payload.is_radio,
            cov,
            durSec
          );
        } else {
          window.MexAndroid.updatePlayback(
            String(payload.title || 'Mex Player'),
            String(payload.artist || ''),
            !!payload.is_playing,
            !!payload.is_radio
          );
        }
        return;
      }
    } catch (_) {}
    return;
  }

  if (window.desktopAPI) {
    if (action === 'close') {
      window.desktopAPI.close();
      return;
    }
    if (action === 'minimize') {
      window.desktopAPI.minimize();
      return;
    }
    if (action === 'maximize') {
      window.desktopAPI.maximize();
      return;
    }
  }

  const data = JSON.stringify({ action, ...payload });
  if (window.ipc && window.ipc.postMessage) {
    window.ipc.postMessage(data);
  } else {
    console.log('[IPC Mock]', action, payload);
  }
}

window.onerror = function(msg, url, lineNo, colNo, error) {
  ipcSend('log', { log: `JS UNCAUGHT ERROR: ${msg} at line ${lineNo}:${colNo} (${url})` });
};

window.addEventListener('unhandledrejection', function(event) {
  ipcSend('log', { log: `JS PROMISE REJECTION: ${event.reason}` });
});

// Make titlebar draggable
document.getElementById('titlebar').addEventListener('mousedown', (e) => {
  // Only drag if not clicking buttons or inputs
  if (!e.target.closest('button, input, a, .search-box, .mode-switcher, .window-controls')) {
    ipcSend('drag');
  }
});

// --- Procedural High-Definition SVG Artwork Generator ---
function escapeXml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return hash;
}

function createArtSvg(config) {
  const title = config.title || 'VK Music';
  const subtitle = config.subtitle || 'Audio Stream';
  const tag = config.tag || 'HQ AUDIO';
  const color1 = config.color1 || '#1e3c72';
  const color2 = config.color2 || '#2a5298';
  const accent = config.accent || '#38bdf8';
  const symbol = config.symbol || '♪';

  const gId = 'g_' + Math.abs(hashCode(color1 + color2)).toString(16);
  const rgId = 'rg_' + Math.abs(hashCode(accent + color1)).toString(16);
  const tagWidth = Math.min(tag.length * 7.5 + 16, 120);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" width="300" height="300">
    <defs>
      <linearGradient id="${gId}" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${color1}"/>
        <stop offset="100%" stop-color="${color2}"/>
      </linearGradient>
      <radialGradient id="${rgId}" cx="50%" cy="38%" r="65%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.45"/>
        <stop offset="100%" stop-color="${color1}" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="p_${gId}" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#0c0e18" stop-opacity="0.88"/>
        <stop offset="100%" stop-color="#06070d" stop-opacity="0.96"/>
      </linearGradient>
    </defs>
    <!-- Background Card -->
    <rect width="300" height="300" rx="16" fill="url(#${gId})"/>
    <rect width="300" height="300" rx="16" fill="url(#${rgId})"/>
    <!-- Audio Wave Rings -->
    <circle cx="150" cy="104" r="84" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="1.5"/>
    <circle cx="150" cy="104" r="66" fill="none" stroke="rgba(255,255,255,0.11)" stroke-width="1.5"/>
    <circle cx="150" cy="104" r="48" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="2"/>
    <circle cx="150" cy="104" r="36" fill="${accent}" fill-opacity="0.28" stroke="${accent}" stroke-width="2.5"/>
    <text x="150" y="117" font-family="'Segoe UI Emoji', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="34" font-weight="900" fill="#ffffff" text-anchor="middle">${escapeXml(symbol)}</text>
    <!-- Top-left tag badge -->
    <rect x="18" y="18" width="${tagWidth}" height="22" rx="11" fill="rgba(0,0,0,0.55)" stroke="${accent}" stroke-width="1"/>
    <text x="${18 + tagWidth / 2}" y="33" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="10" font-weight="800" fill="${accent}" text-anchor="middle" letter-spacing="0.5">${escapeXml(tag)}</text>
    <!-- Bottom frosted glass panel -->
    <rect x="14" y="196" width="272" height="90" rx="12" fill="url(#p_${gId})" stroke="rgba(255,255,255,0.14)" stroke-width="1"/>
    <text x="26" y="232" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="17" font-weight="800" fill="#ffffff" letter-spacing="0.2">${escapeXml(title.slice(0, 22))}</text>
    <text x="26" y="258" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="11.5" font-weight="600" fill="rgba(255,255,255,0.72)">${escapeXml(subtitle.slice(0, 26))}</text>
    <!-- Equalizer Mini Indicator -->
    <rect x="240" y="244" width="4" height="18" rx="2" fill="${accent}"/>
    <rect x="248" y="234" width="4" height="28" rx="2" fill="${accent}"/>
    <rect x="256" y="248" width="4" height="14" rx="2" fill="${accent}"/>
    <rect x="264" y="238" width="4" height="24" rx="2" fill="${accent}"/>
  </svg>`;

  try {
    return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg.trim())));
  } catch (e) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.trim());
  }
}

function getFallbackCover(title, artist) {
  return createArtSvg({
    title: (title || 'VK Music').slice(0, 20),
    subtitle: (artist || 'Audio Track').slice(0, 26),
    tag: 'VK TRACK',
    color1: '#1e1e38',
    color2: '#0b0c16',
    accent: '#2787f5',
    symbol: '🎵'
  });
}

const RADIO_LOGO_EXTS = {
  ep: 'jpg',
  maximum: 'jpg',
  nashe: 'jpg',
  rusradio: 'jpg',
  ultra: 'jpg'
};

const PUBLIC_STATION_LOGOS = {
  "ep": "https://top-radio.ru/assets/image/radio/180/europa-plus.png",
  "dfm": "https://top-radio.ru/assets/image/radio/180/dfm.png",
  "newradio": "https://top-radio.ru/assets/image/radio/180/new-radio.png",
  "rusradio": "https://top-radio.ru/assets/image/radio/180/rusradio.png",
  "hitfm": "https://top-radio.ru/assets/image/radio/180/hit-fm.png",
  "dorognoe": "https://top-radio.ru/assets/image/radio/180/dorojnoe.png",
  "nashe": "https://top-radio.ru/assets/image/radio/180/nashe-radio.png",
  "maximum": "https://top-radio.ru/assets/image/radio/180/maximum.png",
  "ultra": "https://top-radio.ru/assets/image/radio/180/radio-ultra.png",
  "retroclub": "https://top-radio.ru/assets/image/radio/180/retro-fm.png",
  "montecarlo": "https://top-radio.ru/assets/image/radio/180/monte-carlo.png",
  "radiojazz": "https://radiojazzfm.ru/favicons/apple-touch-icon.png",
  "chillhop": "https://chillhop.com/apple-touch-icon.png",
  "record": "https://www.radiorecord.ru/upload/stations_images/record_image600_colored_fill.png",
  "rec_alltimers": "https://www.radiorecord.ru/upload/stations_images/khity-vsekh-vremen_image600_colored_fill.png",
  "rec_bighits": "https://www.radiorecord.ru/upload/stations_images/bighits_image600_colored_fill.png",
  "rec_russianhits": "https://www.radiorecord.ru/upload/stations_images/russianhits_image600_colored_fill.png",
  "rec_rus": "https://www.radiorecord.ru/upload/stations_images/rus_image600_colored_fill.png",
  "rec_deep": "https://www.radiorecord.ru/upload/stations_images/deep_image600_colored_fill.png",
  "rec_tm": "https://www.radiorecord.ru/upload/stations_images/tm_image600_colored_fill.png",
  "rec_rmx": "https://www.radiorecord.ru/upload/stations_images/rmx_image600_colored_fill.png",
  "rec_vip": "https://www.radiorecord.ru/upload/stations_images/vip_image600_colored_fill.png",
  "rec_club": "https://www.radiorecord.ru/upload/stations_images/club_image600_colored_fill.png",
  "rec_fut": "https://www.radiorecord.ru/upload/stations_images/fbass_image600_colored_fill.png",
  "rec_melodic": "https://www.radiorecord.ru/upload/stations_images/melodic_image600_colored_fill.png",
  "rec_techno": "https://www.radiorecord.ru/upload/stations_images/techno_image600_colored_fill.png",
  "rec_mini": "https://www.radiorecord.ru/upload/stations_images/mini_image600_colored_fill.png",
  "rec_tiesto": "https://www.radiorecord.ru/upload/stations_images/tiesto_image600_colored_fill.png",
  "rec_armin": "https://www.radiorecord.ru/upload/stations_images/armin_image600_colored_fill.png",
  "rec_asot": "https://www.radiorecord.ru/upload/stations_images/armin_image600_colored_fill.png",
  "rec_eurodance": "https://www.radiorecord.ru/upload/stations_images/eurodance_image600_colored_fill.png",
  "rec_mashup": "https://www.radiorecord.ru/upload/stations_images/mashup_image600_colored_fill.png",
  "rec_summer": "https://www.radiorecord.ru/upload/stations_images/summer-dance_image600_colored_fill.png",
  "rec_phonk": "https://www.radiorecord.ru/upload/stations_images/phonk_image600_colored_fill.png",
  "rec_trap": "https://www.radiorecord.ru/upload/stations_images/trap_image600_colored_fill.png",
  "rec_ps": "https://www.radiorecord.ru/upload/stations_images/progr_image600_colored_fill.png",
  "rec_dub": "https://www.radiorecord.ru/upload/stations_images/dub_image600_colored_fill.png",
  "rec_neurofunk": "https://www.radiorecord.ru/upload/stations_images/neurofunk_image600_colored_fill.png",
  "rec_brks": "https://www.radiorecord.ru/upload/stations_images/brks_image600_colored_fill.png",
  "rec_liquid": "https://www.radiorecord.ru/upload/stations_images/liquidfunk_image600_colored_fill.png",
  "rec_jackin": "https://www.radiorecord.ru/upload/stations_images/jackin_image600_colored_fill.png",
  "rec_pump": "https://www.radiorecord.ru/upload/stations_images/pump_image600_colored_fill.png",
  "rec_hardstyle": "https://www.radiorecord.ru/upload/stations_images/teo_image600_colored_fill.png",
  "rec_rave": "https://www.radiorecord.ru/upload/stations_images/rave_image600_colored_fill.png",
  "rec_mf": "https://www.radiorecord.ru/upload/stations_images/mf_image600_colored_fill.png",
  "rec_rock": "https://www.radiorecord.ru/upload/stations_images/rock_image600_colored_fill.png",
  "rec_mdl": "https://www.radiorecord.ru/upload/stations_images/mdl_image600_colored_fill.png",
  "rec_goa": "https://www.radiorecord.ru/upload/stations_images/goa_image600_colored_fill.png",
  "rec_chill": "https://www.radiorecord.ru/upload/stations_images/chil_image600_colored_fill.png",
  "rec_lofi": "https://www.radiorecord.ru/upload/stations_images/lofi_image600_colored_fill.png",
  "rec_chillhouse": "https://www.radiorecord.ru/upload/stations_images/chillhouse_image600_colored_fill.png",
  "rec_ambient": "https://www.radiorecord.ru/upload/stations_images/ambient_image600_colored_fill.png",
  "rec_synth": "https://www.radiorecord.ru/upload/stations_images/synth_image600_colored_fill.png",
  "rec_sd90": "https://www.radiorecord.ru/upload/stations_images/sd90_image600_colored_fill.png",
  "rec_rv": "https://www.radiorecord.ru/upload/stations_images/rv19_image600_colored_fill.png",
  "rec_1980": "https://www.radiorecord.ru/upload/stations_images/1980_image600_colored_fill.png",
  "rec_2000": "https://www.radiorecord.ru/upload/stations_images/record00_image600_colored_fill.png",
  "rec_gold": "https://www.radiorecord.ru/upload/stations_images/gold_image600_colored_fill.png",
  "rec_gop": "https://www.radiorecord.ru/upload/stations_images/gop_image600_colored_fill.png",
  "rec_2010": "https://www.radiorecord.ru/upload/stations_images/2010_image600_colored_fill.png"
};

function getStationPublicLogo(id) {
  if (!id) return '';
  const cleanId = String(id).replace(/^radio-/, '');
  return PUBLIC_STATION_LOGOS[cleanId] || '';
}

function getStationLogo(id) {
  if (!id) return 'icons/icon.png';
  const cleanId = String(id).replace(/^radio-/, '');
  const ext = RADIO_LOGO_EXTS[cleanId] || 'png';
  return `radio_logos/${cleanId}.${ext}`;
}

function getRadioSvgFallback(id) {
  if (id) {
    return getStationLogo(id);
  }
  const station = radioStations.find(s => s.id === id);
  if (station && station.cover) return station.cover;
  return createArtSvg({
    title: 'Radio Live',
    subtitle: 'Stream 24/7',
    tag: 'FM RADIO',
    color1: '#1e293b',
    color2: '#0f172a',
    accent: '#2787f5',
    symbol: '📻'
  });
}

// Built-in demo tracks removed; live tracks come from VK Charts, VK My Music, Radio, or local files
const chartTracks = [];

function isLegacyDemoTrack(t) {
  return !!(t && t.src && String(t.src).includes('soundhelix.com'));
}

// Verified High Quality 24/7 Live Radio Stations (61 Stations)
const radioStations = [
  {
    id: "tvoefm",
    title: "ТВОЁ ФМ",
    subtitle: "Твоё радио, которое точно тебе понравится",
    genre: "top",
    badge: "LIVE 24/7",
    cover: "/radio_logos/tvoefm.svg?v=1.9.17",
    src: "https://tvoefm.fun/stream"
  },
  {
    id: "ep",
    title: "Европа Плюс",
    subtitle: "106.2 FM • Топ хиты планеты",
    genre: "top",
    badge: "HQ 256k",
    cover: getStationLogo("ep"),
    src: "https://ep256.hostingradio.ru:8052/europaplus256.mp3"
  },
  {
    id: "record",
    title: "Радио Рекорд",
    subtitle: "106.3 FM • Dance & EDM Россия",
    genre: "top",
    badge: "LIVE 96k",
    cover: getStationLogo("record"),
    src: "https://radiorecord.hostingradio.ru/rr_main96.aacp"
  },
  {
    id: "dfm",
    title: "DFM",
    subtitle: "107.4 FM • Клубный танцевальный вайб",
    genre: "top",
    badge: "MP3 128k",
    cover: getStationLogo("dfm"),
    src: "https://dfm.hostingradio.ru/dfm128.mp3"
  },
  {
    id: "newradio",
    title: "Новое Радио",
    subtitle: "98.4 FM • Главные русские суперхиты",
    genre: "top",
    badge: "LIVE 96k",
    cover: getStationLogo("newradio"),
    src: "https://stream.newradio.ru/novoe96.aacp"
  },
  {
    id: "rusradio",
    title: "Русское Радио",
    subtitle: "105.7 FM • Всенародные хиты",
    genre: "top",
    badge: "AAC 96k",
    cover: getStationLogo("rusradio"),
    src: "https://rusradio.hostingradio.ru/rusradio96.aacp"
  },
  {
    id: "hitfm",
    title: "Хит FM",
    subtitle: "107.4 FM • Мировые стопроцентные хиты",
    genre: "top",
    badge: "107.4 FM",
    cover: getStationLogo("hitfm"),
    src: "https://hitfm.hostingradio.ru/hitfm128.mp3"
  },
  {
    id: "dorognoe",
    title: "Дорожное Радио",
    subtitle: "96.0 FM • Вместе в пути",
    genre: "top",
    badge: "96.0 FM",
    cover: getStationLogo("dorognoe"),
    src: "https://dorognoe.hostingradio.ru/dorognoe"
  },
  {
    id: "rec_alltimers",
    title: "Record All Hits",
    subtitle: "Хиты всех времен и эпох",
    genre: "top",
    badge: "ALL HITS",
    cover: getStationLogo("rec_alltimers"),
    src: "https://radiorecord.hostingradio.ru/alltimers96.aacp"
  },
  {
    id: "rec_bighits",
    title: "Record Big Hits",
    subtitle: "Самые горячие мировые суперхиты",
    genre: "top",
    badge: "BIG HITS",
    cover: getStationLogo("rec_bighits"),
    src: "https://radiorecord.hostingradio.ru/bighits96.aacp"
  },
  {
    id: "rec_russianhits",
    title: "Record Russian Hits",
    subtitle: "Лучшие российские поп-хиты",
    genre: "top",
    badge: "RUS HITS",
    cover: getStationLogo("rec_russianhits"),
    src: "https://radiorecord.hostingradio.ru/russianhits96.aacp"
  },
  {
    id: "rec_rus",
    title: "Record Russian Mix",
    subtitle: "Танцевальные русские ремиксы 24/7",
    genre: "club",
    badge: "RUS MIX",
    cover: getStationLogo("rec_rus"),
    src: "https://radiorecord.hostingradio.ru/rus96.aacp"
  },
  {
    id: "rec_deep",
    title: "Record Deep",
    subtitle: "Атмосферный глубокий хаус & чилл",
    genre: "club",
    badge: "DEEP",
    cover: getStationLogo("rec_deep"),
    src: "https://radiorecord.hostingradio.ru/deep96.aacp"
  },
  {
    id: "rec_tm",
    title: "Record Trancemission",
    subtitle: "Легендарный транс & прогрессив",
    genre: "club",
    badge: "TRANCE",
    cover: getStationLogo("rec_tm"),
    src: "https://radiorecord.hostingradio.ru/tm96.aacp"
  },
  {
    id: "rec_rmx",
    title: "Record Remix",
    subtitle: "Эксклюзивные треки лучших DJ мира",
    genre: "club",
    badge: "REMIX",
    cover: getStationLogo("rec_rmx"),
    src: "https://radiorecord.hostingradio.ru/rmx96.aacp"
  },
  {
    id: "rec_vip",
    title: "Record VIP House",
    subtitle: "Премиальный клубный House",
    genre: "club",
    badge: "VIP HOUSE",
    cover: getStationLogo("rec_vip"),
    src: "https://radiorecord.hostingradio.ru/vip96.aacp"
  },
  {
    id: "rec_club",
    title: "Record Club / EDM",
    subtitle: "Главные фестивальные бэнгеры",
    genre: "club",
    badge: "EDM",
    cover: getStationLogo("rec_club"),
    src: "https://radiorecord.hostingradio.ru/club96.aacp"
  },
  {
    id: "rec_fut",
    title: "Record Future House",
    subtitle: "Модный футуристичный хаус",
    genre: "club",
    badge: "FUTURE",
    cover: getStationLogo("rec_fut"),
    src: "https://radiorecord.hostingradio.ru/fut96.aacp"
  },
  {
    id: "rec_melodic",
    title: "Record Melodic Techno",
    subtitle: "Мелодичный гипнотический саунд",
    genre: "club",
    badge: "MELODIC",
    cover: getStationLogo("rec_melodic"),
    src: "https://radiorecord.hostingradio.ru/melodic96.aacp"
  },
  {
    id: "rec_techno",
    title: "Record Techno",
    subtitle: "Прямой подземный берлинский бит",
    genre: "club",
    badge: "TECHNO",
    cover: getStationLogo("rec_techno"),
    src: "https://radiorecord.hostingradio.ru/techno96.aacp"
  },
  {
    id: "rec_mini",
    title: "Record Minimal / Tech",
    subtitle: "Минимал-тек и андеграунд ритмы",
    genre: "club",
    badge: "MINIMAL",
    cover: getStationLogo("rec_mini"),
    src: "https://radiorecord.hostingradio.ru/mini96.aacp"
  },
  {
    id: "rec_tiesto",
    title: "Record Tiesto",
    subtitle: "Лучшие сеты & треки Tiesto",
    genre: "club",
    badge: "TIESTO",
    cover: getStationLogo("rec_tiesto"),
    src: "https://radiorecord.hostingradio.ru/tiesto96.aacp"
  },
  {
    id: "rec_armin",
    title: "Armin van Buuren",
    subtitle: "Шоу & треки Короля Транса",
    genre: "club",
    badge: "ARMIN",
    cover: getStationLogo("rec_armin"),
    src: "https://radiorecord.hostingradio.ru/armin96.aacp"
  },
  {
    id: "rec_asot",
    title: "Record Trance Classics",
    subtitle: "Золотая коллекция транс-хитов",
    genre: "club",
    badge: "TRANCE CLX",
    cover: getStationLogo("rec_asot"),
    src: "https://radiorecord.hostingradio.ru/tm96.aacp"
  },
  {
    id: "rec_eurodance",
    title: "Record Eurodance",
    subtitle: "Энергичный европейский данс",
    genre: "club",
    badge: "EURODANCE",
    cover: getStationLogo("rec_eurodance"),
    src: "https://radiorecord.hostingradio.ru/eurodance96.aacp"
  },
  {
    id: "rec_mashup",
    title: "Record Mashup",
    subtitle: "Взрывные мэшапы и гибрид-миксы",
    genre: "club",
    badge: "MASHUP",
    cover: getStationLogo("rec_mashup"),
    src: "https://radiorecord.hostingradio.ru/mashup96.aacp"
  },
  {
    id: "rec_summer",
    title: "Record Summer Dance",
    subtitle: "Солнечный пляжный хаус & вайб",
    genre: "club",
    badge: "SUMMER",
    cover: getStationLogo("rec_summer"),
    src: "https://radiorecord.hostingradio.ru/summerparty96.aacp"
  },
  {
    id: "rec_phonk",
    title: "Record Phonk",
    subtitle: "Дрифт-фонк, мемфис и 808 cowbell",
    genre: "bass",
    badge: "PHONK",
    cover: getStationLogo("rec_phonk"),
    src: "https://radiorecord.hostingradio.ru/phonk96.aacp"
  },
  {
    id: "rec_trap",
    title: "Record Trap",
    subtitle: "Качающие трэп-биты и плотный бас",
    genre: "bass",
    badge: "TRAP",
    cover: getStationLogo("rec_trap"),
    src: "https://radiorecord.hostingradio.ru/trap96.aacp"
  },
  {
    id: "rec_ps",
    title: "Record Pirate Station",
    subtitle: "Культовый Drum & Bass фестиваль",
    genre: "bass",
    badge: "D&B",
    cover: getStationLogo("rec_ps"),
    src: "https://radiorecord.hostingradio.ru/ps96.aacp"
  },
  {
    id: "rec_dub",
    title: "Record Dubstep",
    subtitle: "Тяжелый и мощный бас-драйв",
    genre: "bass",
    badge: "DUBSTEP",
    cover: getStationLogo("rec_dub"),
    src: "https://radiorecord.hostingradio.ru/dub96.aacp"
  },
  {
    id: "rec_neurofunk",
    title: "Record Neurofunk",
    subtitle: "Мрачный скоростной нейрофанк",
    genre: "bass",
    badge: "NEURO",
    cover: getStationLogo("rec_neurofunk"),
    src: "https://radiorecord.hostingradio.ru/neurofunk96.aacp"
  },
  {
    id: "rec_brks",
    title: "Record Breaks",
    subtitle: "Ломаные ритмы & Breakbeat",
    genre: "bass",
    badge: "BREAKS",
    cover: getStationLogo("rec_brks"),
    src: "https://radiorecord.hostingradio.ru/brks96.aacp"
  },
  {
    id: "rec_liquid",
    title: "Record Liquid Funk",
    subtitle: "Мягкий и душевный Drum & Bass",
    genre: "bass",
    badge: "LIQUID",
    cover: getStationLogo("rec_liquid"),
    src: "https://radiorecord.hostingradio.ru/liquidfunk96.aacp"
  },
  {
    id: "rec_jackin",
    title: "Record Bass House",
    subtitle: "Плотный качающий Bass House",
    genre: "bass",
    badge: "BASS HOUSE",
    cover: getStationLogo("rec_jackin"),
    src: "https://radiorecord.hostingradio.ru/jackin96.aacp"
  },
  {
    id: "rec_pump",
    title: "Колбасный Цех",
    subtitle: "Легендарный рейв и пампинг-хаус",
    genre: "bass",
    badge: "PUMP",
    cover: getStationLogo("rec_pump"),
    src: "https://radiorecord.hostingradio.ru/pump96.aacp"
  },
  {
    id: "rec_hardstyle",
    title: "Record Hardstyle",
    subtitle: "Максимальная скорость и Hard-бас",
    genre: "bass",
    badge: "HARD",
    cover: getStationLogo("rec_hardstyle"),
    src: "https://radiorecord.hostingradio.ru/teo96.aacp"
  },
  {
    id: "rec_rave",
    title: "Record Rave FM",
    subtitle: "Олдскульный рейв и хардкор",
    genre: "bass",
    badge: "RAVE",
    cover: getStationLogo("rec_rave"),
    src: "https://radiorecord.hostingradio.ru/rave96.aacp"
  },
  {
    id: "rec_mf",
    title: "Маятник Фуко",
    subtitle: "Новая школа рэпа и хип-хопа",
    genre: "bass",
    badge: "RAP",
    cover: getStationLogo("rec_mf"),
    src: "https://radiorecord.hostingradio.ru/mf96.aacp"
  },
  {
    id: "nashe",
    title: "Наше Радио",
    subtitle: "101.7 FM • Легенды русского рока",
    genre: "rock",
    badge: "101.7 FM",
    cover: getStationLogo("nashe"),
    src: "https://nashe1.hostingradio.ru/nashe-128.mp3"
  },
  {
    id: "maximum",
    title: "Радио MAXIMUM",
    subtitle: "103.7 FM • Рок-хиты всех направлений",
    genre: "rock",
    badge: "103.7 FM",
    cover: getStationLogo("maximum"),
    src: "https://maximum.hostingradio.ru/maximum96.aacp"
  },
  {
    id: "rec_rock",
    title: "Record Rock",
    subtitle: "Энергичный хард-рок и альтернатива",
    genre: "rock",
    badge: "HARD ROCK",
    cover: getStationLogo("rec_rock"),
    src: "https://radiorecord.hostingradio.ru/rock96.aacp"
  },
  {
    id: "ultra",
    title: "Радио ULTRA",
    subtitle: "70.19 FM • Альтернативный рок и метал",
    genre: "rock",
    badge: "ULTRA ROCK",
    cover: getStationLogo("ultra"),
    src: "https://nashe1.hostingradio.ru/ultra-128.mp3"
  },
  {
    id: "rec_mdl",
    title: "Record Медляк FM",
    subtitle: "Лучшие рок-баллады и медляки",
    genre: "rock",
    badge: "SLOW ROCK",
    cover: getStationLogo("rec_mdl"),
    src: "https://radiorecord.hostingradio.ru/mdl96.aacp"
  },
  {
    id: "rec_goa",
    title: "Record GOA / PSY",
    subtitle: "Психоделический транс и гоа-рок",
    genre: "rock",
    badge: "GOA/PSY",
    cover: getStationLogo("rec_goa"),
    src: "https://radiorecord.hostingradio.ru/goa96.aacp"
  },
  {
    id: "rec_chill",
    title: "Record Chill-Out",
    subtitle: "Расслабляющий эмбиент и чиллаут",
    genre: "chill",
    badge: "CHILL",
    cover: getStationLogo("rec_chill"),
    src: "https://radiorecord.hostingradio.ru/chil96.aacp"
  },
  {
    id: "rec_lofi",
    title: "Record Lo-Fi",
    subtitle: "Уютные расслабляющие Lo-Fi биты",
    genre: "chill",
    badge: "LO-FI",
    cover: getStationLogo("rec_lofi"),
    src: "https://radiorecord.hostingradio.ru/lofi96.aacp"
  },
  {
    id: "chillhop",
    title: "Chillhop / Lo-Fi Beats",
    subtitle: "Идеально для кода, учёбы и отдыха",
    genre: "chill",
    badge: "CHILLHOP",
    cover: getStationLogo("chillhop"),
    src: "https://streams.fluxfm.de/Chillhop/mp3-128/streams.fluxfm.de/"
  },
  {
    id: "rec_chillhouse",
    title: "Record Chill House",
    subtitle: "Мягкий солнечный лаунж-хаус",
    genre: "chill",
    badge: "CHILL HOUSE",
    cover: getStationLogo("rec_chillhouse"),
    src: "https://radiorecord.hostingradio.ru/chillhouse96.aacp"
  },
  {
    id: "montecarlo",
    title: "Радио Monte Carlo",
    subtitle: "102.1 FM • Музыка со вкусом и лаунж",
    genre: "chill",
    badge: "102.1 FM",
    cover: getStationLogo("montecarlo"),
    src: "https://montecarlo.hostingradio.ru/montecarlo96.aacp"
  },
  {
    id: "radiojazz",
    title: "Radio Jazz",
    subtitle: "89.1 FM • Изысканный классический джаз",
    genre: "chill",
    badge: "89.1 FM",
    cover: getStationLogo("radiojazz"),
    src: "https://nashe1.hostingradio.ru/jazz-128.mp3"
  },
  {
    id: "rec_ambient",
    title: "Record Ambient",
    subtitle: "Космический медитативный эмбиент",
    genre: "chill",
    badge: "AMBIENT",
    cover: getStationLogo("rec_ambient"),
    src: "https://radiorecord.hostingradio.ru/ambient96.aacp"
  },
  {
    id: "rec_synth",
    title: "Record Synthwave",
    subtitle: "Ретровейв, синтвейв и неоновый 80-е",
    genre: "chill",
    badge: "SYNTHWAVE",
    cover: getStationLogo("rec_synth"),
    src: "https://radiorecord.hostingradio.ru/synth96.aacp"
  },
  {
    id: "rec_sd90",
    title: "Супердискотека 90-х",
    subtitle: "Культовые танцевальные хиты 90-х",
    genre: "retro",
    badge: "90s DISCO",
    cover: getStationLogo("rec_sd90"),
    src: "https://radiorecord.hostingradio.ru/sd9096.aacp"
  },
  {
    id: "retroclub",
    title: "Ретро FM Клуб",
    subtitle: "Золотые диско-хиты 70-80-90-х",
    genre: "retro",
    badge: "GOLD HITS",
    cover: getStationLogo("retroclub"),
    src: "https://retroclub.hostingradio.ru/retroclub224.aacp"
  },
  {
    id: "rec_rv",
    title: "Record Руки Вверх!",
    subtitle: "Все суперхиты группы Сергея Жукова",
    genre: "retro",
    badge: "РУКИ ВВЕРХ",
    cover: getStationLogo("rec_rv"),
    src: "https://radiorecord.hostingradio.ru/rv96.aacp"
  },
  {
    id: "rec_1980",
    title: "Record 80-х",
    subtitle: "Золотая эпоха синти-попа и диско 80-х",
    genre: "retro",
    badge: "80s HITS",
    cover: getStationLogo("rec_1980"),
    src: "https://radiorecord.hostingradio.ru/198096.aacp"
  },
  {
    id: "rec_2000",
    title: "Рекорд 00-х",
    subtitle: "Культовая клубная музыка двухтысячных",
    genre: "retro",
    badge: "2000s HITS",
    cover: getStationLogo("rec_2000"),
    src: "https://radiorecord.hostingradio.ru/200096.aacp"
  },
  {
    id: "rec_gold",
    title: "Record Gold",
    subtitle: "Вечная золотая классика танцполов",
    genre: "retro",
    badge: "GOLD",
    cover: getStationLogo("rec_gold"),
    src: "https://radiorecord.hostingradio.ru/gold96.aacp"
  },
  {
    id: "rec_gop",
    title: "Record Гоп FM",
    subtitle: "Легендарный клубный пацанский движ",
    genre: "retro",
    badge: "ГОП FM",
    cover: getStationLogo("rec_gop"),
    src: "https://radiorecord.hostingradio.ru/gop96.aacp"
  },
  {
    id: "rec_2010",
    title: "Record 10's Dance",
    subtitle: "Танцевальные гимны 2010-х годов",
    genre: "retro",
    badge: "2010s",
    cover: getStationLogo("rec_2010"),
    src: "https://radiorecord.hostingradio.ru/201096.aacp"
  }
];

// Safe Storage Wrapper (handles WebView2 about:blank / restricted origins gracefully)
const safeStorage = {
  _mem: {},
  getItem(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return this._mem[key] || null;
    }
  },
  setItem(key, val) {
    try {
      window.localStorage.setItem(key, val);
    } catch (e) {
      this._mem[key] = String(val);
    }
  },
  removeItem(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (e) {
      delete this._mem[key];
    }
  },
  get(key) { return this.getItem(key); },
  set(key, val) { return this.setItem(key, val); },
  remove(key) { return this.removeItem(key); }
};

let hlsLoaderPromise = null;
function ensureHlsJs() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsLoaderPromise) return hlsLoaderPromise;
  hlsLoaderPromise = new Promise((resolve) => {
    const loadScript = (src, onFail) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve(window.Hls || null);
      s.onerror = onFail;
      document.head.appendChild(s);
    };
    loadScript('/hls.min.js', () => {
      loadScript('https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js', () => {
        hlsLoaderPromise = null;
        resolve(null);
      });
    });
  });
  return hlsLoaderPromise;
}

// --- Radio stream quality selection (per station, remembered) ---
// Each preset: [id, short label, full label, src (null = station default), HLS target kbps]
const RADIO_QUALITY_PRESETS = {
  ep: [
    ['128', '128k', '128 kbps · MP3', 'https://ep128.hostingradio.ru:8030/ep128'],
    ['256', '256k', '256 kbps · MP3', null]
  ],
  dfm: [
    ['96', '96k', '96 kbps · AAC', 'https://dfm.hostingradio.ru/dfm96.aacp'],
    ['128', '128k', '128 kbps · MP3', null]
  ],
  newradio: [
    ['32', '32k', '32 kbps · AAC', 'https://stream.newradio.ru/novoe32.aacp'],
    ['96', '96k', '96 kbps · AAC', null],
    ['128', '128k', '128 kbps · MP3', 'https://icecast-newradio.cdnvideo.ru/newradio3']
  ],
  rusradio: [
    ['96', '96k', '96 kbps · AAC', null],
    ['128', '128k', '128 kbps · MP3', 'https://rusradio.hostingradio.ru/rusradio128.mp3']
  ],
  hitfm: [
    ['96', '96k', '96 kbps · AAC', 'https://hitfm.hostingradio.ru/hitfm96.aacp'],
    ['128', '128k', '128 kbps · MP3', null]
  ],
  maximum: [
    ['96', '96k', '96 kbps · AAC', null],
    ['128', '128k', '128 kbps · MP3', 'https://maximum.hostingradio.ru/maximum128.mp3']
  ],
  montecarlo: [
    ['96', '96k', '96 kbps · AAC', null],
    ['128', '128k', '128 kbps · MP3', 'https://montecarlo.hostingradio.ru/montecarlo128.mp3']
  ],
  nashe: [
    ['64', '64k', '64 kbps · MP3', 'https://nashe1.hostingradio.ru/nashe-64.mp3'],
    ['128', '128k', '128 kbps · MP3', null]
  ],
  ultra: [
    ['64', '64k', '64 kbps · MP3', 'https://nashe1.hostingradio.ru/ultra-64.mp3'],
    ['128', '128k', '128 kbps · MP3', null]
  ],
  radiojazz: [
    ['64', '64k', '64 kbps · MP3', 'https://nashe1.hostingradio.ru/jazz-64.mp3'],
    ['128', '128k', '128 kbps · MP3', null]
  ],
  retroclub: [
    ['224', '224k', '224 kbps · AAC', null],
    ['256', '256k', '256 kbps · MP3', 'https://retro.hostingradio.ru:8043/retro256.mp3'],
    ['320', '320k', '320 kbps · MP3', 'https://retro.hostingradio.ru:8014/retro320.mp3']
  ],
  chillhop: [
    ['aac64', '64k', '64 kbps · AAC', 'https://streams.fluxfm.de/Chillhop/aac-64/streams.fluxfm.de/'],
    ['mp64', '64k', '64 kbps · MP3', 'https://streams.fluxfm.de/Chillhop/mp3-64/streams.fluxfm.de/'],
    ['128', '128k', '128 kbps · MP3', null],
    ['320', '320k', '320 kbps · MP3', 'https://streams.fluxfm.de/Chillhop/mp3-320/streams.fluxfm.de/']
  ]
};

let radioQualityPrefs = {};
try { radioQualityPrefs = JSON.parse(safeStorage.getItem('mex_radio_quality') || '{}') || {}; } catch (_) { radioQualityPrefs = {}; }
const radioQualityCache = new Map();

function getRadioQualities(st) {
  if (!st) return [];
  if (radioQualityCache.has(st.id)) return radioQualityCache.get(st.id);
  let defs = RADIO_QUALITY_PRESETS[st.id];
  if (!defs && (st.id === 'record' || st.id.startsWith('rec_'))) {
    const m = /\/([^\/]+?)96\.aacp$/.exec(st.src || '');
    if (m) {
      const slug = m[1] === 'rr_main' ? 'record' : `record-${m[1]}`;
      const hls = `https://hls-01-radiorecord.hostingradio.ru/${slug}/playlist.m3u8`;
      defs = [
        ['hls32', '32k', '32 kbps · AAC', hls, 32],
        ['hls64', '64k', '64 kbps · AAC', hls, 64],
        ['96', '96k', '96 kbps · AAC', null],
        ['hls112', '112k', '112 kbps · AAC', hls, 112]
      ];
    }
  }
  const list = (defs || []).map(d => ({
    id: d[0], short: d[1], label: d[2],
    src: d[3] || st.src, hlsKbps: d[4] || 0, isDefault: !d[3]
  }));
  radioQualityCache.set(st.id, list);
  return list;
}

function getStationQuality(st) {
  const list = getRadioQualities(st);
  if (!list.length) return { id: 'default', short: '', label: '', src: st.src, hlsKbps: 0, isDefault: true };
  return list.find(q => q.id === radioQualityPrefs[st.id]) || list.find(q => q.isDefault) || list[0];
}

function stationTrack(station) {
  const qo = getStationQuality(station);
  const def = getRadioQualities(station).find(q => q.isDefault);
  return {
    id: `radio-${station.id}`,
    stationId: station.id,
    stationTitle: station.title,
    title: station.title,
    artist: "🔴 Прямой эфир",
    album: station.subtitle,
    cover: station.cover,
    duration: 0,
    src: qo.src,
    hlsKbps: qo.hlsKbps || 0,
    qualityId: qo.id,
    fallbackSrc: def ? def.src : station.src,
    isRadio: true
  };
}

function playStation(station) {
  if (currentTrack && currentTrack.stationId === station.id) {
    togglePlay();
  } else {
    playTrack(stationTrack(station), radioStations);
  }
  updatePlayingCardsState();
}

function playStationById(stationId) {
  const station = radioStations.find(item => item.id === stationId);
  if (!station) {
    showToast('Не удалось найти радиостанцию', 'fa-solid fa-triangle-exclamation');
    return;
  }
  playStation(station);
}

function stationBadgeInner(station, playing, isHome) {
  const hasQ = getRadioQualities(station).length > 1;
  const head = playing ? (isHome ? '● LIVE' : '● В ЭФИРЕ') : '';
  if (!hasQ) return escapeHtml(head || station.badge || 'LIVE');
  const q = getStationQuality(station);
  return `${escapeHtml(playing ? `${head} · ${q.short}` : q.short)} <i class="fa-solid fa-chevron-down badge-caret"></i>`;
}

function stationBadgeHtml(station, playing, isHome) {
  const hasQ = getRadioQualities(station).length > 1;
  const attrs = hasQ
    ? ` title="Выбрать качество потока" onclick="event.stopPropagation();openRadioQualityMenu('${station.id}', this)"`
    : '';
  return `<span class="card-badge ${playing ? 'live' : ''} ${hasQ ? 'quality' : ''}"${attrs}>${stationBadgeInner(station, playing, isHome)}</span>`;
}

function closeRadioQualityMenu() {
  const m = document.getElementById('radioQualityMenu');
  if (m) m.remove();
  document.removeEventListener('mousedown', radioQualityOutside, true);
  document.removeEventListener('keydown', radioQualityKey, true);
}
function radioQualityOutside(e) {
  const m = document.getElementById('radioQualityMenu');
  if (m && !m.contains(e.target)) closeRadioQualityMenu();
}
function radioQualityKey(e) {
  if (e.key === 'Escape') closeRadioQualityMenu();
}

function openRadioQualityMenu(stationId, anchor) {
  closeRadioQualityMenu();
  const st = radioStations.find(s => s.id === stationId);
  if (!st || !anchor) return;
  const list = getRadioQualities(st);
  if (list.length < 2) return;
  const cur = getStationQuality(st);
  const m = document.createElement('div');
  m.id = 'radioQualityMenu';
  m.className = 'radio-quality-menu';
  m.innerHTML = `<div class="rq-head"><i class="fa-solid fa-signal"></i><div><div class="rq-title">Качество потока</div><div class="rq-sub">${escapeHtml(st.title)}</div></div></div>` +
    list.slice().reverse().map(q => `<button class="rq-item ${q.id === cur.id ? 'active' : ''}" data-q="${q.id}"><span class="rq-label">${escapeHtml(q.label)}</span><span class="rq-tags">${q.isDefault ? '<span class="rq-tag">по умолчанию</span>' : ''}${q.hlsKbps ? '<span class="rq-tag hls">HLS</span>' : ''}</span><i class="fa-solid fa-check rq-check"></i></button>`).join('');
  document.body.appendChild(m);
  m.querySelectorAll('.rq-item').forEach(b => {
    b.onclick = (e) => {
      e.stopPropagation();
      setStationQuality(stationId, b.dataset.q);
      closeRadioQualityMenu();
    };
  });
  const r = anchor.getBoundingClientRect();
  const mw = m.offsetWidth, mh = m.offsetHeight;
  const left = Math.min(Math.max(8, r.right - mw), window.innerWidth - mw - 8);
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
  m.style.left = left + 'px';
  m.style.top = top + 'px';
  document.addEventListener('mousedown', radioQualityOutside, true);
  document.addEventListener('keydown', radioQualityKey, true);
}

function setStationQuality(stationId, qid) {
  const st = radioStations.find(s => s.id === stationId);
  if (!st) return;
  radioQualityPrefs[stationId] = qid;
  safeStorage.setItem('mex_radio_quality', JSON.stringify(radioQualityPrefs));
  const q = getStationQuality(st);
  renderGenreGrid();
  renderRadioGrid(currentRadioFilter);
  if (currentTrack && currentTrack.stationId === stationId) {
    if (isPlaying) {
      playTrack(stationTrack(st));
    } else {
      Object.assign(currentTrack, stationTrack(st));
    }
  }
  updateRadioQualityButton();
  showToast(`Качество «${st.title}»: ${q.label}`, 'fa-solid fa-signal');
}

function updateRadioQualityButton() {
  const btn = document.getElementById('btnRadioQuality');
  if (!btn) return;
  const st = currentTrack && currentTrack.stationId ? radioStations.find(s => s.id === currentTrack.stationId) : null;
  if (st && getRadioQualities(st).length > 1 && (currentTrack.isRadio || !currentTrack.duration)) {
    const q = getStationQuality(st);
    btn.style.display = '';
    btn.textContent = q.short;
    btn.title = `Качество потока: ${q.label} (нажмите, чтобы изменить)`;
  } else {
    btn.style.display = 'none';
  }
}

let myMusicTracks = JSON.parse(safeStorage.getItem('vk_my_music') || '[]');
let favoriteTracks = JSON.parse(safeStorage.getItem('vk_favorites') || '[]');
let localTracks = [];

// Purge any legacy dummy SoundHelix tracks and heal blocked covers
function healTrackCovers(tracks) {
  if (!Array.isArray(tracks)) return [];
  return tracks
    .filter(t => !isLegacyDemoTrack(t))
    .map(t => {
      if (!t.cover || t.cover.includes('images.unsplash.com')) {
        t.cover = getFallbackCover(t.title, t.artist);
      }
      return t;
    });
}
const rawMyCount = myMusicTracks.length;
const rawFavCount = favoriteTracks.length;
myMusicTracks = healTrackCovers(myMusicTracks);
favoriteTracks = healTrackCovers(favoriteTracks);
if (myMusicTracks.length !== rawMyCount) {
  saveMyMusic();
}
if (favoriteTracks.length !== rawFavCount) {
  saveFavorites();
}

// --- Audio Playback Core (Direct Output to Windows Audio Engine) ---
function initAudioContext() {
  if (audioCtx) return;
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioContext();
    applyAudioOutputDevice(appSettings && appSettings.audioOutputDevice);
  } catch (err) {
    console.warn('AudioContext init error:', err);
  }
}

function playTrack(track, playlist = null) {
  if (!track) return;
  if (playlist) {
    currentPlaylist = playlist;
    const exactIdx = playlist.findIndex(t => t === track);
    currentIndex = exactIdx >= 0
      ? exactIdx
      : playlist.findIndex(t => (track.id && t.id === track.id && t.owner_id === track.owner_id) || (t.title === track.title && t.artist === track.artist));
    if (currentIndex < 0) currentIndex = 0;
  }

  const isRadio = !!(track.isRadio || !track.duration);
  if (isRadio) {
    if (!track.stationId && track.id) {
      track.stationId = String(track.id).replace(/^radio-/, '');
    }
    if (!track.stationTitle) {
      track.stationTitle = track.title;
    }
    if (!track.album && track.subtitle) {
      track.album = track.subtitle;
    }
    track.duration = 0;
    track.isRadio = true;
    const stationDef = radioStations.find(s => s.id === track.stationId);
    if (stationDef) {
      track = stationTrack(stationDef);
    }
  }

  currentTrack = track;
  radioErrorRetries = 0;
  applyPlaybackRate();
  recordTrackPlay(track);
  audioErrorRetries = 0;
  if (audioRecoveryTimer) {
    clearTimeout(audioRecoveryTimer);
    audioRecoveryTimer = null;
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  if (appSettings && appSettings.rememberTrack) {
    try {
      safeStorage.set('vkplayer_last_track', JSON.stringify({
        id: track.id,
        stationId: track.stationId,
        stationTitle: track.stationTitle,
        title: track.title,
        artist: track.artist,
        album: track.album,
        cover: track.cover,
        duration: track.duration,
        src: track.src,
        isRadio
      }));
    } catch (_) {}
  }
  if (isRadio && !track.artist) {
    track.artist = "🔴 Прямой эфир";
  }

  if (isRadio) {
    stopActiveRadioPoller();
    delete track.radioArtist;
    delete track.radioSongTitle;
    if (track.stationId === 'tvoefm') startTvoeFmMetadataPoller(track);
  } else {
    stopActiveRadioPoller();
  }

  ipcSend('log', {
    log: `playTrack: "${track.title}" by "${track.artist}", isRadio=${isRadio}, src="${track.src}"`
  });

  // Apply volume and unmute state before playback
  audio.volume = isMuted ? 0 : volume;
  audio.muted = isMuted;

  const isAndroid = !!(window.MexAndroid || document.body.classList.contains('android-app'));
  const beginAudioPlay = () => {
    if (currentTrack !== track) return;
    if (!isAndroid) {
      initAudioNodes();
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
    }
    const playPromise = audio.play();
    if (playPromise !== undefined) {
      playPromise.then(() => {
        ipcSend('log', {
          log: `audio.play() SUCCESS: "${track.title}" (vol: ${audio.volume}, muted: ${audio.muted})`
        });
        isPlaying = true;
        updatePlayerUI();
        syncTrackState(true);
      }).catch(err => {
        if (err && err.name === 'AbortError') return;
        ipcSend('log', {
          log: `audio.play() FAILED for "${track.title}": ${err.name} - ${err.message}`
        });
        console.warn('Playback notice:', err);
        isPlaying = false;
        updatePlayerUI();
        syncTrackState(false);
        showToast(`Ошибка воспроизведения: ${err.message}`, 'fa-solid fa-triangle-exclamation');
      });
    }
  };

  // Update audio source if changed (prefer local Android offline cache when available)
  const effectiveSrc = (typeof getEffectiveTrackSrc === 'function') ? getEffectiveTrackSrc(track) : track.src;
  if (effectiveSrc && effectiveSrc.includes('.m3u8')) {
    const startHls = (HlsLib) => {
      if (currentTrack !== track) return;
      if (HlsLib && HlsLib.isSupported()) {
        if (window.currentHls) {
          window.currentHls.destroy();
        }
        const hls = new HlsLib({ enableWorker: true, lowLatencyMode: false });
        hls.loadSource(effectiveSrc);
        hls.attachMedia(audio);
        hls.on(HlsLib.Events.MANIFEST_PARSED, (_, data) => {
          if (currentTrack !== track) return;
          if (track.hlsKbps && data && Array.isArray(data.levels)) {
            let best = 0, diff = Infinity;
            data.levels.forEach((l, i) => {
              const d = Math.abs((l.bitrate || l.averageBitrate || 0) / 1000 - track.hlsKbps);
              if (d < diff) { diff = d; best = i; }
            });
            hls.currentLevel = best;
          }
          beginAudioPlay();
        });
        hls.on(HlsLib.Events.ERROR, (_, d) => {
          if (!d || !d.fatal) return;
          hls.destroy();
          if (window.currentHls === hls) window.currentHls = null;
          if (currentTrack !== track) return;
          if (track.fallbackSrc) {
            showToast('Поток HLS недоступен — включён стандартный', 'fa-solid fa-triangle-exclamation');
            audio.src = track.fallbackSrc;
            audio.load();
            beginAudioPlay();
          } else if (audio.canPlayType && audio.canPlayType('application/vnd.apple.mpegurl')) {
            audio.src = effectiveSrc;
            audio.load();
            beginAudioPlay();
          } else {
            isPlaying = false;
            updatePlayerUI();
            syncTrackState(false);
            showToast('Не удалось загрузить поток трека', 'fa-solid fa-triangle-exclamation');
          }
        });
        window.currentHls = hls;
      } else {
        const plainSrc = (track.isRadio && track.fallbackSrc) ? track.fallbackSrc : effectiveSrc;
        if (audio.src !== plainSrc) audio.src = plainSrc;
        audio.load();
        beginAudioPlay();
      }
    };
    if (window.Hls) {
      startHls(window.Hls);
    } else {
      ensureHlsJs().then(startHls);
    }
  } else {
    const hadHls = !!window.currentHls;
    if (window.currentHls) {
      try { window.currentHls.detachMedia(); } catch (_) {}
      try { window.currentHls.destroy(); } catch (_) {}
      window.currentHls = null;
    }
    const playSrc = isAndroid ? effectiveSrc : toEqPlayableSrc(effectiveSrc);
    if (hadHls || audio.src !== playSrc || isRadio) {
      audio.pause();
      if (hadHls) {
        audio.removeAttribute('src');
        audio.load();
      }
      audio.src = playSrc;
      if (hadHls || isRadio) audio.load();
    }
    beginAudioPlay();
  }

  isPlaying = true;
  updatePlayerUI();

  // Update native window title via IPC
  if (isRadio) {
    ipcSend('set_title', { title: `📻 [В ЭФИРЕ] ${track.title} | Mex Player` });
  } else {
    ipcSend('set_title', { title: `🎵 ${track.artist} — ${track.title} | Mex Player` });
  }

  // Sync track state for OBS Widget & Text files
  syncTrackState(true);

  // Update active row highlighting
  updateActiveRows();
}

function togglePlay() {
  if (!currentTrack || isLegacyDemoTrack(currentTrack)) {
    if (isLegacyDemoTrack(currentTrack)) {
      currentTrack = null;
      safeStorage.remove('vkplayer_last_track');
      updatePlayerUI();
    }
    showToast('Выберите трек или радиостанцию для воспроизведения', 'fa-solid fa-music');
    return;
  }

  if (audio.paused) {
    if (!window.MexAndroid && !document.body.classList.contains('android-app')) {
      initAudioNodes();
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
    }
    const isRadio = !!(currentTrack.isRadio || !currentTrack.duration);
    if ((!audio.src || isRadio) && currentTrack.src) {
      playTrack(currentTrack, currentPlaylist.length ? currentPlaylist : null);
      return;
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    clearVolumeFade();
    const targetVol = isMuted ? 0 : volume;
    const useFade = appSettings.fadeTransitions !== false && !isMuted && targetVol > 0.02;
    audio.volume = useFade ? 0 : targetVol;
    audio.muted = isMuted;
    applyPlaybackRate();
    audio.play().then(() => {
      ipcSend('log', { log: `togglePlay: resumed "${currentTrack.title}"` });
      isPlaying = true;
      updatePlayerUI();
      syncTrackState(true);
      if (useFade) fadeAudioVolume(0, targetVol, 280);
    }).catch(e => {
      ipcSend('log', { log: `togglePlay error: ${e.message}` });
      console.error(e);
    });
  } else {
    const useFade = appSettings.fadeTransitions !== false && !isMuted && audio.volume > 0.02;
    if (useFade) {
      fadeAudioVolume(audio.volume, 0, 220, () => {
        audio.pause();
        audio.volume = isMuted ? 0 : volume;
      });
    } else {
      audio.pause();
    }
    ipcSend('log', { log: `togglePlay: paused "${currentTrack.title}"` });
    isPlaying = false;
    stopActiveRadioPoller();
    updatePlayerUI();
    syncTrackState(false);
  }
}

let consecutiveErrorSkips = 0;
let audioErrorRetries = 0;
let audioRecoveryTimer = null;

function isTrackPlayable(track) {
  if (!track) return false;
  if (track.isRadio) return !!track.src;
  if (typeof isTrackCached === 'function' && isTrackCached(track)) return true;
  return !!(track.src && String(track.src).trim().length > 4);
}

function nextTrack() {
  if (currentPlaylist.length === 0) return;
  hapticTick();
  const total = currentPlaylist.length;
  for (let attempt = 0; attempt < total; attempt++) {
    if (isShuffle) {
      let nextIdx = Math.floor(Math.random() * total);
      if (total > 1 && nextIdx === currentIndex) {
        nextIdx = (currentIndex + 1 + Math.floor(Math.random() * (total - 1))) % total;
      }
      currentIndex = nextIdx;
    } else {
      currentIndex = (currentIndex + 1) % total;
    }
    if (isTrackPlayable(currentPlaylist[currentIndex])) {
      playTrack(currentPlaylist[currentIndex]);
      return;
    }
  }
  playTrack(currentPlaylist[currentIndex]);
}

function prevTrack() {
  if (currentPlaylist.length === 0) return;
  hapticTick();
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }
  const total = currentPlaylist.length;
  for (let attempt = 0; attempt < total; attempt++) {
    if (isShuffle) {
      let prevIdx = Math.floor(Math.random() * total);
      if (total > 1 && prevIdx === currentIndex) {
        prevIdx = (currentIndex - 1 + total) % total;
      }
      currentIndex = prevIdx;
    } else {
      currentIndex = (currentIndex - 1 + total) % total;
    }
    if (isTrackPlayable(currentPlaylist[currentIndex])) {
      playTrack(currentPlaylist[currentIndex]);
      return;
    }
  }
  playTrack(currentPlaylist[currentIndex]);
}

let isSeekingDrag = false;

function isCurrentTrackRadio() {
  return !!(currentTrack && (currentTrack.isRadio || (!currentTrack.duration && !(audio.duration && isFinite(audio.duration) && audio.duration > 0))));
}

function getEffectiveAudioDuration() {
  if (audio.duration && isFinite(audio.duration) && audio.duration > 0) return audio.duration;
  if (currentTrack && currentTrack.duration > 0) return currentTrack.duration;
  return 0;
}

function seekToClientX(clientX, containerId = 'seekbarContainer', commitAudio = true) {
  if (isCurrentTrackRadio()) return;
  const container = document.getElementById(containerId);
  if (!container) return;
  const rect = container.getBoundingClientRect();
  if (!rect.width) return;
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const dur = getEffectiveAudioDuration();
  const pct = `${ratio * 100}%`;
  if (seekbarFill) seekbarFill.style.width = pct;
  if (seekbarThumb) seekbarThumb.style.left = pct;
  const npFill = document.getElementById('npSeekbarFill');
  const npThumb = document.getElementById('npSeekbarThumb');
  if (npFill) npFill.style.width = pct;
  if (npThumb) npThumb.style.left = pct;
  if (dur > 0) {
    const tStr = formatTime(ratio * dur);
    if (currentTimeLabel) currentTimeLabel.textContent = tStr;
    const npCur = document.getElementById('npCurrentTime');
    if (npCur) npCur.textContent = tStr;
    if (commitAudio && audio.duration && isFinite(audio.duration)) {
      audio.currentTime = ratio * audio.duration;
      syncTrackState(null, true);
    }
  }
}

function seek(e, containerId = 'seekbarContainer') {
  if (isCurrentTrackRadio()) {
    return; // Don't seek live streams
  }
  const clientX = (e.touches && e.touches[0]) ? e.touches[0].clientX
    : (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientX
    : e.clientX;
  if (typeof clientX !== 'number') return;
  seekToClientX(clientX, containerId, true);
}

function bindSeekbarDrag(containerId) {
  const el = document.getElementById(containerId);
  if (!el || el.dataset.dragBound) return;
  el.dataset.dragBound = '1';

  const onStart = (clientX) => {
    if (isCurrentTrackRadio()) return;
    isSeekingDrag = true;
    el.classList.add('dragging');
    seekToClientX(clientX, containerId, false);
  };
  const onMove = (clientX) => {
    if (!isSeekingDrag) return;
    seekToClientX(clientX, containerId, false);
  };
  const onEnd = (clientX) => {
    if (!isSeekingDrag) return;
    isSeekingDrag = false;
    el.classList.remove('dragging');
    if (typeof clientX === 'number') {
      seekToClientX(clientX, containerId, true);
    }
  };

  el.addEventListener('touchstart', (e) => {
    if (e.touches && e.touches[0]) {
      e.stopPropagation();
      onStart(e.touches[0].clientX);
    }
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (isSeekingDrag && e.touches && e.touches[0]) {
      e.preventDefault();
      e.stopPropagation();
      onMove(e.touches[0].clientX);
    }
  }, { passive: false });
  el.addEventListener('touchend', (e) => {
    if (isSeekingDrag) {
      const cx = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientX : undefined;
      onEnd(cx);
    }
  }, { passive: true });
  el.addEventListener('touchcancel', () => {
    isSeekingDrag = false;
    el.classList.remove('dragging');
  }, { passive: true });

  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || isCurrentTrackRadio()) return;
    onStart(e.clientX);
    const mm = (ev) => onMove(ev.clientX);
    const mu = (ev) => {
      window.removeEventListener('mousemove', mm);
      window.removeEventListener('mouseup', mu);
      onEnd(ev.clientX);
    };
    window.addEventListener('mousemove', mm);
    window.addEventListener('mouseup', mu);
  });
}

function handleSeekHover(e) {
  const container = document.getElementById('seekbarContainer');
  if (isCurrentTrackRadio()) {
    container.title = "Прямой эфир (Live stream)";
    return;
  }
  const rect = container.getBoundingClientRect();
  const hoverX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  const ratio = hoverX / rect.width;
  const dur = getEffectiveAudioDuration();
  if (dur > 0) {
    container.title = formatTime(ratio * dur);
  }
}

function setVolume(val) {
  volume = Math.max(0, Math.min(100, parseFloat(val))) / 100;
  audio.volume = volume;
  if (volume > 0 && isMuted) {
    isMuted = false;
  }
  audio.muted = isMuted;
  updateVolumeUI();
}

function toggleMute() {
  isMuted = !isMuted;
  audio.muted = isMuted;
  audio.volume = isMuted ? 0 : volume;
  updateVolumeUI();
  ipcSend('log', { log: `toggleMute: isMuted=${isMuted}, volume=${audio.volume}` });
}

function updateVolumeUI() {
  const currentVol = isMuted ? 0 : Math.round(volume * 100);
  if (volSlider) {
    volSlider.value = currentVol;
    volSlider.style.setProperty('--vol-pct', `${currentVol}%`);
  }
  if (volIcon) {
    if (isMuted || volume === 0) {
      volIcon.className = "fa-solid fa-volume-xmark";
    } else if (volume < 0.5) {
      volIcon.className = "fa-solid fa-volume-low";
    } else {
      volIcon.className = "fa-solid fa-volume-high";
    }
  }
}

function syncPlaybackModeUI() {
  document.getElementById('btnShuffle')?.classList.toggle('active', isShuffle);
  document.getElementById('btnNpShuffle')?.classList.toggle('active', isShuffle);
  const myShuf = document.getElementById('btnMyShuffle');
  if (myShuf) myShuf.classList.toggle('active-mode', isShuffle);

  const myRep1 = document.getElementById('btnMyRepeatOne');
  if (myRep1) {
    myRep1.classList.toggle('active-mode', repeatMode === 2);
    myRep1.innerHTML = repeatMode === 2
      ? '<i class="fa-solid fa-repeat"></i> Повтор 1: ВКЛ'
      : '<i class="fa-solid fa-repeat"></i> Повтор 1 трека';
  }

  [document.getElementById('btnRepeat'), document.getElementById('btnNpRepeat')].forEach(btn => {
    if (!btn) return;
    btn.classList.toggle('active', repeatMode > 0);
    btn.classList.toggle('repeat-one', repeatMode === 2);
    if (repeatMode === 0) {
      btn.title = "Повтор выключен";
      btn.innerHTML = '<i class="fa-solid fa-repeat"></i>';
    } else if (repeatMode === 1) {
      btn.title = "Повторять все треки";
      btn.innerHTML = '<i class="fa-solid fa-repeat"></i>';
    } else {
      btn.title = "Повторять один трек";
      btn.innerHTML = '<i class="fa-solid fa-repeat"></i><span class="repeat-one-badge">1</span>';
    }
  });
}

function toggleShuffle(silent = false) {
  isShuffle = !isShuffle;
  safeStorage.set('vkplayer_shuffle', isShuffle ? '1' : '0');
  syncPlaybackModeUI();
  if (!silent) {
    showToast(isShuffle ? 'Случайный порядок включён' : 'Случайный порядок выключен', 'fa-solid fa-shuffle');
  }
}

function toggleRepeat(silent = false) {
  repeatMode = (repeatMode + 1) % 3;
  safeStorage.set('vkplayer_repeat', String(repeatMode));
  syncPlaybackModeUI();
  if (!silent) {
    const labels = ['Повтор выключен', 'Повтор всего плейлиста', 'Повтор одного трека'];
    showToast(labels[repeatMode], 'fa-solid fa-repeat');
  }
}

function toggleRepeatOneQuick() {
  repeatMode = (repeatMode === 2) ? 0 : 2;
  safeStorage.set('vkplayer_repeat', String(repeatMode));
  syncPlaybackModeUI();
  showToast(repeatMode === 2 ? 'Повтор одного трека включён' : 'Повтор одного трека выключен', 'fa-solid fa-repeat');
}

function playMyMusicShuffled() {
  const list = (activeVkPlaylistTracks && activeVkPlaylistTracks.length > 0) ? activeVkPlaylistTracks : myMusicTracks;
  const playable = list.filter(isTrackPlayable);
  if (playable.length === 0) {
    showToast('Нет доступных треков в Моей музыке VK', 'fa-solid fa-music');
    return;
  }
  isShuffle = true;
  safeStorage.set('vkplayer_shuffle', '1');
  syncPlaybackModeUI();
  const rnd = playable[Math.floor(Math.random() * playable.length)];
  playTrack(rnd, list);
  showToast('Включён случайный порядок VK Музыки', 'fa-solid fa-shuffle');
}

// Audio Event Listeners with backend logging
let lastSyncTime = 0;
let lastSyncedPayloadKey = '';
let lastSyncedPos = -1;
function syncTrackState(playingOverride = null, force = false) {
  if (!currentTrack) return;
  const now = Date.now();
  const isRadio = !!(currentTrack.isRadio || !currentTrack.duration);
  const currentlyPlaying = playingOverride !== null ? playingOverride : !audio.paused;

  const dur = isRadio ? 0 : Math.round(audio.duration || currentTrack.duration || 0);
  const curPos = isRadio ? 0 : Math.round(audio.currentTime || 0);
  const stationId = isRadio ? (currentTrack.stationId || String(currentTrack.id || '').replace(/^radio-/, '')) : '';
  const isTvoeFm = isRadio && stationId === 'tvoefm' && !!currentTrack.radioSongTitle;
  const titleToSend = isTvoeFm ? currentTrack.radioSongTitle : currentTrack.title;
  const artistToSend = isRadio
    ? (isTvoeFm ? (currentTrack.radioArtist || currentTrack.title) : (currentTrack.album || 'Прямой эфир'))
    : currentTrack.artist;
  const stationObj = stationId ? radioStations.find(s => s.id === stationId) : null;
  const stationName = isRadio ? (stationObj?.title || currentTrack.stationTitle || currentTrack.title || 'Радио') : '';
  const radioQualityShort = stationObj ? (getStationQuality(stationObj).short || '') : '';
  const coverToSend = (currentTrack.cover && currentTrack.cover.startsWith('http')) ? currentTrack.cover : (getStationPublicLogo(stationId || currentTrack.id) || '');
  const obsCoverToSend = (currentTrack.cover && currentTrack.cover.startsWith('radio_logos/'))
    ? `/${currentTrack.cover}`
    : (coverToSend || currentTrack.cover || '');

  const payloadKey = `${titleToSend}|${artistToSend}|${stationName}|${currentTrack.album || ''}|${coverToSend}|${obsCoverToSend}|${dur}|${currentlyPlaying}|${isRadio}|${radioQualityShort}`;
  if (isRadio && !force && payloadKey === lastSyncedPayloadKey) {
    return;
  }
  const posJumped = !isRadio && lastSyncedPos >= 0 && Math.abs(curPos - lastSyncedPos) > 3 && (now - lastSyncTime < 3000);
  if (!force && payloadKey === lastSyncedPayloadKey && !posJumped && (now - lastSyncTime) < 4000) {
    return;
  }
  lastSyncedPayloadKey = payloadKey;
  lastSyncedPos = curPos;

  const payload = {
    title: titleToSend,
    artist: artistToSend,
    album: currentTrack.album || (isRadio ? 'Прямой эфир' : 'Сингл'),
    cover: coverToSend,
    obs_cover: obsCoverToSend,
    is_radio: isRadio,
    station_id: stationId,
    station_name: stationName,
    quality: radioQualityShort,
    duration: dur,
    current_time: curPos,
    is_playing: currentlyPlaying
  };

  if (window.desktopAPI) {
    try {
      fetch(`${LOCAL_API_BASE}/api/set_track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(() => {});
    } catch (_) {}
  } else {
    ipcSend('track_state', payload);
  }

  lastSyncTime = now;
}

// Native HTML5 Audio Events
audio.addEventListener('play', () => {
  ipcSend('log', { log: `[Audio Event] 'play' - readyState: ${audio.readyState}` });
});

audio.addEventListener('playing', () => {
  ipcSend('log', { log: `[Audio Event] 'playing' - AUDIO IS STREAMING AUDIBLY (vol: ${audio.volume}, muted: ${audio.muted})` });
  audioErrorRetries = 0;
  isPlaying = true;
  updatePlayerUI();
  syncTrackState(true);
});

audio.addEventListener('pause', () => {
  ipcSend('log', { log: `[Audio Event] 'pause'` });
  isPlaying = false;
  updatePlayerUI();
  syncTrackState(false);
});

audio.addEventListener('waiting', () => {
  ipcSend('log', { log: `[Audio Event] 'waiting' (buffering...)` });
});

audio.addEventListener('canplay', () => {
  consecutiveErrorSkips = 0;
  ipcSend('log', { log: `[Audio Event] 'canplay' (stream ready to play)` });
});

let radioErrorRetries = 0;
audio.addEventListener('error', () => {
  if (!audio.getAttribute('src')) return;
  const failedTrack = currentTrack;
  const code = audio.error ? audio.error.code : 0;
  const msg = audio.error ? audio.error.message : 'Unknown';
  const isRadio = !!(failedTrack && (failedTrack.isRadio || !failedTrack.duration));
  ipcSend('log', { log: `[Audio Event] 'error': Code ${code} (${msg}), src="${audio.src}"` });

  if (failedTrack && isRadio && isPlaying && radioErrorRetries < 1) {
    radioErrorRetries++;
    const retrySrc = failedTrack.src;
    setTimeout(() => {
      if (currentTrack === failedTrack && isPlaying) {
        audio.src = retrySrc;
        audio.load();
        audio.play().catch(() => {});
      }
    }, 400);
    return;
  }

  // A download can briefly contend with the audio proxy. Recover the same track first;
  // never turn a transient download/network error into an unexpected track skip.
  const retryLimit = activeDownloadJob ? 2 : 1;
  if (failedTrack && !isRadio && isPlaying && audioErrorRetries < retryLimit) {
    audioErrorRetries++;
    const retrySrc = audio.src;
    const resumeAt = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    if (audioRecoveryTimer) clearTimeout(audioRecoveryTimer);
    audioRecoveryTimer = setTimeout(() => {
      audioRecoveryTimer = null;
      if (currentTrack !== failedTrack || !isPlaying) return;
      const restorePosition = () => {
        if (currentTrack !== failedTrack || resumeAt < 1) return;
        try { audio.currentTime = resumeAt; } catch (_) {}
      };
      audio.addEventListener('loadedmetadata', restorePosition, { once: true });
      audio.src = retrySrc;
      audio.load();
      audio.play().catch(() => {});
    }, activeDownloadJob ? 900 : 450);
    if (audioErrorRetries === 1) {
      showToast('Связь прервалась — восстанавливаем текущий трек', 'fa-solid fa-rotate');
    }
    return;
  }

  if (failedTrack && !isRadio && activeDownloadJob) {
    isPlaying = false;
    updatePlayerUI();
    syncTrackState(false);
    showToast('Поток прерван. Нажмите «Играть», чтобы продолжить текущий трек.', 'fa-solid fa-triangle-exclamation');
    return;
  }

  if (failedTrack && !isRadio && currentPlaylist.length > 1 && consecutiveErrorSkips < 3) {
    consecutiveErrorSkips++;
    showToast('Трек недоступен, включаем следующий…', 'fa-solid fa-forward-step');
    setTimeout(() => {
      if (currentTrack === failedTrack) nextTrack();
    }, 350);
    return;
  }
  consecutiveErrorSkips = 0;
  isPlaying = false;
  updatePlayerUI();
  syncTrackState(false);
  if (failedTrack) {
    showToast(`Ошибка потока (${code || 'сеть'}): ${failedTrack.title}`, 'fa-solid fa-triangle-exclamation');
  }
});

let lastTimeUiStr = '';
let lastTimeUiPct = '';
audio.addEventListener('timeupdate', () => {
  if (isCurrentTrackRadio()) {
    if (Date.now() - lastSyncTime > 2000) {
      syncTrackState();
    }
    return;
  }
  if (isSeekingDrag) return;
  seekbarFill.style.background = '';
  const dur = getEffectiveAudioDuration();
  if (dur > 0) {
    const ratio = Math.max(0, Math.min(100, (audio.currentTime / dur) * 100));
    const pct = `${ratio.toFixed(2)}%`;
    const tStr = formatTime(audio.currentTime);
    if (pct !== lastTimeUiPct) {
      lastTimeUiPct = pct;
      seekbarFill.style.width = pct;
      seekbarThumb.style.left = pct;
      const npFill = document.getElementById('npSeekbarFill');
      const npThumb = document.getElementById('npSeekbarThumb');
      if (npFill) npFill.style.width = pct;
      if (npThumb) npThumb.style.left = pct;
    }
    if (tStr !== lastTimeUiStr) {
      lastTimeUiStr = tStr;
      currentTimeLabel.textContent = tStr;
      const npCur = document.getElementById('npCurrentTime');
      if (npCur) npCur.textContent = tStr;
    }

    if (Date.now() - lastSyncTime > 1000) {
      syncTrackState();
      updateDiscordPreview();
    }
  }
});

audio.addEventListener('loadedmetadata', () => {
  const dur = getEffectiveAudioDuration();
  if (isCurrentTrackRadio()) {
    const playerBar = document.querySelector('.player-bar');
    if (playerBar) playerBar.classList.add('radio-mode');
  } else {
    const dStr = formatTime(dur);
    durationLabel.textContent = dStr;
    const npDur = document.getElementById('npDuration');
    if (npDur) npDur.textContent = dStr;
  }
});

audio.addEventListener('ended', () => {
  ipcSend('log', { log: `[Audio Event] 'ended' - Track finished` });

  // Sleep timer: Stop after current track (1T)
  if (sleepBadge && sleepBadge.textContent === '1T') {
    sleepBadge.style.display = 'none';
    sleepBadge.textContent = '';
    isPlaying = false;
    updatePlayerUI();
    syncTrackState(false);
    return;
  }

  if (repeatMode === 2) {
    audio.currentTime = 0;
    audio.play();
  } else if (repeatMode === 1 || isShuffle || currentIndex < currentPlaylist.length - 1) {
    nextTrack();
  } else {
    isPlaying = false;
    updatePlayerUI();
    syncTrackState(false);
  }
});

// Update UI
function updatePlayerUI() {
  syncCurrentDownloadButtons();
  const playerBarEl = document.querySelector('.player-bar');
  if (currentTrack) {
    const radioMode = isCurrentTrackRadio();
    if (playerBarEl) playerBarEl.classList.toggle('radio-mode', radioMode);
    if (radioMode) {
      trackTitle.innerHTML = `<span class="radio-live-tag"><span class="live-dot"></span>LIVE</span>${escapeHtml(currentTrack.title)}`;
      trackArtist.textContent = currentTrack.album || "🔴 Прямой эфир";
      trackCoverImg.src = currentTrack.cover;
      trackCoverImg.onerror = function() {
        this.src = getFallbackCover(currentTrack.title, currentTrack.artist);
      };
    } else {
      trackTitle.textContent = currentTrack.title;
      trackArtist.textContent = currentTrack.artist;
      trackCoverImg.src = currentTrack.cover;
      trackCoverImg.onerror = function() {
        this.src = getFallbackCover(currentTrack.title, currentTrack.artist);
      };
      seekbarFill.style.background = '';
      const dur = getEffectiveAudioDuration();
      durationLabel.textContent = formatTime(dur);
      const ratio = dur > 0 ? Math.max(0, Math.min(100, (audio.currentTime / dur) * 100)) : 0;
      seekbarFill.style.width = `${ratio}%`;
      seekbarThumb.style.left = `${ratio}%`;
      currentTimeLabel.textContent = formatTime(audio.currentTime || 0);
    }

    const btnLike = document.getElementById('btnLikeCurrent');
    const isFav = isCurrentTrackRadio()
      ? isRadioFavorite(currentTrack)
      : favoriteTracks.some(t => t.id === currentTrack.id || (t.title === currentTrack.title && t.artist === currentTrack.artist));
    btnLike.classList.toggle('liked', isFav);
    const likeIcon = document.getElementById('currentLikeIcon');
    if (likeIcon) {
      likeIcon.className = isFav ? 'fa-solid fa-heart' : 'fa-regular fa-heart';
    }

    const btnAddVk = document.getElementById('btnAddCurrentVk');
    const addVkIcon = document.getElementById('currentAddVkIcon');
    if (btnAddVk) {
      const canAdd = !!(currentTrack.owner_id && currentTrack.id && !(currentTrack.isRadio || !currentTrack.duration));
      btnAddVk.style.display = canAdd ? 'flex' : 'none';
      if (canAdd) {
        const added = isTrackInMyMusic(currentTrack);
        btnAddVk.classList.toggle('added', added);
        btnAddVk.title = added ? 'Уже на вашей странице VK' : 'Добавить к себе на страницу VK';
        if (addVkIcon) addVkIcon.className = added ? 'fa-solid fa-check' : 'fa-solid fa-plus';
      }
    }
  }

  if (playIcon) {
    if (isPlaying) {
      playIcon.className = 'fa-solid fa-pause';
      btnPlayPause.title = "Пауза";
    } else {
      playIcon.className = 'fa-solid fa-play';
      btnPlayPause.title = "Воспроизвести";
    }
  }

  // Update playing cards & active track row indicators in-place without rebuilding DOM
  updatePlayingCardsState();
  updateActiveRows();
  updateDiscordPreview();
  updateNowPlayingOverlay();
  renderQueueList();
  updateRadioQualityButton();
}

function updatePlayingCardsState() {
  document.querySelectorAll('.card-item[data-station-id]').forEach(card => {
    const stId = card.dataset.stationId;
    const station = radioStations.find(s => s.id === stId);
    if (!station) return;
    const isStationPlaying = !!(currentTrack && (currentTrack.src === station.src || currentTrack.stationId === station.id) && isPlaying);
    card.classList.toggle('playing', isStationPlaying);

    const badge = card.querySelector('.card-badge');
    if (badge) {
      badge.classList.toggle('live', isStationPlaying);
      const isHome = !!card.closest('#genreGrid');
      badge.innerHTML = stationBadgeInner(station, isStationPlaying, isHome);
    }

    const playBtnIcon = card.querySelector('.card-play-btn i');
    if (playBtnIcon) {
      playBtnIcon.className = isStationPlaying ? 'fa-solid fa-pause' : 'fa-solid fa-play';
    }

    const art = card.querySelector('.card-art');
    if (art) {
      let eqBars = art.querySelector('.card-eq-bars');
      if (isStationPlaying && !eqBars) {
        eqBars = document.createElement('div');
        eqBars.className = 'card-eq-bars';
        eqBars.innerHTML = '<div class="card-eq-bar"></div><div class="card-eq-bar"></div><div class="card-eq-bar"></div><div class="card-eq-bar"></div>';
        art.insertBefore(eqBars, art.querySelector('.card-play-btn'));
      } else if (!isStationPlaying && eqBars) {
        eqBars.remove();
      }
    }
  });
}

function updateDiscordPreview() {
  if (window.MexAndroid || document.body.classList.contains('android-app')) return;
  const dTitle = document.getElementById('discordPreviewTitle');
  const dArtist = document.getElementById('discordPreviewArtist');
  const dAlbum = document.getElementById('discordPreviewAlbum');
  const dCover = document.getElementById('discordPreviewCover');
  const dTime = document.getElementById('discordPreviewTime');
  if (!dTitle) return;

  if (currentTrack) {
    const isRadio = !!(currentTrack.isRadio || !currentTrack.duration);
    dTitle.textContent = currentTrack.title || 'Mex Player';
    dArtist.textContent = isRadio ? (currentTrack.album || 'Прямой эфир') : (currentTrack.artist || 'Неизвестный исполнитель');
    dAlbum.textContent = currentTrack.album || (isRadio ? 'Радиостанция' : 'Mex Player');
    if (isRadio) {
      dTime.textContent = '🔴 Прямой эфир';
    } else {
      const cur = formatTime(audio.currentTime || 0);
      const dur = formatTime(audio.duration || currentTrack.duration || 0);
      dTime.textContent = `${cur} / ${dur}`;
    }
    if (dCover) {
      dCover.src = currentTrack.cover || 'https://cdn.discordapp.com/app-assets/1575029335943946250/1575029411252539552.png';
    }
  } else {
    dTitle.textContent = 'Mex Player';
    dArtist.textContent = 'Музыка под твой вайб';
    dAlbum.textContent = 'Mex Player';
    dTime.textContent = 'Остановлено';
  }
}

function formatTime(sec) {
  if (!sec || isNaN(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

// --- Visualizer Rendering ---
function toggleVisualizer() {
  isVisualizerActive = !isVisualizerActive;
  visPane.classList.toggle('active', isVisualizerActive);
  document.getElementById('btnVisToggle').classList.toggle('active', isVisualizerActive);
  if (isVisualizerActive) {
    drawVisualizer();
  }
}

let visPhase = 0;
function drawVisualizer() {
  if (!isVisualizerActive) return;
  requestAnimationFrame(drawVisualizer);

  const canvas = visCanvas;
  if (!canvas || !canvas.parentElement) return;
  const ctx = canvas.getContext('2d');
  canvas.width = canvas.parentElement.clientWidth;
  canvas.height = canvas.parentElement.clientHeight;

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const numBars = 48;
  const barWidth = (canvas.width / numBars) * 0.7;
  const gap = (canvas.width - numBars * barWidth) / (numBars + 1);

  visPhase += isPlaying ? 0.08 : 0.01;

  for (let i = 0; i < numBars; i++) {
    let barHeight = 4;
    if (isPlaying) {
      const wave1 = Math.sin(visPhase + i * 0.22);
      const wave2 = Math.cos(visPhase * 1.4 - i * 0.15);
      const wave3 = Math.sin(visPhase * 0.5 + i * 0.35);
      const intensity = Math.abs(wave1 * 0.5 + wave2 * 0.3 + wave3 * 0.2);
      barHeight = 8 + intensity * (canvas.height * 0.7) * (audio.volume || 0.8);
    }

    const x = gap + i * (barWidth + gap);
    const y = canvas.height - barHeight;

    const gradient = ctx.createLinearGradient(0, y, 0, canvas.height);
    gradient.addColorStop(0, '#2787f5');
    gradient.addColorStop(0.5, '#6851ff');
    gradient.addColorStop(1, '#ff3366');

    ctx.fillStyle = gradient;
    ctx.beginPath();
    if (ctx.roundRect) {
      ctx.roundRect(x, y, barWidth, barHeight, [4, 4, 0, 0]);
    } else {
      ctx.rect(x, y, barWidth, barHeight);
    }
    ctx.fill();
  }
}

// --- 10-Band Real-Time Web Audio Equalizer (PC & Android via same-origin proxy) ---
let eqGains = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
let eqCompressor = null;
try {
  const savedEq = JSON.parse(safeStorage.get('vkplayer_eq_gains') || 'null');
  if (Array.isArray(savedEq) && savedEq.length === 10) {
    eqGains = savedEq.map(v => Math.max(-12, Math.min(12, parseFloat(v) || 0)));
  }
} catch (_) {}

function toEqPlayableSrc(src) {
  if (!src) return '';
  const s = String(src).trim();
  if (window.MexAndroid || document.body.classList.contains('android-app')) return s;
  if (!s.startsWith('http://') && !s.startsWith('https://')) return s;
  if (s.startsWith('http://127.0.0.1:') || s.startsWith('http://localhost:')) return s;
  if (s.includes('.m3u8')) return s;
  return `${LOCAL_API_BASE}/api/audio_proxy?url=${encodeURIComponent(s)}`;
}

function initAudioNodes() {
  if (window.MexAndroid || document.body.classList.contains('android-app')) {
    return;
  }
  if (audioSourceNode) {
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return;
  }
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx) {
      audioCtx = new AudioContextClass();
      applyAudioOutputDevice(appSettings && appSettings.audioOutputDevice);
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }

    audioSourceNode = audioCtx.createMediaElementSource(audio);
    eqFilters = EQ_FREQUENCIES.map((freq, i) => {
      const filter = audioCtx.createBiquadFilter();
      if (i === 0) {
        filter.type = 'lowshelf';
      } else if (i === EQ_FREQUENCIES.length - 1) {
        filter.type = 'highshelf';
      } else {
        filter.type = 'peaking';
        filter.Q.value = 1.4;
      }
      filter.frequency.value = freq;
      filter.gain.value = eqGains[i] || 0;
      return filter;
    });

    // Gentle limiter to prevent distortion when boosting bass/treble
    eqCompressor = audioCtx.createDynamicsCompressor();
    eqCompressor.threshold.value = -8;
    eqCompressor.knee.value = 18;
    eqCompressor.ratio.value = 4;
    eqCompressor.attack.value = 0.005;
    eqCompressor.release.value = 0.12;

    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 128;

    let lastNode = audioSourceNode;
    for (const f of eqFilters) {
      lastNode.connect(f);
      lastNode = f;
    }
    lastNode.connect(eqCompressor);
    eqCompressor.connect(analyserNode);
    analyserNode.connect(audioCtx.destination);
  } catch (err) {
    console.warn('AudioContext node setup notice:', err);
  }
}

function formatDbLabel(val) {
  const n = Math.round(parseFloat(val) || 0);
  return n > 0 ? `+${n}` : `${n}`;
}

function setupEqualizerUI() {
  const container = document.getElementById('eqSlidersRow');
  if (!container) return;
  container.innerHTML = '';

  EQ_FREQUENCIES.forEach((freq, idx) => {
    const band = document.createElement('div');
    band.className = 'eq-band';

    const label = freq >= 1000 ? `${freq / 1000}k` : `${freq}`;
    const curVal = eqGains[idx] || 0;
    band.innerHTML = `
      <span class="eq-db-val" id="eqDbVal${idx}">${formatDbLabel(curVal)}</span>
      <input type="range" min="-12" max="12" value="${curVal}" step="1" oninput="setEqBand(${idx}, this.value)">
      <span class="eq-freq">${label}</span>
    `;
    container.appendChild(band);
  });

  const savedPreset = safeStorage.get('vkplayer_eq_preset') || 'flat';
  document.querySelectorAll('.eq-preset-btn').forEach(b => {
    const oc = b.getAttribute('onclick') || '';
    b.classList.toggle('active', oc.includes(`'${savedPreset}'`));
  });
}

function syncAndroidNativeEq() {
  if (window.MexAndroid && window.MexAndroid.setNativeEq) {
    try {
      window.MexAndroid.setNativeEq(eqGains.join(','));
    } catch (_) {}
  }
}

function setEqBand(index, gain, fromPreset = false) {
  const val = Math.max(-12, Math.min(12, parseFloat(gain) || 0));
  eqGains[index] = val;
  const dbEl = document.getElementById(`eqDbVal${index}`);
  if (dbEl) dbEl.textContent = formatDbLabel(val);

  if (window.MexAndroid || document.body.classList.contains('android-app')) {
    if (!fromPreset) syncAndroidNativeEq();
  } else {
    initAudioNodes();
    if (eqFilters[index] && audioCtx) {
      eqFilters[index].gain.setTargetAtTime(val, audioCtx.currentTime, 0.015);
    }
  }
  if (!fromPreset) {
    safeStorage.set('vkplayer_eq_gains', JSON.stringify(eqGains));
    safeStorage.set('vkplayer_eq_preset', 'custom');
    document.querySelectorAll('.eq-preset-btn').forEach(b => b.classList.remove('active'));
  }
}

function applyEqPreset(preset, btn) {
  document.querySelectorAll('.eq-preset-btn').forEach(b => b.classList.remove('active'));
  const targetBtn = btn || (typeof event !== 'undefined' ? event.target : null);
  if (targetBtn) targetBtn.classList.add('active');

  const presets = {
    flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bass: [9, 8, 6, 3, 0, 0, 0, 1, 2, 3],
    rock: [5, 4, 2, 0, -1, 1, 3, 4, 5, 5],
    pop: [-1, 1, 3, 4, 3, 1, 0, 2, 4, 4],
    vocal: [-2, -2, 0, 2, 5, 6, 4, 2, 0, -1],
    electronic: [7, 6, 2, 0, -2, 2, 1, 4, 6, 7]
  };

  const values = presets[preset] || presets.flat;
  const sliders = document.querySelectorAll('#eqSlidersRow input[type=range]');
  values.forEach((val, idx) => {
    if (sliders[idx]) sliders[idx].value = val;
    setEqBand(idx, val, true);
  });
  syncAndroidNativeEq();
  safeStorage.set('vkplayer_eq_gains', JSON.stringify(eqGains));
  safeStorage.set('vkplayer_eq_preset', preset);
}

// --- Sleep Timer ---
function setSleepTimer(minutes, btn) {
  document.querySelectorAll('.sleep-options .sleep-btn').forEach(b => b.classList.remove('active'));
  const targetBtn = btn || (typeof event !== 'undefined' ? event.target : null);
  if (targetBtn) targetBtn.classList.add('active');

  clearInterval(sleepTimerInterval);

  if (minutes === 0) {
    sleepBadge.style.display = 'none';
    closeModal('sleepModal');
    return;
  }

  if (minutes === -1) {
    sleepBadge.textContent = "1T";
    sleepBadge.style.display = 'block';
    closeModal('sleepModal');
    return;
  }

  sleepTimeRemaining = minutes * 60;
  sleepBadge.style.display = 'block';
  updateSleepBadge();

  sleepTimerInterval = setInterval(() => {
    sleepTimeRemaining--;
    updateSleepBadge();

    // Fade out volume in the last 15 seconds
    if (sleepTimeRemaining <= 15 && sleepTimeRemaining > 0) {
      audio.volume = Math.max(0, audio.volume - 0.05);
    }

    if (sleepTimeRemaining <= 0) {
      clearInterval(sleepTimerInterval);
      audio.pause();
      isPlaying = false;
      updatePlayerUI();
      sleepBadge.style.display = 'none';
    }
  }, 1000);

  closeModal('sleepModal');
}

function updateSleepBadge() {
  const m = Math.ceil(sleepTimeRemaining / 60);
  sleepBadge.textContent = `${m}m`;
}

// --- Mini Player Toggle ---
function toggleMiniPlayer() {
  isMiniMode = !isMiniMode;
  document.body.classList.toggle('mini-mode', isMiniMode);
  ipcSend('toggle_mini_player', { mini: isMiniMode });
}

// --- UI Rendering Functions ---
function renderTrackList(tracks, targetElementId) {
  const container = document.getElementById(targetElementId);
  if (!container) return;
  container.innerHTML = '';

  if (!tracks || tracks.length === 0) {
    if (targetElementId === 'myMusicTrackList') {
      container.innerHTML = `
        <div style="text-align:center;padding:48px 24px;background:var(--bg-card);border:1px solid var(--border-color);border-radius:16px;margin-top:16px">
          <div style="width:68px;height:68px;border-radius:50%;background:rgba(39,135,245,0.15);display:inline-flex;align-items:center;justify-content:center;font-size:28px;color:var(--accent);margin-bottom:16px;box-shadow:0 0 20px rgba(39,135,245,0.2)">
            <i class="fa-solid fa-headphones"></i>
          </div>
          <h3 style="font-size:18px;margin-bottom:8px">Аудиозаписи пока не загружены</h3>
          <p style="font-size:13px;color:var(--text-secondary);max-width:520px;margin:0 auto 20px;line-height:1.5">
            Текущий токен подключен без доступа к аудиозаписям (VK блокирует обычные веб-токены для музыки).<br>
            Нажмите кнопку ниже, чтобы войти в 1 клик с музыкальными правами (сервис Маруся от VK), и ваши треки автоматически появятся здесь!
          </p>
          <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap">
            <button class="btn-primary" onclick="openModal('authModal')">
              <i class="fa-solid fa-key"></i> Подключить аудиозаписи (Маруся)
            </button>
            <button class="btn-ghost" onclick="syncVkMusic()">
              <i class="fa-solid fa-arrows-rotate"></i> Обновить медиатеку
            </button>
          </div>
        </div>
      `;
    } else {
      container.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted)">Список треков пуст</div>';
    }
    return;
  }

  const allowAddVk = targetElementId !== 'myMusicTrackList' && targetElementId !== 'localTrackList' && targetElementId !== 'cachedTrackList';
  const isAndroid = !!(window.MexAndroid || document.body.classList.contains('android-app'));
  const renderToken = (Number(container.dataset.renderToken || 0) + 1);
  container.dataset.renderToken = String(renderToken);

  const buildRow = (track, index) => {
    const isPlayingCurrent = isTrackMatchingCurrent(track);
    const row = document.createElement('div');
    row.className = `track-row ${isPlayingCurrent ? 'playing' : ''}`;
    row.dataset.trackId = track.id !== undefined && track.id !== null ? String(track.id) : '';
    row.dataset.trackTitle = track.title || '';
    row.dataset.trackArtist = track.artist || '';

    let rankClass = '';
    if (index === 0) rankClass = 'track-num-top1';
    else if (index === 1) rankClass = 'track-num-top2';
    else if (index === 2) rankClass = 'track-num-top3';

    const canAddToVk = allowAddVk && !track.isRadio && track.owner_id && track.id;
    const alreadyInMy = canAddToVk && isTrackInMyMusic(track);
    const coverPlayIcon = isPlayingCurrent && isPlaying ? 'fa-pause' : 'fa-play';
    const canCacheOffline = isAndroid && !track.isRadio && track.src && !String(track.id || '').startsWith('local-');
    const isCached = canCacheOffline && isTrackCached(track);
    const isFavNow = !!(track.liked || favoriteTracks.some(t => t.id === track.id || (t.title === track.title && t.artist === track.artist)));
    const favBtnTitle = (activeVkPlaylist && track.owner_id && track.id && !isTrackInMyMusic(track))
      ? 'Лайк и добавить в Мою музыку VK'
      : 'Нравится';

    row.innerHTML = `
      <div class="track-num ${rankClass}">${index + 1}</div>
      <div class="track-cover">
        <img src="${track.cover || ''}" alt="cover" loading="lazy" decoding="async" onerror="this.src=getFallbackCover('${escapeXml(track.title)}', '${escapeXml(track.artist)}')">
        <div class="track-cover-play" title="${isPlayingCurrent && isPlaying ? 'Пауза' : 'Воспроизвести'}">
          <i class="fa-solid ${coverPlayIcon}"></i>
        </div>
      </div>
      <div class="track-info">
        <div class="track-title">${escapeHtml(track.title)}${isCached ? ' <span class="offline-pill" title="Доступно без интернета"><i class="fa-solid fa-circle-check"></i></span>' : ''}</div>
        <div class="track-artist">${escapeHtml(track.artist)}</div>
      </div>
      <div class="track-album">${escapeHtml(track.album || 'Сингл')}</div>
      <div class="track-duration">${formatTime(track.duration)}</div>
      <div class="track-actions">
        ${canAddToVk ? `
          <button class="track-act-btn btn-add-vk ${alreadyInMy ? 'added' : ''}" title="${alreadyInMy ? 'Уже в Моей музыке VK' : 'Добавить к себе на страницу VK'}">
            <i class="fa-solid ${alreadyInMy ? 'fa-check' : 'fa-plus'}"></i>
          </button>` : ''}
        ${canCacheOffline ? `
          <button class="track-act-btn btn-cache ${isCached ? 'cached' : ''}" title="${isCached ? 'В кэше (доступно офлайн) — нажмите, чтобы удалить' : 'Сохранить в кэш (офлайн)'}">
            <i class="fa-solid ${isCached ? 'fa-circle-check' : 'fa-cloud-arrow-down'}"></i>
          </button>` : ''}
        <button class="track-act-btn btn-fav ${isFavNow ? 'liked' : ''}" title="${favBtnTitle}">
          <i class="${isFavNow ? 'fa-solid' : 'fa-regular'} fa-heart"></i>
        </button>
        ${(!track.isRadio && (track.src || (track.owner_id && track.id)) && !String(track.id || '').startsWith('local-')) ? `
          <button class="track-act-btn btn-dl" data-download-key="${getTrackCacheKey(track)}" title="Скачать MP3" aria-label="Скачать ${escapeHtml(track.artist)} — ${escapeHtml(track.title)} в MP3">
            <i class="fa-solid fa-download"></i>
          </button>` : ''}
      </div>
    `;

    const addVkBtn = row.querySelector('.btn-add-vk');
    if (addVkBtn) addVkBtn.addEventListener('click', (e) => addToVkPage(e, track, addVkBtn));

    const cacheBtn = row.querySelector('.btn-cache');
    if (cacheBtn) cacheBtn.addEventListener('click', (e) => toggleCacheTrack(e, track, cacheBtn));

    const favBtn = row.querySelector('.btn-fav');
    if (favBtn) favBtn.addEventListener('click', (e) => toggleFavorite(e, track, favBtn));

    const dlBtn = row.querySelector('.btn-dl');
    if (dlBtn) dlBtn.addEventListener('click', (e) => downloadTrack(e, track, dlBtn));

    row.addEventListener('click', (e) => {
      if (!e.target.closest('.track-act-btn')) {
        if (isTrackMatchingCurrent(track)) {
          togglePlay();
        } else {
          playTrack(track, tracks);
        }
      }
    });
    return row;
  };

  // Chunked progressive rendering: first 80 rows instantly, remaining on animation frames
  const INITIAL_CHUNK = 80;
  const BATCH_SIZE = 120;
  const firstEnd = Math.min(tracks.length, INITIAL_CHUNK);
  const firstFrag = document.createDocumentFragment();
  for (let i = 0; i < firstEnd; i++) {
    firstFrag.appendChild(buildRow(tracks[i], i));
  }
  container.appendChild(firstFrag);

  if (tracks.length > firstEnd) {
    let cursor = firstEnd;
    const pump = () => {
      if (container.dataset.renderToken !== String(renderToken)) return;
      const end = Math.min(tracks.length, cursor + BATCH_SIZE);
      const frag = document.createDocumentFragment();
      for (let i = cursor; i < end; i++) {
        frag.appendChild(buildRow(tracks[i], i));
      }
      container.appendChild(frag);
      cursor = end;
      if (cursor < tracks.length) requestAnimationFrame(pump);
    };
    requestAnimationFrame(pump);
  }
}

function isTrackMatchingCurrent(track) {
  if (!currentTrack || !track) return false;
  if (
    track.id !== undefined &&
    track.id !== null &&
    String(track.id) !== '' &&
    currentTrack.id !== undefined &&
    currentTrack.id !== null &&
    String(track.id) === String(currentTrack.id)
  ) {
    return true;
  }
  return track.title === currentTrack.title && track.artist === currentTrack.artist;
}

function updateActiveRows() {
  document.querySelectorAll('.track-row').forEach(row => {
    const id = row.dataset.trackId;
    const title = row.dataset.trackTitle ?? row.querySelector('.track-title')?.textContent ?? '';
    const artist = row.dataset.trackArtist ?? row.querySelector('.track-artist')?.textContent ?? '';
    const isCurrent = isTrackMatchingCurrent({ id, title, artist });

    row.classList.toggle('playing', isCurrent);
    const playOverlay = row.querySelector('.track-cover-play');
    const icon = row.querySelector('.track-cover-play i');
    if (icon) {
      icon.className = isCurrent && isPlaying ? 'fa-solid fa-pause' : 'fa-solid fa-play';
    }
    if (playOverlay) {
      playOverlay.title = isCurrent && isPlaying ? 'Пауза' : 'Воспроизвести';
    }
  });
}

function getStationIconClass(station) {
  if (!station) return 'fa-solid fa-radio';
  const idMap = {
    ep: 'fa-solid fa-bolt',
    record: 'fa-solid fa-record-vinyl',
    dfm: 'fa-solid fa-fire',
    newradio: 'fa-solid fa-star',
    rusradio: 'fa-solid fa-crown',
    nashe: 'fa-solid fa-guitar',
    montecarlo: 'fa-solid fa-martini-glass',
    energy: 'fa-solid fa-bolt-lightning',
    likefm: 'fa-solid fa-thumbs-up',
    hitfm: 'fa-solid fa-trophy',
    rec_phonk: 'fa-solid fa-car-side',
    rec_bighits: 'fa-solid fa-chart-line',
    rec_sd90: 'fa-solid fa-compact-disc',
    rec_club: 'fa-solid fa-headphones',
    rec_chill: 'fa-solid fa-couch',
    rec_gold: 'fa-solid fa-award',
    rec_80: 'fa-solid fa-tape',
    rec_rock: 'fa-solid fa-guitar',
    rec_trap: 'fa-solid fa-skull',
    rec_dubstep: 'fa-solid fa-wave-square',
    rec_hardstyle: 'fa-solid fa-hammer',
    rec_lofi: 'fa-solid fa-mug-hot',
    rec_ambient: 'fa-solid fa-cloud-moon',
    rec_synth: 'fa-solid fa-moon'
  };
  if (idMap[station.id]) return idMap[station.id];
  const genreMap = {
    top: 'fa-solid fa-fire-flame-curved',
    club: 'fa-solid fa-bolt',
    bass: 'fa-solid fa-car',
    rock: 'fa-solid fa-guitar',
    chill: 'fa-solid fa-couch',
    retro: 'fa-solid fa-compact-disc'
  };
  return genreMap[station.genre] || 'fa-solid fa-radio';
}

// --- Favorite Radio Stations ---
let favoriteRadioIds = [];
try {
  const savedFavRadio = JSON.parse(safeStorage.get('vk_fav_radio') || '[]');
  if (Array.isArray(savedFavRadio)) favoriteRadioIds = savedFavRadio.map(String);
} catch (_) {}

function resolveRadioStation(trackOrStation) {
  if (!trackOrStation) return null;
  if (trackOrStation.stationId) {
    const bySid = radioStations.find(s => s.id === trackOrStation.stationId);
    if (bySid) return bySid;
  }
  const cleanId = String(trackOrStation.id || '').replace(/^radio-/, '');
  if (cleanId) {
    const byId = radioStations.find(s => s.id === cleanId);
    if (byId) return byId;
  }
  if (trackOrStation.title) {
    const byTitle = radioStations.find(s => s.title === trackOrStation.title);
    if (byTitle) return byTitle;
  }
  return null;
}

function isRadioFavorite(trackOrStation) {
  const st = resolveRadioStation(trackOrStation);
  return !!(st && favoriteRadioIds.includes(st.id));
}

function saveFavoriteRadios() {
  safeStorage.set('vk_fav_radio', JSON.stringify(favoriteRadioIds));
  updateFavRadioBadges();
}

function updateFavRadioBadges() {
  const count = favoriteRadioIds.filter(id => radioStations.some(s => s.id === id)).length;
  const navBadge = document.getElementById('favRadioCount');
  if (navBadge) navBadge.textContent = String(count);
  const filterCnt = document.getElementById('radioFavFilterCount');
  if (filterCnt) filterCnt.textContent = String(count);
}

function toggleFavoriteRadio(stationId, e = null) {
  if (e) e.stopPropagation();
  const st = radioStations.find(s => s.id === stationId);
  if (!st) return;
  const idx = favoriteRadioIds.indexOf(st.id);
  let added = false;
  if (idx >= 0) {
    favoriteRadioIds.splice(idx, 1);
  } else {
    favoriteRadioIds.unshift(st.id);
    added = true;
  }
  saveFavoriteRadios();
  renderGenreGrid();
  renderRadioGrid(currentRadioFilter);
  renderFavRadioGrid();
  updatePlayerUI();
  showToast(
    added ? `«${st.title}» добавлено в Любимое радио` : `«${st.title}» удалено из Любимого радио`,
    added ? 'fa-solid fa-heart' : 'fa-regular fa-heart'
  );
}

function buildRadioCardElement(station, isHome) {
  const isStationPlaying = currentTrack && (currentTrack.src === station.src || currentTrack.title === station.title) && isPlaying;
  const isLiked = favoriteRadioIds.includes(station.id);
  const liveSubtitle = liveRadioTracks[station.id];
  const card = document.createElement('div');
  card.className = `card-item ${isStationPlaying ? 'playing' : ''}`;
  card.dataset.stationId = station.id;

  card.innerHTML = `
    <div class="card-art">
      <img src="${station.cover}" alt="${escapeHtml(station.title)}" loading="lazy" decoding="async" onerror="this.onerror=null;this.src=getRadioSvgFallback('${station.id}')">
      <button class="card-fav-btn ${isLiked ? 'liked' : ''}" title="${isLiked ? 'Убрать из Любимого радио' : 'Добавить в Любимое радио'}" onclick="toggleFavoriteRadio('${station.id}', event)">
        <i class="${isLiked ? 'fa-solid' : 'fa-regular'} fa-heart"></i>
      </button>
      ${stationBadgeHtml(station, isStationPlaying, isHome)}
      ${isStationPlaying ? `
        <div class="card-eq-bars">
          <div class="card-eq-bar"></div>
          <div class="card-eq-bar"></div>
          <div class="card-eq-bar"></div>
          <div class="card-eq-bar"></div>
        </div>` : ''}
      <div class="card-play-btn">
        <i class="${isStationPlaying ? 'fa-solid fa-pause' : 'fa-solid fa-play'}"></i>
      </div>
    </div>
    <div class="card-title">${station.title}</div>
    <div class="card-subtitle">${escapeHtml(liveSubtitle ? `Сейчас играет: ${liveSubtitle}` : station.subtitle)}</div>
  `;
  card.onclick = (e) => {
    if (e.target.closest('.card-fav-btn') || e.target.closest('.card-badge.quality')) return;
    playStation(station);
  };
  return card;
}

function renderFavRadioGrid() {
  const container = document.getElementById('favRadioGrid');
  if (!container) return;
  container.innerHTML = '';
  const favStations = favoriteRadioIds
    .map(id => radioStations.find(s => s.id === id))
    .filter(Boolean);

  if (favStations.length === 0) {
    container.innerHTML = `
      <div style="grid-column:1 / -1;text-align:center;padding:48px 20px;background:var(--bg-card);border:1px dashed var(--border-color);border-radius:18px">
        <div style="font-size:38px;color:#ff4d6d;margin-bottom:12px"><i class="fa-regular fa-heart"></i></div>
        <h3 style="font-size:17px;margin-bottom:8px;color:var(--text-primary)">Список любимого радио пуст</h3>
        <p style="font-size:13px;color:var(--text-secondary);max-width:440px;margin:0 auto 18px;line-height:1.5">
          Нажмите на сердечко на карточке любой радиостанции в разделе «Радио» или в нижнем плеере, и она сразу появится здесь.
        </p>
        <button class="btn-primary" onclick="switchTab('radio')">
          <i class="fa-solid fa-radio"></i> Перейти к радиостанциям
        </button>
      </div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  favStations.forEach(station => frag.appendChild(buildRadioCardElement(station, false)));
  container.appendChild(frag);
}

function renderGenreGrid() {
  const container = document.getElementById('genreGrid');
  if (!container) return;
  container.innerHTML = '';
  // Featured top stations for Home Screen
  const featuredIds = ['tvoefm', 'ep', 'record', 'dfm', 'newradio', 'rusradio', 'nashe', 'rec_phonk', 'rec_bighits', 'montecarlo'];
  const featured = radioStations.filter(s => featuredIds.includes(s.id));

  const frag = document.createDocumentFragment();
  featured.forEach(station => frag.appendChild(buildRadioCardElement(station, true)));
  container.appendChild(frag);
}

function filterRadio(genre, btn) {
  currentRadioFilter = genre;
  document.querySelectorAll('.radio-filter-btn').forEach(b => b.classList.remove('active'));
  const activeBtn = btn || document.querySelector(`.radio-filter-btn[data-genre="${genre}"]`);
  if (activeBtn) activeBtn.classList.add('active');

  const favCount = favoriteRadioIds.filter(id => radioStations.some(s => s.id === id)).length;
  const titles = {
    all: `<span class="section-icon-badge" style="color:var(--accent);background:rgba(39,135,245,0.14)"><i class="fa-solid fa-radio"></i></span> Все радиостанции (${radioStations.length})`,
    fav: `<span class="section-icon-badge" style="color:#ff4d6d;background:rgba(255,77,109,0.16)"><i class="fa-solid fa-heart"></i></span> Любимое радио (${favCount})`,
    top: `<span class="section-icon-badge" style="color:#f59e0b;background:rgba(245,158,11,0.14)"><i class="fa-solid fa-fire"></i></span> Топовые FM радиостанции (${radioStations.filter(s => s.genre === 'top').length})`,
    club: `<span class="section-icon-badge" style="color:#38bdf8;background:rgba(56,189,248,0.14)"><i class="fa-solid fa-bolt"></i></span> Клуб & EDM потоки (${radioStations.filter(s => s.genre === 'club').length})`,
    bass: `<span class="section-icon-badge" style="color:#ef4444;background:rgba(239,68,68,0.14)"><i class="fa-solid fa-car"></i></span> Phonk, Trap & D&B (${radioStations.filter(s => s.genre === 'bass').length})`,
    rock: `<span class="section-icon-badge" style="color:#f97316;background:rgba(249,115,22,0.14)"><i class="fa-solid fa-guitar"></i></span> Рок & Альтернатива (${radioStations.filter(s => s.genre === 'rock').length})`,
    chill: `<span class="section-icon-badge" style="color:#10b981;background:rgba(16,185,129,0.14)"><i class="fa-solid fa-couch"></i></span> Chill, Lounge & Lo-Fi (${radioStations.filter(s => s.genre === 'chill').length})`,
    retro: `<span class="section-icon-badge" style="color:#a855f7;background:rgba(168,85,247,0.14)"><i class="fa-solid fa-compact-disc"></i></span> Ретро & Дискотека 90-х (${radioStations.filter(s => s.genre === 'retro').length})`
  };
  const titleEl = document.getElementById('radioSectionTitle');
  if (titleEl && titles[genre]) {
    titleEl.innerHTML = titles[genre];
  }
  renderRadioGrid(genre);
}

function renderRadioGrid(genre = 'all') {
  const container = document.getElementById('radioGrid');
  if (!container) {
    ipcSend('log', { log: 'renderRadioGrid: #radioGrid element not found in DOM!' });
    return;
  }
  container.innerHTML = '';

  const list = (genre === 'all')
    ? radioStations
    : (genre === 'fav')
      ? favoriteRadioIds.map(id => radioStations.find(s => s.id === id)).filter(Boolean)
      : radioStations.filter(s => s.genre === genre);

  if (genre === 'fav' && list.length === 0) {
    container.innerHTML = '<div style="grid-column:1 / -1;text-align:center;padding:36px;color:var(--text-muted)">Нажмите ❤️ на любой радиостанции, чтобы добавить её в Любимое радио</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  list.forEach(station => frag.appendChild(buildRadioCardElement(station, false)));
  container.appendChild(frag);
}

function stopActiveRadioPoller() {
  if (activeRadioPollerTimer) {
    clearInterval(activeRadioPollerTimer);
    activeRadioPollerTimer = null;
  }
  radioMetadataRequestId++;
}

function startTvoeFmMetadataPoller(track) {
  const requestId = radioMetadataRequestId;
  const refresh = async () => {
    try {
      const response = await fetch(`${LOCAL_API_BASE}/api/radio_metadata`, { cache: 'no-store' });
      if (!response.ok) return;
      const data = await response.json();
      if (requestId !== radioMetadataRequestId || currentTrack !== track || !data.ok) return;
      const title = String(data.title || '').trim();
      const artist = String(data.artist || '').trim();
      if (!title) return;
      const subtitle = artist ? `${artist} — ${title}` : title;
      if (track.album === subtitle && (!data.cover || track.cover === data.cover)) return;
      track.radioArtist = artist;
      track.radioSongTitle = title;
      track.album = subtitle;
      if (typeof data.cover === 'string' && /^https?:\/\//i.test(data.cover)) {
        track.cover = data.cover;
      }
      liveRadioTracks.tvoefm = subtitle;
      document.querySelectorAll('.card-item[data-station-id="tvoefm"] .card-subtitle').forEach(el => {
        el.textContent = `Сейчас играет: ${subtitle}`;
      });
      updatePlayerUI();
      syncTrackState(isPlaying, true);
    } catch (_) {}
  };
  refresh();
  activeRadioPollerTimer = setInterval(refresh, 20000);
}

// Navigation Tabs
let lastActiveTab = 'home';
function switchTab(tabId) {
  lastActiveTab = tabId;
  ipcSend('log', { log: 'switchTab called: ' + tabId });
  document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
  const activeNavItem = document.getElementById(`tab-${tabId}`);
  if (activeNavItem) activeNavItem.classList.add('active');

  document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active'));
  const activeSection = document.getElementById(`view-${tabId}`);
  if (activeSection) activeSection.classList.add('active');

  if (tabId === 'favradio') {
    renderFavRadioGrid();
  }
  if (tabId !== 'obs') {
    clearTimeout(obsPreviewState.timer);
    const prevIframe = document.getElementById('obsPreviewIframe');
    if (prevIframe && prevIframe.getAttribute('src') !== 'about:blank') {
      prevIframe.removeAttribute('srcdoc');
      prevIframe.src = 'about:blank';
    }
  }

  if (tabId === 'radio') {
    const activeBtn = document.querySelector(`.radio-filter-btn[data-genre="${currentRadioFilter}"]`) || document.querySelector('.radio-filter-btn[data-genre="all"]');
    filterRadio(currentRadioFilter, activeBtn);
  } else if (tabId === 'charts') {
    loadVkCharts(currentChartKind);
  } else if (tabId === 'home') {
    renderGenreGrid();
    loadVkCharts(currentChartKind);
  } else if (tabId === 'mymusic') {
    renderTrackList(myMusicTracks, 'myMusicTrackList');
  } else if (tabId === 'local') {
    renderTrackList(localTracks, 'localTrackList');
  } else if (tabId === 'obs') {
    syncTrackState(null, true);
    updateObsWidgetUrl();
  }
}

// Deprecated switchMode
function switchMode(mode) {}

// --- OBS Stream Widget Controls & Studio Playground ---
let currentObsStyle = 'vinyl';
let currentObsAccent = 'blue';
let currentObsScale = '100';
let currentObsBg = 'studio';

const OBS_STYLE_DIMENSIONS = {
  vinyl: { width: 500, height: 140 },
  pill: { width: 470, height: 90 },
  neon: { width: 500, height: 140 },
  glass: { width: 500, height: 140 },
  cassette: { width: 490, height: 148 },
  arcade: { width: 490, height: 142 },
  spectrum: { width: 530, height: 158 },
  spotify: { width: 490, height: 132 },
  apple: { width: 500, height: 140 },
  ticker: { width: 510, height: 64 },
};

function setObsStyle(style, el) {
  currentObsStyle = style;
  document.querySelectorAll('.obs-style-card').forEach(c => c.classList.remove('active'));
  if (el) el.classList.add('active');
  updateObsWidgetUrl();
}

function setObsAccent(accent, el) {
  currentObsAccent = accent;
  document.querySelectorAll('.obs-palette-dot').forEach(d => d.classList.remove('active'));
  if (el) el.classList.add('active');
  updateObsWidgetUrl();
}

function setObsScale(scale, el) {
  currentObsScale = scale;
  document.querySelectorAll('.obs-scale-btn').forEach(b => b.classList.remove('active'));
  if (el) el.classList.add('active');
  updateObsWidgetUrl();
}

function setObsPreviewBg(bg, el) {
  currentObsBg = bg;
  document.querySelectorAll('.obs-bg-btn').forEach(b => b.classList.remove('active'));
  if (el) el.classList.add('active');

  const stage = document.getElementById('obsPreviewStage');
  if (stage) {
    stage.className = `obs-preview-stage bg-${bg}`;
  }
}

function updateObsWidgetUrl() {
  const hidePausedEl = document.getElementById('obsHidePaused');
  const showProgressEl = document.getElementById('obsShowProgress');
  const showEqEl = document.getElementById('obsShowEq');

  const hidePaused = hidePausedEl && hidePausedEl.checked ? '1' : '0';
  const showProgress = showProgressEl && !showProgressEl.checked ? '0' : '1';
  const showEq = showEqEl && !showEqEl.checked ? '0' : '1';

  const query = `style=${currentObsStyle}&accent=${currentObsAccent}&scale=${currentObsScale}` +
    (hidePaused === '1' ? '&hide_paused=1' : '') +
    (showProgress === '0' ? '&progress=0' : '') +
    (showEq === '0' ? '&eq=0' : '');

  const url = `${LOCAL_API_BASE}/widget?${query}`;
  const previewUrl = `${LOCAL_API_BASE}/widget?${query}`;

  const input = document.getElementById('obsUrlInput');
  if (input) input.value = url;

  // Update iframe size and dimension badges
  const dims = OBS_STYLE_DIMENSIONS[currentObsStyle] || { width: 500, height: 140 };
  const scaleMult = (parseInt(currentObsScale, 10) || 100) / 100;
  const scaledW = Math.round(dims.width * scaleMult);
  const scaledH = Math.round(dims.height * scaleMult);

  const dimBadge = document.getElementById('obsDimBadge');
  if (dimBadge) {
    dimBadge.textContent = `Размер источника в OBS: ${scaledW} × ${scaledH} px`;
  }

  const guideDims = document.getElementById('obsGuideDimensions');
  if (guideDims) {
    guideDims.textContent = `Ширина: ${scaledW} px, Высота: ${scaledH} px`;
  }

  const iframe = document.getElementById('obsPreviewIframe');
  if (iframe) {
    iframe.style.width = `${scaledW}px`;
    iframe.style.height = `${scaledH}px`;
    iframe.style.maxWidth = 'none';
    iframe.style.flexShrink = '0';
    loadObsPreview(previewUrl, query);
  }
}

// --- Reliable OBS preview loading (handshake + retries + inline fallback) ---
const obsPreviewState = { ready: false, attempt: 0, timer: null, token: 0, previewUrl: '', query: '' };

window.addEventListener('message', (e) => {
  const d = e && e.data;
  if (d && d.type === 'mex-widget-ready') {
    obsPreviewState.ready = true;
    clearTimeout(obsPreviewState.timer);
    setObsPreviewStatus('');
  }
});

function setObsPreviewStatus(html) {
  const stage = document.getElementById('obsPreviewStage');
  if (!stage) return;
  let el = document.getElementById('obsPreviewStatus');
  if (!html) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'obsPreviewStatus';
    el.className = 'obs-preview-status';
    stage.appendChild(el);
  }
  el.innerHTML = html;
}

function loadObsPreview(previewUrl, query) {
  const st = obsPreviewState;
  clearTimeout(st.timer);
  st.ready = false;
  st.attempt = 0;
  st.previewUrl = previewUrl;
  st.query = query;
  st.token++;
  tryObsPreview(st.token);
}

function tryObsPreview(token) {
  const st = obsPreviewState;
  const iframe = document.getElementById('obsPreviewIframe');
  if (!iframe || token !== st.token) return;
  st.attempt++;
  if (st.attempt <= 3) {
    iframe.removeAttribute('srcdoc');
    iframe.src = st.attempt === 1 ? st.previewUrl : `${st.previewUrl}&_=${Date.now()}`;
  } else {
    loadObsPreviewInline(token);
  }
  if (st.attempt > 1) setObsPreviewStatus('<i class="fa-solid fa-circle-notch fa-spin"></i> Подключение к виджету…');
  st.timer = setTimeout(() => {
    if (token !== st.token || st.ready) return;
    if (st.attempt >= 6) {
      reportObsPreviewFailure();
    } else {
      tryObsPreview(token);
    }
  }, st.attempt === 1 ? 2500 : 2000);
}

function loadObsPreviewInline(token) {
  const st = obsPreviewState;
  const iframe = document.getElementById('obsPreviewIframe');
  if (!iframe) return;
  fetch(st.previewUrl, { cache: 'no-store' })
    .then(r => r.text())
    .then(html => {
      if (token !== st.token) return;
      const patched = html
        .replace('window.location.search', JSON.stringify('?' + st.query))
        .replace('<head>', `<head><base href="${LOCAL_API_BASE}/">`);
      iframe.removeAttribute('src');
      iframe.srcdoc = patched;
    })
    .catch(err => ipcSend('log', { log: `OBS preview inline fetch failed: ${err && err.message}` }));
}

function reportObsPreviewFailure() {
  fetch(`${LOCAL_API_BASE}/api/health`, { cache: 'no-store' })
    .then(r => (r.ok ? 'ok' : 'bad'))
    .catch(() => 'down')
    .then(state => {
      ipcSend('log', { log: `OBS preview failed after retries, health=${state}, url=${obsPreviewState.previewUrl}` });
      const msg = state === 'down'
        ? 'Сервер виджетов (порт 37456) не отвечает. Перезапустите Mex Player.'
        : 'Не удалось отобразить предпросмотр. Скопируйте ссылку и откройте её в OBS или браузере.';
      setObsPreviewStatus(`<i class="fa-solid fa-triangle-exclamation"></i> ${msg} <button class="obs-preview-retry" onclick="updateObsWidgetUrl()">Повторить</button>`);
    });
}

function copyObsUrl() {
  const input = document.getElementById('obsUrlInput');
  if (!input) return;
  input.select();
  const markCopied = () => {
    showToast('Ссылка на виджет скопирована в буфер!', 'fa-solid fa-check');
    const btn = document.getElementById('btnCopyObsUrl');
    if (btn) {
      btn.innerHTML = '<i class="fa-solid fa-check"></i> Скопировано!';
      setTimeout(() => { btn.innerHTML = '<i class="fa-solid fa-copy"></i> Скопировать'; }, 2000);
    }
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(input.value).then(markCopied).catch(() => {
      document.execCommand('copy');
      markCopied();
    });
  } else {
    document.execCommand('copy');
    markCopied();
  }
}

// --- VK Charts, VK Search & Add to VK Page ---
let vkChartCache = {};
let vkChartTracks = [];
let currentChartKind = 'top100';
let vkSearchTracks = [];
let vkSearchTimer = null;
let vkSearchSeq = 0;

function mapVkApiTrack(t, idx) {
  const title = t.title || 'Трек';
  const artist = t.artist || 'Исполнитель';
  const albumTitle = typeof t.album === 'string'
    ? t.album
    : ((t.album && t.album.title) ? t.album.title : 'VK Музыка');
  const rawCover = t.cover || (t.album && t.album.thumb && (t.album.thumb.photo_300 || t.album.thumb.photo_68)) || '';
  return {
    id: t.id || `vk-${idx}`,
    owner_id: t.owner_id || null,
    title,
    artist,
    album: albumTitle,
    duration: t.duration || 180,
    cover: rawCover || getFallbackCover(title, artist),
    src: t.url || t.src || '',
    liked: favoriteTracks.some(f => f.id === t.id || (f.title === title && f.artist === artist))
  };
}

function isTrackInMyMusic(track) {
  if (!track) return false;
  const tTitle = (track.title || '').trim().toLowerCase();
  const tArtist = (track.artist || '').trim().toLowerCase();
  return myMusicTracks.some(m =>
    (track.id && m.id === track.id) ||
    (tTitle && m.title && m.title.trim().toLowerCase() === tTitle &&
     (m.artist || '').trim().toLowerCase() === tArtist)
  );
}

function switchChartKind(kind, btn) {
  currentChartKind = kind;
  document.querySelectorAll('.chart-filter-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.chart === kind);
  });
  const chartTitles = {
    top100: 'Чарт VK Музыки • Россия Топ-100',
    sng: 'Чарт VK Музыки • СНГ Топ-100',
    new: 'Чарт VK Музыки • Новинки VK',
    popular: 'Чарт VK Музыки • Популярное'
  };
  const titleEl = document.getElementById('vkChartSectionTitle');
  if (titleEl) {
    titleEl.innerHTML = `<span class="section-icon-badge" style="color:#f59e0b;background:rgba(245,158,11,0.14)"><i class="fa-solid fa-trophy"></i></span> ${chartTitles[kind] || chartTitles.top100}`;
  }
  loadVkCharts(kind);
}

function playVkChart() {
  if (vkChartTracks.length > 0) {
    playTrack(vkChartTracks[0], vkChartTracks);
  } else {
    showToast('Чарт ещё загружается или требуется вход в VK', 'fa-solid fa-circle-info');
  }
}

async function loadVkCharts(kind = currentChartKind, forceRefresh = false, retryCount = 0) {
  const homeList = document.getElementById('homeChartTrackList');
  const fullList = document.getElementById('vkChartsTrackList');
  const countBadge = document.getElementById('chartsCount');

  if (!forceRefresh && Array.isArray(vkChartCache[kind]) && vkChartCache[kind].length > 0) {
    vkChartTracks = vkChartCache[kind];
    if (countBadge) countBadge.textContent = vkChartTracks.length;
    if (homeList) renderTrackList(vkChartTracks.slice(0, 20), 'homeChartTrackList');
    if (fullList) renderTrackList(vkChartTracks, 'vkChartsTrackList');
    return;
  }

  const loadingHtml = '<div class="chart-loading-box"><i class="fa-solid fa-spinner fa-spin" style="color:var(--accent)"></i> Загружаем актуальный чарт VK Музыки...</div>';
  if (homeList && !homeList.children.length) homeList.innerHTML = loadingHtml;
  if (fullList && !fullList.children.length) fullList.innerHTML = loadingHtml;

  try {
    const res = await fetch(`${LOCAL_API_BASE}/api/vk_charts?kind=${encodeURIComponent(kind)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data && data.ok && Array.isArray(data.tracks) && data.tracks.length > 0) {
      const mapped = data.tracks.map(mapVkApiTrack);
      vkChartCache[kind] = mapped;
      vkChartTracks = mapped;
      if (countBadge) countBadge.textContent = mapped.length;
      if (homeList) renderTrackList(mapped.slice(0, 20), 'homeChartTrackList');
      if (fullList) renderTrackList(mapped, 'vkChartsTrackList');
      return;
    }

    if (data && data.error === 'network' && retryCount < 1) {
      await new Promise(r => setTimeout(r, 400));
      return loadVkCharts(kind, forceRefresh, retryCount + 1);
    }

    const authHtml = `
      <div style="text-align:center;padding:32px 20px;background:var(--bg-card);border:1px solid var(--border-color);border-radius:14px">
        <p style="font-size:13.5px;color:var(--text-secondary);margin-bottom:14px">
          Подключите аккаунт VK (с правами на аудиозаписи), чтобы загрузить актуальные Топ-100 чарты и поиск музыки ВКонтакте.
        </p>
        <button class="btn-primary" onclick="openModal('authModal')">
          <i class="fa-brands fa-vk"></i> Войти через VK ID
        </button>
      </div>`;
    if (homeList) homeList.innerHTML = authHtml;
    if (fullList) fullList.innerHTML = authHtml;
  } catch (err) {
    if (retryCount < 1) {
      await new Promise(r => setTimeout(r, 400));
      return loadVkCharts(kind, forceRefresh, retryCount + 1);
    }
    const errHtml = `
      <div class="chart-loading-box" style="flex-direction:column;gap:10px">
        <span>Не удалось подключиться к серверам VK. Проверьте соединение и повторите.</span>
        <button class="btn-ghost" onclick="loadVkCharts('${kind}', true)"><i class="fa-solid fa-arrows-rotate"></i> Повторить</button>
      </div>`;
    if (homeList) homeList.innerHTML = errHtml;
    if (fullList) fullList.innerHTML = errHtml;
  }
}

async function addToVkPage(e, track, btnEl) {
  if (e) e.stopPropagation();
  if (!track || !track.id || !track.owner_id) {
    showToast('Этот трек нельзя добавить на страницу VK', 'fa-solid fa-triangle-exclamation');
    return;
  }
  if (isTrackInMyMusic(track)) {
    showToast(`«${track.title}» уже есть у вас на странице VK`, 'fa-solid fa-check');
    return;
  }

  const origHtml = btnEl ? btnEl.innerHTML : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
  }

  try {
    const res = await fetch(`${LOCAL_API_BASE}/api/vk_add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        audio_id: track.id,
        owner_id: track.owner_id,
        track: {
          id: track.id,
          owner_id: track.owner_id,
          title: track.title,
          artist: track.artist,
          duration: track.duration,
          url: track.src,
          album: { title: track.album || 'VK Музыка', thumb: track.cover ? { photo_300: track.cover } : undefined }
        }
      })
    });
    const data = await res.json();
    if (data && data.ok) {
      const addedTrack = {
        ...track,
        id: data.new_id || track.id,
        owner_id: (currentSession && currentSession.user_id) ? currentSession.user_id : track.owner_id,
        liked: true
      };
      myMusicTracks.unshift(addedTrack);
      saveMyMusic();

      if (btnEl) {
        btnEl.disabled = false;
        btnEl.classList.add('added');
        btnEl.title = 'Уже в Моей музыке VK';
        btnEl.innerHTML = '<i class="fa-solid fa-check"></i>';
      }
      updatePlayerUI();
      showToast(`✓ «${track.artist} — ${track.title}» добавлен на вашу страницу VK!`, 'fa-solid fa-circle-check', true);
    } else {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.innerHTML = origHtml;
      }
      if (data && data.error === 'auth_required') {
        showToast('Авторизуйтесь в VK ID с доступом к аудиозаписям', 'fa-solid fa-key');
        openModal('authModal');
      } else {
        showToast(`Не удалось добавить трек в VK (${(data && data.error) || 'ошибка'})`, 'fa-solid fa-triangle-exclamation');
      }
    }
  } catch (err) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerHTML = origHtml;
    }
    showToast('Ошибка сети при добавлении трека в VK', 'fa-solid fa-triangle-exclamation');
  }
}

function addCurrentToVkPage() {
  if (!currentTrack) return;
  const btn = document.getElementById('btnAddCurrentVk');
  addToVkPage(null, currentTrack, btn);
}

async function runVkSearch(query, retryCount = 0) {
  const seq = retryCount === 0 ? ++vkSearchSeq : vkSearchSeq;
  const vkList = document.getElementById('vkSearchTrackList');
  const vkCount = document.getElementById('vkSearchCount');
  if (!vkList) return;

  if (retryCount === 0) {
    vkList.innerHTML = '<div class="chart-loading-box"><i class="fa-solid fa-spinner fa-spin" style="color:var(--accent)"></i> Ищем музыку в ВКонтакте...</div>';
    if (vkCount) vkCount.textContent = '';
  }

  try {
    const res = await fetch(`${LOCAL_API_BASE}/api/vk_search?q=${encodeURIComponent(query)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (seq !== vkSearchSeq) return; // stale response

    if (data && data.ok && Array.isArray(data.tracks)) {
      vkSearchTracks = data.tracks.map(mapVkApiTrack);
      if (vkCount) vkCount.textContent = `(${vkSearchTracks.length})`;
      if (vkSearchTracks.length > 0) {
        renderTrackList(vkSearchTracks, 'vkSearchTrackList');
      } else {
        vkList.innerHTML = '<div style="text-align:center;padding:28px;color:var(--text-muted)">По вашему запросу в VK ничего не найдено</div>';
      }
    } else if (data && data.error === 'auth_required') {
      vkList.innerHTML = `
        <div style="text-align:center;padding:24px;background:var(--bg-card);border:1px solid var(--border-color);border-radius:14px">
          <p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px">Войдите через VK ID, чтобы искать любые треки в базе ВКонтакте и добавлять их к себе.</p>
          <button class="btn-primary" onclick="openModal('authModal')"><i class="fa-brands fa-vk"></i> Войти в VK</button>
        </div>`;
    } else if (data && data.error === 'network' && retryCount < 1) {
      await new Promise(r => setTimeout(r, 350));
      if (seq === vkSearchSeq) return runVkSearch(query, retryCount + 1);
    } else {
      const safeQuery = escapeXml(query);
      vkList.innerHTML = `
        <div style="text-align:center;padding:24px;color:var(--text-muted)">
          <p style="margin-bottom:10px">Не удалось выполнить поиск в VK${data && data.error ? ` (${escapeHtml(data.error)})` : ''}</p>
          <button class="btn-ghost" onclick="runVkSearch('${safeQuery}')"><i class="fa-solid fa-arrows-rotate"></i> Повторить</button>
        </div>`;
    }
  } catch (err) {
    if (seq !== vkSearchSeq) return;
    if (retryCount < 1) {
      await new Promise(r => setTimeout(r, 350));
      if (seq === vkSearchSeq) return runVkSearch(query, retryCount + 1);
    }
    const safeQuery = escapeXml(query);
    vkList.innerHTML = `
      <div style="text-align:center;padding:24px;color:var(--text-muted)">
        <p style="margin-bottom:10px">Ошибка соединения при поиске в VK</p>
        <button class="btn-ghost" onclick="runVkSearch('${safeQuery}')"><i class="fa-solid fa-arrows-rotate"></i> Повторить</button>
      </div>`;
  }
}

// Search
function handleSearch(query, immediate = false) {
  const clearBtn = document.getElementById('searchClear');
  if (clearBtn) clearBtn.style.display = query ? 'block' : 'none';

  if (!query.trim()) {
    clearTimeout(vkSearchTimer);
    vkSearchSeq++;
    document.getElementById('view-search').classList.remove('active');
    switchTab(lastActiveTab || 'home');
    return;
  }

  document.querySelectorAll('.view-section').forEach(el => el.classList.remove('active'));
  document.getElementById('view-search').classList.add('active');

  const q = query.trim().toLowerCase();
  const radioAsTracks = radioStations.map(s => ({
    id: `radio-${s.id}`,
    stationId: s.id,
    stationTitle: s.title,
    title: s.title,
    artist: `📻 ${s.subtitle}`,
    album: "Прямой эфир",
    cover: s.cover,
    duration: 0,
    src: s.src,
    isRadio: true
  }));
  const allLocal = [...vkChartTracks, ...myMusicTracks, ...localTracks, ...radioAsTracks];
  const seen = new Set();
  const results = allLocal.filter(t => {
    const key = `${t.id || ''}|${(t.title || '').toLowerCase()}|${(t.artist || '').toLowerCase()}`;
    if (seen.has(key)) return false;
    const matched = (t.title && t.title.toLowerCase().includes(q)) || (t.artist && t.artist.toLowerCase().includes(q));
    if (matched) seen.add(key);
    return matched;
  });

  document.getElementById('searchHeader').textContent = `Результаты поиска для «${query.trim()}»`;
  renderTrackList(results, 'searchTrackList');

  clearTimeout(vkSearchTimer);
  if (query.trim().length >= 2) {
    if (immediate) {
      runVkSearch(query.trim());
    } else {
      const vkList = document.getElementById('vkSearchTrackList');
      if (vkList) {
        vkList.innerHTML = '<div class="chart-loading-box"><i class="fa-solid fa-spinner fa-spin" style="color:var(--accent)"></i> Ищем музыку в ВКонтакте...</div>';
      }
      vkSearchTimer = setTimeout(() => runVkSearch(query.trim()), 380);
    }
  }
}

function clearSearch() {
  const input = document.getElementById('searchInput');
  input.value = '';
  handleSearch('');
}

// Favorites & Library management
function toggleFavorite(e, track, btnEl = null) {
  if (e) e.stopPropagation();
  if (track && (track.isRadio || !track.duration)) {
    const st = resolveRadioStation(track);
    if (st) {
      toggleFavoriteRadio(st.id, null);
      return;
    }
  }
  const index = favoriteTracks.findIndex(t => t.id === track.id || (t.title === track.title && t.artist === track.artist));
  let nowLiked = false;
  if (index >= 0) {
    favoriteTracks.splice(index, 1);
    track.liked = false;
  } else {
    favoriteTracks.push({ ...track, liked: true });
    track.liked = true;
    nowLiked = true;
  }
  if (btnEl) {
    btnEl.classList.toggle('liked', nowLiked);
    const ic = btnEl.querySelector('i');
    if (ic) ic.className = nowLiked ? 'fa-solid fa-heart' : 'fa-regular fa-heart';
  }
  saveFavorites();
  updatePlayerUI();
  updateBadgeCounts();
  updateActiveRows();

  // When liking a VK track in an album/playlist (or any VK track not yet in My Music), add it to VK Music!
  if (nowLiked && track && !track.isRadio && track.owner_id && track.id
      && currentSession && currentSession.connected && !isTrackInMyMusic(track)) {
    addToVkPage(null, track, null);
  }
}

function toggleCurrentFavorite() {
  if (currentTrack) {
    toggleFavorite(null, currentTrack);
  }
}

function saveFavorites() {
  safeStorage.setItem('vk_favorites', JSON.stringify(favoriteTracks));
  updateBadgeCounts();
}

function saveMyMusic() {
  safeStorage.setItem('vk_my_music', JSON.stringify(myMusicTracks));
  updateBadgeCounts();
}

function updateBadgeCounts() {
  const mm = document.getElementById('myMusicCount');
  if (mm) mm.textContent = myMusicTracks.length;
}

function playMix() {
  const pool = vkChartTracks.length > 0 ? vkChartTracks : myMusicTracks;
  if (pool.length > 0) {
    playTrack(pool[Math.floor(Math.random() * pool.length)], pool);
  }
}

function playAll(tracks) {
  if (tracks.length > 0) {
    playTrack(tracks[0], tracks);
  }
}

// --- Offline Audio Cache (Android) & Native MP3 Downloads (PC & Android) ---
const cachedTracksMap = new Map();
let cachedTracksList = [];
let cacheBatchRunning = false;

function getTrackCacheKey(track) {
  if (!track) return '';
  if (track.cache_key) return String(track.cache_key);
  if (track.owner_id && track.id) return `vk_${track.owner_id}_${track.id}`;
  const raw = `${track.artist || ''}_${track.title || ''}`.toLowerCase();
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  }
  return `tr_${Math.abs(hash)}`;
}

function isTrackCached(track) {
  const key = getTrackCacheKey(track);
  return !!(key && cachedTracksMap.has(key));
}

function getEffectiveTrackSrc(track) {
  if (!track) return '';
  if (!track.isRadio && (window.MexAndroid || document.body.classList.contains('android-app'))) {
    const key = getTrackCacheKey(track);
    const cached = key ? cachedTracksMap.get(key) : null;
    if (cached && cached.src) return cached.src;
  }
  return track.src || '';
}

function formatBytesMb(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} КБ`;
  return `${(b / (1024 * 1024)).toFixed(1)} МБ`;
}

async function loadCachedTracks(rerender = true) {
  if (!window.MexAndroid && !document.body.classList.contains('android-app')) return;
  try {
    const resp = await fetch(`${LOCAL_API_BASE}/api/cache/list`);
    const data = await resp.json();
    if (!data || !data.ok) return;
    cachedTracksMap.clear();
    cachedTracksList = (data.tracks || []).map(t => ({
      ...t,
      cache_key: t.cache_key,
      cached: true
    }));
    cachedTracksList.forEach(t => {
      if (t.cache_key) cachedTracksMap.set(t.cache_key, t);
    });
    const statsEl = document.getElementById('offlineCacheStats');
    if (statsEl) {
      statsEl.textContent = `${cachedTracksList.length} треков · ${formatBytesMb(data.total_bytes || 0)} — доступно без интернета`;
    }
    const listEl = document.getElementById('cachedTrackList');
    if (listEl) {
      if (cachedTracksList.length === 0) {
        listEl.innerHTML = '<div style="text-align:center;padding:14px 8px;color:var(--text-muted);font-size:12px">Нажмите иконку облака рядом с любым треком VK, чтобы слушать его без интернета</div>';
      } else {
        renderTrackList(cachedTracksList, 'cachedTrackList');
      }
    }
    if (rerender && typeof myMusicTracks !== 'undefined' && myMusicTracks.length > 0 && !activeVkPlaylist) {
      renderTrackList(myMusicTracks, 'myMusicTrackList');
    }
  } catch (err) {
    console.warn('loadCachedTracks error:', err);
  }
}

async function toggleCacheTrack(e, track, btnEl) {
  if (e) e.stopPropagation();
  if (!track) return;
  const key = getTrackCacheKey(track);
  if (!key) return;

  if (isTrackCached(track)) {
    try {
      if (btnEl) {
        btnEl.disabled = true;
        btnEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
      }
      const resp = await fetch(`${LOCAL_API_BASE}/api/cache/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key })
      });
      const data = await resp.json();
      if (data && data.ok) {
        cachedTracksMap.delete(key);
        showToast(`Удалено из кэша: ${track.title}`, 'fa-solid fa-trash');
        await loadCachedTracks(true);
      }
    } catch (_) {
      showToast('Не удалось удалить из кэша', 'fa-solid fa-triangle-exclamation');
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
    return;
  }

  if (!track.src || track.src.includes('.m3u8')) {
    showToast('Для этого трека нет прямой MP3-ссылки для кэша', 'fa-solid fa-triangle-exclamation');
    return;
  }

  try {
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
    }
    showToast(`Кэшируем: ${track.title}...`, 'fa-solid fa-cloud-arrow-down');
    const resp = await fetch(`${LOCAL_API_BASE}/api/cache/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key,
        id: track.id,
        owner_id: track.owner_id || 0,
        title: track.title || '',
        artist: track.artist || '',
        album: track.album || 'VK Музыка (Кэш)',
        duration: track.duration || 0,
        cover: track.cover || '',
        url: track.src
      })
    });
    const data = await resp.json();
    if (data && data.ok) {
      showToast(`В кэше (офлайн): ${track.title} (${formatBytesMb(data.size)})`, 'fa-solid fa-circle-check');
      await loadCachedTracks(true);
    } else {
      showToast(`Ошибка кэширования: ${(data && data.error) || 'неизвестная ошибка'}`, 'fa-solid fa-triangle-exclamation');
      if (btnEl) btnEl.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i>';
    }
  } catch (_) {
    showToast('Ошибка сети при кэшировании трека', 'fa-solid fa-triangle-exclamation');
    if (btnEl) btnEl.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i>';
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function toggleCacheAllVk() {
  const btn = document.getElementById('btnCacheAllVk');
  if (cacheBatchRunning) {
    cacheBatchRunning = false;
    if (btn) btn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> В кэш (офлайн)';
    showToast('Пакетное кэширование остановлено', 'fa-solid fa-stop');
    return;
  }
  const sourceList = (typeof myMusicTracks !== 'undefined' ? myMusicTracks : []).filter(t => t && t.src && !t.isRadio && !t.src.includes('.m3u8') && !isTrackCached(t));
  if (sourceList.length === 0) {
    showToast('Все доступные треки уже в офлайн-кэше!', 'fa-solid fa-circle-check');
    return;
  }
  cacheBatchRunning = true;
  let done = 0;
  const total = sourceList.length;
  showToast(`Кэшируем ${total} треков для офлайн-прослушивания...`, 'fa-solid fa-cloud-arrow-down');
  for (const track of sourceList) {
    if (!cacheBatchRunning) break;
    if (btn) btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${done}/${total}`;
    try {
      const key = getTrackCacheKey(track);
      const resp = await fetch(`${LOCAL_API_BASE}/api/cache/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key,
          id: track.id,
          owner_id: track.owner_id || 0,
          title: track.title || '',
          artist: track.artist || '',
          album: track.album || 'VK Музыка (Кэш)',
          duration: track.duration || 0,
          cover: track.cover || '',
          url: track.src
        })
      });
      const data = await resp.json();
      if (data && data.ok) done++;
    } catch (_) {}
  }
  cacheBatchRunning = false;
  if (btn) btn.innerHTML = '<i class="fa-solid fa-cloud-arrow-down"></i> В кэш (офлайн)';
  await loadCachedTracks(true);
  showToast(`Сохранено в офлайн-кэш: ${done} из ${total}`, 'fa-solid fa-circle-check');
}

function playCachedTracks() {
  if (cachedTracksList.length > 0) {
    playTrack(cachedTracksList[0], cachedTracksList);
  } else {
    showToast('Офлайн-кэш пока пуст', 'fa-solid fa-cloud-arrow-down');
  }
}

async function clearAudioCache() {
  if (cachedTracksList.length === 0) {
    showToast('Кэш уже пуст', 'fa-solid fa-circle-check');
    return;
  }
  try {
    await fetch(`${LOCAL_API_BASE}/api/cache/clear`, { method: 'POST' });
    cachedTracksMap.clear();
    cachedTracksList = [];
    await loadCachedTracks(true);
    showToast('Офлайн-кэш очищен', 'fa-solid fa-trash');
  } catch (_) {
    showToast('Ошибка очистки кэша', 'fa-solid fa-triangle-exclamation');
  }
}

function openDownloadsFolder() {
  fetch(`${LOCAL_API_BASE}/api/open_downloads_dir`, { method: 'POST' }).catch(() => {});
}

function renderDownloadFolderInfo(info) {
  const pathEl = document.getElementById('downloadFolderPath');
  const resetBtn = document.getElementById('btnResetDownloadFolder');
  if (!pathEl || !info || !info.ok) return;
  const path = String(info.path || 'Музыка / Mex Player');
  pathEl.textContent = path;
  pathEl.title = path;
  if (resetBtn) {
    resetBtn.dataset.customDownloadFolder = info.is_custom ? 'true' : 'false';
    resetBtn.disabled = !info.is_custom;
  }
}

async function loadDownloadFolder() {
  try {
    const response = await fetch(`${LOCAL_API_BASE}/api/download_folder`);
    const info = await response.json();
    renderDownloadFolderInfo(info);
  } catch (_) {
    const pathEl = document.getElementById('downloadFolderPath');
    if (pathEl) pathEl.textContent = 'Не удалось загрузить папку';
  }
}

function isMp3DownloadBusy() {
  return !!activeDownloadBatch || !!activeDownloadJob || downloadQueue.length > 0;
}

function setDownloadFolderButtonBusy(button, busy) {
  if (!button) return;
  if (busy) {
    button.dataset.originalHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Подождите…';
  } else {
    button.disabled = button.id === 'btnResetDownloadFolder'
      ? button.dataset.customDownloadFolder !== 'true'
      : false;
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }
}

async function chooseDownloadFolder(button) {
  if (isMp3DownloadBusy()) {
    showToast('Дождитесь окончания текущей загрузки музыки', 'fa-solid fa-clock');
    return;
  }
  setDownloadFolderButtonBusy(button, true);
  try {
    const response = await fetch(`${LOCAL_API_BASE}/api/select_download_folder`, { method: 'POST' });
    const info = await response.json();
    if (!info.ok) throw new Error(info.error || 'Не удалось выбрать папку');
    renderDownloadFolderInfo(info);
    if (!info.cancelled) showToast('Папка для скачивания сохранена', 'fa-solid fa-circle-check');
  } catch (error) {
    showToast(error.message || 'Не удалось выбрать папку', 'fa-solid fa-triangle-exclamation');
  } finally {
    setDownloadFolderButtonBusy(button, false);
  }
}

async function resetDownloadFolder(button) {
  if (isMp3DownloadBusy()) {
    showToast('Дождитесь окончания текущей загрузки музыки', 'fa-solid fa-clock');
    return;
  }
  setDownloadFolderButtonBusy(button, true);
  try {
    const response = await fetch(`${LOCAL_API_BASE}/api/reset_download_folder`, { method: 'POST' });
    const info = await response.json();
    if (!info.ok) throw new Error(info.error || 'Не удалось вернуть папку по умолчанию');
    renderDownloadFolderInfo(info);
    showToast('Папка по умолчанию: Музыка / Mex Player', 'fa-solid fa-folder');
  } catch (error) {
    showToast(error.message || 'Не удалось изменить папку', 'fa-solid fa-triangle-exclamation');
  } finally {
    setDownloadFolderButtonBusy(button, false);
  }
}

let dlPillHideTimer = null;
let dlPillJobId = 0;
const dlPillDismissedJobs = new Set();
const downloadJobs = new Map();
const downloadQueue = [];
const downloadButtonTimers = new WeakMap();
let activeDownloadJob = null;
let downloadJobSequence = 0;
let activeDownloadBatch = null;
let downloadBatchSequence = 0;

function showDownloadPill(state, title, subtitle, showFolderBtn = false, progress = null, jobId = 0) {
  const pill = document.getElementById('downloadStatusPill');
  if (!pill || (jobId && dlPillDismissedJobs.has(jobId))) return;

  const iconEl = document.getElementById('dlPillIcon');
  const titleEl = document.getElementById('dlPillTitle');
  const subEl = document.getElementById('dlPillSub');
  const dirBtn = document.getElementById('dlPillOpenDir');
  const percentEl = document.getElementById('dlPillPercent');
  const progressEl = document.getElementById('dlPillProgress');
  const hasProgress = Number.isFinite(progress) && state === 'loading';

  if (dlPillHideTimer) {
    clearTimeout(dlPillHideTimer);
    dlPillHideTimer = null;
  }

  dlPillJobId = jobId || 0;
  pill.classList.remove('state-loading', 'state-done', 'state-error', 'has-progress');
  pill.classList.add('visible', `state-${state}`);
  if (hasProgress) pill.classList.add('has-progress');
  pill.setAttribute('aria-hidden', 'false');
  pill.style.setProperty('--download-progress', hasProgress ? `${Math.max(0, Math.min(100, progress))}%` : '0%');

  if (iconEl) {
    if (state === 'loading') iconEl.innerHTML = '<i class="fa-solid fa-download"></i>';
    else if (state === 'done') iconEl.innerHTML = '<i class="fa-solid fa-check"></i>';
    else iconEl.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i>';
  }
  if (titleEl) titleEl.textContent = title || 'Скачивание MP3';
  if (subEl) subEl.textContent = subtitle || '';
  if (percentEl) percentEl.textContent = hasProgress ? `${Math.round(progress)}%` : '';
  if (progressEl) {
    if (Number.isFinite(progress)) progressEl.setAttribute('aria-valuenow', String(Math.round(progress)));
    else progressEl.removeAttribute('aria-valuenow');
  }
  if (dirBtn) {
    const isPc = !(window.MexAndroid || document.body.classList.contains('android-app'));
    dirBtn.style.display = (isPc && showFolderBtn) ? 'inline-flex' : 'none';
  }

  if (state === 'done' || state === 'error') {
    dlPillHideTimer = setTimeout(() => hideDownloadPill(), state === 'done' ? 6000 : 5500);
  }
}

function hideDownloadPill() {
  const pill = document.getElementById('downloadStatusPill');
  if (dlPillHideTimer) {
    clearTimeout(dlPillHideTimer);
    dlPillHideTimer = null;
  }
  if (dlPillJobId) dlPillDismissedJobs.add(dlPillJobId);
  if (pill) {
    pill.classList.remove('visible');
    pill.setAttribute('aria-hidden', 'true');
  }
}

function getDownloadJobButtons(job) {
  const buttons = new Set([...job.buttons].filter(btn => {
    if (!btn) return false;
    const isSharedPlayerButton = btn.id === 'btnDownloadCurrent' || btn.id === 'btnNpDownload';
    return !isSharedPlayerButton || (currentTrack && getTrackCacheKey(currentTrack) === job.key);
  }));
  document.querySelectorAll('.btn-dl[data-download-key]').forEach(btn => {
    if (btn.dataset.downloadKey === job.key) buttons.add(btn);
  });
  if (currentTrack && getTrackCacheKey(currentTrack) === job.key) {
    const playerBtn = document.getElementById('btnDownloadCurrent');
    const nowPlayingBtn = document.getElementById('btnNpDownload');
    if (playerBtn) buttons.add(playerBtn);
    if (nowPlayingBtn) buttons.add(nowPlayingBtn);
  }
  job.buttons = buttons;
  return buttons;
}

function setDownloadButtonState(btn, state, job) {
  if (!btn) return;
  const previousTimer = downloadButtonTimers.get(btn);
  if (previousTimer) clearTimeout(previousTimer);
  downloadButtonTimers.delete(btn);

  const icon = btn.querySelector('i');
  btn.dataset.downloadJobId = String(job.id);
  btn.classList.toggle('is-downloading', state === 'loading' || state === 'queued');
  btn.classList.toggle('downloaded', state === 'done');
  btn.disabled = state === 'loading' || state === 'queued';
  btn.setAttribute('aria-busy', btn.disabled ? 'true' : 'false');

  if (state === 'loading') {
    if (icon) icon.className = 'fa-solid fa-spinner fa-spin';
    btn.title = 'Скачивание MP3…';
  } else if (state === 'queued') {
    if (icon) icon.className = 'fa-solid fa-clock';
    btn.title = 'В очереди на скачивание';
  } else if (state === 'done') {
    if (icon) icon.className = 'fa-solid fa-check';
    btn.title = 'MP3 скачан';
  } else {
    if (icon) icon.className = state === 'error' ? 'fa-solid fa-triangle-exclamation' : 'fa-solid fa-download';
    btn.title = state === 'error' ? 'Ошибка скачивания. Попробовать снова' : 'Скачать MP3';
  }

  if (state === 'done' || state === 'error') {
    const timer = setTimeout(() => {
      if (btn.dataset.downloadJobId !== String(job.id)) return;
      btn.disabled = false;
      btn.classList.remove('is-downloading', 'downloaded');
      btn.setAttribute('aria-busy', 'false');
      const currentIcon = btn.querySelector('i');
      if (currentIcon) currentIcon.className = 'fa-solid fa-download';
      btn.title = 'Скачать MP3';
      downloadButtonTimers.delete(btn);
    }, state === 'done' ? 2600 : 3400);
    downloadButtonTimers.set(btn, timer);
  }
}

function syncCurrentDownloadButtons() {
  const playerBtn = document.getElementById('btnDownloadCurrent');
  const nowPlayingBtn = document.getElementById('btnNpDownload');
  const buttons = [playerBtn, nowPlayingBtn];
  const job = currentTrack ? downloadJobs.get(getTrackCacheKey(currentTrack)) : null;
  buttons.forEach(btn => {
    if (!btn) return;
    if (job) {
      job.buttons.add(btn);
      setDownloadButtonState(btn, job === activeDownloadJob ? 'loading' : 'queued', job);
    } else {
      setDownloadButtonState(btn, 'idle', { id: 0 });
    }
  });
}

function updateDownloadJobButtons(job, state) {
  getDownloadJobButtons(job).forEach(btn => setDownloadButtonState(btn, state, job));
}

function getDownloadTrackLabel(track) {
  return `${track.artist || 'Неизвестный исполнитель'} — ${track.title || 'Трек'}`;
}

function showDownloadJobStatus(job) {
  if (activeDownloadBatch) {
    const batch = activeDownloadBatch;
    const currentTrack = batch.currentTrack || job.track;
    const progress = batch.total ? (batch.completed / batch.total) * 100 : 0;
    showDownloadPill(
      'loading',
      `Скачивание ${batch.label} · ${Math.min(batch.completed + 1, batch.total)}/${batch.total}`,
      `${getDownloadTrackLabel(currentTrack)} · ошибок: ${batch.failed}`,
      false,
      progress,
      batch.id
    );
    return;
  }
  const label = getDownloadTrackLabel(job.track);
  if (job === activeDownloadJob) {
    showDownloadPill('loading', 'Скачивание MP3', label, false, null, job.id);
    return;
  }
  const position = Math.max(1, downloadQueue.indexOf(job) + 1);
  showDownloadPill('loading', `В очереди на скачивание · ${position}`, label, false, null, job.id);
}

function getDownloadErrorMessage(err) {
  const message = String((err && err.message) || '').trim();
  if (/HTTP 403|HTTP 410/i.test(message)) return 'Ссылка VK устарела. Обновите список треков и повторите.';
  if (/HTTP 404/i.test(message)) return 'Трек не найден. Обновите список VK и повторите.';
  if (message && !/^(failed to fetch|networkerror|load failed|fetch failed|unexpected end of json input)/i.test(message)) {
    return message;
  }
  return 'Локальный сервер загрузки не отвечает. Перезапустите Mex Player.';
}

async function processDownloadQueue() {
  if (activeDownloadJob || downloadQueue.length === 0) return;
  const job = downloadQueue.shift();
  if (!job || !downloadJobs.has(job.key)) return processDownloadQueue();

  activeDownloadJob = job;
  updateDownloadJobButtons(job, 'loading');
  showDownloadJobStatus(job);

  try {
    const resp = await fetch(`${LOCAL_API_BASE}/api/download_mp3`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: job.srcUrl,
        title: job.track.title || '',
        artist: job.track.artist || '',
        owner_id: job.track.owner_id || '',
        id: job.track.id || '',
        key: job.key,
        collection_folder: job.collectionFolder || ''
      })
    });
    const rawBody = await resp.text();
    let data = null;
    try { data = rawBody ? JSON.parse(rawBody) : null; } catch (_) {}
    if (!resp.ok) throw new Error((data && data.error) || `HTTP ${resp.status}`);
    if (!data || !data.ok) throw new Error((data && data.error) || 'Сервер не смог сохранить MP3. Обновите трек и повторите.');

    const isAndroid = !!(window.MexAndroid || document.body.classList.contains('android-app'));
    const where = isAndroid ? 'Download / Mex Player' : 'Музыка / Mex Player';
    const destination = job.collectionFolder ? `${where} / ${job.collectionFolder}` : where;
    const size = data.size ? ` · ${formatBytesMb(data.size)}` : '';
    updateDownloadJobButtons(job, 'done');
    showDownloadPill('done', `MP3 сохранён${size}`, `${data.filename || getDownloadTrackLabel(job.track)} · ${destination}`, !isAndroid, 100, job.id);
    job.resolve({ ok: true, data });
  } catch (err) {
    const message = getDownloadErrorMessage(err);
    updateDownloadJobButtons(job, 'error');
    showDownloadPill('error', 'Не удалось скачать MP3', message, false, null, job.id);
    job.resolve({ ok: false, error: message });
  } finally {
    downloadJobs.delete(job.key);
    if (activeDownloadJob === job) activeDownloadJob = null;
    processDownloadQueue();
  }
}

// Downloads are queued so saving an MP3 never starts duplicate writers or competes aggressively with playback.
function downloadTrack(e, track, btnEl, options = {}) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  if (!track || track.isRadio) {
    showToast('Радиопоток нельзя скачать как MP3', 'fa-solid fa-triangle-exclamation');
    return Promise.resolve({ ok: false, error: 'radio' });
  }

  const key = getTrackCacheKey(track);
  const collectionFolder = String(options.collectionFolder || '').trim();
  const existingJob = downloadJobs.get(key);
  if (existingJob) {
    if (existingJob.collectionFolder !== collectionFolder) {
      return existingJob.promise.then(() => downloadTrack(null, track, btnEl, options));
    }
    if (btnEl) existingJob.buttons.add(btnEl);
    updateDownloadJobButtons(existingJob, existingJob === activeDownloadJob ? 'loading' : 'queued');
    showDownloadJobStatus(existingJob);
    return existingJob.promise;
  }

  const srcUrl = getEffectiveTrackSrc(track) || track.src || '';
  const hasVkId = !!(track.owner_id && track.id && !String(track.id).startsWith('vk-'));
  if (!srcUrl && !hasVkId && !isTrackCached(track)) {
    showToast('Ссылка на MP3 недоступна. Обновите список треков VK.', 'fa-solid fa-triangle-exclamation');
    return Promise.resolve({ ok: false, error: 'missing_url' });
  }

  let resolveJob;
  const job = {
    id: ++downloadJobSequence,
    key,
    track,
    srcUrl,
    collectionFolder,
    buttons: new Set(btnEl ? [btnEl] : []),
    promise: null,
    resolve: null
  };
  job.promise = new Promise(resolve => { resolveJob = resolve; });
  job.resolve = resolveJob;
  downloadJobs.set(key, job);
  downloadQueue.push(job);
  updateDownloadJobButtons(job, activeDownloadJob ? 'queued' : 'loading');
  if (activeDownloadJob) showDownloadJobStatus(job);
  processDownloadQueue();
  return job.promise;
}

function downloadCurrentTrack() {
  if (!currentTrack) return Promise.resolve({ ok: false, error: 'no_track' });
  return downloadTrack(null, currentTrack, document.getElementById('btnDownloadCurrent'));
}

function getDownloadableTracks(tracks) {
  const unique = new Map();
  (Array.isArray(tracks) ? tracks : []).forEach(track => {
    if (!track || track.isRadio || String(track.id || '').startsWith('local-')) return;
    const hasVkId = !!(track.owner_id && track.id && !String(track.id).startsWith('vk-'));
    if (!track.src && !hasVkId) return;
    const key = getTrackCacheKey(track);
    if (key && !unique.has(key)) unique.set(key, track);
  });
  return [...unique.values()];
}

function setBatchButtonLoading(button, loading, label) {
  if (!button) return;
  if (loading) {
    button.dataset.originalHtml = button.innerHTML;
    button.disabled = true;
    button.classList.add('is-downloading');
    button.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Подготовка…';
  } else {
    button.disabled = false;
    button.classList.remove('is-downloading');
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    } else if (label) {
      button.innerHTML = `<i class="fa-solid fa-download"></i> ${escapeHtml(label)}`;
    }
  }
}

async function downloadTrackCollection(tracks, label, button, collectionFolder = '') {
  if (activeDownloadBatch) {
    showToast('Дождитесь завершения текущего массового скачивания', 'fa-solid fa-clock');
    return;
  }
  const downloadable = getDownloadableTracks(tracks);
  if (downloadable.length === 0) {
    showToast('В этом списке нет доступных для скачивания треков', 'fa-solid fa-circle-info');
    return;
  }

  const batch = {
    id: 1000000000 + (++downloadBatchSequence),
    label,
    total: downloadable.length,
    completed: 0,
    failed: 0,
    currentTrack: null,
    folderName: String(collectionFolder || '').trim()
  };
  activeDownloadBatch = batch;
  setBatchButtonLoading(button, true);
  showDownloadPill('loading', `Подготовка · ${label}`, `${batch.total} треков`, false, 0, batch.id);

  for (const track of downloadable) {
    batch.currentTrack = track;
    showDownloadPill(
      'loading',
      `Скачивание ${label} · ${batch.completed + 1}/${batch.total}`,
      `${getDownloadTrackLabel(track)} · ошибок: ${batch.failed}`,
      false,
      (batch.completed / batch.total) * 100,
      batch.id
    );
    let result;
    try {
      result = await downloadTrack(null, track, null, { collectionFolder: batch.folderName });
    } catch (error) {
      result = { ok: false, error: getDownloadErrorMessage(error) };
    }
    if (!result || !result.ok) batch.failed++;
    batch.completed++;
  }

  activeDownloadBatch = null;
  const saved = batch.total - batch.failed;
  const folderSummary = batch.folderName ? ` · папка «${batch.folderName}»` : '';
  const summary = `${saved} из ${batch.total} треков сохранено${batch.failed ? ` · ошибок: ${batch.failed}` : ''}${folderSummary}`;
  showDownloadPill(
    batch.failed ? 'error' : 'done',
    batch.failed ? 'Скачивание завершено с ошибками' : 'Скачивание завершено',
    summary,
    true,
    100,
    batch.id
  );
  setBatchButtonLoading(button, false);
  showToast(escapeHtml(summary), batch.failed ? 'fa-solid fa-triangle-exclamation' : 'fa-solid fa-circle-check');
}

function downloadAllVkMusic(button) {
  return downloadTrackCollection(myMusicTracks, 'всей музыки', button);
}

function downloadActiveVkPlaylist(button) {
  if (!activeVkPlaylist) {
    showToast('Сначала откройте плейлист или альбом VK', 'fa-solid fa-compact-disc');
    return Promise.resolve();
  }
  if (!activeVkPlaylistTracks.length) {
    showToast('Список треков ещё не загружен', 'fa-solid fa-clock');
    return Promise.resolve();
  }
  const kind = activeVkPlaylist.is_album ? 'альбома' : 'плейлиста';
  const folderName = activeVkPlaylist.title || 'VK';
  return downloadTrackCollection(activeVkPlaylistTracks, `${kind} «${folderName}»`, button, folderName);
}

// Local Music Scan via local HTTP / IPC
function scanLocalMusic() {
  ipcSend('get_local_music');
  showToast("Сканируем папку «Музыка»...", "fa-solid fa-arrows-rotate");
  fetch(`${LOCAL_API_BASE}/api/local_music`)
    .then(r => r.json())
    .then(data => {
      if (data && data.tracks) {
        window.onCoreMessage(data);
        showToast(`Найдено ${data.tracks.length} локальных аудиофайлов!`, 'fa-solid fa-circle-check');
      }
    })
    .catch(() => {});
}

// Toast Notification System
function showToast(message, icon = 'fa-solid fa-circle-check', force = false) {
  if (!force && typeof appSettings !== 'undefined' && appSettings.toasts === false) return;
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.style.cursor = 'pointer';
  toast.title = 'Нажмите, чтобы скрыть';
  toast.innerHTML = `<i class="${icon}"></i> <span>${message}</span>`;
  toast.onclick = () => toast.remove();
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.animation = 'toastOut 0.3s forwards';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

// Current VK Session
let currentSession = null;
let isSavingVkToken = false;
let vkTokenSaveTimeout = null;
let lastRenderedVkTracksSignature = '';

function getVkTracksSignature(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) return '';
  let hash = 2166136261;
  for (const track of tracks) {
    const key = `${track.owner_id || ''}:${track.id || ''}:${track.title || ''}:${track.artist || ''};`;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return `${tracks.length}:${hash >>> 0}`;
}

function finishVkTokenSave() {
  isSavingVkToken = false;
  if (vkTokenSaveTimeout) {
    clearTimeout(vkTokenSaveTimeout);
    vkTokenSaveTimeout = null;
  }
  const btnSave = document.getElementById('btnSaveVkToken');
  if (btnSave) {
    btnSave.disabled = false;
    btnSave.removeAttribute('aria-busy');
  }
}

function applySession(session) {
  currentSession = session;
  if (!session || !session.token || !session.connected) {
    lastRenderedVkTracksSignature = '';
    finishVkTokenSave();
    // Reset to disconnected
    const un = document.getElementById('userName');
    if (un) un.textContent = "Вход через VK ID";
    const ust = document.getElementById('userStatusText');
    if (ust) ust.textContent = "Подключить";
    const ua = document.getElementById('userAvatar');
    if (ua) ua.innerHTML = '<i class="fa-brands fa-vk"></i>';
    const dot = document.querySelector('.user-profile .status-dot');
    if (dot) dot.style.background = "var(--text-muted)";
    const statusBox = document.getElementById('authStatusBox');
    if (statusBox) statusBox.style.display = 'none';
    const btnSave = document.getElementById('btnSaveVkToken');
    if (btnSave) {
      btnSave.innerHTML = '<i class="fa-solid fa-check" style="margin-right:6px"></i> Сохранить токен';
      btnSave.style.background = "";
    }
    return;
  }

  const fullName = session.full_name || (session.user_id ? `VK ID: ${session.user_id}` : "VK ID Активен");
  const un = document.getElementById('userName');
  if (un) un.textContent = fullName;
  const ust = document.getElementById('userStatusText');
  if (ust) ust.textContent = "Подключен";
  const dot = document.querySelector('.user-profile .status-dot');
  if (dot) dot.style.background = "#2ed573";
  const ua = document.getElementById('userAvatar');
  if (ua) {
    if (session.photo_100) {
      ua.innerHTML = `<img src="${session.photo_100}" alt="avatar" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
    } else {
      ua.innerHTML = '<i class="fa-brands fa-vk" style="color:#2ed573"></i>';
    }
  }

  // Update Discord Preview user info
  const dUser = document.getElementById('discordUsername');
  if (dUser) dUser.textContent = fullName;
  const dAvatar = document.getElementById('discordAvatar');
  if (dAvatar && session.photo_100) {
    dAvatar.innerHTML = `<img src="${session.photo_100}" alt="avatar" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
  }

  // Auth modal elements
  const statusBox = document.getElementById('authStatusBox');
  const statusName = document.getElementById('authStatusName');
  const statusAvatar = document.getElementById('authStatusAvatar');
  const statusDetail = document.getElementById('authStatusDetail');
  if (statusBox) statusBox.style.display = 'block';
  if (statusName) statusName.textContent = fullName;
  if (statusDetail) {
    statusDetail.textContent = session.user_id ? `ID: ${session.user_id} • Токен сохранен и активен` : 'Токен сохранен и активен';
  }
  if (statusAvatar) {
    if (session.photo_100) {
      statusAvatar.innerHTML = `<img src="${session.photo_100}" alt="avatar" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
    } else {
      statusAvatar.innerHTML = '<i class="fa-brands fa-vk"></i>';
    }
  }

  const tokenInput = document.getElementById('vkTokenInput');
  if (tokenInput && (!tokenInput.value || tokenInput.value === session.token)) {
    tokenInput.value = session.token;
  }

  const btnSave = document.getElementById('btnSaveVkToken');
  if (btnSave) {
    finishVkTokenSave();
    btnSave.innerHTML = '<i class="fa-solid fa-circle-check" style="margin-right:6px"></i> Токен сохранен и активен';
    btnSave.style.background = "linear-gradient(135deg, #2ed573, #10ac84)";
  }

  // Update audio tracks if present in session
  if (session.tracks && Array.isArray(session.tracks) && session.tracks.length > 0) {
    const signature = getVkTracksSignature(session.tracks);
    if (signature !== lastRenderedVkTracksSignature) {
      lastRenderedVkTracksSignature = signature;
      myMusicTracks = session.tracks.map((t, idx) => mapVkApiTrack(t, idx));
      saveMyMusic();
      renderTrackList(myMusicTracks, 'myMusicTrackList');
      showToast(`Загружено ${myMusicTracks.length} аудиозаписей из VK!`, 'fa-solid fa-cloud-arrow-down');
    }
  }

  // Refresh live VK charts & albums/playlists when session connects
  if (session.connected && Object.keys(vkChartCache).length === 0) {
    loadVkCharts(currentChartKind);
  }
  if (session.connected) {
    loadVkPlaylists(false);
  }
}

// --- VK Added Albums & Playlists ---
let vkPlaylistsList = [];
let vkPlaylistsLoaded = false;
let activeVkPlaylist = null;
let activeVkPlaylistTracks = [];
const vkPlaylistTracksCache = {};

async function loadVkPlaylists(force = false) {
  if (vkPlaylistsLoaded && !force && vkPlaylistsList.length > 0) {
    renderVkPlaylistsShelf();
    return;
  }
  try {
    const resp = await fetch(`${LOCAL_API_BASE}/api/vk_playlists`);
    const data = await resp.json();
    if (!data || !data.ok) return;
    vkPlaylistsList = Array.isArray(data.playlists) ? data.playlists : [];
    vkPlaylistsLoaded = true;
    renderVkPlaylistsShelf();
  } catch (e) {
    console.warn('loadVkPlaylists error:', e);
  }
}

function renderVkPlaylistsShelf() {
  const sec = document.getElementById('vkPlaylistsSection');
  const row = document.getElementById('vkPlaylistsRow');
  const cnt = document.getElementById('vkPlaylistsCount');
  if (!sec || !row) return;
  if (!vkPlaylistsList || vkPlaylistsList.length === 0) {
    sec.style.display = 'none';
    return;
  }
  sec.style.display = 'block';
  if (cnt) cnt.textContent = String(vkPlaylistsList.length);
  row.innerHTML = '';
  const frag = document.createDocumentFragment();
  vkPlaylistsList.forEach(pl => {
    const card = document.createElement('div');
    const isActive = activeVkPlaylist && activeVkPlaylist.id === pl.id && activeVkPlaylist.owner_id === pl.owner_id;
    card.className = `vk-pl-card ${isActive ? 'active' : ''}`;
    const coverSrc = pl.cover || getFallbackCover(pl.title, pl.artist || 'VK Альбом');
    const subParts = [];
    if (pl.artist) subParts.push(pl.artist);
    if (pl.year) subParts.push(String(pl.year));
    if (pl.count) subParts.push(`${pl.count} тр.`);
    const subText = subParts.join(' · ') || 'Плейлист VK';
    card.innerHTML = `
      <div class="vk-pl-cover-wrap">
        <img src="${coverSrc}" alt="Album" loading="lazy" decoding="async" onerror="this.src=getFallbackCover('${escapeXml(pl.title)}', '${escapeXml(pl.artist || 'VK Альбом')}')">
        <span class="vk-pl-type">${pl.is_album ? 'АЛЬБОМ' : 'ПЛЕЙЛИСТ'}</span>
        <div class="vk-pl-play"><i class="fa-solid fa-play"></i></div>
      </div>
      <div class="vk-pl-title" title="${escapeHtml(pl.title)}">${escapeHtml(pl.title)}</div>
      <div class="vk-pl-sub" title="${escapeHtml(subText)}">${escapeHtml(subText)}</div>
    `;
    card.addEventListener('click', (e) => {
      const clickedPlay = !!e.target.closest('.vk-pl-play');
      openVkPlaylist(pl, clickedPlay);
    });
    frag.appendChild(card);
  });
  row.appendChild(frag);
  bindVkPlaylistsScroll();
  updateVkPlaylistsNavState();
}

function scrollVkPlaylists(dir) {
  const row = document.getElementById('vkPlaylistsRow');
  if (!row) return;
  const step = Math.max(300, Math.round(row.clientWidth * 0.72));
  row.scrollBy({ left: dir * step, behavior: 'smooth' });
}

function updateVkPlaylistsNavState() {
  const row = document.getElementById('vkPlaylistsRow');
  const wrap = document.getElementById('vkPlaylistsWrap');
  const btnL = document.getElementById('btnPlScrollLeft');
  const btnR = document.getElementById('btnPlScrollRight');
  if (!row) return;
  const atStart = row.scrollLeft <= 4;
  const atEnd = row.scrollLeft + row.clientWidth >= row.scrollWidth - 4;
  if (btnL) btnL.disabled = atStart;
  if (btnR) btnR.disabled = atEnd;
  if (wrap) {
    wrap.classList.toggle('fade-left', !atStart);
    wrap.classList.toggle('fade-right', !atEnd);
  }
}

function syncVkAlbumDownloadButton(loading = false) {
  const btn = document.getElementById('btnDownloadVkAlbum');
  if (!btn) return;
  if (!activeVkPlaylist) {
    btn.style.display = 'none';
    btn.disabled = false;
    return;
  }
  btn.style.display = 'inline-flex';
  btn.disabled = loading || activeVkPlaylistTracks.length === 0;
  const label = activeVkPlaylist.is_album ? 'Скачать альбом' : 'Скачать плейлист';
  btn.title = `Скачать все доступные треки ${activeVkPlaylist.is_album ? 'альбома' : 'плейлиста'}`;
  btn.innerHTML = loading
    ? '<i class="fa-solid fa-spinner fa-spin"></i> Загружаем…'
    : `<i class="fa-solid fa-download"></i> ${label}`;
}

function bindVkPlaylistsScroll() {
  const row = document.getElementById('vkPlaylistsRow');
  if (!row || row.dataset.scrollBound) return;
  row.dataset.scrollBound = '1';
  row.addEventListener('scroll', updateVkPlaylistsNavState, { passive: true });
  row.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && row.scrollWidth > row.clientWidth) {
      e.preventDefault();
      row.scrollLeft += e.deltaY * 1.15;
    }
  }, { passive: false });
}

let vkPlaylistReqSeq = 0;

async function openVkPlaylist(pl, autoPlay = false) {
  if (!pl) return;
  const reqSeq = ++vkPlaylistReqSeq;
  activeVkPlaylist = pl;
  activeVkPlaylistTracks = [];
  syncVkAlbumDownloadButton(true);
  renderVkPlaylistsShelf();

  const bar = document.getElementById('vkAlbumDetailBar');
  const cov = document.getElementById('vkAlbumCover');
  const ttl = document.getElementById('vkAlbumTitle');
  const sub = document.getElementById('vkAlbumSub');
  const listEl = document.getElementById('myMusicTrackList');
  if (bar) bar.style.display = 'flex';
  if (cov) {
    cov.src = pl.cover || getFallbackCover(pl.title, pl.artist || 'VK Альбом');
  }
  if (ttl) ttl.textContent = pl.title || 'Альбом';
  if (sub) sub.textContent = `${pl.artist ? pl.artist + ' · ' : ''}${pl.count || 0} треков`;

  const cacheKey = `${pl.owner_id}_${pl.id}`;
  if (vkPlaylistTracksCache[cacheKey]) {
    activeVkPlaylistTracks = vkPlaylistTracksCache[cacheKey];
    syncVkAlbumDownloadButton(false);
    renderTrackList(activeVkPlaylistTracks, 'myMusicTrackList');
    if (autoPlay) playActiveVkPlaylist(false);
    return;
  }

  if (listEl) {
    listEl.innerHTML = '<div style="text-align:center;padding:36px;color:var(--text-muted)"><i class="fa-solid fa-spinner fa-spin" style="margin-right:8px"></i>Загружаем треки альбома...</div>';
  }
  try {
    const url = `${LOCAL_API_BASE}/api/vk_playlist_tracks?owner_id=${encodeURIComponent(pl.owner_id)}&album_id=${encodeURIComponent(pl.id)}&access_key=${encodeURIComponent(pl.access_key || '')}`;
    const resp = await fetch(url);
    const data = await resp.json();
    if (reqSeq !== vkPlaylistReqSeq) return;
    const mapped = (data && Array.isArray(data.tracks))
      ? data.tracks.map((t, idx) => {
          const mt = mapVkApiTrack(t, idx);
          if (!mt.album || mt.album.toLowerCase() === 'unnamed' || mt.album === 'VK Музыка') {
            mt.album = pl.title || 'Альбом VK';
          }
          if ((!mt.cover || mt.cover.startsWith('data:image/svg+xml')) && pl.cover) {
            mt.cover = pl.cover;
          }
          return mt;
        })
      : [];
    vkPlaylistTracksCache[cacheKey] = mapped;
    activeVkPlaylistTracks = mapped;
    syncVkAlbumDownloadButton(false);
    if (sub) sub.textContent = `${pl.artist ? pl.artist + ' · ' : ''}${mapped.length} треков`;
    renderTrackList(mapped, 'myMusicTrackList');
    if (autoPlay) playActiveVkPlaylist(false);
  } catch (e) {
    if (reqSeq !== vkPlaylistReqSeq) return;
    syncVkAlbumDownloadButton(false);
    if (listEl) listEl.innerHTML = '<div style="text-align:center;padding:32px;color:var(--text-muted)">Не удалось загрузить треки альбома</div>';
  }
}

function closeVkPlaylistView() {
  activeVkPlaylist = null;
  activeVkPlaylistTracks = [];
  syncVkAlbumDownloadButton(false);
  const bar = document.getElementById('vkAlbumDetailBar');
  if (bar) bar.style.display = 'none';
  renderVkPlaylistsShelf();
  renderTrackList(myMusicTracks, 'myMusicTrackList');
}

function playActiveVkPlaylist(shuffled = false) {
  const list = activeVkPlaylistTracks && activeVkPlaylistTracks.length > 0 ? activeVkPlaylistTracks : myMusicTracks;
  const playable = list.filter(isTrackPlayable);
  if (playable.length === 0) {
    showToast('В альбоме нет доступных треков', 'fa-solid fa-music');
    return;
  }
  isShuffle = !!shuffled;
  safeStorage.set('vkplayer_shuffle', isShuffle ? '1' : '0');
  syncPlaybackModeUI();
  const first = shuffled ? playable[Math.floor(Math.random() * playable.length)] : playable[0];
  playTrack(first, list);
}

function syncVkMusic() {
  if (!currentSession || !currentSession.connected || !currentSession.token) {
    showToast("Сначала войдите через VK ID в окне авторизации!", "fa-solid fa-key");
    openModal('authModal');
    return;
  }
  showToast("Запрашиваем аудиозаписи и альбомы из VK...", "fa-solid fa-arrows-rotate");
  ipcSend('fetch_vk_tracks');
  fetch(`${LOCAL_API_BASE}/api/fetch_vk_tracks`, { method: 'POST' }).then(() => {
    setTimeout(loadSavedSession, 2000);
    setTimeout(() => loadVkPlaylists(true), 2200);
  }).catch(() => {});
}

// Receive messages from audio core backend
window.onCoreMessage = function(msg) {
  try {
    const data = typeof msg === 'string' ? JSON.parse(msg) : msg;
    if (data.type === 'local_music_result') {
      localTracks = data.tracks.map((t, idx) => ({
        id: `local-${idx}`,
        title: t.title || t.name,
        artist: t.artist || "Локальный файл",
        album: "Компьютер",
        duration: t.duration || 180,
        cover: getFallbackCover(t.title || t.name, t.artist || "Компьютер"),
        src: t.path,
        liked: false
      }));
      renderTrackList(localTracks, 'localTrackList');
    } else if (data.type === 'vk_session_updated') {
      applySession(data.session);
    } else if (data.type === 'discord_status') {
      if (typeof window.onDiscordStatus === 'function') {
        window.onDiscordStatus(data.connected);
      }
    } else if (data.type === 'window_maximize_change') {
      const btn = document.querySelector('.win-btn[onclick*="maximize"] i');
      if (btn) {
        btn.className = data.isMaximized ? 'fa-regular fa-clone' : 'fa-regular fa-square';
      }
    }
  } catch (err) {
    console.error('Error handling core message:', err);
  }
};

// Handle Local File Upload
function handleFileSelect(e) {
  const files = e.target.files;
  if (!files || files.length === 0) return;

  for (let file of files) {
    const objectUrl = URL.createObjectURL(file);
    const nameWithoutExt = file.name.replace(/\.[^/.]+$/, "");
    let artist = "Локальный трек";
    let title = nameWithoutExt;

    if (nameWithoutExt.includes(" - ")) {
      const parts = nameWithoutExt.split(" - ");
      artist = parts[0].trim();
      title = parts.slice(1).join(" - ").trim();
    }

    localTracks.unshift({
      id: `local-${Date.now()}-${Math.random()}`,
      title: title,
      artist: artist,
      album: "Компьютер",
      duration: 180,
      cover: getFallbackCover(title, artist),
      src: objectUrl,
      liked: false
    });
  }

  renderTrackList(localTracks, 'localTrackList');
  if (localTracks.length > 0) {
    playTrack(localTracks[0], localTracks);
  }
}

// Drag & Drop Setup for Dropzone
document.addEventListener('DOMContentLoaded', () => {
  const dropzone = document.getElementById('dropzone');
  if (dropzone) {
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        handleFileSelect({ target: { files: e.dataTransfer.files } });
      }
    });
  }
});

// Modals
function openModal(id) {
  const modal = document.getElementById(id);
  if (modal) modal.classList.add('active');
}

function closeModal(id) {
  const modal = document.getElementById(id);
  if (modal) modal.classList.remove('active');
}

function addCustomTrack() {
  const titleEl = document.getElementById('customTrackTitle');
  const artistEl = document.getElementById('customTrackArtist');
  const urlEl = document.getElementById('customTrackUrl');

  const title = titleEl ? titleEl.value.trim() : '';
  const url = urlEl ? urlEl.value.trim() : '';
  const artist = (artistEl ? artistEl.value.trim() : '') || 'Mex Player';

  if (!url) {
    showToast('Укажите прямую ссылку на аудиофайл или поток', 'fa-solid fa-triangle-exclamation');
    return;
  }

  const newTrack = {
    id: `custom-${Date.now()}`,
    title: title || 'Пользовательский трек',
    artist: artist,
    album: 'Моя коллекция',
    duration: url.includes('.mp3') || url.includes('.wav') || url.includes('.flac') ? 180 : 0,
    cover: getFallbackCover(title || 'Mex Player', artist),
    src: url,
    liked: true
  };

  myMusicTracks.unshift(newTrack);
  saveMyMusic();
  renderTrackList(myMusicTracks, 'myMusicTrackList');
  if (titleEl) titleEl.value = '';
  if (artistEl) artistEl.value = '';
  if (urlEl) urlEl.value = '';
  closeModal('addTrackModal');
  playTrack(newTrack, myMusicTracks);
  showToast(`Трек «${newTrack.title}» добавлен и запущен!`, 'fa-solid fa-circle-check');
}

function closeModalOnBackdrop(e, id) {
  if (e.target.id === id) {
    closeModal(id);
  }
}

// VK Token Save
function saveVkToken() {
  if (isSavingVkToken) return;
  const tokenInput = document.getElementById('vkTokenInput');
  let val = tokenInput ? tokenInput.value.trim() : '';
  if (!val) {
    showToast("Пожалуйста, вставьте токен или ссылку VK", "fa-solid fa-triangle-exclamation");
    return;
  }

  let userId = null;

  // Extract the optional account ID; the backend normalizes access_token from pasted URLs.
  if (val.includes('user_id=')) {
    const userMatch = val.match(/user_id=([^&#]+)/);
    if (userMatch && userMatch[1]) {
      userId = userMatch[1];
    }
  }

  // Keep the window responsive while the backend validates the token and fetches VK data.
  isSavingVkToken = true;
  const btnSave = document.getElementById('btnSaveVkToken');
  if (btnSave) {
    btnSave.disabled = true;
    btnSave.setAttribute('aria-busy', 'true');
    btnSave.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" style="margin-right:7px"></i>Подключаем VK…';
    btnSave.style.background = '';
  }

  vkTokenSaveTimeout = setTimeout(() => {
    finishVkTokenSave();
    if (btnSave) btnSave.innerHTML = '<i class="fa-solid fa-rotate" style="margin-right:6px"></i>Повторить подключение';
    showToast('VK отвечает дольше обычного. Приложение продолжает работать; попробуйте обновить вход позже.', 'fa-solid fa-clock');
  }, 60000);

  const onAccepted = () => {
    showToast('Токен принят. Загружаем музыку VK в фоне…', 'fa-solid fa-cloud-arrow-down');
    setTimeout(() => closeModal('authModal'), 500);
  };

  if (window.MexAndroid) {
    // The Android bridge owns this request and refreshes the session when it is accepted.
    ipcSend('save_token', { token: val, user_id: userId });
    onAccepted();
  } else {
    // On desktop, use the local API once. Sending both IPC and HTTP duplicated the
    // 1,000-track VK fetch and blocked the UI with repeated session updates.
    fetch(`${LOCAL_API_BASE}/api/save_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: val, user_id: userId })
    }).then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      onAccepted();
    }).catch(error => {
      finishVkTokenSave();
      if (btnSave) btnSave.innerHTML = '<i class="fa-solid fa-floppy-disk" style="margin-right:6px"></i>Сохранить токен';
      showToast('Не удалось отправить токен. Проверьте соединение и повторите попытку.', 'fa-solid fa-triangle-exclamation');
      console.warn('saveVkToken error:', error);
    });
  }
}

function disconnectVk() {
  if (confirm("Вы уверены, что хотите отключить токен VK?")) {
    applySession(null);
    ipcSend('disconnect_vk');
    fetch(`${LOCAL_API_BASE}/api/disconnect_vk`, { method: 'POST' }).catch(() => {});
    showToast("Аккаунт VK отключен", "fa-solid fa-circle-info");
  }
}

// Keyboard Shortcuts
window.addEventListener('keydown', (e) => {
  if (window.MexAndroid || document.body.classList.contains('android-app')) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

  if (e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  } else if (e.code === 'ArrowRight' && e.ctrlKey) {
    nextTrack();
  } else if (e.code === 'ArrowLeft' && e.ctrlKey) {
    prevTrack();
  } else if (e.code === 'ArrowRight') {
    if (audio.duration && isFinite(audio.duration) && !(currentTrack && currentTrack.isRadio)) {
      audio.currentTime = Math.min(audio.duration, audio.currentTime + 5);
    }
  } else if (e.code === 'ArrowLeft') {
    if (audio.duration && isFinite(audio.duration) && !(currentTrack && currentTrack.isRadio)) {
      audio.currentTime = Math.max(0, audio.currentTime - 5);
    }
  } else if (e.code === 'ArrowUp') {
    e.preventDefault();
    setVolume(Math.min(100, Math.round(audio.volume * 100) + 5));
  } else if (e.code === 'ArrowDown') {
    e.preventDefault();
    setVolume(Math.max(0, Math.round(audio.volume * 100) - 5));
  } else if (e.code === 'KeyM') {
    toggleMute();
  } else if (e.code === 'KeyF') {
    toggleMiniPlayer();
  } else if (e.code === 'KeyC' && e.ctrlKey && !String(window.getSelection() || '').trim()) {
    copyCurrentTrackTitle();
  } else if (e.code === 'Escape') {
    hideDownloadPill();
    closeRadioQualityMenu();
    toggleNowPlayingView(false);
    toggleQueueDrawer(false);
    document.querySelectorAll('.modal-overlay.active, .modal-overlay.open').forEach(m => {
      m.classList.remove('active', 'open');
    });
  }
});

// Discord Rich Presence & Async Session Loading
async function loadSavedSession() {
  try {
    const res = await fetch(`${LOCAL_API_BASE}/api/session`);
    if (res.ok) {
      const data = await res.json();
      if (data && (data.token || data.connected)) {
        applySession(data);
      }
    }
  } catch (e) {
    console.warn('loadSavedSession error:', e);
  }
}
window.loadSavedSession = loadSavedSession;

function toggleDiscordRpc(enabled) {
  ipcSend('toggle_discord_rpc', { enabled });
  showToast(enabled ? "Discord статус включен" : "Discord статус отключен", "fa-brands fa-discord");
}

window.onDiscordStatus = function(connected) {
  const badge = document.getElementById('discordStatusBadge');
  const txt = document.getElementById('discordStatusText');
  const avatarStatus = document.getElementById('discordAvatarStatus');
  if (!badge) return;
  if (connected) {
    badge.className = 'discord-status-badge connected';
    if (txt) txt.textContent = 'Discord подключен';
    if (avatarStatus) avatarStatus.style.background = '#23a55a';
  } else {
    badge.className = 'discord-status-badge disconnected';
    if (txt) txt.textContent = 'Discord не запущен';
    if (avatarStatus) avatarStatus.style.background = '#80848e';
  }
};

async function pasteFromClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    const tokenInput = document.getElementById('vkTokenInput');
    if (tokenInput && text) {
      tokenInput.value = text.trim();
      showToast("Токен вставлен из буфера!", "fa-solid fa-paste");
      saveVkToken();
    }
  } catch (err) {
    showToast("Нажмите Ctrl+V в поле ввода токена", "fa-solid fa-keyboard");
  }
}

// ==========================================
// APP THEMES & PROGRAM SETTINGS
// ==========================================
const DEFAULT_APP_SETTINGS = {
  theme: 'midnight',
  startupTab: 'home',
  audioOutputDevice: 'default',
  playbackRate: 1,
  fadeTransitions: true,
  rememberTrack: true,
  autoplayOnStart: false,
  compactMode: false,
  animations: true,
  toasts: true
};
const APP_THEME_IDS = new Set(['midnight', 'cyberpunk', 'emerald', 'amethyst', 'sunset', 'light', 'material', 'flat']);

let appSettings = { ...DEFAULT_APP_SETTINGS };

function loadAppSettings() {
  try {
    const raw = safeStorage.get('vkplayer_app_settings');
    if (raw) {
      appSettings = { ...DEFAULT_APP_SETTINGS, ...JSON.parse(raw) };
    }
  } catch (_) {
    appSettings = { ...DEFAULT_APP_SETTINGS };
  }
}

function saveAppSettings() {
  try {
    safeStorage.set('vkplayer_app_settings', JSON.stringify(appSettings));
  } catch (_) {}
}

function applyAppSettings() {
  const theme = APP_THEME_IDS.has(appSettings.theme) ? appSettings.theme : 'midnight';
  appSettings.theme = theme;
  document.documentElement.setAttribute('data-theme', theme);
  document.querySelectorAll('.theme-card').forEach(card => {
    card.classList.toggle('active', card.dataset.theme === theme);
  });
  if (window.MexAndroid && window.MexAndroid.setSystemBarColor) {
    const barColors = {
      midnight: ['#0c0d14', false],
      cyberpunk: ['#090714', false],
      emerald: ['#0b110e', false],
      amethyst: ['#0f0b1a', false],
      sunset: ['#140e0b', false],
      light: ['#f3f5f9', true],
      material: ['#121212', false],
      flat: ['#1a202c', false]
    };
    const cfg = barColors[theme] || barColors.midnight;
    try { window.MexAndroid.setSystemBarColor(cfg[0], cfg[1]); } catch (_) {}
  }

  // Apply Compact Mode & Animations
  document.body.classList.toggle('compact-mode', !!appSettings.compactMode);
  document.body.classList.toggle('no-animations', appSettings.animations === false);

  // Sync Settings UI Controls
  const elStartup = document.getElementById('settingStartupTab');
  if (elStartup) elStartup.value = appSettings.startupTab || 'home';
  const elRemember = document.getElementById('settingRememberTrack');
  if (elRemember) elRemember.checked = appSettings.rememberTrack !== false;
  const elAutoplay = document.getElementById('settingAutoplay');
  if (elAutoplay) elAutoplay.checked = !!appSettings.autoplayOnStart;
  const elCompact = document.getElementById('settingCompactMode');
  if (elCompact) elCompact.checked = !!appSettings.compactMode;
  const elAnim = document.getElementById('settingAnimations');
  if (elAnim) elAnim.checked = appSettings.animations !== false;
  const elToasts = document.getElementById('settingToasts');
  if (elToasts) elToasts.checked = appSettings.toasts !== false;
  const elAudioOut = document.getElementById('settingAudioOutput');
  if (elAudioOut && elAudioOut.value !== (appSettings.audioOutputDevice || 'default')) {
    elAudioOut.value = appSettings.audioOutputDevice || 'default';
  }
  const elRate = document.getElementById('settingPlaybackRate');
  if (elRate) elRate.value = String(appSettings.playbackRate || 1);
  const elFade = document.getElementById('settingFadeTransitions');
  if (elFade) elFade.checked = appSettings.fadeTransitions !== false;
  applyPlaybackRate();
  applyAudioOutputDevice(appSettings.audioOutputDevice || 'default');
}

let volumeFadeTimer = null;
function clearVolumeFade() {
  if (volumeFadeTimer) {
    clearInterval(volumeFadeTimer);
    volumeFadeTimer = null;
  }
}

function fadeAudioVolume(fromVol, toVol, durationMs, onDone) {
  clearVolumeFade();
  const steps = 12;
  const stepMs = Math.max(12, Math.round(durationMs / steps));
  let step = 0;
  audio.volume = Math.max(0, Math.min(1, fromVol));
  volumeFadeTimer = setInterval(() => {
    step++;
    const t = Math.min(1, step / steps);
    const eased = fromVol + (toVol - fromVol) * t;
    audio.volume = Math.max(0, Math.min(1, eased));
    if (step >= steps) {
      clearVolumeFade();
      if (typeof onDone === 'function') onDone();
    }
  }, stepMs);
}

function applyPlaybackRate() {
  if (!audio) return;
  const isRadio = !!(currentTrack && (currentTrack.isRadio || !currentTrack.duration));
  const rate = isRadio ? 1 : (Number(appSettings.playbackRate) || 1);
  try {
    audio.playbackRate = Math.max(0.5, Math.min(2, rate));
  } catch (_) {}
}

async function copyCurrentTrackTitle() {
  if (!currentTrack || !currentTrack.title) {
    showToast('Сейчас ничего не играет', 'fa-solid fa-music');
    return;
  }
  const artist = (currentTrack.artist || '').trim();
  const title = (currentTrack.title || '').trim();
  const text = artist ? `${artist} — ${title}` : title;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(`Скопировано: ${text}`, 'fa-solid fa-copy', true);
  } catch (_) {
    showToast('Не удалось скопировать название', 'fa-solid fa-triangle-exclamation', true);
  }
}

const STATS_STORAGE_KEY = 'vkplayer_listening_stats';
let listeningStats = { totalPlays: 0, totalSeconds: 0, tracks: {} };
let statsTickCounter = 0;

function loadListeningStats() {
  try {
    const raw = safeStorage.get(STATS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      listeningStats = {
        totalPlays: Number(parsed.totalPlays) || 0,
        totalSeconds: Number(parsed.totalSeconds) || 0,
        tracks: parsed.tracks && typeof parsed.tracks === 'object' ? parsed.tracks : {}
      };
    }
  } catch (_) {}
  renderListeningStats();
}

function saveListeningStats() {
  try {
    safeStorage.set(STATS_STORAGE_KEY, JSON.stringify(listeningStats));
  } catch (_) {}
}

function recordTrackPlay(track) {
  if (!track || !track.title) return;
  listeningStats.totalPlays += 1;
  const label = track.artist ? `${track.artist} — ${track.title}` : track.title;
  listeningStats.tracks[label] = (listeningStats.tracks[label] || 0) + 1;
  // Keep top 50 entries so localStorage stays tiny
  const entries = Object.entries(listeningStats.tracks);
  if (entries.length > 50) {
    entries.sort((a, b) => b[1] - a[1]);
    listeningStats.tracks = Object.fromEntries(entries.slice(0, 50));
  }
  saveListeningStats();
  renderListeningStats();
}

function formatListeningDuration(totalSec) {
  const mins = Math.floor((totalSec || 0) / 60);
  if (mins < 60) return `${mins} мин`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h} ч ${m} мин`;
}

function renderListeningStats() {
  const elPlays = document.getElementById('statTotalPlays');
  if (elPlays) elPlays.textContent = String(listeningStats.totalPlays);
  const elTime = document.getElementById('statTotalTime');
  if (elTime) elTime.textContent = formatListeningDuration(listeningStats.totalSeconds);
  const elTop = document.getElementById('statTopTracks');
  if (elTop) {
    const top = Object.entries(listeningStats.tracks)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    if (!top.length) {
      elTop.textContent = 'Пока нет данных — включи пару треков!';
    } else {
      elTop.innerHTML = '<div style="margin-bottom:6px;font-weight:600;color:var(--text);">Топ любимых:</div>' +
        top.map(([name, count], idx) =>
          `<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.05);"><span>${idx + 1}. ${escapeHtml(name)}</span><span style="color:var(--accent);font-weight:600;">${count}×</span></div>`
        ).join('');
    }
  }
}

function resetListeningStats() {
  listeningStats = { totalPlays: 0, totalSeconds: 0, tracks: {} };
  saveListeningStats();
  renderListeningStats();
  showToast('Статистика сброшена', 'fa-solid fa-trash', true);
}

setInterval(() => {
  if (isPlaying && audio && !audio.paused) {
    listeningStats.totalSeconds += 1;
    statsTickCounter++;
    if (statsTickCounter >= 15) {
      statsTickCounter = 0;
      saveListeningStats();
      renderListeningStats();
    }
  }
}, 1000);

async function applyAudioOutputDevice(deviceId) {
  const rawId = deviceId || 'default';
  const sinkId = rawId === 'default' ? '' : rawId;
  let applied = false;

  if (audio && typeof audio.setSinkId === 'function') {
    try {
      await audio.setSinkId(sinkId);
      applied = true;
    } catch (err) {
      console.warn('audio.setSinkId error:', err);
      if (sinkId !== '') {
        try { await audio.setSinkId(''); } catch (_) {}
      }
    }
  }

  if (audioCtx && typeof audioCtx.setSinkId === 'function') {
    try {
      await audioCtx.setSinkId(sinkId);
      applied = true;
    } catch (err) {
      console.warn('audioCtx.setSinkId error:', err);
      if (sinkId !== '') {
        try { await audioCtx.setSinkId(''); } catch (_) {}
      }
    }
  }

  return applied;
}

async function refreshAudioOutputDevices(showFeedback = false) {
  const select = document.getElementById('settingAudioOutput');
  if (!select) return;

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
    const row = document.getElementById('audioOutputSettingRow');
    if (row) row.style.display = 'none';
    return;
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter(d => d.kind === 'audiooutput');
    const savedId = appSettings.audioOutputDevice || 'default';

    select.innerHTML = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = 'default';
    defaultOpt.textContent = 'По умолчанию (система)';
    select.appendChild(defaultOpt);

    const seen = new Set(['default']);
    let idx = 1;
    outputs.forEach(dev => {
      const id = dev.deviceId || '';
      if (!id || seen.has(id)) return;
      seen.add(id);
      const opt = document.createElement('option');
      opt.value = id;
      const label = (dev.label || '').trim();
      opt.textContent = label || `Устройство вывода ${idx++}`;
      select.appendChild(opt);
    });

    if (seen.has(savedId)) {
      select.value = savedId;
    } else {
      select.value = 'default';
    }

    if (showFeedback) {
      showToast(`Найдено устройств вывода: ${Math.max(1, outputs.length)}`, 'fa-solid fa-volume-high');
    }
  } catch (err) {
    console.warn('enumerateDevices error:', err);
    if (showFeedback) {
      showToast('Не удалось обновить список устройств вывода', 'fa-solid fa-triangle-exclamation', true);
    }
  }
}

async function setAudioOutputDevice(deviceId) {
  const targetId = deviceId || 'default';
  appSettings.audioOutputDevice = targetId;
  saveAppSettings();

  const ok = await applyAudioOutputDevice(targetId);
  const select = document.getElementById('settingAudioOutput');
  const label = select && select.selectedOptions && select.selectedOptions[0]
    ? select.selectedOptions[0].textContent
    : 'По умолчанию (система)';

  if (ok || targetId === 'default') {
    showToast(`Вывод звука: ${label}`, 'fa-solid fa-volume-high', true);
  } else {
    showToast('Выбранное устройство недоступно для переключения', 'fa-solid fa-triangle-exclamation', true);
  }
}

if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    refreshAudioOutputDevices(false);
  });
}

function setAppTheme(themeName) {
  if (!APP_THEME_IDS.has(themeName)) return;
  appSettings.theme = themeName;
  saveAppSettings();
  applyAppSettings();
  const names = {
    midnight: 'Mex Midnight',
    cyberpunk: 'Cyberpunk Neon',
    emerald: 'Emerald Studio',
    amethyst: 'Amethyst Velvet',
    sunset: 'Sunset Amber',
    light: 'Arctic Light',
    material: 'Material Design',
    flat: 'Flat Design'
  };
  showToast(`Тема «${names[themeName] || themeName}» применена!`, 'fa-solid fa-palette', true);
}

function updateAppSetting(key, value) {
  appSettings[key] = value;
  saveAppSettings();
  applyAppSettings();
  showToast('Настройки сохранены', 'fa-solid fa-sliders', key === 'toasts');
}

function resetAppSettings() {
  appSettings = { ...DEFAULT_APP_SETTINGS };
  saveAppSettings();
  applyAppSettings();
  showToast('Настройки сброшены по умолчанию', 'fa-solid fa-rotate-left', true);
}

// ==========================================
// QUEUE DRAWER & NOW PLAYING
// ==========================================

function toggleQueueDrawer(force) {
  const drawer = document.getElementById('queueDrawer');
  const btn = document.getElementById('btnQueueToggle');
  if (!drawer) return;
  const open = typeof force === 'boolean' ? force : !drawer.classList.contains('open');
  drawer.classList.toggle('open', open);
  if (btn) btn.classList.toggle('active', open);
  if (open) renderQueueList();
}

function renderQueueList() {
  const listEl = document.getElementById('queueList');
  const badgeEl = document.getElementById('queueCountBadge');
  if (!listEl) return;

  const list = Array.isArray(currentPlaylist) ? currentPlaylist : [];
  if (badgeEl) badgeEl.textContent = list.length;

  if (!list.length) {
    listEl.innerHTML = '<div style="text-align:center;color:var(--text-muted);padding:32px 12px;font-size:12.5px">Очередь пуста. Включите любой трек или радиостанцию!</div>';
    return;
  }

  listEl.innerHTML = '';
  list.slice(0, 80).forEach((item, idx) => {
    const isActive = currentTrack && (currentTrack.src === item.src || (item.id && currentTrack.id === item.id));
    const row = document.createElement('div');
    row.className = `queue-item ${isActive ? 'active' : ''}`;
    const title = item.title || 'Без названия';
    const artist = item.artist || item.subtitle || 'Mex Player';
    const cover = item.cover || 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="6" fill="%23151824"/><circle cx="20" cy="20" r="10" fill="%232787f5"/></svg>';
    row.innerHTML = `
      <img src="${cover}" alt="">
      <div class="queue-item-meta">
        <div class="queue-item-title">${escapeHtml(title)}</div>
        <div class="queue-item-artist">${escapeHtml(artist)}</div>
      </div>
      ${isActive ? '<i class="fa-solid fa-volume-high" style="color:var(--accent);font-size:12px"></i>' : ''}
    `;
    row.onclick = () => {
      playTrack({
        ...item,
        isRadio: !!(item.isRadio || !item.duration)
      }, currentPlaylist);
    };
    listEl.appendChild(row);
  });
}

function toggleNowPlayingView(force) {
  const overlay = document.getElementById('nowPlayingOverlay');
  if (!overlay) return;
  const open = typeof force === 'boolean' ? force : !overlay.classList.contains('open');
  overlay.classList.toggle('open', open);
  if (open) updateNowPlayingOverlay();
}

function updateNowPlayingOverlay() {
  const npTitle = document.getElementById('npTitle');
  const npArtist = document.getElementById('npArtist');
  const npCover = document.getElementById('npCoverImg');
  const npBackdrop = document.getElementById('npBackdrop');
  const npPlayIcon = document.getElementById('npPlayIcon');
  const npBadge = document.getElementById('npBadge');

  if (npPlayIcon) {
    npPlayIcon.className = isPlaying ? 'fa-solid fa-pause' : 'fa-solid fa-play';
  }
  if (!currentTrack) return;

  const title = currentTrack.title;
  const artist = currentTrack.isRadio ? (currentTrack.album || 'Прямой эфир') : (currentTrack.artist || 'Mex Player');
  if (npTitle) npTitle.textContent = title || 'Mex Player';
  if (npArtist) npArtist.textContent = artist;
  if (npBadge) {
    npBadge.innerHTML = currentTrack.isRadio
      ? '<i class="fa-solid fa-tower-broadcast"></i> ПРЯМОЙ ЭФИР'
      : '<i class="fa-solid fa-music"></i> СЕЙЧАС ИГРАЕТ';
  }
  const overlayEl = document.getElementById('nowPlayingOverlay');
  const radioMode = isCurrentTrackRadio();
  if (overlayEl) overlayEl.classList.toggle('radio-mode', radioMode);
  const npLikeBtn = document.getElementById('btnNpLike');
  const npLikeIcon = document.getElementById('npLikeIcon');
  const isFavNow = radioMode
    ? isRadioFavorite(currentTrack)
    : favoriteTracks.some(t => t.id === currentTrack.id || (t.title === currentTrack.title && t.artist === currentTrack.artist));
  if (npLikeBtn) npLikeBtn.classList.toggle('active', isFavNow);
  if (npLikeIcon) npLikeIcon.className = isFavNow ? 'fa-solid fa-heart' : 'fa-regular fa-heart';

  const npCacheBtn = document.getElementById('btnNpCache');
  const npCacheIcon = document.getElementById('npCacheIcon');
  const npCacheLabel = document.getElementById('npCacheLabel');
  if (npCacheBtn) {
    const canCache = !radioMode && !String(currentTrack.id || '').startsWith('local-');
    npCacheBtn.style.display = (canCache && (window.MexAndroid || document.body.classList.contains('android-app'))) ? 'inline-flex' : 'none';
    const cached = canCache && isTrackCached(currentTrack);
    npCacheBtn.classList.toggle('active', cached);
    if (npCacheIcon) npCacheIcon.className = cached ? 'fa-solid fa-circle-check' : 'fa-solid fa-cloud-arrow-down';
    if (npCacheLabel) npCacheLabel.textContent = cached ? 'В кэше' : 'В кэш';
  }
  const npDlBtn = document.getElementById('btnNpDownload');
  if (npDlBtn) npDlBtn.style.display = radioMode ? 'none' : 'inline-flex';
  if (!radioMode) {
    const dur = getEffectiveAudioDuration();
    const ratio = dur > 0 ? Math.max(0, Math.min(100, (audio.currentTime / dur) * 100)) : 0;
    const npFill = document.getElementById('npSeekbarFill');
    const npThumb = document.getElementById('npSeekbarThumb');
    const npCur = document.getElementById('npCurrentTime');
    const npDur = document.getElementById('npDuration');
    if (npFill) npFill.style.width = `${ratio}%`;
    if (npThumb) npThumb.style.left = `${ratio}%`;
    if (npCur) npCur.textContent = formatTime(audio.currentTime || 0);
    if (npDur) npDur.textContent = formatTime(dur);
  }
  const coverSrc = currentTrack.cover || document.getElementById('trackCoverImg')?.src || '';
  if (npCover && coverSrc) {
    npCover.onerror = function() {
      this.onerror = null;
      this.src = getFallbackCover(title, artist);
    };
    npCover.src = coverSrc;
  }
  if (npBackdrop && coverSrc) npBackdrop.style.backgroundImage = `url("${coverSrc}")`;
}

// App Startup
function initApp() {
  if (window.MexAndroid || /MexPlayerAndroid/i.test(navigator.userAgent)) {
    document.body.classList.add('android-app');
    if (audio) audio.removeAttribute('crossorigin');
    const shortNavLabels = {
      'tab-home': 'Главная',
      'tab-radio': 'Радио',
      'tab-favradio': 'Любимое',
      'tab-charts': 'Чарты',
      'tab-mymusic': 'Музыка',
      'tab-local': 'Файлы',
      'tab-settings': 'Опции'
    };
    Object.keys(shortNavLabels).forEach(id => {
      const el = document.querySelector(`#${id} span`);
      if (el) el.textContent = shortNavLabels[id];
    });
    const localTitle = document.querySelector('#view-local .section-title');
    if (localTitle) {
      localTitle.innerHTML = '<span class="section-icon-badge" style="color:#38bdf8;background:rgba(56,189,248,0.14)"><i class="fa-solid fa-mobile-screen"></i></span> Локальная музыка на телефоне';
    }
    const localScanBtn = document.querySelector('#view-local .section-actions button');
    if (localScanBtn) {
      localScanBtn.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i> Сканировать музыку на телефоне';
    }
    const dropTitle = document.querySelector('#view-local .dropzone h3');
    if (dropTitle) {
      dropTitle.textContent = 'Нажмите, чтобы выбрать аудиофайлы';
    }
  }
  ipcSend('log', { log: 'initApp started' });
  if (!window.MexAndroid && !document.body.classList.contains('android-app')) {
    loadDownloadFolder();
  }

  loadAppSettings();
  applyAppSettings();
  refreshAudioOutputDevices(false);
  loadListeningStats();

  // Initialize audio volume and unmute state
  audio.volume = volume;
  audio.muted = isMuted;
  updateVolumeUI();

  renderGenreGrid();
  updateBadgeCounts();
  updateDiscordPreview();

  const searchInp = document.getElementById('searchInput');
  if (searchInp) {
    searchInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleSearch(searchInp.value, true);
      }
    });
  }

  if (appSettings.startupTab && appSettings.startupTab !== 'home') {
    switchTab(appSettings.startupTab);
  }

  // Restore last track if enabled (never restore legacy SoundHelix demo tracks or auto-start hidden music)
  if (appSettings.rememberTrack) {
    try {
      const savedTrackRaw = safeStorage.get('vkplayer_last_track');
      if (savedTrackRaw) {
        const savedTrack = JSON.parse(savedTrackRaw);
        if (savedTrack && isLegacyDemoTrack(savedTrack)) {
          safeStorage.remove('vkplayer_last_track');
        } else if (savedTrack && savedTrack.src) {
          if (appSettings.autoplayOnStart) {
            playTrack(savedTrack);
          } else {
            currentTrack = savedTrack;
            if (!savedTrack.src.includes('.m3u8')) {
              audio.src = savedTrack.src;
            }
            updatePlayerUI();
          }
        }
      }
    } catch (_) {}
  }

  // Apply injected saved session immediately for instant profile display
  if (window.__SAVED_SESSION__ && window.__SAVED_SESSION__.connected && window.__SAVED_SESSION__.token) {
    applySession(window.__SAVED_SESSION__);
  }

  // Defer heavier initialization (EQ DOM, VK charts network fetch, Discord RPC poll, full session sync) after first paint
  requestAnimationFrame(() => {
    setTimeout(() => {
      setupEqualizerUI();
      isShuffle = safeStorage.get('vkplayer_shuffle') === '1';
      repeatMode = parseInt(safeStorage.get('vkplayer_repeat') || '0', 10) || 0;
      syncPlaybackModeUI();
      updateFavRadioBadges();
      renderFavRadioGrid();
      initAndroidPerks();
      bindAndroidSwipeGestures();
      loadVkCharts('top100');
      loadSavedSession();
      loadCachedTracks(true);
      bindSeekbarDrag('seekbarContainer');
      bindSeekbarDrag('npSeekbarContainer');

      if (!window.MexAndroid && !document.body.classList.contains('android-app')) {
        const syncDiscordStatus = () => {
          fetch(`${LOCAL_API_BASE}/api/discord`)
            .then(r => r.json())
            .then(d => {
              if (typeof window.onDiscordStatus === 'function') {
                window.onDiscordStatus(d.connected);
              }
              const toggle = document.getElementById('discordRpcToggle');
              if (toggle && d.enabled !== undefined) toggle.checked = d.enabled;
            })
            .catch(() => {});
        };
        syncDiscordStatus();
        setInterval(syncDiscordStatus, 5000);
      }

      // Automatic background check for GitHub Releases updates (PC & Android)
      setTimeout(() => checkForAppUpdates(false), 3000);
    }, 0);
  });

  ipcSend('log', { log: 'initApp finished (fast boot)' });

  // 3. React dynamically when typing, pasting, or pressing Enter in token input
  const tokenInput = document.getElementById('vkTokenInput');
  if (tokenInput) {
    tokenInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveVkToken();
      }
    });

    tokenInput.addEventListener('paste', () => {
      setTimeout(() => {
        const val = tokenInput.value.trim();
        if (val.includes('access_token=') || val.startsWith('vk1.a.') || val.length > 30) {
          showToast("Ссылка распознана! Подключаем аккаунт...", "fa-solid fa-wand-magic-sparkles");
          saveVkToken();
        }
      }, 50);
    });

    tokenInput.addEventListener('input', () => {
      if (isSavingVkToken) return;
      const btnSave = document.getElementById('btnSaveVkToken');
      if (!btnSave) return;
      const current = currentSession ? currentSession.token : '';
      const val = tokenInput.value.trim();
      if (val && val !== current && !val.includes(current)) {
        btnSave.innerHTML = '<i class="fa-solid fa-floppy-disk" style="margin-right:6px"></i> Сохранить токен';
        btnSave.style.background = "";
      } else if (currentSession && currentSession.connected) {
        btnSave.innerHTML = '<i class="fa-solid fa-circle-check" style="margin-right:6px"></i> Токен сохранен и активен';
        btnSave.style.background = "linear-gradient(135deg, #2ed573, #10ac84)";
      }
    });
  }
}

// ==========================================
// GITHUB AUTO-UPDATER (WINDOWS & ANDROID)
// ==========================================
let latestUpdateInfo = null;
let isInstallingUpdate = false;

function dismissUpdateBanner() {
  const b = document.getElementById('updateBanner');
  if (b) b.style.display = 'none';
}

async function checkForAppUpdates(manual = false) {
  const statusEl = document.getElementById('updateStatusText');
  const btnCheck = document.getElementById('btnCheckUpdates');
  const btnInstall = document.getElementById('btnInstallUpdate');
  const verBadge = document.getElementById('appVersionBadge');

  if (manual && statusEl) {
    statusEl.textContent = 'Проверяем новые релизы на GitHub...';
  }
  if (manual && btnCheck) {
    btnCheck.disabled = true;
  }

  try {
    const res = await fetch(`${LOCAL_API_BASE}/api/check_update`, { cache: 'no-store' });
    const data = await res.json();
    if (data && data.current_version) {
      const vTxt = `v${data.current_version}`;
      if (verBadge) verBadge.textContent = vTxt;
      const tbVer = document.getElementById('titlebarVersionBadge');
      if (tbVer) tbVer.textContent = vTxt;
    }
    if (!data || !data.ok) {
      if (manual) {
        if (statusEl) statusEl.textContent = 'Не удалось проверить обновления (проверьте интернет).';
        showToast('Не удалось проверить обновления на GitHub', 'fa-solid fa-triangle-exclamation');
      }
      return;
    }

    latestUpdateInfo = data;
    if (data.has_update && data.download_url) {
      const needsLegacyReinstall = window.MexAndroid && isVersionOlderThan(data.current_version, '1.9.6');
      if (statusEl) {
        statusEl.textContent = needsLegacyReinstall
          ? `Для перехода с v${data.current_version} нужно удалить старое приложение и установить APK заново.`
          : `Доступна новая версия v${data.latest_version} (текущая v${data.current_version}).`;
      }
      if (btnInstall) {
        btnInstall.style.display = 'inline-flex';
        btnInstall.innerHTML = needsLegacyReinstall
          ? `<i class="fa-solid fa-circle-info"></i> Как установить v${data.latest_version}`
          : `<i class="fa-solid fa-download"></i> Обновить до v${data.latest_version}`;
      }
      const banner = document.getElementById('updateBanner');
      const bTitle = document.getElementById('updateBannerTitle');
      const bSub = document.getElementById('updateBannerSub');
      if (bTitle) bTitle.textContent = needsLegacyReinstall
        ? `Переустановка Mex Player v${data.latest_version}`
        : `Доступно обновление v${data.latest_version}`;
      if (bSub) bSub.textContent = needsLegacyReinstall
        ? 'Сначала удалите старую версию — ключ подписи изменился.'
        : window.MexAndroid
        ? 'Откроется загрузка APK; после неё запустите файл и выберите «Установить»'
        : 'Нажмите «Обновить» — плеер скачает новую версию и перезапустится';
      if (banner) banner.style.display = 'flex';
      if (manual) {
        showToast(`Найдено обновление v${data.latest_version}!`, 'fa-solid fa-cloud-arrow-down');
      }
    } else {
      if (btnInstall) btnInstall.style.display = 'none';
      if (statusEl) {
        statusEl.textContent = `Установлена последняя версия (v${data.current_version}).`;
      }
      if (manual) {
        showToast(`У вас уже последняя версия v${data.current_version}`, 'fa-solid fa-circle-check');
      }
    }
  } catch (_) {
    if (manual) {
      if (statusEl) statusEl.textContent = 'Ошибка соединения при проверке обновлений.';
      showToast('Ошибка проверки обновлений', 'fa-solid fa-triangle-exclamation');
    }
  } finally {
    if (btnCheck) btnCheck.disabled = false;
  }
}

async function installAppUpdate() {
  if (isInstallingUpdate) return;
  if (!latestUpdateInfo || !latestUpdateInfo.download_url) {
    await checkForAppUpdates(true);
    if (!latestUpdateInfo || !latestUpdateInfo.download_url) return;
  }

  const dlUrl = latestUpdateInfo.download_url;
  const ver = latestUpdateInfo.latest_version || '';

  if (window.MexAndroid && isVersionOlderThan(latestUpdateInfo.current_version, '1.9.6')) {
    openModal('legacyAndroidUpdateModal');
    return;
  }

  if (window.MexAndroid && window.MexAndroid.openExternalUrl) {
    dismissUpdateBanner();
    showToast(`Открываем загрузку Mex Player v${ver}...`, 'fa-solid fa-cloud-arrow-down');
    window.MexAndroid.openExternalUrl(dlUrl);
    return;
  }

  isInstallingUpdate = true;
  const btnInstall = document.getElementById('btnInstallUpdate');
  const btnBanner = document.getElementById('btnBannerInstall');
  if (btnInstall) { btnInstall.disabled = true; btnInstall.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Загрузка...'; }
  if (btnBanner) { btnBanner.disabled = true; btnBanner.textContent = 'Загрузка...'; }
  showToast(`Скачиваем Mex Player v${ver} с GitHub...`, 'fa-solid fa-cloud-arrow-down');

  try {
    const res = await fetch(`${LOCAL_API_BASE}/api/install_update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ download_url: dlUrl })
    });
    const data = await res.json();
    if (data && data.ok) {
      showToast('Обновление загружено! Перезапуск Mex Player...', 'fa-solid fa-circle-check');
    } else {
      throw new Error((data && data.error) || 'update_failed');
    }
  } catch (_) {
    isInstallingUpdate = false;
    if (btnInstall) { btnInstall.disabled = false; btnInstall.innerHTML = `<i class="fa-solid fa-download"></i> Обновить до v${ver}`; }
    if (btnBanner) { btnBanner.disabled = false; btnBanner.textContent = 'Обновить'; }
    showToast('Не удалось автообновить — откройте релиз на GitHub', 'fa-solid fa-triangle-exclamation');
  }
}

function isVersionOlderThan(version, minimum) {
  const parse = (value) => String(value || '').split('.').map(part => parseInt(part, 10) || 0);
  const current = parse(version);
  const required = parse(minimum);
  for (let i = 0; i < Math.max(current.length, required.length); i++) {
    const a = current[i] || 0;
    const b = required[i] || 0;
    if (a !== b) return a < b;
  }
  return false;
}

function openLatestAndroidApk() {
  const url = 'https://github.com/Mextrim/Mex-Player-VK/releases/latest/download/MexPlayer-Android.apk';
  closeModal('legacyAndroidUpdateModal');
  if (window.MexAndroid && window.MexAndroid.openExternalUrl) {
    window.MexAndroid.openExternalUrl(url);
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

// --- Android Native Perks (Shake, Keep Screen On, Haptic, Material You, Share, Battery, Swipe Gestures) ---
let androidPerks = { shakeToSkip: false, keepScreenOn: false, haptic: true, materialYou: false };

function applyMaterialYouAccent(enabled) {
  const root = document.documentElement;
  if (!enabled) {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-gradient');
    root.style.removeProperty('--accent-glow');
    root.style.removeProperty('--border-active');
    return;
  }
  if (window.MexAndroid && window.MexAndroid.getDynamicAccentColor) {
    try {
      const hex = String(window.MexAndroid.getDynamicAccentColor() || '').trim();
      if (hex && hex.startsWith('#') && hex.length === 7) {
        root.style.setProperty('--accent', hex);
        root.style.setProperty('--accent-gradient', `linear-gradient(135deg, ${hex} 0%, color-mix(in srgb, ${hex} 72%, #7c3aed) 100%)`);
        root.style.setProperty('--accent-glow', `color-mix(in srgb, ${hex} 42%, transparent)`);
        root.style.setProperty('--border-active', `color-mix(in srgb, ${hex} 50%, transparent)`);
      }
    } catch (_) {}
  }
}

function hapticTick() {
  try {
    if (window.MexAndroid && window.MexAndroid.vibrateTick && androidPerks.haptic !== false) {
      window.MexAndroid.vibrateTick();
    }
  } catch (_) {}
}

function initAndroidPerks() {
  try {
    const saved = JSON.parse(safeStorage.get('vkplayer_android_perks') || 'null');
    if (saved && typeof saved === 'object') {
      androidPerks = { ...androidPerks, ...saved };
    }
  } catch (_) {}
  const elShake = document.getElementById('setAndroidShake');
  const elKeep = document.getElementById('setAndroidKeepScreen');
  const elHap = document.getElementById('setAndroidHaptic');
  const elMy = document.getElementById('setAndroidMaterialYou');
  if (elShake) elShake.checked = !!androidPerks.shakeToSkip;
  if (elKeep) elKeep.checked = !!androidPerks.keepScreenOn;
  if (elHap) elHap.checked = androidPerks.haptic !== false;
  if (elMy) elMy.checked = !!androidPerks.materialYou;

  if (window.MexAndroid) {
    try {
      if (window.MexAndroid.setShakeToSkip) window.MexAndroid.setShakeToSkip(!!androidPerks.shakeToSkip);
      if (window.MexAndroid.setKeepScreenOn) window.MexAndroid.setKeepScreenOn(!!androidPerks.keepScreenOn);
      if (window.MexAndroid.setHapticEnabled) window.MexAndroid.setHapticEnabled(androidPerks.haptic !== false);
      if (androidPerks.materialYou) applyMaterialYouAccent(true);
    } catch (_) {}
  }
}

function updateAndroidPerk(key, val) {
  androidPerks[key] = !!val;
  safeStorage.set('vkplayer_android_perks', JSON.stringify(androidPerks));
  if (key === 'materialYou') {
    applyMaterialYouAccent(!!val);
    hapticTick();
    showToast(val ? 'Material You: цвет обоев применён!' : 'Восстановлен цвет выбранной темы', 'fa-solid fa-palette');
    return;
  }
  if (window.MexAndroid) {
    try {
      if (key === 'shakeToSkip' && window.MexAndroid.setShakeToSkip) {
        window.MexAndroid.setShakeToSkip(!!val);
        showToast(val ? 'Встряхивание включено — потрясите телефон для смены трека' : 'Встряхивание отключено', 'fa-solid fa-bolt');
      } else if (key === 'keepScreenOn' && window.MexAndroid.setKeepScreenOn) {
        window.MexAndroid.setKeepScreenOn(!!val);
        showToast(val ? 'Режим «Не гасить экран» включён' : 'Режим «Не гасить экран» выключен', 'fa-solid fa-sun');
      } else if (key === 'haptic' && window.MexAndroid.setHapticEnabled) {
        window.MexAndroid.setHapticEnabled(!!val);
        if (val) hapticTick();
      }
    } catch (_) {}
  }
}

function openAndroidBatterySettings() {
  if (window.MexAndroid && window.MexAndroid.openBatterySettings) {
    window.MexAndroid.openBatterySettings();
  }
}

function shareCurrentTrack() {
  if (!currentTrack) return;
  hapticTick();
  const isRadio = isCurrentTrackRadio();
  const text = isRadio
    ? `Слушаю радио «${currentTrack.title}» в Mex Player`
    : `Слушаю «${currentTrack.artist} — ${currentTrack.title}» в Mex Player`;
  if (window.MexAndroid && window.MexAndroid.shareTrack) {
    window.MexAndroid.shareTrack(currentTrack.title || 'Mex Player', text);
  } else if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(() => showToast('Скопировано в буфер обмена', 'fa-solid fa-share-nodes')).catch(() => {});
  }
}

function toggleCurrentCache() {
  if (!currentTrack || isCurrentTrackRadio()) return;
  hapticTick();
  toggleCacheTrack(null, currentTrack, document.getElementById('btnNpCache')).then(() => {
    updateNowPlayingOverlay();
  });
}

function bindAndroidSwipeGestures() {
  const attachHorizontalSwipe = (el, allowDownClose = false) => {
    if (!el || el.dataset.swipeBound) return;
    el.dataset.swipeBound = '1';
    let sx = 0, sy = 0, tracking = false;
    el.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      if (e.target.closest('.seekbar-container') || e.target.closest('input') || e.target.closest('button')) return;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      tracking = true;
    }, { passive: true });
    el.addEventListener('touchend', (e) => {
      if (!tracking || !e.changedTouches || !e.changedTouches[0]) return;
      tracking = false;
      const dx = e.changedTouches[0].clientX - sx;
      const dy = e.changedTouches[0].clientY - sy;
      if (allowDownClose && dy > 85 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        hapticTick();
        toggleNowPlayingView(false);
        return;
      }
      if (Math.abs(dx) > 58 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        if (dx < 0) nextTrack();
        else prevTrack();
      }
    }, { passive: true });
  };

  attachHorizontalSwipe(document.querySelector('.player-bar'), false);
  attachHorizontalSwipe(document.getElementById('nowPlayingOverlay'), true);
}

// Keep AudioContext & HTML5 <audio> playing seamlessly when Android screen locks
window.ensureBgAudioAlive = function() {
  if (!isPlaying || !currentTrack) return;
  try {
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    if (audio && audio.paused && audio.src) {
      audio.play().catch(() => {});
    }
  } catch (_) {}
};

document.addEventListener('visibilitychange', () => {
  if (document.hidden && isPlaying) {
    window.ensureBgAudioAlive();
    setTimeout(window.ensureBgAudioAlive, 250);
    setTimeout(window.ensureBgAudioAlive, 900);
  }
});

// Background watchdog for Android lock-screen playback & track-end safety net
setInterval(() => {
  if (!isPlaying || !currentTrack) return;
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  if ((window.MexAndroid || document.body.classList.contains('android-app'))
      && !isCurrentTrackRadio() && audio && audio.duration && isFinite(audio.duration)
      && audio.duration > 5 && audio.currentTime >= audio.duration - 0.3) {
    if (repeatMode === 2) {
      audio.currentTime = 0;
      audio.play().catch(() => {});
    } else if (repeatMode === 1 || isShuffle || currentIndex < currentPlaylist.length - 1) {
      nextTrack();
    }
  }
}, 2500);

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}
