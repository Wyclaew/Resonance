// ═══════════════════════════════════════════════════════════════════════════
// RESONANCE YEREL İNDİRİCİ (v1.8.0)
//
// NEDEN VAR: kullanıcının şikâyeti "neredeyse her şarkıda 'yüklenemedi'".
// Kök neden YouTube'un bot doğrulaması + PO Token zorunluluğu. ÖLÇÜM
// (2026-08-19, gerçek isteklerle):
//
//   • Kendi InnerTube çağrım (IOS / ANDROID istemcisi):
//       player yanıtı OK, ses URL'si geliyor →
//       ilk 1 MB iniyor (206), SONRAKİ parçalar 403.   ← PO Token yok
//   • Kendi InnerTube (WEB_EMBEDDED / MWEB / TVHTML5):
//       player yanıtı bile yok ("This video is unavailable").
//   • yt-dlp'nin ÇÖZDÜĞÜ URL + elle Range istekleri:
//       p1 206, p2 206, tam dosya 200 → KISITSIZ.
//
// ⭐ ÇIKARIM: duvar İNDİRMEDE değil, URL ÇÖZÜMÜNDE. URL bir kez doğru
// çözüldüğünde baytları çekmek serbest. Bu yüzden yerel indirici iki parçadan
// oluşur ve ikisi bağımsız kullanılabilir:
//
//   1) `resolve_innertube` — yt-dlp ÇALIŞTIRMADAN URL çözme denemesi.
//      Başarılıysa yt-dlp süreci hiç başlatılmaz (~1.5-3 sn tasarruf).
//   2) `download_ranged`  — URL'yi parçalı, yeniden denemeli, YARIDA KALIRSA
//      DEVAM EDEN indirici. yt-dlp'nin kendi indirme katmanının yerine geçer.
//
// ⛔ NEDEN "TAMAMEN KENDİ İNDİRİCİMİZ" DEĞİL: URL çözümü imza (`s`), throttle
// (`n`) ve PO Token üretimi için YouTube'un player JavaScript'ini ÇALIŞTIRMAYI
// gerektiriyor. Bunu yeniden yazmak bir JS motoru gömmek + YouTube her
// değiştiğinde kırılmak demek — yt-dlp'nin tek varlık sebebi bu. Ölçüm de
// bunu doğruladı: kendi çözümüm 1 MB'da duvara çarpıyor. Bu yüzden yt-dlp
// YEDEK olarak duruyor ve yalnız URL çözücü rolüne indirgendi.
// ═══════════════════════════════════════════════════════════════════════════

use anyhow::{anyhow, Result};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[path = "dl_paths.rs"]
pub mod paths;

/// Parça boyutu. 1 MB ölçümde her istemcide kabul gördü; daha büyük istekler
/// (tam dosya) kısıtlı URL'lerde doğrudan 403 alıyor.
const CHUNK: u64 = 1024 * 1024;
/// Parça başına deneme sayısı (geçici 403/429/kopma için).
const CHUNK_TRIES: usize = 3;
/// Bu boyuta kadar TEK istekte indirilir (ölçüm: parçalamanın faydası yok).
const SINGLE_SHOT_MAX: u64 = 24 * 1024 * 1024;
/// Parçalı moda düşüldüğünde eşzamanlı istek sayısı.
const PARALLEL: usize = 4;

#[derive(Clone)]
pub struct AudioSource {
    pub url: String,
    pub user_agent: String,
    pub content_length: u64,
    /// Hangi yol üretti (log/teşhis).
    pub via: String,
}

/// URL'nin kimliğini kabaca temsil eden son parça (mühür için; tam URL uzun).
fn tail(url: &str) -> String {
    let n = url.len();
    url[n.saturating_sub(48)..].to_string()
}

/// İndirme için paylaşılan istemci: sağlık testi, indirme ve akış aynı bağlantıyı
/// yeniden kullanır (her biri ayrı istemci kurunca TLS el sıkışması tekrarlanıyordu).
fn http() -> Result<&'static reqwest::blocking::Client> {
    static C: std::sync::OnceLock<reqwest::blocking::Client> = std::sync::OnceLock::new();
    if let Some(c) = C.get() {
        return Ok(c);
    }
    let c = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .connect_timeout(std::time::Duration::from_secs(15))
        .build()?;
    Ok(C.get_or_init(|| c))
}

struct Profile {
    name: &'static str,
    client_name: &'static str,
    client_version: &'static str,
    client_id: &'static str,
    user_agent: &'static str,
    extra: Option<(&'static str, &'static str)>, // (alan, değer) — cihaz bilgisi
}

// Ölçümde player yanıtı VEREN istemciler. Diğerleri (WEB_EMBEDDED, MWEB,
// TVHTML5) doğrudan çağrıda "video unavailable" döndürüyor; onlar yalnız
// yt-dlp üzerinden çalışıyor.
const PROFILES: [Profile; 2] = [
    Profile {
        name: "ios",
        client_name: "IOS",
        client_version: "20.10.4",
        client_id: "5",
        user_agent: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)",
        extra: Some(("deviceModel", "iPhone16,2")),
    },
    Profile {
        name: "android",
        client_name: "ANDROID",
        client_version: "20.10.38",
        client_id: "3",
        user_agent: "com.google.android.youtube/20.10.38 (Linux; U; Android 12; GB) gzip",
        extra: None,
    },
];

pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Arama için paylaşılan istemci: bağlantı (TCP+TLS ≈ 0.12 sn) sonraki aramalarda
/// yeniden kullanılır. Kısa zaman aşımı — yavaşsa yt-dlp yoluna düşmek daha iyi.
fn search_http() -> Result<&'static reqwest::blocking::Client> {
    static C: std::sync::OnceLock<reqwest::blocking::Client> = std::sync::OnceLock::new();
    if let Some(c) = C.get() {
        return Ok(c);
    }
    let c = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .connect_timeout(std::time::Duration::from_secs(6))
        .gzip(true)
        .build()?;
    Ok(C.get_or_init(|| c))
}

/// InnerTube WEB istemcisinin sabit yedek sürümü (dinamik okuma başarısızsa).
const WEB_VERSION_FALLBACK: &str = "2.20250101.00.00";
const WEB_VERSION_TTL_SECS: u64 = 24 * 3600;
/// Başarısız okumadan sonra yeniden deneme aralığı (her aramada 3 sn bekletmesin).
const WEB_VERSION_RETRY_SECS: u64 = 10 * 60;
/// Aramayı bu süreden fazla bu iş için bekletme.
const WEB_VERSION_TIMEOUT_SECS: u64 = 3;

