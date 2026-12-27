// Üst üste geçilen öneri: "tarz şu an tutmuyor olabilir" teklifinin saf hesabı.
//
// Gerçek geçmişte iki geçişten sonra sıradaki önerinin de geçilme oranı %24–38,
// önceki şarkı tuttuysa %9 (scripts/taste/README.md). Neden geçildiği bilinmez:
// bu yüzden kuyruk kendiliğinden değişmez, yalnız tek dokunuşluk teklif çıkar.

export const SKIPS_BEFORE_OFFER = 2;
/** Teklif bir kez görmezden gelindiyse hemen yinelenmez. */
export const OFFER_COOLDOWN_MS = 30 * 60_000;

export interface SkipStreak {
  count: number;
  offeredAt: number | null;
}

export const NO_STREAK: SkipStreak = { count: 0, offeredAt: null };

/** @param exit `classifyExit` sonucu: yanlış tuş ve hata seriyi ne artırır ne bozar. */
export function afterExit(
  s: SkipStreak,
  exit: { record: boolean; skipped: boolean },
  now: number
): { streak: SkipStreak; offer: boolean } {
  if (exit.skipped) {
    const count = s.count + 1;
    const ready = s.offeredAt === null || now - s.offeredAt >= OFFER_COOLDOWN_MS;
    if (count >= SKIPS_BEFORE_OFFER && ready) {
      return { streak: { count: 0, offeredAt: now }, offer: true };
    }
    return { streak: { ...s, count }, offer: false };
  }
  return { streak: exit.record ? { ...s, count: 0 } : s, offer: false };
}
