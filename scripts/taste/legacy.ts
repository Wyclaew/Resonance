// v1.9.10'un sıralaması, yalnız karşılaştırma için donduruldu (uygulama kullanmaz).
import type { ArtistEvidence } from "../../src/lib/learning";

const logit = (p: number) => Math.log(p / (1 - p));

export function legacyRank(
  e: ArtistEvidence | undefined,
  affinity: number,
  acceptance: number,
  baseRate: number
): number {
  const g = Math.min(0.98, Math.max(0.02, baseRate));
  const plays = e?.plays ?? 0;
  const rate = ((e?.completes ?? 0) + 4 * g) / (plays + 4);
  return (
    0.505 * logit(rate) +
    0.26 * Math.tanh(affinity) -
    0.157 * Math.log1p(e?.recent ?? 0) +
    (plays === 0 ? 0.348 : 0) +
    1.275 * Math.log(Math.max(0.1, acceptance))
  );
}

/** Kabul çarpanı: önerilenin ne kadarı dinlendi (120 gün). */
export function legacyAcceptance(ratios: number[]): number {
  if (ratios.length === 0) return 1;
  const score = (r: number) => (r >= 0.7 ? 1 : r >= 0.4 ? 0.35 : r >= 0.15 ? -0.2 : -0.6);
  const avg = ratios.reduce((s, r) => s + score(r), 0) / ratios.length;
  return Math.max(0.4, 1 + avg * 0.7 * Math.min(1, ratios.length / 4));
}
