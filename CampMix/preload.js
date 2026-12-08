const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('campmix', {
  getAll: () => ipcRenderer.invoke('store:getAll'),
  setAll: (data) => ipcRenderer.invoke('store:setAll', data),

  importTracks: () => ipcRenderer.invoke('dialog:importTracks'),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  chooseExportFile: (opts) => ipcRenderer.invoke('dialog:chooseExportFile', opts),
  fileExists: (filePath) => ipcRenderer.invoke('fs:fileExists', filePath),

  renderInfiniteMix: (options) => ipcRenderer.invoke('render:infiniteMix', options),
  onRenderProgress: (cb) => {
    const listener = (_evt, progress) => cb(progress);
    ipcRenderer.on('render:progress', listener);
    return () => ipcRenderer.removeListener('render:progress', listener);
  },

  chooseLibraryExportPath: (defaultName) => ipcRenderer.invoke('dialog:chooseLibraryExportPath', defaultName),
  chooseLibraryImportFile: () => ipcRenderer.invoke('dialog:chooseLibraryImportFile'),
  writeTextFile: (filePath, content) => ipcRenderer.invoke('fs:writeTextFile', { filePath, content }),
  readTextFile: (filePath) => ipcRenderer.invoke('fs:readTextFile', filePath),

  // Keep the native path out of the URL authority. Chromium rejects an
  // encoded Windows drive path as a host name.
  toFileUrl: (filePath) => `campmix-file://local/${encodeURIComponent(filePath)}`
});
