// Ses kaynağının son katı: EQ → parça kazancı → tepe sınırlayıcı.
//
// ⭐ NEDEN KAYNAĞIN İÇİNDE: parça kazancı eskiden `Sink::set_volume` ile
// veriliyordu. İki sorunu vardı:
//  • Kazanç tüm çıkışa uygulandığı için şarkı BAŞLADIKTAN sonra değişiyor,
//    crossfade'de sönmekte olan eski şarkı da sıçrıyordu.
//  • Ses 1.0'da kırpıldığı için yükseltme (kısık parça, %100 üstü ses) ses
//    tam açıkken kayboluyordu.
// Artık her kaynağın KENDİ kazancı var ve ilk örnekten itibaren doğru.
//
// ⭐ SINIRLAYICI: ileriye bakan (look-ahead) tepe sınırlayıcı. Çıkış hiçbir
// zaman tavanı aşmaz, kazanç tepeye gelmeden YUMUŞAKÇA iner (kırpma ve
// cızırtı yok). Tavanın altındaki sinyal bit bit aynı geçer; tek etkisi
// sabit 3 ms gecikmedir. Hep zincirde durur, böylece EQ ya da kazanç
// açılınca tık sesi oluşmaz.

use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rodio::source::SeekError;
use rodio::Source;

use crate::eq::{EqProcessor, EqShared};
use crate::levels::{Levels, Meter};

const MAX_CH: usize = 8;
type Frame = [f32; MAX_CH];

/// Çıkış tavanı (−0.1 dBFS).
const CEILING: f64 = 0.988_553;
const LOOKAHEAD_SEC: f64 = 0.003;
const RELEASE_SEC: f64 = 0.12;
/// Kazanç değişimi bu sürede yumuşakça uygulanır (tık olmasın).
const GAIN_SMOOTH_SEC: f64 = 0.03;
/// En yüksek toplam kazanç: eşitleme (+6 dB) × ses yükseltici (+6 dB).
pub const MAX_GAIN: f32 = 4.0;
/// EQ ayarı bu kadar karede bir denetlenir (~10 ms).
const CHECK_EVERY: u32 = 512;

/// Ses motoru ile çalan kaynağın paylaştığı kazanç (lineer).
pub struct SharedGain(AtomicU32);

impl SharedGain {
    pub fn new(v: f32) -> Arc<Self> {
        let g = Self(AtomicU32::new(0));
        g.set(v);
        Arc::new(g)
    }
    pub fn set(&self, v: f32) {
        let v = if v.is_finite() { v.clamp(0.0, MAX_GAIN) } else { 1.0 };
        self.0.store(v.to_bits(), Ordering::Relaxed);
    }
    fn get(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }
}

/// Kayan pencere en küçüğü + kutu ortalaması ile ileriye bakan sınırlayıcı.
struct Limiter {
    window: usize,
    release: f64,
    delay: VecDeque<Frame>,
    /// (kare no, gereken kazanç) — artan sırada tutulan pencere en küçüğü.
    mins: VecDeque<(u64, f64)>,
    history: VecDeque<f64>,
    sum: f64,
    /// Art arda kaç kare tam 1.0: ortalama bit bit 1 olsun diye izlenir.
    unity_run: usize,
    env: f64,
    n: u64,
    /// Kaynak bittikten sonra hatta kalan gerçek kare sayısı.
    tail: Option<usize>,
}

impl Limiter {
    fn new(rate: u32) -> Self {
        let rate = rate.max(8000) as f64;
        let window = ((rate * LOOKAHEAD_SEC) as usize).max(8);
        Self {
            window,
            release: 1.0 - (-1.0 / (RELEASE_SEC * rate)).exp(),
            delay: VecDeque::with_capacity(window + 1),
            mins: VecDeque::with_capacity(window + 1),
            history: std::iter::repeat(1.0).take(window).collect(),
            sum: window as f64,
            unity_run: window,
            env: 1.0,
            n: 0,
            tail: None,
        }
    }

