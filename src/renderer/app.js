/* global FILTER_TYPES, designBiquad, biquadDB */

const COLORS = ['#a78bfa', '#22d3ee', '#34d399', '#fbbf24', '#fb7185', '#60a5fa', '#f472b6', '#a3e635', '#fb923c', '#2dd4bf'];
const F_MIN = 20, F_MAX = 20000;
const DB_RANGE = 18;
const MAX_BANDS = 32;

const band = (type, freq, gain = 0, q = 1) => ({ type, freq, gain, q, enabled: true });
const comp = (threshold, ratio, attack, release, knee, makeup, enabled = true) =>
  ({ enabled, threshold, ratio, attack, release, knee, makeup });
// Noise cleanup: RNNoise denoiser (amount in %) and noise gate (threshold/range in dB).
const clean = (denoise, amount = 100, gate = false, gateThreshold = -50, gateRange = -30) =>
  ({ denoise, amount, gate, gateThreshold, gateRange });

const FLAT_BANDS = [band('lowshelf', 80, 0, 0.707), band('peaking', 250), band('peaking', 1000), band('peaking', 4000), band('highshelf', 10000, 0, 0.707)];

const BUILTIN_PRESETS = {
  'Plano': { preamp: 0, bands: FLAT_BANDS },
  'Graves+': { preamp: -6, bands: [band('lowshelf', 105, 6, 0.707), band('peaking', 60, 2, 1.2), band('peaking', 400, -1, 1)] },
  'Agudos+': { preamp: -5, bands: [band('highshelf', 7000, 5, 0.707), band('peaking', 3200, 1.5, 1)] },
  'Voz / Podcast': { preamp: -3, bands: [band('highpass', 90, 0, 0.707), band('peaking', 250, -2.5, 1), band('peaking', 3000, 3, 1), band('highshelf', 11000, -1.5, 0.707)] },
  'Forma V': { preamp: -5, bands: [band('lowshelf', 120, 5, 0.707), band('peaking', 1000, -3, 0.8), band('highshelf', 8000, 5, 0.707)] },
  'Loudness': { preamp: -6, bands: [band('lowshelf', 80, 6, 0.707), band('highshelf', 10000, 4, 0.707)] },
  'Menos graves': { preamp: 0, bands: [band('lowshelf', 150, -6, 0.707)] },
  // PreSonus Eris E3.5 (gen 1): REW EQ from Erin's Audio Corner Klippel/CEA-2034 data.
  // Assumes rear HF/LF trims at 0 dB and the port open. The first two bands form a
  // 4th-order Butterworth high-pass at 55 Hz (Q 0.541 + 1.307): below that the 3.5" woofer
  // only adds excursion and distortion, while at 80 Hz it costs just ~0.2 dB.
  'Eris E3.5 (Erin)': { preamp: 0, bands: [band('highpass', 55, 0, 0.541), band('highpass', 55, 0, 1.307), band('peaking', 104, -9.9, 2.0), band('peaking', 1061, -4.3, 1.737), band('peaking', 1663, -7.5, 4.133), band('peaking', 3374, -5.5, 1.0), band('peaking', 8149, -9.5, 1.0), band('peaking', 17118, -6.2, 2.999)] },
  // Same review, "DSP suggestion using my recommended settings": port stuffed, rear HF trim
  // at -6 dB and LF trim at +3 dB. Same 55 Hz 24 dB/oct high-pass as above.
  'Eris E3.5 (Erin, puerto tapado)': { preamp: 0, bands: [band('highpass', 55, 0, 0.541), band('highpass', 55, 0, 1.307), band('peaking', 94.5, -7.0, 2.0), band('peaking', 1065, -3.3, 2.054), band('peaking', 1665, -6.7, 4.054), band('peaking', 3130, -3.2, 1.56), band('peaking', 6970, -4.2, 1.182)] },
};

// Voice presets for calls: a high-pass removes rumble and desk thumps, a cut around
// 200-400 Hz removes boxiness, a presence lift around 3 kHz helps intelligibility, and
// the compressor evens out loud and quiet passages.
const MIC_PRESETS = {
  'Plano': { preamp: 0, bands: FLAT_BANDS, comp: comp(-24, 3, 10, 150, 6, 0, false), clean: clean(false) },
  'Voz clara (llamadas)': { preamp: 0, bands: [band('highpass', 90, 0, 0.707), band('peaking', 220, -2.5, 1.2), band('peaking', 3200, 3, 1), band('highshelf', 10000, 1.5, 0.707)], comp: comp(-26, 3, 8, 160, 6, 6), clean: clean(true) },
  'Voz cálida': { preamp: 0, bands: [band('highpass', 70, 0, 0.707), band('lowshelf', 150, 2, 0.707), band('peaking', 400, -2, 1.4), band('peaking', 2800, 1.5, 1), band('highshelf', 9000, -1, 0.707)], comp: comp(-24, 2.5, 12, 200, 8, 5), clean: clean(true, 80) },
  'Locutor / radio': { preamp: 0, bands: [band('highpass', 75, 0, 0.707), band('lowshelf', 120, 3, 0.707), band('peaking', 300, -3, 1.3), band('peaking', 4000, 4, 1), band('highshelf', 10000, 2, 0.707)], comp: comp(-30, 5, 4, 120, 6, 10), clean: clean(true, 100, true, -50, -25) },
  'Sala con ruido': { preamp: 0, bands: [band('highpass', 140, 0, 0.707), band('peaking', 300, -3, 1), band('peaking', 2500, 3, 1), band('lowpass', 9000, 0, 0.707)], comp: comp(-28, 4, 5, 120, 6, 8), clean: clean(true, 100, true, -45, -40) },
};

const CLEAN_PARAMS = [
  { k: 'amount', label: 'Intensidad', min: 0, max: 100, step: 5, unit: '%', group: 'denoise' },
  { k: 'gateThreshold', label: 'Umbral', min: -80, max: -10, step: 1, unit: 'dB', group: 'gate' },
  { k: 'gateRange', label: 'Atenuación', min: -80, max: 0, step: 1, unit: 'dB', group: 'gate' },
];

