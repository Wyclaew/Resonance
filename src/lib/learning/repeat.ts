// Tekrar kuralları (docs/LEARNING.md, bölüm 6).
import { DAY_MS } from "./signals";

/** Duyulan öneri genel Keşfet'te bu kadar gün geri gelmez. */
export const HEARD_BLOCK_DAYS = 45;
/** Dar havuzlarda (filtre, liste) kuyruk tarz dışına taşmasın diye daha kısa. */
export const HEARD_BLOCK_NARROW_DAYS = 14;
/** Sırası hiç gelmemiş öneri: yargı yok, yakında yeniden önerilebilir. */
export const UNHEARD_BLOCK_DAYS = 3;
export const FAVORITE_COOLDOWN_DAYS = 4;
export const FAVORITE_SHARE = 0.15;
export const FAVORITE_MIN_CONTEXT = 0.35;

export interface RecommendedRow {
  track_id: string;
  recommended_at: number;
  /** İlk önerildiğinden beri son dinleme; hiç çalınmadıysa null. */
  heard_at: number | null;
}

export function blockedByHistory(
  rows: RecommendedRow[],
  now: number,
  narrow: boolean
): Set<string> {
  const heardMs = (narrow ? HEARD_BLOCK_NARROW_DAYS : HEARD_BLOCK_DAYS) * DAY_MS;
  const out = new Set<string>();
  for (const r of rows) {
    const heard = r.heard_at !== null && now - Math.max(r.heard_at, r.recommended_at) < heardMs;
    if (heard || now - r.recommended_at < UNHEARD_BLOCK_DAYS * DAY_MS) out.add(r.track_id);
  }
  return out;
}

/** Favori geri dönebilir mi, hangi ağırlıkla? 0 = dönmesin. */
export function favoriteWeight(i: {
  karma: number;
  context: number;
  lastRecommendedAt: number | null;
  now: number;
}): number {
  if (i.karma <= 0 || i.context < FAVORITE_MIN_CONTEXT) return 0;
  const waited = i.lastRecommendedAt === null ||
    i.now - i.lastRecommendedAt > FAVORITE_COOLDOWN_DAYS * DAY_MS;
  return waited ? i.karma * i.context : 0;
}
