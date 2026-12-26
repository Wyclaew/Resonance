// VERİTABANI KORUMASI: yedek alma, geri yükleme ve migration öncesi yedek.
//
// ⛔ NEDEN AYRI MODÜL: SQLite WAL kipinde çalışıyor. Yeni yazımlar bir süre
// `resonance.db-wal` dosyasında durur. Eski kod yalnız ana dosyayı
// kopyalıyordu:
//  • yedek EKSİK çıkıyordu (WAL'daki son yazımlar yok),
//  • geri yükleme ETKİSİZ kalabiliyordu (eski WAL, yeni dosyanın üstüne
//    yeniden uygulanıyordu).
//
// Çözüm:
//  • Yedek `VACUUM INTO` ile alınır: SQLite tutarlı ve tek dosyalık bir kopya
//    üretir. Kopya `integrity_check`ten geçmeden yedek adını almaz.
//  • Geri yükleme iki adımlıdır. Seçilen yedek önce doğrulanıp kenara konur;
//    asıl değişim uygulama YENİDEN AÇILIRKEN, SQL eklentisi veritabanına hiç
//    dokunmadan yapılır (`-wal` ve `-shm` da silinir).
//  • Bekleyen migration varsa önce otomatik yedek alınır.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use sqlx::sqlite::{SqliteConnectOptions, SqliteConnection};
use sqlx::{ConnectOptions, Connection};

const DB_FILE: &str = "resonance.db";
const PENDING_FILE: &str = "resonance.db.restore";
const BACKUP_DIR: &str = "backups";
/// Tutulan yedek sayısı. En yeni migration yedeği bu sayının dışında korunur.
const KEEP: usize = 12;

pub fn db_file(cfg: &Path) -> PathBuf {
    cfg.join(DB_FILE)
}

pub fn backup_dir(cfg: &Path) -> PathBuf {
    cfg.join(BACKUP_DIR)
}

/// `dosya.db` → `dosya.db-wal` gibi yan dosya yolu.
fn sidecar(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

async fn open(path: &Path) -> anyhow::Result<SqliteConnection> {
    SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .busy_timeout(Duration::from_secs(10))
        .connect()
        .await
        .with_context(|| format!("veritabanı açılamadı: {}", path.display()))
}

/// Dosya sağlam bir Resonance veritabanı mı?
async fn verify(path: &Path) -> anyhow::Result<()> {
    let mut c = open(path).await?;
    let state: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&mut c)
        .await
        .context("bütünlük denetimi çalışmadı")?;
    let known: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master
          WHERE type = 'table' AND name IN ('tracks', 'playlists', 'votes')",
    )
    .fetch_one(&mut c)
    .await?;
    c.close().await?;
    anyhow::ensure!(state == "ok", "dosya bozuk: {state}");
    anyhow::ensure!(known == 3, "bu bir Resonance veritabanı değil");
    Ok(())
}

/// Çalışan veritabanının tutarlı kopyasını `dest`e yazar (WAL dahil).
async fn snapshot(db: &Path, dest: &Path) -> anyhow::Result<()> {
    let tmp = sidecar(dest, ".tmp");
    let _ = std::fs::remove_file(&tmp);
    let target = tmp
        .to_str()
        .context("yedek yolu okunamadı (geçersiz karakter)")?
        .to_owned();
    let mut c = open(db).await?;
    let made = sqlx::query("VACUUM INTO ?1")
        .bind(target)
        .execute(&mut c)
        .await;
    c.close().await?;
    let checked = match made {
        Ok(_) => verify(&tmp).await,
        Err(e) => Err(e.into()),
    };
    if let Err(e) = checked {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.context("yedek alınamadı"));
    }
    std::fs::rename(&tmp, dest)?;
    Ok(())
}

/// Yedek adı `resonance-<sn>.db`; migration öncesi alınan `resonance-<sn>-v12.db`.
fn is_backup(name: &str) -> bool {
    name.starts_with("resonance-") && name.ends_with(".db")
}
fn is_migration_backup(name: &str) -> bool {
    is_backup(name) && name.contains("-v")
}

pub fn prune(bdir: &Path) {
    let mut names: Vec<String> = std::fs::read_dir(bdir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| is_backup(n))
        .collect();
    names.sort(); // zaman damgalı ada göre artan
    let protected = names.iter().rev().find(|n| is_migration_backup(n)).cloned();
    let excess = names.len().saturating_sub(KEEP);
    for n in names
        .iter()
        .filter(|n| Some(*n) != protected.as_ref())
        .take(excess)
    {
        let _ = std::fs::remove_file(bdir.join(n));
    }
}

/// Aynı saniyede iki yedek alınırsa ikincisi birinciyi ezmesin.
fn free_path(bdir: &Path, tag: &str) -> PathBuf {
    let mut secs = epoch_secs();
    loop {
        let p = bdir.join(format!("resonance-{secs}{tag}.db"));
        if !p.exists() {
            return p;
        }
        secs += 1;
    }
}

