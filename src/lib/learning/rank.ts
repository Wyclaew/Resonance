// "Bu sanatçı önerilince sonuna kadar dinlenir mi?" (docs/LEARNING.md, bölüm 4).
import type { GeneralSignals } from "./signals";

/** Önselin (ve genel oranın) kaç dinlemelik ağırlığı var. */
export const PRIOR_PLAYS = 4;
export const RANK_WEIGHTS = {
  rate: 0.55,
  affinity: 0.6,
  recent: -0.25,
  unheard: 0.35,
} as const;

/** Sıralama farkının örneklemeye ne kadar yansıdığı; büyüdükçe çeşitlilik azalır. */
export const RANK_SHARPNESS = 2;

/**
 * sanatçı anahtarı → birim uzunlukta komşuluk vektörü. İki sanatçının nokta
 * çarpımı "aynı sanatçılarla mı çıkıyorlar?" benzerliğidir (0..1).
 */
export type ArtistGraph = Map<string, Map<string, number>>;

/** Radyo birlikteliklerinden (iki yönlü, aynı çift toplanır) benzerlik grafiği. */
export function buildArtistGraph(edges: { a: string; b: string; weight: number }[]): ArtistGraph {
  const graph: ArtistGraph = new Map();
  const degree = new Map<string, number>();
  const add = (a: string, b: string, w: number) => {
    let m = graph.get(a);
    if (!m) graph.set(a, (m = new Map()));
    m.set(b, (m.get(b) ?? 0) + w);
    degree.set(a, (degree.get(a) ?? 0) + w);
  };
  for (const e of edges) {
    if (!e.a || !e.b || e.a === e.b || !(e.weight > 0)) continue;
    add(e.a, e.b, e.weight);
    add(e.b, e.a, e.weight);
  }
  for (const [artist, m] of graph) {
    let top = 0;
    for (const [n, w] of m) {
      // Her radyoda çıkan sanatçı az şey anlatır: payı derecesiyle kısılır.
      const v = Math.log1p(w) / Math.sqrt(Math.log(2 + degree.get(n)!));
      m.set(n, v);
      top = Math.max(top, v);
    }
    // Kendisi de vektördedir: doğrudan birlikte çıkanlar da benzer sayılır.
    m.set(artist, top);
    let square = 0;
    for (const v of m.values()) square += v * v;
    const length = Math.sqrt(square);
    for (const [n, v] of m) m.set(n, v / length);
  }
  return graph;
}

const clampRate = (p: number) => Math.min(0.98, Math.max(0.02, p));
const logit = (p: number) => Math.log(p / (1 - p));

export interface Ranker {
  /** Az tanınan sanatçının beklenen tamamlanma oranı. */
  prior(artist: string): number;
  /** Log-olasılık ölçeğinde sıralama puanı. */
  rank(artist: string): number;
  /** Örnekleme ağırlığı. `strength` < 1: filtreli Keşfet'te zevkin payı. */
  weight(artist: string, strength?: number): number;
}

/**
 * Sanatçılar zevk kimliğiyle (`tasteArtist`) verilir. Önsel: BENZER sanatçıların
 * tamamlanma oranı, benzerlikle ağırlıklı; benzeri yoksa genel oran.
 */
export function buildRanker(s: GeneralSignals, graph: ArtistGraph): Ranker {
  const base = clampRate(s.baseRate);
  // Σ benzerlik(a, e) · kanıt(e) = vektör(a) · Σ vektör(e) · kanıt(e). Toplam bir
  // kez kurulur, aday başına iş yalnız kendi komşuları kadardır.
  const heard = new Map<string, { plays: number; completes: number }>();
  for (const [artist, e] of s.evidence) {
    if (e.plays <= 0) continue;
    for (const [n, v] of graph.get(artist) ?? []) {
      const h = heard.get(n) ?? { plays: 0, completes: 0 };
      h.plays += v * e.plays;
      h.completes += v * e.completes;
      heard.set(n, h);
    }
  }

  const prior = (artist: string): number => {
    const vector = graph.get(artist);
    if (!vector) return base;
    // Sanatçının kendi kanıtı ayrıca sayılır; burada iki kez sayılmasın.
    const own = s.evidence.get(artist);
    let plays = -(own?.plays ?? 0);
    let completes = -(own?.completes ?? 0);
    for (const [n, v] of vector) {
      const h = heard.get(n);
      if (!h) continue;
      plays += v * h.plays;
      completes += v * h.completes;
    }
    plays = Math.max(0, plays);
    completes = Math.min(plays, Math.max(0, completes));
    return clampRate((completes + PRIOR_PLAYS * base) / (plays + PRIOR_PLAYS));
  };

  const rank = (artist: string): number => {
    const e = s.evidence.get(artist);
    const rate =
      ((e?.completes ?? 0) + PRIOR_PLAYS * prior(artist)) / ((e?.plays ?? 0) + PRIOR_PLAYS);
    return (
      RANK_WEIGHTS.rate * logit(rate) +
      RANK_WEIGHTS.affinity * Math.tanh(s.affinity.get(artist) ?? 0) +
      RANK_WEIGHTS.recent * Math.log1p(e?.recent ?? 0) +
      (e && e.plays > 0 ? 0 : RANK_WEIGHTS.unheard)
    );
  };

  const known = new Map<string, number>();
  return {
    prior,
    rank,
    weight(artist, strength = 1) {
      let r = known.get(artist);
      if (r === undefined) known.set(artist, (r = rank(artist)));
      return Math.exp(RANK_SHARPNESS * strength * r);
    },
  };
}
