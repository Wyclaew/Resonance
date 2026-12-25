import type { QueueItem, RepeatMode, ShuffleMode } from "../types";

// ═══════════════════════════════════════════════════════════════════════════
// SIRADAKİ NE? — "müzik, kullanıcı durdurmadıkça sürsün" kuralının saf hesabı.
//
// Parça bitince, atlanınca ya da çalınamayınca TEK karar noktası burasıdır.
// Kademeler (usePlayerStore uygular):
//   kuyruk → öneri → gevşetilmiş öneri → listenin başı → indirilenler → bekle
// "Bekle" de son durum değildir: RETRY_DELAYS_MS aralıklarıyla ve ağ dönünce
// yeniden denenir. Duran tek durum kullanıcının istediğidir (duraklat, uyku
// zamanlayıcı, "kuyruk bitince dur").
// ═══════════════════════════════════════════════════════════════════════════

export type ExitReason = "ended" | "next" | "prev" | "jump" | "error";

export type NextStep =
  | { kind: "play"; index: number }
  | { kind: "replay" }
  | { kind: "reshuffle" }
  | { kind: "feed" }
  | { kind: "stop" };

export interface AdvanceInput {
  reason: ExitReason;
  queueLength: number;
  queueIndex: number;
  repeat: RepeatMode;
  shuffleMode: ShuffleMode;
  radioActive: boolean;
  endBehavior: "recommend" | "repeat" | "stop";
}

export function nextStep(i: AdvanceInput): NextStep {
  if (i.queueLength === 0) return { kind: "stop" };
  const hasCurrent = i.queueIndex >= 0 && i.queueIndex < i.queueLength;
  // Çalınamayan parçada "bu şarkıyı tekrarla" sonsuz hata döngüsü olurdu.
  if (i.repeat === "one" && i.reason !== "error" && hasCurrent) {
    return { kind: "replay" };
  }
  const next = i.queueIndex + 1;
  if (next < i.queueLength) return { kind: "play", index: next };
  if (i.repeat === "all") {
    // Karışıkta her tur yeni sırayla başlar (radyo kuyruğu karıştırılmaz).
    return i.shuffleMode === "shuffle" && !i.radioActive
      ? { kind: "reshuffle" }
      : { kind: "play", index: 0 };
  }
  if (i.radioActive || i.endBehavior === "recommend") return { kind: "feed" };
  if (i.endBehavior === "repeat") return { kind: "play", index: 0 };
  return { kind: "stop" };
}

/** Hiçbir kademe tutmadığında yeniden deneme aralıkları; sonuncusu sürer. */
export const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

export function retryDelay(attempt: number): number {
  const i = Math.min(Math.max(0, attempt), RETRY_DELAYS_MS.length - 1);
  return RETRY_DELAYS_MS[i];
}

/** Bu kadar art arda hataya kadar hemen sıradakine geçilir. */
export const MAX_QUICK_SKIPS = 3;

/** Kaydedilen kuyruk penceresi: çalanın biraz gerisi ve ilerisi yeter. */
const KEEP_BEHIND = 20;
const KEEP_AHEAD = 80;

/**
 * Kaydedilecek/gönderilecek kuyruk parçası. Uzun Keşfet oturumunda kuyruk
 * sınırsız büyüyordu (Mac'te 81 KB, 5 saniyede bir yazılıyordu).
 */
export function queueWindow(
  queue: QueueItem[],
  index: number
): { queue: QueueItem[]; index: number } {
  const from = Math.max(0, index - KEEP_BEHIND);
  const to = Math.max(0, index) + KEEP_AHEAD + 1;
  if (from === 0 && to >= queue.length) return { queue, index };
  return { queue: queue.slice(from, to), index: index - from };
}
