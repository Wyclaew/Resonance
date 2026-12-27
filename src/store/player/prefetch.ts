// Sıradaki parçaların hazırlanması: adres, dosya, tarz denetimi.
import { invoke } from "@tauri-apps/api/core";
import type { QueueItem } from "../../types";
import { isTauri } from "../../lib/db";
import { isOffline } from "../../lib/net";
import { passesStyle } from "../../lib/styleGate";
import { premeasure } from "../../lib/loudness";
import { useSettingsStore } from "../useSettingsStore";
import { useAppStore } from "../useAppStore";
import { topUpQueue } from "./feed";
import { usePlayerStore } from "../usePlayerStore";

/**
 * Ağ yokken önden hazırlık yalnız boşa süreç açar (yt-dlp çağrı başına ~30 sn
 * deniyor). Bağlantı gelince kaldığı yerden sürer.
 */
let waiting = false;
function waitForNetwork(): boolean {
  if (!isOffline()) return false;
  if (!waiting) {
    waiting = true;
    window.addEventListener(
      "online",
      () => {
        waiting = false;
        prefetchNext();
      },
      { once: true }
    );
  }
  return true;
}

/** Çalan dahil adresi önden çözülen şarkı sayısı. */
const PREWARM_COUNT = 5;

// Sıradaki parçaları arka planda indir/hazırla → hızlı arka arkaya geçişler de
// anlık olur. 3 önden hazırlanır (zaten cache'tekiler yt-dlp bile çağırmaz).
/**
 * ⭐ ADRES ISITMA — sıradaki şarkıların indirme adreslerini ÖNDEN çöz.
 *
 * ÖLÇÜM (2026-08-19): bir şarkının hazır olması ~3.3 sn ve bunun 2.45 sn'si
 * ADRES ÇÖZÜMÜ; indirmenin kendisi 0.8 sn. Yani hızlanmanın asıl kaldıracı
 * paralel indirme değil, adresi önceden çözmüş olmak. Dosya indirmek pahalı
 * olduğu için yalnız 2 şarkı prefetch edilir; adres çözümü ucuz ve toplu
 * yapılabildiği için daha fazlası ısıtılır.
 *
 * Tekrar çağırmak bedava: hazır, adresi bilinen ya da az önce sonuçsuz kalan
 * şarkıları Rust eler ve gerekmedikçe süreç başlatmaz (prepare.rs).
 *
 * ⚠️ prefetchNext'e bağlı BIRAKILAMAZ: o yalnız şarkı yüklenirken çalışır.
 * Uygulama duraklatılmış açıldığında kuyruk hazırdır ama hiç ısıtılmazdı →
 * kullanıcı play'e bastığında yine 2.5 sn beklerdi.
 */
export function prewarmQueueUrls(): void {
  if (!isTauri() || waitForNetwork()) return;
  if (!useSettingsStore.getState().prefetchEnabled) return;
  const { queue, queueIndex } = usePlayerStore.getState();
  const ids = queue
    .slice(Math.max(0, queueIndex), Math.max(0, queueIndex) + PREWARM_COUNT)
    .filter((i) => i.source !== "local" && i.sourceId)
    .map((i) => i.sourceId);
  if (ids.length === 0) return;
  invoke("prewarm_urls", { sourceIds: ids }).catch(() => {});
}

// Ağa göre önerilen tampon (native_dl::health). 60 sn'de bir tazelenir.
export let dynamicBuffer = 5;
export let bufferCheckedAt = 0;
export function refreshBufferSize(): void {
  if (!isTauri()) return;
  const now = Date.now();
  if (now - bufferCheckedAt < 60_000) return;
  bufferCheckedAt = now;
  invoke<{ mbps: number; failRate: number; buffer: number }>("download_health")
    .then((h) => {
      if (h.buffer >= 1 && h.buffer <= 12) dynamicBuffer = h.buffer;
    })
    .catch(() => {});
}

/** Kuyruk değişti ama çalan şarkı aynı → yalnız hazırlığı tazele. */
export function scheduleLoadPrefetchOnly(): void {
  prewarmQueueUrls();
  setTimeout(() => prefetchNext(), 300);
}