    /// Bir kare alır; gecikme hattı dolduysa bir kare verir.
    fn push(&mut self, frame: Frame) -> Option<Frame> {
        let peak = frame.iter().fold(0.0f64, |m, s| m.max(s.abs() as f64));
        let need = if peak > CEILING { CEILING / peak } else { 1.0 };
        while self.mins.back().is_some_and(|&(_, g)| g >= need) {
            self.mins.pop_back();
        }
        self.mins.push_back((self.n, need));
        while self
            .mins
            .front()
            .is_some_and(|&(i, _)| i + self.window as u64 <= self.n)
        {
            self.mins.pop_front();
        }
        self.n += 1;

        let floor = self.mins.front().map(|&(_, g)| g).unwrap_or(1.0);
        self.env = if floor < self.env {
            floor
        } else {
            let e = self.env + (floor - self.env) * self.release;
            // Üstel yaklaşma 1'e hiç varmaz: yeterince yaklaşınca otur.
            if floor >= 1.0 && e > 0.999_99 { 1.0 } else { e.min(floor) }
        };
        self.sum += self.env - self.history.pop_front().unwrap_or(1.0);
        self.history.push_back(self.env);
        self.unity_run = if self.env == 1.0 { self.unity_run + 1 } else { 0 };

        self.delay.push_back(frame);
        if self.delay.len() < self.window {
            return None;
        }
        let mut out = self.delay.pop_front()?;
        if self.unity_run >= self.window {
            self.sum = self.window as f64; // biriken yuvarlama hatasını sil
        } else {
            let g = (self.sum / self.window as f64) as f32;
            for s in out.iter_mut() {
                *s = (*s * g).clamp(-1.0, 1.0);
            }
        }
        Some(out)
    }

    /// Kaynak bitti: gecikme hattında kalan gerçek kareleri sırayla ver.
    fn flush(&mut self) -> Option<Frame> {
        let left = *self.tail.get_or_insert(self.delay.len());
        if left == 0 {
            return None;
        }
        self.tail = Some(left - 1);
        // Hat dolana kadar (çok kısa kaynak) sessizlik it; sonra her itişte
        // bir gerçek kare çıkar.
        loop {
            if let Some(f) = self.push([0.0; MAX_CH]) {
                return Some(f);
            }
        }
    }
}

/// rodio kaynağını saran son kat. Çıktı f32.
pub struct OutputSource<S: Source<Item = i16>> {
    inner: S,
    eq: EqProcessor,
    gain: Arc<SharedGain>,
    current_gain: f32,
    gain_step: f32,
    limiter: Limiter,
    /// Görseller için canlı seviye; sinyale dokunmaz.
    meter: Option<Meter>,
    rate: u32,
    channels: usize,
    out: Frame,
    out_pos: usize,
    since_check: u32,
    ended: bool,
}

impl<S: Source<Item = i16>> OutputSource<S> {
    pub fn new(inner: S, eq: Arc<EqShared>, gain: Arc<SharedGain>) -> Self {
        let rate = inner.sample_rate();
        let ch = inner.channels();
        let channels = (ch as usize).clamp(1, MAX_CH);
        Self {
            eq: EqProcessor::new(eq, rate, ch),
            current_gain: gain.get(),
            gain,
            gain_step: gain_step(rate),
            limiter: Limiter::new(rate),
            meter: None,
            rate,
            channels,
            out: [0.0; MAX_CH],
            out_pos: channels, // ilk istekte kare üretilsin
            since_check: 0,
            ended: false,
            inner,
        }
    }

    /// Çıkıştaki sesin seviyesini `levels`'a yazdırır.
    pub fn with_levels(mut self, levels: Arc<Levels>) -> Self {
        self.meter = Some(Meter::new(levels, self.rate));
        self
    }

    /// Çözümleyici PANİKLERSE (bozuk dosya) parça biter, uygulama yaşar.
    /// Panikten sonra kaynağa bir daha dokunulmaz.
    fn pull(&mut self) -> Option<i16> {
        if self.ended {
            return None;
        }
        let inner = &mut self.inner;
        let got = catch_unwind(AssertUnwindSafe(|| inner.next())).unwrap_or_else(|_| {
            log::error!("ses çözümleyici panikledi, parça burada bitiyor");
            None
        });
        self.ended = got.is_none();
        got
    }

