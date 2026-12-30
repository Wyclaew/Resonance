//! AppKit tarafı. Buradaki her şey ANA İŞ PARÇACIĞINDA çalışır.
//!
//! ⚠️ Yeniden girilebilirlik: AppKit bir çağrının ORTASINDA bizi geri
//! çağırabilir (ör. `orderOut` → `resignKeyWindow`). Bu yüzden durum `Cell`
//! içinde tutulur, uzun süren hiçbir ödünç alma yoktur ve yeni durum AppKit
//! çağrılarından ÖNCE yazılır.

use std::cell::{Cell, OnceCell, RefCell};
use std::ptr::NonNull;
use std::rc::Rc;
use std::time::{Duration, Instant};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, NSObjectProtocol};
use objc2::{
    define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::{
    NSAccessibility, NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua,
    NSAppearanceNameDarkAqua, NSBackingStoreType, NSColor, NSEvent, NSEventMask,
    NSGlassEffectContainerView, NSGlassEffectView, NSMenu, NSPanel, NSResponder, NSScreen,
    NSStatusBarButton, NSStatusItem, NSStatusWindowLevel, NSView,
    NSVisualEffectBlendingMode, NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView,
    NSWindowAnimationBehavior, NSWindowCollectionBehavior, NSWindowStyleMask, NSWorkspace,
};
use objc2_foundation::{
    ns_string, NSNumber, NSObject, NSObjectNSKeyValueCoding, NSPoint, NSRect, NSRunLoop,
    NSRunLoopCommonModes, NSSize, NSString, NSTimer,
};
use objc2_quartz_core::{
    kCACornerCurveContinuous, CACornerMask, CADisplayLink, CATransaction,
};
use objc2_web_kit::WKWebView;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{AppHandle, Emitter, Listener};

use super::hover::{Event, Phase, Zone};
use super::layout::{
    logo_on_screen, Placement, Rect, Shape, Spring, CLOSING, FADING, NECK_SINK, OPENING, PANEL_H, PANEL_W,
};

/// İçerik penceresinin etiketi: eski mini oynatıcıyla aynı, çünkü köprü ve
/// izinler (capabilities/default.json) bu ada bağlı.
const LABEL: &str = "mini";
/// İmleç örnekleme aralığı. Yalnız imleç logodayken/panel açıkken çalışır.
const SAMPLE_SECS: f64 = 1.0 / 30.0;
/// Açılışın ağır işleri bitsin, sonra içerik önden yüklensin: ilk üstüne
/// gelişte boş panel görünmez.
const PREWARM: Duration = Duration::from_secs(3);

/// Camın üstündeki perde: (parlaklık, opaklık). Koyu cam beyaz bir pencerenin
/// üstünde orta griye çıkıyor, beyaz yazıya 2,1:1 karşıtlık kalıyordu; perdeyle
/// 7:1. `tintColor` bu işe yaramaz: ölçüldü, zemini ters yöne itiyor.
const VEIL_DARK: (f64, f64) = (0.05, 0.6);
const VEIL_LIGHT: (f64, f64) = (1.0, 0.3);
/// İçeriğe "imleç üstünde değil" demek için.
const OUTSIDE: (i32, i32) = (-1, -1);

thread_local! {
    static BAR: OnceCell<Rc<Bar>> = const { OnceCell::new() };
    static MENU: OnceCell<Retained<NSMenu>> = const { OnceCell::new() };
}

fn bar() -> Option<Rc<Bar>> {
    BAR.with(|b| b.get().cloned())
}

// ── Sınıflar ────────────────────────────────────────────────────────────────

define_class!(
    /// Uygulamayı etkinleştirmeyen panel. Yalnız sabitlenince anahtar pencere
    /// olabilir: üstüne gelerek açıldığında (ve düğmelerine basıldığında) klavye
    /// kullanıcının yazdığı uygulamada kalır.
    #[unsafe(super(NSPanel))]
    #[thread_kind = MainThreadOnly]
    #[name = "ResonanceBarPanel"]
    #[ivars = Cell<bool>]
    struct BarPanel;

    impl BarPanel {
        #[unsafe(method(canBecomeKeyWindow))]
        fn can_become_key(&self) -> bool {
            self.ivars().get()
        }

        #[unsafe(method(canBecomeMainWindow))]
        fn can_become_main(&self) -> bool {
            false
        }

        #[unsafe(method(resignKeyWindow))]
        fn resign_key(&self) {
            let _: () = unsafe { msg_send![super(self), resignKeyWindow] };
            // Olay bitince değerlendir: aynı tıklama logoya da ait olabilir.
            if let Some(b) = bar() {
                let _: () = unsafe {
                    msg_send![&*b.driver, performSelector: sel!(resigned:),
                        withObject: Option::<&AnyObject>::None, afterDelay: 0.0f64]
                };
            }
        }

        #[unsafe(method(cancelOperation:))]
        fn cancel(&self, _sender: Option<&AnyObject>) {
            if let Some(b) = bar() {
                b.handle(Event::Dismiss);
            }
        }
    }
);

impl BarPanel {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(Cell::new(false));
        let rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(PANEL_W, PANEL_H));
        // SAFETY: NSPanel'in belirlenmiş kurucusu; argümanlar geçerli.
        unsafe {
            msg_send![super(this), initWithContentRect: rect,
                styleMask: NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel,
                backing: NSBackingStoreType::Buffered, defer: true]
        }
    }
}

