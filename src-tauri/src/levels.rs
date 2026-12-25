// Canlı seviye ölçümü: 5 bant + RMS (görseller için).
//
// Ses geri çağrısında çalışır → AYIRMA ve KİLİT YOK: filtre durumu kaynağın
// içinde, sonuçlar atomik. Kimse istemiyorsa (arayüz kapalı) kare başına tek
// `bool` denetimi kalır. Sinyali DEĞİŞTİRMEZ, yalnız okur.

use std::f64::consts::PI;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;

use crate::eq::{BANDS, FREQS};

/// Ölçüm penceresi (saniye): 30 Hz yayına yetişsin.
const WINDOW_SEC: f64 = 0.03;
/// Bantlar komşusuna taşmasın ama aradaki notalar da kaybolmasın.
const BAND_Q: f64 = 1.1;

/// Bir kaynağın son ölçümü. Her kaynak KENDİ sayacına yazar: crossfade'de iki
/// şarkı aynı yere yazıp göstergeyi titretmesin.
pub struct Levels {
    wanted: Arc<AtomicBool>,
    bands: [AtomicU32; BANDS],
    rms: AtomicU32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
pub struct LevelFrame {
    pub bands: [f32; BANDS],
    pub rms: f32,
}

impl Levels {
    pub fn new(wanted: Arc<AtomicBool>) -> Arc<Self> {
        Arc::new(Self {
            wanted,
            bands: std::array::from_fn(|_| AtomicU32::new(0)),
            rms: AtomicU32::new(0),
        })
    }

    pub fn read(&self) -> LevelFrame {
        let get = |a: &AtomicU32| f32::from_bits(a.load(Ordering::Relaxed));
        LevelFrame {
            bands: std::array::from_fn(|i| get(&self.bands[i])),
            rms: get(&self.rms),
        }
    }

    fn write(&self, f: LevelFrame) {
        for (slot, v) in self.bands.iter().zip(f.bands) {
            slot.store(v.to_bits(), Ordering::Relaxed);
        }
        self.rms.store(f.rms.to_bits(), Ordering::Relaxed);
    }
}

/// Tepe kazancı 1 olan bant geçiren biquad (RBJ).
#[derive(Clone, Copy, Default)]
struct Band {
    b0: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
    energy: f64,
}

impl Band {
    fn new(freq: f64, fs: f64) -> Self {
        let (sin, cos) = (2.0 * PI * freq.min(fs * 0.45) / fs).sin_cos();
        let alpha = sin / (2.0 * BAND_Q);
        let a0 = 1.0 + alpha;
        Self {
            b0: alpha / a0,
            a1: -2.0 * cos / a0,
            a2: (1.0 - alpha) / a0,
            ..Self::default()
        }
    }

    #[inline]
    fn push(&mut self, x: f64) {
        // b1 = 0, b2 = −b0.
        let y = self.b0 * x + self.z1;
        self.z1 = self.z2 - self.a1 * y;
        self.z2 = -self.b0 * x - self.a2 * y;
        self.energy += y * y;
    }
}

/// Kaynağın içindeki ölçer.
pub struct Meter {
    out: Arc<Levels>,
    bands: [Band; BANDS],
    energy: f64,
    window: u32,
    seen: u32,
    on: bool,
}

impl Meter {
    pub fn new(out: Arc<Levels>, rate: u32) -> Self {
        let on = out.wanted.load(Ordering::Relaxed);
        let fs = rate.max(8000) as f64;
        Self {
            out,
            bands: std::array::from_fn(|i| Band::new(FREQS[i], fs)),
            energy: 0.0,
            window: (fs * WINDOW_SEC) as u32,
            seen: 0,
            on,
        }
    }

    /// Örnekleme hızı değişti ya da parça sardı: temiz başla.
    pub fn reset(&mut self, rate: u32) {
        *self = Self::new(self.out.clone(), rate);
    }

    /// İstek bayrağı ara sıra okunur (her karede atomik okumaya gerek yok).
    pub fn refresh(&mut self, rate: u32) {
        let on = self.out.wanted.load(Ordering::Relaxed);
        if on != self.on {
            self.reset(rate);
            self.out.write(LevelFrame::default());
        }
    }

    #[inline]
    pub fn push(&mut self, frame: &[f32]) {
        if !self.on || frame.is_empty() {
            return;
        }
        let x = frame.iter().map(|s| *s as f64).sum::<f64>() / frame.len() as f64;
        for b in self.bands.iter_mut() {
            b.push(x);
        }
        self.energy += x * x;
        self.seen += 1;
        if self.seen >= self.window {
            self.publish();
        }
    }

    fn publish(&mut self) {
        let n = self.seen.max(1) as f64;
        self.out.write(LevelFrame {
            bands: std::array::from_fn(|i| (self.bands[i].energy / n).sqrt() as f32),
            rms: (self.energy / n).sqrt() as f32,
        });
        self.energy = 0.0;
        self.seen = 0;
        for b in self.bands.iter_mut() {
            b.energy = 0.0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measure(freq: f64, amp: f64, on: bool) -> LevelFrame {
        let levels = Levels::new(Arc::new(AtomicBool::new(on)));
        let mut m = Meter::new(levels.clone(), 44100);
        for i in 0..22050 {
            let v = (amp * (2.0 * PI * freq * i as f64 / 44100.0).sin()) as f32;
            m.push(&[v, v]);
        }
        levels.read()
    }

    #[test]
    fn a_sine_lights_up_its_own_band() {
        for (want, freq) in FREQS.iter().enumerate() {
            let f = measure(*freq, 0.5, true);
            let loudest = (0..BANDS)
                .max_by(|a, b| f.bands[*a].total_cmp(&f.bands[*b]))
                .unwrap();
            assert_eq!(loudest, want, "{freq} Hz: {f:?}");
            // 0.5 genlikli sinüsün RMS'i 0.354.
            assert!((f.bands[want] - 0.354).abs() < 0.03, "{freq} Hz: {f:?}");
            assert!((f.rms - 0.354).abs() < 0.03, "{freq} Hz: {f:?}");
        }
    }

    #[test]
    fn silence_is_zero() {
        assert_eq!(measure(910.0, 0.0, true), LevelFrame::default());
    }

    #[test]
    fn nothing_is_measured_when_nobody_asks() {
        assert_eq!(measure(910.0, 0.5, false), LevelFrame::default());
    }

    #[test]
    fn switching_off_clears_the_last_reading() {
        let wanted = Arc::new(AtomicBool::new(true));
        let levels = Levels::new(wanted.clone());
        let mut m = Meter::new(levels.clone(), 44100);
        for _ in 0..4000 {
            m.push(&[0.5]);
        }
        assert!(levels.read().rms > 0.4);
        wanted.store(false, Ordering::Relaxed);
        m.refresh(44100);
        assert_eq!(levels.read(), LevelFrame::default());
    }
}
