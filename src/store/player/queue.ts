// Kuyruk işlemleri: saf fonksiyonlar, store'a dokunmaz.
import type { QueueItem, Track } from "../../types";
import type { Recommendation } from "../../lib/recommender";
import type { KarmaTrack } from "./types";

export function toQueueItem(t: Track, playlistId?: string): QueueItem {
  return { ...t, uid: crypto.randomUUID(), playlistId };
}

// Karma ağırlıklı karıştırma: yüksek karma daha öne, downvote'lu geriye.
export function weightedShuffle(tracks: KarmaTrack[]): KarmaTrack[] {
  return tracks
    .map((t) => {
      const w = Math.max(0.12, 1 + (t.karma ?? 0) * 0.6);
      // Exponential sıralama anahtarı → ağırlıklı rastgele sıra.
      const key = -Math.log(Math.random()) / w;
      return { t, key };
    })
    .sort((a, b) => a.key - b.key)
    .map((x) => x.t);
}

// Bir öneriyi kuyruk öğesine çevir (araya serpiştirme + keşif için ortak).
export function toRecItem(r: Recommendation, playlistId: string, filtered = false): QueueItem {
  return {
    ...r,
    uid: crypto.randomUUID(),
    playlistId,
    isRecommendation: true,
    recSource: r.recSource,
    recReason: r.reason,
    // Tarz vekili + prob işareti kuyrukta TAŞINMALI: oturum modu parça
    // bittiğinde bunlara bakıyor (bkz. recordOutgoing → recordPlay).
    seedArtist: r.seedArtist,
    isProbe: r.isProbe,
    // `false` da yazılır: işaretsiz öğe "eski sürümün kaydı" demektir (restoreDiscovery).
    filtered,
  };
}

// Çeşitlilik: bir öneri dizisinde arka arkaya AYNI sanatçı gelmesin. İki komşu
// öğe aynı sanatçıysa, sonraki farklı sanatçılı öğeyle yer değiştirilir.
export function spreadByArtist<T extends { artist: string }>(items: T[]): T[] {
  const out = [...items];
  for (let i = 1; i < out.length; i++) {
    if (out[i].artist && out[i].artist === out[i - 1].artist) {
      let j = i + 1;
      while (j < out.length && out[j].artist === out[i - 1].artist) j++;
      if (j < out.length) [out[i], out[j]] = [out[j], out[i]];
    }
  }
  return out;
}

/**
 * Kuyruğu karıştırır; `keepIndex >= 0` ise o öğe YERİNDE kalır ve yalnız
 * SONRASI karıştırılır (çalan şarkı kesilmesin diye). Fisher-Yates —
 * `sort(() => Math.random() - 0.5)` düzgün dağıtmaz.
 */
export function reshuffleQueue<T extends { userQueued?: boolean }>(
  queue: T[],
  keepIndex: number
): T[] {
  const head = keepIndex >= 0 ? queue.slice(0, keepIndex + 1) : [];
  const rest = keepIndex >= 0 ? queue.slice(keepIndex + 1) : [...queue];
  // Elle sıraya eklenenler karışmaz, çalanın hemen ardında kalır (Spotify).
  const pinned = rest.filter((i) => i.userQueued);
  const tail = rest.filter((i) => !i.userQueued);
  for (let i = tail.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [tail[i], tail[j]] = [tail[j], tail[i]];
  }
  return [...head, ...pinned, ...tail];
}

export function withPending(items: QueueItem[], idx: number, pending: QueueItem[]): QueueItem[] {
  if (pending.length === 0) return items;
  const ids = new Set(pending.map((p) => p.uid));
  const rest = items.filter((i) => !ids.has(i.uid));
  return [...rest.slice(0, idx + 1), ...pending, ...rest.slice(idx + 1)];
}
