// Biquad design (RBJ Audio EQ Cookbook), mirrored from the Swift engine so the
// curve drawn on screen matches what is applied to the audio.

const FILTER_TYPES = {
  peaking: { label: 'Peaking', hasGain: true },
  lowshelf: { label: 'Low shelf', hasGain: true },
  highshelf: { label: 'High shelf', hasGain: true },
  lowpass: { label: 'Low pass', hasGain: false },
  highpass: { label: 'High pass', hasGain: false },
  notch: { label: 'Notch', hasGain: false },
  bandpass: { label: 'Band pass', hasGain: false },
};

function designBiquad({ type, freq, gain, q }, fs) {
  const f = Math.min(Math.max(freq, 10), fs * 0.45);
  const Q = Math.max(q, 0.05);
  const A = Math.pow(10, gain / 40);
  const w0 = (2 * Math.PI * f) / fs;
  const cw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Q);
  const k = 2 * Math.sqrt(A) * alpha;
  let b0, b1, b2, a0, a1, a2;

  switch (type) {
    case 'lowshelf':
      b0 = A * ((A + 1) - (A - 1) * cw + k);
      b1 = 2 * A * ((A - 1) - (A + 1) * cw);
      b2 = A * ((A + 1) - (A - 1) * cw - k);
      a0 = (A + 1) + (A - 1) * cw + k;
      a1 = -2 * ((A - 1) + (A + 1) * cw);
      a2 = (A + 1) + (A - 1) * cw - k;
      break;
    case 'highshelf':
      b0 = A * ((A + 1) + (A - 1) * cw + k);
      b1 = -2 * A * ((A - 1) + (A + 1) * cw);
      b2 = A * ((A + 1) + (A - 1) * cw - k);
      a0 = (A + 1) - (A - 1) * cw + k;
      a1 = 2 * ((A - 1) - (A + 1) * cw);
      a2 = (A + 1) - (A - 1) * cw - k;
      break;
    case 'lowpass':
      b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    case 'highpass':
      b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    case 'notch':
      b0 = 1; b1 = -2 * cw; b2 = 1;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    case 'bandpass':
      b0 = alpha; b1 = 0; b2 = -alpha;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    default:
      b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

// Magnitude response in dB of one biquad at frequency f.
function biquadDB(c, f, fs) {
  const w = (2 * Math.PI * f) / fs;
  const cw = Math.cos(w), sw = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * cw + c.b2 * c2;
  const ni = -(c.b1 * sw + c.b2 * s2);
  const dr = 1 + c.a1 * cw + c.a2 * c2;
  const di = -(c.a1 * sw + c.a2 * s2);
  const mag2 = (nr * nr + ni * ni) / (dr * dr + di * di);
  return 10 * Math.log10(Math.max(mag2, 1e-12));
}
