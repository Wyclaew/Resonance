use super::*;
use crate::native_dl::fake_server::{noise_m4a, serve};
use serde_json::json;
use std::sync::mpsc;

/// Paylaşılan durum (yol tablosu, öncelik sayaçları) kullanan testler sırayla.
static SERIAL: Mutex<()> = Mutex::new(());

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("resonance-prep-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn hls_answer_is_not_a_direct_address() {
    let hls = json!({"url": "https://x/index.m3u8", "protocol": "m3u8_native", "vcodec": "avc1"});
    assert!(read_address(&hls).unwrap_err().contains("m3u8_native"));
    assert!(read_address(&json!({"protocol": "https"})).is_err());
}

#[test]
fn direct_audio_and_video_carrying_addresses_are_told_apart() {
    let audio = json!({"url": "https://x/a", "protocol": "https", "vcodec": "none",
        "filesize": 10, "http_headers": {"User-Agent": "ua"}});
    assert_eq!(
        read_address(&audio).unwrap(),
        Address {
            url: "https://x/a".into(),
            user_agent: "ua".into(),
            size: Some(10),
            heavy: false
        }
    );
    // Yalnız tahmini boyut kesin sayılmaz.
    let muxed = json!({"url": "https://x/v", "protocol": "https", "vcodec": "avc1",
        "filesize_approx": 99});
    let a = read_address(&muxed).unwrap();
    assert!(a.heavy && a.size.is_none());
}

#[test]
fn stereo_is_preferred_at_every_quality() {
    for q in ["high", "medium", "low"] {
        let f = format_selector(q);
        let stereo = f.find("[ext=m4a][audio_channels<=?2]").expect(q);
        assert!(stereo < f.find("bestaudio[ext=m4a]/").expect(q), "{f}");
        assert!(f.ends_with("/best") && !f.contains(' '), "{f}");
    }
}

#[test]
fn cookies_route_needs_a_browser() {
    let has = |c| routes(paths::download_key, c, true).iter().any(|r| r.cookies);
    assert!(!has(None) && !has(Some("")) && has(Some("safari")));
}

#[test]
fn video_and_network_faults_stop_early_but_one_embed_refusal_does_not() {
    let (default, embedded) = (&ROUTES[0], &ROUTES[1]);
    let mut f = Faults::default();
    assert!(f.add(embedded, Failure::Video, "Video unavailable".into()).is_ok());
    assert!(f.add(default, Failure::Path, "403".into()).is_ok());
    assert!(f.add(default, Failure::Video, "Private video".into()).is_err());
    // Yaş kısıtı kesin değil: çerezli yol sırada.
    let mut f = Faults::default();
    let age = "Sign in to confirm your age".to_string();
    assert_eq!(classify(&age), Failure::Video);
    assert!(f.add(default, Failure::Video, age).is_ok());
    let mut f = Faults::default();
    assert!(f.add(default, Failure::Network, "getaddrinfo".into()).is_ok());
    assert!(f.add(embedded, Failure::Network, "getaddrinfo".into()).is_err());
}

#[test]
fn background_waits_for_a_play_request() {
    let _s = lock(&SERIAL);
    let play = play_slot();
    let (tx, rx) = mpsc::channel();
    let bg = std::thread::spawn(move || {
        let _slot = background_slot(|| false);
        tx.send(()).unwrap();
    });
    assert!(rx.recv_timeout(Duration::from_millis(300)).is_err(), "arka plan beklemedi");
    drop(play);
    rx.recv_timeout(Duration::from_secs(5)).expect("çalma bitince sıra gelmeliydi");
    bg.join().unwrap();
}

/// Kullanıcı, arka planda sıra bekleyen şarkının KENDİSİNİ isterse bekleme biter
/// (yoksa çalma isteği arka planın kilidinde takılırdı).
#[test]
fn wanted_song_skips_the_background_queue() {
    let _s = lock(&SERIAL);
    let _play = play_slot();
    let _w = Wanted::new("wantedsong1");
    let slot = background_slot(|| is_wanted("wantedsong1"));
    assert!(matches!(slot, Slot::Free));
}

