// Oturum modu: "şu an ne dinlemek istiyor?" (docs/LEARNING.md, bölüm 8).
//
// Kalıcı zevkten ayrıdır ve saklanmaz: son saatlerin öneri dinlemelerinden
// türetilir. Böylece uygulama kapanınca kaybolmaz, cihaz değişince de sürer.
import { artistKey } from "./identity";
import { listenRatio } from "./listen";

export const MOOD_WINDOW_MS = 3 * 3_600_000;
const MOOD_FLOOR = 0.35;

export interface MoodRow {
  /** Parçayı getiren radyonun sanatçısı: tarz vekili. */
  seed_artist: string | null;
  ms_played: number;
  duration_ms: number;
  played_at: number;
  context: string | null;
  playlist_id: string | null;
}

export interface StyleMood {
  name: string;
  /** −0.5 (tutmadı) … 1 (tam isabet) */
  score: number;
}

function moodScore(ratio: number): number {
  if (ratio >= 0.7) return 1;
  if (ratio >= 0.4) return 0.35;
  return ratio >= 0.15 ? -0.15 : -0.5;
}

/** `artistKey(tohum)` → bu oturumdaki tutma puanı. */
export function buildMood(rows: MoodRow[], now: number): Map<string, StyleMood> {
  const sums = new Map<string, { name: string; ratio: number; n: number }>();
  for (const r of rows) {
    if (!r.seed_artist || r.duration_ms <= 0) continue;
    if (r.played_at > now || now - r.played_at > MOOD_WINDOW_MS) continue;
    // Yalıtılmış liste dinlemesi Keşfet'in modunu kaydırmasın.
    if (r.playlist_id && r.context === "filter") continue;
    const k = artistKey(r.seed_artist);
    const s = sums.get(k) ?? { name: r.seed_artist, ratio: 0, n: 0 };
    s.ratio += listenRatio(r.ms_played, r.duration_ms);
    s.n += 1;
    sums.set(k, s);
  }
  return new Map([...sums].map(([k, s]) => [k, { name: s.name, score: moodScore(s.ratio / s.n) }]));
}

/** Tohum ağırlığının çarpanı: 0.5 … 2; taban keşfin kapanmasını önler. */
export function moodWeight(mood: Map<string, StyleMood>, seedArtist: string): number {
  return Math.max(MOOD_FLOOR, 1 + (mood.get(artistKey(seedArtist))?.score ?? 0));
}