/// (sürüm, okunduğu an) — bellekte; dl_state.json'a da yazılır.
static WEB_VERSION: std::sync::Mutex<Option<(String, u64)>> = std::sync::Mutex::new(None);
static WEB_VERSION_LAST_TRY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// youtube.com ana sayfasından güncel WEB istemci sürümünü okur.
fn fetch_web_client_version() -> Result<String> {
    const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
        (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
    let html = search_http()?
        .get("https://www.youtube.com/")
        .header("User-Agent", UA)
        .header("Accept-Language", "en-US,en;q=0.9")
        .timeout(std::time::Duration::from_secs(WEB_VERSION_TIMEOUT_SECS))
        .send()?
        .text()?;
    parse_web_client_version(&html).ok_or_else(|| anyhow!("clientVersion bulunamadı"))
}

fn parse_web_client_version(html: &str) -> Option<String> {
    for key in ["\"INNERTUBE_CLIENT_VERSION\":\"", "\"clientVersion\":\""] {
        if let Some(i) = html.find(key) {
            let rest = &html[i + key.len()..];
            let v: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            if v.starts_with("2.") && v.len() >= 8 {
                return Some(v);
            }
        }
    }
    None
}

fn refresh_web_version() {
    let now = now_secs();
    WEB_VERSION_LAST_TRY.store(now, std::sync::atomic::Ordering::Relaxed);
    match fetch_web_client_version() {
        Ok(v) => {
            log::info!("InnerTube WEB sürümü güncellendi: {v}");
            if let Ok(mut g) = WEB_VERSION.lock() {
                *g = Some((v, now));
            }
            mark_dirty();
        }
        Err(e) => log::warn!("InnerTube WEB sürümü okunamadı ({e}) — önceki/sabit sürüm"),
    }
}

/// ⭐ Güncel InnerTube WEB sürümü (v1.9.9). Sabit "2.20250101…" 22 ay eskiydi;
/// YouTube eskisini reddederse arama sessizce yt-dlp'ye (~2× yavaş) düşüyordu.
/// 24 sa önbellekte; bayat bir değer varsa ONU kullanır ve arka planda tazeler
/// (arama beklemez). Hiç değer yoksa en fazla 3 sn bekler, sonra sabite düşer.
fn web_client_version() -> String {
    let now = now_secs();
    let cur = WEB_VERSION.lock().ok().and_then(|g| g.clone());
    if let Some((v, at)) = &cur {
        if now.saturating_sub(*at) < WEB_VERSION_TTL_SECS {
            return v.clone();
        }
    }
    let last = WEB_VERSION_LAST_TRY.load(std::sync::atomic::Ordering::Relaxed);
    let may_try = now.saturating_sub(last) >= WEB_VERSION_RETRY_SECS;
    match cur {
        Some((v, _)) => {
            if may_try {
                WEB_VERSION_LAST_TRY.store(now, std::sync::atomic::Ordering::Relaxed);
                std::thread::spawn(refresh_web_version);
            }
            v
        }
        None => {
            if may_try {
                refresh_web_version();
            }
            WEB_VERSION
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|(v, _)| v.clone()))
                .unwrap_or_else(|| WEB_VERSION_FALLBACK.to_string())
        }
    }
}

/// ⭐ HIZLI ARAMA: InnerTube `search` (WEB istemcisi), yt-dlp süreci YOK.
/// Çerezsiz (arama kuralı). Ham JSON döner; ayrıştırma `ytdlp::innertube_results`.
pub fn search_innertube(query: &str) -> Result<serde_json::Value> {
    const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
        (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
    let body = serde_json::json!({
        "context": { "client": {
            "clientName": "WEB", "clientVersion": web_client_version(), "hl": "en", "gl": "US",
        }},
        "query": query,
    });
    let resp = search_http()?
        .post("https://www.youtube.com/youtubei/v1/search?prettyPrint=false")
        .header("User-Agent", UA)
        .json(&body)
        .send()?;
    if !resp.status().is_success() {
        return Err(anyhow!("HTTP {}", resp.status()));
    }
    Ok(resp.json()?)
}

/// Bir ses biçiminin seçimde bakılan alanları.
struct AudioFormat {
    bitrate: u64,
    channels: u64,
    len: u64,
    url: String,
}

/// En uygun biçim: önce iki kanallı (5.1'lik 258, sesin 3 katı veri ve
/// kulaklıkta kazancı yok), sonra bit hızı. Yalnız çok kanallı varsa o kalır.
fn pick_audio(formats: Vec<AudioFormat>, prefer_low: bool) -> Option<AudioFormat> {
    formats.into_iter().min_by_key(|f| {
        let rate = if prefer_low { f.bitrate } else { u64::MAX - f.bitrate };
        (f.channels > 2, rate)
    })
}

/// InnerTube player API'siyle ses URL'si çözmeyi dener (yt-dlp çalıştırmadan).
///
/// `prefer_low`: kullanıcı "düşük kalite" seçtiyse en düşük bit hızlı m4a.
/// ⚠️ Bu yol PO Token yokken çoğu ağda yalnız ilk ~1 MB'ı veriyor; tutup
/// tutmadığı `paths::INNERTUBE` hanesinde izlenir ve düşünce süreli atlanır.
pub fn resolve_innertube(video_id: &str, prefer_low: bool) -> Result<AudioSource> {
    let c = http()?;
    let mut last = String::from("bilinmeyen hata");

    for p in PROFILES.iter() {
        let mut client = serde_json::json!({
            "clientName": p.client_name,
            "clientVersion": p.client_version,
            "hl": "en",
            "gl": "US",
            "userAgent": p.user_agent,
        });
        if let Some((k, v)) = p.extra {
            client[k] = serde_json::Value::String(v.to_string());
        }
        let body = serde_json::json!({
            "context": { "client": client },
            "videoId": video_id,
            "contentCheckOk": true,
            "racyCheckOk": true,
        });

        let resp = c
            .post("https://www.youtube.com/youtubei/v1/player")
            .header("Content-Type", "application/json")
            .header("User-Agent", p.user_agent)
            .header("X-Youtube-Client-Name", p.client_id)
            .header("X-Youtube-Client-Version", p.client_version)
            .json(&body)
            .send();

        let v: serde_json::Value = match resp.and_then(|r| r.json()) {
            Ok(v) => v,
            Err(e) => {
                last = format!("{}: {e}", p.name);
                continue;
            }
        };

        let status = v["playabilityStatus"]["status"].as_str().unwrap_or("");
        if status != "OK" {
            let reason = v["playabilityStatus"]["reason"].as_str().unwrap_or("");
            last = format!("{}: {status} {reason}", p.name);
            continue;
        }

        // Yalnız audio/mp4 (AAC) — rodio/symphonia opus çözemiyor.
        let empty = vec![];
        let fmts = v["streamingData"]["adaptiveFormats"]
            .as_array()
            .unwrap_or(&empty);
        let mut usable = Vec::new();
        for f in fmts {
            let mime = f["mimeType"].as_str().unwrap_or("");
            if !mime.starts_with("audio/mp4") {
                continue;
            }
            let Some(url) = f["url"].as_str() else { continue }; // şifreli → atla
            let len = f["contentLength"]
                .as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            if len == 0 {
                continue;
            }
            usable.push(AudioFormat {
                bitrate: f["bitrate"].as_u64().unwrap_or(0),
                channels: f["audioChannels"].as_u64().unwrap_or(2),
                len,
                url: url.to_string(),
            });
        }

        if let Some(best) = pick_audio(usable, prefer_low) {
            log::debug!(
                "yerel çözüm başarılı {video_id} ({}, {} kbps)",
                p.name,
                best.bitrate / 1000
            );
            return Ok(AudioSource {
                url: best.url,
                user_agent: p.user_agent.to_string(),
                content_length: best.len,
                via: format!("innertube:{}", p.name),
            });
        }
        last = format!("{}: uygun m4a yok", p.name);
    }
    Err(anyhow!("yerel çözüm başarısız ({last})"))
}


// ═══ KALICI DURUM (disk) ═════════════════════════════════════════════════
// ⭐ NEDEN: aşağıdaki URL önbelleği ve "hangi yol işe yarıyor" bilgisi yalnız
// BELLEKTEYDİ → uygulama her kapanışta unutuluyordu. Ölçüm: bir şarkının hazır
// olma süresinin ~%70'i URL çözümü (2.45 sn). Açılışta kuyruktaki 9 şarkının
// adresi yeniden çözülüyor, üstelik bu makinede hiç çalışmayan katmanlar
// yeniden deneniyordu. Adresler `expire` damgasına kadar (genelde ~6 saat)
// geçerli; diske yazılınca açılış sonrası ilk şarkı ANINDA iniyor.
//
// ⚠️ Bu dosya yalnız HIZ içindir: bozuk/eksik olması hiçbir şeyi kırmaz,
// en kötü ihtimalle her şey eskisi gibi yeniden çözülür.
#[derive(serde::Serialize, serde::Deserialize)]
struct PersistUrl {
    u: String,
    ua: String,
    len: u64,
    exp: u64,
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct DlState {
    #[serde(default)]
    urls: std::collections::HashMap<String, PersistUrl>,
    /// Yol sağlığı (dl_paths.rs). Eski dosyada yok → boş tablo.
    #[serde(default)]
    paths: std::collections::HashMap<String, paths::PathStat>,
    /// v1.9.10 ve öncesinin InnerTube askısı; yalnız OKUNUR (bkz. saved_paths).
    /// Eski dosyadaki `last_good_strategy` ise bilerek yok sayılır: hangi yolun
    /// neden öne geçtiğini söylemiyordu ve görüntülü yolu (mweb) kalıcılaştırmıştı.
    #[serde(default, skip_serializing)]
    native_skip_until: u64,
    #[serde(default)]
    web_version: Option<String>,
    #[serde(default)]
    web_version_at: u64,
}

impl DlState {
    /// Kayıtlı yol tablosu; eski biçimdeki InnerTube askısını da taşır.
    fn saved_paths(&self) -> std::collections::HashMap<String, paths::PathStat> {
        let mut t = self.paths.clone();
        if self.native_skip_until > 0 {
            t.entry(paths::INNERTUBE.to_string())
                .or_insert_with(|| paths::PathStat {
                    streak: 3,
                    until: self.native_skip_until,
                    ..Default::default()
                });
        }
        t
    }
}

static STATE_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
static STATE_DIRTY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn state_path() -> Option<std::path::PathBuf> {
    STATE_DIR.get().map(|d| d.join("dl_state.json"))
}

fn mark_dirty() {
    STATE_DIRTY.store(true, std::sync::atomic::Ordering::Relaxed);
}

/// Uygulama açılışında bir kez çağrılır: durumu yükler ve arka planda
/// periyodik kaydeden thread'i başlatır.
pub fn set_state_dir(dir: std::path::PathBuf) {
    if STATE_DIR.set(dir).is_err() {
        return; // zaten kurulmuş
    }
    load_state();
    std::thread::spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_secs(5));
        if STATE_DIRTY.swap(false, std::sync::atomic::Ordering::Relaxed) {
            save_state();
        }
    });
}

