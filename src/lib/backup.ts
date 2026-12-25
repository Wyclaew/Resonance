import { getDb } from "./db";
import { t } from "./i18n";
import { getDeviceId, newUid } from "./device";

// Dışa aktarılan JSON yedeğini içe aktarma (birleştirme).
// Dışa aktarma SettingsView.exportData'da üretilir: tüm tabloların ham satırları.
// İçe aktarma bunları MEVCUT veriyle BİRLEŞTİRİR (silmez):
//   - tracks / playlists / playlist_tracks → ekle veya güncelle (ON CONFLICT)
//   - votes / play_history → çift kayıt eklemeden ekle (olay günlüğü korunur)
//   - artist_prefs / blocked_artists → ekle; yerelde karar varsa DAHA YENİ olan kalır
//   - settings → İÇE AKTARILMAZ (gizli anahtarlar -Spotify secret, çerez- sızmasın)
// Böylece hem kendi yedeğini taşıma hem başkasının listelerini paylaşma çalışır.

type Row = Record<string, unknown>;

interface Backup {
  version: number;
  playlists?: Row[];
  playlistTracks?: Row[];
  tracks?: Row[];
  votes?: Row[];
  playHistory?: Row[];
  artistPrefs?: Row[];
  blockedArtists?: Row[];
  settings?: Row[];
}

export interface ImportResult {
  playlists: number;
  tracks: number;
  links: number;
  votes: number;
  plays: number;
}

