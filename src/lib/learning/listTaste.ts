// Listenin kendi zevki: olay geçmişinden türetilir, sayaç saklanmaz
// (docs/LEARNING.md, bölüm 7).
import { tasteArtist } from "./identity";
import { isComplete, isSkip, listenRatio } from "./listen";
import { decay } from "./signals";

export type TitleScript = "tr" | "cyrillic" | "arabic" | "cjk" | "latin";

/**
 * Başlığın dili/yazısı için kaba vekil. Veritabanında dil alanı yok; liste
 * profilinde "bu liste Türkçe değil" bilgisini vermeye yeter.
 */
export function titleScript(title: string): TitleScript {
  if (/[Ѐ-ӿ]/.test(title)) return "cyrillic";
  if (/[؀-ۿ]/.test(title)) return "arabic";
  if (/[぀-ヿ㐀-鿿가-힯]/.test(title)) return "cjk";
  if (/[çğıİşÇĞŞ]/.test(title)) return "tr";
  return "latin";
}

/** Adayın yazısı listede ne kadar yaygın? 0.25..1.5 */
export function scriptFit(
  shares: Map<TitleScript, number>,
  title: string
): number {
  if (shares.size === 0) return 1;
  const share = shares.get(titleScript(title)) ?? 0;
  return 0.25 + 1.25 * share;
}

/** Aday süresi listenin ortancasına ne kadar uzak? 0.5..1 */
export function durationFit(medianMs: number, durationMs: number): number {
  if (medianMs <= 0 || durationMs <= 0) return 1;
  const off = Math.abs(Math.log(durationMs / medianMs));
  return off < 0.35 ? 1 : Math.max(0.5, 1 - (off - 0.35));
}

export const LIST_HALF_LIFE_DAYS = 180;
export const LIST_SCORE_CAP = 6;
const MEMBER_SCORE = 0.25;
const VOTE_SCORE = 2;
const PARTIAL_SCORE = 0.3;
/** Bu puan ve altındaki sanatçı o listede önerilmez. */
export const LIST_DISLIKED_SCORE = -2;

export interface ListTaste {
  /** zevk kimliği → öğrenilen puan (−6..+6). */
  artists: Map<string, number>;
  /** Bu listede iki kez geçilip hiç tamamlanmayan parçalar. */
  skippedTracks: Set<string>;
  /** Listenin dil/yazı dağılımı (0..1). */
  scripts: Map<TitleScript, number>;
  medianDurationMs: number;
}

export interface ListTasteInput {
  now: number;
  members: { title: string; artist: string; duration_ms: number }[];
  plays: {
    track_id: string;
    title: string;
    artist: string;
    duration_ms: number;
    ms_played: number;
    played_at: number;
  }[];
  votes: { value: number; created_at: number; title: string; artist: string }[];
  /** Eski telefon sayaçları gibi dışarıdan gelen başlangıç puanı; `at`'ten söner. */
  prior?: { at: number; artists: Record<string, number> };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function buildListTaste(i: ListTasteInput): ListTaste {
  const artists = new Map<string, number>();
  const add = (t: { title: string; artist: string }, delta: number) => {
    const k = tasteArtist(t.title, t.artist);
    if (k) artists.set(k, (artists.get(k) ?? 0) + delta);
  };
  const scriptCounts = new Map<TitleScript, number>();
  const durations: number[] = [];
  const addShape = (title: string, durationMs: number) => {
    const s = titleScript(title);
    scriptCounts.set(s, (scriptCounts.get(s) ?? 0) + 1);
    if (durationMs > 0) durations.push(durationMs);
  };
  for (const m of i.members) {
    add(m, MEMBER_SCORE);
    addShape(m.title, m.duration_ms);
  }

  const stats = new Map<string, { skips: number; completes: number }>();
  for (const p of i.plays) {
    const w = decay(i.now - p.played_at, LIST_HALF_LIFE_DAYS);
    const st = stats.get(p.track_id) ?? { skips: 0, completes: 0 };
    if (isComplete(p.ms_played, p.duration_ms)) {
      add(p, w);
      st.completes += 1;
      // Sonuna kadar dinlenen öneri, listeye eklenmese de listenin tarzıdır.
      addShape(p.title, p.duration_ms);
    } else if (isSkip(p.ms_played, p.duration_ms)) {
      add(p, -w);
      st.skips += 1;
    } else if (listenRatio(p.ms_played, p.duration_ms) > 0.4) {
      add(p, PARTIAL_SCORE * w);
    }
    stats.set(p.track_id, st);
  }
  for (const v of i.votes) {
    add(v, VOTE_SCORE * v.value * decay(i.now - v.created_at, LIST_HALF_LIFE_DAYS));
  }
  for (const [name, score] of Object.entries(i.prior?.artists ?? {})) {
    if (!Number.isFinite(score)) continue;
    add({ title: "", artist: name }, score * decay(i.now - (i.prior?.at ?? 0), LIST_HALF_LIFE_DAYS));
  }
  for (const [k, v] of artists) {
    artists.set(k, Math.max(-LIST_SCORE_CAP, Math.min(LIST_SCORE_CAP, v)));
  }

  const total = [...scriptCounts.values()].reduce((a, b) => a + b, 0);
  return {
    artists,
    skippedTracks: new Set(
      [...stats].filter(([, s]) => s.skips >= 2 && s.completes === 0).map(([id]) => id)
    ),
    scripts: new Map([...scriptCounts].map(([s, c]) => [s, c / total])),
    medianDurationMs: median(durations),
  };
}

type Song = { title: string; artist: string };

export function listArtistScore(taste: ListTaste, t: Song): number {
  return taste.artists.get(tasteArtist(t.title, t.artist)) ?? 0;
}

/** Öğrenilen puan → ağırlık (−6..+6 → ~0.1..8). */
export function listArtistWeight(taste: ListTaste, t: Song): number {
  return Math.exp(0.35 * listArtistScore(taste, t));
}

/** Aday bu listeye ne kadar uyuyor (sanatçı × dil × süre). */
export function listFit(taste: ListTaste, c: Song & { durationMs: number }): number {
  return (
    listArtistWeight(taste, c) *
    scriptFit(taste.scripts, c.title) *
    durationFit(taste.medianDurationMs, c.durationMs)
  );
}
