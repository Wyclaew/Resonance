// YOL SAĞLIĞI: adres çözme ve indirme yolları kendi sonuçlarından öğrenir.
//
// NEDEN: hangi istemcinin doğrudan ses adresi verdiği YouTube tarafında sürekli
// değişiyor. Sabit sıra ("web_embedded iyidir") bir gün sessizce ölüyor ve her
// şarkıda saniyeler kaybettiriyordu. Burada her yolun sonucu tutulur, üst üste
// tutmayan yol SÜRELİ atlanır, süre dolunca bir kez daha denenir.
//
// Karar fonksiyonları saf (saat ve tablo dışarıdan verilir), testleri aşağıda.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

/// Üst üste bu kadar başarısızlıkta yol askıya alınır.
const FAIL_LIMIT: u32 = 3;
/// İlk askı süresi; süre dolunca yapılan tek deneme de tutmazsa iki katına çıkar.
const FIRST_COOLDOWN_SECS: u64 = 10 * 60;
const MAX_COOLDOWN_SECS: u64 = 6 * 3600;

/// yt-dlp'siz çözüm (kendi InnerTube çağrımız).
pub const INNERTUBE: &str = "innertube";

/// Adresi yt-dlp'nin çözdüğü, baytları bizim indirdiğimiz yolun anahtarı.
pub fn url_key(route: &str) -> String {
    format!("url:{route}")
}

/// Hem çözümü hem indirmeyi yt-dlp'nin yaptığı yolun anahtarı.
pub fn download_key(route: &str) -> String {
    format!("dl:{route}")
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct PathStat {
    pub ok: u32,
    pub fail: u32,
    /// Üst üste başarısızlık. Askı dolunca SIFIRLANMAZ: tek deneme de
    /// tutmazsa yol hemen (ve daha uzun) askıya döner.
    pub streak: u32,
    /// Bu ana kadar (unix sn) atlanır; 0 = askıda değil.
    pub until: u64,
    /// Son başarı (unix sn); 0 = hiç tutmadı.
    pub last_ok: u64,
    /// Adresin/dosyanın hazır olma süresi, üstel ortalama (ms).
    pub avg_ms: u64,
    /// Yalnız görüntülü (muxed) dosya veriyor: çalışır ama ~3 kat veri.
    pub heavy: bool,
}

impl PathStat {
    pub fn suspended(&self, now: u64) -> bool {
        now < self.until
    }

    pub fn after_success(&self, now: u64, ms: u64, heavy: bool) -> Self {
        let avg_ms = if self.avg_ms == 0 {
            ms
        } else {
            (self.avg_ms * 2 + ms) / 3
        };
        Self {
            ok: self.ok.saturating_add(1),
            fail: self.fail,
            streak: 0,
            until: 0,
            last_ok: now,
            avg_ms,
            heavy,
        }
    }

    pub fn after_failure(&self, now: u64) -> Self {
        let streak = self.streak.saturating_add(1);
        let until = if streak >= FAIL_LIMIT {
            now + cooldown_secs(streak)
        } else {
            0
        };
        Self {
            fail: self.fail.saturating_add(1),
            streak,
            until,
            ..self.clone()
        }
    }

    /// Küçük olan önce denenir:
    /// 0 = son denemede tutan, yalnız ses veren yol
    /// 1 = denenmemiş ya da ara sıra düşen yol (umut var, askıda değil)
    /// 2 = tutan ama görüntülü dosya veren yol
    fn class(&self) -> u8 {
        match (self.streak == 0 && self.last_ok > 0, self.heavy) {
            (true, false) => 0,
            (true, true) => 2,
            (false, _) => 1,
        }
    }
}

fn cooldown_secs(streak: u32) -> u64 {
    let doublings = streak.saturating_sub(FAIL_LIMIT).min(10);
    (FIRST_COOLDOWN_SECS << doublings).min(MAX_COOLDOWN_SECS)
}

/// Yolların denenme sırası. Askıdakiler atlanır; `must_try` ise ve hepsi
/// askıdaysa liste BOŞ DÖNMEZ (askısı en erken bitecek olan önce).
///
/// `names` eşitlikte geçerli olan başlangıç sırasıdır.
pub fn order<'a>(
    names: &[&'a str],
    key: fn(&str) -> String,
    stats: &HashMap<String, PathStat>,
    now: u64,
    must_try: bool,
) -> Vec<&'a str> {
    let stat = |n: &str| stats.get(&key(n)).cloned().unwrap_or_default();
    let mut open: Vec<(usize, &'a str, PathStat)> = names
        .iter()
        .enumerate()
        .map(|(i, n)| (i, *n, stat(n)))
        .collect();
    let all_suspended = open.iter().all(|(_, _, s)| s.suspended(now));
    if all_suspended {
        if !must_try {
            return Vec::new();
        }
        open.sort_by_key(|(i, _, s)| (s.until, *i));
    } else {
        open.retain(|(_, _, s)| !s.suspended(now));
        open.sort_by_key(|(i, _, s)| {
            let class = s.class();
            // Tutanlar arasında hızlı olan; ötekilerde en son tutmuş olan önce.
            let rank = if class == 1 { u64::MAX - s.last_ok } else { s.avg_ms };
            (class, rank, s.streak, *i)
        });
    }
    open.into_iter().map(|(_, n, _)| n).collect()
}

/// yt-dlp'siz çözüm denenmeli mi? Çalma beklerken yalnız SON DENEMEDE TUTTUYSA
/// (ya da hiç denenmediyse); düşen yolun yeniden sınanması arka planın işi.
pub fn innertube_worth_trying(stat: &PathStat, foreground: bool, now: u64) -> bool {
    !stat.suspended(now) && (!foreground || stat.streak == 0)
}

/// Başarısızlık kimin suçu? Yalnız `Path` yolun hanesine yazılır: silinmiş
/// video ya da kopuk ağ yüzünden sağlam yolları askıya almak, ağ gelince
/// çalmayı yavaşlatırdı.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    Path,
    Video,
    Network,
}

