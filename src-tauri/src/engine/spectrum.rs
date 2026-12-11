//! Spectrum analyser: 4096-point FFT of the EQ output, reported in 1/6-octave bands.

use std::sync::Arc;

use rustfft::{num_complex::Complex, Fft, FftPlanner};

use super::dsp::{EqShared, SPECTRUM_SIZE};

const N: usize = SPECTRUM_SIZE;
const BANDS_PER_OCTAVE: f64 = 6.0;

pub struct SpectrumAnalyser {
    fft: Arc<dyn Fft<f32>>,
    window: Vec<f32>,
    samples: Box<[f32; N]>,
    buffer: Vec<Complex<f32>>,
    scratch: Vec<Complex<f32>>,
    mags: Vec<f32>,
}

impl SpectrumAnalyser {
    pub fn new() -> Self {
        let fft = FftPlanner::new().plan_fft_forward(N);
        let scratch = vec![Complex::default(); fft.get_inplace_scratch_len()];
        // Same window as vDSP_hann_window(.., vDSP_HANN_NORM): 0.8165 * (1 - cos(2πi/N)).
        let norm = (2.0f64 / 3.0).sqrt();
        let window = (0..N)
            .map(|i| (norm * (1.0 - (2.0 * std::f64::consts::PI * i as f64 / N as f64).cos())) as f32)
            .collect();
        Self {
            fft,
            window,
            samples: Box::new([0.0; N]),
            buffer: vec![Complex::default(); N],
            scratch,
            mags: vec![0.0; N / 2],
        }
    }

    /// Returns levels in dBFS for 1/6-octave bands from 20 Hz to 20 kHz.
    pub fn analyse(&mut self, eq: &EqShared) -> Vec<f64> {
        eq.spectrum_snapshot(&mut self.samples);
        for (i, c) in self.buffer.iter_mut().enumerate() {
            *c = Complex::new(self.samples[i] * self.window[i], 0.0);
        }
        self.fft.process_with_scratch(&mut self.buffer, &mut self.scratch);
        // vDSP_fft_zrip returns twice the DFT; keep its scale so the levels match the
        // original engine (squared magnitude of 2·X).
        for (b, m) in self.mags.iter_mut().enumerate() {
            *m = 4.0 * self.buffer[b].norm_sqr();
        }
        self.mags[0] = 0.0;

        let bin_hz = eq.sample_rate() / N as f64;
        let scale = N as f64 / 4.0; // Hann window halves the amplitude; zrip doubles it.
        let mut result = Vec::with_capacity(60);
        let mut lo = 20.0;
        while lo < 20000.0 {
            let hi = lo * 2f64.powf(1.0 / BANDS_PER_OCTAVE);
            let b0 = ((lo / bin_hz) as usize).clamp(1, N / 2 - 1);
            let b1 = ((hi / bin_hz) as usize).max(b0).min(N / 2 - 1);
            let peak = self.mags[b0..=b1].iter().copied().fold(0.0f32, f32::max);
            let amp = (peak as f64).sqrt() / scale;
            result.push((20.0 * amp.max(1e-9).log10()).max(-120.0));
            lo = hi;
        }
        result
    }
}
