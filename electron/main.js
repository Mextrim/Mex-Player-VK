const { app, BrowserWindow, ipcMain, shell, globalShortcut, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn } = require('child_process');

let mainWindow = null;
let coreProcess = null;
let tray = null;
let isQuitting = false;

const CORE_PORT = 37456;
const APP_DIR = path.resolve(__dirname, '..');
const LOG_FILE = path.join(os.tmpdir(), 'mexplayer_shell.log');
const APP_ICON_ICO = path.join(APP_DIR, 'ui', 'icon.ico');
const APP_ICON_PNG = path.join(APP_DIR, 'ui', 'logo.png');

function loadAppIcon(forTray = false) {
  const candidates = forTray ? [APP_ICON_ICO, APP_ICON_PNG] : [APP_ICON_PNG, APP_ICON_ICO];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) {
        return forTray && p.endsWith('.png')
          ? img.resize({ width: 32, height: 32, quality: 'best' })
          : img;
      }
    }
  }
  return null;
}

if (typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId('com.mexplayer.app');
}

// Log uncaught errors to temp directory to keep program folder clean
process.on('uncaughtException', (err) => {
  try {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] Uncaught: ${err.stack || err}\n`);
  } catch (_) {}
  console.error('[Mex Player Uncaught]', err);
});
process.on('unhandledRejection', (reason) => {
  try {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] Rejection: ${reason}\n`);
  } catch (_) {}
  console.error('[Mex Player Rejection]', reason);
});