define_class!(
    /// Zamanlayıcı, ekran yenileme ve gecikmeli olayların hedefi.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ResonanceBarDriver"]
    struct Driver;

    impl Driver {
        #[unsafe(method(sample:))]
        fn sample(&self, _timer: &AnyObject) {
            if let Some(b) = bar() {
                b.sample();
            }
        }

        #[unsafe(method(frame:))]
        fn frame(&self, _link: &AnyObject) {
            if let Some(b) = bar() {
                b.frame();
            }
        }

        /// Simgeye erişilebilirlikten basıldı (VoiceOver). Fare buraya düşmez:
        /// onu kütüphanenin düğme üstündeki görünümü karşılar.
        #[unsafe(method(pressed:))]
        fn pressed(&self, _sender: Option<&AnyObject>) {
            if let Some(b) = bar() {
                b.handle(Event::ClickLogo);
            }
        }

        #[unsafe(method(resigned:))]
        fn resigned(&self, _arg: Option<&AnyObject>) {
            if let Some(b) = bar() {
                b.click_outside();
            }
        }
    }

    unsafe impl NSObjectProtocol for Driver {}
);

impl Driver {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        // SAFETY: NSObject'in yalın `init`i.
        unsafe { msg_send![Self::alloc(mtm), init] }
    }
}

// ── Yüzey (cam) ─────────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Material {
    /// macOS 26+: Liquid Glass.
    Glass,
    /// Daha eski macOS: sistemin bulanık malzemesi.
    Vibrancy,
    /// "Saydamlığı azalt" açık: düz zemin.
    Solid,
}

struct Surface {
    material: Material,
    /// Pencereye eklenen kök (yüzey değişince sökülür).
    root: Retained<NSView>,
    body: Retained<NSView>,
    neck: Retained<NSView>,
    /// Boynun perdesi; gövdeninkini `clip` taşır.
    neck_veil: Retained<NSView>,
    clip: Retained<NSView>,
}

impl Surface {
    fn build(material: Material, frame: NSRect, web: &NSView, mtm: MainThreadMarker) -> Self {
        let plain = || {
            let v = NSView::new(mtm);
            v.setWantsLayer(true);
            v
        };
        let clip = plain();
        if let Some(l) = clip.layer() {
            l.setMasksToBounds(true);
            // SAFETY: QuartzCore'un sabit dizgesi.
            l.setCornerCurve(unsafe { kCACornerCurveContinuous });
        }
        clip.addSubview(web);
        let neck_veil = plain();

        if material == Material::Glass {
            let holder = plain();
            holder.setFrame(frame);
            let neck = NSGlassEffectView::new(mtm);
            let body = NSGlassEffectView::new(mtm);
            body.setContentView(Some(&clip));
            let neck_content = plain();
            neck_content.addSubview(&neck_veil);
            neck.setContentView(Some(&neck_content));
            holder.addSubview(&neck);
            holder.addSubview(&body);
            // Kapsayıcı, birbirine yakın camları tek damla gibi kaynaştırır:
            // boyun logodan panele akan parça olur.
            let root = NSGlassEffectContainerView::new(mtm);
            root.setSpacing(18.0);
            root.setFrame(frame);
            root.setContentView(Some(&holder));
            return Self {
                material,
                root: root.into_super(),
                body: body.into_super(),
                neck: neck.into_super(),
                neck_veil,
                clip,
            };
        }

        let part = || -> Retained<NSView> {
            if material == Material::Solid {
                return plain();
            }
            let v = NSVisualEffectView::new(mtm);
            v.setMaterial(NSVisualEffectMaterial::Popover);
            v.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
            v.setState(NSVisualEffectState::Active);
            v.setWantsLayer(true);
            v.into_super()
        };
        let (neck, body) = (part(), part());
        for v in [&neck, &body] {
            if let Some(l) = v.layer() {
                l.setMasksToBounds(true);
                // SAFETY: QuartzCore'un sabit dizgesi.
                l.setCornerCurve(unsafe { kCACornerCurveContinuous });
            }
        }
        body.addSubview(&clip);
        let root = plain();
        root.setFrame(frame);
        root.addSubview(&neck);
        root.addSubview(&body);
        Self {
            material,
            root,
            body,
            neck,
            neck_veil,
            clip,
        }
    }

