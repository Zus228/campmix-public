const { app, BrowserWindow, ipcMain, dialog, protocol, net } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const Store = require('./lib/store');
const { renderInfiniteMix } = require('./lib/ffmpegRender');

const store = new Store();

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'campmix-file',
    privileges: { standard: true, supportFetchAPI: true, stream: true, bypassCSP: true, corsEnabled: true }
  }
]);

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#14151a',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  if (!app.isPackaged) {
    mainWindow.webContents.on('console-message', (_evt, level, message, line, sourceId) => {
      console.log(`[renderer] ${message} (${path.basename(sourceId || '')}:${line})`);
    });
  }
}

app.whenReady().then(() => {
  protocol.handle('campmix-file', (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'local' || url.username || url.password || url.search || url.hash) {
        return new Response('Not found', { status: 404 });
      }
      const filePath = decodeURIComponent(url.pathname.slice(1));
      if (!path.isAbsolute(filePath)) {
        return new Response('Not found', { status: 404 });
      }
      return net.fetch(pathToFileURL(filePath).toString());
    } catch (err) {
      return new Response('Not found', { status: 404 });
    }
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---------- IPC: library / settings persistence ----------

ipcMain.handle('store:getAll', () => store.getAll());
ipcMain.handle('store:setAll', (_evt, data) => {
  store.setAll(data);
  return true;
});

// ---------- IPC: file dialogs ----------

ipcMain.handle('dialog:importTracks', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Добавить треки',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Аудио', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'aiff'] }
    ]
  });
  if (result.canceled) return [];
  return result.filePaths.map((p) => ({ filePath: p, name: path.basename(p, path.extname(p)) }));
});

ipcMain.handle('dialog:chooseExportFile', async (_evt, { defaultName, format }) => {
  const extMap = { mp3: 'mp3', wav: 'wav', m4a: 'm4a', flac: 'flac' };
  const ext = extMap[format] || 'mp3';
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Экспортировать бесконечный микс',
    defaultPath: `${defaultName || 'campmix-loop'}.${ext}`,
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }]
  });
  if (result.canceled) return null;
  return result.filePath;
});

// ---------- IPC: rendering ----------

// Patch 2.0 documented this as a known gap rather than fixing it — closing
// it now: without this, two overlapping renderInfiniteMix calls (which
// nothing in the renderer strictly prevents if it's ever driven
// programmatically, e.g. by the debug hook) would race in the same temp
// work directory and corrupt each other's intermediate files.
let exportInProgress = false;
ipcMain.handle('render:infiniteMix', async (evt, options) => {
  if (exportInProgress) {
    return { ok: false, error: 'Уже идёт другой экспорт — дождитесь его завершения.' };
  }
  exportInProgress = true;
  const sender = evt.sender;
  try {
    const outPath = await renderInfiniteMix(options, (progress) => {
      if (!sender.isDestroyed()) sender.send('render:progress', progress);
    });
    return { ok: true, outPath };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  } finally {
    exportInProgress = false;
  }
});

ipcMain.handle('fs:fileExists', (_evt, filePath) => {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
});

// ---------- IPC: library export/import (Patch 2.9.9.9) ----------
// A portable manifest of tracks + moods (+ optionally settings/EQ), so
// starting a new "Патч N.N" folder — which, by the project's own standing
// convention, always gets a brand-new, empty app-data store — doesn't mean
// re-assigning every track's mood and hotkey from scratch. Only the JSON
// manifest travels, not the audio files themselves: file paths are shared
// across patches on the same machine (each patch is a separate app-data
// folder, but they all point at the same original audio files on disk), so
// re-bundling gigabytes of audio would be pure overhead for the common case
// this feature actually serves — moving forward to a new patch, not to a
// new machine. A track whose file truly isn't there any more on import is
// still added (so its mood/hotkey isn't silently lost) and flagged, the
// same way any other unplayable track already is.

ipcMain.handle('dialog:chooseLibraryExportPath', async (_evt, defaultName) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Экспортировать библиотеку',
    defaultPath: `${defaultName || 'campmix-library'}.campmixlib.json`,
    filters: [{ name: 'Библиотека CampMix', extensions: ['json'] }]
  });
  if (result.canceled) return null;
  return result.filePath;
});

ipcMain.handle('dialog:chooseLibraryImportFile', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Импортировать библиотеку',
    properties: ['openFile'],
    filters: [{ name: 'Библиотека CampMix', extensions: ['json'] }]
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('fs:writeTextFile', (_evt, { filePath, content }) => {
  fs.writeFileSync(filePath, content, 'utf-8');
  return true;
});

ipcMain.handle('fs:readTextFile', (_evt, filePath) => fs.readFileSync(filePath, 'utf-8'));

// ---------- IPC: audio output devices (Patch 2.9.9.9) ----------
// Enumerating and labeling audio devices is a renderer-side (Web platform)
// API (navigator.mediaDevices), not something the main process has any
// special access to — nothing needed here beyond what's already exposed.
