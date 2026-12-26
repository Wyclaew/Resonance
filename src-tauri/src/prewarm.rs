// ISITMA: sıradaki şarkıların adresini çalma sırası gelmeden çöz.

use super::*;
use std::io::BufRead;
use std::sync::mpsc;

/// Isıtmada üst üste bu kadar kötü adres gelirse tur bırakılır.
const PREWARM_MAX_BAD: u32 = 2;
/// Isıtmada sonuçsuz kalan şarkı bu süre yeniden denenmez.
const PREWARM_RETRY: Duration = Duration::from_secs(10 * 60);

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
    cmd.args(["--extractor-args", route.resolve_args(), "-j", "-f", format_selector(&audio_quality())])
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
