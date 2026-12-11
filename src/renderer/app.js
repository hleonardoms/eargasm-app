/* global FILTER_TYPES, designBiquad, biquadDB */

const COLORS = ['#a78bfa', '#22d3ee', '#34d399', '#fbbf24', '#fb7185', '#60a5fa', '#f472b6', '#a3e635', '#fb923c', '#2dd4bf'];
const F_MIN = 20, F_MAX = 20000;
const DB_RANGE = 18;
const MAX_BANDS = 32;

const band = (type, freq, gain = 0, q = 1) => ({ type, freq, gain, q, enabled: true });

const FLAT_BANDS = [band('lowshelf', 80, 0, 0.707), band('peaking', 250), band('peaking', 1000), band('peaking', 4000), band('highshelf', 10000, 0, 0.707)];

const BUILTIN_PRESETS = {
  'Plano': { preamp: 0, bands: FLAT_BANDS },
  'Graves+': { preamp: -6, bands: [band('lowshelf', 105, 6, 0.707), band('peaking', 60, 2, 1.2), band('peaking', 400, -1, 1)] },
  'Agudos+': { preamp: -5, bands: [band('highshelf', 7000, 5, 0.707), band('peaking', 3200, 1.5, 1)] },
  'Voz / Podcast': { preamp: -3, bands: [band('highpass', 90, 0, 0.707), band('peaking', 250, -2.5, 1), band('peaking', 3000, 3, 1), band('highshelf', 11000, -1.5, 0.707)] },
  'Forma V': { preamp: -5, bands: [band('lowshelf', 120, 5, 0.707), band('peaking', 1000, -3, 0.8), band('highshelf', 8000, 5, 0.707)] },
  'Loudness': { preamp: -6, bands: [band('lowshelf', 80, 6, 0.707), band('highshelf', 10000, 4, 0.707)] },
  'Menos graves': { preamp: 0, bands: [band('lowshelf', 150, -6, 0.707)] },
  // MacBook Pro 14" M3 Max (Mac15,8) built-in speakers. macOS already applies Apple's own
  // per-model speaker DSP, so this is a gentle voicing on top of it, not a correction of the
  // raw drivers (Asahi's j314 EQ would double-correct). Notebookcheck rates them linear from
  // 100 Hz to 16 kHz with less even bass. A 60 Hz high-pass keeps sub-bass the woofers cannot
  // play away from macOS's limiter (less pumping), 120 Hz fills the usable upper bass,
  // 300 Hz trims chassis boxiness and a mild shelf restores air above 10 kHz.
  'MacBook Pro 14" (altavoces)': { preamp: -2, bands: [band('highpass', 60, 0, 0.707), band('peaking', 120, 2, 1.0), band('peaking', 300, -1.5, 1.2), band('highshelf', 10000, 1.5, 0.707)] },
  // Apple AirPods Max (Lightning and USB-C share the same acoustics). AutoEQ fits to the
  // Harman over-ear target. oratory1990 (GRAS 45CA) is the reference measurement; the
  // RTINGS one (B&K 5128 head) is a second opinion from a different rig. Preamps are the
  // AutoEQ README values, which keep the peak just below 0 dB. Over Bluetooth Apple's
  // Adaptive EQ is always on, so the correction is approximate; it is most exact wired.
  'AirPods Max (oratory1990)': { preamp: -4.8, bands: [band('lowshelf', 105, -3.0, 0.7), band('peaking', 66, 0.6, 1.65), band('peaking', 218, -2.9, 1.41), band('peaking', 1031, -3.2, 0.99), band('peaking', 3185, 3.1, 0.56), band('peaking', 4045, 2.1, 5.82), band('peaking', 4834, -1.8, 6.0), band('peaking', 7273, 3.6, 2.41), band('peaking', 9508, 2.7, 2.2), band('highshelf', 10000, -5.5, 0.7)] },
  'AirPods Max (RTINGS)': { preamp: -5.7, bands: [band('lowshelf', 105, -2.1, 0.7), band('peaking', 91, 1.0, 1.98), band('peaking', 207, -1.3, 1.3), band('peaking', 365, 1.2, 2.6), band('peaking', 414, -1.7, 0.23), band('peaking', 621, 0.7, 2.98), band('peaking', 1895, 2.9, 2.72), band('peaking', 5092, 5.9, 1.63), band('peaking', 9875, -3.4, 2.73)] },
  // PreSonus Eris E3.5 (gen 1): REW EQ from Erin's Audio Corner Klippel/CEA-2034 data.
  // Assumes rear HF/LF trims at 0 dB and the port open. The first two bands form a
  // 4th-order Butterworth high-pass at 55 Hz (Q 0.541 + 1.307): below that the 3.5" woofer
  // only adds excursion and distortion, while at 80 Hz it costs just ~0.2 dB.
  'Eris E3.5 (Erin)': { preamp: 0, bands: [band('highpass', 55, 0, 0.541), band('highpass', 55, 0, 1.307), band('peaking', 104, -9.9, 2.0), band('peaking', 1061, -4.3, 1.737), band('peaking', 1663, -7.5, 4.133), band('peaking', 3374, -5.5, 1.0), band('peaking', 8149, -9.5, 1.0), band('peaking', 17118, -6.2, 2.999)] },
  // Same review, "DSP suggestion using my recommended settings": port stuffed, rear HF trim
  // at -6 dB and LF trim at +3 dB. Same 55 Hz 24 dB/oct high-pass as above.
  'Eris E3.5 (Erin, puerto tapado)': { preamp: 0, bands: [band('highpass', 55, 0, 0.541), band('highpass', 55, 0, 1.307), band('peaking', 94.5, -7.0, 2.0), band('peaking', 1065, -3.3, 2.054), band('peaking', 1665, -6.7, 4.054), band('peaking', 3130, -3.2, 1.56), band('peaking', 6970, -4.2, 1.182)] },
};