// Helper to check if local audio core HTTP server is already running and up-to-date
function checkCoreServerHealth() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${CORE_PORT}/api/health`, { timeout: 1000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const requiredFeatures = ['vk_search', 'audio_proxy', 'mp3_download'];
          const healthy = !!(parsed && parsed.ok && Array.isArray(parsed.features)
            && requiredFeatures.every(feature => parsed.features.includes(feature)));
          resolve({
            up: res.statusCode === 200,
            healthy,
          });
        } catch (_) {
          resolve({ up: res.statusCode === 200, healthy: false });
        }
      });
    });
    req.on('error', () => resolve({ up: false, healthy: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ up: false, healthy: false });
    });
  });
}

// Spawn Audio Core if needed (replacing stale core instances that lack current endpoints)
async function ensureCoreDaemon() {
  const status = await checkCoreServerHealth();
  if (status.up && status.healthy) {
    console.log('[Mex Player] Audio Core is already running on port', CORE_PORT);
    return;
  }

  if (status.up && !status.healthy) {
    console.warn('[Mex Player] Stale Audio Core detected on port', CORE_PORT, '- restarting...');
    try {
      spawn('taskkill', ['/im', 'VKPlayer.exe', '/f'], { windowsHide: true });
      await new Promise(r => setTimeout(r, 400));
    } catch (_) {}
  }

  // Find core executable
  const possiblePaths = [
    path.join(APP_DIR, 'VKPlayer.exe'),
    path.join(APP_DIR, 'target', 'release', 'vkplayer.exe'),
    path.join(APP_DIR, 'target', 'debug', 'vkplayer.exe'),
  ];

  let exePath = possiblePaths.find(p => fs.existsSync(p));
  if (!exePath) {
    console.warn('[Mex Player] Could not find VKPlayer.exe.');
    return;
  }

  console.log(`[Mex Player] Spawning Audio Core daemon: ${exePath} --core`);
  coreProcess = spawn(exePath, ['--core'], {
    cwd: APP_DIR,
    detached: false,
    stdio: 'ignore',
    windowsHide: true,
  });

  coreProcess.on('error', (err) => {
    console.error('[Mex Player] Failed to start Audio Core daemon:', err);
  });

  // Give core server a moment to bind to port
  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 250));
    const check = await checkCoreServerHealth();
    if (check.up && check.healthy) {
      console.log('[Mex Player] Audio Core daemon started and responding.');
      break;
    }
  }
}

// Forward JSON data to local HTTP API
function postToCore(endpoint, payload) {
  const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const req = http.request({
    hostname: '127.0.0.1',
    port: CORE_PORT,
    path: endpoint,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
    },
    timeout: 2000,
  });
  req.on('error', () => {});
  req.write(data);
  req.end();
}

function createWindow() {
  const winIcon = loadAppIcon(false);
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    frame: false,
    backgroundColor: '#0c0d14',
    title: 'Mex Player',
    icon: winIcon || APP_ICON_PNG,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      webSecurity: false, // Allows cross-origin audio streaming for VK Music & Radio streams
      autoplayPolicy: 'no-user-gesture-required',
      contextIsolation: false,
      nodeIntegration: false,
    },
  });

  if (winIcon) {
    mainWindow.setIcon(winIcon);
  }

  const indexPath = path.join(APP_DIR, 'ui', 'index.html');
  mainWindow.loadFile(indexPath);

  // Window title updates
  mainWindow.on('page-title-updated', (e) => e.preventDefault());

  // F12 to toggle DevTools
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'F12' && input.type === 'keyDown') {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  // Handle external links safely
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Ensure closing window quits app cleanly
  mainWindow.on('close', (e) => {
    isQuitting = true;
    app.quit();
  });

  mainWindow.on('maximize', () => {
    if (mainWindow) mainWindow.webContents.send('core-event', { type: 'window_maximize_change', isMaximized: true });
  });
  mainWindow.on('unmaximize', () => {
    if (mainWindow) mainWindow.webContents.send('core-event', { type: 'window_maximize_change', isMaximized: false });
  });

  // Native Download notification handler
  mainWindow.webContents.session.on('will-download', (event, item) => {
    item.once('done', (event, state) => {
      if (state === 'completed' && Notification.isSupported()) {
        new Notification({
          title: 'Скачивание завершено',
          body: `Файл сохранен: ${item.getFilename()}`,
        }).show();
      }
    });
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Create System Tray with Mex Player logo
function setupTray() {
  try {
    let trayIcon = fs.existsSync(APP_ICON_ICO) ? APP_ICON_ICO : loadAppIcon(true);
    if (!trayIcon) {
      trayIcon = nativeImage.createFromBuffer(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAA9SURBVDhPY/wPBAwUACYGkgEzAwPDAwYGIACx0f//Dw8Y0AEYmRkwXQMDgwgDG4BFAxYDGJgZMAzAZcDMAAD9aRL2vT+3twAAAABJRU5ErkJggg==',
          'base64'
        )
      );
    }

    tray = new Tray(trayIcon);
    tray.setToolTip('Mex Player');

    const contextMenu = Menu.buildFromTemplate([
      { label: '🎵 Mex Player', enabled: false },
      { type: 'separator' },
      {
        label: '⏯️ Воспроизведение / Пауза',
        click: () => mainWindow && mainWindow.webContents.send('player-action', 'toggle_play'),
      },
      {
        label: '⏭️ Следующий трек',
        click: () => mainWindow && mainWindow.webContents.send('player-action', 'next_track'),
      },
      {
        label: '⏮️ Предыдущий трек',
        click: () => mainWindow && mainWindow.webContents.send('player-action', 'prev_track'),
      },
      { type: 'separator' },
      {
        label: '🗔 Показать плеер',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: '❌ Выход',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);

    tray.setContextMenu(contextMenu);
    tray.on('double-click', () => {
      if (mainWindow) {
        mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show();
      }
    });
  } catch (err) {
    console.warn('[Mex Player] Could not setup system tray:', err.message);
  }
}

// Register Global Media Keys
function setupMediaKeys() {
  try {
    globalShortcut.register('MediaPlayPause', () => {
      if (mainWindow) mainWindow.webContents.send('player-action', 'toggle_play');
    });
    globalShortcut.register('MediaNextTrack', () => {
      if (mainWindow) mainWindow.webContents.send('player-action', 'next_track');
    });
    globalShortcut.register('MediaPreviousTrack', () => {
      if (mainWindow) mainWindow.webContents.send('player-action', 'prev_track');
    });
    globalShortcut.register('MediaStop', () => {
      if (mainWindow) mainWindow.webContents.send('player-action', 'toggle_play');
    });
  } catch (e) {
    console.warn('[Mex Player] Global media shortcuts notice:', e.message);
  }
}

// Poll Audio Core for Discord status every 3 seconds
function startDiscordStatusPoller() {
  setInterval(() => {
    if (!mainWindow) return;
    const req = http.get(`http://127.0.0.1:${CORE_PORT}/api/discord`, { timeout: 2000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed && mainWindow) {
            mainWindow.webContents.send('core-event', {
              type: 'discord_status',
              connected: !!parsed.connected,
              enabled: parsed.enabled,
            });
          }
        } catch (_) {}
      });
    });
    req.on('error', () => {});
  }, 3000);
}