    fn apply(&self, s: &Shape, web: &NSView) {
        self.neck.setFrame(ns(s.neck));
        self.body.setFrame(ns(s.body));
        // Boyun iyice camın içindeyken köşesi görünmez; üst ucu logoya dayanır.
        self.set_radius(&self.neck, 6.0);
        self.set_radius(&self.body, s.radius);
        self.clip
            .setFrame(ns(Rect::new(0.0, 0.0, s.body.w, s.body.h)));
        if let Some(l) = self.clip.layer() {
            l.setCornerRadius(s.radius);
        }
        // Yalnız gövdenin üstünde kalan pay: üst üste binse koyu bir şerit olurdu.
        self.neck_veil.setFrame(ns(Rect::new(
            0.0,
            NECK_SINK,
            s.neck.w,
            s.neck.h - NECK_SINK,
        )));
        // İçerik ölçeklenmez, üstten ortalı durur: cam onu açığa çıkarır.
        web.setFrame(ns(Rect::new(
            (s.body.w - PANEL_W) / 2.0,
            s.body.h - PANEL_H,
            PANEL_W,
            PANEL_H,
        )));
        web.setAlphaValue(s.content);
    }

    fn set_radius(&self, view: &NSView, radius: f64) {
        if let Some(glass) = view.downcast_ref::<NSGlassEffectView>() {
            glass.setCornerRadius(radius);
        } else if let Some(l) = view.layer() {
            l.setCornerRadius(radius);
        }
    }

    /// Düz zeminin ve cam perdesinin rengi temayla değişir; bulanık malzeme
    /// bunu kendi yapar.
    fn paint(&self, dark: bool) {
        let (views, (v, a)) = match (self.material, dark) {
            (Material::Vibrancy, _) => return,
            (Material::Glass, true) => ([&self.neck_veil, &self.clip], VEIL_DARK),
            (Material::Glass, false) => ([&self.neck_veil, &self.clip], VEIL_LIGHT),
            (Material::Solid, true) => ([&self.neck, &self.body], (0.13, 1.0)),
            (Material::Solid, false) => ([&self.neck, &self.body], (0.97, 1.0)),
        };
        let color = NSColor::colorWithSRGBRed_green_blue_alpha(v, v, v, a).CGColor();
        for view in views {
            if let Some(l) = view.layer() {
                l.setBackgroundColor(Some(&color));
            }
        }
    }
}

fn ns(r: Rect) -> NSRect {
    NSRect::new(NSPoint::new(r.x, r.y), NSSize::new(r.w, r.h))
}
fn from_ns(r: NSRect) -> Rect {
    Rect::new(r.origin.x, r.origin.y, r.size.width, r.size.height)
}

/// Deneme paketinde sistem ayarına dokunmadan yedek yolları görmek için
/// (`RESONANCE_BAR_FORCE=vibrancy,solid,still`). Yayın sürümünde yok.
fn forced(name: &str) -> bool {
    cfg!(debug_assertions)
        && std::env::var("RESONANCE_BAR_FORCE").is_ok_and(|v| v.split(',').any(|p| p == name))
}

fn wanted_material() -> Material {
    if forced("solid")
        || NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
    {
        Material::Solid
    } else if !forced("vibrancy") && AnyClass::get(c"NSGlassEffectContainerView").is_some() {
        Material::Glass
    } else {
        Material::Vibrancy
    }
}

// ── Oynatıcı ────────────────────────────────────────────────────────────────

struct Bar {
    app: AppHandle,
    mtm: MainThreadMarker,
    panel: Retained<BarPanel>,
    /// Logonun arkasında beliren sekme. Ayrı pencere, çünkü fareyi geçirmesi
    /// gerekir: logoya tıklama ve sağ tık menü çubuğuna gitmeli.
    /// (Sistemin kendi vurgusu, `highlight`, macOS 27'de çizilmiyor.)
    tab: Retained<BarPanel>,
    web: Retained<WKWebView>,
    button: Retained<NSStatusBarButton>,
    driver: Retained<Driver>,
    surface: RefCell<Option<Rc<Surface>>>,
    started: Instant,
    phase: Cell<Phase>,
    spring: Cell<Spring>,
    placement: Cell<Option<Placement>>,
    last_frame: Cell<Instant>,
    sampler: RefCell<Option<Retained<NSTimer>>>,
    link: RefCell<Option<Link>>,
    click_monitor: RefCell<Option<Retained<AnyObject>>>,
    /// Sol tuş basılı mı ve basış panelin içinde mi başladı?
    pressed: Cell<bool>,
    press_inside: Cell<bool>,
    /// İçeriğe en son iletilen imleç konumu.
    last_pointer: Cell<(i32, i32)>,
    dark: Cell<bool>,
    power_save: Cell<bool>,
}