fn load_state() {
    let Some(p) = state_path() else { return };
    let Ok(raw) = std::fs::read(&p) else { return };
    let Ok(st) = serde_json::from_slice::<DlState>(&raw) else {
        log::warn!("indirme durumu okunamadı (bozuk) — sıfırdan başlanıyor");
        return;
    };
    let now = now_secs();
    let mut live = 0usize;
    paths::restore(st.saved_paths());
    if let Ok(mut m) = url_cache().lock() {
        for (id, v) in st.urls {
            if v.exp > now + 30 {
                live += 1;
                m.insert(
                    id,
                    CachedUrl {
                        url: v.u,
                        user_agent: v.ua,
                        content_length: v.len,
                        expires_at: v.exp,
                    },
                );
            }
        }
    }
    if let Some(v) = st.web_version {
        if let Ok(mut g) = WEB_VERSION.lock() {
            *g = Some((v, st.web_version_at));
        }
    }
    log::info!("indirme durumu yüklendi: {live} geçerli adres");
}

fn save_state() {
    let Some(p) = state_path() else { return };
    let now = now_secs();
    let mut urls = std::collections::HashMap::new();
    if let Ok(m) = url_cache().lock() {
        for (id, v) in m.iter() {
            if v.expires_at > now {
                urls.insert(
                    id.clone(),
                    PersistUrl {
                        u: v.url.clone(),
                        ua: v.user_agent.clone(),
                        len: v.content_length,
                        exp: v.expires_at,
                    },
                );
            }
        }
    }
    let wv = WEB_VERSION.lock().ok().and_then(|g| g.clone());
    let st = DlState {
        urls,
        paths: paths::snapshot(),
        native_skip_until: 0,
        web_version: wv.as_ref().map(|(v, _)| v.clone()),
        web_version_at: wv.as_ref().map(|(_, t)| *t).unwrap_or(0),
    };
    if let Ok(json) = serde_json::to_vec(&st) {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        // Önce geçici dosya: yarım yazılmış JSON bir dahaki açılışta okunamaz.
        let tmp = p.with_extension("json.tmp");
        if std::fs::write(&tmp, &json).is_ok() {
            let _ = replace_file(&tmp, &p);
        }
    }
}

// ═══ URL ÖNBELLEĞİ ═══════════════════════════════════════════════════════
// ⭐ ÖLÇÜM (2026-08-19): bir şarkının hazır olma süresi ~3.3 sn ve bunun
// 2.45 sn'si URL ÇÖZÜMÜ (yt-dlp süreci + çıkarım). İndirmenin kendisi 0.8 sn.
// Yani hızlanmanın asıl kaldıracı indirme değil, URL'yi ÖNCEDEN çözmek.
// Çözülen URL'ler `expire` damgası taşır (genelde ~6 saat); o süre boyunca
// yeniden çözmeye gerek yok — kullanıcı ileri atladığında şarkı anında iner.
struct CachedUrl {
    url: String,
    user_agent: String,
    content_length: u64,
    expires_at: u64,
}

