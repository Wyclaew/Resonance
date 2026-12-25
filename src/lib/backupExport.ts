import { getDb } from "./db";
import { isSyncedSetting } from "./sync/engine";

// Yedek JSON'u TEK YERDE üretilir: Ayarlar → "Yedeği dışa aktar" ve buluta
// otomatik yedek (cloudBackup.ts) aynı biçimi kullanır → içe aktarma
// (backup.ts) ikisini de tanır.
//
// ⚠️ `deleted = 0` ŞART: tombstone satırlar da yedeğe girerse içe aktarma
// onları diriltir (silinen listeler geri gelir).
//
// ⛔ AYARLAR SÜZÜLÜR: `settings` tablosunda Spotify gizli anahtarı, tarayıcı
// seçimi ve cihaz durumu da var. Yedek buluta ve başkalarına gidebildiği için
// yalnız senkronlanan (beyaz listedeki) ayarlar yazılır.
export async function buildBackupJson(): Promise<string> {
  const db = await getDb();
  const [
    playlists,
    playlistTracks,
    tracks,
    votes,
    playHistory,
    artistPrefs,
    blockedArtists,
    settings,
  ] = await Promise.all([
    db.select("SELECT * FROM playlists WHERE deleted = 0"),
    db.select("SELECT * FROM playlist_tracks WHERE deleted = 0"),
    db.select("SELECT * FROM tracks"),
    db.select("SELECT * FROM votes WHERE deleted = 0"),
    db.select("SELECT * FROM play_history"),
    db.select("SELECT * FROM artist_prefs WHERE deleted = 0"),
    db.select("SELECT * FROM blocked_artists WHERE deleted = 0"),
    db.select<{ key: string }[]>("SELECT * FROM settings WHERE deleted = 0"),
  ]);
  return JSON.stringify({
    version: 1,
    exportedAt: Date.now(),
    playlists,
    playlistTracks,
    tracks,
    votes,
    playHistory,
    artistPrefs,
    blockedArtists,
    settings: settings.filter((s) => isSyncedSetting(s.key)),
  });
}