/// Animasyonu süren kaynak: ekranla eşzamanlı, yoksa (macOS 13 ve öncesi) sayaç.
enum Link {
    Display(Retained<CADisplayLink>),
    Timer(Retained<NSTimer>),
}

impl Bar {
    fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn showing(&self) -> bool {
        self.placement.get().is_some()
    }

    fn still(&self) -> bool {
        self.power_save.get()
            || forced("still")
            || NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion()
    }

    /// Logonun, imlecin bulunduğu ekrandaki yeri ve o ekran.
    fn anchor(&self) -> Option<(Rect, Rect)> {
        let window = self.button.window()?;
        let own = from_ns(window.frame());
        let p = NSEvent::mouseLocation();
        let screens = NSScreen::screens(self.mtm);
        let frames: Vec<Rect> = screens.iter().map(|s| from_ns(s.frame())).collect();
        let find = |x: f64, y: f64| frames.iter().copied().find(|f| f.contains(x, y));
        let logo_screen = find(own.mid_x(), own.y + own.h / 2.0).or(frames.first().copied())?;
        let screen = find(p.x, p.y).unwrap_or(logo_screen);
        // İmleç menü çubuğunda değilse (kısayolla açıldı) logonun kendi ekranı.
        if p.y < screen.top() - own.h {
            return Some((own, logo_screen));
        }
        Some((
            logo_on_screen(own, logo_screen, screen, (p.x, p.y)),
            screen,
        ))
    }

    fn zone(&self) -> Zone {
        let p = NSEvent::mouseLocation();
        if let Some(pl) = self.placement.get() {
            return pl.zone(p.x, p.y);
        }
        match self.anchor() {
            Some((logo, _)) if logo.contains(p.x, p.y) => Zone::Logo,
            _ => Zone::Outside,
        }
    }

    // ── Olaylar ────────────────────────────────────────────────────────────

    fn sample(&self) {
        let zone = self.zone();
        let pressed = NSEvent::pressedMouseButtons() & 1 == 1;
        if pressed && !self.pressed.get() {
            self.press_inside.set(zone == Zone::Panel);
        }
        self.pressed.set(pressed);
        self.handle(Event::Pointer {
            zone,
            dragging: pressed && self.press_inside.get(),
            showing: self.showing(),
        });
        self.share_pointer(zone);
        // Boşta işlemci yok: kapalıyken örnekleme durur, logoya girince
        // (menü çubuğunun kendi izleme alanı) yeniden başlar.
        let idle = self.phase.get() == Phase::Closed && zone == Zone::Outside && !self.showing();
        if idle || self.phase.get().is_pinned() {
            self.stop_sampling();
        }
    }

    /// WebKit, anahtar olmayan pencerede imleç hareketini sayfaya hiç vermez;
    /// düğmeler üstüne gelince tepki versin diye konumu biz iletiriz.
    /// Sabitken pencere anahtardır ve sayfa imleci kendisi görür.
    fn share_pointer(&self, zone: Zone) {
        let Some(pl) = self.placement.get() else {
            return;
        };
        if self.pressed.get() || self.phase.get().is_pinned() {
            return;
        }
        let at = if zone == Zone::Panel {
            let p = NSEvent::mouseLocation();
            let (x, y) = pl.to_content(p.x, p.y);
            (x as i32, y as i32)
        } else {
            OUTSIDE
        };
        if self.last_pointer.replace(at) != at {
            let _ = self.app.emit_to(LABEL, "menubar-pointer", at);
        }
    }

    fn click_outside(&self) {
        if self.phase.get().is_pinned() && self.zone() != Zone::Logo {
            self.handle(Event::ClickOutside);
        }
    }

    fn handle(&self, event: Event) {
        let before = self.phase.get();
        let after = before.step(event, self.now());
        if before == after {
            return;
        }
        self.phase.set(after);
        if after == Phase::Dismissed {
            self.start_sampling(); // imleç uzaklaşınca üstüne gelme yeniden açılsın
        }
        let (was, wants) = (before.wants_open(), after.wants_open());
        if wants && !was {
            self.open();
        }
        if after.is_pinned() != before.is_pinned() {
            self.set_key(after.is_pinned());
        }
        if was != wants || after.is_pinned() != before.is_pinned() {
            log::info!("menü çubuğu oynatıcısı: {before:?} → {after:?}");
            self.emit_phase();
            self.start_link();
        }
    }

    fn open(&self) {
        let Some((logo, screen)) = self.anchor() else {
            log::warn!("menü çubuğu simgesinin yeri okunamadı");
            self.phase.set(Phase::Closed);
            return;
        };
        let placement = Placement::new(logo, screen);
        // A closing spring is reused only at the *current* tray position.
        if self.placement.get() != Some(placement) {
            self.placement.set(Some(placement));
            self.last_pointer.set(OUTSIDE); // içerik kapanırken işareti sildi
            self.panel.setFrame_display(ns(placement.window()), false);
            self.prepare_surface(&placement);
            self.prepare_tab(&placement);
            self.apply();
        }
        self.tab.orderFrontRegardless();
        self.panel.orderFrontRegardless();
    }