fn url_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, CachedUrl>> {
    static C: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, CachedUrl>>,
    > = std::sync::OnceLock::new();
    C.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// URL'deki `expire=<unix>` damgasını oku (yoksa 2 saat varsay).
fn expiry_of(url: &str) -> u64 {
    for part in url.split(['?', '&']) {
        if let Some(v) = part.strip_prefix("expire=") {
            if let Ok(t) = v.parse::<u64>() {
                // 60 sn emniyet payı: tam sınırda çözülen URL indirme
                // ortasında geçersizleşmesin.
                return t.saturating_sub(60);
            }
        }
    }
    now_secs() + 2 * 3600
}

pub fn cache_url(video_id: &str, url: &str, user_agent: &str, content_length: u64) {
    if content_length == 0 {
        return;
    }
    if let Ok(mut m) = url_cache().lock() {
        m.insert(
            video_id.to_string(),
            CachedUrl {
                url: url.to_string(),
                user_agent: user_agent.to_string(),
                content_length,
                expires_at: expiry_of(url),
            },
        );
        // Sınırsız büyümesin: süresi geçenleri at.
        let now = now_secs();
        m.retain(|_, v| v.expires_at > now);
    }
    mark_dirty();
}

/// Önbellekte geçerli bir URL var mı?
pub fn cached_source(video_id: &str) -> Option<AudioSource> {
    let m = url_cache().lock().ok()?;
    let c = m.get(video_id)?;
    if c.expires_at <= now_secs() {
        return None;
    }
    Some(AudioSource {
        url: c.url.clone(),
        user_agent: c.user_agent.clone(),
        content_length: c.content_length,
        via: "önbellek".into(),
    })
}

/// Önbellekteki adresi ÜNUT (sağlık testinden kalınca / indirme kopunca).
///
/// ⚠️ Neden gerekli: adresler `expire` damgasına göre ~6 saat geçerli sayılıyor
/// ama YouTube tarafında daha erken ölebiliyorlar. Silinmezse aynı ölü adres
/// her denemede yeniden kullanılıp katmanları boşuna tüketiyor (ölçüldü: bir
/// şarkı 15.6 sn'de hazır oldu).
pub fn forget_url(video_id: &str) {
    if let Ok(mut m) = url_cache().lock() {
        m.remove(video_id);
    }
    mark_dirty();
}

// ═══ İNDİRME SAĞLIĞI ═════════════════════════════════════════════════════
// ⭐ AKILLI TAMPON: kaç şarkı önden indirileceği SABİT olmamalı. Hızlı ve
// sorunsuz bir bağlantıda 5 şarkıyı önden indirmek boşuna disk+veri; yavaş
// ya da kopan bir bağlantıda 5 bile az. Son indirmelerin hızını ve başarı
// oranını ölçüp tampon önerisini buradan veriyoruz.
struct DlSample {
    bytes: u64,
    secs: f32,
    ok: bool,
}

fn dl_stats() -> &'static std::sync::Mutex<Vec<DlSample>> {
    static S: std::sync::OnceLock<std::sync::Mutex<Vec<DlSample>>> =
        std::sync::OnceLock::new();
    S.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

/// İndirme hızını/başarısını tampon hesabına yazar.
fn note_download(bytes: u64, secs: f32, ok: bool) {
    if let Ok(mut v) = dl_stats().lock() {
        v.push(DlSample { bytes, secs, ok });
        // Yalnız son 20 indirme sayılır: ağ koşulu değişince eski ölçüm
        // yanıltmasın (otelde/mobil hotspotta bağlanınca hemen uyum sağlasın).
        let len = v.len();
        if len > 20 {
            v.drain(0..len - 20);
        }
    }
}

/// Başarısız indirmeyi yaz. 403 BAĞLANTI sorunu değildir (adres reddedildi):
/// sayılsaydı tek ölü adres, sağlam bağlantıda akışlı çalmayı kapatırdı.
fn note_failed_download(bytes: u64, secs: f32, error: &anyhow::Error) {
    if !error.to_string().contains("HTTP 403") {
        note_download(bytes, secs, false);
    }
}

/// Bağlantı indirirken çalmaya uygun mu? İndirme çalmadan HIZLI olmalı; yoksa
/// okuyucu yazıcıya yetişir ve CIZIRTI duyulur. Tek kopma karar için az.
pub fn link_allows_streaming() -> bool {
    dl_stats().lock().map(|v| steady(&v)).unwrap_or(true)
}

fn steady(samples: &[DlSample]) -> bool {
    let fails = samples.iter().filter(|s| !s.ok).count();
    let speeds: Vec<f32> = samples
        .iter()
        .filter(|s| s.ok && s.secs > 0.01)
        .map(|s| s.bytes as f32 / s.secs / 1_048_576.0)
        .collect();
    let dropping = fails >= 2 && fails * 4 > samples.len();
    let slow = !speeds.is_empty()
        && speeds.iter().sum::<f32>() / (speeds.len() as f32) < MIN_STREAM_MBPS;
    !dropping && !slow
}

/// 128k'lik sesin ~30 katı. Ön tampon şartı (START_TIMEOUT) hızı ayrıca ölçer.
const MIN_STREAM_MBPS: f32 = 0.5;

/// (MB/sn, başarısızlık oranı, önerilen tampon şarkı sayısı)
pub fn health() -> (f32, f32, u32) {
    let Ok(v) = dl_stats().lock() else {
        return (0.0, 0.0, 5);
    };
    if v.is_empty() {
        return (0.0, 0.0, 5);
    }
    let fails = v.iter().filter(|s| !s.ok).count() as f32 / v.len() as f32;
    let oks: Vec<&DlSample> = v.iter().filter(|s| s.ok && s.secs > 0.01).collect();
    let mbps = if oks.is_empty() {
        0.0
    } else {
        oks.iter()
            .map(|s| s.bytes as f32 / s.secs / 1_048_576.0)
            .sum::<f32>()
            / oks.len() as f32
    };

    // Tampon kararı: sorun varsa BÜYÜT (müzik durmasın), her şey yolundaysa
    // KÜÇÜLT (boşuna veri/disk harcama).
    let buffer = if fails > 0.3 || (mbps > 0.0 && mbps < 0.7) {
        8
    } else if fails > 0.1 || (mbps > 0.0 && mbps < 2.0) {
        6
    } else if mbps > 4.0 {
        3
    } else {
        5
    };
    (mbps, fails, buffer)
}



/// ⚠️ WINDOWS: `std::fs::rename` hedef dosya VARSA hata verir (Unix'te üzerine
/// yazar). Yarım kalmış bir indirmeden sonra hedef zaten duruyorsa indirme
/// sessizce başarısız oluyordu — platformlar arası fark, macOS'ta hiç
/// görünmeyen bir Windows hatası.
fn replace_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if to.exists() {
        let _ = std::fs::remove_file(to);
    }
    std::fs::rename(from, to)
}

/// Dosyanın KESİN boyutu: adresteki `clen`, yoksa bir baytlık istekle sunucudan.
/// yt-dlp'nin `filesize_approx` değeri tahmindir; parçalı indirme onunla ya eksik
/// kalır ya da dosyanın sonunu aşan bir aralık ister.
pub fn exact_length(url: &str, user_agent: &str) -> Option<u64> {
    let from_url = url
        .split(['?', '&'])
        .find_map(|p| p.strip_prefix("clen=")?.parse::<u64>().ok());
    if from_url.is_some() {
        return from_url;
    }
    let r = http()
        .ok()?
        .get(url)
        .header("User-Agent", user_agent)
        .header("Range", "bytes=0-0")
        .send()
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let range = r.headers().get("Content-Range")?.to_str().ok()?;
    range.rsplit('/').next()?.parse().ok()
}

