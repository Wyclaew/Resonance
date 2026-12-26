// ŞARKIYI HAZIRLAMA: adresi çöz, indir, ADTS'ye çevir (ya da indirirken çal).
//
// Yolların sırası sabit DEĞİL: her yol kendi sonucundan öğrenir (dl_paths.rs).
//   0. önceden çözülmüş adres (ısıtma)
//   1. kendi InnerTube çağrımız (yt-dlp süreci yok)
//   2. adresi yt-dlp çözer, baytları biz indiririz
//   3. son çare: hem çözümü hem indirmeyi yt-dlp yapar
// Aynı şarkıda reddedilen adres ikinci kez denenmez, çözülmüş bilgi yeniden
// çözülmez. Çalma isteği arka plan hazırlığının önüne geçer.

use super::*;
use crate::native_dl::{paths, AudioSource, StreamHandle};
use paths::{classify, Failure};
use serde_json::Value;
use std::io::BufRead;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, MutexGuard};
use std::time::{Duration, Instant};

/// yt-dlp'nin hangi YouTube istemcisiyle çalışacağı.
struct Route {
    name: &'static str,
    client: Option<&'static str>,
    cookies: bool,
}

/// Buradaki sıra yalnız HİÇ SONUÇ YOKKEN geçerli. `default` başta: hangi
/// istemcilerin çalıştığını yt-dlp her sürümde kendi günceller, biz varsaymayız.
/// Çerez en sonda: yavaş ve YouTube'u "bot" moduna sokabiliyor.
const ROUTES: [Route; 5] = [
    Route { name: "default", client: None, cookies: false },
    Route {
        name: "web_embedded",
        client: Some("youtube:player_client=web_embedded"),
        cookies: false,
    },
    Route { name: "mweb", client: Some("youtube:player_client=mweb"), cookies: false },
    Route { name: "tv_simply", client: Some("youtube:player_client=tv_simply"), cookies: false },
    Route { name: "cookies", client: None, cookies: true },
];

/// Adres çözümü bundan uzun sürerse sıradaki yola geçilir. Kısa tutma: yüklü
/// makinede yalnız yt-dlp'nin açılışı 10-20 sn sürebiliyor (ölçüldü).
const RESOLVE_TIMEOUT_SECS: u64 = 75;
/// Asıl bayt indirme yavaş bağlantıda uzun sürebilir.
const DOWNLOAD_TIMEOUT_SECS: u64 = 240;
/// Arka plandaki iki adres çözümü arasındaki en az boşluk.
const BACKGROUND_GAP: Duration = Duration::from_millis(1500);
/// Isıtmada sonuçsuz kalan şarkı bu süre yeniden denenmez.
const PREWARM_RETRY: Duration = Duration::from_secs(10 * 60);
/// Isıtmada üst üste bu kadar kötü adres gelirse tur bırakılır.
const PREWARM_MAX_BAD: u32 = 2;
/// Bu kadar akış dosyası saklanır (çalan, sönen ve bir yedek).
const KEPT_STREAMS: usize = 3;

pub enum Prepared {
    File(PathBuf),
    /// Çalmaya yetecek kadarı indi, gerisi arkada iniyor.
    Stream(StreamHandle),
}

#[derive(Clone, Copy, PartialEq)]
pub enum Purpose {
    /// Kullanıcı bekliyor. `stream`: dosya tamamlanmadan başlanabilir.
    Play { stream: bool },
    /// Sıradaki şarkılar ve toplu indirme.
    Background,
}

fn routes(key: fn(&str) -> String, cookies: Option<&str>, must_try: bool) -> Vec<&'static Route> {
    let has_cookies = cookies.is_some_and(|c| !c.is_empty());
    let names: Vec<&str> = ROUTES
        .iter()
        .filter(|r| !r.cookies || has_cookies)
        .map(|r| r.name)
        .collect();
    paths::order(&names, key, &paths::snapshot(), native_dl::now_secs(), must_try)
        .into_iter()
        .filter_map(|n| ROUTES.iter().find(|r| r.name == n))
        .collect()
}