function asNum(v: unknown, d = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function asStr(v: unknown): string {
  return v == null ? "" : String(v);
}

export async function importBackup(json: string): Promise<ImportResult> {
  let data: Backup;
  try {
    data = JSON.parse(json) as Backup;
  } catch {
    throw new Error(t("backup.readFailed"));
  }
  if (!data || data.version !== 1 || !Array.isArray(data.tracks)) {
    throw new Error(t("backup.invalid"));
  }

  const db = await getDb();
  const res: ImportResult = { playlists: 0, tracks: 0, links: 0, votes: 0, plays: 0 };
  const now = Date.now();

  // 1) tracks (FK hedefi → playlist_tracks/votes'tan önce)
  for (const t of data.tracks ?? []) {
    if (!t.id) continue;
    await db.execute(
      `INSERT INTO tracks
         (id, source, source_id, title, artist, album, duration_ms, thumbnail, added_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT(id) DO UPDATE SET
         title=excluded.title, artist=excluded.artist, album=excluded.album,
         duration_ms=excluded.duration_ms, thumbnail=excluded.thumbnail,
         updated_at=excluded.updated_at`,
      [
        asStr(t.id),
        asStr(t.source) || "youtube",
        asStr(t.source_id),
        asStr(t.title) || "Bilinmeyen",
        asStr(t.artist),
        t.album ?? null,
        asNum(t.duration_ms),
        t.thumbnail ?? null,
        asNum(t.added_at, now),
        now,
      ]
    );
    res.tracks++;
  }

  // 2) playlists
  for (const p of data.playlists ?? []) {
    if (!p.id) continue;
    await db.execute(
      // deleted=0: yedekten geri yükleme, o listeyi diriltmek demektir.
      // Klasör ve tarz eski yedeklerde yok: o zaman yereldeki korunur.
      `INSERT INTO playlists (id, name, description, source, source_url, created_at, updated_at, deleted, folder, style_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, description=excluded.description,
         source=excluded.source, source_url=excluded.source_url,
         folder=COALESCE(excluded.folder, playlists.folder),
         style_json=COALESCE(excluded.style_json, playlists.style_json),
         updated_at=excluded.updated_at, deleted=0`,
      [
        asStr(p.id),
        asStr(p.name) || t("backup.importedList"),
        p.description ?? null,
        asStr(p.source) || "local",
        p.source_url ?? null,
        asNum(p.created_at, now),
        now,
        p.folder ?? null,
        p.style_json ?? null,
      ]
    );
    res.playlists++;
  }

  // 3) playlist_tracks (track_id ve playlist_id yukarıda eklendi)
  for (const pt of data.playlistTracks ?? []) {
    if (!pt.playlist_id || !pt.track_id) continue;
    await db.execute(
      `INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at, vote, updated_at, deleted)
       VALUES ($1,$2,$3,$4,$5,$6,0)
       ON CONFLICT(playlist_id, track_id) DO UPDATE SET
         position=excluded.position, vote=excluded.vote,
         updated_at=excluded.updated_at, deleted=0`,
      [
        asStr(pt.playlist_id),
        asStr(pt.track_id),
        asNum(pt.position),
        asNum(pt.added_at, now),
        asNum(pt.vote),
        now,
      ]
    );
    res.links++;
  }

  // 4) votes — çift eklemeyi önle (aynı dosya iki kez içe aktarılırsa karma şişmesin)
  for (const v of data.votes ?? []) {
    if (!v.track_id) continue;
    const dup = await db.select<{ c: number }[]>(
      `SELECT COUNT(*) AS c FROM votes
       WHERE track_id=$1 AND created_at=$2 AND value=$3`,
      [asStr(v.track_id), asNum(v.created_at), asNum(v.value)]
    );
    if ((dup[0]?.c ?? 0) > 0) continue;
    await db.execute(
      `INSERT INTO votes (track_id, playlist_id, value, created_at, hour, dow, uid, device_id, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        asStr(v.track_id),
        v.playlist_id ?? null,
        asNum(v.value),
        asNum(v.created_at, now),
        asNum(v.hour),
        asNum(v.dow),
        newUid(),
        getDeviceId(),
        now,
      ]
    );
    res.votes++;
  }

  // 5) Dinleme geçmişi: kendi `uid`si varsa onunla (yinelenen satır atlanır).
  for (const h of data.playHistory ?? []) {
    if (!h.track_id) continue;
    const r = await db.execute(
      `INSERT INTO play_history
         (track_id, played_at, ms_played, hour, dow, uid, device_id, context, playlist_id,
          is_rec, seed_artist, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT(uid) DO NOTHING`,
      [
        asStr(h.track_id),
        asNum(h.played_at, now),
        asNum(h.ms_played),
        asNum(h.hour),
        asNum(h.dow),
        h.uid ? asStr(h.uid) : newUid(),
        h.device_id ?? getDeviceId(),
        h.context ?? null,
        h.playlist_id ?? null,
        h.is_rec ?? null,
        h.seed_artist ?? null,
        now,
      ]
    );
    res.plays += r?.rowsAffected ?? 1;
  }

  // 6) Sanatçı kararları (anahtar sanatçı adı).
  for (const a of data.artistPrefs ?? []) {
    if (!a.artist) continue;
    await db.execute(
      `INSERT INTO artist_prefs (artist, weight, created_at, updated_at, deleted, device_id)
       VALUES ($1,$2,$3,$4,0,$5)
       ON CONFLICT(artist) DO UPDATE SET
         weight=excluded.weight, updated_at=excluded.updated_at, deleted=0
       WHERE excluded.updated_at > artist_prefs.updated_at`,
      [asStr(a.artist), asNum(a.weight, 1), asNum(a.created_at, now), asNum(a.updated_at, now), getDeviceId()]
    );
  }
  for (const b of data.blockedArtists ?? []) {
    if (!b.artist) continue;
    await db.execute(
      `INSERT INTO blocked_artists (artist, created_at, updated_at, deleted, device_id)
       VALUES ($1,$2,$3,0,$4)
       ON CONFLICT(artist) DO UPDATE SET
         updated_at=excluded.updated_at, deleted=0
       WHERE excluded.updated_at > blocked_artists.updated_at`,
      [asStr(b.artist), asNum(b.created_at, now), asNum(b.updated_at, now), getDeviceId()]
    );
  }

  return res;
}
