// Öneriyle besleme: serpiştirme, sonsuz radyo, keşif hazırlığı.
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "../../lib/db";
import { isOffline } from "../../lib/net";
import { sortAhead } from "../../lib/learning";
import { currentWeight, getRecommendations, recordRecommended, songCore } from "../../lib/recommender";
import type { QueueItem } from "../../types";
import type { Recommendation } from "../../lib/recommender";
import { recommendFor } from "../../lib/playlistRadio";
import { useSettingsStore } from "../useSettingsStore";
import { DISCOVERY_ID } from "./types";
import { toRecItem, spreadByArtist } from "./queue";
import { dynamicBuffer, prefetchNext, prepareItem } from "./prefetch";
import { usePlayerStore } from "../usePlayerStore";

/**
 * ⭐ KUYRUK NESLİ: sıradakiler baştan kurulunca artar (yeni çalma, yeni keşif,
 * başka tarz, geri yükleme…). Hazırlanması saniyeler süren öneri, başladığı nesil
 * geçtiyse uygulanmaz: eski tarzın beslemesi yeni sıraya karışıyor, geç biten
 * keşif o arada seçilen şarkıyı eziyordu. Şarkı geçişi nesli DEĞİŞTİRMEZ.
 */
let epoch = 0;
export const queueEpoch = (): number => epoch;
export function newQueueEpoch(): number {
  return ++epoch;
}

// Öneri getir ve MEVCUT kuyruğa, queueIndex sonrasında recEveryN aralıkla
// serpiştir. Hem startSmartShuffle (taze karışık kuyruk) hem de akıllı-karışığa
// geçiş (mevcut kuyruk korunur) tarafından paylaşılır.
export async function fetchAndInterleave(
  playlistId: string,
  extraExclude: string[] = []
) {
  const s = useSettingsStore.getState();
  if (!s.recEnabled || (!s.recYouTube && !s.recLibrary)) return;
  const st = usePlayerStore.getState();
  const remaining = Math.max(1, st.queue.length - st.queueIndex);
  const started = epoch;
  try {
    const exclude = new Set<string>([
      ...extraExclude,
      ...st.queue.map((i) => i.id),
      ...st.skippedRecIds,
      ...recommendedThisSession,
    ]);
    // Listeye özel öneri (lib/playlistRadio.ts): tohumlar listeden/tarzından.
    const recs = await recommendFor({
      playlistId,
      excludeIds: exclude,
      excludeCores: buildExcludeCores(),
      limit: Math.max(2, Math.ceil(remaining / s.recEveryN) + 1),
      useYouTube: s.recYouTube,
      useLibrary: s.recLibrary,
      halfLifeDays: s.karmaHalfLifeDays,
    });
    if (recs.length === 0 || started !== epoch) return;
    rememberRecs(recs);
    const spread = spreadByArtist(recs);
    usePlayerStore.setState((state) => {
      if (!state.radioActive || state.radioPlaylistId !== playlistId) return {};
      const q = [...state.queue];
      const recItems = spread.map((r) => toRecItem(r, playlistId));
      // Mevcut konumdan sonra her recEveryN parçada bir öneri ekle.
      let insertAt = state.queueIndex + s.recEveryN + 1;
      let ri = 0;
      while (ri < recItems.length && insertAt <= q.length) {
        q.splice(insertAt, 0, recItems[ri++]);
        insertAt += s.recEveryN + 1;
      }
      while (ri < recItems.length) q.push(recItems[ri++]);
      return { queue: q };
    });
    // Önerileri konumlarından bağımsız hemen prefetch et (sıra gelince hazır olsun).
    if (isTauri() && s.prefetchEnabled) {
      const ids = new Set(recs.map((r) => r.id));
      for (const item of usePlayerStore.getState().queue) {
        if (item.isRecommendation && ids.has(item.id)) void prepareItem(item);
      }
    }
  } catch (e) {
    console.error("[resonance] öneriler serpiştirilemedi:", e);
  }
}

// Bu oturumda önerilen tüm parça id'leri — aynı şarkının tekrar tekrar
// önerilmesini engeller (kullanıcı "sürekli aynı şeyler geliyor" demişti).
export const recommendedThisSession = new Set<string>();
// Aynı şarkının FARKLI kaydı/versiyonu (başka sanatçıdan, slowed+reverb vb.)
// farklı ID taşır → ID dışlaması yetmez. Önerilen şarkıların "adı çekirdeği"
// burada tutulur ve her öneri isteğine geçirilir (partiler arası tekrar engeli).
export const recommendedCoresThisSession = new Set<string>();

// Öneri isteklerine geçilecek çekirdek dışlama kümesi: bu oturumda önerilenler
// + hâlihazırda kuyrukta olanlar.
export function buildExcludeCores(): Set<string> {
  const cores = new Set<string>(recommendedCoresThisSession);
  for (const it of usePlayerStore.getState().queue) {
    cores.add(songCore(it.title, it.artist));
  }
  return cores;
}