/// Biçim seçimi. İki kanallı tercih edilir: bazı videolarda en yüksek bit hızlı
/// m4a 5.1 kanallı (itag 258, 387k) ve ~3 kat veri; kulaklıkta kazancı yok.
///
/// `/best` ŞART: yalnız ses biçimi görünmediğinde görüntülü dosyadan ses alınır.
fn format_selector(quality: &str) -> &'static str {
    if quality == "low" {
        "bestaudio[ext=m4a][abr<=70]/bestaudio[abr<=70]/bestaudio[ext=m4a][audio_channels<=?2]\
         /bestaudio[ext=m4a]/bestaudio/best"
    } else {
        "bestaudio[ext=m4a][audio_channels<=?2]/bestaudio[ext=m4a]/bestaudio\
         /best[height<=480]/best"
    }
}

// ─── Öncelik: çalma, arka plan hazırlığından önce ─────────────────────────

/// Şu an çalınmak istenen şarkılar.
static WANTED: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// Çalma için süren adres çözümü sayısı.
static PLAY_RESOLVING: AtomicU64 = AtomicU64::new(0);
/// Arka planın tek çözüm hakkı; içindeki, son çözümün bittiği an.
static BACKGROUND_SLOT: Mutex<Option<Instant>> = Mutex::new(None);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn is_wanted(id: &str) -> bool {
    lock(&WANTED).iter().any(|w| w == id)
}

struct Wanted(String);

impl Wanted {
    fn new(id: &str) -> Self {
        lock(&WANTED).push(id.to_string());
        Self(id.to_string())
    }
}

impl Drop for Wanted {
    fn drop(&mut self) {
        let mut w = lock(&WANTED);
        if let Some(i) = w.iter().position(|x| *x == self.0) {
            w.remove(i);
        }
    }
}