    fn refresh(&mut self) {
        let (rate, ch) = (self.inner.sample_rate(), self.inner.channels());
        let channels = (ch as usize).clamp(1, MAX_CH);
        if rate != self.rate || channels != self.channels {
            self.rate = rate;
            self.channels = channels;
            self.limiter = Limiter::new(rate);
            self.gain_step = gain_step(rate);
            if let Some(m) = self.meter.as_mut() {
                m.reset(rate);
            }
        }
        if let Some(m) = self.meter.as_mut() {
            m.refresh(rate);
        }
        self.eq.refresh(rate, ch, false);
    }

    fn next_frame(&mut self) -> Option<Frame> {
        loop {
            if !self.ended && self.since_check == 0 {
                self.refresh();
                self.since_check = CHECK_EVERY;
            }
            self.since_check = self.since_check.saturating_sub(1);

            let mut frame = [0.0f32; MAX_CH];
            let Some(first) = self.pull() else {
                return self.limiter.flush();
            };
            // i16 → [-1, 1) (rodio Sample::to_f32 ile aynı ölçek).
            frame[0] = first as f32 / 32768.0;
            for slot in frame.iter_mut().take(self.channels).skip(1) {
                *slot = self.pull().unwrap_or(0) as f32 / 32768.0;
            }
            let target = self.gain.get();
            if self.current_gain != target {
                let d = target - self.current_gain;
                self.current_gain = if d.abs() < 1e-4 {
                    target
                } else {
                    self.current_gain + d * self.gain_step
                };
            }
            for s in frame.iter_mut().take(self.channels) {
                *s = self.eq.process(*s) * self.current_gain;
            }
            if let Some(out) = self.limiter.push(frame) {
                return Some(out);
            }
        }
    }
}

fn gain_step(rate: u32) -> f32 {
    (1.0 - (-1.0 / (GAIN_SMOOTH_SEC * rate.max(8000) as f64)).exp()) as f32
}

