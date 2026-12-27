// Sürüm 2'nin (masaüstü 1.10.0, mobil 1.1.0) sıralaması, yalnız karşılaştırma
// için donduruldu. Uygulama kullanmaz.
import { RANK_WEIGHTS, type GeneralSignals } from "../../src/lib/learning";

export type Edge = { a: string; b: string; weight: number };
const clamp = (p: number) => Math.min(0.98, Math.max(0.02, p));
const logit = (p: number) => Math.log(p / (1 - p));

/** Önsel: radyoda birlikte çıkan en güçlü 25 DOĞRUDAN komşunun oranı. */
export function legacyRanker(s: GeneralSignals, neighbors: Map<string, { key: string; weight: number }[]>) {
  const base = clamp(s.baseRate);
  const rate = (a: string, prior: number) => {
    const e = s.evidence.get(a);
    return ((e?.completes ?? 0) + 4 * prior) / ((e?.plays ?? 0) + 4);
  };
  return (artist: string): number => {
    let num = 4 * base, den = 4;
    for (const n of neighbors.get(artist) ?? []) {
      const e = s.evidence.get(n.key);
      if (!e || e.plays <= 0) continue;
      const q = n.weight * Math.min(e.plays, 4);
      num += q * rate(n.key, base);
      den += q;
    }
    const e = s.evidence.get(artist);
    return RANK_WEIGHTS.rate * logit(rate(artist, clamp(num / den))) +
      RANK_WEIGHTS.affinity * Math.tanh(s.affinity.get(artist) ?? 0) +
      RANK_WEIGHTS.recent * Math.log1p(e?.recent ?? 0) +
      (e && e.plays > 0 ? 0 : RANK_WEIGHTS.unheard);
  };
}

export function legacyNeighbors(edges: Edge[]): Map<string, { key: string; weight: number }[]> {
  const sums = new Map<string, Map<string, number>>();
  const add = (a: string, b: string, w: number) => {
    const m = sums.get(a) ?? new Map<string, number>();
    m.set(b, (m.get(b) ?? 0) + w);
    sums.set(a, m);
  };
  for (const e of edges) if (e.a && e.b && e.a !== e.b) { add(e.a, e.b, e.weight); add(e.b, e.a, e.weight); }
  return new Map([...sums].map(([a, m]) => [a, [...m].map(([key, weight]) => ({ key, weight }))
    .sort((x, y) => y.weight - x.weight || (x.key < y.key ? -1 : 1)).slice(0, 25)]));
}
