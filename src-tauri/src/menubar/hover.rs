//! Üstüne gelme durum makinesi: saf, saatsiz, AppKit'siz.
//!
//! Zaman dışarıdan (ms) verilir; böylece geç giriş, boşluktan geçiş, hızlı
//! girip çıkma ve sabitleme gerçek imleç olmadan sınanabilir.

/// İmleç logoda bu kadar kalmadan açılmaz (yanından geçerken açılmasın).
pub const OPEN_DELAY_MS: u64 = 110;
/// İmleç dışarı çıkınca bu kadar beklenir (köşeden dolanırken kapanmasın).
pub const CLOSE_GRACE_MS: u64 = 280;

/// İmlecin o an bulunduğu yer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Zone {
    Logo,
    /// Logo ile panel arasındaki boşluk: açık paneli tutar, kapalıyı açmaz.
    Bridge,
    Panel,
    Outside,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Closed,
    /// Logoya girildi, niyet bekleniyor.
    Arming { since: u64 },
    Open,
    /// Dışarı çıkıldı, hoşgörü süresi işliyor.
    Leaving { since: u64 },
    /// Tıklandı: imleç nerede olursa olsun açık.
    Pinned,
    /// Bilerek kapatıldı (Esc, yeniden tıklama, menü). İmleç hâlâ logodaysa
    /// hemen geri açılmasın diye önce uzaklaşması beklenir.
    Dismissed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Pointer {
        zone: Zone,
        /// Panelde başlamış bir sürükleme sürüyor (ses, ilerleme).
        dragging: bool,
        /// Panel hâlâ ekranda (kapanış animasyonu bitmedi).
        showing: bool,
    },
    ClickLogo,
    ClickOutside,
    Dismiss,
}

impl Phase {
    /// Panel açık mı olmalı (hedef durum; animasyon oraya gider)?
    pub fn wants_open(self) -> bool {
        matches!(self, Phase::Open | Phase::Leaving { .. } | Phase::Pinned)
    }

    pub fn is_pinned(self) -> bool {
        self == Phase::Pinned
    }

    pub fn step(self, event: Event, now: u64) -> Phase {
        match event {
            Event::ClickLogo if self.is_pinned() => Phase::Dismissed,
            Event::ClickLogo => Phase::Pinned,
            Event::ClickOutside if self.is_pinned() => Phase::Closed,
            Event::ClickOutside => self,
            Event::Dismiss => Phase::Dismissed,
            Event::Pointer {
                zone,
                dragging,
                showing,
            } => self.pointer(zone, dragging, showing, now),
        }
    }

