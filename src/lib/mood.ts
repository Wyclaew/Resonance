import { getDb, isTauri } from "./db";
import { artistKey, buildMood, MOOD_WINDOW_MS, moodWeight, type MoodRow, type StyleMood } from "./learning";

/**
 * OTURUM MODU: hesap çekirdekte (`learning/mood.ts`), burada yalnız sorgu ve son
 * kopya var. Geçmişten türetildiği için uygulama kapanınca ya da cihaz
 * değişince kaybolmaz.
 */
let mood = new Map<string, StyleMood>();

/** Öneri hesabından önce ve her dinleme yazılınca çağrılır. */
export async function loadMood(): Promise<void> {
  if (!isTauri()) return;
  try {
    const db = await getDb();
    const now = Date.now();
    const rows = await db.select<MoodRow[]>(
      `SELECT h.seed_artist, h.ms_played, t.duration_ms, h.played_at, h.context, h.playlist_id
         FROM play_history h JOIN tracks t ON t.id = h.track_id
        WHERE h.played_at > $1 AND h.is_rec = 1`,
      [now - MOOD_WINDOW_MS]
    );
    mood = buildMood(rows, now);
  } catch (e) {
    console.error("[resonance] oturum modu okunamadı:", e);
  }
}

export function moodMultiplier(seedArtist: string): number {
  return moodWeight(mood, seedArtist);
}

/** Bu oturumda tutan tarzlar (arayüzde göstermek için). */
export function topStyles(n = 3): string[] {
  return [...mood.values()]
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1))
    .slice(0, n)
    .map((s) => s.name.toLowerCase());
}

/** Bu oturumda hiç denenmemiş tarz: "modun değişti mi?" yoklaması için. */
export function isProbeCandidate(seedArtist: string): boolean {
  return !mood.has(artistKey(seedArtist));
}