pub fn classify(stderr: &str) -> Failure {
    let s = stderr.to_lowercase();
    // Sunucu yanıt verdiyse ağ ayaktadır ("Unable to download …: HTTP Error 403").
    const NETWORK: [&str; 13] = [
        "getaddrinfo",
        "failed to resolve",
        "name or service not known",
        "nodename nor servname",
        "network is unreachable",
        "no route to host",
        "connection refused",
        "timed out",
        "unable to connect",
        // reqwest (kendi indiricimiz)
        "error sending request",
        "decoding response body",
        "connection reset",
        "connection closed",
    ];
    if !s.contains("http error") && NETWORK.iter().any(|n| s.contains(n)) {
        return Failure::Network;
    }
    if is_permanent_error(&s) || s.contains("confirm your age") {
        return Failure::Video;
    }
    Failure::Path
}

// Kalıcı (kurtarılamaz) YouTube hatası mı? Video silinmiş/özel/erişilemez ise
// ne çerez ne başka client kurtarır → boşuna tekrar denemeyip hemen vazgeç.
// DİKKAT: "requested format is not available" (aralıklı throttle) buraya
// GİRMEMELİ — o geçici, tekrar denenebilir.
pub fn is_permanent_error(stderr: &str) -> bool {
    let s = stderr.to_lowercase();
    s.contains("video unavailable")
        || s.contains("this video is not available")
        || s.contains("video is not available")
        || s.contains("private video")
        || s.contains("removed by the uploader")
        || s.contains("has been removed")
        || s.contains("no longer available")
        || s.contains("terminated")
        || s.contains("members-only")
        || s.contains("who has blocked it")
}

// ─── Süreç boyu tablo (dl_state.json'a native_dl yazar) ───────────────────

fn table() -> &'static Mutex<HashMap<String, PathStat>> {
    static T: OnceLock<Mutex<HashMap<String, PathStat>>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn snapshot() -> HashMap<String, PathStat> {
    table()
        .lock()
        .map(|t| t.clone())
        .unwrap_or_else(|e| e.into_inner().clone())
}

pub fn stat(key: &str) -> PathStat {
    snapshot().get(key).cloned().unwrap_or_default()
}

/// Açılışta diskteki tabloyu yükler. Bekleyen yt-dlp güncellemesi bundan ÖNCE
/// uygulanır; o durumda kayıtlı askılar yüklenirken kaldırılır.
pub fn restore(saved: HashMap<String, PathStat>) {
    *table().lock().unwrap_or_else(|e| e.into_inner()) = saved;
    if LIFTED.load(Ordering::SeqCst) {
        lift_suspensions();
    }
}

static LIFTED: AtomicBool = AtomicBool::new(false);

fn update(key: &str, f: impl FnOnce(&PathStat) -> PathStat) -> PathStat {
    let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
    let next = f(&t.get(key).cloned().unwrap_or_default());
    t.insert(key.to_string(), next.clone());
    super::mark_dirty();
    next
}

pub fn note_success(key: &str, took: std::time::Duration, heavy: bool) {
    update(key, |s| {
        s.after_success(super::now_secs(), took.as_millis() as u64, heavy)
    });
}

pub fn note_failure(key: &str, why: Failure) {
    if why != Failure::Path {
        return;
    }
    let now = super::now_secs();
    let s = update(key, |s| s.after_failure(now));
    if s.suspended(now) {
        log::info!(
            "yol '{key}' {} dk atlanacak (üst üste {} başarısızlık)",
            (s.until - now) / 60,
            s.streak
        );
    }
}