    /// A real tray event in another screen/Space should recover a panel which
    /// is logically open but not actually visible there. Do not steal focus.
    fn recover_visible_anchor(&self) -> bool {
        if !self.phase.get().wants_open() || !self.showing() { return false; }
        let Some((logo, screen)) = self.anchor() else { return false; };
        let changed = self.placement.get() != Some(Placement::new(logo, screen))
            || !self.panel.isVisible() || !self.panel.isOnActiveSpace();
        if changed { self.open(); }
        changed
    }

    fn prepare_tab(&self, placement: &Placement) {
        self.tab.setFrame_display(ns(placement.tab()), false);
        let Some(layer) = self.tab.contentView().and_then(|v| v.layer()) else {
            return;
        };
        // Menü çubuğunun tonu uygulamanın temasından değil duvar kâğıdından gelir.
        let look = self.button.effectiveAppearance().name().to_string();
        let (v, a) = if look.contains("Dark") {
            (1.0, 0.2)
        } else {
            (0.0, 0.12)
        };
        layer.setBackgroundColor(Some(
            &NSColor::colorWithSRGBRed_green_blue_alpha(v, v, v, a).CGColor(),
        ));
        layer.setCornerRadius(10.0);
        layer.setMaskedCorners(
            CACornerMask::LayerMinXMaxYCorner | CACornerMask::LayerMaxXMaxYCorner,
        );
    }

    fn prepare_surface(&self, placement: &Placement) {
        let material = wanted_material();
        let current = self.surface.borrow().clone();
        let surface = match current {
            Some(s) if s.material == material => s,
            old => {
                if let Some(old) = old {
                    old.root.removeFromSuperview();
                }
                let win = placement.window();
                let frame = ns(Rect::new(0.0, 0.0, win.w, win.h));
                let s = Rc::new(Surface::build(material, frame, &self.web, self.mtm));
                if let Some(content) = self.panel.contentView() {
                    content.addSubview(&s.root);
                }
                // Sistem camı gölgesini kendi çizer; ötekilerde pencere gölgesi.
                self.panel.setHasShadow(material != Material::Glass);
                log::info!("menü çubuğu oynatıcısının yüzeyi: {material:?}");
                *self.surface.borrow_mut() = Some(s.clone());
                s
            }
        };
        surface.paint(self.dark.get());
    }

    fn set_key(&self, pinned: bool) {
        self.panel.ivars().set(pinned);
        if pinned {
            self.panel.makeKeyAndOrderFront(None);
            let web: &NSResponder = &self.web;
            self.panel.makeFirstResponder(Some(web));
            self.watch_clicks();
        } else {
            if let Some(m) = self.click_monitor.borrow_mut().take() {
                // SAFETY: `m`, aşağıdaki addGlobalMonitor çağrısından geldi.
                unsafe { NSEvent::removeMonitor(&m) };
            }
        }
    }

