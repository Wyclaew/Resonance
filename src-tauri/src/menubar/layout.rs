//! Panelin yeri, biçimi ve yayı: saf hesap, AppKit'siz.
//!
//! Koordinatlar AppKit'in EKRAN koordinatıdır: nokta cinsinden (ölçekten
//! bağımsız), y yukarı doğru artar, her ekranın kendi başlangıcı vardır.

use super::hover::Zone;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub const fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Self { x, y, w, h }
    }
    pub fn right(&self) -> f64 {
        self.x + self.w
    }
    pub fn top(&self) -> f64 {
        self.y + self.h
    }
    pub fn mid_x(&self) -> f64 {
        self.x + self.w / 2.0
    }
    pub fn grow(&self, by: f64) -> Self {
        Self::new(self.x - by, self.y - by, self.w + 2.0 * by, self.h + 2.0 * by)
    }
    /// Üst ve sağ kenar da içeride sayılır: imleç ekranın en üst satırındayken
    /// y, ekran yüksekliğine EŞİT gelir (menü çubuğunun tepesine dayanmak).
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x <= self.right() && y >= self.y && y <= self.top()
    }
}

/// Panelin (cam gövdenin) boyu.
pub const PANEL_W: f64 = 324.0;
pub const PANEL_H: f64 = 186.0;
pub const RADIUS: f64 = 24.0;
/// Menü çubuğunun altı ile gövdenin üstü arasındaki boşluk (boyun buradan geçer).
pub const GAP: f64 = 7.0;
/// Boynun gövdenin içine giren payı: iki cam ek yeri göstermeden kaynaşır.
pub const NECK_SINK: f64 = 8.0;
/// Pencerenin gövdeden taşan payı: gölge ve yayın hafif taşması kesilmesin.
pub const MARGIN: f64 = 28.0;
/// Gövde ekranın yan kenarına bundan fazla yaklaşmaz.
const EDGE: f64 = 8.0;
/// Gövdenin kenarında imlece tanınan pay.
const SLOP: f64 = 5.0;
/// Boynun genişliği.
const NECK_W: f64 = 34.0;
/// Logonun arkasındaki sekmenin logo ortasından yukarı payı.
const TAB_RISE: f64 = 13.0;

/// Logonun imlecin bulunduğu EKRANDAKİ yeri.
///
/// Çoklu ekranda menü çubuğu her ekranda çizilir ama AppKit düğmenin yalnız
/// bir kopyasının konumunu verir. Menü çubuğu sağa yaslı olduğu için sağ
/// kenara uzaklık öteki ekranda da aynıdır; o da tutmazsa imleç logodadır.
pub fn logo_on_screen(logo: Rect, logo_screen: Rect, screen: Rect, pointer: (f64, f64)) -> Rect {
    if logo_screen == screen {
        return logo;
    }
    let x = screen.right() - (logo_screen.right() - logo.x);
    let y = screen.top() - (logo_screen.top() - logo.y);
    let mapped = Rect::new(x, y, logo.w, logo.h);
    if pointer.0 >= mapped.x && pointer.0 <= mapped.right() {
        mapped
    } else {
        Rect::new(pointer.0 - logo.w / 2.0, y, logo.w, logo.h)
    }
}

/// Bir açılışın yeri. Açık kaldığı sürece değişmez.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placement {
    pub logo: Rect,
    pub body: Rect,
}

impl Placement {
    pub fn new(logo: Rect, screen: Rect) -> Self {
        let max_x = (screen.right() - EDGE - PANEL_W).max(screen.x + EDGE);
        let x = (logo.mid_x() - PANEL_W / 2.0).clamp(screen.x + EDGE, max_x);
        let y = logo.y - GAP - PANEL_H;
        Self {
            logo,
            body: Rect::new(x, y, PANEL_W, PANEL_H),
        }
    }

    /// Pencere: üstü menü çubuğunun altına dayanır, öteki kenarlarda pay var.
    pub fn window(&self) -> Rect {
        let b = self.body;
        Rect::new(
            b.x - MARGIN,
            b.y - MARGIN,
            b.w + 2.0 * MARGIN,
            b.h + MARGIN + GAP,
        )
    }

    /// Logonun arkasındaki sekme (ekran koordinatı): menü çubuğunun altından
    /// logonun üstüne kadar; alttan boyunla birleşir.
    pub fn tab(&self) -> Rect {
        let l = self.logo;
        Rect::new(
            l.mid_x() - NECK_W / 2.0,
            l.y,
            NECK_W,
            (l.h / 2.0 + TAB_RISE).min(l.h),
        )
    }

    /// Ekran noktası → içeriğin CSS noktası (sol üst köşeden, y aşağı).
    pub fn to_content(&self, x: f64, y: f64) -> (f64, f64) {
        (x - self.body.x, self.body.top() - y)
    }

    pub fn zone(&self, x: f64, y: f64) -> Zone {
        if self.logo.contains(x, y) {
            Zone::Logo
        } else if self.body.grow(SLOP).contains(x, y) {
            Zone::Panel
        } else if y <= self.logo.y && y >= self.body.top() && x >= self.body.x && x <= self.body.right()
        {
            Zone::Bridge
        } else {
            Zone::Outside
        }
    }