const COMP_PARAMS = [
  { k: 'threshold', label: 'Umbral', min: -60, max: 0, step: 0.5, unit: 'dB' },
  { k: 'ratio', label: 'Ratio', min: 1, max: 20, step: 0.1, unit: ':1' },
  { k: 'attack', label: 'Ataque', min: 0.5, max: 100, step: 0.5, unit: 'ms' },
  { k: 'release', label: 'Liberación', min: 10, max: 1000, step: 5, unit: 'ms' },
  { k: 'knee', label: 'Rodilla', min: 0, max: 12, step: 0.5, unit: 'dB' },
  { k: 'makeup', label: 'Ganancia', min: 0, max: 24, step: 0.5, unit: 'dB' },
];

// Per-tab configuration: engine commands, presets and the gain range of the side slider.
const CHAINS = {
  system: {
    presets: BUILTIN_PRESETS, defaultPreset: 'Plano', gainRange: [-24, 12], gainLabel: 'PREAMP',
    cmd: { eq: 'eq', start: 'start', stop: 'stop', buffer: 'buffer' },
  },
  mic: {
    presets: MIC_PRESETS, defaultPreset: 'Voz clara (llamadas)', gainRange: [-12, 24], gainLabel: 'GANANCIA',
    cmd: { eq: 'micEq', start: 'micStart', stop: 'micStop', buffer: 'micBuffer' },
  },
};

const state = {
  tab: 'system',
  locked: false,
  system: {
    enabled: true, bypass: false, bands: clone(FLAT_BANDS), preamp: 0,
    preset: 'Plano', presets: {}, outputUID: null, bufferFrames: 512,
  },
  mic: {
    enabled: false, bypass: false, bands: clone(MIC_PRESETS['Voz clara (llamadas)'].bands), preamp: 0,
    comp: clone(MIC_PRESETS['Voz clara (llamadas)'].comp),
    clean: clone(MIC_PRESETS['Voz clara (llamadas)'].clean),
    preset: 'Voz clara (llamadas)', presets: {}, inputUID: null, cableUID: null, bufferFrames: 256,
    monitor: false, monitorGain: 0,
  },
};

const devices = { outputs: [], inputs: [], defaultOutputUID: null, defaultInputUID: null };
const engines = {
  system: { running: false, sampleRate: 48000, latency: null, deviceName: null },
  mic: { running: false, sampleRate: 48000, latency: null, deviceName: null, cableName: null, monitoring: false, denoiseAvailable: true },
};
const spectra = { system: [], mic: [] };
const selectedBand = { system: 0, mic: 0 };
const silentSince = { system: null, mic: null };
const bannerDismissed = { system: false, mic: false };
let micInputPeak = 0;
let grDB = 0;