// Kabul edilen önerileri oturum hafızasına (id + çekirdek) işle.
// Bir öneri partisini hangi sanatçıların radyoları getirdi (benzersiz).
export function seedArtistsOf(recs: Recommendation[]): string[] {
  return [...new Set(recs.map((r) => r.seedArtist).filter(Boolean) as string[])];
}

export function rememberRecs(recs: Recommendation[]) {
  for (const r of recs) {
    recommendedThisSession.add(r.id);
    recommendedCoresThisSession.add(songCore(r.title, r.artist));
  }
}

// --- Keşif prewarm: açılışta (ve her keşif başlangıcından sonra) arka planda bir
// öneri partisi hazırlanır ve ilk şarkı indirilir; böylece Keşfet'e basınca
// ANINDA başlar. Kayıt YAPILMAZ (record:false) — kullanılmadan "harcanmasın";
// kullanılınca recordRecommended ile kaydedilir. ---
export let discoveryPrewarm: Recommendation[] | null = null;
export let prewarming = false;
/** Hazır partiyi alır; aynı parti ikinci kez verilmez. */
export function takePrewarm(): Recommendation[] | null {
  const recs = discoveryPrewarm;
  discoveryPrewarm = null;
  return recs;
}
/** Hazır parti artık geçerli değil (filtre ya da tarz değişti). */
export function dropPrewarm(): void {
  discoveryPrewarm = null;
}
export async function prewarmDiscovery() {
  if (prewarming || discoveryPrewarm || !isTauri() || isOffline()) return;
  const s = useSettingsStore.getState();
  if (!s.recEnabled || (!s.recYouTube && !s.recLibrary)) return;
  prewarming = true;
  const { discoveryFilters: filters, lockedSeedArtist: locked } = usePlayerStore.getState();
  try {
    const recs = await getRecommendations({
      playlistId: DISCOVERY_ID,
      filters,
      lockedSeedArtist: locked ?? undefined,
      excludeIds: new Set(recommendedThisSession),
      excludeCores: buildExcludeCores(),
      limit: 20,
      useYouTube: s.recYouTube,
      useLibrary: s.recLibrary,
      halfLifeDays: s.karmaHalfLifeDays,
      record: false, // kullanılana kadar geçmişe yazma
    });
    // Hazırlanırken filtre ya da tarz değiştiyse bu parti artık yanlış türdendir.
    const now = usePlayerStore.getState();
    if (now.discoveryFilters !== filters || now.lockedSeedArtist !== locked) return;
    if (recs.length > 0) {
      discoveryPrewarm = recs;
      // İlk şarkıyı indirmeye başla → buton anında tepki versin.
      if (s.prefetchEnabled) {
        invoke("prefetch_audio", {
          sourceId: recs[0].sourceId,
          cookiesBrowser: s.cookiesBrowser,
        }).catch(() => {});
      }
    }
  } catch (e) {
    console.error("[resonance] keşif prewarm başarısız:", e);
  } finally {
    prewarming = false;
  }
}

// Radyo/keşifte sırada hep bu kadar (yaklaşık) şarkı yüklü tutulur; altına
// inince hemen tamamlanır.
export const TARGET_QUEUE_AHEAD = 20;

// Radyo uzun oturumda tükenmesin: kuyruk sonuna yaklaşınca arka planda yeni
// öneri çekip ekler (sonsuz radyo). Ekran koruyucu aktifken çalışmaz.
let feeding: { epoch: number; task: Promise<number> } | null = null;
export const FEED_TIMEOUT_MS = 40_000;
/**
 * Kuyruğu önerilerle uzatır; kaç parça eklendiğini döndürür. Aynı anda tek
 * besleme çalışır: süren varsa yeni çağrı ONUN sonucunu bekler (eskiden sessizce
 * dönüyordu ve "bitince çal" isteği kayboluyordu).
 *
 * @param relaxed tekrar engelleri gevşetilir (tarz ve filtre AYNI kalır).
 */
export function feedQueue(relaxed = false): Promise<number> {
  // Eski neslin beslemesi bu kuyruğa bir şey eklemeyecek; onu bekleme.
  if (feeding?.epoch === epoch) return feeding.task;
  const timeout = new Promise<number>((r) => setTimeout(() => r(0), FEED_TIMEOUT_MS));
  const task: Promise<number> = Promise.race([addRecommendations(relaxed), timeout])
    .catch((e) => {
      console.error("[resonance] radyo beslenemedi:", e);
      return 0;
    })
    .finally(() => {
      if (feeding?.task === task) feeding = null;
    });
  feeding = { epoch, task };
  return task;
}