    /// Sabitken dışarıya yapılan ilk tıklama kapatır (başka uygulamalar dahil).
    fn watch_clicks(&self) {
        if self.click_monitor.borrow().is_some() {
            return;
        }
        let block = RcBlock::new(|_e: NonNull<NSEvent>| {
            if let Some(b) = bar() {
                b.click_outside();
            }
        });
        let mask = NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown;
        *self.click_monitor.borrow_mut() =
            NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &block);
    }

    // ── Zamanlayıcılar ─────────────────────────────────────────────────────

    fn timer(&self, secs: f64, selector: objc2::runtime::Sel) -> Retained<NSTimer> {
        // SAFETY: hedef (`driver`) seçicileri uygular ve Bar kadar yaşar.
        let t = unsafe {
            NSTimer::timerWithTimeInterval_target_selector_userInfo_repeats(
                secs,
                &self.driver,
                selector,
                None,
                true,
            )
        };
        t.setTolerance(secs * 0.2);
        // SAFETY: sabit dizge; zamanlayıcı ana iş parçacığının döngüsünde.
        unsafe { NSRunLoop::mainRunLoop().addTimer_forMode(&t, NSRunLoopCommonModes) };
        t
    }

    fn start_sampling(&self) {
        if self.sampler.borrow().is_none() {
            *self.sampler.borrow_mut() = Some(self.timer(SAMPLE_SECS, sel!(sample:)));
        }
    }

    fn stop_sampling(&self) {
        if let Some(t) = self.sampler.borrow_mut().take() {
            t.invalidate();
        }
    }

    fn start_link(&self) {
        if self.link.borrow().is_some() || !self.showing() {
            return;
        }
        self.last_frame.set(Instant::now());
        let view = self.panel.contentView();
        let link = match view {
            Some(v) if v.respondsToSelector(sel!(displayLinkWithTarget:selector:)) => {
                // SAFETY: hedef `frame:` seçicisini uygular ve Bar kadar yaşar.
                let l = unsafe { v.displayLinkWithTarget_selector(&self.driver, sel!(frame:)) };
                unsafe { l.addToRunLoop_forMode(&NSRunLoop::mainRunLoop(), NSRunLoopCommonModes) };
                Link::Display(l)
            }
            _ => Link::Timer(self.timer(1.0 / 60.0, sel!(frame:))),
        };
        *self.link.borrow_mut() = Some(link);
    }

    fn stop_link(&self) {
        match self.link.borrow_mut().take() {
            Some(Link::Display(l)) => l.invalidate(),
            Some(Link::Timer(t)) => t.invalidate(),
            None => {}
        }
    }

    fn frame(&self) {
        let now = Instant::now();
        let dt = now.duration_since(self.last_frame.replace(now)).as_secs_f64();
        let open = self.phase.get().wants_open();
        let target = if open { 1.0 } else { 0.0 };
        let tuning = match (self.still(), open) {
            (true, _) => FADING,
            (_, true) => OPENING,
            (_, false) => CLOSING,
        };
        let next = self.spring.get().advance(target, tuning, dt);
        if next.settled(target) {
            self.spring.set(Spring {
                value: target,
                velocity: 0.0,
            });
            self.apply();
            self.stop_link();
            if !open {
                self.placement.set(None);
                self.panel.orderOut(None);
                self.tab.orderOut(None);
                self.emit_phase(); // içerik artık çizmeyi tümden bırakabilir
            }
            return;
        }
        self.spring.set(next);
        self.apply();
    }

    fn apply(&self) {
        let (Some(placement), Some(surface)) =
            (self.placement.get(), self.surface.borrow().clone())
        else {
            return;
        };
        let p = self.spring.get().value;
        let shape = if self.still() {
            Shape {
                alpha: p.clamp(0.0, 1.0),
                ..placement.shape(1.0)
            }
        } else {
            placement.shape(p.max(0.0))
        };
        CATransaction::begin();
        CATransaction::setDisableActions(true);
        surface.apply(&shape, &self.web);
        self.panel.setAlphaValue(shape.alpha);
        self.tab.setAlphaValue(p.clamp(0.0, 1.0));
        CATransaction::commit();
        if surface.material != Material::Glass {
            self.panel.invalidateShadow();
        }
    }

    // ── İçerikle konuşma ───────────────────────────────────────────────────

    fn phase_payload(&self) -> PhasePayload {
        PhasePayload {
            open: self.phase.get().wants_open(),
            visible: self.showing(),
            pinned: self.phase.get().is_pinned(),
            solid: self.surface.borrow().as_ref().is_some_and(|s| s.material == Material::Solid),
        }
    }

    fn emit_phase(&self) {
        let _ = self
            .app
            .emit_to(LABEL, "menubar-phase", self.phase_payload());
    }

    /// Ana pencerenin yayınladığı durumdan simgenin adı ve panelin teması.
    fn on_player_state(&self, s: &PlayerState) {
        self.button
            .setAccessibilityLabel(Some(&NSString::from_str(&s.spoken())));
        self.power_save.set(s.power_save);
        let dark = s.theme != "light";
        self.dark.set(dark);
        self.apply_theme();
    }

    fn apply_theme(&self) {
        // SAFETY: AppKit'in sabit dizgeleri.
        let name = unsafe {
            if self.dark.get() {
                NSAppearanceNameDarkAqua
            } else {
                NSAppearanceNameAqua
            }
        };
        self.panel
            .setAppearance(NSAppearance::appearanceNamed(name).as_deref());
        if let Some(s) = self.surface.borrow().as_ref() {
            s.paint(self.dark.get());
        }
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhasePayload {
    open: bool,
    /// Kapanış animasyonu bitene kadar doğru kalır.
    visible: bool,
    pinned: bool,
    solid: bool,
}

/// `mini-state` olayının burada gereken alanları (src/lib/miniPlayer.ts).
#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PlayerState {
    title: String,
    artist: String,
    status: String,
    theme: String,
    lang: String,
    power_save: bool,
}

impl PlayerState {
    /// Simgenin erişilebilir adı (VoiceOver bunu okur).
    fn spoken(&self) -> String {
        if self.title.is_empty() {
            return "Resonance".into();
        }
        let state = match (self.status.as_str(), self.lang.as_str()) {
            ("playing", "en") => "playing",
            ("playing", _) => "çalıyor",
            ("loading", "en") => "loading",
            ("loading", _) => "yükleniyor",
            (_, "en") => "paused",
            _ => "duraklatıldı",
        };
        let mut out = format!("Resonance, {state}: {}", self.title);
        if !self.artist.is_empty() {
            out.push_str(", ");
            out.push_str(&self.artist);
        }
        out
    }
}

