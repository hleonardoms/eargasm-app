//! DSP blocks shared between the control thread and the real-time IO threads.
//!
//! Meters are atomics and coefficients are handed over through a try-locked staging area,
//! so the control thread can change the EQ while the IO thread runs. The render state lives
//! in an `UnsafeCell` that only the IO thread touches; that contract is why `render` is
//! `unsafe`.

use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering::*};
use std::sync::{Arc, Mutex};

// MARK: - Atomic floats

pub struct AtomicF32(AtomicU32);

impl AtomicF32 {
    pub fn new(v: f32) -> Self {
        Self(AtomicU32::new(v.to_bits()))
    }
    #[inline(always)]
    pub fn get(&self) -> f32 {
        f32::from_bits(self.0.load(Relaxed))
    }
    #[inline(always)]
    pub fn set(&self, v: f32) {
        self.0.store(v.to_bits(), Relaxed)
    }
}

pub struct AtomicF64(AtomicU64);

impl AtomicF64 {
    pub fn new(v: f64) -> Self {
        Self(AtomicU64::new(v.to_bits()))
    }
    pub fn get(&self) -> f64 {
        f64::from_bits(self.0.load(Relaxed))
    }
    pub fn set(&self, v: f64) {
        self.0.store(v.to_bits(), Relaxed)
    }
}

// MARK: - Biquads

#[derive(Clone, Copy)]
pub struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

impl Default for Biquad {
    fn default() -> Self {
        Self { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0 }
    }
}

#[derive(Clone, Copy, Default)]
struct BandState {
    z1l: f64,
    z2l: f64,
    z1r: f64,
    z2r: f64,
}