/// ⭐ ADRES SAĞLIK TESTİ — indirmeye başlamadan önce URL gerçekten tam mı?
///
/// ÖLÇÜM (2026-08-21): kısıtlı bir adreste (PO Token'sız InnerTube) dosyanın
/// SON 1 KB'ını istemek 403 döndürüyor (0.16 sn); kısıtsız adreste (yt-dlp)
/// aynı istek 206 (0.07 sn). Yani "bu adres sonuna kadar iner mi?" sorusu
/// bir kilobayt ile ve göz açıp kapayana kadar cevaplanıyor.
///
/// Bu test olmadan kısıtlı adres her şarkıda 1 MB indirip 403 alıyor, yani
/// boşa veri + ~1 sn. Şimdi o israf tamamen kalkıyor.
pub fn probe_url(src: &AudioSource) -> bool {
    if src.content_length < 2048 {
        return true; // çok küçük dosyada test anlamsız
    }
    let Ok(c) = http() else { return true };
    let from = src.content_length - 1024;
    let to = src.content_length - 1;
    let end_status = match c
        .get(&src.url)
        .header("User-Agent", &src.user_agent)
        .header("Range", format!("bytes={from}-{to}"))
        .send()
    {
        Ok(r) => {
            if r.status().is_success() {
                return true;
            }
            r.status().as_u16()
        }
        // Ağ hatasında adresi suçlama: indirme yolu kendi retry'ını yapsın.
        Err(_) => return true,
    };

    // ⚠️ SON PARÇA REDDEDİLDİ. Bu, InnerTube adresleri için "kısıtlı" demek
    // (PO Token yok → ilk ~1 MB iner, gerisi 403). AMA yt-dlp'nin çözdüğü
    // adreslerde durum farklı olabilir: bazı ağlarda/istemcilerde YouTube
    // dosyanın SONUNA yapılan atlamalı isteği reddederken sıralı indirmeye
    // izin veriyor (ölçüm: Windows'ta teşhis panelinde "adres kısıtlı" çıkan
    // makinede baştan indirme çalışıyordu). Böyle bir adresi tümden ELEMEK,
    // gerçekten işe yarayan tek katmanı kaybettiriyordu.
    if src.via.starts_with("innertube") {
        log::info!("adres kısıtlı (sağlık testi, HTTP {end_status}): {}", src.via);
        return false;
    }
    let range_ok = |range: String| {
        c.get(&src.url)
            .header("User-Agent", &src.user_agent)
            .header("Range", range)
            .send()
            .map(|r| r.status().is_success())
            .unwrap_or(true)
    };
    // ⭐ İKİNCİ PARÇANIN SONU (v1.9.3): "baştan iniyor" demek YETMİYORDU.
    // Kısıtlı adres de ilk ~1 MB'ı veriyor. ÖLÇÜLDÜ (Mac, gerçek adresler):
    // `0-1048575` 206, `1048576-1049599` 206, `1060000-1061023` 206 ama
    // `1100000-…` ve `2096128-2097151` 403 — duvar bir BAYT KONUMU (~1.05 MB).
    // Böyle kabul edilen adresler sıralı indirmede `@ 1048576`'da 403 alıp
    // çöküyordu: şarkı başına ~1 MB ve 5-11 sn kayıp. Sıralı indirmenin
    // İKİNCİ parça isteğinin son KB'ını şimdiden deniyoruz; Windows'taki
    // "atlamayı reddeden ama sıralı veren" adreste bu istek gerçek indirmede
    // de başarılıydı, o katman korunur.
    let second_end = 2 * CHUNK - 1;
    let head_ok = range_ok("bytes=0-1023".to_string())
        && (src.content_length <= 2 * CHUNK
            || range_ok(format!("bytes={}-{second_end}", second_end - 1023)));
    if head_ok {
        log::warn!(
            "adres son parçayı vermiyor (HTTP {end_status}) ama baştan iniyor —              sıralı indirmeye devam: {}",
            src.via
        );
    } else {
        log::info!("adres kısıtlı (sağlık testi, HTTP {end_status}): {}", src.via);
    }
    head_ok
}

/// URL'yi PARÇALI indirir: her parça ayrı `Range` isteği, parça başına
/// yeniden deneme, yarıda kalan dosyadan DEVAM.
///
/// ⚠️ Neden parçalı: ölçümde tam dosyayı tek istekte çekmek kısıtlı URL'lerde
/// doğrudan 403 veriyor; 1 MB'lık istekler kabul ediliyor. Ayrıca parçalı
/// yapı, kopan bağlantıda baştan başlamayı önler (kullanıcının şikâyeti
/// "şarkı ortasında duruyor" idi).
///
/// Dönüş: indirilen bayt sayısı.
pub fn download_ranged(src: &AudioSource, dest: &Path) -> Result<u64> {
    let t_dl = std::time::Instant::now();
    let c = http()?;
    let part = dest.with_extension("part");
    let meta = dest.with_extension("part.meta");

    // ⚠️ DEVAM YALNIZ AYNI KAYNAKTA GEÇERLİ. Katman 1 (InnerTube) 1 MB indirip
    // 403 alıyor ve yarım `.part` bırakıyor; katman 2 BAŞKA bir URL'den
    // (farklı format, farklı bayt dizisi) devam ederse dosya sessizce BOZULUR
    // — çalarken "invalid data" ya da yarısı bozuk ses demektir.
    // Bu yüzden kaynağı `.part.meta` ile mühürlüyoruz.
    let stamp = format!("{}|{}", src.content_length, tail(&src.url));
    let same_source = std::fs::read_to_string(&meta)
        .map(|m| m.trim() == stamp)
        .unwrap_or(false);
    if !same_source {
        let _ = std::fs::remove_file(&part);
    }
    let _ = std::fs::write(&meta, &stamp);

    let mut have = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if have > src.content_length {
        let _ = std::fs::remove_file(&part);
        have = 0;
    }

    // ⭐ HIZLI YOL: TEK İSTEKTE TAM DOSYA.
    // Ölçüm (3.17 MB şarkı): tek istek 0.79 sn · 1 MB sıralı 1.08 sn ·
    // 1 MB paralel×4 0.79 sn. Yani kısıtsız bir URL'de parçalamanın hiçbir
    // faydası yok — üstelik istek sayısı 4 kat artıyor. Parçalama yalnız
    // KISITLI URL'ler (katman 1) ve kopan bağlantılar için gerekli.
    if have == 0 && src.content_length <= SINGLE_SHOT_MAX {
        if let Ok(resp) = c
            .get(&src.url)
            .header("User-Agent", &src.user_agent)
            .header("Range", format!("bytes=0-{}", src.content_length - 1))
            .send()
        {
            if resp.status().is_success() {
                if let Ok(bytes) = resp.bytes() {
                    if bytes.len() as u64 == src.content_length {
                        std::fs::write(&part, &bytes)?;
                        replace_file(&part, dest)?;
                        let _ = std::fs::remove_file(&meta);
                        note_download(src.content_length, t_dl.elapsed().as_secs_f32(), true);
                        return Ok(src.content_length);
                    }
                }
            }
        }
        // Başarısız → aşağıdaki parçalı yola düş (dosya hâlâ boş).
    }

    // ⭐ PARÇALI + PARALEL YOL.
    // Kullanıcının isteği: "şarkıyı birkaç yerinden aynı anda indir".
    // Ölçümde büyük kazanç YOK (0.29 sn) ama zarar da yok (4 eşzamanlı istekte
    // 0 hata) ve YAVAŞ bağlantıda/uzun parçalarda fark açılır. Bu yüzden
    // parçalı yola düşüldüğünde paralel çalışıyoruz.
    // ⚠️ yt-dlp'nin `-N` seçeneği geçmişte 403/416 üretmişti (bkz. CLAUDE.md);
    // fark şu: orada parça sayısı sabit ve agresifti, burada eşzamanlılık 4 ile
    // sınırlı ve her parça kendi içinde yeniden deneniyor.
    // truncate(false): devam eden indirmede önceki baytlar KORUNUR.
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&part)?;
    f.seek(SeekFrom::Start(have))?;

    while have < src.content_length {
        // Bu turda indirilecek parçalar (en fazla PARALLEL adet).
        let mut ranges: Vec<(u64, u64)> = Vec::new();
        let mut cursor = have;
        while cursor < src.content_length && ranges.len() < PARALLEL {
            let end = (cursor + CHUNK - 1).min(src.content_length - 1);
            ranges.push((cursor, end));
            cursor = end + 1;
        }

        // Parçaları eşzamanlı çek; SIRAYLA yaz (dosya bütünlüğü için).
        let results: Vec<Result<Vec<u8>>> = std::thread::scope(|scope| {
            let handles: Vec<_> = ranges
                .iter()
                .map(|&(a, b)| {
                    let cl = c;
                    let src_ref = &src;
                    scope.spawn(move || fetch_chunk(cl, src_ref, a, b))
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_else(|_| Err(anyhow!("parça thread'i çöktü"))))
                .collect()
        });

        for r in results {
            match r {
                Ok(bytes) if !bytes.is_empty() => {
                    f.write_all(&bytes)?;
                    have += bytes.len() as u64;
                }
                Ok(_) => {
                    drop(f);
                    note_download(have, t_dl.elapsed().as_secs_f32(), false);
                    return Err(anyhow!("boş parça @ {have}"));
                }
                Err(e) => {
                    drop(f);
                    note_failed_download(have, t_dl.elapsed().as_secs_f32(), &e);
                    // Yarım dosya BIRAKILIR: aynı kaynakla sonraki deneme
                    // kaldığı yerden sürer (mühür bunu güvenli kılıyor).
                    return Err(anyhow!("{e} @ {have}"));
                }
            }
        }
    }

    f.flush()?;
    drop(f);
    replace_file(&part, dest)?;
    let _ = std::fs::remove_file(&meta);
    note_download(have, t_dl.elapsed().as_secs_f32(), true);
    Ok(have)
}

