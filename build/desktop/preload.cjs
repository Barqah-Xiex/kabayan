const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kabayanDesktop', {
  platform: process.platform,
  minimize: () => ipcRenderer.send('kabayan:win-minimize'),
  toggleMaximize: () => ipcRenderer.send('kabayan:win-toggle-maximize'),
  close: () => ipcRenderer.send('kabayan:win-close'),
  isMaximized: () => ipcRenderer.invoke('kabayan:win-is-maximized'),
  onMaximizeChange: (cb) => {
    const handler = (_e, v) => cb(v);
    ipcRenderer.on('kabayan:win-maximize-changed', handler);
    return () => ipcRenderer.removeListener('kabayan:win-maximize-changed', handler);
  },
  checkUpdate: () => ipcRenderer.invoke('kabayan:check-update'),
  installUpdate: () => ipcRenderer.invoke('kabayan:install-update'),
  updateState: () => ipcRenderer.invoke('kabayan:update-state'),
  onUpdateProgress: (cb) => {
    const handler = (_e, v) => cb(v);
    ipcRenderer.on('kabayan:update-progress', handler);
    return () => ipcRenderer.removeListener('kabayan:update-progress', handler);
  },
  clipboardWrite: (text) => ipcRenderer.invoke('kabayan:clipboard-write', text),
  clipboardRead: () => ipcRenderer.invoke('kabayan:clipboard-read'),
});
