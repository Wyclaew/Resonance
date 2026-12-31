// Frontend'e açılan Tauri komutları: arama + oynatma kontrolü.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::audio::{AudioCmd, AudioHandle};
use crate::spotify;
use crate::native_dl::paths;
use crate::ytdlp::{self, PlaylistMeta, Prepared, Purpose, SearchResult};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayInput {
    pub source_id: String,
    pub duration_ms: u64,
    pub track_id: String,
    #[serde(default)]
    pub resume_ms: u64, // kaldığın yerden devam (0 = baştan)
    /// Yerel dosya yolu (source = "local"). Verilirse İNDİRME YAPILMAZ.
    #[serde(default)]
    pub local_path: Option<String>,
    /// Alternatif kaynak araması için (bu video inmezse aynı şarkının başka
    /// yüklemesi bulunur). Boşsa alternatif denenmez.
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    /// Crossfade süresi (ms). 0 = anında geçiş (varsayılan davranış).
    #[serde(default)]
    pub fade_ms: u64,
    /// Yükleme numarası (bkz. AudioCmd::Load).
    #[serde(default)]
    pub load_id: u64,
    /// Ses eşitleme kazancı (lineer). Verilmezse düzeltme yok.
    #[serde(default = "unity_gain")]
    pub gain: f32,
}

fn unity_gain() -> f32 {
    1.0
}

