import type { Track } from "../types";
import { getDb, isTauri } from "./db";
import { ensureTrack } from "./playlists";
import { getDeviceId, newUid } from "./device";
import { notifyLocalChange } from "./sync/engine";

// Son çalınan benzersiz parçalar (en yeni önce) — "Şu An" ekranı için.
export async function getRecentTracks(limit = 12): Promise<Track[]> {
  if (!isTauri()) return [];
  try {
    const db = await getDb();
    const rows = await db.select<
      {
        id: string;
        source: string;
        sourceId: string;
        title: string;
        artist: string;
        album: string | null;
        durationMs: number;
        thumbnail: string | null;
        addedAt: number;
      }[]
    >(
      `SELECT t.id, t.source, t.source_id AS sourceId, t.title, t.artist, t.album,
              t.duration_ms AS durationMs, t.thumbnail, t.added_at AS addedAt,
              MAX(h.played_at) AS last
       FROM play_history h JOIN tracks t ON t.id = h.track_id
       GROUP BY t.id
       ORDER BY last DESC
       LIMIT $1`,
      [limit]
    );
    return rows.map((r) => ({
      id: r.id,
      source: r.source as Track["source"],
      sourceId: r.sourceId,
      title: r.title,
      artist: r.artist,
      album: r.album ?? undefined,
      durationMs: r.durationMs,
      thumbnail: r.thumbnail ?? undefined,
      addedAt: r.addedAt,
    }));
  } catch (e) {
    console.error("[resonance] son çalınanlar yüklenemedi:", e);
    return [];
  }
}

// Oynatma geçmişi: ne zaman ne kadar dinlendi (bağlamsal öğrenme +
// öneri geçme/tamamlama sinyali için).
//
// ⚠️ ÖNCE `ensureTrack` — yoksa KAYIT ALGORİTMAYA ULAŞMAZ. recommender.ts
// geçmişi `play_history h JOIN tracks t` (INNER) ile okur. Keşfet/radyo parçası
// hiçbir listede olmadığı için `tracks`'te de yoktu → JOIN kaydı düşürüyordu.
// Ölçüldü: 375 kaydın 104'ü YETİMDİ ve bunlar EN UZUN dinlemelerdi (440sn'ye
// kadar) — yani kullanıcının gerçekten sevdiği şarkılar öğrenmeye hiç
// katılmıyordu; algoritma yalnız atlanan şarkıları görüp "hiçbir şeyi
// tamamlamıyor" sanıyordu. (Aynı hata oylamada da vardı, bkz. CLAUDE.md #13.)
//
// Bu bir listeye EKLEME değildir: İndirilenler `cache.downloaded=1` ister,
// Kütüphane playlist'leri gösterir → parça yalnız öğrenme sinyali olarak sayılır.
/**
 * @param context 'filter' → Keşfet'te filtreyle ya da yalıtılmış listede
 *   dinlendi; 'list' → gerçek liste olmayan bir listede (akıllı liste, sanatçı).
 * @param playlistId dinleme bir listede olduysa o liste (liste profili buradan
 *   türetilir, bkz. playlistProfile.ts).
 * @param rec parça öneri miydi? Genel zevke ne kadar sayılacağını belirler
 *   (tasteCore.ts `playWeight`).
 * @param heardAt en son ne zaman çaldığı. Gece duraklatılıp sabah geçilen şarkı
 *   sabahın dinlemesi değildir. `updated_at` yine ŞİMDİ'dir: geçmiş yazılsaydı
 *   satır senkronun su terazisinin altında kalır, buluta hiç çıkmazdı.
 */