// ── Kurulum ve dışarıya açılanlar ───────────────────────────────────────────

/// Simge kurulduktan sonra çağrılır (tray.rs).
pub fn setup(app: &AppHandle) {
    detach_menu(app);
    let h = app.clone();
    app.listen_any("mini-state", move |e| {
        let Ok(state) = serde_json::from_str::<PlayerState>(e.payload()) else {
            return;
        };
        let _ = h.run_on_main_thread(move || {
            if let Some(b) = bar() {
                b.on_player_state(&state);
            }
        });
    });
    let h = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(PREWARM);
        let app = h.clone();
        let _ = h.run_on_main_thread(move || {
            ensure(&app);
        });
    });
}

fn status_item(app: &AppHandle) -> Option<Retained<NSStatusItem>> {
    let ptr = app
        .tray_by_id(crate::tray::TRAY_ID)?
        // Ham işaretçi yalnız closure sınırını geçmek için: çağrı zaten ana
        // iş parçacığında.
        .with_inner_tray_icon(|t| t.ns_status_item().map(|i| Retained::into_raw(i.clone()) as usize))
        .ok()??;
    // SAFETY: yukarıda `into_raw` ile verilen sahiplik tam bir kez geri alınır.
    unsafe { Retained::from_raw(ptr as *mut NSStatusItem) }
}

/// Menüyü simgeden ayırır; yalnız sağ tıkta takılır (`show_menu`).
///
/// ⚠️ macOS 27'de menüsü TAKILI simgede sol tıkı da sistem karşılıyor: menü
/// açılıyor, tıklama uygulamaya hiç gelmiyor (`show_menu_on_left_click(false)`
/// etkisiz kalıyor).
fn detach_menu(app: &AppHandle) {
    let (Some(item), Some(mtm)) = (status_item(app), MainThreadMarker::new()) else {
        return;
    };
    let Some(menu) = item.menu(mtm) else { return };
    item.setMenu(None);
    MENU.with(|m| {
        let _ = m.set(menu);
    });
    // Sağ tıkı biz karşılıyoruz; kütüphane ayrıca düğmeye basmasın.
    if let Some(tray) = app.tray_by_id(crate::tray::TRAY_ID) {
        let _ = tray.with_inner_tray_icon(|t| t.set_show_menu_on_right_click(false));
    }
}

fn show_menu(app: &AppHandle) {
    let (Some(item), Some(mtm)) = (status_item(app), MainThreadMarker::new()) else {
        return;
    };
    let (Some(button), Some(menu)) = (item.button(mtm), MENU.with(|m| m.get().cloned())) else {
        return;
    };
    item.setMenu(Some(&menu));
    // SAFETY: ana iş parçacığı; menü kapanana kadar dönmez.
    unsafe { button.performClick(None) };
    item.setMenu(None);
    button.highlight(false);
}

/// Paneli (ilk seferde) kurar. Yalnız ana iş parçacığında.
fn ensure(app: &AppHandle) -> Option<Rc<Bar>> {
    if let Some(b) = bar() {
        return Some(b);
    }
    match build(app) {
        Ok(b) => {
            BAR.with(|cell| {
                let _ = cell.set(b);
            });
            // Simge adı, tema ve dil için güncel durumu iste.
            let _ = app.emit("mini-command", serde_json::json!({ "action": "sync" }));
            bar()
        }
        Err(e) => {
            log::warn!("menü çubuğu oynatıcısı kurulamadı: {e}");
            None
        }
    }
}