/// Adres çözme hakkı; düşünce bırakılır.
enum Slot {
    Play,
    Background(MutexGuard<'static, Option<Instant>>),
    /// Sıra beklemeye gerek kalmadı.
    Free,
}

impl Drop for Slot {
    fn drop(&mut self) {
        match self {
            Slot::Play => {
                PLAY_RESOLVING.fetch_sub(1, Ordering::SeqCst);
            }
            Slot::Background(last) => **last = Some(Instant::now()),
            Slot::Free => {}
        }
    }
}

fn play_slot() -> Slot {
    PLAY_RESOLVING.fetch_add(1, Ordering::SeqCst);
    Slot::Play
}

/// Çalma için çözüm sürmüyorken ve arka planda başka çözüm yokken hak verir.
/// `skip` doğru olursa beklemeyi bırakır.
fn background_slot(skip: impl Fn() -> bool) -> Slot {
    loop {
        if skip() {
            return Slot::Free;
        }
        if PLAY_RESOLVING.load(Ordering::SeqCst) == 0 {
            let got = match BACKGROUND_SLOT.try_lock() {
                Ok(g) => Some(g),
                Err(std::sync::TryLockError::Poisoned(e)) => Some(e.into_inner()),
                Err(std::sync::TryLockError::WouldBlock) => None,
            };
            if let Some(g) = got {
                if g.map_or(true, |t| t.elapsed() >= BACKGROUND_GAP) {
                    return Slot::Background(g);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

// ─── Adres çözümü ─────────────────────────────────────────────────────────

/// yt-dlp bilgisinden okunan doğrudan adres.
#[derive(Debug, PartialEq)]
struct Address {
    url: String,
    user_agent: String,
    size: Option<u64>,
    /// Görüntü de taşıyor (~3 kat veri).
    heavy: bool,
}

/// Seçilen biçimde baytları doğrudan indirilebilir bir adres var mı? HLS/DASH
/// parça listesi doğrudan adres DEĞİLDİR; sebep metin olarak döner.
fn read_address(info: &Value) -> Result<Address, String> {
    let protocol = info["protocol"].as_str().unwrap_or("https");
    if !matches!(protocol, "https" | "http") {
        return Err(format!("doğrudan ses adresi yok, yalnız {protocol}"));
    }
    let url = info["url"].as_str().ok_or("yanıtta adres yok")?;
    Ok(Address {
        url: url.to_string(),
        user_agent: info["http_headers"]["User-Agent"]
            .as_str()
            .unwrap_or("Mozilla/5.0")
            .to_string(),
        size: info["filesize"].as_u64().filter(|n| *n > 0),
        heavy: info["vcodec"].as_str().is_some_and(|c| c != "none"),
    })
}

struct Resolved {
    src: AudioSource,
    heavy: bool,
}

fn to_source(a: Address, route: &Route) -> Result<Resolved, String> {
    let size = a
        .size
        .or_else(|| native_dl::exact_length(&a.url, &a.user_agent))
        .ok_or("dosya boyutu öğrenilemedi")?;
    Ok(Resolved {
        heavy: a.heavy,
        src: AudioSource {
            url: a.url,
            user_agent: a.user_agent,
            content_length: size,
            via: route.name.to_string(),
        },
    })
}

struct Miss {
    why: Failure,
    message: String,
    /// Çözüm tuttu ama doğrudan adres yok: yt-dlp bu bilgiyle YENİDEN ÇÖZMEDEN
    /// indirebilir (`--load-info-json`).
    info: Option<Vec<u8>>,
}

fn watch_url(id: &str) -> String {
    format!("https://www.youtube.com/watch?v={id}")
}

/// yt-dlp'yi YALNIZ adres çözücü olarak kullanır (`-j`), indirme yapmaz.
fn resolve(route: &Route, id: &str, cookies: Option<&str>) -> Result<Resolved, Miss> {
    let url = watch_url(id);
    let mut args: Vec<&str> = Vec::new();
    if let Some(client) = route.client {
        args.extend(["--extractor-args", client]);
    }
    // ⚠️ `-j` `--`'den ÖNCE: sonrası pozisyonel argüman sayılır.
    args.extend(["-j", "-f", format_selector(&audio_quality())]);
    args.extend(["--no-playlist", "--no-warnings", "--", &url]);

    let ck = if route.cookies { cookies } else { None };
    let t = Instant::now();
    let out = run_yt_dlp_timeout(&args, ck, RESOLVE_TIMEOUT_SECS).map_err(|e| Miss {
        why: Failure::Path,
        message: format!("yt-dlp çalıştırılamadı: {e}"),
        info: None,
    })?;
    if !out.status.success() {
        // Süre dolduysa suç yolun değil, makinenin ya da ağın.
        if t.elapsed().as_secs() >= RESOLVE_TIMEOUT_SECS {
            let message = "adres çözümü zaman aşımı".to_string();
            return Err(Miss { why: Failure::Network, message, info: None });
        }
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(Miss { why: classify(&err), message: first_line(&err), info: None });
    }
    let path_miss = |message: String, info| Miss { why: Failure::Path, message, info };
    let info: Value = serde_json::from_slice(&out.stdout)
        .map_err(|_| path_miss("yt-dlp yanıtı okunamadı".into(), None))?;
    read_address(&info)
        .and_then(|a| to_source(a, route))
        .map_err(|m| path_miss(m, Some(out.stdout.clone())))
}

/// Teşhis paneli: herhangi bir yolla doğrudan adres.
pub(super) fn resolve_any(id: &str, cookies: Option<&str>) -> Option<AudioSource> {
    routes(paths::url_key, cookies, true)
        .into_iter()
        .find_map(|r| resolve(r, id, cookies).ok())
        .map(|r| r.src)
}

// ─── Akış dosyaları ───────────────────────────────────────────────────────

static STREAMS: Mutex<Vec<(String, StreamHandle)>> = Mutex::new(Vec::new());

/// Bu şarkı şu an akışla iniyor mu? Kullanıcı geri dönerse ikinci kez inmesin.
fn running_stream(id: &str) -> Option<StreamHandle> {
    lock(&STREAMS)
        .iter()
        .rev()
        .find(|(sid, h)| sid == id && !h.done.load(Ordering::SeqCst))
        .map(|(_, h)| h.clone())
}

/// Akışı kaydeder ve artık çalmayan eskilerin dosyasını siler (tamamlanan şarkı
/// zaten `<id>.aac` olarak önbellekte). Windows'ta dosya hâlâ açıksa silinemez;
/// o dosyayı açılış temizliği alır.
fn remember_stream(id: &str, h: &StreamHandle) {
    let mut all = lock(&STREAMS);
    all.push((id.to_string(), h.clone()));
    while all.len() > KEPT_STREAMS && all[0].1.done.load(Ordering::SeqCst) {
        let (_, old) = all.remove(0);
        let _ = std::fs::remove_file(&old.path);
    }
}

// ─── Hazırlama ────────────────────────────────────────────────────────────

struct Job<'a> {
    cache_dir: &'a Path,
    id: &'a str,
    cookies: Option<&'a str>,
    purpose: Purpose,
    t0: Instant,
}

enum Fetched {
    Ready(Prepared),
    /// `<id>.src.*` indi, dönüştürülecek (kaynak yol, adres süresi).
    Source(String, Duration),
}

/// Günlükteki tek satırlık özet: nereden geldi, süre nereye gitti.
fn summary(source: &str, address: Duration, first: Option<Duration>, total: Duration) -> String {
    let first = first.map_or("yok (hazırlık)".to_string(), |d| {
        format!("{:.2} sn", d.as_secs_f32())
    });
    format!(
        "kaynak {source}, adres {:.2} sn, ilk ses {first}, toplam {:.2} sn",
        address.as_secs_f32(),
        total.as_secs_f32()
    )
}

impl Job<'_> {
    fn is_play(&self) -> bool {
        self.purpose != Purpose::Background
    }

    fn cached_path(&self) -> PathBuf {
        self.cache_dir.join(format!("{}.aac", self.id))
    }

    fn slot(&self) -> Slot {
        if self.is_play() {
            return play_slot();
        }
        // Kullanıcı tam bu şarkıyı isterse ya da ısıtma adresini getirirse bekleme.
        background_slot(|| is_wanted(self.id) || native_dl::cached_source(self.id).is_some())
    }

    fn report(&self, source: &str, address: Duration) {
        let total = self.t0.elapsed();
        let first = self.is_play().then_some(total);
        log::info!("hazır {}: {}", self.id, summary(source, address, first, total));
    }

    /// Adresi sınar ve indirir. Uygunsa dönüştürme indirmeyle birlikte akar;
    /// çalma bekliyorsa ilk ses için dosyanın bitmesi beklenmez.
    fn take(&self, src: &AudioSource, address: Duration) -> anyhow::Result<Fetched> {
        anyhow::ensure!(native_dl::probe_url(src), "adres kısıtlı (sağlık testi, HTTP 403)");
        // "medium" yeniden kodlama ister; mp4 ses dışındakiler `copy` ile geçmez.
        let mp4_audio =
            src.url.contains("mime=audio%2Fmp4") || src.url.contains("mime=audio/mp4");
        if mp4_audio && audio_quality() != "medium" {
            if let Some(p) = self.convert_while_downloading(src, address)? {
                return Ok(Fetched::Ready(p));
            }
        }
        native_dl::download_source(self.cache_dir, self.id, src)?;
        Ok(Fetched::Source(src.via.clone(), address))
    }

    fn link_allows_streaming(&self) -> bool {
        let ok = native_dl::link_allows_streaming();
        if !ok {
            log::info!("akış atlandı {}: bağlantı yavaş ya da kopuyor", self.id);
        }
        ok
    }

    /// `Ok(None)`: indirme değil dönüştürme tutmadı → klasik yol denenebilir.
    fn convert_while_downloading(
        &self,
        src: &AudioSource,
        address: Duration,
    ) -> anyhow::Result<Option<Prepared>> {
        // Her akış KENDİ dosyasına yazar: aynı şarkı yeniden açılırsa süren
        // yazım yenisini bozmasın.
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dest = self.cache_dir.join(format!("{}.{n}.stream.aac", self.id));
        let Ok(h) =
            native_dl::start_adts_writer(src.clone(), dest, self.cached_path(), ffmpeg())
        else {
            return Ok(None);
        };
        if self.purpose == (Purpose::Play { stream: true })
            && self.link_allows_streaming()
            && native_dl::wait_playable(&h)
        {
            self.follow_stream(&h, src, address);
            return Ok(Some(Prepared::Stream(h)));
        }
        let whole = native_dl::wait_finished(&h);
        let _ = std::fs::remove_file(&h.path);
        if whole && self.cached_path().exists() {
            self.report(&src.via, address);
            return Ok(Some(Prepared::File(self.cached_path())));
        }
        match h.download_error() {
            Some(e) => anyhow::bail!(e),
            None => Ok(None),
        }
    }

    /// Akış arkada biterken sonucu işler: özet satırı ya da kopan yolun hanesi.
    fn follow_stream(&self, h: &StreamHandle, src: &AudioSource, address: Duration) {
        remember_stream(self.id, h);
        let (h, id, via, t0) = (h.clone(), self.id.to_string(), src.via.clone(), self.t0);
        let first = t0.elapsed();
        std::thread::spawn(move || {
            if native_dl::wait_finished(&h) {
                let s = summary(&via, address, Some(first), t0.elapsed());
                log::info!("hazır {id}: {s} (akış)");
                return;
            }
            let why = h.download_error().unwrap_or_else(|| "dönüştürme".into());
            log::warn!("akış koptu {id} ({via}): {why}");
            native_dl::forget_url(&id);
            if let Some(key) = path_key(&via) {
                paths::note_failure(&key, classify(&why));
            }
        });
    }

    /// Önceden çözülmüş adres varsa dener; tutmazsa adresi unutur.
    fn try_cached(&self) -> Option<Fetched> {
        let src = native_dl::cached_source(self.id)?;
        match self.take(&src, Duration::ZERO) {
            Ok(f) => Some(f),
            Err(e) => {
                log::info!("önbellekteki adres tutmadı {}: {e}", self.id);
                self.drop_attempt();
                None
            }
        }
    }

    /// Reddedilen adresi ve yarım kaynağı bırakma: sonraki yolu bozar.
    fn drop_attempt(&self) {
        native_dl::forget_url(self.id);
        while let Some(p) = find_src(self.cache_dir, self.id) {
            if std::fs::remove_file(p).is_err() {
                break;
            }
        }
    }

    fn try_innertube(&self) -> Option<Fetched> {
        let stat = paths::stat(paths::INNERTUBE);
        if !paths::innertube_worth_trying(&stat, self.is_play(), native_dl::now_secs()) {
            return None;
        }
        let t = Instant::now();
        let got = native_dl::resolve_innertube(self.id, audio_quality() == "low")
            .and_then(|src| {
                let address = t.elapsed();
                self.take(&src, address).map(|f| (f, address))
            });
        match got {
            Ok((f, address)) => {
                paths::note_success(paths::INNERTUBE, address, false);
                Some(f)
            }
            Err(e) => {
                log::info!("yerel çözüm olmadı {}: {}", self.id, first_line(&e.to_string()));
                paths::note_failure(paths::INNERTUBE, classify(&e.to_string()));
                self.drop_attempt();
                None
            }
        }
    }

    fn fetch(&self) -> anyhow::Result<Fetched> {
        if let Some(f) = self.try_cached().or_else(|| self.try_innertube()) {
            return Ok(f);
        }
        let mut faults = Faults::default();
        // Bu şarkıda adresi reddedilen yollar ve doğrudan adres vermeyenlerin bilgisi.
        let mut refused: Vec<&str> = Vec::new();
        let mut infos: HashMap<&str, Vec<u8>> = HashMap::new();

        for route in routes(paths::url_key, self.cookies, false) {
            let slot = self.slot();
            // Sıra beklerken ısıtma adresi getirmiş olabilir: ikinci kez çözme.
            if let Some(f) = self.try_cached() {
                return Ok(f);
            }
            let t = Instant::now();
            let resolved = resolve(route, self.id, self.cookies);
            let address = t.elapsed();
            drop(slot);

            let key = paths::url_key(route.name);
            let miss = match resolved {
                Ok(r) => {
                    let s = &r.src;
                    native_dl::cache_url(self.id, &s.url, &s.user_agent, s.content_length);
                    match self.take(s, address) {
                        Ok(f) => {
                            paths::note_success(&key, address, r.heavy);
                            return Ok(f);
                        }
                        Err(e) => {
                            self.drop_attempt();
                            refused.push(route.name);
                            let message = e.to_string();
                            Miss { why: classify(&message), message, info: None }
                        }
                    }
                }
                Err(m) => m,
            };
            log::info!(
                "adres yolu '{}' tutmadı {} ({:.1} sn): {}",
                route.name,
                self.id,
                t.elapsed().as_secs_f32(),
                miss.message
            );
            paths::note_failure(&key, miss.why);
            if let Some(info) = miss.info {
                infos.insert(route.name, info);
            }
            faults.add(route, miss.why, miss.message)?;
        }
        self.fetch_with_ytdlp(&refused, &infos, faults)
    }

    /// Son çare: indirmeyi de yt-dlp yapar (HLS parçalarını birleştirebilir).
    fn fetch_with_ytdlp(
        &self,
        refused: &[&str],
        infos: &HashMap<&str, Vec<u8>>,
        mut faults: Faults,
    ) -> anyhow::Result<Fetched> {
        let mut order = routes(paths::download_key, self.cookies, true);
        // Az önce 403 alan yolu hemen yinelemek boşa: sona.
        order.sort_by_key(|r| refused.contains(&r.name));
        // Hepsi tükenirse kısa bekleyip ilk yol TAZE adresle bir kez daha
        // (ölçüldü: 403 veren video saniyeler sonra inebiliyor).
        let retry = order.first().copied();
        let tries = order.iter().copied().map(|r| (r, false)).chain(retry.map(|r| (r, true)));

        for (route, again) in tries {
            if again {
                std::thread::sleep(Duration::from_millis(1500));
            }
            let info = if again { None } else { infos.get(route.name) };
            let _slot = self.slot();
            let t = Instant::now();
            let key = paths::download_key(route.name);
            let out = self.run_download(route, info.map(Vec::as_slice))?;
            if out.status.success() {
                if let Some(src) = find_src(self.cache_dir, self.id) {
                    let heavy = src.extension().is_some_and(|e| e == "mp4");
                    paths::note_success(&key, t.elapsed(), heavy);
                    let via = format!("{} (yt-dlp indirdi)", route.name);
                    return Ok(Fetched::Source(via, t.elapsed()));
                }
            }
            let err = String::from_utf8_lossy(&out.stderr).into_owned();
            log::info!("indirme yolu '{}' tutmadı {}: {}", route.name, self.id, first_line(&err));
            let why = classify(&err);
            paths::note_failure(&key, why);
            self.drop_attempt();
            faults.add(route, why, err)?;
        }

        log::error!("hiçbir yol indiremedi {}: {}", self.id, faults.last.trim());
        // Teşhis: YouTube hangi biçimleri sunuyor? Kullanıcı beklerken çalışmaz.
        if !self.is_play() {
            let url = watch_url(self.id);
            if let Ok(o) = run_yt_dlp(&["-F", "--no-warnings", "--", &url], None) {
                let list = String::from_utf8_lossy(&o.stdout);
                log::error!("mevcut biçimler {}:\n{}", self.id, list.trim());
            }
        }
        anyhow::bail!("İndirme başarısız: {}", faults.last.trim())
    }

    fn run_download(
        &self,
        route: &Route,
        info: Option<&[u8]>,
    ) -> anyhow::Result<std::process::Output> {
        let url = watch_url(self.id);
        let template = self.cache_dir.join(format!("{}.src.%(ext)s", self.id));
        // Panik yerine anlaşılır hata: Windows'ta yol geçersiz UTF-8 içerebilir.
        let bad_path = || anyhow::anyhow!("önbellek yolu okunamadı (geçersiz karakter)");
        let template = template.to_str().ok_or_else(bad_path)?;
        let info_file = self.cache_dir.join(format!("{}.info.json", self.id));
        let info_arg = info_file.to_str().ok_or_else(bad_path)?;
        let ff = ffmpeg_path().map(|p| p.to_string_lossy().into_owned());

        let mut args: Vec<&str> = Vec::new();
        if let Some(client) = route.client {
            args.extend(["--extractor-args", client]);
        }
        // `-N` (paralel parça) KULLANMA: HTTP 403/416 throttle üretiyordu.
        args.extend(["-f", format_selector(&audio_quality())]);
        args.extend(["--no-playlist", "--no-warnings", "--no-part"]);
        args.extend(["--retries", "3", "--fragment-retries", "3"]);
        // ffmpeg'i açıkça bildir (DASH m4a düzeltmesi için; Windows'ta şart).
        if let Some(f) = ff.as_deref() {
            args.extend(["--ffmpeg-location", f]);
        }
        args.extend(["-o", template]);
        let have_info = info.is_some_and(|i| std::fs::write(&info_file, i).is_ok());
        if have_info {
            args.extend(["--load-info-json", info_arg]);
        } else {
            args.extend(["--", &url]);
        }
        let ck = if route.cookies { self.cookies } else { None };
        let out = run_yt_dlp_timeout(&args, ck, DOWNLOAD_TIMEOUT_SECS);
        if have_info {
            let _ = std::fs::remove_file(&info_file);
        }
        Ok(out?)
    }
}

/// Önbellekten gelen adresin `via` değeri (hangi yolun çözdüğü bilinmiyor).
const CACHED: &str = "önbellek";

/// Kaynağın hangi yolun hanesine yazılacağı; önbellekten gelende bilinmez.
fn path_key(via: &str) -> Option<String> {
    if via == CACHED {
        None
    } else if via.starts_with(paths::INNERTUBE) {
        Some(paths::INNERTUBE.to_string())
    } else {
        Some(paths::url_key(via))
    }
}

/// Bir şarkıda biriken başarısızlıklar: video ya da ağ suçluysa kalan yolları
/// denemek yalnız bekletir.
#[derive(Default)]
struct Faults {
    video: u32,
    network: u32,
    last: String,
}

impl Faults {
    fn add(&mut self, route: &Route, why: Failure, message: String) -> anyhow::Result<()> {
        self.last = message;
        match why {
            Failure::Path => {}
            Failure::Network => {
                self.network += 1;
                anyhow::ensure!(self.network < 2, "İndirme başarısız: {}", first_line(&self.last));
            }
            // Yaş kısıtı gibi: bu yol açamaz ama çerezli yol açabilir.
            Failure::Video if !paths::is_permanent_error(&self.last) => {}
            Failure::Video => {
                self.video += 1;
                // Gömülü oynatıcı "video unavailable"ı yalnız gömme kapalı diye
                // de söyler → tek başına kesin değil.
                if route.client.is_none() || self.video >= 2 {
                    log::error!("kalıcı hata: {}", first_line(&self.last));
                    anyhow::bail!("Bu video kullanılamıyor (kaldırılmış/özel/kısıtlı).");
                }
            }
        }
        Ok(())
    }
}

/// Videonun sesini hazırlar: önbellekteyse hemen, değilse indirir. Çalma için
/// istenirse dosya tamamlanmadan `Prepared::Stream` döner.
pub fn prepare_audio(
    cache_dir: &Path,
    id: &str,
    cookies: Option<&str>,
    purpose: Purpose,
) -> anyhow::Result<Prepared> {
    require_video_id(id)?;
    std::fs::create_dir_all(cache_dir)?;
    if let Some(p) = find_cached(cache_dir, id) {
        return Ok(Prepared::File(p));
    }
    let job = Job { cache_dir, id, cookies, purpose, t0: Instant::now() };
    let _wanted = job.is_play().then(|| Wanted::new(id));

    // Aynı video için başka bir indirme sürüyorsa bekle (dosya çakışmasını önle).
    let inflight = inflight_lock(id);
    let _guard = lock(&inflight);
    if let Some(h) = running_stream(id) {
        if purpose == (Purpose::Play { stream: true }) && native_dl::wait_playable(&h) {
            return Ok(Prepared::Stream(h));
        }
        native_dl::wait_finished(&h);
    }
    // Beklerken başka çağrı indirmiş olabilir.
    if let Some(p) = find_cached(cache_dir, id) {
        return Ok(Prepared::File(p));
    }
    match job.fetch()? {
        Fetched::Ready(p) => Ok(p),
        Fetched::Source(via, address) => {
            let p = convert_source(cache_dir, id)?;
            job.report(&via, address);
            Ok(Prepared::File(p))
        }
    }
}

/// Dosyanın TAMAMI hazır olana kadar bekler.
pub fn ensure_audio(
    cache_dir: &Path,
    id: &str,
    cookies: Option<&str>,
    background: bool,
) -> anyhow::Result<PathBuf> {
    let purpose = if background {
        Purpose::Background
    } else {
        Purpose::Play { stream: false }
    };
    match prepare_audio(cache_dir, id, cookies, purpose)? {
        Prepared::File(p) => Ok(p),
        Prepared::Stream(_) => anyhow::bail!("beklenmeyen akış"),
    }
}

// ─── Isıtma: sıradaki şarkıların adresini önden çöz ───────────────────────

/// Isıtmada sonuçsuz kalan şarkılar ve denendikleri an.
fn prewarm_misses() -> &'static Mutex<HashMap<String, Instant>> {
    static M: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    M.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Sıradaki şarkıların adreslerini TEK yt-dlp çağrısıyla önden çözer; dosya
/// indirmez. Her adres çözüldükçe önbelleğe girer (tur bitmeden kullanılabilir).
///
/// ÖLÇÜM (2026-08-19, 4 video): ayrı ayrı 2.50 sn/video, tek çağrıda 1.91.
///
/// ⚠️ Tur, çalma için adres çözümü başlayınca KESİLİR ve sonuçsuz kalan şarkı
/// 10 dk yeniden denenmez: eskiden tutmayan bir istemciyle her şarkıda baştan
/// çalıştırılıyordu (günlükte 29 tur, 0 adres).
pub fn prewarm_urls(cache_dir: &Path, ids: &[String]) {
    let _slot = background_slot(|| false);
    lock(prewarm_misses()).retain(|_, at| at.elapsed() < PREWARM_RETRY);
    let pending: Vec<&str> = ids
        .iter()
        .map(String::as_str)
        .filter(|id| {
            is_valid_video_id(id)
                && find_cached(cache_dir, id).is_none()
                && native_dl::cached_source(id).is_none()
                && !lock(prewarm_misses()).contains_key(*id)
        })
        .collect();
    let Some(route) = routes(paths::url_key, None, false).into_iter().next() else {
        return; // bütün yollar askıda
    };
    if pending.is_empty() || paths::stat(&paths::url_key(route.name)).heavy {
        return;
    }
    let t0 = Instant::now();
    let warmed = match prewarm_batch(route, &pending) {
        Ok(n) => n,
        Err(e) => {
            log::warn!("adres ısıtma çalıştırılamadı: {e}");
            return;
        }
    };
    log::info!(
        "adres ısıtma: {warmed}/{} şarkı ({}, {:.1} sn)",
        pending.len(),
        route.name,
        t0.elapsed().as_secs_f32()
    );
}

/// @returns adresi önbelleğe giren şarkı sayısı
fn prewarm_batch(route: &Route, ids: &[&str]) -> std::io::Result<usize> {
    use std::process::Stdio;
    let mut cmd = yt_dlp(None);
    if let Some(client) = route.client {
        cmd.args(["--extractor-args", client]);
    }
    cmd.args(["-j", "-f", format_selector(&audio_quality())])
        .args(["--no-playlist", "--no-warnings", "--"])
        .args(ids.iter().map(|id| watch_url(id)))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;

    // İki boru da ayrı thread'de boşalır: dolu bir boru süreci kilitler.
    let (tx, lines) = mpsc::channel::<String>();
    if let Some(out) = child.stdout.take() {
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    let errors = Arc::new(Mutex::new(String::new()));
    if let Some(err) = child.stderr.take() {
        let errors = errors.clone();
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(err).lines().map_while(Result::ok) {
                let mut e = lock(&errors);
                e.push_str(&line);
                e.push('\n');
            }
        });
    }

    let key = paths::url_key(route.name);
    let deadline = Instant::now() + Duration::from_secs(RESOLVE_TIMEOUT_SECS);
    let mut last = Instant::now();
    let (mut warmed, mut bad) = (0usize, 0u32);
    let (mut yielded, mut late) = (false, false);
    loop {
        match lines.recv_timeout(Duration::from_millis(50)) {
            Ok(line) => {
                let Ok(info) = serde_json::from_str::<Value>(&line) else { continue };
                match prewarm_one(route, &info) {
                    Ok(()) => {
                        paths::note_success(&key, last.elapsed(), false);
                        (warmed, bad) = (warmed + 1, 0);
                    }
                    Err(e) => {
                        log::info!("adres ısıtma tutmadı ({}): {e}", route.name);
                        paths::note_failure(&key, classify(&e));
                        bad += 1;
                    }
                }
                last = Instant::now();
                if bad >= PREWARM_MAX_BAD {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                yielded = PLAY_RESOLVING.load(Ordering::SeqCst) > 0;
                late = Instant::now() >= deadline;
                if yielded || late {
                    break;
                }
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    if yielded {
        log::info!("adres ısıtma çalma isteği için bırakıldı");
        return Ok(warmed);
    }
    if warmed == 0 && bad == 0 && !late {
        let e = lock(&errors).clone();
        log::info!("adres ısıtma tutmadı ({}): {}", route.name, first_line(&e));
        paths::note_failure(&key, classify(&e));
    }
    let mut misses = lock(prewarm_misses());
    for id in ids.iter().filter(|id| native_dl::cached_source(id).is_none()) {
        misses.insert(id.to_string(), Instant::now());
    }
    Ok(warmed)
}

/// Adresi okur, SINAR ve önbelleğe koyar: ölü adres saklansaydı çalma anında
/// önce ona çarpılırdı.
fn prewarm_one(route: &Route, info: &Value) -> Result<(), String> {
    let id = info["id"].as_str().ok_or("yanıtta kimlik yok")?;
    let r = read_address(info).and_then(|a| to_source(a, route))?;
    if r.heavy {
        return Err("yalnız görüntülü dosya".into());
    }
    if !native_dl::probe_url(&r.src) {
        return Err("adres kısıtlı (sağlık testi, HTTP 403)".into());
    }
    native_dl::cache_url(id, &r.src.url, &r.src.user_agent, r.src.content_length);
    Ok(())
}

#[cfg(test)]
#[path = "prepare_tests.rs"]
mod tests;