/// Önden çözülmüş adresle yt-dlp HİÇ çalışmaz ve çalma dosya bitmeden başlar.
#[test]
fn warmed_address_streams_and_ends_up_in_the_cache() {
    let _s = lock(&SERIAL);
    let dir = temp_dir("warm");
    let Some(data) = noise_m4a(&dir, ffmpeg()) else { return };
    let (id, len) = ("warmtest001", data.len() as u64);
    native_dl::cache_url(id, &serve(data, None), "t", len);
    let play = Purpose::Play { stream: true };
    let Ok(Prepared::Stream(h)) = prepare_audio(&dir, id, None, play) else {
        panic!("akış bekleniyordu");
    };
    assert!(native_dl::wait_finished(&h));
    assert!(matches!(prepare_audio(&dir, id, None, play), Ok(Prepared::File(_))));
    let _ = std::fs::remove_dir_all(&dir);
}

/// 403 alan önbellek adresi unutulur; yarım kaynak bırakılmaz.
#[test]
fn refused_cached_address_is_forgotten() {
    let _s = lock(&SERIAL);
    let dir = temp_dir("refused");
    let id = "refusedtst1";
    native_dl::cache_url(id, &serve(vec![0; 4096], Some(0)), "t", 4096);
    let job = Job {
        cache_dir: &dir,
        id,
        cookies: None,
        purpose: Purpose::Background,
        t0: Instant::now(),
    };
    assert!(job.try_cached().is_none());
    assert!(native_dl::cached_source(id).is_none());
    assert!(find_src(&dir, id).is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

/// Günlük satırı: kaynak, adres, ilk ses, toplam tek yerde.
#[test]
fn summary_names_every_stage() {
    let s = |ms| Duration::from_millis(ms);
    assert_eq!(
        summary("default", s(4210), Some(s(5020)), s(7800)),
        "kaynak default, adres 4.21 sn, ilk ses 5.02 sn, toplam 7.80 sn"
    );
    assert!(summary("default", s(1), None, s(2)).contains("yok (hazırlık)"));
}

struct Stdout(Instant);

impl log::Log for Stdout {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }
    fn log(&self, r: &log::Record) {
        if r.target().starts_with("resonance") {
            println!("   {:6.2} {}", self.0.elapsed().as_secs_f32(), r.args());
        }
    }
    fn flush(&self) {}
}

/// Zamanlama ölçümü. Ağ ister; yalnız CC-BY video (Big Buck Bunny):
///   BENCH=cold|warm|dead cargo test --lib bench_play -- --ignored --nocapture
#[test]
#[ignore]
fn bench_play() {
    let _ = log::set_boxed_logger(Box::new(Stdout(Instant::now())));
    log::set_max_level(log::LevelFilter::Info);
    let id = "aqz-KE-bpKQ";
    let mode = std::env::var("BENCH").unwrap_or_else(|_| "cold".into());
    let dir = temp_dir(&mode);
    println!("#### {mode}");
    match mode.as_str() {
        "warm" => {
            let t = Instant::now();
            prewarm_urls(&dir, &[id.to_string()]);
            println!("== ısıtma {:.2} sn", t.elapsed().as_secs_f32());
        }
        "dead" => native_dl::cache_url(id, &serve(vec![0; 9000], Some(0)), "x", 9000),
        _ => {}
    }
    let t = Instant::now();
    match prepare_audio(&dir, id, None, Purpose::Play { stream: true }) {
        Ok(Prepared::Stream(h)) => {
            println!("== İLK SES (akış) {:.2} sn", t.elapsed().as_secs_f32());
            let whole = native_dl::wait_finished(&h);
            println!("== akış bitti {:.2} sn, tam={whole}", t.elapsed().as_secs_f32());
        }
        Ok(Prepared::File(_)) => {
            println!("== İLK SES (tam dosya) {:.2} sn", t.elapsed().as_secs_f32())
        }
        Err(e) => println!("== OLMADI {:.2} sn: {e}", t.elapsed().as_secs_f32()),
    }
    std::thread::sleep(Duration::from_millis(100));
    let _ = std::fs::remove_dir_all(&dir);
}