/// Tek parçayı indirir; geçici hatalarda yeniden dener.
/// 403 = URL kısıtlı (PO Token yok) → yeniden denemek anlamsız, hemen döner ki
/// üst katman başka bir yola geçebilsin.
fn fetch_chunk(
    c: &reqwest::blocking::Client,
    src: &AudioSource,
    a: u64,
    b: u64,
) -> Result<Vec<u8>> {
    let mut err = String::from("bilinmeyen");
    for attempt in 0..CHUNK_TRIES {
        match c
            .get(&src.url)
            .header("User-Agent", &src.user_agent)
            .header("Range", format!("bytes={a}-{b}"))
            .send()
        {
            Ok(resp) if resp.status().is_success() => {
                let bytes = resp.bytes()?;
                if !bytes.is_empty() {
                    return Ok(bytes.to_vec());
                }
                err = "boş yanıt".into();
            }
            Ok(resp) => {
                let code = resp.status().as_u16();
                err = format!("HTTP {code}");
                if code == 403 {
                    return Err(anyhow!("parça indirilemedi ({err})"));
                }
            }
            // Adres imza ve IP taşıyor: günlüğe yazılmasın.
            Err(e) => err = e.without_url().to_string(),
        }
        if attempt + 1 < CHUNK_TRIES {
            std::thread::sleep(std::time::Duration::from_millis(400 * (attempt as u64 + 1)));
        }
    }
    Err(anyhow!("parça indirilemedi ({err})"))
}


// ═══════════════════════════════════════════════════════════════════════════
// İNDİRİRKEN ÇALMA (progressive playback)
//
// AMAÇ: şarkının TAMAMI inmeden çalmaya başlamak. Ölçüm: adres önbellekteyken
// bir şarkı ~1.1 sn'de hazır oluyor (0.79 indirme + remux); bu yol ilk sesi
// ~0.3 sn'ye indirir.
//
// NASIL: indirilen baytlar ffmpeg'e BORUDAN (pipe) verilir, ffmpeg ADTS
// çıktısını dosyaya yazar, ses motoru o dosyayı BÜYÜRKEN okur (GrowingFile).
// Üç parça da bağımsız çalışır; herhangi biri patlarsa çağıran taraf normal
// (indir → dönüştür → çal) yoluna düşer.
//
// ⚠️ Neden ADTS: rodio/symphonia MP4/m4a konteynerini çözerken PANİKLİYOR
// (bkz. CLAUDE.md #1); ADTS ise ham akış formatı, yarım dosya bile çalınır.
// ⚠️ Neden `.stream.aac`: yarıda kalan dosya NİHAİ `<id>.aac` adına yazılsaydı
// önbellekte bozuk dosya kalır ve bir daha asla yeniden indirilmezdi.
// Tamamlanınca nihai ada KOPYALANIR (taşıma değil: dosya hâlâ ses motoru
// tarafından açık, Windows'ta taşıma başarısız olurdu).
// ═══════════════════════════════════════════════════════════════════════════

/// Çalmaya başlamadan önce beklenen en az çıktı (~28 sn @128k).
// ⭐ ÖN TAMPON. Eskiden 96 KB idi ≈ 128k'lik seste yalnız **6 saniye**.
// İndirme 6 saniyeden uzun takılırsa (Windows'ta 403 retry'ları yüzünden sık)
// okuyucu yazıcıya YETİŞİYOR; `GrowingFile::read` veri gelene kadar bekliyor ve
// bu bekleme SES CALLBACK'İNİN İÇİNDE oluyor → cızırtı/kesilme. Kullanıcının
// "ses kalitesi bok gibi" dediği tablonun teknik karşılığı bu.
// 448 KB ≈ 28 saniyelik yastık; hızlı bağlantıda maliyeti ~0.15 sn.
const MIN_START_BYTES: u64 = 448 * 1024;
/// Bu süre içinde ön tampon dolmazsa akışla başlanmaz, tam dosya beklenir.
/// Aynı zamanda hız şartı: 448 KB / 8 sn, 128k'lik sesin ~3.5 katı hız demek.
const START_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(if cfg!(test) { 60 } else { 8 });
/// Akışın ilk isteği: ön tamponu dolduracak kadar. 1 MB'ın tamamını beklemek
/// yavaş bağlantıda ilk sesi iki kat geciktirirdi.
const FIRST_CHUNK: u64 = 512 * 1024;

#[derive(Clone)]
pub struct StreamHandle {
    /// Ses motorunun okuyacağı (büyüyen) ADTS dosyası.
    pub path: PathBuf,
    /// Yazım bitti mi? GrowingFile bunu görünce gerçek EOF döndürür.
    pub done: Arc<AtomicBool>,
    /// ⚠️ Akış YARIDA KESİLDİ mi? (indirme 403 aldı / bağlantı koptu)
    ///
    /// Bu ayrım kritik: eksik dosyanın sonuna gelen ses motoru bunu "şarkı
    /// bitti" sanıp SONRAKİ ŞARKIYA GEÇİYORDU — kullanıcının gördüğü
    /// "şarkılar 40-45. saniyede kendiliğinden atlıyor" davranışı buydu.
    pub failed: Arc<AtomicBool>,
    error: Arc<std::sync::Mutex<Option<String>>>,
}

impl StreamHandle {
    /// İndirme koptuysa sebebi. `failed` doğruyken `None`: dönüştürme tutmadı.
    pub fn download_error(&self) -> Option<String> {
        self.error.lock().map(|e| e.clone()).unwrap_or(None)
    }
}

/// Dosyayı BÜYÜRKEN okuyan reader. Sona gelince yazım bitene kadar bekler.
pub struct GrowingFile {
    file: std::fs::File,
    done: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl GrowingFile {
    pub fn open(
        path: &Path,
        done: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> std::io::Result<Self> {
        Ok(Self {
            file: std::fs::File::open(path)?,
            done,
        })
    }
}

impl std::io::Read for GrowingFile {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let n = self.file.read(buf)?;
            if n > 0 {
                return Ok(n);
            }
            // Sona geldik. Yazım bittiyse GERÇEK EOF; bitmediyse veri bekle.
            // ⚠️ Bittiğinde bir kez daha okunuyor: yazıcı son bloğu tam bu
            // sırada yazmış olabilir (yarış durumu).
            if self.done.load(Ordering::SeqCst) {
                return self.file.read(buf);
            }
            // Bekleme ses callback'ini bloklar; kısa tut ki kesinti duyulmasın.
            std::thread::sleep(std::time::Duration::from_millis(4));
        }
    }
}