const DEFAULT_PRESET = 'Plano';
const GAIN_RANGE = [-24, 12];

const state = {
  locked: false,
  enabled: true, bypass: false, bands: clone(FLAT_BANDS), preamp: 0,
  preset: DEFAULT_PRESET, presets: {}, outputUID: null, bufferFrames: 512,
};

const devices = { outputs: [], defaultOutputUID: null };
const engine = { running: false, sampleRate: 48000, latency: null, deviceName: null };
let spectrum = [];
let selected = 0;
let silentSince = null;
let bannerDismissed = false;

const $ = (id) => document.getElementById(id);
function clone(v) { return JSON.parse(JSON.stringify(v)); }
function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }
function fmtFreq(f) { return f >= 1000 ? `${+(f / 1000).toFixed(f >= 10000 ? 1 : 2)} kHz` : `${Math.round(f)} Hz`; }
function fmtDB(db) { return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`; }

const getSelected = () => selected;
const setSelected = (i) => { selected = i; };

// ---------- Engine sync ----------

const eqCommand = () => ({ cmd: 'eq', bands: state.bands, preamp: state.preamp, bypass: state.bypass });
const runCommand = () => (state.enabled
  ? { cmd: 'start', outputUID: state.outputUID, bufferFrames: state.bufferFrames }
  : { cmd: 'stop' });

let eqQueued = false;
function pushEQ() {
  if (!eqQueued) {
    eqQueued = true;
    requestAnimationFrame(() => {
      eqQueued = false;
      window.eargasm.send(eqCommand());
    });
  }
  scheduleSave();
}

function pushRun() {
  window.eargasm.send(runCommand());
  scheduleSave();
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => window.eargasm.saveSettings(state), 300);
}

function changed() {
  const c = state;
  if (!c.preset.endsWith(' *')) c.preset = `${c.preset} *`;
  renderPresets();
  pushEQ();
  draw();
}

// ---------- Toolbar ----------

function renderToolbar() {
  const c = state, e = engine;
  const power = $('power');
  power.classList.toggle('on', c.enabled && e.running);
  power.querySelector('.label').textContent = c.enabled ? (e.running ? 'Activo' : 'Iniciando…') : 'Apagado';
  $('bypass').classList.toggle('active', c.bypass);

  const [gMin, gMax] = GAIN_RANGE;
  for (const el of [$('preampRange'), $('preampValue')]) { el.min = gMin; el.max = gMax; }
  $('preampRange').value = c.preamp;
  $('preampValue').value = c.preamp.toFixed(1);

  $('buffer').value = String(c.bufferFrames);
  $('buffer').disabled = !c.enabled;

  renderLatency();
  renderStatus();
}

function renderLatency() {
  const c = state, e = engine, l = e.latency;
  const lat = $('latency');
  const label = 'Retardo del EQ';
  if (c.enabled && e.running && l) {
    lat.innerHTML = `${label}: <b>≈ ${l.addedMs.toFixed(1)} ms</b>`;
    lat.title = [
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
  const c = state, e = engine;
  const status = $('status');
  const rate = `${(e.sampleRate / 1000).toFixed(1)} kHz`;
  const bypass = c.bypass ? ' · BYPASS' : '';
  if (c.enabled && e.running) status.textContent = `${e.deviceName} · ${rate}${bypass}`;
  else if (c.enabled) status.textContent = 'Conectando…';
  else status.textContent = 'Ecualizador apagado: el audio sale sin procesar';
}

function fillSelect(sel, firstLabel, list, value) {
  sel.innerHTML = '';
  sel.append(new Option(firstLabel, ''));
  for (const d of list) sel.append(new Option(d.name, d.uid));
  if (value && !list.some((d) => d.uid === value)) sel.append(new Option('(desconectado)', value));
  sel.value = value || '';
}

function renderDevices() {
  const def = devices.outputs.find((d) => d.uid === devices.defaultOutputUID);
  fillSelect($('device'), `Salida del sistema${def ? ` (${def.name})` : ''}`, devices.outputs, state.outputUID);
}

function allPresets() {
  return { ...BUILTIN_PRESETS, ...state.presets };
}

function renderPresets() {
  const sel = $('preset');
  const c = state;
  sel.innerHTML = '';
  const group = (label, names) => {
    if (!names.length) return;
    const g = document.createElement('optgroup');
    g.label = label;
    for (const n of names) g.append(new Option(n, n));
    sel.append(g);
  };
  group('Predefinidos', Object.keys(BUILTIN_PRESETS));
  group('Mis presets', Object.keys(c.presets));
  if (!allPresets()[c.preset]) sel.append(new Option(c.preset, c.preset));
  sel.value = c.preset;
  $('deletePreset').disabled = state.locked || !c.presets[c.preset];
}

function applyPreset(name) {
  const p = allPresets()[name];
  if (!p) return;
  const c = state;
  c.bands = clone(p.bands);
  c.preamp = p.preamp;
  c.preset = name;
  setSelected(0);
  renderAll();
  pushEQ();
}

// ---------- Band cards ----------

function renderBands() {
  const wrap = $('bands');
  const c = state;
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
// and the output device stay usable.
function applyLock() {
  const locked = state.locked;
  document.body.classList.toggle('locked', locked);
  const lock = $('lock');
  lock.classList.toggle('on', locked);
  lock.title = locked ? 'Ajustes bloqueados: clic para desbloquear (L)' : 'Bloquear ajustes (L)';
  const controls = [...$('bands').querySelectorAll('input, select, button'),
    $('preampRange'), $('preampValue'), $('autoPreamp'), $('preset'), $('savePreset'), $('resetBands')];
  controls.forEach((c) => { c.disabled = locked; });
  $('addBand').disabled = locked || state.bands.length >= MAX_BANDS;
  $('deletePreset').disabled = locked || !state.presets[state.preset];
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
  const b = state.bands[i];
  el.querySelector('[data-k=freq]').value = Math.round(b.freq);
  el.querySelector('[data-k=gain]').value = b.gain.toFixed(1);
  el.querySelector('[data-k=q]').value = b.q.toFixed(2);
}

function addBand(freq = 1000, gain = 0) {
  const bands = state.bands;
  if (bands.length >= MAX_BANDS) return;
  bands.push(band('peaking', freq, gain, 1));
  bands.sort((a, b) => a.freq - b.freq);
  setSelected(bands.findIndex((b) => b.freq === freq && b.gain === gain));
  renderBands();
  changed();
}

function removeBand(i) {
  const bands = state.bands;
  bands.splice(i, 1);
  setSelected(clamp(getSelected(), 0, bands.length - 1));
  renderBands();
  changed();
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
  return state.bands.map((b) => designBiquad(b, engine.sampleRate));
}

function totalResponse(f, coeffs) {
  let db = 0;
  state.bands.forEach((b, i) => { if (b.enabled) db += biquadDB(coeffs[i], f, engine.sampleRate); });
  return db;
}

function nodePos(b, i, coeffs) {
  const y = FILTER_TYPES[b.type].hasGain ? b.gain : biquadDB(coeffs[i], b.freq, engine.sampleRate);
  return { x: fToX(b.freq), y: dbToY(clamp(y, -DB_RANGE, DB_RANGE)) };
}

function draw() {
  if (!W) return;
  ctx.clearRect(0, 0, W, H);
  const c = state, e = engine;
  const coeffs = bandCoeffs();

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
  if (spectrum.length && c.enabled && e.running) {
    const n = spectrum.length;
    const grad = ctx.createLinearGradient(0, PAD.t, 0, H - PAD.b);
    const rgb = '34, 211, 238';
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
  lineGrad.addColorStop(0, '#a78bfa');
  lineGrad.addColorStop(1, '#22d3ee');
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
  state.bands.forEach((b, i) => {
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
  const b = state.bands[i];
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
  const b = state.bands[i];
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
  const b = state.bands[drag.i];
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
  const b = state.bands[i];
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

function updateMeters(msg) {
  if (msg.spectrum) {
    spectrum = spectrum.length === msg.spectrum.length
      ? spectrum.map((s, i) => (msg.spectrum[i] > s ? msg.spectrum[i] : s * 0.75 + msg.spectrum[i] * 0.25))
      : msg.spectrum;
  }
  [...msg.in, ...msg.out].forEach((v, i) => {
    const pct = levelToPct(v);
    meterLevels[i] = pct > meterLevels[i] ? pct : meterLevels[i] * 0.85 + pct * 0.15;
    meterEls[i].style.height = `${meterLevels[i]}%`;
  });
  if (msg.clip) clipUntil = performance.now() + 1500;
  $('clip').classList.toggle('on', performance.now() < clipUntil);
  if (!drag) draw();

  // No input at all for a while usually means the system audio capture permission is missing.
  const silent = Math.max(...msg.in) === 0;
  if (!silent) silentSince = null;
  else if (silentSince === null) silentSince = performance.now();
  renderBanner();
}

function renderBanner() {
  const show = !bannerDismissed && silentSince !== null && performance.now() - silentSince >= 8000;
  $('bannerText').innerHTML = 'No llega audio al ecualizador. Si está sonando algo, concede el permiso de <b>Grabación de audio del sistema</b> a Eargasm y reinicia la app.';
  $('banner').classList.toggle('hidden', !show);
}

function resetMeters() {
  meterLevels.fill(0);
  meterEls.forEach((el) => { el.style.height = '0%'; });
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
      renderDevices();
      break;
    case 'status':
      engine.running = msg.running;
      engine.latency = msg.latency || null;
      if (msg.sampleRate) engine.sampleRate = msg.sampleRate;
      engine.deviceName = msg.outputName;
      if (!msg.running) {
        spectrum = [];
        silentSince = null;
        resetMeters();
      }
      renderToolbar();
      draw();
      break;
    case 'meters':
      updateMeters(msg);
      break;
    case 'error':
      toast(msg.message);
      break;
    case 'tray':
      if (msg.action === 'start' || msg.action === 'stop') {
        state.enabled = msg.action === 'start';
        pushRun();
      } else if (msg.action === 'bypass') {
        state.bypass = msg.value;
        pushEQ();
      }
      renderToolbar();
      draw();
      break;
  }
});

// ---------- Controls ----------

$('power').addEventListener('click', () => {
  state.enabled = !state.enabled;
  pushRun();
  renderToolbar();
});

function toggleBypass() {
  state.bypass = !state.bypass;
  pushEQ();
  renderToolbar();
  draw();
}
$('bypass').addEventListener('click', toggleBypass);

$('buffer').addEventListener('change', (e) => {
  state.bufferFrames = parseInt(e.target.value, 10);
  window.eargasm.send({ cmd: 'buffer', frames: state.bufferFrames });
  scheduleSave();
});

$('device').addEventListener('change', (e) => {
  state.outputUID = e.target.value || null;
  if (state.enabled) pushRun(); else scheduleSave();
});

function setPreamp(v) {
  if (!Number.isFinite(v)) return;
  const [lo, hi] = GAIN_RANGE;
  state.preamp = clamp(Math.round(v * 10) / 10, lo, hi);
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
  const c = state;
  const base = c.preset.replace(/ \*$/, '');
  const name = await promptName(BUILTIN_PRESETS[base] ? `${base} (mío)` : base);
  if (!name) return;
  c.presets[name] = { bands: clone(c.bands), preamp: c.preamp };
  c.preset = name;
  renderPresets();
  scheduleSave();
});

$('deletePreset').addEventListener('click', () => {
  const c = state;
  if (!c.presets[c.preset]) return;
  delete c.presets[c.preset];
  applyPreset(DEFAULT_PRESET);
});

$('addBand').addEventListener('click', () => {
  // Place the new band in the widest gap between existing bands.
  const freqs = [F_MIN, ...state.bands.map((b) => b.freq).sort((a, b) => a - b), F_MAX];
  let best = 1000, gap = 0;
  for (let i = 1; i < freqs.length; i++) {
    const g = Math.log(freqs[i] / freqs[i - 1]);
    if (g > gap) { gap = g; best = Math.round(Math.sqrt(freqs[i] * freqs[i - 1])); }
  }
  addBand(best, 0);
});

$('resetBands').addEventListener('click', () => applyPreset(DEFAULT_PRESET));
$('openPrivacy').addEventListener('click', () => window.eargasm.openPrivacySettings('Privacy_AudioCapture'));
$('dismissBanner').addEventListener('click', () => { bannerDismissed = true; $('banner').classList.add('hidden'); });

window.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select')) return;
  if (e.key === 'l' || e.key === 'L') { toggleLock(); return; }
  if (state.locked) return;
  if (e.key === 'b' || e.key === 'B') toggleBypass();
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.bands[getSelected()]) removeBand(getSelected());
});

// Small inline dialog (window.prompt is not available in the app's web view).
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
  renderBanner();
  draw();
}

const SAVED_KEYS = ['enabled', 'bypass', 'bands', 'preamp', 'preset', 'presets', 'outputUID', 'bufferFrames'];

function restoreSettings(saved) {
  if (!saved) return;
  // Older versions kept the EQ under `system` (next to the removed microphone tab).
  const eq = saved.system || saved;
  for (const k of SAVED_KEYS) if (eq[k] !== undefined) state[k] = eq[k];
  state.locked = !!saved.locked;
  // An unmodified built-in preset always loads its current definition, so updates reach it.
  const builtin = BUILTIN_PRESETS[state.preset];
  if (builtin) {
    state.bands = clone(builtin.bands);
    state.preamp = builtin.preamp;
  }
}

(async function boot() {
  restoreSettings(await window.eargasm.loadSettings());
  new ResizeObserver(resize).observe(canvas);
  renderAll();
  window.eargasm.send(eqCommand());
  pushRun();
  window.eargasm.send({ cmd: 'devices' });
})();