export function prefetchNext() {
  if (!isTauri()) return;
  if (!useSettingsStore.getState().prefetchEnabled) return;
  const { queue, queueIndex } = usePlayerStore.getState();
  prewarmQueueUrls();

  // ⭐ AKILLI TAMPON (v1.8.2): sabit sayı yerine AĞA GÖRE.
  // Rust tarafı son 20 indirmenin hızını ve başarı oranını ölçüyor
  // (native_dl::health): bağlantı yavaş/kopuyorsa tampon 8'e çıkar (müzik
  // durmasın), hızlı ve sorunsuzsa 3'e iner (boşuna veri/disk harcanmasın).
  // Sağlık sorgusu ucuz ama her şarkıda gerekmiyor → 60 sn'de bir tazelenir.
  refreshBufferSize();
  // Ambiyans ekranında yalnız SIRADAKİ hazırlanır: tasarruf, ama müzik kesilmez.
  const bufferSize = useAppStore.getState().idle ? 1 : dynamicBuffer;

  // ⭐ ÇEVRİMDIŞI TAMPON (v1.8.1): 2 → 5 şarkı.
  // Neden artık güvenli: adresler önden çözülüyor (prewarm) ve indirmeyi
  // kendi indiricimiz yapıyor → şarkı başına yt-dlp süreci başlatılmıyor.
  // Eskiden 3 paralel hazırlık YouTube hız sınırını tetikliyordu; darboğaz
  // ortadan kalkınca tamponu büyütmek ağ koptuğunda/YouTube tıkandığında
  // müziğin devam etmesini sağlıyor. İstekler Rust tarafında sıraya giriyor
  // (dl_semaphore, adres çözümü tek tek ve çalma isteğinden sonra), yani 5
  // istek aynı anda ağa çıkmıyor.
  const offline = waitForNetwork();
  for (let i = 1; i <= bufferSize; i++) {
    const item = queue[queueIndex + i];
    if (!item) break;
    if (item.source === "local") continue;
    // Ağ yokken yalnız inmiş dosyaların sesi ölçülür.
    void (offline ? Promise.resolve(true) : prepareItem(item)).then((kept) => {
      // Sıradaki birkaç parça ÇALMADAN ölçülsün: kazanç başlarken hazır olur.
      if (kept && i <= MEASURE_AHEAD && useSettingsStore.getState().normalizeVolume) {
        void premeasure(item.id, item.sourceId);
      }
    });
  }
}
export const MEASURE_AHEAD = 2;

/**
 * Tek kısa kopma, sıradaki şarkıyı şimdiki bitene dek hazırlıksız bırakıyordu.
 * Yalnız HEMEN sıradaki yeniden denenir ve sayı sınırlıdır: silinmiş video için
 * şarkı boyunca süreç açılmasın.
 */
const RETRY_MS = 20_000;
const MAX_RETRIES = 3;
let retry: { uid: string; tries: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
function retryNext(item: QueueItem): void {
  const isNext = () => {
    const { queue, queueIndex } = usePlayerStore.getState();
    return queue[queueIndex + 1]?.uid === item.uid;
  };
  if (!isNext()) return;
  if (retry?.uid !== item.uid) {
    if (retry?.timer) clearTimeout(retry.timer);
    retry = { uid: item.uid, tries: 0, timer: null };
  }
  const r = retry;
  if (r.timer || r.tries >= MAX_RETRIES) return;
  r.tries += 1;
  r.timer = setTimeout(() => {
    r.timer = null;
    if (isNext()) prefetchNext();
  }, RETRY_MS);
}

/**
 * Sıradaki parçayı indirir; tarzlı listenin ÖNERİSİYSE sesinden denetler ve
 * tarza uymuyorsa çalmadan sıradan çıkarır (lib/styleGate.ts). Elle eklenene,
 * listenin kendi şarkısına ve çalan parçaya dokunulmaz.
 * @returns parça sırada kaldı mı
 */
export async function prepareItem(item: QueueItem): Promise<boolean> {
  try {
    await invoke("prefetch_audio", {
      sourceId: item.sourceId,
      cookiesBrowser: useSettingsStore.getState().cookiesBrowser,
    });
  } catch {
    retryNext(item);
    return true; // sırada kalır: olmazsa çalma yolu kendi çözümünü arar
  }
  if (!item.isRecommendation || item.userQueued) return true;
  if (await passesStyle(item.playlistId, item)) return true;
  let removed = false;
  usePlayerStore.setState((s) => {
    const at = s.queue.findIndex((q) => q.uid === item.uid);
    if (at <= s.queueIndex) return {}; // çalıyor, çaldı ya da artık yok
    removed = true;
    return { queue: s.queue.filter((q) => q.uid !== item.uid) };
  });
  if (!removed) return true;
  console.info("[resonance] öneri listenin tarzına uymadı, çalmadan atlandı");
  prefetchNext(); // boşalan yere kayan parça da hazırlansın
  topUpQueue();
  return false;
}