    fn pointer(self, zone: Zone, dragging: bool, showing: bool, now: u64) -> Phase {
        let inside = dragging || zone != Zone::Outside;
        match self {
            Phase::Pinned => Phase::Pinned,
            Phase::Dismissed if zone == Zone::Outside => Phase::Closed,
            Phase::Dismissed => Phase::Dismissed,
            // Geri çekilirken imleç dönerse niyet zaten belli: beklemeden aç.
            Phase::Closed if showing && matches!(zone, Zone::Logo | Zone::Panel) => Phase::Open,
            Phase::Closed if zone == Zone::Logo => Phase::Arming { since: now },
            Phase::Closed => Phase::Closed,
            Phase::Arming { .. } if zone != Zone::Logo => Phase::Closed,
            Phase::Arming { since } if now.saturating_sub(since) >= OPEN_DELAY_MS => Phase::Open,
            Phase::Arming { since } => Phase::Arming { since },
            Phase::Open if inside => Phase::Open,
            Phase::Open => Phase::Leaving { since: now },
            Phase::Leaving { .. } if inside => Phase::Open,
            Phase::Leaving { since } if now.saturating_sub(since) >= CLOSE_GRACE_MS => {
                Phase::Closed
            }
            Phase::Leaving { since } => Phase::Leaving { since },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 10 ms'lik örneklerle imleci `zone` içinde `ms` kadar tutar.
    fn hold(mut p: Phase, now: &mut u64, zone: Zone, ms: u64, showing: bool) -> Phase {
        let end = *now + ms;
        while *now < end {
            let e = Event::Pointer {
                zone,
                dragging: false,
                showing,
            };
            p = p.step(e, *now);
            *now += 10;
        }
        p
    }

    #[test]
    fn passing_over_the_logo_does_not_open() {
        let mut now = 0;
        let p = hold(Phase::Closed, &mut now, Zone::Logo, 90, false);
        assert!(!p.wants_open());
        let p = hold(p, &mut now, Zone::Outside, 10, false);
        assert_eq!(p, Phase::Closed);
        // Yeniden girişte süre baştan sayılır.
        let p = hold(p, &mut now, Zone::Logo, 90, false);
        assert!(!p.wants_open());
    }

    #[test]
    fn dwelling_on_the_logo_opens() {
        let mut now = 0;
        let p = hold(Phase::Closed, &mut now, Zone::Logo, 130, false);
        assert_eq!(p, Phase::Open);
    }

    #[test]
    fn crossing_the_gap_keeps_it_open() {
        let mut now = 0;
        let p = hold(Phase::Open, &mut now, Zone::Bridge, 1000, true);
        assert_eq!(p, Phase::Open);
        // Köşeden dolanma: kısa süre dışarıda kalmak da kapatmaz.
        let p = hold(p, &mut now, Zone::Outside, 200, true);
        assert!(p.wants_open());
        assert_eq!(hold(p, &mut now, Zone::Panel, 10, true), Phase::Open);
    }

    #[test]
    fn gap_alone_does_not_open_a_closed_panel() {
        let mut now = 0;
        let p = hold(Phase::Closed, &mut now, Zone::Bridge, 1000, false);
        assert_eq!(p, Phase::Closed);
    }

    #[test]
    fn leaving_closes_after_the_grace_period() {
        let mut now = 0;
        let p = hold(Phase::Open, &mut now, Zone::Outside, CLOSE_GRACE_MS + 20, true);
        assert_eq!(p, Phase::Closed);
    }

    #[test]
    fn fast_in_and_out_changes_target_at_most_once() {
        // 40 ms'de bir girip çıkan imleç açık paneli titretmemeli.
        let mut now = 0;
        let mut p = Phase::Open;
        for _ in 0..40 {
            p = hold(p, &mut now, Zone::Outside, 40, true);
            assert!(p.wants_open());
            p = hold(p, &mut now, Zone::Logo, 40, true);
            assert!(p.wants_open());
        }
        // Kapalıyken aynı hareket hiç açmamalı.
        let mut p = Phase::Closed;
        for _ in 0..40 {
            p = hold(p, &mut now, Zone::Logo, 40, false);
            p = hold(p, &mut now, Zone::Outside, 40, false);
            assert!(!p.wants_open());
        }
    }

    #[test]
    fn returning_during_retraction_reopens_at_once() {
        let mut now = 0;
        assert_eq!(hold(Phase::Closed, &mut now, Zone::Panel, 10, true), Phase::Open);
        assert_eq!(hold(Phase::Closed, &mut now, Zone::Logo, 10, true), Phase::Open);
    }

    #[test]
    fn dragging_out_of_the_panel_keeps_it_open() {
        let e = Event::Pointer {
            zone: Zone::Outside,
            dragging: true,
            showing: true,
        };
        assert_eq!(Phase::Open.step(e, 5000), Phase::Open);
        assert_eq!(Phase::Leaving { since: 0 }.step(e, 5000), Phase::Open);
    }

    #[test]
    fn click_pins_and_pointer_cannot_close_it() {
        let mut now = 0;
        for start in [Phase::Closed, Phase::Arming { since: 0 }, Phase::Open] {
            let p = start.step(Event::ClickLogo, now);
            assert_eq!(hold(p, &mut now, Zone::Outside, 2000, true), Phase::Pinned);
        }
        assert_eq!(Phase::Pinned.step(Event::ClickOutside, now), Phase::Closed);
        assert_eq!(Phase::Open.step(Event::ClickOutside, now), Phase::Open);
    }

    #[test]
    fn dismissed_panel_waits_for_the_pointer_to_leave() {
        let mut now = 0;
        for event in [Event::ClickLogo, Event::Dismiss] {
            let p = Phase::Pinned.step(event, now);
            assert!(!p.wants_open());
            // İmleç hâlâ logoda: geri açılma yok, kapanış animasyonu sürerken bile.
            let p = hold(p, &mut now, Zone::Logo, 1000, true);
            assert_eq!(p, Phase::Dismissed);
            let p = hold(p, &mut now, Zone::Outside, 10, false);
            assert_eq!(hold(p, &mut now, Zone::Logo, 130, false), Phase::Open);
        }
    }
}
