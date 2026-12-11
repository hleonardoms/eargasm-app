// window.eargasm on top of Tauri's IPC (replaces the Electron preload).
(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const listening = [];

  window.eargasm = {
    send: (cmd) => invoke('engine_send', { cmd }),
    onMessage: (fn) => listening.push(listen('engine:message', (e) => fn(e.payload))),
    // Wait for the listeners first so no engine event sent at startup is missed.
    loadSettings: async () => {
      await Promise.all(listening);
      return invoke('settings_load');
    },
    saveSettings: (settings) => invoke('settings_save', { settings }),
    openPrivacySettings: (pane) => invoke('open_privacy', { pane }),
  };
})();
