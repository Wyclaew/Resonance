import { getDb, isTauri } from "./db";
import { artistKey, effectiveArtist, tasteArtist } from "./learning";
import { loadListPrior } from "./recBlocks";

/**
 * Zevk haritaları yazım farkı silinmiş kimlikle tutulur ("ışık çınar" →
 * "işikçinar"); ekranda okunur ad gerekir. Bu listede geçen parçalardan her
 * kimliğin en sık yazımını döndürür.
 */
export async function listArtistNames(playlistId: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!isTauri()) return names;
  // Eski telefon sayacından gelen sanatçının parçası burada olmayabilir.
  for (const name of Object.keys((await loadListPrior(playlistId))?.artists ?? {})) {
    names.set(artistKey(name), name.trim());
  }
  const db = await getDb();
  const rows = await db.select<{ title: string; artist: string }[]>(
    `SELECT t.title, t.artist FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = $1 AND pt.deleted = 0
     UNION ALL
     SELECT t.title, t.artist FROM play_history h JOIN tracks t ON t.id = h.track_id
      WHERE h.playlist_id = $1
     UNION ALL
     SELECT t.title, t.artist FROM votes v JOIN tracks t ON t.id = v.track_id
      WHERE v.playlist_id = $1 AND v.deleted = 0`,
    [playlistId]
  );
  const counts = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const id = tasteArtist(r.title, r.artist);
    const shown = id === artistKey(r.artist) ? r.artist.trim() : effectiveArtist(r);
    const spellings = counts.get(id) ?? new Map<string, number>();
    spellings.set(shown, (spellings.get(shown) ?? 0) + 1);
    counts.set(id, spellings);
  }
  for (const [id, spellings] of counts) {
    names.set(id, [...spellings].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0]);
  }
  return names;
}