impl std::io::Seek for GrowingFile {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.file.seek(pos)
    }
}

/// İndirmeyi ffmpeg'e boru ile bağlar ve BEKLEMEDEN döner. Tamamlanınca
/// çıktı `cached` adına kopyalanır (bir dahaki sefere anında çalınır).
///
/// `ffmpeg_cmd`: çağıran taraf hazır bir Command verir (yol çözümü ve
/// Windows'ta konsol penceresi bastırma ytdlp.rs'in işi).
pub fn start_adts_writer(
    src: AudioSource,
    dest: PathBuf,
    cached: PathBuf,
    mut ffmpeg_cmd: std::process::Command,
) -> Result<StreamHandle> {
    let _ = std::fs::remove_file(&dest);
    let mut child = ffmpeg_cmd
        .args(["-hide_banner", "-v", "error", "-i", "pipe:0", "-vn"])
        .args(["-c:a", "copy", "-f", "adts", "-y"])
        .arg(&dest)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("ffmpeg borusu açılamadı"))?;

    let handle = StreamHandle {
        path: dest,
        done: Arc::new(AtomicBool::new(false)),
        failed: Arc::new(AtomicBool::new(false)),
        error: Arc::default(),
    };
    let h = handle.clone();

    // İndirme + besleme thread'i.
    std::thread::spawn(move || {
        let t0 = std::time::Instant::now();
        let mut have: u64 = 0;
        let fed = feed_ranged(&src, &mut stdin, &mut have);
        // Boruyu kapat → ffmpeg çıktıyı sonlandırır.
        drop(stdin);
        let converted = child.wait().map(|s| s.success()).unwrap_or(false);
        match &fed {
            Ok(()) => note_download(have, t0.elapsed().as_secs_f32(), true),
            Err(e) => note_failed_download(have, t0.elapsed().as_secs_f32(), e),
        }
        if fed.is_ok() && converted && have == src.content_length {
            keep_in_cache(&h.path, &cached);
        } else {
            if let (Err(e), Ok(mut slot)) = (fed, h.error.lock()) {
                *slot = Some(format!("{e} @ {have}"));
            }
            // ⚠️ `done`dan ÖNCE: ses motoru sona geldiğinde kopmayı görmeli,
            // yoksa yarım dosyayı "şarkı bitti" sayar.
            h.failed.store(true, Ordering::SeqCst);
        }
        h.done.store(true, Ordering::SeqCst);
    });
    Ok(handle)
}

/// Kaynağı sırayla indirip `out`a yazar; `have` her parçada ilerler.
/// Hata yalnız İNDİRMENİNKİDİR: ffmpeg boruyu kapattıysa sessizce durur
/// (eksik `have` ve ffmpeg'in çıkış kodu bunu zaten söyler).
fn feed_ranged(src: &AudioSource, out: &mut impl Write, have: &mut u64) -> Result<()> {
    let c = http()?;
    while *have < src.content_length {
        let size = if *have == 0 { FIRST_CHUNK } else { CHUNK };
        let end = (*have + size - 1).min(src.content_length - 1);
        let bytes = fetch_chunk(c, src, *have, end)?;
        if out.write_all(&bytes).is_err() {
            break;
        }
        *have += bytes.len() as u64;
    }
    Ok(())
}

/// Tamamlanan akış dosyasını önbellek adına KOPYALAR (taşımaz: dosya ses
/// motorunda açık olabilir, Windows'ta taşıma başarısız olurdu). Önce geçici
/// ada: yarım kopya "önbellekte hazır" sanılmasın.
///
/// ⚠️ Hedef zaten varsa DOKUNMA: aynı şarkıyı normal yol da yazmış ve ses
/// motoru AÇMIŞ olabilir; Windows'ta açık dosyanın üzerine yazılamaz.
fn keep_in_cache(done: &Path, cached: &Path) {
    if cached.exists() {
        return;
    }
    let tmp = done.with_extension("copy.part");
    let moved = std::fs::copy(done, &tmp).and_then(|_| std::fs::rename(&tmp, cached));
    if let Err(e) = moved {
        let _ = std::fs::remove_file(&tmp);
        log::warn!("akış dosyası önbelleğe alınamadı: {e}");
    }
}