fn build(app: &AppHandle) -> Result<Rc<Bar>, String> {
    let mtm = MainThreadMarker::new().ok_or("ana iş parçacığı değil")?;
    let button = status_item(app)
        .and_then(|i| i.button(mtm))
        .ok_or("menü çubuğu düğmesi yok")?;

    // İçerik Tauri'nin gizli bir penceresinde doğar (köprü, izinler ve olaylar
    // hazır gelsin), görünümü sonra kendi panelimize taşınır. Pencerenin kendisi
    // hiç gösterilmez.
    let win = tauri::WebviewWindowBuilder::new(
        app,
        LABEL,
        tauri::WebviewUrl::App("index.html?mini=bar".into()),
    )
    .title("Resonance")
    .inner_size(PANEL_W, PANEL_H)
    .resizable(false)
    .decorations(false)
    .accept_first_mouse(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false)
    .build()
    .map_err(|e| e.to_string())?;

    let (tx, rx) = std::sync::mpsc::channel();
    win.with_webview(move |pv| {
        let _ = tx.send(pv.inner() as usize);
    })
    .map_err(|e| e.to_string())?;
    let ptr = rx
        .recv_timeout(Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    // SAFETY: wry'nin yaşattığı WKWebView; burada bir sahiplik daha alınır.
    let web = unsafe { Retained::retain(ptr as *mut WKWebView) }.ok_or("içerik görünümü yok")?;
    dress_webview(&web);

    let panel = BarPanel::new(mtm);
    let tab = BarPanel::new(mtm);
    dress_panel(&panel);
    dress_panel(&tab);
    panel.setTitle(ns_string!("Resonance"));
    tab.setIgnoresMouseEvents(true);
    tab.setHasShadow(false);
    tab.setAccessibilityElement(false);
    if let Some(v) = tab.contentView() {
        v.setWantsLayer(true);
    }

    // İpucu balonu panelin önüne düşerdi; adı erişilebilirlik etiketi taşır.
    button.setToolTip(None);
    button.setAccessibilityLabel(Some(ns_string!("Resonance")));

    let driver = Driver::new(mtm);
    // SAFETY: hedef `pressed:` seçicisini uygular ve Bar kadar yaşar.
    unsafe {
        button.setTarget(Some(&driver));
        button.setAction(Some(sel!(pressed:)));
    }

    Ok(Rc::new(Bar {
        app: app.clone(),
        mtm,
        panel,
        tab,
        web,
        button,
        driver,
        surface: RefCell::new(None),
        started: Instant::now(),
        phase: Cell::new(Phase::Closed),
        spring: Cell::new(Spring::REST),
        placement: Cell::new(None),
        last_frame: Cell::new(Instant::now()),
        sampler: RefCell::new(None),
        link: RefCell::new(None),
        click_monitor: RefCell::new(None),
        pressed: Cell::new(false),
        press_inside: Cell::new(false),
        last_pointer: Cell::new(OUTSIDE),
        dark: Cell::new(true),
        power_save: Cell::new(false),
    }))
}

fn dress_panel(panel: &BarPanel) {
    // SAFETY: ömrü biz yönetiyoruz; kapanınca kendini bırakmasın.
    unsafe { panel.setReleasedWhenClosed(false) };
    panel.setOpaque(false);
    panel.setBackgroundColor(Some(&NSColor::clearColor()));
    panel.setLevel(NSStatusWindowLevel);
    panel.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::IgnoresCycle,
    );
    panel.setAnimationBehavior(NSWindowAnimationBehavior::None);
    panel.setHidesOnDeactivate(false);
    panel.setCanHide(false); // ⌘H ana pencere içindir
    panel.setMovable(false);
}

fn dress_webview(web: &Retained<WKWebView>) {
    // SAFETY: anahtarlar WKWebView'de var (wry de saydamlık için aynısını
    // kullanır).
    unsafe {
        let no = NSNumber::numberWithBool(false);
        web.setValue_forKey(Some(&no), ns_string!("drawsBackground"));
        web.setUnderPageBackgroundColor(Some(&NSColor::clearColor()));
        // Tab düğmelerde de dursun (WebKit varsayılanı yalnız metin kutuları).
        web.configuration().preferences().setTabFocusesLinks(true);
    }
}

/// Menü çubuğu simgesinden gelen fare olayları (tray.rs).
pub fn on_tray_event(app: &AppHandle, event: &TrayIconEvent) {
    let b = ensure(app);
    // Sağ tık menüyü açar; panel altında kalmasın.
    if let TrayIconEvent::Click {
        button: MouseButton::Right,
        button_state: MouseButtonState::Down,
        ..
    } = event
    {
        if let Some(b) = b {
            b.handle(Event::Dismiss);
        }
        show_menu(app);
        return;
    }
    let Some(b) = b else { return };
    match event {
        TrayIconEvent::Enter { .. } | TrayIconEvent::Move { .. } => {
            b.recover_visible_anchor();
            if !b.phase.get().is_pinned() {
                b.start_sampling();
            }
        }
        TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } => {
            if !b.recover_visible_anchor() { b.handle(Event::ClickLogo); }
        }
        _ => {}
    }
}

/// Paneli sabitleyerek açar ya da kapatır (menü, Shift+P).
pub fn toggle_pinned(app: &AppHandle) {
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(b) = ensure(&h) {
            b.handle(Event::ClickLogo);
        }
    });
}

#[tauri::command]
pub fn menubar_toggle(app: AppHandle) {
    toggle_pinned(&app);
}

#[tauri::command]
pub fn menubar_dismiss(app: AppHandle) {
    let _ = app.run_on_main_thread(|| {
        if let Some(b) = bar() {
            b.handle(Event::Dismiss);
        }
    });
}

/// İçerik yüklenince o anki durumu sorar (olayı kaçırmış olabilir).
#[tauri::command]
pub fn menubar_phase(app: AppHandle) {
    let _ = app.run_on_main_thread(|| {
        if let Some(b) = bar() {
            b.emit_phase();
        }
    });
}