const $ = (id) => document.getElementById(id);
function clone(v) { return JSON.parse(JSON.stringify(v)); }
function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }
function fmtFreq(f) { return f >= 1000 ? `${+(f / 1000).toFixed(f >= 10000 ? 1 : 2)} kHz` : `${Math.round(f)} Hz`; }
function fmtDB(db) { return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`; }

const cur = () => state[state.tab];
const eng = () => engines[state.tab];
const chain = () => CHAINS[state.tab];
const isMic = () => state.tab === 'mic';
const getSelected = () => selectedBand[state.tab];
const setSelected = (i) => { selectedBand[state.tab] = i; };

// ---------- Engine sync ----------

function eqCommand(tab) {
  const c = state[tab];
  return { cmd: CHAINS[tab].cmd.eq, bands: c.bands, preamp: c.preamp, bypass: c.bypass };
}

function runCommand(tab) {
  const c = state[tab];
  if (!c.enabled) return { cmd: CHAINS[tab].cmd.stop };
  return tab === 'mic'
    ? { cmd: 'micStart', inputUID: c.inputUID, outputUID: c.cableUID, bufferFrames: c.bufferFrames }
    : { cmd: 'start', outputUID: c.outputUID, bufferFrames: c.bufferFrames };
}

const compCommand = () => ({ cmd: 'micComp', ...state.mic.comp });
const cleanCommand = () => ({ cmd: 'micClean', ...state.mic.clean, amount: state.mic.clean.amount / 100 });
const monitorCommand = () => ({ cmd: 'micMonitor', enabled: state.mic.monitor, gain: state.mic.monitorGain });

const eqQueued = new Set();
function pushEQ(tab = state.tab) {
  if (!eqQueued.has(tab)) {
    eqQueued.add(tab);
    requestAnimationFrame(() => {
      eqQueued.delete(tab);
      window.eargasm.send(eqCommand(tab));
      if (tab === 'mic') {
        window.eargasm.send(compCommand());
        window.eargasm.send(cleanCommand());
      }
    });
  }
  scheduleSave();
}

function pushRun(tab = state.tab) {
  window.eargasm.send(runCommand(tab));
  scheduleSave();
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => window.eargasm.saveSettings(state), 300);
}

function changed() {
  const c = cur();
  if (!c.preset.endsWith(' *')) c.preset = `${c.preset} *`;
  renderPresets();
  pushEQ();
  draw();
}

// ---------- Tabs ----------

function setTab(tab) {
  if (state.tab === tab) return;
  state.tab = tab;
  drag = null;
  showTooltip(-1);
  resetMeters();
  renderAll();
  scheduleSave();
}

document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => setTab(btn.dataset.tab)));

// ---------- Toolbar ----------

function renderToolbar() {
  const c = cur(), e = eng();
  document.body.dataset.tab = state.tab;
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === state.tab);
    const t = btn.dataset.tab;
    btn.querySelector('.tab-dot').classList.toggle('on', state[t].enabled && engines[t].running);
  });

  const power = $('power');
  power.classList.toggle('on', c.enabled && e.running);
  power.querySelector('.label').textContent = c.enabled ? (e.running ? 'Activo' : 'Iniciando…') : 'Apagado';
  power.title = isMic() ? 'Activar / desactivar el procesado del micrófono' : 'Activar / desactivar el ecualizador';
  $('bypass').classList.toggle('active', c.bypass);
  $('bypass').title = isMic() ? 'Enviar el micrófono sin procesar (B)' : 'Escuchar sin ecualización (B)';

  const [gMin, gMax] = chain().gainRange;
  for (const el of [$('preampRange'), $('preampValue')]) { el.min = gMin; el.max = gMax; }
  $('preampRange').value = c.preamp;
  $('preampValue').value = c.preamp.toFixed(1);
  $('preampTitle').textContent = chain().gainLabel;

  $('deviceLabel').textContent = isMic() ? 'Entrada' : 'Salida';
  $('buffer').value = String(c.bufferFrames);
  $('buffer').disabled = !c.enabled;
  $('monitor').classList.toggle('active', state.mic.monitor);
  $('monitor').querySelector('.label').textContent = state.mic.monitor
    ? (engines.mic.monitoring ? 'Escuchándome' : 'Escucharme…') : 'Escucharme';
  $('monitorGain').value = state.mic.monitorGain;
  $('compEnabled').checked = state.mic.comp.enabled;

  renderLatency();
  renderStatus();
}

function renderLatency() {
  const c = cur(), e = eng(), l = e.latency;
  const lat = $('latency');
  const label = isMic() ? 'Retardo' : 'Retardo del EQ';
  if (c.enabled && e.running && l) {
    lat.innerHTML = `${label}: <b>≈ ${l.addedMs.toFixed(1)} ms</b>`;
    lat.title = isMic()
      ? [
        `Retardo del micrófono hasta las otras apps: ≈ ${l.addedMs.toFixed(1)} ms`,
        `  · Captura del micrófono: ${l.captureMs.toFixed(1)} ms`,
        `  · Búfer de proceso: ${l.bufferFrames} muestras (${l.bufferMs.toFixed(1)} ms)`,
        `  · Supresión de ruido IA: ${(l.denoiseMs || 0).toFixed(1)} ms`,
        `  · Salida a BlackHole: ${l.outputMs.toFixed(1)} ms`,
        '  · EQ, compresor y puerta: 0 ms',
      ].join('\n')
      : [
        `Retardo añadido por Eargasm: ≈ ${l.addedMs.toFixed(1)} ms`,
        `  · Búfer de proceso: ${l.bufferFrames} muestras (${l.bufferMs.toFixed(1)} ms)`,
        `  · Captura del sistema: ${l.captureMs.toFixed(1)} ms`,
        '  · Filtros EQ (IIR): 0 ms',
        `Latencia de la salida (existe con o sin EQ): ${l.outputMs.toFixed(1)} ms`,
        'Bluetooth puede añadir más retardo que el dispositivo no informa.',
      ].join('\n');
  } else {
    lat.textContent = c.enabled ? '' : `${label}: 0 ms (apagado)`;
    lat.title = '';
  }
}

function renderStatus() {
  const c = cur(), e = eng();
  const status = $('status');
  const rate = `${(e.sampleRate / 1000).toFixed(1)} kHz`;
  const bypass = c.bypass ? ' · BYPASS' : '';
  if (c.enabled && e.running) {
    status.textContent = isMic()
      ? `${e.deviceName} → ${e.cableName} · ${rate}${bypass}`
      : `${e.deviceName} · ${rate}${bypass}`;
  } else if (c.enabled) {
    status.textContent = 'Conectando…';
  } else {
    status.textContent = isMic()
      ? 'Micrófono apagado: las apps reciben el micrófono sin procesar'
      : 'Ecualizador apagado: el audio sale sin procesar';
  }
}

function fillSelect(sel, firstLabel, list, value) {
  sel.innerHTML = '';
  sel.append(new Option(firstLabel, ''));
  for (const d of list) sel.append(new Option(d.name, d.uid));
  if (value && !list.some((d) => d.uid === value)) sel.append(new Option('(desconectado)', value));
  sel.value = value || '';
}

function renderDevices() {
  if (isMic()) {
    const def = devices.inputs.find((d) => d.uid === devices.defaultInputUID);
    fillSelect($('device'), `Micrófono del sistema${def ? ` (${def.name})` : ''}`, devices.inputs, state.mic.inputUID);
  } else {
    const def = devices.outputs.find((d) => d.uid === devices.defaultOutputUID);
    fillSelect($('device'), `Salida del sistema${def ? ` (${def.name})` : ''}`, devices.outputs, state.system.outputUID);
  }
  const cable = devices.outputs.find((d) => /blackhole/i.test(d.name));
  fillSelect($('cable'), cable ? `Automático (${cable.name})` : 'Automático (BlackHole no instalado)',
    devices.outputs, state.mic.cableUID);
}

function allPresets() {
  return { ...chain().presets, ...cur().presets };
}

function renderPresets() {
  const sel = $('preset');
  const c = cur();
  sel.innerHTML = '';
  const group = (label, names) => {
    if (!names.length) return;
    const g = document.createElement('optgroup');
    g.label = label;
    for (const n of names) g.append(new Option(n, n));
    sel.append(g);
  };
  group('Predefinidos', Object.keys(chain().presets));
  group('Mis presets', Object.keys(c.presets));
  if (!allPresets()[c.preset]) sel.append(new Option(c.preset, c.preset));
  sel.value = c.preset;
  $('deletePreset').disabled = state.locked || !c.presets[c.preset];
}

function applyPreset(name) {
  const p = allPresets()[name];
  if (!p) return;
  const c = cur();
  c.bands = clone(p.bands);
  c.preamp = p.preamp;
  if (isMic() && p.comp) c.comp = clone(p.comp);
  if (isMic() && p.clean) c.clean = clone(p.clean);
  c.preset = name;
  setSelected(0);
  renderAll();
  pushEQ();
}

// ---------- Band cards ----------

function renderBands() {
  const wrap = $('bands');
  const c = cur();
  wrap.innerHTML = '';
  c.bands.forEach((b, i) => {
    const color = COLORS[i % COLORS.length];
    const hasGain = FILTER_TYPES[b.type].hasGain;
    const el = document.createElement('div');
    el.className = `band${i === getSelected() ? ' selected' : ''}${b.enabled ? '' : ' disabled'}`;
    el.style.setProperty('--c', color);
    el.innerHTML = `
      <div class="head">
        <span class="name">Banda ${i + 1}</span>
        <label class="switch" title="Activar banda"><input type="checkbox" data-k="enabled" ${b.enabled ? 'checked' : ''}><span></span></label>
        <button class="icon" data-act="del" title="Eliminar banda">✕</button>
      </div>
      <select data-k="type">${Object.entries(FILTER_TYPES).map(([k, t]) => `<option value="${k}" ${k === b.type ? 'selected' : ''}>${t.label}</option>`).join('')}</select>
      <div class="row"><span>Freq</span><input type="number" data-k="freq" min="${F_MIN}" max="${F_MAX}" step="1" value="${Math.round(b.freq)}"></div>
      <div class="row"><span>Gain</span><input type="number" data-k="gain" min="-24" max="24" step="0.1" value="${b.gain.toFixed(1)}" ${hasGain ? '' : 'disabled'}></div>
      <div class="row"><span>Q</span><input type="number" data-k="q" min="0.1" max="30" step="0.05" value="${b.q.toFixed(2)}"></div>`;

    el.addEventListener('mousedown', () => {
      if (state.locked) return;
      if (getSelected() !== i) { setSelected(i); highlightSelected(); draw(); }
    });
    el.querySelector('[data-act=del]').addEventListener('click', (e) => { e.stopPropagation(); removeBand(i); });
    el.querySelectorAll('[data-k]').forEach((input) => {
      const k = input.dataset.k;
      const ev = input.type === 'number' ? 'input' : 'change';
      input.addEventListener(ev, () => {
        if (k === 'enabled') b.enabled = input.checked;
        else if (k === 'type') b.type = input.value;
        else {
          const v = parseFloat(input.value);
          if (!Number.isFinite(v)) return;
          if (k === 'freq') b.freq = clamp(v, F_MIN, F_MAX);
          if (k === 'gain') b.gain = clamp(v, -24, 24);
          if (k === 'q') b.q = clamp(v, 0.1, 30);
        }
        if (k === 'enabled' || k === 'type') renderBands();
        changed();
      });
    });
    wrap.append(el);
  });
  applyLock();
}

// While locked, everything that changes the processing is disabled; power, bypass,
// devices and monitoring stay usable.
function applyLock() {
  const locked = state.locked;
  document.body.classList.toggle('locked', locked);
  const lock = $('lock');
  lock.classList.toggle('on', locked);
  lock.title = locked ? 'Ajustes bloqueados: clic para desbloquear (L)' : 'Bloquear ajustes (L)';
  const controls = [...$('bands').querySelectorAll('input, select, button'), ...$('comp').querySelectorAll('input'),
    ...$('clean').querySelectorAll('input'),
    $('preampRange'), $('preampValue'), $('autoPreamp'), $('preset'), $('savePreset'), $('resetBands')];
  controls.forEach((c) => { c.disabled = locked; });
  $('addBand').disabled = locked || cur().bands.length >= MAX_BANDS;
  $('deletePreset').disabled = locked || !cur().presets[cur().preset];
  if (locked) { drag = null; showTooltip(-1); }
}

function toggleLock() {
  state.locked = !state.locked;
  applyLock();
  scheduleSave();
}
$('lock').addEventListener('click', toggleLock);

function highlightSelected() {
  [...$('bands').children].forEach((el, i) => el.classList.toggle('selected', i === getSelected()));
  $('bands').children[getSelected()]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function syncBandCard(i) {
  const el = $('bands').children[i];
  if (!el) return;
  const b = cur().bands[i];
  el.querySelector('[data-k=freq]').value = Math.round(b.freq);
  el.querySelector('[data-k=gain]').value = b.gain.toFixed(1);
  el.querySelector('[data-k=q]').value = b.q.toFixed(2);
}

function addBand(freq = 1000, gain = 0) {
  const bands = cur().bands;
  if (bands.length >= MAX_BANDS) return;
  bands.push(band('peaking', freq, gain, 1));
  bands.sort((a, b) => a.freq - b.freq);
  setSelected(bands.findIndex((b) => b.freq === freq && b.gain === gain));
  renderBands();
  changed();
}

function removeBand(i) {
  const bands = cur().bands;
  bands.splice(i, 1);
  setSelected(clamp(getSelected(), 0, bands.length - 1));
  renderBands();
  changed();
}

// ---------- Noise cleanup panel ----------

function renderCleanup() {
  const c = state.mic.clean;
  $('denoiseEnabled').checked = c.denoise;
  $('gateEnabled').checked = c.gate;
  for (const p of CLEAN_PARAMS) {
    const wrap = $(p.group === 'denoise' ? 'denoiseParams' : 'gateParams');
    let input = wrap.querySelector(`[data-k=${p.k}]`);
    if (!input) {
      const row = document.createElement('label');
      row.className = 'comp-row';
      row.innerHTML = `
        <span class="comp-label">${p.label}<b data-v="${p.k}"></b></span>
        <input type="range" min="${p.min}" max="${p.max}" step="${p.step}" data-k="${p.k}">`;
      input = row.querySelector('input');
      input.addEventListener('input', () => {
        state.mic.clean[p.k] = parseFloat(input.value);
        syncCleanup();
        changed();
      });
      wrap.append(row);
    }
    input.value = c[p.k];
  }
  syncCleanup();
  applyLock();
}

function syncCleanup() {
  const c = state.mic.clean;
  for (const p of CLEAN_PARAMS) {
    $('clean').querySelector(`[data-v=${p.k}]`).textContent = `${Math.round(c[p.k])} ${p.unit}`;
  }
  $('denoiseParams').classList.toggle('off', !c.denoise || !engines.mic.denoiseAvailable);
  $('gateParams').classList.toggle('off', !c.gate);
  $('denoiseEnabled').title = engines.mic.denoiseAvailable
    ? 'Supresión de ruido con IA (RNNoise)'
    : 'No disponible: el micrófono no funciona a 48 kHz';
}

$('denoiseEnabled').addEventListener('change', (e) => {
  state.mic.clean.denoise = e.target.checked;
  syncCleanup();
  changed();
});
$('gateEnabled').addEventListener('change', (e) => {
  state.mic.clean.gate = e.target.checked;
  syncCleanup();
  changed();
});

// ---------- Compressor panel ----------

function renderCompressor() {
  const wrap = $('compParams');
  const c = state.mic.comp;
  wrap.innerHTML = '';
  for (const p of COMP_PARAMS) {
    const row = document.createElement('label');
    row.className = 'comp-row';
    row.innerHTML = `
      <span class="comp-label">${p.label}<b data-v="${p.k}"></b></span>
      <input type="range" min="${p.min}" max="${p.max}" step="${p.step}" value="${c[p.k]}" data-k="${p.k}">`;
    row.querySelector('input').addEventListener('input', (e) => {
      c[p.k] = parseFloat(e.target.value);
      syncCompValues();
      changed();
    });
    wrap.append(row);
  }
  syncCompValues();
  applyLock();
}

function syncCompValues() {
  const c = state.mic.comp;
  for (const p of COMP_PARAMS) {
    const v = c[p.k];
    const text = p.k === 'ratio' ? `${v.toFixed(1)}${p.unit}` : `${p.k === 'release' ? Math.round(v) : v.toFixed(1)} ${p.unit}`;
    $('compParams').querySelector(`[data-v=${p.k}]`).textContent = text;
  }
  $('comp').classList.toggle('off', !c.enabled);
  drawCompCurve();
}

$('compEnabled').addEventListener('change', (e) => {
  state.mic.comp.enabled = e.target.checked;
  syncCompValues();
  changed();
});

// Static transfer curve of the compressor (input vs output level), with the live input level.
function compOutput(x, c) {
  const over = x - c.threshold;
  const slope = 1 / c.ratio - 1;
  let gr = 0;
  if (c.knee > 0 && Math.abs(over) <= c.knee / 2) gr = (slope * (over + c.knee / 2) ** 2) / (2 * c.knee);
  else if (over > 0) gr = slope * over;
  return x + (c.enabled ? gr + c.makeup : 0);
}

function drawCompCurve() {
  const cv = $('compCurve');
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w) return;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const c = state.mic.comp;
  const toX = (db) => ((db + 60) / 60) * w;
  const toY = (db) => h - ((db + 60) / 60) * h;

  g.strokeStyle = '#262b3b';
  g.lineWidth = 1;
  for (const db of [-48, -36, -24, -12]) {
    g.beginPath(); g.moveTo(toX(db) + 0.5, 0); g.lineTo(toX(db) + 0.5, h); g.stroke();
    g.beginPath(); g.moveTo(0, toY(db) + 0.5); g.lineTo(w, toY(db) + 0.5); g.stroke();
  }
  g.setLineDash([3, 3]);
  g.beginPath(); g.moveTo(0, h); g.lineTo(w, 0); g.stroke();
  g.setLineDash([]);

  if (c.enabled) {
    g.strokeStyle = '#fb923c55';
    g.beginPath(); g.moveTo(toX(c.threshold) + 0.5, 0); g.lineTo(toX(c.threshold) + 0.5, h); g.stroke();
  }

  g.beginPath();
  for (let x = -60; x <= 0; x += 0.5) {
    const y = toY(clamp(compOutput(x, c), -60, 6));
    x === -60 ? g.moveTo(toX(x), y) : g.lineTo(toX(x), y);
  }
  g.strokeStyle = c.enabled ? '#fb923c' : '#5d6379';
  g.lineWidth = 2;
  g.stroke();

  if (micInputPeak > 0 && engines.mic.running) {
    const xin = clamp(20 * Math.log10(micInputPeak), -60, 0);
    g.beginPath();
    g.arc(toX(xin), toY(clamp(compOutput(xin, c), -60, 0)), 3.5, 0, Math.PI * 2);
    g.fillStyle = '#fff';
    g.fill();
  }
}

// ---------- Graph ----------

const canvas = $('graph');
const ctx = canvas.getContext('2d');
let W = 0, H = 0;
const PAD = { l: 44, r: 14, t: 14, b: 26 };

const fToX = (f) => PAD.l + (Math.log10(f / F_MIN) / Math.log10(F_MAX / F_MIN)) * (W - PAD.l - PAD.r);
const xToF = (x) => F_MIN * Math.pow(F_MAX / F_MIN, (x - PAD.l) / (W - PAD.l - PAD.r));
const dbToY = (db) => PAD.t + ((DB_RANGE - db) / (2 * DB_RANGE)) * (H - PAD.t - PAD.b);
const yToDb = (y) => DB_RANGE - ((y - PAD.t) / (H - PAD.t - PAD.b)) * 2 * DB_RANGE;
const specToY = (db) => dbToY(-DB_RANGE + ((clamp(db, -100, 0) + 100) / 100) * 2 * DB_RANGE);

function resize() {
  const r = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  W = r.width; H = r.height;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}

function bandCoeffs() {
  return cur().bands.map((b) => designBiquad(b, eng().sampleRate));
}

function totalResponse(f, coeffs) {
  let db = 0;
  cur().bands.forEach((b, i) => { if (b.enabled) db += biquadDB(coeffs[i], f, eng().sampleRate); });
  return db;
}

function nodePos(b, i, coeffs) {
  const y = FILTER_TYPES[b.type].hasGain ? b.gain : biquadDB(coeffs[i], b.freq, eng().sampleRate);
  return { x: fToX(b.freq), y: dbToY(clamp(y, -DB_RANGE, DB_RANGE)) };
}

function draw() {
  if (!W) return;
  ctx.clearRect(0, 0, W, H);
  const c = cur(), e = eng();
  const coeffs = bandCoeffs();
  const selected = getSelected();

  // Grid
  ctx.font = '10px -apple-system, system-ui';
  ctx.lineWidth = 1;
  for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
    const x = Math.round(fToX(f)) + 0.5;
    ctx.strokeStyle = '#1d2130';
    ctx.beginPath(); ctx.moveTo(x, PAD.t); ctx.lineTo(x, H - PAD.b); ctx.stroke();
    ctx.fillStyle = '#5d6379';
    ctx.textAlign = 'center';
    ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x, H - 8);
  }
  for (let db = -DB_RANGE; db <= DB_RANGE; db += 6) {
    const y = Math.round(dbToY(db)) + 0.5;
    ctx.strokeStyle = db === 0 ? '#323850' : '#1d2130';
    ctx.beginPath(); ctx.moveTo(PAD.l, y); ctx.lineTo(W - PAD.r, y); ctx.stroke();
    ctx.fillStyle = '#5d6379';
    ctx.textAlign = 'right';
    ctx.fillText(`${db > 0 ? '+' : ''}${db}`, PAD.l - 8, y + 3);
  }

  // Spectrum
  const spectrum = spectra[state.tab];
  if (spectrum.length && c.enabled && e.running) {
    const n = spectrum.length;
    const grad = ctx.createLinearGradient(0, PAD.t, 0, H - PAD.b);
    const rgb = isMic() ? '251, 146, 60' : '34, 211, 238';
    grad.addColorStop(0, `rgba(${rgb}, 0.28)`);
    grad.addColorStop(1, `rgba(${rgb}, 0.02)`);
    ctx.beginPath();
    ctx.moveTo(fToX(F_MIN), H - PAD.b);
    for (let i = 0; i < n; i++) {
      const f = F_MIN * Math.pow(2, (i + 0.5) / 6);
      ctx.lineTo(fToX(Math.min(f, F_MAX)), specToY(spectrum[i]));
    }
    ctx.lineTo(fToX(F_MAX), H - PAD.b);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }

  // Selected band's own curve
  const sb = c.bands[selected];
  if (sb && sb.enabled) {
    const color = COLORS[selected % COLORS.length];
    ctx.beginPath();
    for (let x = PAD.l; x <= W - PAD.r; x += 2) {
      const y = dbToY(clamp(biquadDB(coeffs[selected], xToF(x), e.sampleRate), -DB_RANGE - 2, DB_RANGE + 2));
      x === PAD.l ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color + '99';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.lineTo(W - PAD.r, dbToY(0));
    ctx.lineTo(PAD.l, dbToY(0));
    ctx.closePath();
    ctx.fillStyle = color + '1f';
    ctx.fill();
  }

  // Total response (preamp included)
  ctx.beginPath();
  for (let x = PAD.l; x <= W - PAD.r; x += 1) {
    const db = totalResponse(xToF(x), coeffs) + c.preamp;
    const y = dbToY(clamp(db, -DB_RANGE - 2, DB_RANGE + 2));
    x === PAD.l ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  const lineGrad = ctx.createLinearGradient(PAD.l, 0, W - PAD.r, 0);
  lineGrad.addColorStop(0, isMic() ? '#fb923c' : '#a78bfa');
  lineGrad.addColorStop(1, isMic() ? '#f472b6' : '#22d3ee');
  ctx.strokeStyle = c.bypass ? '#5d6379' : lineGrad;
  ctx.lineWidth = 2.5;
  ctx.setLineDash(c.bypass ? [6, 6] : []);
  ctx.stroke();
  ctx.setLineDash([]);

  // Nodes
  c.bands.forEach((b, i) => {
    const { x, y } = nodePos(b, i, coeffs);
    const color = COLORS[i % COLORS.length];
    ctx.beginPath();
    ctx.arc(x, y, i === selected ? 9 : 7, 0, Math.PI * 2);
    ctx.fillStyle = b.enabled ? color : '#3a4157';
    ctx.globalAlpha = i === selected ? 1 : 0.85;
    ctx.fill();
    ctx.globalAlpha = 1;
    if (i === selected) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#fff';
      ctx.stroke();
    }
    ctx.fillStyle = '#0d0f14';
    ctx.font = 'bold 9px -apple-system, system-ui';
    ctx.textAlign = 'center';
    ctx.fillText(String(i + 1), x, y + 3);
  });
}

// Graph interaction
let drag = null;

function hitTest(mx, my) {
  const coeffs = bandCoeffs();
  let best = -1, bestD = 14;
  cur().bands.forEach((b, i) => {
    const { x, y } = nodePos(b, i, coeffs);
    const d = Math.hypot(mx - x, my - y);
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

function localPos(e) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function showTooltip(i, x, y) {
  const tip = $('tooltip');
  if (i < 0) { tip.classList.add('hidden'); return; }
  const b = cur().bands[i];
  const gain = FILTER_TYPES[b.type].hasGain ? ` · ${fmtDB(b.gain)}` : '';
  tip.textContent = `${i + 1} · ${FILTER_TYPES[b.type].label} · ${fmtFreq(b.freq)}${gain} · Q ${b.q.toFixed(2)}`;
  tip.style.left = `${Math.min(x + 14, W - 220)}px`;
  tip.style.top = `${Math.max(y - 30, 4)}px`;
  tip.classList.remove('hidden');
}

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || state.locked) return;
  const { x, y } = localPos(e);
  const i = hitTest(x, y);
  if (i < 0) return;
  setSelected(i);
  const b = cur().bands[i];
  drag = { i, startX: x, startY: y, freq: b.freq, gain: b.gain };
  canvas.setPointerCapture(e.pointerId);
  highlightSelected();
  draw();
});

canvas.addEventListener('pointermove', (e) => {
  const { x, y } = localPos(e);
  if (!drag) {
    const i = hitTest(x, y);
    canvas.style.cursor = i >= 0 ? 'grab' : 'crosshair';
    showTooltip(i, x, y);
    return;
  }
  const b = cur().bands[drag.i];
  const fine = e.shiftKey ? 0.2 : 1;
  const fx = fToX(drag.freq) + (x - drag.startX) * fine;
  b.freq = clamp(Math.round(xToF(fx)), F_MIN, F_MAX);
  if (FILTER_TYPES[b.type].hasGain) {
    const gy = dbToY(drag.gain) + (y - drag.startY) * fine;
    b.gain = clamp(Math.round(yToDb(gy) * 10) / 10, -24, 24);
  }
  canvas.style.cursor = 'grabbing';
  syncBandCard(drag.i);
  showTooltip(drag.i, x, y);
  changed();
});

canvas.addEventListener('pointerup', () => { drag = null; });
canvas.addEventListener('pointerleave', () => { if (!drag) showTooltip(-1); });

canvas.addEventListener('dblclick', (e) => {
  if (state.locked) return;
  const { x, y } = localPos(e);
  if (hitTest(x, y) >= 0) return;
  addBand(clamp(Math.round(xToF(x)), F_MIN, F_MAX), clamp(Math.round(yToDb(y) * 10) / 10, -24, 24));
});

canvas.addEventListener('contextmenu', (e) => {
  if (state.locked) return;
  const { x, y } = localPos(e);
  const i = hitTest(x, y);
  if (i >= 0) { e.preventDefault(); removeBand(i); showTooltip(-1); }
});

canvas.addEventListener('wheel', (e) => {
  if (state.locked) return;
  const { x, y } = localPos(e);
  const hit = hitTest(x, y);
  const i = hit >= 0 ? hit : getSelected();
  const b = cur().bands[i];
  if (!b) return;
  e.preventDefault();
  b.q = clamp(Math.round(b.q * Math.exp(-e.deltaY * 0.004) * 100) / 100, 0.1, 30);
  setSelected(i);
  highlightSelected();
  syncBandCard(i);
  showTooltip(i, x, y);
  changed();
}, { passive: false });

// ---------- Meters ----------

const meterEls = ['mInL', 'mInR', 'mOutL', 'mOutR'].map($);
const meterLevels = [0, 0, 0, 0];
let clipUntil = 0;

function levelToPct(peak) {
  const db = 20 * Math.log10(Math.max(peak, 1e-6));
  return clamp((db + 60) / 60, 0, 1) * 100;
}

function updateMeters(tab, msg) {
  if (msg.spectrum) {
    const prev = spectra[tab];
    spectra[tab] = prev.length === msg.spectrum.length
      ? prev.map((s, i) => (msg.spectrum[i] > s ? msg.spectrum[i] : s * 0.75 + msg.spectrum[i] * 0.25))
      : msg.spectrum;
  }
  if (tab === 'mic') {
    micInputPeak = Math.max(...msg.in);
    grDB = msg.gr < grDB ? msg.gr : grDB * 0.8 + msg.gr * 0.2;
  }
  if (tab !== state.tab) return;

  [...msg.in, ...msg.out].forEach((v, i) => {
    const pct = levelToPct(v);
    meterLevels[i] = pct > meterLevels[i] ? pct : meterLevels[i] * 0.85 + pct * 0.15;
    meterEls[i].style.height = `${meterLevels[i]}%`;
  });
  if (msg.clip) clipUntil = performance.now() + 1500;
  $('clip').classList.toggle('on', performance.now() < clipUntil);

  if (tab === 'mic') {
    const c = state.mic.clean;
    $('voiceLed').classList.toggle('on', c.denoise && msg.voice > 0.5);
    $('gateLed').classList.toggle('on', c.gate && msg.gate > -3);
    $('mGR').style.height = `${clamp(-grDB / 24, 0, 1) * 100}%`;
    $('grValue').textContent = `${grDB.toFixed(1)} dB`;
    drawCompCurve();
  }
  if (!drag) draw();

  // No input at all for a while usually means the capture/microphone permission is missing.
  const silent = Math.max(...msg.in) === 0;
  if (!silent) silentSince[tab] = null;
  else if (silentSince[tab] === null) silentSince[tab] = performance.now();
  renderBanner();
}

function renderBanner() {
  const tab = state.tab, since = silentSince[tab];
  const show = !bannerDismissed[tab] && since !== null && performance.now() - since >= 8000;
  $('bannerText').innerHTML = tab === 'mic'
    ? 'No llega señal del micrófono. Concede el permiso de <b>Micrófono</b> a Eargasm y comprueba la entrada seleccionada.'
    : 'No llega audio al ecualizador. Si está sonando algo, concede el permiso de <b>Grabación de audio del sistema</b> a Eargasm (o a Electron en desarrollo) y reinicia la app.';
  $('banner').classList.toggle('hidden', !show);
}

function resetMeters() {
  meterLevels.fill(0);
  meterEls.forEach((el) => { el.style.height = '0%'; });
  $('mGR').style.height = '0%';
  $('grValue').textContent = '0.0 dB';
  $('clip').classList.remove('on');
  $('banner').classList.add('hidden');
}

// ---------- Messages ----------

let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 6000);
}

window.eargasm.onMessage((msg) => {
  switch (msg.type) {
    case 'devices':
      devices.outputs = msg.devices;
      devices.defaultOutputUID = msg.defaultUID;
      devices.inputs = msg.inputs || [];
      devices.defaultInputUID = msg.defaultInputUID;
      renderDevices();
      break;
    case 'status':
    case 'micStatus': {
      const tab = msg.type === 'status' ? 'system' : 'mic';
      const e = engines[tab];
      e.running = msg.running;
      e.latency = msg.latency || null;
      if (msg.sampleRate) e.sampleRate = msg.sampleRate;
      if (tab === 'system') e.deviceName = msg.outputName;
      else {
        e.deviceName = msg.inputName;
        e.cableName = msg.outputName;
        e.monitoring = !!msg.monitoring;
        e.denoiseAvailable = msg.denoiseAvailable !== false;
        syncCleanup();
      }
      if (!msg.running) {
        spectra[tab] = [];
        silentSince[tab] = null;
        if (tab === state.tab) resetMeters();
      }
      renderToolbar();
      draw();
      break;
    }
    case 'meters':
      updateMeters('system', msg);
      break;
    case 'micMeters':
      updateMeters('mic', msg);
      break;
    case 'error':
      toast(msg.message);
      break;
    case 'tray':
      // The menu bar controls the system chain.
      if (msg.action === 'start' || msg.action === 'stop') {
        state.system.enabled = msg.action === 'start';
        pushRun('system');
      } else if (msg.action === 'bypass') {
        state.system.bypass = msg.value;
        pushEQ('system');
      }
      renderToolbar();
      draw();
      break;
  }
});

// ---------- Controls ----------

$('power').addEventListener('click', () => {
  cur().enabled = !cur().enabled;
  pushRun();
  renderToolbar();
});

function toggleBypass() {
  cur().bypass = !cur().bypass;
  pushEQ();
  renderToolbar();
  draw();
}
$('bypass').addEventListener('click', toggleBypass);

$('buffer').addEventListener('change', (e) => {
  cur().bufferFrames = parseInt(e.target.value, 10);
  window.eargasm.send({ cmd: chain().cmd.buffer, frames: cur().bufferFrames });
  scheduleSave();
});

$('device').addEventListener('change', (e) => {
  const uid = e.target.value || null;
  if (isMic()) state.mic.inputUID = uid; else state.system.outputUID = uid;
  if (cur().enabled) pushRun(); else scheduleSave();
});

$('cable').addEventListener('change', (e) => {
  state.mic.cableUID = e.target.value || null;
  if (state.mic.enabled) pushRun('mic'); else scheduleSave();
});

$('monitor').addEventListener('click', () => {
  state.mic.monitor = !state.mic.monitor;
  window.eargasm.send(monitorCommand());
  renderToolbar();
  scheduleSave();
});

$('monitorGain').addEventListener('input', (e) => {
  state.mic.monitorGain = parseFloat(e.target.value);
  window.eargasm.send(monitorCommand());
  scheduleSave();
});

function setPreamp(v) {
  if (!Number.isFinite(v)) return;
  const [lo, hi] = chain().gainRange;
  cur().preamp = clamp(Math.round(v * 10) / 10, lo, hi);
  renderToolbar();
  changed();
}
$('preampRange').addEventListener('input', (e) => setPreamp(parseFloat(e.target.value)));
$('preampValue').addEventListener('change', (e) => setPreamp(parseFloat(e.target.value)));
$('autoPreamp').addEventListener('click', () => {
  const coeffs = bandCoeffs();
  let max = -Infinity;
  for (let i = 0; i <= 300; i++) max = Math.max(max, totalResponse(F_MIN * Math.pow(F_MAX / F_MIN, i / 300), coeffs));
  setPreamp(max > 0 ? -max : 0);
});

$('preset').addEventListener('change', (e) => applyPreset(e.target.value));

$('savePreset').addEventListener('click', async () => {
  const c = cur();
  const base = c.preset.replace(/ \*$/, '');
  const name = await promptName(chain().presets[base] ? `${base} (mío)` : base);
  if (!name) return;
  c.presets[name] = { bands: clone(c.bands), preamp: c.preamp, ...(isMic() ? { comp: clone(c.comp), clean: clone(c.clean) } : {}) };
  c.preset = name;
  renderPresets();
  scheduleSave();
});

$('deletePreset').addEventListener('click', () => {
  const c = cur();
  if (!c.presets[c.preset]) return;
  delete c.presets[c.preset];
  applyPreset(chain().defaultPreset);
});

$('addBand').addEventListener('click', () => {
  // Place the new band in the widest gap between existing bands.
  const freqs = [F_MIN, ...cur().bands.map((b) => b.freq).sort((a, b) => a - b), F_MAX];
  let best = 1000, gap = 0;
  for (let i = 1; i < freqs.length; i++) {
    const g = Math.log(freqs[i] / freqs[i - 1]);
    if (g > gap) { gap = g; best = Math.round(Math.sqrt(freqs[i] * freqs[i - 1])); }
  }
  addBand(best, 0);
});

$('resetBands').addEventListener('click', () => applyPreset(isMic() ? 'Plano' : chain().defaultPreset));
$('openPrivacy').addEventListener('click', () =>
  window.eargasm.openPrivacySettings(isMic() ? 'Privacy_Microphone' : 'Privacy_AudioCapture'));
$('dismissBanner').addEventListener('click', () => { bannerDismissed[state.tab] = true; $('banner').classList.add('hidden'); });

window.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select')) return;
  if (e.key === 'l' || e.key === 'L') { toggleLock(); return; }
  if (e.key === '1') { setTab('system'); return; }
  if (e.key === '2') { setTab('mic'); return; }
  if (state.locked) return;
  if (e.key === 'b' || e.key === 'B') toggleBypass();
  if ((e.key === 'Delete' || e.key === 'Backspace') && cur().bands[getSelected()]) removeBand(getSelected());
});

// Small inline dialog (window.prompt is not available in Electron).
function promptName(initial) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.style.cssText = 'background:#151821;color:#e6e8ef;border:1px solid #262b3b;border-radius:12px;padding:16px;width:300px';
    dlg.innerHTML = `
      <form method="dialog" style="display:grid;gap:10px">
        <label style="color:#8a90a6">Nombre del preset</label>
        <input name="n" type="text" style="background:#1c2030;border:1px solid #262b3b;color:inherit;border-radius:8px;padding:6px 10px;font:inherit">
        <div style="display:flex;gap:8px;justify-content:flex-end">
          <button value="cancel" class="pill ghost">Cancelar</button>
          <button value="ok" class="pill">Guardar</button>
        </div>
      </form>`;
    document.body.append(dlg);
    const input = dlg.querySelector('input');
    input.value = initial;
    dlg.addEventListener('close', () => {
      const v = input.value.trim();
      dlg.remove();
      resolve(dlg.returnValue === 'ok' && v ? v : null);
    });
    dlg.showModal();
    input.select();
  });
}

// ---------- Boot ----------

function renderAll() {
  renderToolbar();
  renderDevices();
  renderPresets();
  renderBands();
  renderCompressor();
  renderCleanup();
  renderBanner();
  draw();
}

function restoreSettings(saved) {
  if (!saved) return;
  if (saved.system || saved.mic) {
    Object.assign(state.system, saved.system || {});
    const { comp: savedComp, clean: savedClean, ...mic } = saved.mic || {};
    Object.assign(state.mic, mic);
    Object.assign(state.mic.comp, savedComp || {});
    Object.assign(state.mic.clean, savedClean || {});
    state.tab = CHAINS[saved.tab] ? saved.tab : 'system';
    state.locked = !!saved.locked;
  } else {
    // Settings from before the microphone tab: everything belonged to the system chain.
    const { locked, ...system } = saved;
    Object.assign(state.system, system);
    state.locked = !!locked;
  }
  // An unmodified built-in preset always loads its current definition, so updates reach it.
  for (const tab of Object.keys(CHAINS)) {
    const c = state[tab], builtin = CHAINS[tab].presets[c.preset];
    if (!builtin) continue;
    c.bands = clone(builtin.bands);
    c.preamp = builtin.preamp;
    if (builtin.comp) c.comp = clone(builtin.comp);
    if (builtin.clean) c.clean = clone(builtin.clean);
  }
}

(async function boot() {
  restoreSettings(await window.eargasm.loadSettings());
  new ResizeObserver(resize).observe(canvas);
  new ResizeObserver(drawCompCurve).observe($('compCurve'));
  renderAll();
  window.eargasm.send(eqCommand('system'));
  window.eargasm.send(eqCommand('mic'));
  window.eargasm.send(compCommand());
  window.eargasm.send(cleanCommand());
  window.eargasm.send(monitorCommand());
  pushRun('system');
  if (state.mic.enabled) pushRun('mic');
  window.eargasm.send({ cmd: 'devices' });
})();
