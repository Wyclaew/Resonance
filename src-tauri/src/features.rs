//! Şarkının enerji özellikleri: 60 saniyelik kesitten seviye, parlaklık, bas
//! akışı ve vuruş belirginliği. Anlamlandırma TypeScript'te (`tasteCore.ts`).
//!
//! ⚠️ Tanım değişirse `tasteCore.ts` katsayıları geçersiz kalır: önce
//! `scripts/taste/energy.py` ile yeniden ölç, sonra `FEATURES_VERSION`'ı artır.

use serde::Serialize;

pub const SAMPLE_RATE: usize = 11_025;
const HOP: usize = 256;
const BASS_HZ: f64 = 150.0;
const MIN_SECONDS: usize = 15;

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    pub rms: f64,
    pub bright: f64,
    pub low_flux: f64,
    pub pulse: f64,
}

/// Tek kutuplu alçak geçiren süzgeç.
fn low_pass(x: &[f64]) -> Vec<f64> {
    let a = 1.0 - (-2.0 * std::f64::consts::PI * BASS_HZ / SAMPLE_RATE as f64).exp();
    let mut y = 0.0;
    x.iter()
        .map(|v| {
            y += a * (v - y);
            y
        })
        .collect()
}

fn frame_energy(x: &[f64]) -> Vec<f64> {
    x.chunks_exact(HOP)
        .map(|c| c.iter().map(|v| v * v).sum::<f64>() / HOP as f64)
        .collect()
}

/// Ardışık karelerde dB cinsinden yükselişler (düşüşler 0).
fn rises(energy: &[f64]) -> Vec<f64> {
    let db: Vec<f64> = energy.iter().map(|e| 10.0 * (e + 1e-7).log10()).collect();
    db.windows(2).map(|w| (w[1] - w[0]).max(0.0)).collect()
}

fn mean(v: &[f64]) -> f64 {
    v.iter().sum::<f64>() / v.len().max(1) as f64
}

/// 60–200 BPM aralığındaki en güçlü özilinti (0..1).
fn pulse_clarity(flux: &[f64]) -> f64 {
    let m = mean(flux);
    let o: Vec<f64> = flux.iter().map(|v| v - m).collect();
    let corr = |lag: usize| -> f64 { o.iter().zip(&o[lag..]).map(|(a, b)| a * b).sum() };
    let fps = SAMPLE_RATE as f64 / HOP as f64;
    let (lo, hi) = ((fps * 60.0 / 200.0) as usize, (fps * 60.0 / 60.0) as usize);
    let best = (lo..hi.min(o.len())).map(corr).fold(f64::MIN, f64::max);
    best / (corr(0) + 1e-9)
}

/// `pcm`: 11025 Hz mono 16 bit. 15 sn'den kısa ya da sessiz kesitte None.
pub fn analyze(pcm: &[i16]) -> Option<Features> {
    if pcm.len() < SAMPLE_RATE * MIN_SECONDS {
        return None;
    }
    let x: Vec<f64> = pcm.iter().map(|v| f64::from(*v) / 32768.0).collect();
    let power = mean(&frame_energy(&x)) + 1e-12;
    let rms = 10.0 * power.log10();
    if rms < -70.0 {
        return None;
    }
    let diff = x.windows(2).map(|w| (w[1] - w[0]).powi(2)).sum::<f64>() / (x.len() - 1) as f64;
    let low = rises(&frame_energy(&low_pass(&low_pass(&x))));
    let f = Features {
        rms,
        bright: (diff / power).sqrt(),
        low_flux: mean(&low),
        pulse: pulse_clarity(&low),
    };
    [f.rms, f.bright, f.low_flux, f.pulse]
        .iter()
        .all(|v| v.is_finite())
        .then_some(f)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(hz: f64, amp: f64, gate_bpm: Option<f64>) -> Vec<i16> {
        (0..SAMPLE_RATE * 30)
            .map(|i| {
                let t = i as f64 / SAMPLE_RATE as f64;
                let on = gate_bpm.is_none_or(|b| (t * b / 60.0).fract() < 0.3);
                let v = (2.0 * std::f64::consts::PI * hz * t).sin() * if on { amp } else { 0.01 };
                (v * 32767.0) as i16
            })
            .collect()
    }

    #[test]
    fn level_and_brightness_follow_the_signal() {
        let quiet = analyze(&tone(200.0, 0.05, None)).unwrap();
        let loud = analyze(&tone(200.0, 0.5, None)).unwrap();
        let bright = analyze(&tone(3000.0, 0.5, None)).unwrap();
        assert!((loud.rms - quiet.rms - 20.0).abs() < 0.2);
        assert!(bright.bright > 5.0 * loud.bright);
    }

    #[test]
    fn a_steady_beat_has_a_clear_pulse() {
        let beat = analyze(&tone(80.0, 0.6, Some(120.0))).unwrap();
        let drone = analyze(&tone(80.0, 0.6, None)).unwrap();
        assert!(beat.pulse > 0.5, "{beat:?}");
        assert!(beat.low_flux > 10.0 * drone.low_flux.max(0.001), "{beat:?} {drone:?}");
    }

    #[test]
    fn silence_and_short_clips_are_not_measured() {
        assert_eq!(analyze(&vec![0; SAMPLE_RATE * 30]), None);
        assert_eq!(analyze(&tone(200.0, 0.5, None)[..SAMPLE_RATE * 5]), None);
    }
}