// IPC Handlers
ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window-maximize', () => {
  if (mainWindow) {
    mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
  }
});

ipcMain.on('window-close', () => {
  isQuitting = true;
  if (mainWindow) mainWindow.destroy();
  app.quit();
});

ipcMain.handle('window-is-maximized', () => {
  return mainWindow ? mainWindow.isMaximized() : false;
});

ipcMain.on('open-external', (event, url) => {
  if (url) shell.openExternal(url);
});

ipcMain.on('open-path', (event, targetPath) => {
  shell.openPath(targetPath || APP_DIR);
});

ipcMain.on('notify-track', (event, { title, artist }) => {
  if (Notification.isSupported()) {
    new Notification({
      title: title || 'Mex Player',
      body: artist ? `Исполнитель: ${artist}` : 'Сейчас играет',
      silent: true,
    }).show();
  }
});

// Bridge messages from app.js ipcSend(...)
ipcMain.on('ipc-message', (event, msg) => {
  if (!msg) return;

  const action = msg.action || msg.type;
  switch (action) {
    case 'minimize':
      if (mainWindow) mainWindow.minimize();
      break;
    case 'maximize':
      if (mainWindow) mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
      break;
    case 'close':
      isQuitting = true;
      if (mainWindow) mainWindow.destroy();
      app.quit();
      break;
    case 'drag':
      // Handled natively by CSS -webkit-app-region: drag
      break;
    case 'open_url':
      if (msg.url) shell.openExternal(msg.url);
      break;
    case 'open_folder':
      shell.openPath(APP_DIR);
      break;
    case 'set_title':
      if (mainWindow && msg.title) mainWindow.setTitle(msg.title);
      break;
    case 'track_state':
    case 'set_track':
      postToCore('/api/set_track', msg);
      break;
    case 'toggle_discord_rpc':
      postToCore('/api/discord/toggle', msg);
      break;
    case 'set_discord_client_id':
      postToCore('/api/discord/client_id', msg);
      break;
    case 'start_radio_metadata':
      postToCore('/api/start_radio_metadata', msg);
      break;
    case 'stop_radio_metadata':
      postToCore('/api/stop_radio_metadata', {});
      break;
    case 'log':
      postToCore('/api/log', msg.log || '');
      break;
    case 'save_token':
      postToCore('/api/save_token', msg);
      break;
    case 'disconnect_vk':
      postToCore('/api/disconnect_vk', {});
      break;
    case 'fetch_vk_tracks':
      postToCore('/api/fetch_vk_tracks', {});
      break;
    case 'open_vk_login':
      shell.openExternal("https://oauth.vk.com/authorize?client_id=6463690&scope=1073737727&redirect_uri=https://oauth.vk.com/blank.html&display=page&response_type=token&revoke=1");
      break;
    case 'toggle_mini_player':
      if (mainWindow) {
        if (msg.mini) {
          mainWindow.setMinimumSize(360, 130);
          mainWindow.setSize(380, 140);
          mainWindow.setAlwaysOnTop(true);
        } else {
          mainWindow.setMinimumSize(960, 600);
          mainWindow.setSize(1240, 820);
          mainWindow.setAlwaysOnTop(false);
        }
      }
      break;
    case 'save_track':
      if (msg.url && mainWindow) {
        mainWindow.webContents.downloadURL(msg.url);
      }
      break;
    case 'get_local_music':
    case 'scan_local_music':
      http.get(`http://127.0.0.1:${CORE_PORT}/api/local_music`, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed && mainWindow) {
              mainWindow.webContents.send('core-event', parsed);
            }
          } catch (_) {}
        });
      }).on('error', () => {});
      break;
    default:
      break;
  }
});

// App Lifecycle
app.whenReady().then(async () => {
  await ensureCoreDaemon();
  createWindow();
  setupTray();
  setupMediaKeys();
  startDiscordStatusPoller();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (coreProcess && coreProcess.pid) {
    console.log('[Mex Player] Terminating Audio Core daemon...');
    try {
      spawn('taskkill', ['/pid', coreProcess.pid.toString(), '/f', '/t'], { windowsHide: true });
    } catch (_) {
      coreProcess.kill();
    }
    coreProcess = null;
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
