const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('eargasm', {
  send: (cmd) => ipcRenderer.send('engine:send', cmd),
  onMessage: (fn) => ipcRenderer.on('engine:message', (_e, msg) => fn(msg)),
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (settings) => ipcRenderer.send('settings:save', settings),
  openPrivacySettings: (pane) => ipcRenderer.send('open:privacy', pane),
});