/// RBJ cookbook filters (same formulas as the UI's `dsp.js`).
pub fn design_biquad(kind: &str, freq: f64, gain_db: f64, q: f64, sample_rate: f64) -> Biquad {
    let f = freq.max(10.0).min(sample_rate * 0.45);
    let q = q.max(0.05);
    let a = 10f64.powf(gain_db / 40.0);
    let w0 = 2.0 * std::f64::consts::PI * f / sample_rate;
    let (cw, sw) = (w0.cos(), w0.sin());
    let alpha = sw / (2.0 * q);
    let sq_a2a = 2.0 * a.sqrt() * alpha;

    let (b0, b1, b2, a0, a1, a2) = match kind {
        "lowshelf" => (
            a * ((a + 1.0) - (a - 1.0) * cw + sq_a2a),
            2.0 * a * ((a - 1.0) - (a + 1.0) * cw),
            a * ((a + 1.0) - (a - 1.0) * cw - sq_a2a),
            (a + 1.0) + (a - 1.0) * cw + sq_a2a,
            -2.0 * ((a - 1.0) + (a + 1.0) * cw),
            (a + 1.0) + (a - 1.0) * cw - sq_a2a,
        ),
        "highshelf" => (
            a * ((a + 1.0) + (a - 1.0) * cw + sq_a2a),
            -2.0 * a * ((a - 1.0) + (a + 1.0) * cw),
            a * ((a + 1.0) + (a - 1.0) * cw - sq_a2a),
            (a + 1.0) - (a - 1.0) * cw + sq_a2a,
            2.0 * ((a - 1.0) - (a + 1.0) * cw),
            (a + 1.0) - (a - 1.0) * cw - sq_a2a,
        ),
        "lowpass" => ((1.0 - cw) / 2.0, 1.0 - cw, (1.0 - cw) / 2.0, 1.0 + alpha, -2.0 * cw, 1.0 - alpha),
        "highpass" => ((1.0 + cw) / 2.0, -(1.0 + cw), (1.0 + cw) / 2.0, 1.0 + alpha, -2.0 * cw, 1.0 - alpha),
        "notch" => (1.0, -2.0 * cw, 1.0, 1.0 + alpha, -2.0 * cw, 1.0 - alpha),
        "bandpass" => (alpha, 0.0, -alpha, 1.0 + alpha, -2.0 * cw, 1.0 - alpha),
        _ => (1.0 + alpha * a, -2.0 * cw, 1.0 - alpha * a, 1.0 + alpha / a, -2.0 * cw, 1.0 - alpha / a),
    };
    Biquad { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
}

#[derive(Clone)]
pub struct BandParams {
    pub kind: String,
    pub freq: f64,
    pub gain: f64,
    pub q: f64,
    pub enabled: bool,
}

// MARK: - EQ processor

pub const MAX_BANDS: usize = 32;
pub const SPECTRUM_SIZE: usize = 4096;

struct Staging {
    coeffs: [Biquad; MAX_BANDS],
    count: usize,
    gain: f32,
    bypass: bool,
}

struct RenderState {
    active: [Biquad; MAX_BANDS],
    state: [BandState; MAX_BANDS],
    count: usize,
    target_gain: f32,
    current_gain: f32,
    bypass: bool,
}

/// The part of the EQ the IO thread uses. Coefficients are designed on the control
/// thread into `staging` and picked up by the render thread with a non-blocking try-lock.
pub struct EqShared {
    staging: Mutex<Staging>,
    dirty: AtomicBool,
    reset: AtomicBool,
    render: UnsafeCell<RenderState>,
    pub peak_in: [AtomicF32; 2],
    pub peak_out: [AtomicF32; 2],
    pub clipped: AtomicBool,
    spectrum: Box<[AtomicF32]>,
    spectrum_write: AtomicUsize,
    sample_rate: AtomicF64,
}

unsafe impl Sync for EqShared {}
unsafe impl Send for EqShared {}

impl EqShared {
    pub fn sample_rate(&self) -> f64 {
        self.sample_rate.get()
    }

    /// Copies the most recent `SPECTRUM_SIZE` output samples, oldest first.
    pub fn spectrum_snapshot(&self, out: &mut [f32; SPECTRUM_SIZE]) {
        let end = self.spectrum_write.load(Relaxed);
        for (i, v) in out.iter_mut().enumerate() {
            *v = self.spectrum[(end + i) & (SPECTRUM_SIZE - 1)].get();
        }
    }

    /// Resets the peak meters after they were reported.
    pub fn reset_meters(&self) {
        for p in self.peak_in.iter().chain(self.peak_out.iter()) {
            p.set(0.0);
        }
        self.clipped.store(false, Relaxed);
    }

    /// Runs the chain over `frames` samples.
    ///
    /// # Safety
    /// Only one IO thread may render a given processor.
    #[inline(always)]
    pub unsafe fn render(&self, frames: usize, mut read: impl FnMut(usize) -> (f32, f32),
                         mut write: impl FnMut(usize, f32, f32)) {
        let rs = &mut *self.render.get();
        if self.reset.swap(false, Acquire) {
            rs.state = [BandState::default(); MAX_BANDS];
        }
        if self.dirty.load(Acquire) {
            if let Ok(staging) = self.staging.try_lock() {
                if staging.count != rs.count {
                    rs.state = [BandState::default(); MAX_BANDS];
                }
                rs.active[..staging.count].copy_from_slice(&staging.coeffs[..staging.count]);
                rs.count = staging.count;
                rs.target_gain = staging.gain;
                rs.bypass = staging.bypass;
                self.dirty.store(false, Relaxed);
            }
        }

        let (mut p_in_l, mut p_in_r) = (self.peak_in[0].get(), self.peak_in[1].get());
        let (mut p_out_l, mut p_out_r) = (self.peak_out[0].get(), self.peak_out[1].get());
        let mut clip = self.clipped.load(Relaxed);
        let mut sw = self.spectrum_write.load(Relaxed);
        let count = rs.count;

        for n in 0..frames {
            let (in_l, in_r) = read(n);
            p_in_l = p_in_l.max(in_l.abs());
            p_in_r = p_in_r.max(in_r.abs());

            let (mut l, mut r) = (in_l as f64, in_r as f64);
            if !rs.bypass {
                rs.current_gain += (rs.target_gain - rs.current_gain) * 0.002;
                l *= rs.current_gain as f64;
                r *= rs.current_gain as f64;
                for b in 0..count {
                    let c = rs.active[b];
                    let s = &mut rs.state[b];
                    let yl = c.b0 * l + s.z1l;
                    s.z1l = c.b1 * l - c.a1 * yl + s.z2l;
                    s.z2l = c.b2 * l - c.a2 * yl;
                    l = yl;
                    let yr = c.b0 * r + s.z1r;
                    s.z1r = c.b1 * r - c.a1 * yr + s.z2r;
                    s.z2r = c.b2 * r - c.a2 * yr;
                    r = yr;
                }
            }

            let (mut out_l, mut out_r) = (l as f32, r as f32);
            if !out_l.is_finite() || !out_r.is_finite() {
                out_l = 0.0;
                out_r = 0.0;
                rs.state = [BandState::default(); MAX_BANDS];
            }
            if out_l.abs() > 1.0 || out_r.abs() > 1.0 {
                clip = true;
            }
            out_l = out_l.clamp(-1.0, 1.0);
            out_r = out_r.clamp(-1.0, 1.0);
            p_out_l = p_out_l.max(out_l.abs());
            p_out_r = p_out_r.max(out_r.abs());

            self.spectrum[sw].set((out_l + out_r) * 0.5);
            sw = (sw + 1) & (SPECTRUM_SIZE - 1);
            write(n, out_l, out_r);
        }

        self.peak_in[0].set(p_in_l);
        self.peak_in[1].set(p_in_r);
        self.peak_out[0].set(p_out_l);
        self.peak_out[1].set(p_out_r);
        self.clipped.store(clip, Relaxed);
        self.spectrum_write.store(sw, Relaxed);
    }
}

/// Control-thread side of an EQ: keeps the band parameters and publishes coefficients.
pub struct Eq {
    pub shared: Arc<EqShared>,
    params: Vec<BandParams>,
    preamp_db: f64,
    bypass: bool,
}

impl Eq {
    pub fn new() -> Self {
        let shared = EqShared {
            staging: Mutex::new(Staging { coeffs: [Biquad::default(); MAX_BANDS], count: 0, gain: 1.0, bypass: false }),
            dirty: AtomicBool::new(false),
            reset: AtomicBool::new(false),
            render: UnsafeCell::new(RenderState {
                active: [Biquad::default(); MAX_BANDS],
                state: [BandState::default(); MAX_BANDS],
                count: 0,
                target_gain: 1.0,
                current_gain: 1.0,
                bypass: false,
            }),
            peak_in: [AtomicF32::new(0.0), AtomicF32::new(0.0)],
            peak_out: [AtomicF32::new(0.0), AtomicF32::new(0.0)],
            clipped: AtomicBool::new(false),
            spectrum: (0..SPECTRUM_SIZE).map(|_| AtomicF32::new(0.0)).collect(),
            spectrum_write: AtomicUsize::new(0),
            sample_rate: AtomicF64::new(48000.0),
        };
        Self { shared: Arc::new(shared), params: Vec::new(), preamp_db: 0.0, bypass: false }
    }

    pub fn sample_rate(&self) -> f64 {
        self.shared.sample_rate()
    }

    pub fn configure(&mut self, bands: Vec<BandParams>, preamp_db: f64, bypass: bool) {
        self.params = bands;
        self.preamp_db = preamp_db;
        self.bypass = bypass;
        self.publish();
    }

    pub fn set_sample_rate(&mut self, rate: f64) {
        if rate <= 0.0 {
            return;
        }
        self.shared.sample_rate.set(rate);
        self.publish();
    }

    pub fn reset_state(&self) {
        self.shared.reset.store(true, Release);
    }

    fn publish(&self) {
        let rate = self.sample_rate();
        let mut staging = self.shared.staging.lock().unwrap();
        let mut count = 0;
        for band in self.params.iter().filter(|b| b.enabled).take(MAX_BANDS) {
            staging.coeffs[count] = design_biquad(&band.kind, band.freq, band.gain, band.q, rate);
            count += 1;
        }
        staging.count = count;
        staging.gain = 10f64.powf(self.preamp_db / 20.0) as f32;
        staging.bypass = self.bypass;
        self.shared.dirty.store(true, Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Magnitude in dB of a biquad at `freq`.
    fn response_db(c: &Biquad, freq: f64, rate: f64) -> f64 {
        let w = 2.0 * std::f64::consts::PI * freq / rate;
        let (re1, im1) = (w.cos(), -w.sin());
        let (re2, im2) = ((2.0 * w).cos(), -(2.0 * w).sin());
        let num = ((c.b0 + c.b1 * re1 + c.b2 * re2).powi(2) + (c.b1 * im1 + c.b2 * im2).powi(2)).sqrt();
        let den = ((1.0 + c.a1 * re1 + c.a2 * re2).powi(2) + (c.a1 * im1 + c.a2 * im2).powi(2)).sqrt();
        20.0 * (num / den).log10()
    }

    #[test]
    fn peaking_hits_its_gain_at_the_centre() {
        let c = design_biquad("peaking", 1000.0, 6.0, 1.0, 48000.0);
        assert!((response_db(&c, 1000.0, 48000.0) - 6.0).abs() < 1e-9);
        assert!(response_db(&c, 20.0, 48000.0).abs() < 0.1);
    }

    #[test]
    fn shelves_and_passes_behave() {
        let low = design_biquad("lowshelf", 200.0, -4.0, 0.707, 48000.0);
        assert!((response_db(&low, 20.0, 48000.0) + 4.0).abs() < 0.1);
        let hp = design_biquad("highpass", 100.0, 0.0, 0.707, 48000.0);
        assert!((response_db(&hp, 100.0, 48000.0) + 3.01).abs() < 0.05);
        assert!(response_db(&hp, 10000.0, 48000.0).abs() < 0.01);
    }

    #[test]
    fn eq_renders_preamp_and_bypass() {
        let mut eq = Eq::new();
        eq.configure(vec![], -6.0, false);
        let mut out = vec![0.0f32; 48000];
        unsafe { eq.shared.render(out.len(), |_| (0.5, 0.5), |i, l, _| out[i] = l) };
        // Preamp ramps in smoothly to 0.5 * 10^(-6/20).
        assert!((out[47999] - 0.5 * 10f32.powf(-6.0 / 20.0)).abs() < 1e-4);
        assert!(out[0] > out[47999]);

        eq.configure(vec![], -6.0, true);
        unsafe { eq.shared.render(4, |_| (0.25, 0.25), |i, l, _| out[i] = l) };
        assert_eq!(out[3], 0.25);
        assert!(!eq.shared.clipped.load(Relaxed));
    }

    #[test]
    fn analyser_matches_the_original_vdsp_engine() {
        let mut eq = Eq::new();
        eq.configure(vec![], 0.0, true);
        let rate = 48000.0;
        unsafe {
            eq.shared.render(SPECTRUM_SIZE, |n| {
                let x = (2.0 * std::f64::consts::PI * 1000.0 * n as f64 / rate).sin() as f32;
                (x, x)
            }, |_, _, _| {});
        }
        let bands = super::super::spectrum::SpectrumAnalyser::new().analyse(&eq.shared);
        let loudest = bands.iter().copied().fold(f64::MIN, f64::max);
        // Reference computed with vDSP exactly as the Swift engine did (HANN_NORM window
        // + zrip): 9.653378 dB for a full-scale 1 kHz sine at 48 kHz.
        assert!((loudest - 9.653378).abs() < 1e-3, "pico {loudest} dB");
    }
}
