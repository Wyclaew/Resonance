import { getDb, isTauri } from "./db";
import { buildListTaste, parseStyle, type ListTaste } from "./learning";
import { loadListPrior } from "./recBlocks";
import { notifyLocalChange } from "./sync/engine";

/**
 * ⭐ LİSTE PROFİLİ — mobilden taşındı, kullanıcı isteği: "her listenin kendi zevk
 * profili olsun, genel zevkimi etkilemesin; spor listemde yalnız phonk gelsin."
 *
 * İKİ AYRI PARÇA, ayrı saklanır:
 *  - TARZ (`PlaylistStyle`): kullanıcının SEÇTİĞİ şey. `playlists.style_json`,
 *    senkronlanır → iki cihazda aynı, uygulama kapanınca unutulmaz.
 *  - ÖĞRENİLEN (`PlaylistTaste`): TABLO YOK, `play_history.playlist_id` +
 *    `votes.playlist_id` üstünden HER SEFERİNDE TÜRETİLİR (taste.ts ile aynı
 *    gerekçe): sayaç saklansaydı iki cihazın öğrendiği LWW ile birbirini ezerdi.
 *    Yarı ömür uzun (180 gün) → liste zamanla ne istediğini UNUTMAZ.
 */
export interface PlaylistStyle {
  /** Keşfet filtre kimlikleri (lib/filters.ts). */
  filters: string[];
  /** Serbest tarzlar ("drift phonk") — YT Music'te o adla liste aranır. */
  styles: string[];
  /** Açıkken bu listeyi dinlemek genel zevke yalnız %20 işler. */
  isolate: boolean;
}

export type PlaylistTaste = ListTaste;

const DEFAULT_STYLE: PlaylistStyle = { filters: [], styles: [], isolate: true };
const TASTE_TTL_MS = 60_000;

/** Bellek kopyası: `recordOutgoing` EŞZAMANLI, DB'yi bekleyemez. */
const styles = new Map<string, PlaylistStyle>();
const tastes = new Map<string, { at: number; taste: PlaylistTaste }>();

/** Açılışta ve uzaktan değişiklik gelince çağrılır. */
export async function loadPlaylistStyles(): Promise<void> {
  if (!isTauri()) return;
  try {
    const db = await getDb();
    const rows = await db.select<{ id: string; style_json: string | null }[]>(
      `SELECT id, style_json FROM playlists WHERE deleted = 0`
    );
    styles.clear();
    for (const r of rows) styles.set(r.id, parseStyle(r.style_json) ?? { ...DEFAULT_STYLE });
  } catch (e) {
    console.error("[resonance] liste tarzları yüklenemedi:", e);
  }
}

export function getPlaylistStyle(id: string): PlaylistStyle {
  return styles.get(id) ?? { ...DEFAULT_STYLE };
}

export async function setPlaylistStyle(
  id: string,
  style: PlaylistStyle
): Promise<void> {
  styles.set(id, style);
  const db = await getDb();
  await db.execute(
    `UPDATE playlists SET style_json = $1, updated_at = MAX($2, updated_at + 1) WHERE id = $3`,
    [JSON.stringify(style), Date.now(), id]
  );
  notifyLocalChange();
}

/** Listeye bir tarz atanmış mı (filtre ya da serbest tarz)? */
export function hasStyle(s: PlaylistStyle): boolean {
  return s.filters.length > 0 || s.styles.length > 0;
}

/** Gerçek (kullanıcı) liste mi? Keşfet, akıllı listeler ve sanal kaynaklar değil. */
export function isRealPlaylist(id: string | null | undefined): id is string {
  return !!id && !id.startsWith("__") && !id.includes(":");
}

/** Listenin öğrendiklerini geçmişten türetir (1 dk önbellekli). */
export async function buildPlaylistTaste(id: string): Promise<PlaylistTaste> {
  const hit = tastes.get(id);
  if (hit && Date.now() - hit.at < TASTE_TTL_MS) return hit.taste;

  const db = await getDb();
  const now = Date.now();
  const [members, plays, votes, prior] = await Promise.all([
    db.select<{ title: string; artist: string; duration_ms: number }[]>(
      `SELECT t.title, t.artist, t.duration_ms
       FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
       WHERE pt.playlist_id = $1 AND pt.deleted = 0 AND t.title <> ''`,
      [id]
    ),
    db.select<
      {
        track_id: string;
        ms_played: number;
        played_at: number;
        title: string;
        artist: string;
        duration_ms: number;
      }[]
    >(
      `SELECT h.track_id, h.ms_played, h.played_at, t.title, t.artist, t.duration_ms
       FROM play_history h JOIN tracks t ON t.id = h.track_id
       WHERE h.playlist_id = $1`,
      [id]
    ),
    db.select<{ value: number; created_at: number; title: string; artist: string }[]>(
      `SELECT v.value, v.created_at, t.title, t.artist
       FROM votes v JOIN tracks t ON t.id = v.track_id
       WHERE v.playlist_id = $1 AND v.deleted = 0`,
      [id]
    ),
    loadListPrior(id),
  ]);

  const taste = buildListTaste({ now, members, plays, votes, prior });
  tastes.set(id, { at: now, taste });
  return taste;
}

/** Listeden geçilen dinleme hemen sonraki beslemede de görülsün. */
export function invalidatePlaylistTaste(id: string): void {
  tastes.delete(id);
}
