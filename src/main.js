const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, systemPreferences } = require('electron');
const { spawn } = require('child_process');
const readline = require('readline');
const path = require('path');
const fs = require('fs');

const enginePath = app.isPackaged
  ? path.join(process.resourcesPath, 'eargasm-engine')
  : path.join(__dirname, '..', 'native', 'build', 'eargasm-engine');
const settingsPath = path.join(app.getPath('userData'), 'settings.json');

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let restartDelay = 500;

// Last commands sent, replayed if the engine process has to be restarted. Each command
// is stored under its slot; start/stop share one so only the latest intent is replayed.
const REPLAY_SLOTS = {
  eq: 'eq', start: 'run', stop: 'run',
  micEq: 'micEq', micComp: 'micComp', micClean: 'micClean', micMonitor: 'micMonitor', micStart: 'micRun', micStop: 'micRun',
};
const lastCommands = {};

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch {
    return null;
  }
}

function saveSettings(settings) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
}

function toRenderer(msg) {
  if (win && !win.isDestroyed()) win.webContents.send('engine:message', msg);
}

function writeEngine(cmd) {
  if (engine && engine.stdin.writable) engine.stdin.write(JSON.stringify(cmd) + '\n');
}

function sendToEngine(cmd) {
  const slot = REPLAY_SLOTS[cmd.cmd];
  if (slot) lastCommands[slot] = cmd;
  if (cmd.cmd === 'buffer' && lastCommands.run?.cmd === 'start') lastCommands.run.bufferFrames = cmd.frames;
  if (cmd.cmd === 'micBuffer' && lastCommands.micRun?.cmd === 'micStart') lastCommands.micRun.bufferFrames = cmd.frames;
  writeEngine(cmd);
  if (cmd.cmd === 'eq') updateTrayMenu(cmd.bypass);
}

function startEngine() {
  if (!fs.existsSync(enginePath)) {
    toRenderer({ type: 'error', message: `No se encontró el motor de audio en ${enginePath}. Ejecuta "npm run build:native".` });
    return;
  }
  engine = spawn(enginePath, [], { stdio: ['pipe', 'pipe', 'pipe'] });

  readline.createInterface({ input: engine.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.type === 'ready') {
      restartDelay = 500;
      // Configuration first, then the start commands.
      for (const slot of ['eq', 'micEq', 'micComp', 'micClean', 'micMonitor', 'run', 'micRun']) {
        if (lastCommands[slot]) writeEngine(lastCommands[slot]);
      }
    }
    toRenderer(msg);
  });
  engine.stderr.on('data', (d) => console.error('[engine]', d.toString().trim()));

  engine.on('exit', (code, signal) => {
    engine = null;
    if (quitting) return;
    toRenderer({ type: 'error', message: `El motor de audio se detuvo (${signal || code}). Reiniciando…` });
    setTimeout(startEngine, restartDelay);
    restartDelay = Math.min(restartDelay * 2, 10000);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 860,
    minHeight: 600,
    title: 'Eargasm',
    backgroundColor: '#0d0f14',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Closing the window keeps the EQ running from the menu bar.
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

function showWindow() {
  if (!win) createWindow();
  win.show();
  win.focus();
}

function updateTrayMenu(bypass = lastCommands.eq?.bypass) {
  if (!tray) return;
  const running = lastCommands.run?.cmd === 'start';
  tray.setTitle(running && !bypass ? 'EQ ●' : 'EQ ○');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Mostrar Eargasm', click: showWindow },
    { type: 'separator' },
    { label: 'Ecualizador activo', type: 'checkbox', checked: running,
      click: (item) => toRenderer({ type: 'tray', action: item.checked ? 'start' : 'stop' }) },
    { label: 'Bypass', type: 'checkbox', checked: !!bypass,
      click: (item) => toRenderer({ type: 'tray', action: 'bypass', value: item.checked }) },
    { type: 'separator' },
    { label: 'Salir', role: 'quit' },
  ]));
}

ipcMain.handle('settings:load', () => loadSettings());
ipcMain.on('settings:save', (_e, settings) => saveSettings(settings));
ipcMain.on('engine:send', async (_e, cmd) => {
  // Ask for microphone access with the app's own identity before the engine opens the mic.
  if (cmd.cmd === 'micStart' && systemPreferences.getMediaAccessStatus('microphone') !== 'granted') {
    const granted = await systemPreferences.askForMediaAccess('microphone');
    if (!granted) {
      toRenderer({ type: 'error', message: 'Eargasm no tiene permiso de Micrófono. Actívalo en Ajustes del Sistema → Privacidad y seguridad → Micrófono.' });
    }
  }
  sendToEngine(cmd);
  if (cmd.cmd === 'start' || cmd.cmd === 'stop') updateTrayMenu();
});
ipcMain.on('open:privacy', (_e, pane = 'Privacy_AudioCapture') => {
  shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
});

app.whenReady().then(() => {
  // The packaged app takes its icon from the bundle; in development set it on the Dock.
  if (!app.isPackaged) app.dock.setIcon(path.join(__dirname, '..', 'build', 'icon.png'));
  tray = new Tray(nativeImage.createEmpty());
  updateTrayMenu();
  startEngine();
  createWindow();
});

app.on('activate', showWindow);
app.on('window-all-closed', () => {});
app.on('before-quit', () => {
  quitting = true;
  if (engine) {
    writeEngine({ cmd: 'quit' });
    engine.kill('SIGTERM');
  }
});