fn audio_cache_dir(app: &AppHandle) -> anyhow::Result<PathBuf> {
    let dir = app.path().app_cache_dir()?.join("audio");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

#[tauri::command]
pub async fn search_youtube(
    query: String,
    limit: Option<u32>,
    cookies_browser: Option<String>,
) -> Result<Vec<SearchResult>, String> {
    let limit = limit.unwrap_or(20);
    tauri::async_runtime::spawn_blocking(move || {
        ytdlp::search(&query, limit, cookies_browser.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

/// YouTube Music radyosu: bir video id'sinden benzer ŞARKILAR (bkz. ytdlp::music_radio).
/// Öneri motorunun YouTube kaynağı budur — metin araması değil.
#[tauri::command]
pub async fn music_radio(
    video_id: String,
    limit: Option<u32>,
) -> Result<Vec<SearchResult>, String> {
    let limit = limit.unwrap_or(50);
    tauri::async_runtime::spawn_blocking(move || ytdlp::music_radio(&video_id, limit))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Ses kalitesi tercihini ayarlar ("high" | "low"). Açılışta ve ayar
/// değişince frontend çağırır.
#[tauri::command]
pub fn set_audio_quality(quality: String) {
    ytdlp::set_audio_quality(&quality);
}

/// Keşfet tür/ruh hali havuzu — YouTube Music'in küratörlü listelerinden
/// gerçek şarkılar (bkz. ytdlp::music_genre_pool).
#[tauri::command]
pub async fn music_genre_pool(
    query: String,
    limit: Option<u32>,
) -> Result<Vec<SearchResult>, String> {
    let limit = limit.unwrap_or(60);
    tauri::async_runtime::spawn_blocking(move || ytdlp::music_genre_pool(&query, limit))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// YouTube / YouTube Music çalma listesi URL'inden başlık + şarkıları çıkarır.
#[tauri::command]
pub async fn import_playlist(
    url: String,
    cookies_browser: Option<String>,
) -> Result<PlaylistMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ytdlp::playlist_meta(&url, cookies_browser.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyImport {
    pub name: String,
    pub tracks: Vec<SearchResult>,
    pub total: u64,
}

/// Spotify public playlist'i içe aktarır: metadata'yı Spotify API'den çeker,
/// her şarkıyı YouTube'da eşleştirir (4 paralel), ilerlemeyi olayla bildirir.
#[tauri::command]
pub async fn import_spotify(
    app: AppHandle,
    url: String,
    client_id: String,
    client_secret: String,
    cookies_browser: Option<String>,
) -> Result<SpotifyImport, String> {
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<SpotifyImport> {
        let pid = spotify::playlist_id_from_url(&url)
            .ok_or_else(|| anyhow::anyhow!("Geçersiz Spotify çalma listesi linki"))?;

        // Anahtar GİRİLMEMİŞSE: anahtarsız (embed) yolu — kullanıcı yalnızca linki
        // yapıştırır, hesap/uygulama açmasına gerek kalmaz (≤100 şarkı).
        // Anahtar girilmişse: API yolu — tam liste (100+ sayfalı).
        let has_keys =
            !client_id.trim().is_empty() && !client_secret.trim().is_empty();
        let (name, sp_tracks) = if has_keys {
            match spotify::get_token(&client_id, &client_secret)
                .and_then(|token| spotify::fetch_playlist(&token, &pid))
            {
                Ok(v) => v,
                Err(e) => {
                    // Anahtar hatalıysa kullanıcıyı çıkmaza sokma: anahtarsız dene.
                    log::warn!("Spotify API başarısız, anahtarsız deneniyor: {e}");
                    spotify::fetch_playlist_public(&pid)?
                }
            }
        } else {
            spotify::fetch_playlist_public(&pid)?
        };
        let total = sp_tracks.len();
        let _ = app2.emit("spotify-progress", serde_json::json!({"done": 0, "total": total}));

        let cookies = cookies_browser.as_deref();
        let matched: std::sync::Mutex<Vec<Option<SearchResult>>> =
            std::sync::Mutex::new(vec![None; total]);
        let next = std::sync::atomic::AtomicUsize::new(0);
        let done = std::sync::atomic::AtomicUsize::new(0);

        std::thread::scope(|s| {
            for _ in 0..4 {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= total {
                        break;
                    }
                    let q = format!("{} {}", sp_tracks[i].artist, sp_tracks[i].title);
                    let res = ytdlp::search(&q, 1, cookies)
                        .ok()
                        .and_then(|v| v.into_iter().next());
                    if let Ok(mut m) = matched.lock() {
                        m[i] = res;
                    }
                    let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                    let _ = app2.emit(
                        "spotify-progress",
                        serde_json::json!({"done": d, "total": total}),
                    );
                });
            }
        });

        let tracks: Vec<SearchResult> = matched
            .into_inner()
            .unwrap_or_default()
            .into_iter()
            .flatten()
            .collect();
        Ok(SpotifyImport {
            name,
            tracks,
            total: total as u64,
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lyrics {
    synced: Option<String>,
    plain: Option<String>,
    /// Seçilen söz kaydının süresi (ms, bilinmiyorsa 0) — arayüz sürüm farkını
    /// bununla gösterir.
    lyrics_ms: u64,
}

/// lrclib sonuçlarından ÇALAN SÜRÜME en yakın olanı seçer.
///
/// ⚠️ Eskiden ilk senkron sonuç alınıyordu ve süre hiç kullanılmıyordu:
/// "Official Video" ya da canlı kaydın sözü albüm sürümüne göre zamanlanmış
/// olabiliyor → satırlar baştan sona aynı miktarda kayık gidiyordu.
fn pick_lyrics(items: &[serde_json::Value], duration_ms: u64) -> Lyrics {
    let dur_s = duration_ms as f64 / 1000.0;
    let distance = |it: &serde_json::Value| -> f64 {
        match it.get("duration").and_then(|d| d.as_f64()) {
            Some(d) if dur_s > 0.0 => (d - dur_s).abs(),
            // Süre bilinmiyorsa sıralamayı bozma.
            _ => 1e6,
        }
    };
    let text = |it: &serde_json::Value, key: &str| -> Option<String> {
        it.get(key)
            .and_then(|x| x.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
    };
    let mut best: Option<(&serde_json::Value, f64)> = None;
    for it in items {
        if text(it, "syncedLyrics").is_none() {
            continue;
        }
        let d = distance(it);
        if best.map_or(true, |(_, bd)| d < bd) {
            best = Some((it, d));
        }
    }
    let plain = items.iter().find_map(|it| text(it, "plainLyrics"));
    match best {
        Some((it, _)) => Lyrics {
            synced: text(it, "syncedLyrics"),
            plain: text(it, "plainLyrics").or(plain),
            lyrics_ms: it
                .get("duration")
                .and_then(|d| d.as_f64())
                .map(|d| (d * 1000.0) as u64)
                .unwrap_or(0),
        },
        None => Lyrics { synced: None, plain, lyrics_ms: 0 },
    }
}

// YouTube başlık gürültüsünü temizle (Official Video, [..], feat. vb.) ki
// lrclib eşleşmesi tutsun.
fn clean_title(title: &str, artist: &str) -> String {
    let mut t = title.to_string();
    // parantez/köşeli parantez içini kaldır
    while let (Some(a), Some(b)) = (t.find('('), t.find(')')) {
        if a < b {
            t.replace_range(a..=b, "");
        } else {
            break;
        }
    }
    while let (Some(a), Some(b)) = (t.find('['), t.find(']')) {
        if a < b {
            t.replace_range(a..=b, "");
        } else {
            break;
        }
    }
    let lower = t.to_lowercase();
    for marker in [" feat.", " feat ", " ft.", " ft ", " featuring "] {
        if let Some(i) = lower.find(marker) {
            t.truncate(i);
            break;
        }
    }
    // "Sanatçı - Şarkı" → "Şarkı"
    if let Some(i) = t.find(" - ") {
        let (left, right) = t.split_at(i);
        if left.trim().to_lowercase() == artist.trim().to_lowercase() || !artist.is_empty() {
            t = right[3..].to_string();
        }
    }
    t.trim().to_string()
}

/// lrclib.net'ten senkron (LRC) / düz şarkı sözü getirir. Anahtar gerekmez.
#[tauri::command]
pub async fn get_lyrics(
    artist: String,
    title: String,
    duration_ms: u64,
) -> Result<Lyrics, String> {
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<Lyrics> {
        let track = clean_title(&title, &artist);
        // Tek paylaşılan istemci + 8 sn zaman aşımı (varsayılan 30 sn'de panel
        // takılıyor, hızlı geçişte bloklu thread birikiyordu).
        static LRC_CLIENT: std::sync::OnceLock<reqwest::blocking::Client> =
            std::sync::OnceLock::new();
        let client = match LRC_CLIENT.get() {
            Some(c) => c,
            None => {
                let c = reqwest::blocking::Client::builder()
                    .user_agent("Resonance (personal music player)")
                    .timeout(std::time::Duration::from_secs(8))
                    .build()?;
                LRC_CLIENT.get_or_init(|| c)
            }
        };
        let resp = client
            .get("https://lrclib.net/api/search")
            .query(&[("track_name", track.as_str()), ("artist_name", artist.as_str())])
            .send()?;
        // Sunucu hatası olumsuz sonuç olarak ÖNBELLEĞE yazılmasın (30 gün kalırdı).
        if !resp.status().is_success() {
            anyhow::bail!("lrclib HTTP {}", resp.status());
        }
        let arr: serde_json::Value = resp.json().unwrap_or(serde_json::Value::Null);
        let items = arr.as_array().cloned().unwrap_or_default();
        Ok(pick_lyrics(&items, duration_ms))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

/// Çalınan önbellek dosyasının mtime'ını şimdiye çeker (bkz. prune_cache).
/// Yerel (kullanıcının kendi) dosyalarına dokunma: yalnız önbellek içindekiler.
fn touch_cached_file(path: &std::path::Path) {
    if let Ok(f) = std::fs::OpenOptions::new().write(true).open(path) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

// Her play_track çağrısına artan bir nesil no'su verilir. İndirme bitene kadar
// kullanıcı başka şarkı seçtiyse (nesil değiştiyse) o eski indirmenin sesi ses
// motoruna GÖNDERİLMEZ. Böylece hızlı geçişte "arayüz başka, çalan başka şarkı"
// yarışı olmaz. (İndirilen dosya cache'te kalır, boşa gitmez.)
static PLAY_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

// Arka plan indirme (prefetch + toplu indirme) eşzamanlılık sınırı. Çok sayıda
// yt-dlp'yi aynı anda çalıştırmak YouTube throttle'ına (HTTP 403/416) yol
// açıyordu. play_track bu sınıra TABİ DEĞİL (çalma her zaman öncelikli).
/// Adres ısıtma turu için ayrı sınır: aynı anda tek tur yeter, ve bu iş
/// gerçek indirmelerle YARIŞMAMALI (bkz. prewarm_urls).
fn prewarm_semaphore() -> &'static tokio::sync::Semaphore {
    static SEM: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    SEM.get_or_init(|| tokio::sync::Semaphore::new(1))
}

/// ⭐ EŞZAMANLILIK BAĞLANTIYA GÖRE (v1.9.0). Sabit 3 idi: hızlı bağlantıda
/// kuyruk gereksiz yavaş doluyor, kopan bağlantıda 3 paralel indirme birbirini
/// yiyordu. `native_dl::health()` son 20 indirmenin hızını ve hata oranını
/// zaten ölçüyor — aynı veriyi burada da kullanıyoruz.
///
/// Tavan 3 (eskiden 6): adres çözümü zaten sırayla yapılıyor (prepare.rs) ve
/// yoğun paralel hazırlık çözülen adreslerin 403 almasına yol açıyordu.
///
/// ⚠️ play_track bu sınırı KULLANMAZ (çalma her zaman öncelikli); burada
/// ayarlanan yalnız arka plan hazırlığı ve toplu indirmedir.
static DL_PERMITS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(3);

fn tune_dl_concurrency() {
    let (mbps, fails, _) = crate::native_dl::health();
    let want = if fails > 0.25 || (mbps > 0.0 && mbps < 0.8) {
        2
    } else {
        3
    };
    let cur = DL_PERMITS.load(std::sync::atomic::Ordering::Relaxed);
    if want == cur {
        return;
    }
    if want > cur {
        dl_semaphore().add_permits(want - cur);
        DL_PERMITS.store(want, std::sync::atomic::Ordering::Relaxed);
    } else if let Ok(p) = dl_semaphore().try_acquire_many((cur - want) as u32) {
        // İzinleri "unut" → havuz kalıcı olarak küçülür (şu an kullanımda
        // olanları beklemeden; boşta izin yoksa bir dahaki tura kalır).
        p.forget();
        DL_PERMITS.store(want, std::sync::atomic::Ordering::Relaxed);
    }
    log::debug!("indirme eşzamanlılığı {cur} → {want} (hız {mbps:.1} MB/sn, hata {fails:.2})");
}

fn dl_semaphore() -> &'static tokio::sync::Semaphore {
    static SEM: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    // 2 → 3: yerel indirici sayesinde her hazırlık artık ayrı bir yt-dlp
    // süreci başlatmıyor (adres önbellekten geliyor), yani eşzamanlılık
    // maliyeti düştü. Tampon 5 şarkıya çıktığı için akış da hızlanmalı.
    SEM.get_or_init(|| tokio::sync::Semaphore::new(3))
}

/// ⭐ MİNİ OYNATICI (v1.8.3): küçük, hep üstte duran ikinci pencere.
///
/// ⚠️ İki webview AYRI JS bağlamıdır — zustand store'u paylaşmazlar. Mini
/// pencere durumu Rust'tan gelen `playback-tick` olayıyla öğrenir, komutları
/// da `mini-command` olayıyla ANA pencereye yollar (kuyruk mantığı orada).
#[tauri::command]
pub async fn toggle_mini_player(
    app: AppHandle,
    x: Option<f64>,
    y: Option<f64>,
    w: Option<f64>,
    h: Option<f64>,
) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("mini") {
        let _ = win.close();
        return Ok(false);
    }
    let mut b = tauri::WebviewWindowBuilder::new(
        &app,
        "mini",
        tauri::WebviewUrl::App("index.html?mini=1".into()),
    )
    .title("Resonance")
    .inner_size(w.unwrap_or(360.0), h.unwrap_or(148.0))
    .resizable(false)
    .always_on_top(true)
    .decorations(false)
    // ⭐ İLK TIK DA SAYILSIN (macOS): odakta olmayan bir pencereye yapılan
    // ilk tık normalde YALNIZ pencereyi öne getirir ve düğmeye ULAŞMAZ.
    // Mini oynatıcı zaten "üstte duran küçük kumanda" olduğu için her eylem
    // iki tık istiyordu (ölçüldü: sabitleme düğmesi ilk tıkta tepki vermedi).
    .accept_first_mouse(true)
    .skip_taskbar(true);
    // ⚠️ Kayıtlı konum EKRAN DIŞINDA kalabilir (ikinci monitör çıkarıldı,
    // çözünürlük değişti). Öyleyse yok sayılır — yoksa mini pencere görünmez
    // bir yerde açılır ve kullanıcı onu bir daha bulamaz (taskbar'da da yok).
    if let (Some(px), Some(py)) = (x, y) {
        if position_on_screen(&app, px, py) {
            b = b.position(px, py);
        }
    }
    b.build().map_err(|e| e.to_string())?;
    Ok(true)
}

/// Verilen MANTIKSAL konum herhangi bir monitörün içine düşüyor mu?
/// (Pencerenin başlık şeridi tıklanabilir kalsın diye sağ/alt kenarda pay var.)
fn position_on_screen(app: &AppHandle, x: f64, y: f64) -> bool {
    let Ok(monitors) = app.available_monitors() else {
        return false;
    };
    monitors.iter().any(|m| {
        let sf = m.scale_factor();
        let pos = m.position().to_logical::<f64>(sf);
        let size = m.size().to_logical::<f64>(sf);
        x >= pos.x - 8.0
            && y >= pos.y - 8.0
            && x <= pos.x + size.width - 80.0
            && y <= pos.y + size.height - 40.0
    })
}

/// Menü çubuğundaki metni günceller (çalan parça). Boş string temizler.
///
/// macOS'ta menü çubuğunda simgenin yanında görünür; Windows'ta tepsi
/// ipucuna düşer. Frontend parça değişince çağırır.
#[tauri::command]
pub fn set_tray_title(app: AppHandle, text: String) {
    let t = text.trim();
    crate::tray::set_title(
        &app,
        if t.is_empty() {
            None
        } else {
            // Menü çubuğu dar: uzun başlıkları kısalt.
            let short: String = t.chars().take(28).collect();
            Some(if short.len() < t.len() {
                format!("{short}…")
            } else {
                short
            })
        },
    );
}

/// Mini oynatıcıdaki "ana pencere" düğmesi: ana pencereyi öne getirir
/// (simge durumundaysa geri açar). Mini taskbar'da görünmediği için ana
/// pencere gizlenmişse kullanıcının başka dönüş yolu yok.
#[tauri::command]
pub async fn focus_main_window(app: AppHandle) -> Result<(), String> {
    show_main_window(&app);
    Ok(())
}

/// Ana pencereyi geri getirmenin TEK yolu: menü çubuğu, Dock simgesi ve ikinci
/// kez açma hepsi buradan geçer.
pub fn show_main_window(app: &AppHandle) {
    // macOS'ta pencere gizlenirken uygulama menü çubuğuna çekilmişti
    // (Accessory); pencereyi geri getirirken normal uygulamaya dönüyoruz,
    // yoksa Dock ikonu ve ⌘Tab sırası eksik kalır.
    #[cfg(target_os = "macos")]
    {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Seçilen dosya/klasörleri tarar ve içe aktarılabilir parçaları döndürür.
#[tauri::command]
pub async fn scan_local_files(paths: Vec<String>) -> Result<Vec<ytdlp::LocalTrack>, String> {
    tauri::async_runtime::spawn_blocking(move || ytdlp::scan_local(&paths))
        .await
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricHit {
    pub title: String,
    pub artist: String,
    /// Eşleşen sözün kısa bir parçası (kullanıcı doğru şarkı mı görsün).
    pub snippet: String,
}

/// ⭐ SÖZDEN ŞARKI BULMA: aklında söz var ama ad yok.
/// lrclib'in kendi arama uçunu kullanır (anahtarsız). Sonuç YouTube'da
/// aranıp çalınır — burada yalnız "hangi şarkı?" sorusu cevaplanır.
#[tauri::command]
pub async fn search_lyrics(query: String) -> Result<Vec<LyricHit>, String> {
    if query.trim().len() < 3 {
        return Ok(vec![]);
    }
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<Vec<LyricHit>> {
        let client = reqwest::blocking::Client::builder()
            .user_agent("Resonance (personal music player)")
            .timeout(std::time::Duration::from_secs(20))
            .build()?;
        let resp = client
            .get("https://lrclib.net/api/search")
            .query(&[("q", query.as_str())])
            .send()?;
        let arr: serde_json::Value = resp.json().unwrap_or(serde_json::Value::Null);
        let mut out = Vec::new();
        if let Some(items) = arr.as_array() {
            let needle = query.to_lowercase();
            for it in items.iter().take(25) {
                let title = it["trackName"].as_str().unwrap_or("").to_string();
                let artist = it["artistName"].as_str().unwrap_or("").to_string();
                if title.is_empty() {
                    continue;
                }
                // Eşleşen satırı bul — kullanıcı doğru şarkı olduğunu görsün.
                let plain = it["plainLyrics"].as_str().unwrap_or("");
                let snippet = plain
                    .lines()
                    .find(|l| l.to_lowercase().contains(&needle))
                    .unwrap_or_else(|| plain.lines().next().unwrap_or(""))
                    .trim()
                    .chars()
                    .take(90)
                    .collect::<String>();
                out.push(LyricHit {
                    title,
                    artist,
                    snippet,
                });
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadHealth {
    pub mbps: f32,
    pub fail_rate: f32,
    /// Önerilen çevrimdışı tampon (kaç şarkı önden indirilsin).
    pub buffer: u32,
}

/// İndirme sağlığı — akıllı tampon için (bkz. native_dl::health).
#[tauri::command]
pub fn download_health() -> DownloadHealth {
    let (mbps, fail_rate, buffer) = crate::native_dl::health();
    DownloadHealth {
        mbps,
        fail_rate,
        buffer,
    }
}

/// Açılışta artık kullanılmayan akış dosyalarını (`*.stream.aac`) siler.
///
/// İndirirken çalma yolunda bu dosyalar geçicidir: tamamlanınca nihai
/// `<id>.aac` adına KOPYALANIR (taşınmaz, çünkü ses motoru hâlâ okuyor
/// olabilir). Uygulama kapanınca hiçbiri kullanımda değildir → açılış,
/// bunları silmek için tek güvenli an.
pub fn cleanup_stream_files(app: &AppHandle) {
    let Ok(dir) = audio_cache_dir(app) else {
        return;
    };
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut n = 0;
    for e in rd.flatten() {
        if e.file_name().to_string_lossy().contains(".stream.")
            && std::fs::remove_file(e.path()).is_ok()
        {
            n += 1;
        }
    }
    if n > 0 {
        log::info!("{n} geçici akış dosyası temizlendi");
    }
}

#[tauri::command]
pub async fn play_track(
    app: AppHandle,
    audio: State<'_, AudioHandle>,
    input: PlayInput,
    cookies_browser: Option<String>,
) -> Result<(), String> {
    let my_gen = PLAY_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    // Kullanıcı çalmak istedi. Yükleme bitmeden duraklatırsa `audio_pause`
    // bunu geri çevirir ve parça duraklatılmış açılır.
    audio.shared.want_play.store(true, Ordering::SeqCst);
    let _ = app.emit("playback-loading", &input.track_id);

    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;

    // ⭐ YEREL DOSYA: indirme/akış yollarının hiçbiri çalışmaz — dosya zaten
    // diskte. Gerekirse (m4a/opus gibi rodio'nun çözemediği formatlarda)
    // bir kez ADTS'ye çevrilir.
    if let Some(lp) = input.local_path.clone() {
        let cache_l = cache.clone();
        let path = tauri::async_runtime::spawn_blocking(move || {
            ytdlp::ensure_local_audio(&cache_l, &lp)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        if PLAY_GEN.load(Ordering::SeqCst) != my_gen {
            return Ok(());
        }
        audio.send(AudioCmd::Load {
            path,
            duration_ms: input.duration_ms,
            track_id: input.track_id,
            load_id: input.load_id,
            gain: input.gain,
            start_ms: input.resume_ms,
            fade_ms: input.fade_ms,
            stream_failed: None,
            growing: None,
        });
        return Ok(());
    }

    let sid = input.source_id.clone();
    let cookies = cookies_browser.clone();

    // Baştan başlıyorsa dosyanın bitmesi BEKLENMEZ (indirirken çalma). Kaldığı
    // yerden devamda atlama gerekir, yarım dosyada güvenilir değil → tam dosya.
    //
    // ⭐ "HER ŞARKI BİR ŞEKİLDE İNSİN" (v1.8.4): tüm indirme yolları
    // tükendiyse pes etme — aynı şarkının BAŞKA bir yüklemesini bul ve onu
    // indir. Video kaldırılmış/bölge kısıtlı/inatla 403 veriyor olabilir;
    // eskiden bu durumda şarkı sessizce atlanıyordu.
    let purpose = Purpose::Play {
        stream: input.resume_ms == 0,
    };
    let title = input.title.clone();
    let artist = input.artist.clone();
    let app_alt = app.clone();
    let track_id_alt = input.track_id.clone();
    let cache_p = cache.clone();
    let sid_p = sid.clone();
    let cookies_p = cookies.clone();
    let prepared = tauri::async_runtime::spawn_blocking(move || {
        let ck = cookies_p.as_deref();
        let first_err = match ytdlp::prepare_audio(&cache_p, &sid_p, ck, purpose) {
            Ok(p) => return Ok(p),
            Err(e) => e,
        };
        // Kullanıcı bu arada başka şarkıya geçtiyse boşuna arama yapma.
        if title.trim().is_empty() || PLAY_GEN.load(Ordering::SeqCst) != my_gen {
            return Err(first_err);
        }
        let Some(alt) =
            ytdlp::find_alternative(&title, &artist, input.duration_ms, &sid_p, ck)
        else {
            return Err(first_err);
        };
        let p = ytdlp::ensure_audio(&cache_p, &alt.source_id, ck, false)?;
        // Frontend'e bildir: `tracks` satırındaki kaynak GÜNCELLENSİN,
        // yoksa her çalışta aynı ölü video yeniden denenir.
        let _ = app_alt.emit(
            "track-relinked",
            serde_json::json!({
                "trackId": track_id_alt,
                "sourceId": alt.source_id,
                "title": alt.title,
            }),
        );
        Ok(Prepared::File(p))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e: anyhow::Error| e.to_string())?;

    let path = match prepared {
        Prepared::File(p) => p,
        Prepared::Stream(h) => {
            if PLAY_GEN.load(Ordering::SeqCst) != my_gen {
                return Ok(());
            }
            // ⭐ AKIŞ KURTARMA (v1.8.5): akış yarıda kesilirse şarkıyı ATLAMA —
            // tam dosyayı indirip KALDIĞI SANİYEDEN devam et.
            //
            // Eksik dosyanın sonuna gelen ses motoru bunu "şarkı bitti" sanıp
            // sıradakine geçiyordu; kullanıcının gördüğü "şarkılar 40-45.
            // saniyede kendiliğinden atlıyor" davranışı buydu.
            let done = h.done.clone();
            let failed = h.failed.clone();
            let app_w = app.clone();
            let sid_w = sid.clone();
            let cookies_w = cookies.clone();
            let track_w = input.track_id.clone();
            let dur_w = input.duration_ms;
            let load_w = input.load_id;
            let gain_w = input.gain;
            let cache_w = cache.clone();
            tauri::async_runtime::spawn(async move {
                // Akışın bitmesini bekle (tamamlandı ya da koptu).
                loop {
                    if done.load(Ordering::Relaxed) {
                        break;
                    }
                    // Kullanıcı başka şarkıya geçtiyse beklemeyi SÜRDÜRMENİN
                    // anlamı yok: kurtarma zaten aşağıda iptal edilecek. Hızlı
                    // atlamalarda her parça için 4 Hz uyanan bir görev bırakırdı.
                    if PLAY_GEN.load(Ordering::SeqCst) != my_gen {
                        return;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
                if !failed.load(Ordering::Relaxed) {
                    return; // sorunsuz tamamlandı
                }
                // Kullanıcı bu arada başka şarkıya geçtiyse karışma.
                if PLAY_GEN.load(Ordering::SeqCst) != my_gen {
                    return;
                }
                log::info!("akış koptu, tam indirmeye geçiliyor: {sid_w}");
                let sid2 = sid_w.clone();
                let ck = cookies_w.clone();
                let full = tauri::async_runtime::spawn_blocking(move || {
                    ytdlp::ensure_audio(&cache_w, &sid2, ck.as_deref(), false)
                })
                .await;
                let Ok(Ok(path)) = full else {
                    if PLAY_GEN.load(Ordering::SeqCst) == my_gen {
                        crate::audio::emit_error(&app_w, load_w, "akış kurtarılamadı");
                    }
                    return;
                };
                if PLAY_GEN.load(Ordering::SeqCst) != my_gen {
                    return;
                }
                // Kaldığı saniyeden devam et (ses motorunun kendi sayacı).
                let pos = app_w
                    .try_state::<AudioHandle>()
                    .map(|st| st.shared.position_ms.load(Ordering::Relaxed))
                    .unwrap_or(0);
                if let Some(st) = app_w.try_state::<AudioHandle>() {
                    st.send(AudioCmd::Load {
                        path,
                        duration_ms: dur_w,
                        track_id: track_w,
                        load_id: load_w,
                        gain: gain_w,
                        start_ms: pos,
                        fade_ms: 0,
                        stream_failed: None,
                        growing: None,
                    });
                }
            });

            audio.send(AudioCmd::Load {
                path: h.path,
                duration_ms: input.duration_ms,
                track_id: input.track_id,
                load_id: input.load_id,
                gain: input.gain,
                start_ms: 0,
                fade_ms: input.fade_ms,
                // Kopma bayrağı motora da verilir: yarım dosyanın sonu "bitti"
                // sayılmasın (bkz. audio.rs).
                stream_failed: Some(h.failed.clone()),
                growing: Some(h.done),
            });
            return Ok(());
        }
    };

    // İndirme sürerken daha yeni bir şarkı seçildiyse bu Load'u atla.
    if PLAY_GEN.load(Ordering::SeqCst) != my_gen {
        return Ok(());
    }

    // ⭐ LRU İÇİN "SON ÇALINAN" (v1.9.9): prune_cache mtime'a bakar; aylar önce
    // inen ama her gün çalınan favori en eski görünüp ilk silinirdi. Çalarken
    // mtime'ı şimdiye çek (tek sistem çağrısı). Hata önemsiz.
    touch_cached_file(&path);
    audio.send(AudioCmd::Load {
        path,
        duration_ms: input.duration_ms,
        track_id: input.track_id,
        load_id: input.load_id,
        gain: input.gain,
        start_ms: input.resume_ms,
        fade_ms: input.fade_ms,
        stream_failed: None,
        growing: None,
    });
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub path: String,
    pub bytes: u64,
    pub format: String,
}

/// Bir parçayı kalıcı olarak indirir (varsa indirmeden döner) ve dosya
/// bilgisini döndürür. DB kaydı (tracks + cache.downloaded=1) frontend'de yapılır.
#[tauri::command]
pub async fn download_audio(
    app: AppHandle,
    source_id: String,
    cookies_browser: Option<String>,
) -> Result<DownloadResult, String> {
    tune_dl_concurrency();
    let _permit = dl_semaphore().acquire().await; // eşzamanlılık sınırı
    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;
    let sid = source_id.clone();
    let path = tauri::async_runtime::spawn_blocking(move || {
        ytdlp::ensure_audio(&cache, &sid, cookies_browser.as_deref(), true)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;

    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let format = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_string();
    Ok(DownloadResult {
        path: path.to_string_lossy().to_string(),
        bytes,
        format,
    })
}

/// Bir sonraki şarkıyı arka planda indirip hazırlar (anlık geçiş için).
#[tauri::command]
pub async fn prefetch_audio(
    app: AppHandle,
    source_id: String,
    cookies_browser: Option<String>,
) -> Result<(), String> {
    tune_dl_concurrency();
    let _permit = dl_semaphore().acquire().await; // eşzamanlılık sınırı
    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;
    // Hata yutulmaz: sıradaki şarkı hazırlanamadıysa arayüz yeniden dener.
    tauri::async_runtime::spawn_blocking(move || {
        ytdlp::ensure_audio(&cache, &source_id, cookies_browser.as_deref(), true)
    })
    .await
    .map_err(|e| e.to_string())?
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// İndirilen/önbellekteki dosyayı diskten siler.
#[tauri::command]
pub fn delete_audio(app: AppHandle, source_id: String) -> bool {
    let Ok(dir) = audio_cache_dir(&app) else {
        return false;
    };
    if !ytdlp::is_valid_video_id(&source_id) {
        return false;
    }
    let lock = ytdlp::inflight_lock(&source_id);
    let Ok(_guard) = lock.try_lock() else { return false; };
    let mut removed = false;
    for ext in ["aac", "mp3", "m4a", "opus", "ogg", "flac", "wav", "webm"] {
        let p = dir.join(format!("{source_id}.{ext}"));
        if p.exists() && std::fs::remove_file(&p).is_ok() {
            removed = true;
        }
    }
    removed
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheFile {
    source_id: String,
    bytes: u64,
}

/// Önbellekteki ses dosyalarını (source_id + boyut) listeler.
#[tauri::command]
pub fn cache_files(app: AppHandle) -> Vec<CacheFile> {
    let Ok(dir) = audio_cache_dir(&app) else {
        return vec![];
    };
    let mut out = vec![];
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let Ok(meta) = e.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            let sid = name.split('.').next().unwrap_or("").to_string();
            if !sid.is_empty() {
                out.push(CacheFile {
                    source_id: sid,
                    bytes: meta.len(),
                });
            }
        }
    }
    out
}


/// Inspect only selected downloaded cache files. No URLs, no audio export.
#[tauri::command]
pub async fn scan_download_quality(app: AppHandle, source_ids: Vec<String>) -> Result<Vec<(String, crate::audio_quality::Report)>, String> {
    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        source_ids.into_iter().filter(|id| ytdlp::is_valid_video_id(id)).map(|id| {
            let p = ytdlp::find_cached(&cache, &id);
            let report = crate::audio_quality::report(p.as_deref());
            (id, report)
        }).collect()
    }).await.map_err(|e| e.to_string())
}

/// Replace cached ADTS only with a local file selected by the user; never
/// transcode to a higher bitrate or obtain audio from an external source.
#[tauri::command]
pub async fn replace_download_local_aac(app: AppHandle, audio: State<'_, AudioHandle>, track_id: String, source_id: String, expected_path: String, expected_bytes: u64, local_path: String) -> Result<crate::audio_quality::Metadata, String> {
    if !ytdlp::is_valid_video_id(&source_id) { return Err("Invalid track".into()); }
    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;
    let active = audio.shared.clone();
    let db_path = crate::db_guard::db_file(&app.path().app_config_dir().map_err(|e| e.to_string())?);
    tauri::async_runtime::spawn_blocking(move || {
        let lock = ytdlp::inflight_lock(&source_id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        {
            let _gate = active.repair_gate.lock().map_err(|e| e.to_string())?;
            if !active.idle_for_repair() {
                return Err("Stop playback before replacing an audio file".into());
            }
        }
        let old = ytdlp::find_cached(&cache, &source_id).ok_or("Missing cached file")?;
        // Never select a different cached path than the one the user saw.
        if old != Path::new(&expected_path) { return Err("Cached file changed; rescan".into()); }
        let source = Path::new(&local_path);
        if old.extension().and_then(|e| e.to_str()) != Some("aac") || source.extension().and_then(|e| e.to_str()).map(|s| s.eq_ignore_ascii_case("aac")) != Some(true) {
            return Err("Only local ADTS AAC replacement is supported".into());
        }
        crate::audio_quality::replace_with_local(&old, source, expected_bytes, |candidate, new| {
            ytdlp::validate_local_aac(candidate)?;
            let gate = active.repair_gate.lock().map_err(|_| std::io::Error::other("Playback state unavailable"))?;
            if !active.idle_for_repair() {
                return Err(std::io::Error::other("Playback started during validation; try again after stopping"));
            }
            // Reserve SQLite's writer before the filesystem commit. The CAS
            // also rejects a relink, another download, or a path shared by a
            // second track. No transaction is held during decode/copy.
            let conn = tauri::async_runtime::block_on(begin_quality_commit(
                &db_path, &track_id, &source_id, &expected_path, expected_bytes, new.bytes,
            )).map_err(std::io::Error::other)?;
            Ok((gate, conn))
        }, |(_gate, conn)| {
            tauri::async_runtime::block_on(async {
                match sqlx::query("COMMIT").execute(&mut *conn).await {
                    Ok(_) => Ok(()),
                    Err(err) => {
                        let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                        Err(std::io::Error::other(err))
                    }
                }
            })
        }).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}

const QUALITY_CAS: &str = "UPDATE cache SET bytes = ?1 WHERE track_id = ?2
  AND downloaded = 1 AND file_path = ?3 AND bytes = ?4 AND format = 'aac'
  AND EXISTS (SELECT 1 FROM tracks WHERE id = ?2 AND source = 'youtube' AND source_id = ?5)
  AND NOT EXISTS (SELECT 1 FROM cache c WHERE c.track_id != ?2 AND c.file_path = ?3 AND c.downloaded = 1)";

async fn begin_quality_commit(db_path: &Path, track_id: &str, source_id: &str, path: &str,
    bytes: u64, new_bytes: u64) -> std::io::Result<sqlx::SqliteConnection> {
    use sqlx::ConnectOptions;
    let mut conn = sqlx::sqlite::SqliteConnectOptions::new().filename(db_path)
        .create_if_missing(false).busy_timeout(std::time::Duration::from_secs(2))
        .connect().await.map_err(std::io::Error::other)?;
    sqlx::query("BEGIN IMMEDIATE").execute(&mut conn).await.map_err(std::io::Error::other)?;
    let changed = sqlx::query(QUALITY_CAS)
        .bind(i64::try_from(new_bytes).map_err(std::io::Error::other)?)
        .bind(track_id).bind(path).bind(i64::try_from(bytes).map_err(std::io::Error::other)?)
        .bind(source_id).execute(&mut conn).await.map_err(std::io::Error::other)?;
    if changed.rows_affected() != 1 {
        return Err(std::io::Error::other("Download identity or cache changed; rescan"));
    }
    Ok(conn)
}

#[cfg(test)]
mod quality_cas_tests {
    use super::QUALITY_CAS;
    use sqlx::Connection;

    #[test]
    fn exact_download_identity_required_before_replace() {
        tauri::async_runtime::block_on(async {
            for change in ["", "UPDATE tracks SET source_id = 'relinked'", "UPDATE cache SET bytes = 101",
                "UPDATE cache SET file_path = 'new.aac'", "UPDATE cache SET downloaded = 0",
                "INSERT INTO cache VALUES ('other','old.aac',100,1,'aac')"] {
                let mut conn = sqlx::SqliteConnection::connect("sqlite::memory:").await.unwrap();
                sqlx::raw_sql("CREATE TABLE tracks(id TEXT PRIMARY KEY,source TEXT,source_id TEXT);
                    CREATE TABLE cache(track_id TEXT PRIMARY KEY,file_path TEXT,bytes INTEGER,downloaded INTEGER,format TEXT);
                    INSERT INTO tracks VALUES ('t','youtube','old');
                    INSERT INTO cache VALUES ('t','old.aac',100,1,'aac');")
                    .execute(&mut conn).await.unwrap();
                if !change.is_empty() { sqlx::query(change).execute(&mut conn).await.unwrap(); }
                sqlx::query("BEGIN IMMEDIATE").execute(&mut conn).await.unwrap();
                let n = sqlx::query(QUALITY_CAS).bind(200_i64).bind("t").bind("old.aac").bind(100_i64).bind("old")
                    .execute(&mut conn).await.unwrap().rows_affected();
                assert_eq!(n, if change.is_empty() {1} else {0}, "{change}");
                sqlx::query("ROLLBACK").execute(&mut conn).await.unwrap();
                let bytes: i64 = sqlx::query_scalar("SELECT bytes FROM cache WHERE track_id = 't'")
                    .fetch_one(&mut conn).await.unwrap();
                assert_eq!(bytes, if change.contains("bytes = 101") {101} else {100});
            }
        });
    }
}

/// ⭐ ÖNBELLEK BUDAMA (LRU) — otomatik boyut sınırı.
///
/// SORUN: çalma sırasında inen her şarkı diske yazılıyor ama `cache` TABLOSUNA
/// KAYDEDİLMİYOR (yalnız kullanıcının açıkça "indir" dediği parçalar oraya
/// girer). Yani geçici dosyaları hiçbir şey takip etmiyordu ve hiçbir şey
/// temizleyemiyordu → ölçüldü: 345 dosya / 1.1 GB.
///
/// ÇÖZÜM: diskten LRU budama. `keep` (kullanıcının indirdikleri) ASLA silinmez;
/// kalanlar en son DEĞİŞTİRİLME zamanına göre sıralanır ve toplam boyut sınırın
/// altına inene kadar en eskiden başlayarak silinir.
///
/// Neden mtime: dosya her çalındığında dokunulmuyor, ama pratikte "en son
/// indirilen" ≈ "en son çalınan" (dosya çalınacağı için indiriliyor). Ayrı bir
/// erişim defteri tutmak her çalmada disk/DB yazması demekti — buna değmez.
#[tauri::command]
pub fn prune_cache(app: AppHandle, keep: Vec<String>, max_bytes: u64) -> ClearResult {
    let keep: std::collections::HashSet<String> = keep.into_iter().collect();
    let mut out = ClearResult {
        deleted_bytes: 0,
        deleted_count: 0,
    };
    if max_bytes == 0 {
        return out; // 0 = sınırsız
    }
    let Ok(dir) = audio_cache_dir(&app) else {
        return out;
    };

    // (değiştirilme, boyut, yol) — korunacaklar hariç.
    let mut items: Vec<(std::time::SystemTime, u64, PathBuf)> = Vec::new();
    let mut total: u64 = 0;
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let Ok(meta) = e.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let len = meta.len();
            total += len; // korunanlar da toplama dahil (gerçek disk kullanımı)
            let name = e.file_name().to_string_lossy().to_string();
            let sid = name.split('.').next().unwrap_or("").to_string();
            // Süren indirmenin geçici dosyaları (.part, .stream.aac) ve çalma/
            // hazırlık kuyruğundakiler (keep) silinmez: unlink Unix'te başarılı
            // olup aktif indirmeyi koparırdı.
            if sid.is_empty()
                || keep.contains(&sid)
                || name.contains(".part")
                || name.contains(".stream.")
            {
                continue;
            }
            let t = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            items.push((t, len, e.path()));
        }
    }
    if total <= max_bytes {
        return out;
    }

    items.sort_by_key(|(t, _, _)| *t); // en eski önce
    for (_, len, path) in items {
        if total <= max_bytes {
            break;
        }
        let Some(sid) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.split('.').next()) else { continue; };
        let lock = ytdlp::inflight_lock(sid);
        let Ok(_guard) = lock.try_lock() else { continue; };
        // Ignore a file replaced after we measured the pruning candidate.
        if std::fs::metadata(&path).map(|m| m.len()).ok() != Some(len) { continue; }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
            out.deleted_bytes += len;
            out.deleted_count += 1;
        }
    }
    log::info!(
        "önbellek budandı: {} dosya, {} bayt (sınır {} bayt)",
        out.deleted_count,
        out.deleted_bytes,
        max_bytes
    );
    out
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearResult {
    deleted_bytes: u64,
    deleted_count: u64,
}

/// `keep` listesindeki (indirilen) source_id'ler hariç önbelleği siler.
#[tauri::command]
pub fn delete_cache_except(app: AppHandle, keep: Vec<String>) -> ClearResult {
    let keep: std::collections::HashSet<String> = keep.into_iter().collect();
    let Ok(dir) = audio_cache_dir(&app) else {
        return ClearResult {
            deleted_bytes: 0,
            deleted_count: 0,
        };
    };
    let (mut db, mut dc) = (0u64, 0u64);
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let sid = name.split('.').next().unwrap_or("").to_string();
            if sid.is_empty() || keep.contains(&sid) || name.contains(".part") || name.contains(".stream.") {
                continue;
            }
            let lock = ytdlp::inflight_lock(&sid);
            let Ok(_guard) = lock.try_lock() else { continue; };
            if let Ok(meta) = e.metadata() {
                let len = meta.len();
                if std::fs::remove_file(e.path()).is_ok() {
                    db += len;
                    dc += 1;
                }
            }
        }
    }
    ClearResult {
        deleted_bytes: db,
        deleted_count: dc,
    }
}

/// Tüm veriyi (frontend'in oluşturduğu JSON) İndirilenler klasörüne yedekler.
#[tauri::command]
pub fn export_data(app: AppHandle, json: String) -> Result<String, String> {
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| e.to_string())?;
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = dir.join(format!("resonance-yedek-{secs}.json"));
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

// --- Veritabanı yedekleme / geri yükleme (veri kaybına karşı güvenlik ağı) ---

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

/// Mevcut DB'nin tutarlı bir yedeğini alır (son 12 tutulur, bkz. db_guard.rs).
#[tauri::command]
pub async fn backup_db(app: AppHandle) -> Result<String, String> {
    let dest = crate::db_guard::backup(&config_dir(&app)?)
        .await
        .map_err(|e| format!("{e:#}"))?;
    Ok(dest.to_string_lossy().to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    path: String,
    name: String,
    bytes: u64,
    modified_ms: u64,
}

#[tauri::command]
pub fn list_backups(app: AppHandle) -> Vec<BackupInfo> {
    let Ok(cfg) = config_dir(&app) else {
        return vec![];
    };
    let bdir = crate::db_guard::backup_dir(&cfg);
    let mut out = vec![];
    if let Ok(rd) = std::fs::read_dir(&bdir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !(name.starts_with("resonance-") && name.ends_with(".db")) {
                continue;
            }
            let Ok(meta) = e.metadata() else { continue };
            let modified = meta
                .modified()
                .ok()
                .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            out.push(BackupInfo {
                path: e.path().to_string_lossy().to_string(),
                name,
                bytes: meta.len(),
                modified_ms: modified,
            });
        }
    }
    out.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms)); // en yeni önce
    out
}

/// Bir yedeği geri yükler: dosya doğrulanıp hazırlanır, uygulama yeniden
/// başlar ve değişim açılışta (veritabanı bağlantısı yokken) yapılır. Mevcut
/// durum o anda ayrıca yedeklenir.
#[tauri::command]
pub async fn restore_backup(app: AppHandle, path: String) -> Result<(), String> {
    crate::db_guard::stage_restore(&config_dir(&app)?, Path::new(&path))
        .await
        .map_err(|e| format!("{e:#}"))?;
    app.restart()
}

/// Bir şarkının indirilip cache'lenip lenmediğini söyler (hibrit mod göstergeleri için).
#[tauri::command]
pub fn is_cached(app: AppHandle, source_id: String) -> bool {
    audio_cache_dir(&app)
        .map(|dir| ytdlp::is_cached_file(&dir, &source_id))
        .unwrap_or(false)
}

/// İndirme zincirini baştan sona test eder ve okunabilir bir rapor döndürür
/// (Ayarlar → Sorun Giderme). Arayüzde log ekranı olmadığı için Windows'taki
/// "hiçbir şey çalmıyor" durumunun tek teşhis yolu buydu.
#[tauri::command]
pub async fn diagnose_download(
    app: AppHandle,
    cookies_browser: Option<String>,
) -> Result<String, String> {
    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        ytdlp::diagnose(&cache, cookies_browser.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

/// Sıradaki şarkıların adreslerini ARKA PLANDA çöz (dosya indirmez).
///
/// ⭐ Neden ayrı komut: prefetch dosyayı tam indirir ve pahalıdır (ağ + disk),
/// bu yüzden yalnız 2 şarkı için yapılıyor. Oysa URL çözümü ucuz ve asıl
/// bekleme sebebi O: ölçümde şarkı başına ~2.5 sn. Daha çok şarkının adresini
/// önden çözmek, kullanıcı ileri atladığında beklemeyi sıfırlar.
#[tauri::command]
pub async fn prewarm_urls(app: AppHandle, source_ids: Vec<String>) -> Result<(), String> {
    if source_ids.is_empty() {
        return Ok(());
    }
    // ⚠️ İNDİRME SEMAFORUNU KULLANMA. Ölçümde 9 şarkının adresi 16 sn sürdü;
    // aynı semaforu paylaşsaydı bu süre boyunca prefetch (gerçek indirme)
    // bloke olurdu ve kullanıcı şarkı geçtiğinde beklerdi. Isıtmanın kendi
    // sınırı var: aynı anda tek tur (üst üste yığılmasın).
    let _permit = prewarm_semaphore().acquire().await;
    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        ytdlp::prewarm_urls(&cache, &source_ids);
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoudnessResult {
    pub lufs: f64,
    pub peak_db: f64,
}

/// Önbellekteki ses dosyasının yüksekliğini ölçer (şarkılar arası seviye
/// eşitleme için). Dosya inmemişse hata döner — çağıran taraf sessizce geçer.
#[tauri::command]
pub async fn measure_loudness(
    app: AppHandle,
    source_id: String,
) -> Result<LoudnessResult, String> {
    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;
    let (lufs, peak_db) =
        tauri::async_runtime::spawn_blocking(move || ytdlp::measure_loudness(&cache, &source_id))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    Ok(LoudnessResult { lufs, peak_db })
}

/// Tarz denetimi için şarkının enerji özellikleri; dosya inmemişse null.
#[tauri::command]
pub async fn measure_features(
    app: AppHandle,
    source_id: String,
) -> Result<Option<crate::features::Features>, String> {
    let cache = audio_cache_dir(&app).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || ytdlp::measure_features(&cache, &source_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioStatus {
    position_ms: u64,
    duration_ms: u64,
    playing: bool,
    track_id: Option<String>,
}

/// Anlık oynatma durumunu döndürür (UI yeniden bağlandığında senkron için).
#[tauri::command]
pub fn audio_status(audio: State<'_, AudioHandle>) -> AudioStatus {
    let s = &audio.shared;
    AudioStatus {
        position_ms: s.position_ms.load(Ordering::Relaxed),
        duration_ms: s.duration_ms.load(Ordering::Relaxed),
        playing: s.playing.load(Ordering::Relaxed),
        // Zehirlenmiş mutex'te `unwrap()` PANİKLER; durum sorgusu her saniye
        // çağrılıyor → tek panik zincirleme hataya dönerdi.
        track_id: s.track_id.lock().ok().and_then(|g| g.clone()),
    }
}

#[tauri::command]
pub fn audio_play(audio: State<'_, AudioHandle>) {
    audio.send(AudioCmd::Play);
}

#[tauri::command]
pub fn audio_pause(audio: State<'_, AudioHandle>) {
    audio.send(AudioCmd::Pause);
}

#[tauri::command]
pub fn audio_stop(audio: State<'_, AudioHandle>) {
    audio.send(AudioCmd::Stop);
}

#[tauri::command]
pub fn audio_seek(audio: State<'_, AudioHandle>, ms: u64) {
    audio.send(AudioCmd::Seek(ms));
}

#[tauri::command]
pub fn audio_set_volume(audio: State<'_, AudioHandle>, volume: f32) {
    audio.send(AudioCmd::SetVolume(volume));
}

/// Çalan parçanın eşitleme kazancı (ayar çalarken açılıp kapatılınca).
#[tauri::command]
pub fn audio_set_gain(audio: State<'_, AudioHandle>, gain: f32) {
    audio.send(AudioCmd::SetGain(gain));
}

/// Ekolayzer ayarını ses motoruna iter (cihaza özel; senkronlanmaz).
/// Çalan parça dahil tüm kaynaklar bir sonraki tamponda yeni ayarı alır.
#[tauri::command]
pub fn audio_set_eq(
    audio: State<'_, AudioHandle>,
    enabled: bool,
    preamp_db: f32,
    gains_db: [f32; 5],
) {
    audio.eq.set(crate::eq::EqParams { enabled, preamp_db, gains_db });
}

/// Canlı seviye olayını (`audio-levels`, ~30 Hz) aç/kapat. Arayüz yalnız
/// pencere görünür, çalıyor ve bir görsel gerçekten istiyorken açar.
#[tauri::command]
pub fn audio_set_levels(audio: State<'_, AudioHandle>, on: bool) {
    audio.levels_wanted.store(on, Ordering::Relaxed);
}

// --- yt-dlp çalışma-anı güncellemesi (eski sidecar'ı geçersiz kılar) ---

/// Güncel yt-dlp ikilisinin tutulduğu dizin (app_config/bin). resolve_bin
/// (ytdlp.rs) bu dizini RESONANCE_YTDLP_DIR env'inden okuyup sidecar'dan önce
/// kullanır.
pub fn ytdlp_bin_dir(app: &AppHandle) -> anyhow::Result<PathBuf> {
    let dir = app.path().app_config_dir()?.join("bin");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn ytdlp_target_name() -> &'static str {
    if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    }
}

// ═══ UYGULAMA GÜNCELLEMESİ ════════════════════════════════════════════════
// ⭐ v1.9.2: GitHub'daki yeni sürümü kendisi bulur, indirir, kurar.
//
// ⚠️ İKİ ŞART VAR, ikisi de kolay unutuluyor:
//  1. CI imzalı üretmeli (`TAURI_SIGNING_PRIVATE_KEY` gizli anahtarı) — imza
//     yoksa `latest.json` üretilmez ve istemci güncellemeyi REDDEDER.
//  2. Release TASLAK OLMAMALI — `releases/latest/download/latest.json` yalnız
//     YAYIMLANMIŞ sürümde çalışır (bu yüzden workflow'da `releaseDraft: false`).

/// Yeni sürüm var mı? Varsa sürüm numarasını döndürür.
#[tauri::command]
pub async fn check_app_update(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await {
        Ok(Some(u)) => {
            log::info!("yeni sürüm bulundu: {}", u.version);
            Ok(Some(u.version))
        }
        Ok(None) => Ok(None),
        Err(e) => {
            // Ağ yoksa ya da sürüm henüz yayımlanmadıysa bu NORMAL bir durum;
            // kullanıcıyı hata toast'ıyla rahatsız etmeye değmez.
            log::info!("güncelleme kontrolü yapılamadı: {e}");
            Err(e.to_string())
        }
    }
}

#[derive(serde::Serialize)]
pub struct AppUpdateInfo {
    version: String,
    current: String,
    notes: Option<String>,
}

/// ⭐ Güncelleme penceresi için ayrıntı (v1.9.8): yeni sürüm, kurulu sürüm ve
/// sürüm notu. Yoksa / denetlenemezse `None` (ağ yokken açılışı bozmasın).
#[tauri::command]
pub async fn app_update_info(app: AppHandle) -> Result<Option<AppUpdateInfo>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await {
        Ok(Some(u)) => {
            log::info!("yeni sürüm bulundu: {} (kurulu {})", u.version, u.current_version);
            Ok(Some(AppUpdateInfo {
                version: u.version.clone(),
                current: u.current_version.clone(),
                notes: u.body.clone(),
            }))
        }
        Ok(None) => Ok(None),
        Err(e) => {
            log::info!("güncelleme kontrolü yapılamadı: {e}");
            Ok(None)
        }
    }
}

/// Güncellemeyi indirir, kurar ve uygulamayı yeniden başlatır.
#[tauri::command]
pub async fn install_app_update(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Err("güncelleme bulunamadı".into());
    };
    let mut downloaded = 0usize;
    let app_progress = app.clone();
    update
        .download_and_install(
            |chunk, total| {
                downloaded += chunk;
                // Güncelleme penceresindeki ilerleme çubuğu için.
                let _ = app_progress.emit(
                    "update-progress",
                    serde_json::json!({ "downloaded": downloaded, "total": total }),
                );
                if let Some(t) = total {
                    log::debug!("güncelleme indiriliyor: {downloaded}/{t}");
                }
            },
            || log::info!("güncelleme indirildi, kuruluyor"),
        )
        .await
        .map_err(|e| e.to_string())?;
    log::info!("güncelleme kuruldu, uygulama yeniden başlatılıyor");
    app.restart();
}

/// Bekleyen güncelleme dosyasının yolu (bkz. `update_ytdlp`).
fn pending_ytdlp_path(dir: &std::path::Path) -> PathBuf {
    dir.join(format!("{}.new", ytdlp_target_name()))
}

/// Uygulamanın yönettiği yt-dlp'nin yolu: bu platformda klasör sürümü varsa
/// o, yoksa tek dosya. Açılıştaki "güncelleme gerekli mi?" denetimi kullanır.
/// Dönüş: (çalıştırılabilir, yaşına bakılacak damga dosyası). Klasör
/// sürümünde damga `VERSION`: zip'ten çıkan dosyaların zamanı güvenilmez ve
/// "zaten güncel" denetimi yalnız damgayı tazeler.
pub fn managed_ytdlp_exe(dir: &std::path::Path) -> (PathBuf, PathBuf) {
    match ytdlp::ytdlp_dist_exe_name() {
        Some(n) => {
            let d = dir.join(ytdlp::YTDLP_DIST_DIR);
            (d.join(n), d.join("VERSION"))
        }
        None => {
            let exe = dir.join(ytdlp_target_name());
            (exe.clone(), exe)
        }
    }
}

/// AÇILIŞTA çağrılır: bekleyen bir yt-dlp güncellemesi varsa devreye alır.
///
/// Bu an, dosyanın kullanımda OLMADIĞI tek güvenli an — henüz hiçbir arama,
/// ısıtma ya da indirme başlamadı. (Windows'ta çalışan exe değiştirilemez.)
pub fn apply_pending_ytdlp(app: &AppHandle) {
    let Ok(dir) = ytdlp_bin_dir(app) else { return };
    // Klasör sürümü: `yt-dlp-dist.new` → `yt-dlp-dist`.
    let dist = dir.join(ytdlp::YTDLP_DIST_DIR);
    let old = dir.join(format!("{}.old", ytdlp::YTDLP_DIST_DIR));
    let _ = std::fs::remove_dir_all(&old); // önceki değişimden kalan
    let pending_dist = dir.join(format!("{}.new", ytdlp::YTDLP_DIST_DIR));
    if pending_dist.exists() {
        let _ = std::fs::rename(&dist, &old);
        match std::fs::rename(&pending_dist, &dist) {
            Ok(()) => {
                let _ = std::fs::remove_dir_all(&old);
                log::info!("bekleyen yt-dlp güncellemesi devreye alındı (klasör)");
                paths::lift_suspensions();
            }
            Err(e) => {
                let _ = std::fs::rename(&old, &dist);
                log::warn!("bekleyen yt-dlp güncellemesi uygulanamadı: {e}");
            }
        }
    }
    let pending = pending_ytdlp_path(&dir);
    if !pending.exists() {
        return;
    }
    let dest = dir.join(ytdlp_target_name());
    if dest.exists() {
        let _ = std::fs::remove_file(&dest);
    }
    match std::fs::rename(&pending, &dest) {
        Ok(()) => {
            log::info!("bekleyen yt-dlp güncellemesi devreye alındı");
            paths::lift_suspensions();
        }
        Err(e) => log::warn!("bekleyen yt-dlp güncellemesi uygulanamadı: {e}"),
    }
}

/// GitHub'dan en güncel yt-dlp'yi indirip app_config/bin'e yazar. Bir sonraki
/// arama/indirme bunu kullanır. İndirilen sürüm metnini döndürür.
#[tauri::command]
pub async fn update_ytdlp(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<String> {
        let dir = ytdlp_bin_dir(&app)?;
        if let Some(exe_name) = ytdlp::ytdlp_dist_exe_name() {
            return install_ytdlp_dist(&dir, exe_name);
        }
        let url = if cfg!(windows) {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
        } else if cfg!(target_os = "macos") {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos"
        } else {
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"
        };
        let dest = dir.join(ytdlp_target_name());

        let client = reqwest::blocking::Client::builder()
            .user_agent("Resonance")
            .timeout(std::time::Duration::from_secs(120))
            .build()?;
        let bytes = client.get(url).send()?.error_for_status()?.bytes()?;
        if bytes.len() < 1_000_000 {
            anyhow::bail!("İndirilen dosya beklenenden küçük ({} B)", bytes.len());
        }
        // Önce geçici dosyaya yaz, sonra taşı (kısmi indirme bozmasın).
        let tmp = dir.join("yt-dlp.download");
        std::fs::write(&tmp, &bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
        }
        // ⚠️⚠️ WINDOWS: ÇALIŞAN BİR .exe SİLİNEMEZ/DEĞİŞTİRİLEMEZ.
        //
        // ÖLÇÜLDÜ (kullanıcının makinesi): yt-dlp 2026.06.09'da kalmıştı, oysa
        // güncel sürüm 2026.08.19 — yani haftalık otomatik güncelleme 10
        // haftadır SESSİZCE başarısız oluyordu. Sebep: güncelleme açılışta
        // çalışıyor ve tam o sırada adres ısıtma da yt-dlp süreçleri
        // başlatıyor; kullanımdaki dosya değiştirilemiyor. Eskiyen yt-dlp,
        // Windows'ta "hiçbir şarkı açılmıyor" tablosunun bir numaralı sebebi.
        //
        // Çözüm: değiştiremezsek dosyayı `<ad>.new` olarak BEKLETİYORUZ;
        // bir sonraki açılışta (henüz hiçbir yt-dlp süreci yokken) devreye
        // giriyor (`apply_pending_ytdlp`).
        for attempt in 0..5 {
            if dest.exists() {
                let _ = std::fs::remove_file(&dest);
            }
            match std::fs::rename(&tmp, &dest) {
                Ok(()) => break,
                Err(e) => {
                    if attempt == 4 {
                        let pending = pending_ytdlp_path(&dir);
                        let _ = std::fs::remove_file(&pending);
                        if std::fs::rename(&tmp, &pending).is_ok() {
                            log::warn!("yt-dlp kullanımda ({e}) — bir sonraki açılışta devreye girecek");
                            return Ok("bir sonraki açılışta devreye girecek".to_string());
                        }
                        let _ = std::fs::remove_file(&tmp);
                        anyhow::bail!("yt-dlp değiştirilemedi (kullanımda): {e}");
                    }
                    std::thread::sleep(std::time::Duration::from_millis(600));
                }
            }
        }
        log::info!("yt-dlp güncellendi: {}", dest.display());

        // Sürümü öğren (kısa).
        // ⚠️ Windows: bu çağrı `no_window` almadığı için güncelleme sırasında
        // ekrana bir konsol penceresi fırlıyordu.
        let mut vc = std::process::Command::new(&dest);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            vc.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let ver = vc
            .arg("--version")
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        Ok(ver)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
    .inspect(|_| paths::lift_suspensions())
}

/// ⭐ yt-dlp KLASÖR SÜRÜMÜNÜ kurar (v1.9.3).
///
/// NEDEN: tek dosyalık yt-dlp (PyInstaller "onefile") HER çalıştırmada
/// kendini geçici klasöre açıyor. ÖLÇÜLDÜ (Mac, 2026.08.19): `--version`
/// 5.9 sn, bir arama 7.4 sn; aynı sürümün klasör hâli 0.33 sn / 2.0 sn.
/// Uygulama şarkı başına birkaç yt-dlp çağrısı yapıyor (adres çözümü, ısıtma,
/// radyo) → Homebrew'u olmayan her makine (Windows dahil) şarkı başına
/// saniyelerce boşuna bekliyordu.
///
/// Güvenli değişim: geçici klasöre aç → çalıştığını doğrula → eskisini kenara
/// al → yenisini yerine koy. Windows'ta çalışan yt-dlp klasörü taşınamaz →
/// `yt-dlp-dist.new` olarak bekletilir, açılışta devreye girer.
fn install_ytdlp_dist(dir: &std::path::Path, exe_name: &str) -> anyhow::Result<String> {
    let asset = if cfg!(target_os = "macos") { "yt-dlp_macos.zip" } else { "yt-dlp_win.zip" };
    let url = format!("https://github.com/yt-dlp/yt-dlp/releases/latest/download/{asset}");
    // Zaten en güncel mi? Arşiv 18-54 MB; haftalık denetimde her seferinde
    // indirmek boşa bant genişliği. `releases/latest` yönlendirmesinin
    // hedefi etiketi (= sürümü) söyler, gövde indirilmez.
    let stamp = dir.join(ytdlp::YTDLP_DIST_DIR).join("VERSION");
    if let Ok(installed) = std::fs::read_to_string(&stamp) {
        let latest = reqwest::blocking::Client::builder()
            .user_agent("Resonance")
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(20))
            .build()?
            .get("https://github.com/yt-dlp/yt-dlp/releases/latest")
            .send()
            .ok()
            .and_then(|r| {
                r.headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|l| l.rsplit('/').next())
                    .map(|t| t.to_string())
            });
        if latest.as_deref() == Some(installed.trim()) {
            // Damgayı tazele → açılıştaki yaş denetimi bir hafta susar.
            let _ = std::fs::write(&stamp, installed.trim());
            log::info!("yt-dlp zaten güncel: {}", installed.trim());
            return Ok(installed.trim().to_string());
        }
    }

    let client = reqwest::blocking::Client::builder()
        .user_agent("Resonance")
        .timeout(std::time::Duration::from_secs(600))
        .build()?;
    let bytes = client.get(&url).send()?.error_for_status()?.bytes()?;
    if bytes.len() < 5_000_000 {
        anyhow::bail!("İndirilen arşiv beklenenden küçük ({} B)", bytes.len());
    }

    let tmp = dir.join(format!("{}.tmp", ytdlp::YTDLP_DIST_DIR));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp)?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes.as_ref()))?;
    // `extract` yol kaçışlarını (../) reddeder ve Unix izinlerini korur.
    archive.extract(&tmp)?;
    let exe = tmp.join(exe_name);
    if !exe.is_file() {
        let _ = std::fs::remove_dir_all(&tmp);
        anyhow::bail!("arşivde {exe_name} yok");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755))?;
    }

    // Çalışıyor mu? (İlk çalıştırma macOS'ta güvenlik taraması yüzünden
    // birkaç saniye sürebilir — arka planda, bir kez.)
    let mut vc = std::process::Command::new(&exe);
    vc.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        vc.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = vc.output()?;
    let ver = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() || ver.is_empty() {
        let _ = std::fs::remove_dir_all(&tmp);
        anyhow::bail!("indirilen yt-dlp çalışmadı");
    }
    // `resolve_bin` sürümü buradan okur — yavaş ikiliyi hiç çalıştırmadan seçer.
    std::fs::write(tmp.join("VERSION"), &ver)?;

    let dist = dir.join(ytdlp::YTDLP_DIST_DIR);
    let old = dir.join(format!("{}.old", ytdlp::YTDLP_DIST_DIR));
    let _ = std::fs::remove_dir_all(&old);
    let moved_old = !dist.exists() || std::fs::rename(&dist, &old).is_ok();
    if moved_old && std::fs::rename(&tmp, &dist).is_ok() {
        let _ = std::fs::remove_dir_all(&old);
        // Eski tek dosyalık kopya artık gereksiz (37 MB) ve yanlışlıkla
        // seçilmesin. Windows'ta kullanımdaysa silinemez, sorun değil.
        let _ = std::fs::remove_file(dir.join(ytdlp_target_name()));
        log::info!("yt-dlp klasör sürümü kuruldu: {ver}");
        return Ok(ver);
    }
    if moved_old && old.exists() {
        let _ = std::fs::rename(&old, &dist); // geri al
    }
    let pending = dir.join(format!("{}.new", ytdlp::YTDLP_DIST_DIR));
    let _ = std::fs::remove_dir_all(&pending);
    std::fs::rename(&tmp, &pending)?;
    log::warn!("yt-dlp kullanımda — yeni sürüm ({ver}) bir sonraki açılışta devreye girecek");
    Ok(format!("{ver} (bir sonraki açılışta devreye girecek)"))
}

/// Uygulama log dosyasının son satırlarını döndürür (Ayarlar → Hata Günlüğü).
#[tauri::command]
pub fn read_log(app: AppHandle, lines: Option<usize>) -> Result<String, String> {
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    let mut logs: Vec<PathBuf> = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("log"))
        .collect();
    logs.sort();
    let path = logs
        .last()
        .ok_or_else(|| "Henüz log dosyası yok.".to_string())?;
    let content = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let n = lines.unwrap_or(300);
    let all: Vec<&str> = content.lines().collect();
    let start = all.len().saturating_sub(n);
    Ok(all[start..].join("\n"))
}

#[derive(serde::Serialize)]
pub struct VideoMeta {
    pub id: String,
    pub title: String,
    pub author: String,
    pub thumbnail: Option<String>,
}

/// YouTube oEmbed ile video başlığı/kanalı/kapağı (anahtarsız, ~0.2 sn).
///
/// Senkronda parçası hiç gelmeyen liste üyelikleri için açılan YER TUTUCU
/// parçaların adını doldurmak için (v1.9.3). Başarısız olanlar (silinmiş /
/// özel video) listede yer almaz.
#[tauri::command]
pub async fn youtube_oembed(ids: Vec<String>) -> Result<Vec<VideoMeta>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let client = reqwest::blocking::Client::builder()
            .user_agent("Mozilla/5.0 Resonance")
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|e| e.to_string())?;
        let ids: Vec<String> = ids
            .into_iter()
            .filter(|id| id.len() == 11 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .take(400)
            .collect();
        let out = std::sync::Mutex::new(Vec::new());
        for chunk in ids.chunks(6) {
            std::thread::scope(|s| {
                for id in chunk {
                    let client = &client;
                    let out = &out;
                    s.spawn(move || {
                        let url = format!(
                            "https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v={id}"
                        );
                        let Ok(r) = client.get(&url).send() else { return };
                        if !r.status().is_success() {
                            return;
                        }
                        let Ok(v) = r.json::<serde_json::Value>() else { return };
                        let title = v["title"].as_str().unwrap_or("").trim().to_string();
                        if title.is_empty() {
                            return;
                        }
                        let author = v["author_name"]
                            .as_str()
                            .unwrap_or("")
                            .trim_end_matches(" - Topic")
                            .trim()
                            .to_string();
                        out.lock().unwrap_or_else(|e| e.into_inner()).push(VideoMeta {
                            id: id.clone(),
                            title,
                            author,
                            thumbnail: Some(format!("https://i.ytimg.com/vi/{id}/mqdefault.jpg")),
                        });
                    });
                }
            });
        }
        Ok(out.into_inner().unwrap_or_else(|e| e.into_inner()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// JS tarafındaki önemli uyarı/hataları uygulama log dosyasına yazar.
///
/// NEDEN (v1.9.3): senkron hataları yalnız webview konsoluna gidiyordu; log
/// dosyasında hiç görünmüyordu. Windows'ta "liste eksik" gibi sorunlar bu
/// yüzden teşhis edilemiyordu.
#[tauri::command]
pub fn log_from_js(level: String, message: String) {
    let msg: String = message.chars().take(2000).collect();
    match level.as_str() {
        "error" => log::error!("[js] {msg}"),
        _ => log::warn!("[js] {msg}"),
    }
}

#[cfg(test)]
mod lyrics_tests {
    use super::pick_lyrics;
    use serde_json::json;

    #[test]
    fn picks_version_closest_to_playing_duration() {
        let items = vec![
            json!({"duration": 250.0, "syncedLyrics": "[00:20.00] live", "plainLyrics": "a"}),
            json!({"duration": 214.0, "syncedLyrics": "[00:05.00] album", "plainLyrics": "b"}),
            json!({"duration": 300.0, "plainLyrics": "only plain"}),
        ];
        let l = pick_lyrics(&items, 215_000);
        assert_eq!(l.synced.as_deref(), Some("[00:05.00] album"));
        assert_eq!(l.lyrics_ms, 214_000);
    }

    #[test]
    fn falls_back_to_plain_when_no_synced() {
        let items = vec![json!({"duration": 200.0, "plainLyrics": "words"})];
        let l = pick_lyrics(&items, 200_000);
        assert!(l.synced.is_none());
        assert_eq!(l.plain.as_deref(), Some("words"));
    }
}