async fn backup_tagged(cfg: &Path, tag: &str) -> anyhow::Result<PathBuf> {
    let db = db_file(cfg);
    anyhow::ensure!(db.exists(), "Veritabanı bulunamadı");
    let bdir = backup_dir(cfg);
    std::fs::create_dir_all(&bdir)?;
    let dest = free_path(&bdir, tag);
    snapshot(&db, &dest).await?;
    prune(&bdir);
    Ok(dest)
}

pub async fn backup(cfg: &Path) -> anyhow::Result<PathBuf> {
    backup_tagged(cfg, "").await
}

/// Seçilen yedeği doğrular ve bir sonraki açılışta uygulanmak üzere hazırlar.
pub async fn stage_restore(cfg: &Path, chosen: &Path) -> anyhow::Result<()> {
    // Yol arayüzden geliyor: yalnız yedek klasöründeki dosyalar kabul edilir.
    let bdir = backup_dir(cfg).canonicalize().context("yedek klasörü yok")?;
    let src = chosen.canonicalize().context("yedek bulunamadı")?;
    anyhow::ensure!(
        src.parent() == Some(bdir.as_path()),
        "yedek, yedek klasöründe değil"
    );
    let pending = cfg.join(PENDING_FILE);
    let tmp = sidecar(&pending, ".tmp");
    // Doğrulama kopyada yapılır: yedeğin kendisi açılıp değişmesin.
    std::fs::copy(&src, &tmp)?;
    if let Err(e) = verify(&tmp).await {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, &pending)?;
    Ok(())
}

/// Bekleyen geri yüklemeyi uygular. SQL eklentisi bağlanmadan ÖNCE çağrılmalı.
async fn apply_pending_restore(cfg: &Path) -> anyhow::Result<bool> {
    let pending = cfg.join(PENDING_FILE);
    if !pending.exists() {
        return Ok(false);
    }
    verify(&pending).await?;
    let db = db_file(cfg);
    if db.exists() {
        // Geri yükleme de geri alınabilsin. Mevcut dosya bozuksa yedek
        // alınamaz; o zaman ham dosyalar kenara taşınır, silinmez.
        if let Err(e) = backup(cfg).await {
            log::warn!("geri yükleme öncesi yedek alınamadı, dosya kenara alınıyor: {e:#}");
            let aside = cfg.join(format!("resonance-bozuk-{}.db", epoch_secs()));
            std::fs::copy(&db, &aside)?;
            let wal = sidecar(&db, "-wal");
            if wal.exists() {
                std::fs::copy(&wal, sidecar(&aside, "-wal"))?;
            }
        }
    }
    for s in ["-wal", "-shm"] {
        let p = sidecar(&db, s);
        if p.exists() {
            std::fs::remove_file(&p)?;
        }
    }
    std::fs::rename(&pending, &db)?;
    Ok(true)
}

/// Veritabanında uygulanmış son migration (hiç yoksa 0).
async fn applied_version(db: &Path) -> anyhow::Result<i64> {
    let mut c = open(db).await?;
    let has: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'",
    )
    .fetch_one(&mut c)
    .await?;
    let v = if has == 0 {
        0
    } else {
        sqlx::query_scalar::<_, Option<i64>>("SELECT MAX(version) FROM _sqlx_migrations")
            .fetch_one(&mut c)
            .await?
            .unwrap_or(0)
    };
    c.close().await?;
    Ok(v)
}

async fn backup_before_migration(cfg: &Path, latest: i64) -> anyhow::Result<Option<PathBuf>> {
    let db = db_file(cfg);
    if !db.exists() {
        return Ok(None);
    }
    let have = applied_version(&db).await?;
    if have == 0 || have >= latest {
        return Ok(None);
    }
    backup_tagged(cfg, &format!("-v{have}")).await.map(Some)
}