    /// `p` ilerlemesindeki biçim (0: logonun altında küçük damla, 1: tam panel).
    /// Koordinatlar PENCERE içidir.
    pub fn shape(&self, p: f64) -> Shape {
        let win = self.window();
        let b = Rect::new(self.body.x - win.x, self.body.y - win.y, self.body.w, self.body.h);
        // Damla: logonun tam altı, ama gövdenin köşe yuvarlağının içinde kalsın.
        let cx = (self.logo.mid_x() - win.x).clamp(
            b.x + RADIUS + NECK_W / 2.0,
            b.right() - RADIUS - NECK_W / 2.0,
        );
        // Genişlik önden gider, yükseklik arkadan: sıvı gibi önce yayılır.
        let pw = ease_lead(p);
        let ph = p;
        let w = lerp(NECK_W, b.w, pw);
        let h = lerp(14.0, b.h, ph);
        let left = lerp(cx - NECK_W / 2.0, b.x, pw);
        let body = Rect::new(left, b.top() - h, w, h);
        Shape {
            body,
            radius: RADIUS.min(h / 2.0).min(w / 2.0),
            neck: Rect::new(cx - NECK_W / 2.0, b.top() - NECK_SINK, NECK_W, GAP + NECK_SINK),
            alpha: (p / 0.18).clamp(0.0, 1.0),
            content: smoothstep((p - 0.35) / 0.5),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shape {
    pub body: Rect,
    pub radius: f64,
    pub neck: Rect,
    /// Tüm pencerenin görünürlüğü.
    pub alpha: f64,
    /// İçeriğin görünürlüğü: cam büyürken arkadan belirir.
    pub content: f64,
}

fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}
fn smoothstep(t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}
/// 0..1 arasında öne geçer, uçlarda ve 1'in üstünde (yay taşması) `p` ile aynı.
fn ease_lead(p: f64) -> f64 {
    if p >= 1.0 {
        return p;
    }
    let q = 1.0 - p.max(0.0);
    1.0 - q * q
}

/// Kesilebilir yay: hedef değişince konum ve hız olduğu gibi kalır, bu yüzden
/// animasyon baştan başlamaz, kaldığı yerden döner.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Spring {
    pub value: f64,
    pub velocity: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Tuning {
    /// Yayın salınım süresi (sn): küçükse çevik.
    pub response: f64,
    /// 1: hiç taşmaz, küçükse hafif taşar.
    pub damping: f64,
}

pub const OPENING: Tuning = Tuning {
    response: 0.30,
    damping: 0.84,
};
pub const CLOSING: Tuning = Tuning {
    response: 0.26,
    damping: 1.0,
};
/// "Hareketi azalt": biçim değişmez, yalnız kısa solma; taşma da olmaz.
pub const FADING: Tuning = Tuning {
    response: 0.16,
    damping: 1.0,
};

impl Spring {
    pub const REST: Spring = Spring {
        value: 0.0,
        velocity: 0.0,
    };

    /// `dt` saniye ilerletir. Uzun kareler (uyku, takılma) sınırlanır ve küçük
    /// adımlara bölünür ki yay patlamasın.
    pub fn advance(self, target: f64, tuning: Tuning, dt: f64) -> Spring {
        const STEP: f64 = 1.0 / 480.0;
        let omega = std::f64::consts::TAU / tuning.response;
        let mut s = self;
        let mut left = dt.clamp(0.0, 0.05);
        while left > 0.0 {
            let h = left.min(STEP);
            let accel =
                omega * omega * (target - s.value) - 2.0 * tuning.damping * omega * s.velocity;
            s.velocity += accel * h;
            s.value += s.velocity * h;
            left -= h;
        }
        s
    }

    pub fn settled(self, target: f64) -> bool {
        (self.value - target).abs() < 0.0015 && self.velocity.abs() < 0.02
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Rect = Rect::new(0.0, 0.0, 1470.0, 956.0);

    fn logo_at(x: f64) -> Rect {
        Rect::new(x, 923.0, 34.0, 33.0)
    }

    #[test]
    fn panel_hangs_centred_under_the_logo() {
        let p = Placement::new(logo_at(800.0), SCREEN);
        assert_eq!(p.body.mid_x(), 817.0);
        assert_eq!(p.body.top(), 923.0 - GAP);
        assert_eq!(p.window().top(), 923.0);
    }

    #[test]
    fn panel_never_leaves_the_screen() {
        for x in [0.0, 5.0, 700.0, 1300.0, 1436.0] {
            let b = Placement::new(logo_at(x), SCREEN).body;
            assert!(b.x >= 8.0 && b.right() <= 1462.0, "{x}: {b:?}");
        }
        // Başlangıcı sıfır olmayan ikinci ekran (solda, yukarıda).
        let left = Rect::new(-1920.0, 300.0, 1920.0, 1080.0);
        let b = Placement::new(Rect::new(-40.0, 1356.0, 34.0, 24.0), left).body;
        assert!(b.right() <= -8.0 && b.x >= -1912.0);
        assert_eq!(b.top(), 1356.0 - GAP);
    }

    #[test]
    fn pointer_maps_to_content_from_the_top_left() {
        let p = Placement::new(logo_at(800.0), SCREEN);
        assert_eq!(p.to_content(p.body.x, p.body.top()), (0.0, 0.0));
        assert_eq!(p.to_content(p.body.right(), p.body.y), (PANEL_W, PANEL_H));
    }

    #[test]
    fn neck_stays_under_the_logo_at_the_edge() {
        let p = Placement::new(logo_at(1420.0), SCREEN);
        let win = p.window();
        let s = p.shape(1.0);
        let neck = s.neck.mid_x() + win.x;
        // Köşe yuvarlağı yüzünden en çok birkaç nokta içeride kalabilir.
        assert!((neck - p.logo.mid_x()).abs() < 25.0);
        assert!(s.neck.right() <= s.body.right() && s.neck.x >= s.body.x);
    }

    #[test]
    fn zones_cover_the_way_from_logo_to_panel() {
        let p = Placement::new(logo_at(800.0), SCREEN);
        let x = 817.0;
        let mut y = 956.0;
        // En üst satırdan panelin ortasına düz inerken hiç dışarı düşmemeli.
        while y > p.body.y + PANEL_H / 2.0 {
            assert_ne!(p.zone(x, y), Zone::Outside, "y={y}");
            y -= 0.5;
        }
        assert_eq!(p.zone(x, 940.0), Zone::Logo);
        assert_eq!(p.zone(700.0, 940.0), Zone::Outside);
        assert_eq!(p.zone(x, p.body.y - 20.0), Zone::Outside);
    }

    #[test]
    fn logo_is_mapped_to_the_pointer_screen() {
        let second = Rect::new(1470.0, -100.0, 2560.0, 1440.0);
        let logo = logo_at(1000.0);
        assert_eq!(logo_on_screen(logo, SCREEN, SCREEN, (1010.0, 940.0)), logo);
        // Sağ kenara uzaklık korunur.
        let m = logo_on_screen(logo, SCREEN, second, (3570.0, 1330.0));
        assert_eq!(second.right() - m.right(), SCREEN.right() - logo.right());
        assert_eq!(m.top(), second.top());
        // Sıra tutmuyorsa imlecin altı esas alınır.
        let m = logo_on_screen(logo, SCREEN, second, (3000.0, 1330.0));
        assert_eq!(m.mid_x(), 3000.0);
    }

    #[test]
    fn shape_grows_from_a_drop_to_the_full_panel() {
        let p = Placement::new(logo_at(800.0), SCREEN);
        let start = p.shape(0.0);
        assert!(start.body.w < 40.0 && start.body.h < 20.0 && start.alpha == 0.0);
        let end = p.shape(1.0);
        assert_eq!((end.body.w, end.body.h), (PANEL_W, PANEL_H));
        assert_eq!((end.alpha, end.content), (1.0, 1.0));
        // Yayın hafif taşması pencere payının içinde kalmalı.
        let over = p.shape(1.04);
        let win = p.window();
        assert!(over.body.x >= 0.0 && over.body.right() <= win.w && over.body.y >= 0.0);
        // Üst kenar hiç oynamaz: panel logodan aşağı büyür.
        for i in 0..=10 {
            let s = p.shape(i as f64 / 10.0);
            assert!((s.body.top() - end.body.top()).abs() < 1e-9);
        }
    }

    fn run(mut s: Spring, target: f64, t: Tuning, ms: u64) -> (Spring, f64) {
        let mut peak = s.value;
        for _ in 0..(ms * 120 / 1000) {
            s = s.advance(target, t, 1.0 / 120.0);
            peak = peak.max(s.value);
        }
        (s, peak)
    }

    #[test]
    fn opening_takes_about_a_quarter_second() {
        let (at_120, _) = run(Spring::REST, 1.0, OPENING, 120);
        assert!(at_120.value < 0.9);
        let (at_280, peak) = run(Spring::REST, 1.0, OPENING, 280);
        assert!((at_280.value - 1.0).abs() < 0.02, "{at_280:?}");
        assert!(peak < 1.03, "taşma fazla: {peak}");
    }

    #[test]
    fn interrupted_animation_continues_from_where_it_was() {
        let (mid, _) = run(Spring::REST, 1.0, OPENING, 80);
        assert!(mid.value > 0.2 && mid.value < 0.8);
        let next = mid.advance(0.0, CLOSING, 1.0 / 120.0);
        assert!((next.value - mid.value).abs() < 0.12, "sıçrama");
        let (end, _) = run(mid, 0.0, CLOSING, 600);
        assert!(end.settled(0.0));
    }

    #[test]
    fn long_frames_do_not_blow_up() {
        let s = Spring::REST.advance(1.0, OPENING, 30.0);
        assert!(s.value.is_finite() && s.value < 1.2);
    }
}
