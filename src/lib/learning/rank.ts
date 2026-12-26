// "Bu sanatçı önerilince sonuna kadar dinlenir mi?" (docs/LEARNING.md, bölüm 4).
import type { ArtistEvidence, GeneralSignals } from "./signals";

/** Önselin kaç dinlemelik ağırlığı var. */
export const PRIOR_PLAYS = 4;
export const MAX_NEIGHBORS = 25;
/** Tek bir çok dinlenen komşu sonucu ele geçirmesin. */
const NEIGHBOR_CAP = 4;

export const RANK_WEIGHTS = {
  rate: 0.55,
  affinity: 0.6,
  recent: -0.25,
  unheard: 0.35,
} as const;

/** Sıralama farkının örneklemeye ne kadar yansıdığı; büyüdükçe çeşitlilik azalır. */
export const RANK_SHARPNESS = 2;

export interface Neighbor {
  key: string;
  weight: number;
}
/** sanatçı anahtarı → radyoda birlikte çıktığı sanatçılar */
export type NeighborMap = Map<string, Neighbor[]>;

/** Kenarları iki yönlü, anahtarlı ve en güçlü 25 komşuya indirilmiş hâle getirir. */
export function buildNeighborMap(edges: { a: string; b: string; weight: number }[]): NeighborMap {
  const sums = new Map<string, Map<string, number>>();
  const add = (a: string, b: string, w: number) => {
    const m = sums.get(a) ?? new Map<string, number>();
    m.set(b, (m.get(b) ?? 0) + w);
    sums.set(a, m);
  };
  for (const e of edges) {
    if (!e.a || !e.b || e.a === e.b) continue;
    add(e.a, e.b, e.weight);
    add(e.b, e.a, e.weight);
  }
  const out: NeighborMap = new Map();
  for (const [a, m] of sums) {
    out.set(
      a,
      [...m]
        .map(([key, weight]) => ({ key, weight }))
        .sort((x, y) => y.weight - x.weight || (x.key < y.key ? -1 : 1))
        .slice(0, MAX_NEIGHBORS)
    );
  }
  return out;
}

const clampRate = (p: number) => Math.min(0.98, Math.max(0.02, p));
const logit = (p: number) => Math.log(p / (1 - p));

function shrunkRate(e: ArtistEvidence | undefined, prior: number): number {
  return ((e?.completes ?? 0) + PRIOR_PLAYS * prior) / ((e?.plays ?? 0) + PRIOR_PLAYS);
}

/**
 * Az tanınan sanatçının önseli: radyoda birlikte çıktığı, senin dinlediğin
 * sanatçıların tamamlanma oranı. Komşusu yoksa genel oran.
 */
export function artistPrior(artist: string, s: GeneralSignals, neighbors: NeighborMap): number {
  const base = clampRate(s.baseRate);
  let num = PRIOR_PLAYS * base;
  let den = PRIOR_PLAYS;
  for (const n of neighbors.get(artist) ?? []) {
    const e = s.evidence.get(n.key);
    if (!e || e.plays <= 0) continue;
    const q = n.weight * Math.min(e.plays, NEIGHBOR_CAP);
    num += q * shrunkRate(e, base);
    den += q;
  }
  return clampRate(num / den);
}

/** Log-olasılık ölçeğinde sıralama puanı. `artist` bir zevk kimliğidir (`tasteArtist`). */
export function artistRank(artist: string, s: GeneralSignals, neighbors: NeighborMap): number {
  const e = s.evidence.get(artist);
  const rate = shrunkRate(e, artistPrior(artist, s, neighbors));
  return (
    RANK_WEIGHTS.rate * logit(rate) +
    RANK_WEIGHTS.affinity * Math.tanh(s.affinity.get(artist) ?? 0) +
    RANK_WEIGHTS.recent * Math.log1p(e?.recent ?? 0) +
    (e && e.plays > 0 ? 0 : RANK_WEIGHTS.unheard)
  );
}

/** Örnekleme ağırlığı. `strength` < 1: filtreli Keşfet'te zevkin payı. */
export function rankWeight(
  artist: string,
  s: GeneralSignals,
  neighbors: NeighborMap,
  strength = 1
): number {
  return Math.exp(RANK_SHARPNESS * strength * artistRank(artist, s, neighbors));
}
