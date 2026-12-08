const { ipcRenderer, contextBridge } = require('electron');

// Expose desktop bridge APIs to renderer window
const desktopAPI = {
  isDesktop: true,
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  close: () => ipcRenderer.send('window-close'),
  isMaximized: () => ipcRenderer.invoke('window-is-maximized'),
  openExternal: (url) => ipcRenderer.send('open-external', url),
  openPath: (path) => ipcRenderer.send('open-path', path),
  notify: (data) => ipcRenderer.send('notify-track', data),
  onPlayerAction: (callback) => {
    ipcRenderer.on('player-action', (event, action) => callback(action));
  },
  onCoreEvent: (callback) => {
    ipcRenderer.on('core-event', (event, data) => callback(data));
  }
};

// Emulate window.ipc to maintain full compatibility with app.js
const ipcBridge = {
  postMessage: (msgStr) => {
    try {
      const data = typeof msgStr === 'string' ? JSON.parse(msgStr) : msgStr;
      ipcRenderer.send('ipc-message', data);
    } catch (e) {
      ipcRenderer.send('ipc-message', { type: 'raw', data: msgStr });
    }
  }
};

// Expose safely regardless of contextIsolation mode
try {
  if (process.contextIsolated && contextBridge && contextBridge.exposeInMainWorld) {
    contextBridge.exposeInMainWorld('desktopAPI', desktopAPI);
    contextBridge.exposeInMainWorld('ipc', ipcBridge);
  } else {
    window.desktopAPI = desktopAPI;
    window.ipc = ipcBridge;
  }
} catch (_) {
  window.desktopAPI = desktopAPI;
  window.ipc = ipcBridge;
}

// Ensure attached to DOM window as well
window.addEventListener('DOMContentLoaded', () => {
  if (!window.desktopAPI) window.desktopAPI = desktopAPI;
  if (!window.ipc) window.ipc = ipcBridge;

  // Handle global media hotkeys from main process
  ipcRenderer.on('player-action', (event, action) => {
    if (action === 'toggle_play' && typeof window.togglePlay === 'function') {
      window.togglePlay();
    } else if (action === 'next_track' && typeof window.nextTrack === 'function') {
      window.nextTrack();
    } else if (action === 'prev_track' && typeof window.prevTrack === 'function') {
      window.prevTrack();
    }
  });

  // Handle backend core events
  ipcRenderer.on('core-event', (event, data) => {
    if (typeof window.onCoreMessage === 'function') {
      window.onCoreMessage(data);
    }
  });
});