impl<S: Source<Item = i16>> Iterator for OutputSource<S> {
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<f32> {
        if self.out_pos >= self.channels {
            self.out = self.next_frame()?;
            if let Some(m) = self.meter.as_mut() {
                m.push(&self.out[..self.channels]);
            }
            self.out_pos = 0;
        }
        let s = self.out[self.out_pos];
        self.out_pos += 1;
        Some(s)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl<S: Source<Item = i16>> Source for OutputSource<S> {
    fn current_frame_len(&self) -> Option<usize> {
        // Kaynak bitti, yalnız gecikme hattı boşalıyor: biçim artık değişmez.
        if self.ended {
            None
        } else {
            self.inner.current_frame_len()
        }
    }
    fn channels(&self) -> u16 {
        self.channels as u16
    }
    fn sample_rate(&self) -> u32 {
        self.rate
    }
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        let inner = &mut self.inner;
        catch_unwind(AssertUnwindSafe(|| inner.try_seek(pos))).unwrap_or(Err(
            SeekError::NotSupported {
                underlying_source: "bozuk dosya",
            },
        ))?;
        // Sıçramadan sonra eski örneklerin kalıntısı tık yapmasın.
        self.eq.reset();
        self.limiter = Limiter::new(self.rate);
        if let Some(m) = self.meter.as_mut() {
            m.reset(self.rate);
        }
        self.out_pos = self.channels;
        self.ended = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eq::{EqParams, BANDS};

    struct Pcm {
        data: Vec<i16>,
        at: usize,
        ch: u16,
        panic_at: Option<usize>,
    }
    impl Iterator for Pcm {
        type Item = i16;
        fn next(&mut self) -> Option<i16> {
            if self.panic_at == Some(self.at) {
                panic!("sentetik çözümleyici paniği");
            }
            let s = self.data.get(self.at).copied();
            self.at += 1;
            s
        }
    }
    impl Source for Pcm {
        fn current_frame_len(&self) -> Option<usize> {
            None
        }
        fn channels(&self) -> u16 {
            self.ch
        }
        fn sample_rate(&self) -> u32 {
            44100
        }
        fn total_duration(&self) -> Option<Duration> {
            None
        }
        fn try_seek(&mut self, _: Duration) -> Result<(), SeekError> {
            self.at = 0;
            Ok(())
        }
    }

    fn sine(amp: f32, frames: usize, ch: u16) -> Pcm {
        let data = (0..frames)
            .flat_map(|i| {
                let v = (amp * (i as f32 * 0.05).sin() * 32767.0) as i16;
                std::iter::repeat(v).take(ch as usize)
            })
            .collect();
        Pcm { data, at: 0, ch, panic_at: None }
    }
    fn chain(src: Pcm, gain: f32) -> OutputSource<Pcm> {
        OutputSource::new(src, Arc::new(EqShared::default()), SharedGain::new(gain))
    }

    #[test]
    fn unity_gain_is_bit_exact_and_loses_nothing() {
        let src = sine(0.98, 5000, 2);
        let want: Vec<f32> = src.data.iter().map(|s| *s as f32 / 32768.0).collect();
        let got: Vec<f32> = chain(src, 1.0).collect();
        assert_eq!(got.len(), want.len());
        assert!(got.iter().zip(&want).all(|(a, b)| a.to_bits() == b.to_bits()));
    }

    #[test]
    fn metering_does_not_touch_the_signal() {
        use std::sync::atomic::AtomicBool;
        let plain: Vec<f32> = chain(sine(0.98, 5000, 2), 1.0).collect();
        let levels = Levels::new(Arc::new(AtomicBool::new(true)));
        let metered: Vec<f32> =
            chain(sine(0.98, 5000, 2), 1.0).with_levels(levels.clone()).collect();
        assert_eq!(plain, metered);
        assert!(levels.read().rms > 0.5);
    }

    #[test]
    fn very_short_source_is_not_swallowed() {
        assert_eq!(chain(sine(0.5, 3, 2), 1.0).count(), 6);
        assert_eq!(chain(sine(0.5, 0, 2), 1.0).count(), 0);
    }

    #[test]
    fn boosting_a_loud_track_never_exceeds_the_ceiling() {
        let got: Vec<f32> = chain(sine(0.95, 44100, 2), 2.0).collect();
        let peak = got.iter().fold(0.0f32, |m, s| m.max(s.abs()));
        assert!(peak as f64 <= CEILING + 1e-6, "tepe {peak}");
        assert!(peak > 0.95, "gereğinden çok kısıldı: {peak}");
    }

    #[test]
    fn quiet_track_really_gets_louder_from_the_first_sample() {
        let src = sine(0.2, 4000, 1);
        let want: Vec<f32> = src.data.iter().map(|s| *s as f32 / 32768.0 * 2.0).collect();
        let got: Vec<f32> = chain(src, 2.0).collect();
        assert!(got.iter().zip(&want).all(|(a, b)| (a - b).abs() < 1e-6));
    }

    #[test]
    fn eq_plus_boost_stays_finite_and_limited() {
        let eq = Arc::new(EqShared::default());
        eq.set(EqParams { enabled: true, preamp_db: 12.0, gains_db: [12.0; BANDS] });
        let out: Vec<f32> =
            OutputSource::new(sine(0.99, 44100, 2), eq, SharedGain::new(MAX_GAIN)).collect();
        assert!(out.iter().all(|s| s.is_finite() && (*s as f64).abs() <= CEILING + 1e-6));
    }

    #[test]
    fn gain_change_mid_track_is_gradual() {
        let gain = SharedGain::new(1.0);
        let src = Pcm { data: vec![8000; 20000], at: 0, ch: 1, panic_at: None };
        let mut s = OutputSource::new(src, Arc::new(EqShared::default()), gain.clone());
        let mut prev = s.next().unwrap();
        for i in 0..15000 {
            if i == 1000 {
                gain.set(0.25);
            }
            let v = s.next().unwrap();
            assert!((v - prev).abs() < 0.001, "sıçrama {prev} → {v}");
            prev = v;
        }
        assert!((prev - 8000.0 / 32768.0 * 0.25).abs() < 1e-4);
    }

    #[test]
    fn decoder_panic_ends_the_track_instead_of_the_app() {
        let mut src = sine(0.5, 1000, 2);
        src.panic_at = Some(600);
        let n = chain(src, 1.0).count();
        assert_eq!(n, 600);
    }
}