/// yt-dlp güncellendi: eski sürümün başarısızlıkları yeni sürümü bağlamaz.
pub fn lift_suspensions() {
    LIFTED.store(true, Ordering::SeqCst);
    let mut t = table().lock().unwrap_or_else(|e| e.into_inner());
    for s in t.values_mut() {
        s.until = 0;
    }
    super::mark_dirty();
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_000_000;
    const ROUTES: [&str; 4] = ["default", "web_embedded", "mweb", "tv_simply"];

    fn ok(ms: u64, heavy: bool) -> PathStat {
        PathStat::default().after_success(NOW, ms, heavy)
    }

    fn failed(from: PathStat, times: u32) -> PathStat {
        (0..times).fold(from, |s, _| s.after_failure(NOW))
    }

    fn table_of(rows: &[(&str, PathStat)]) -> HashMap<String, PathStat> {
        rows.iter().map(|(n, s)| (url_key(n), s.clone())).collect()
    }

    #[test]
    fn untried_paths_keep_the_given_order() {
        assert_eq!(order(&ROUTES, url_key, &HashMap::new(), NOW, false), ROUTES);
    }

    #[test]
    fn working_audio_path_leads_and_faster_one_wins() {
        let t = table_of(&[("mweb", ok(4000, false)), ("tv_simply", ok(2000, false))]);
        let o = order(&ROUTES, url_key, &t, NOW, false);
        assert_eq!(o, ["tv_simply", "mweb", "default", "web_embedded"]);
    }

    /// Kullanıcının kaydı: `mweb` tutuyordu ama 3 kat veri indiriyordu. Yalnız
    /// ses veren yol bir kez düştü diye görüntülü yola kalıcı geçilmez.
    #[test]
    fn one_failure_does_not_hand_over_to_a_video_carrying_path() {
        let t = table_of(&[
            ("default", failed(ok(5000, false), 1)),
            ("web_embedded", failed(PathStat::default(), 1)),
            ("mweb", ok(1000, true)),
        ]);
        let o = order(&ROUTES, url_key, &t, NOW, false);
        assert_eq!(o, ["default", "tv_simply", "web_embedded", "mweb"]);
    }

    #[test]
    fn suspended_paths_are_skipped_then_retried_after_the_cooldown() {
        let dead = failed(PathStat::default(), FAIL_LIMIT);
        assert!(!failed(PathStat::default(), FAIL_LIMIT - 1).suspended(NOW));
        assert!(dead.suspended(NOW));
        let t = table_of(&[("web_embedded", dead.clone()), ("mweb", ok(1000, true))]);
        let during = order(&ROUTES, url_key, &t, NOW, false);
        assert!(!during.contains(&"web_embedded"));
        let after = NOW + FIRST_COOLDOWN_SECS;
        assert!(order(&ROUTES, url_key, &t, after, false).contains(&"web_embedded"));

        // Süre dolunca tek deneme: tutmazsa iki kat askı, tutarsa temiz sayfa.
        let again = dead.after_failure(after);
        assert_eq!(again.until, after + 2 * FIRST_COOLDOWN_SECS);
        let healed = dead.after_success(after, 900, false);
        assert_eq!((healed.streak, healed.until), (0, 0));
    }

    #[test]
    fn cooldown_grows_but_is_capped() {
        assert_eq!(cooldown_secs(FAIL_LIMIT), FIRST_COOLDOWN_SECS);
        assert_eq!(cooldown_secs(FAIL_LIMIT + 1), 2 * FIRST_COOLDOWN_SECS);
        assert_eq!(cooldown_secs(u32::MAX), MAX_COOLDOWN_SECS);
    }

    #[test]
    fn last_resort_never_runs_out_of_paths() {
        let mut soon = failed(PathStat::default(), FAIL_LIMIT);
        soon.until = NOW + 5;
        let late = failed(PathStat::default(), FAIL_LIMIT);
        let t = table_of(&[("default", late), ("web_embedded", soon)]);
        let names = ["default", "web_embedded"];
        assert!(order(&names, url_key, &t, NOW, false).is_empty());
        assert_eq!(order(&names, url_key, &t, NOW, true), ["web_embedded", "default"]);
    }

    #[test]
    fn failing_innertube_is_retested_only_in_the_background() {
        let shaky = failed(PathStat::default(), 1);
        assert!(innertube_worth_trying(&PathStat::default(), true, NOW));
        assert!(!innertube_worth_trying(&shaky, true, NOW));
        assert!(innertube_worth_trying(&shaky, false, NOW));
        let dead = failed(PathStat::default(), FAIL_LIMIT);
        assert!(!innertube_worth_trying(&dead, false, NOW));
        assert!(innertube_worth_trying(&dead, false, dead.until));
    }

    #[test]
    fn only_path_faults_count_against_a_path() {
        let net = "ERROR: Unable to download API page: Failed to resolve 'www.youtube.com' \
                   ([Errno 8] nodename nor servname provided)";
        assert_eq!(classify(net), Failure::Network);
        assert_eq!(classify("The read operation timed out"), Failure::Network);
        assert_eq!(classify("ERROR: Private video. Sign in"), Failure::Video);
        for path in [
            "ERROR: unable to download video data: HTTP Error 403: Forbidden",
            "Sign in to confirm you're not a bot",
            "Requested format is not available",
        ] {
            assert_eq!(classify(path), Failure::Path, "{path}");
        }
    }
}