export async function recordPlay(
  track: Track,
  msPlayed: number,
  context: string | null = null,
  playlistId: string | null = null,
  rec: { isRec: boolean; seedArtist?: string } = { isRec: false },
  heardAt: number = Date.now()
): Promise<void> {
  if (!isTauri() || msPlayed < 1000) return;
  try {
    await ensureTrack(track);
    const db = await getDb();
    const now = Date.now();
    const d = new Date(Math.min(heardAt, now));
    await db.execute(
      `INSERT INTO play_history
         (track_id, played_at, ms_played, hour, dow, uid, device_id, context,
          playlist_id, is_rec, seed_artist, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        track.id,
        d.getTime(),
        Math.floor(msPlayed),
        d.getHours(),
        d.getDay(),
        newUid(),
        getDeviceId(),
        context,
        playlistId,
        rec.isRec ? 1 : 0,
        (rec.isRec && rec.seedArtist) || null,
        now,
      ]
    );
    notifyLocalChange();
  } catch (e) {
    console.error("[resonance] geçmiş kaydedilemedi:", e);
  }
}

/**
 * ⭐ BU HAFTANIN KEŞİFLERİ: son 7 günde İLK KEZ dinlediğin sanatçıların
 * parçaları. "Keşfet gerçekten yeni bir şey buldu mu?" sorusunun somut cevabı.
 *
 * İki düz sorgu + JS kesişimi kullanılıyor; korelasyonlu alt sorgu (parça
 * başına geçmiş taraması) binlerce satırda O(n·m) olurdu.
 */
export async function weekDiscoveries(limit = 8): Promise<Track[]> {
  if (!isTauri()) return [];
  try {
    const db = await getDb();
    const since = Date.now() - 7 * 24 * 3600 * 1000;

    // Aralıktan ÖNCE dinlenmiş sanatçılar (yani "yeni" sayılmayanlar).
    const known = await db.select<{ artist: string }[]>(
      `SELECT DISTINCT t.artist
         FROM play_history h JOIN tracks t ON t.id = h.track_id
        WHERE h.played_at < $1 AND t.artist <> ''`,
      [since]
    );
    const seen = new Set(known.map((k) => k.artist.toLowerCase()));

    const rows = await db.select<
      {
        id: string;
        source: string;
        sourceId: string;
        title: string;
        artist: string;
        durationMs: number;
        thumbnail: string | null;
        last: number;
      }[]
    >(
      `SELECT t.id, t.source, t.source_id AS sourceId, t.title, t.artist,
              t.duration_ms AS durationMs, t.thumbnail, MAX(h.played_at) AS last
         FROM play_history h JOIN tracks t ON t.id = h.track_id
        WHERE h.played_at >= $1 AND h.ms_played > 30000 AND t.artist <> ''
        GROUP BY t.id
        ORDER BY last DESC`,
      [since]
    );

    const out: Track[] = [];
    const usedArtists = new Set<string>();
    for (const r of rows) {
      const a = r.artist.toLowerCase();
      if (seen.has(a) || usedArtists.has(a)) continue; // yeni değil / tekrar
      usedArtists.add(a);
      out.push({
        id: r.id,
        source: r.source as Track["source"],
        sourceId: r.sourceId,
        title: r.title,
        artist: r.artist,
        durationMs: r.durationMs,
        thumbnail: r.thumbnail ?? undefined,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch (e) {
    console.error("[resonance] haftanın keşifleri okunamadı:", e);
    return [];
  }
}

export interface TrackStats {
  plays: number;
  completed: number;
  skipped: number;
  totalMs: number;
  firstAt: number | null;
  lastAt: number | null;
  /** Saat dağılımı (24 kova). */
  byHour: number[];
}

/**
 * Tek bir parçanın dinleme karnesi (sağ tık → detay).
 *
 * "Tamamlanan" ve "atlanan" ayrımı öneri motorunun kullandığı eşiklerle
 * AYNI (>%70 / <%15) — kullanıcı ekranda gördüğü sayıyla modelin gördüğü
 * sinyalin aynı şey olduğunu bilsin.
 */
export async function getTrackStats(
  trackId: string,
  durationMs: number
): Promise<TrackStats> {
  const empty: TrackStats = {
    plays: 0,
    completed: 0,
    skipped: 0,
    totalMs: 0,
    firstAt: null,
    lastAt: null,
    byHour: Array(24).fill(0),
  };
  if (!isTauri()) return empty;
  try {
    const db = await getDb();
    const rows = await db.select<
      { played_at: number; ms_played: number; hour: number }[]
    >(
      `SELECT played_at, ms_played, hour FROM play_history
        WHERE track_id = $1 ORDER BY played_at ASC`,
      [trackId]
    );
    if (rows.length === 0) return empty;
    const st = { ...empty, byHour: Array(24).fill(0) };
    for (const r of rows) {
      st.plays += 1;
      st.totalMs += r.ms_played;
      st.byHour[r.hour % 24] += 1;
      if (durationMs > 0) {
        const ratio = r.ms_played / durationMs;
        if (ratio > 0.7) st.completed += 1;
        else if (ratio < 0.15) st.skipped += 1;
      }
    }
    st.firstAt = rows[0].played_at;
    st.lastAt = rows[rows.length - 1].played_at;
    return st;
  } catch (e) {
    console.error("[resonance] parça istatistiği okunamadı:", e);
    return empty;
  }
}