/// Açılışta, SQL eklentisinden önce bir kez çalışır.
pub async fn prepare(cfg: &Path, latest_migration: i64) {
    match apply_pending_restore(cfg).await {
        Ok(true) => log::info!("yedek geri yüklendi"),
        Ok(false) => {}
        Err(e) => log::error!("geri yükleme uygulanamadı: {e:#}"),
    }
    match backup_before_migration(cfg, latest_migration).await {
        Ok(Some(p)) => log::info!("migration öncesi yedek: {}", p.display()),
        Ok(None) => {}
        Err(e) => log::error!("migration öncesi yedek alınamadı: {e:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(name: &str) -> Self {
            let p = std::env::temp_dir().join(format!("resonance-guard-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&p);
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// WAL kipinde, son yazımı yalnız WAL'da duran sentetik veritabanı.
    /// Dönen bağlantı açık kaldıkça WAL ana dosyaya işlenmez.
    async fn live_db(cfg: &Path, titles: &[&str]) -> SqliteConnection {
        let mut c = SqliteConnectOptions::new()
            .filename(db_file(cfg))
            .create_if_missing(true)
            .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal)
            .connect()
            .await
            .unwrap();
        sqlx::raw_sql(
            "PRAGMA wal_autocheckpoint = 0;
             CREATE TABLE tracks (id TEXT PRIMARY KEY);
             CREATE TABLE playlists (id TEXT);
             CREATE TABLE votes (id TEXT);
             CREATE TABLE _sqlx_migrations (version BIGINT PRIMARY KEY);
             INSERT INTO _sqlx_migrations VALUES (12);",
        )
        .execute(&mut c)
        .await
        .unwrap();
        for t in titles {
            add(&mut c, t).await;
        }
        c
    }
    async fn add(c: &mut SqliteConnection, id: &str) {
        sqlx::query("INSERT INTO tracks VALUES (?1)").bind(id).execute(c).await.unwrap();
    }
    async fn ids(path: &Path) -> Vec<String> {
        let mut c = open(path).await.unwrap();
        let ids = sqlx::query_scalar("SELECT id FROM tracks ORDER BY id").fetch_all(&mut c).await.unwrap();
        c.close().await.unwrap();
        ids
    }
    fn block<F: std::future::Future>(f: F) -> F::Output {
        tauri::async_runtime::block_on(f)
    }

    #[test]
    fn backup_includes_rows_that_live_only_in_the_wal() {
        let d = TempDir::new("wal");
        block(async {
            let _live = live_db(&d.0, &["a", "b"]).await;
            // Ön koşul: eski yöntem (düz kopya) bu satırları gerçekten kaçırıyor.
            let raw = d.0.join("raw.db");
            std::fs::copy(db_file(&d.0), &raw).unwrap();
            assert!(verify(&raw).await.is_err());

            let b = backup(&d.0).await.unwrap();
            assert_eq!(ids(&b).await, ["a", "b"]);
        });
    }

    #[test]
    fn restore_round_trip_ignores_the_old_wal() {
        let d = TempDir::new("restore");
        block(async {
            let mut live = live_db(&d.0, &["old"]).await;
            let b = backup(&d.0).await.unwrap();
            add(&mut live, "new").await;
            stage_restore(&d.0, &b).await.unwrap();
            // A crashed process leaves the database and WAL on disk but the
            // OS releases every file handle. Recreate that exact on-disk
            // state after closing the connection; leaking a live SQLite
            // handle does not simulate a crash on Windows.
            let db = db_file(&d.0);
            let wal = sidecar(&db, "-wal");
            let stale_db = std::fs::read(&db).unwrap();
            let stale_wal = std::fs::read(&wal).unwrap();
            assert!(!stale_wal.is_empty());
            live.close().await.unwrap();
            std::fs::write(&db, &stale_db).unwrap();
            std::fs::write(&wal, &stale_wal).unwrap();
            assert!(wal.exists());

            assert!(apply_pending_restore(&d.0).await.unwrap());
            assert_eq!(ids(&db_file(&d.0)).await, ["old"]);
            // Geri yükleme öncesi durum da yedekte duruyor.
            let mut found = false;
            for e in std::fs::read_dir(backup_dir(&d.0)).unwrap().flatten() {
                found |= ids(&e.path()).await == ["new", "old"];
            }
            assert!(found);
            assert!(!apply_pending_restore(&d.0).await.unwrap());
        });
    }

    #[test]
    fn restore_rejects_corrupt_and_foreign_files() {
        let d = TempDir::new("reject");
        block(async {
            let _live = live_db(&d.0, &["a"]).await;
            std::fs::create_dir_all(backup_dir(&d.0)).unwrap();
            let bad = backup_dir(&d.0).join("resonance-1.db");
            std::fs::write(&bad, b"not a database").unwrap();
            assert!(stage_restore(&d.0, &bad).await.is_err());
            let outside = d.0.join("resonance-2.db");
            std::fs::copy(backup(&d.0).await.unwrap(), &outside).unwrap();
            assert!(stage_restore(&d.0, &outside).await.is_err());
            assert!(!d.0.join(PENDING_FILE).exists());
        });
    }

    #[test]
    fn backs_up_once_before_a_pending_migration() {
        let d = TempDir::new("migrate");
        block(async {
            let _live = live_db(&d.0, &["a"]).await;
            assert!(backup_before_migration(&d.0, 12).await.unwrap().is_none());
            let p = backup_before_migration(&d.0, 13).await.unwrap().unwrap();
            assert!(p.to_string_lossy().ends_with("-v12.db"));
            assert_eq!(ids(&p).await, ["a"]);
        });
    }

    #[test]
    fn prune_keeps_the_latest_migration_backup() {
        let d = TempDir::new("prune");
        std::fs::write(d.0.join("resonance-100-v12.db"), b"").unwrap();
        for i in 0..20 {
            std::fs::write(d.0.join(format!("resonance-{}.db", 200 + i)), b"").unwrap();
        }
        prune(&d.0);
        let n = std::fs::read_dir(&d.0).unwrap().count();
        assert!(d.0.join("resonance-100-v12.db").exists());
        assert!(d.0.join("resonance-219.db").exists());
        assert!(!d.0.join("resonance-200.db").exists());
        assert_eq!(n, KEEP);
    }
}