export async function addRecommendations(relaxed: boolean): Promise<number> {
  if (!isTauri()) return 0;
  const st = usePlayerStore.getState();
  if (!st.radioActive || !st.radioPlaylistId) return 0;
  const s = useSettingsStore.getState();
  if (!s.recEnabled || (!s.recYouTube && !s.recLibrary)) return 0;
  const started = epoch;
  const playlistId = st.radioPlaylistId;
  const discovery = playlistId === DISCOVERY_ID;
  // Sıradaki (upcoming) şarkı sayısı hep TARGET_QUEUE_AHEAD (~20) tutulsun:
  // eksiği kadar öneri çek.
  const upcoming = st.queue.length - st.queueIndex - 1;
  const needed = Math.max(TARGET_QUEUE_AHEAD - upcoming, 6);
  const exclude = new Set<string>([
    ...st.queue.map((i) => i.id),
    ...st.skippedRecIds,
    ...(relaxed ? [] : recommendedThisSession),
  ]);
  const recs = await recommendFor({
    playlistId,
    // Keşfet'te besleme de AYNI filtreyle devam etmeli; yoksa kuyruk
    // ilerledikçe seçtiğin tür sessizce kaybolurdu.
    filters: discovery ? st.discoveryFilters : undefined,
    lockedSeedArtist:
      discovery && !relaxed ? st.lockedSeedArtist ?? undefined : undefined,
    excludeIds: exclude,
    excludeCores: relaxed ? new Set<string>() : buildExcludeCores(),
    limit: needed,
    useYouTube: s.recYouTube,
    useLibrary: s.recLibrary,
    halfLifeDays: s.karmaHalfLifeDays,
    record: !discovery, // Keşfet'te ancak kuyruğa girince yazılır (aşağıda)
  });
  if (recs.length === 0) return 0;
  // Filtre zevkten ayrıdır, kilitli tarzı kullanıcı seçti: ikisinde de dizilmez.
  const weight =
    discovery && st.discoveryFilters.length === 0 && !st.lockedSeedArtist
      ? await currentWeight(s.karmaHalfLifeDays).catch(() => null)
      : null;
  const now = usePlayerStore.getState();
  // Bu arada başka bir şey açıldıysa sonuç ona ait değildir.
  if (started !== epoch || !now.radioActive || now.radioPlaylistId !== playlistId) return 0;
  rememberRecs(recs);
  if (discovery) void recordRecommended(recs);
  const filtered = discovery && st.discoveryFilters.length > 0;
  const items = spreadByArtist(recs).map((r) => toRecItem(r, playlistId, filtered));
  usePlayerStore.setState((state) => {
    const queue = [...state.queue, ...items];
    // Beklerken tarz kilitlendiyse ya da filtre açıldıysa dizilmez.
    const free = weight && state.discoveryFilters.length === 0 && !state.lockedSeedArtist;
    return { queue: free ? arrangeAhead(queue, state.queueIndex, weight) : queue };
  });
  prefetchNext();
  return items.length;
}

/** Hemen sıradaki bu kadar şarkının yeri değişmez: görüldü ve hazırlandı. */
const KEEP_NEXT = 5;
/**
 * ⭐ Bekleyen önerilerin uzak kısmı, son tepkilere göre yeniden dizilir. Yoksa
 * bugün öğrenilen ~20 şarkı sonra duyulur ve hiç sırası gelmeyenler (%44)
 * rastgele olurdu. Şarkı eklenmez, çıkmaz; ölçüm scripts/taste/README.md.
 */
export function arrangeAhead(
  queue: QueueItem[],
  queueIndex: number,
  weight: (t: QueueItem) => number
): QueueItem[] {
  const keep = queueIndex + 1 + Math.max(KEEP_NEXT, dynamicBuffer);
  return sortAhead(queue, keep, "ahead", {
    // `uid` yeniden açılışta değişir; parça kimliği her cihazda aynı sırayı verir.
    id: (i) => i.id,
    weight,
    source: (i) => i.seedArtist ?? "",
    fixed: (i) =>
      !i.isRecommendation || !!i.userQueued || !!i.pinned || !!i.isProbe || i.recSource === "library",
  });
}

/** Kuyruk azaldıysa arka planda tamamla. */
export function topUpQueue(): void {
  const { queue, queueIndex, radioActive } = usePlayerStore.getState();
  // Ağ yokken her şarkıda sonuçsuz radyo süreçleri açılmasın; ağ dönünce ilk
  // şarkı geçişi kuyruğu yine doldurur.
  if (isOffline()) return;
  if (radioActive && queue.length - queueIndex - 1 < TARGET_QUEUE_AHEAD) void feedQueue();
}

/** Kuyruk sonunda beslenecek bağlam: çalan liste, yoksa Keşfet. */
export function activateRadio(): void {
  const st = usePlayerStore.getState();
  if (st.radioActive && st.radioPlaylistId) return;
  usePlayerStore.setState({
    radioActive: true,
    radioPlaylistId: st.current?.playlistId ?? DISCOVERY_ID,
  });
}
