// İNDİRİLEN ŞARKILARIN KAPAKLARI — çevrimdışıyken de görünsün.
//
// Kapaklar uzak adresten geliyor; ağ yokken indirilmiş şarkının sesi çalıyor
// ama kapağı boş kalıyordu. Yalnız İNDİRİLENLERİN kapağı saklanır (kapak başına
// ~20 KB). Arayüz önce uzak adresi dener; yüklenemezse buradan ister
// (src/lib/covers.ts), yani çevrimiçi davranış değişmez.

use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tauri::{AppHandle, Manager};

const MAX_BYTES: u64 = 2 * 1024 * 1024;
/// Art arda bu kadar hatada bırakılır: ağ yoktur, sonraki açılışta sürer.
const GIVE_UP_AFTER: u32 = 3;

fn dir(app: &AppHandle) -> anyhow::Result<PathBuf> {
    let d = app.path().app_cache_dir()?.join("covers");
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

/// Dosya adı: adresin sorgusuz hâlinin FNV-1a özeti. YouTube aynı kapağa her
/// seferinde başka bir imza (`?sqp=…&rs=…`) ekliyor; sorgu sayılsaydı aynı
/// kapak defalarca saklanırdı.
fn file_name(url: &str) -> String {
    let base = url.split('?').next().unwrap_or(url);
    let hash = base.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}.img")
}

fn host_allowed(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some_and(|h| {
            ["ytimg.com", "googleusercontent.com", "ggpht.com"]
                .iter()
                .any(|d| h == *d || h.ends_with(&format!(".{d}")))
        })
}

fn download(client: &reqwest::blocking::Client, url: &reqwest::Url) -> anyhow::Result<Vec<u8>> {
    let res = client.get(url.clone()).send()?.error_for_status()?;
    let is_image = res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("image/"));
    anyhow::ensure!(is_image, "resim değil");
    let mut body = Vec::new();
    res.take(MAX_BYTES + 1).read_to_end(&mut body)?;
    anyhow::ensure!(!body.is_empty() && body.len() as u64 <= MAX_BYTES, "boyut uygun değil");
    Ok(body)
}

/// Listede olmayan kapakları siler; silinen dosya sayısını döndürür.
fn prune(dir: &Path, urls: &[String]) -> usize {
    let keep: HashSet<String> = urls.iter().map(|u| file_name(u)).collect();
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| !keep.contains(&*e.file_name().to_string_lossy()))
        .filter(|e| std::fs::remove_file(e.path()).is_ok())
        .count()
}

fn client() -> anyhow::Result<reqwest::blocking::Client> {
    Ok(reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(6))
        .build()?)
}

fn save(client: &reqwest::blocking::Client, url: &reqwest::Url, path: &Path) -> anyhow::Result<()> {
    let body = download(client, url)?;
    // Önce geçici ad: yarım kalan dosya "kapak var" sayılmasın.
    let tmp = path.with_extension("part");
    std::fs::write(&tmp, body)?;
    Ok(std::fs::rename(&tmp, path)?)
}

/// Kapağın diskteki yolu; yoksa indirir, indirilemezse None. BLOKLAR.
/// İndirilenlere ait olmayanları haftalık bakım siler (`cache_covers`, `all`).
#[cfg(target_os = "macos")]
pub fn local_path(app: &AppHandle, raw: &str) -> Option<PathBuf> {
    let path = dir(app).ok()?.join(file_name(raw));
    if !path.exists() {
        let url = reqwest::Url::parse(raw).ok().filter(host_allowed)?;
        save(&client().ok()?, &url, &path).ok()?;
    }
    Some(path)
}

/// Eksik kapakları indirir. `all`: liste indirilenlerin TAMAMI, gerisi silinir.
#[tauri::command]
pub async fn cache_covers(app: AppHandle, urls: Vec<String>, all: bool) -> Result<u32, String> {
    let dir = dir(&app).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        if all {
            prune(&dir, &urls);
        }
        let client = client().map_err(|e| e.to_string())?;
        let (mut saved, mut failed) = (0, 0);
        for raw in &urls {
            let path = dir.join(file_name(raw));
            let Some(url) = reqwest::Url::parse(raw).ok().filter(host_allowed) else {
                continue;
            };
            if path.exists() {
                continue;
            }
            if save(&client, &url, &path).is_ok() {
                saved += 1;
                failed = 0;
            } else {
                failed += 1;
                if failed >= GIVE_UP_AFTER {
                    break;
                }
            }
        }
        Ok(saved)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Saklanan kapağın baytları; yoksa boş yanıt.
#[tauri::command]
pub fn cover_bytes(app: AppHandle, url: String) -> tauri::ipc::Response {
    let bytes = dir(&app)
        .and_then(|d| Ok(std::fs::read(d.join(file_name(&url)))?))
        .unwrap_or_default();
    tauri::ipc::Response::new(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_cover_with_other_signature_shares_a_file() {
        let a = file_name("https://i.ytimg.com/vi/x/hqdefault.jpg?sqp=1&rs=2");
        assert_eq!(a, file_name("https://i.ytimg.com/vi/x/hqdefault.jpg"));
        assert_ne!(a, file_name("https://i.ytimg.com/vi/y/hqdefault.jpg"));
    }

    #[test]
    fn only_cover_hosts_over_https() {
        let ok = |u: &str| host_allowed(&reqwest::Url::parse(u).unwrap());
        assert!(ok("https://i.ytimg.com/vi/x/hq.jpg"));
        assert!(ok("https://yt3.googleusercontent.com/a"));
        assert!(!ok("http://i.ytimg.com/a"));
        assert!(!ok("https://evilytimg.com/a"));
        assert!(!ok("https://127.0.0.1/a"));
    }

    #[test]
    fn prune_keeps_only_listed_covers() {
        let d = std::env::temp_dir().join(format!("resonance-covers-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let keep = "https://i.ytimg.com/vi/a/hq.jpg".to_string();
        std::fs::write(d.join(file_name(&keep)), b"x").unwrap();
        std::fs::write(d.join("eski.img"), b"x").unwrap();
        assert_eq!(prune(&d, std::slice::from_ref(&keep)), 1);
        assert!(d.join(file_name(&keep)).exists());
        std::fs::remove_dir_all(&d).unwrap();
    }
}