/// Çalmaya yetecek kadar çıktı birikene kadar bekler.
/// `false` = süre doldu ya da çıktı yok; yazım arkada SÜRER.
pub fn wait_playable(h: &StreamHandle) -> bool {
    let size = || std::fs::metadata(&h.path).map(|m| m.len()).unwrap_or(0);
    let t0 = std::time::Instant::now();
    loop {
        if size() >= MIN_START_BYTES {
            return true;
        }
        if h.done.load(Ordering::SeqCst) {
            // Yazım bitti: dosya küçük olsa da (kısa şarkı) çalınabilir.
            return !h.failed.load(Ordering::SeqCst) && size() > 0;
        }
        if t0.elapsed() > START_TIMEOUT {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Yazım bitene kadar bekler; dosya eksiksizse `true`.
pub fn wait_finished(h: &StreamHandle) -> bool {
    while !h.done.load(Ordering::SeqCst) {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    !h.failed.load(Ordering::SeqCst)
}

/// Adresi verilen kaynağı `<id>.src.m4a` olarak indirir (sağlık testi çağıranda).
pub fn download_source(cache_dir: &Path, video_id: &str, src: &AudioSource) -> Result<PathBuf> {
    let dest = cache_dir.join(format!("{video_id}.src.m4a"));
    let n = download_ranged(src, &dest)?;
    log::debug!("yerel indirici tamam {video_id}: {n} bayt ({})", src.via);
    Ok(dest)
}

/// Sağlık testi + indirme (teşhis paneli).
pub fn fetch_source(cache_dir: &Path, video_id: &str, src: &AudioSource) -> Result<PathBuf> {
    if !probe_url(src) {
        return Err(anyhow!("adres kısıtlı/eskimiş (sağlık testi)"));
    }
    download_source(cache_dir, video_id, src)
}

/// Testler için Range destekli yerel dosya sunucusu (gerçek ağa çıkılmaz).
#[cfg(test)]
pub mod fake_server {
    use std::io::{Read, Write};

    /// `limit`: bu bayttan sonrasını isteyen 403 alır (kısıtlı YouTube adresi gibi).
    pub fn serve(data: Vec<u8>, limit: Option<u64>) -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let data = std::sync::Arc::new(data);
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let data = data.clone();
                std::thread::spawn(move || answer(s, &data, limit));
            }
        });
        format!("http://127.0.0.1:{port}/a?mime=audio/mp4")
    }

    fn answer(mut s: std::net::TcpStream, data: &[u8], limit: Option<u64>) {
        let mut req = Vec::new();
        let mut b = [0u8; 1024];
        while !req.windows(4).any(|w| w == b"\r\n\r\n") {
            match s.read(&mut b) {
                Ok(n) if n > 0 => req.extend_from_slice(&b[..n]),
                _ => return,
            }
        }
        let req = String::from_utf8_lossy(&req).to_lowercase();
        let range = req.split("bytes=").nth(1).and_then(|r| r.lines().next()).unwrap_or("0-");
        let (from, to) = range.trim().split_once('-').unwrap_or(("0", ""));
        let from: usize = from.parse().unwrap_or(0);
        let to = to.parse().unwrap_or(data.len() - 1).min(data.len() - 1);
        if limit.is_some_and(|l| to as u64 >= l) {
            let _ = s.write_all(
                b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
            return;
        }
        let body = &data[from..=to];
        let head = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\n\
             Content-Range: bytes {from}-{to}/{}\r\nConnection: close\r\n\r\n",
            body.len(),
            data.len()
        );
        let _ = s.write_all(head.as_bytes()).and_then(|_| s.write_all(body));
    }

    /// ~2.5 MB'lık gürültü m4a'sı. ffmpeg yoksa `None` (test atlanır).
    pub fn noise_m4a(dir: &std::path::Path, mut ffmpeg: std::process::Command) -> Option<Vec<u8>> {
        let out = dir.join("noise.m4a");
        let made = ffmpeg
            .args(["-v", "error", "-f", "lavfi", "-i", "anoisesrc=d=150:a=0.2"])
            .args(["-ac", "2", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-y"])
            .arg(&out)
            .status();
        if !made.map(|s| s.success()).unwrap_or(false) {
            eprintln!("ffmpeg yok, test atlandı");
            return None;
        }
        std::fs::read(out).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use fake_server::{noise_m4a, serve};

    fn source(url: String, len: usize) -> AudioSource {
        AudioSource {
            url,
            user_agent: "test".into(),
            content_length: len as u64,
            via: "default".into(),
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("resonance-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn ffmpeg() -> std::process::Command {
        let mut c = std::process::Command::new("ffmpeg");
        c.env("PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin");
        c
    }

    /// Kısıtlı adres (ilk ~1 MB'tan sonra 403) indirmeden ÖNCE ayırt edilir;
    /// ayrım kaybolursa akış şarkının ortasında susar (v1.8.5 bug'ı).
    #[test]
    fn probe_tells_restricted_urls_apart() {
        let data = vec![7u8; 3 * CHUNK as usize];
        let len = data.len();
        assert!(probe_url(&source(serve(data.clone(), None), len)));
        assert!(!probe_url(&source(serve(data.clone(), Some(CHUNK + 50_000)), len)));
        assert!(!probe_url(&source(serve(data, Some(0)), len)));
    }

    #[test]
    fn exact_length_comes_from_the_url_or_the_server() {
        assert_eq!(exact_length("https://x.test/v?a=1&clen=1234&b=2", "t"), Some(1234));
        assert_eq!(exact_length(&serve(vec![1; 5000], None), "t"), Some(5000));
        assert_eq!(exact_length(&serve(vec![1; 5000], Some(0)), "t"), None);
    }

    #[test]
    fn stereo_beats_a_higher_bitrate_surround_track() {
        let f = |bitrate, channels| AudioFormat { bitrate, channels, len: 1, url: String::new() };
        let all = || vec![f(48, 2), f(387, 6), f(130, 2)];
        assert_eq!(pick_audio(all(), false).unwrap().bitrate, 130);
        assert_eq!(pick_audio(all(), true).unwrap().bitrate, 48);
        assert_eq!(pick_audio(vec![f(387, 6)], false).unwrap().bitrate, 387);
        assert!(pick_audio(Vec::new(), false).is_none());
    }

    #[test]
    fn one_dropped_download_does_not_disable_streaming() {
        let s = |mb: u64, secs, ok| DlSample { bytes: mb * 1_048_576, secs, ok };
        assert!(steady(&[]));
        assert!(steady(&[s(1, 1.0, false), s(3, 1.0, true)]));
        assert!(!steady(&[s(1, 1.0, false), s(1, 1.0, false), s(3, 1.0, true)]));
        assert!(!steady(&[s(1, 4.0, true)]), "yavaş bağlantı");
    }

    /// Eski `dl_state.json` (v1.9.10) okunabilir; InnerTube askısı taşınır.
    #[test]
    fn old_state_file_is_still_readable() {
        let old = r#"{"urls":{"abc":{"u":"https://x","ua":"y","len":5,"exp":9}},
            "native_skip_until":777,"last_good_strategy":2,
            "web_version":"2.20261222.00.00","web_version_at":1}"#;
        let st: DlState = serde_json::from_str(old).unwrap();
        assert_eq!(st.urls.len(), 1);
        let paths = st.saved_paths();
        assert_eq!(paths.len(), 1);
        assert_eq!(paths[paths::INNERTUBE].until, 777);

        // Yeni biçim gidip gelir ve eski alanı bir daha yazmaz.
        let st = DlState { paths, ..Default::default() };
        let json = serde_json::to_string(&st).unwrap();
        assert!(!json.contains("native_skip_until"));
        let back: DlState = serde_json::from_str(&json).unwrap();
        assert_eq!(back.saved_paths(), st.paths);
        assert!(serde_json::from_str::<DlState>("{}").unwrap().saved_paths().is_empty());
    }

    /// İNDİRİRKEN ÇALMA uçtan uca, sahte yerel sunucuyla: yarım dosya ses
    /// motorunun okuduğu gibi çözülür, bitince önbelleğe girer.
    #[test]
    fn stream_is_playable_before_it_is_complete() {
        let dir = temp_dir("stream-ok");
        let Some(data) = noise_m4a(&dir, ffmpeg()) else { return };
        let len = data.len();
        let (dest, cached) = (dir.join("x.0.stream.aac"), dir.join("x.aac"));
        let h = start_adts_writer(
            source(serve(data, None), len),
            dest,
            cached.clone(),
            ffmpeg(),
        )
        .unwrap();
        assert!(wait_playable(&h));
        let reader = GrowingFile::open(&h.path, h.done.clone()).unwrap();
        assert!(rodio::Decoder::new(std::io::BufReader::new(reader)).is_ok());
        assert!(wait_finished(&h));
        assert!(cached.exists() && h.download_error().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ⭐ KOPAN AKIŞ, BİTMİŞ AKIŞTAN AYIRT EDİLİR. Yoksa ses motoru yarım
    /// dosyanın sonunu "şarkı bitti" sayıp sıradakine atlar (35-40 sn bug'ı).
    #[test]
    fn broken_stream_is_marked_failed() {
        let dir = temp_dir("stream-broken");
        let Some(data) = noise_m4a(&dir, ffmpeg()) else { return };
        let len = data.len();
        let (dest, cached) = (dir.join("x.0.stream.aac"), dir.join("x.aac"));
        let src = source(serve(data, Some(CHUNK)), len);
        let h = start_adts_writer(src, dest, cached.clone(), ffmpeg()).unwrap();
        assert!(!wait_finished(&h));
        assert!(h.failed.load(Ordering::SeqCst));
        assert!(h.download_error().unwrap().contains("403"));
        assert!(!cached.exists(), "yarım dosya önbelleğe girdi");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod web_version_tests {
    use super::*;

    #[test]
    fn parses_client_version() {
        let h = r#"x"INNERTUBE_CLIENT_VERSION":"2.20261117.01.00","y""#;
        assert_eq!(parse_web_client_version(h).as_deref(), Some("2.20261117.01.00"));
        assert_eq!(parse_web_client_version("nope"), None);
    }

    /// Gerçek istek: sürüm okunur ve o sürümle arama sonuç verir.
    /// `cargo test --lib web_version_live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn web_version_live() {
        let t = std::time::Instant::now();
        let v = fetch_web_client_version().expect("sürüm okunamadı");
        println!("sürüm = {v} ({:?})", t.elapsed());
        let r = search_innertube("daft punk get lucky").expect("arama");
        let n = r.to_string().matches("videoRenderer").count();
        println!("videoRenderer sayısı = {n}");
        assert!(n > 0);
    }
}
