// Ses düzeyi ve "kaldığın yerden devam" kaydı.
import type { QueueItem } from "../../types";
import { publishNowPlaying } from "../../lib/nowPlaying";
import { publishDeviceQueue } from "../../lib/deviceQueue";
import { queueWindow } from "../../lib/advance";
import { useSettingsStore } from "../useSettingsStore";
import { heardAt } from "./listening";
import { DISCOVERY_ID } from "./types";
import { usePlayerStore } from "../usePlayerStore";

// Ses düzeyini ayarlara debounce'lu kaydet (sürükleme sırasında DB'yi yormamak için).
export let volSaveTimer: ReturnType<typeof setTimeout> | undefined;
export function persistVolume(v: number) {
  const s = useSettingsStore.getState();
  if (!s.rememberVolume) return;
  clearTimeout(volSaveTimer);
  volSaveTimer = setTimeout(() => s.update("savedVolume", v), 600);
}

// Son çalan şarkı + pozisyonu ayarlara kaydet (kaldığın yerden devam). Tick her
// 250ms geldiği için throttle'lanır (~5sn'de bir yazılır).
export let lastStateSave = 0;
// Çalan durumu settings'e yazar (kaldığın yerden devam).
// ⭐ KEŞFET AKTİFSE tüm kuyruğu kaydeder → kapat-aç son Keşfet partisini aynen
// getirir, reroll atmadıkça değişmez (kullanıcı isteği). Değilse tek şarkı
// (mode yok = geriye dönük uyumlu "single").
// Son yazılan kuyruk (referansla karşılaştırılır: store kuyruğu yerinde değiştirmez).
export let savedQueue: QueueItem[] | null = null;
export let savedUid = "";
export let savedDiscovery = false;
export function persistPlaybackState(force = false) {
  const st = usePlayerStore.getState();
  const c = st.current;
  if (!c) return;
  const now = Date.now();
  if (!force && now - lastStateSave < 5000) return;
  lastStateSave = now;

  // Cihazlar arası devam: bu cihazın durumunu senkronlanan tabloya yaz
  // (kendi içinde 15 sn throttle'lı). Zorunlu kayıt (oynat/duraklat/atla/
  // parça değişimi) throttle'ı DELER ve hızlı gönderilir: telefon kumandası
  // konumu ve durumu bu satırdan okuyor, yoksa 20 sn'ye kadar geride kalıyordu.
  void publishNowPlaying(c, st.positionMs, st.status === "playing", force);

  const isDiscovery =
    st.radioActive && st.radioPlaylistId === DISCOVERY_ID && st.queue.length > 0;
  const win = queueWindow(st.queue, st.queueIndex);
  // ⭐ Kuyruk yalnız DEĞİŞİNCE yazılır; akan konum ayrı ve küçük bir kayıttır
  // (eskiden tüm kuyruk 5 saniyede bir yeniden yazılıyordu).
  const settings = useSettingsStore.getState();
  if (st.queue !== savedQueue || c.uid !== savedUid || isDiscovery !== savedDiscovery) {
    savedQueue = st.queue;
    savedUid = c.uid;
    savedDiscovery = isDiscovery;
    const payload = isDiscovery
      ? JSON.stringify({
          mode: "discovery",
          queue: win.queue,
          queueIndex: win.index,
          seedArtists: st.discoverySeedArtists,
          filters: st.discoveryFilters,
          positionMs: st.positionMs,
        })
      : JSON.stringify({
          track: {
            id: c.id,
            source: c.source,
            sourceId: c.sourceId,
            title: c.title,
            artist: c.artist,
            album: c.album,
            thumbnail: c.thumbnail,
            durationMs: c.durationMs,
          },
          positionMs: st.positionMs,
        });
    void settings.update("resumeState", payload);
  }
  void settings.update(
    "resumePosition",
    JSON.stringify({ id: c.id, ms: Math.floor(st.positionMs), at: heardAt(c.uid) })
  );

  // ⭐ Aynı durumu BULUTA da yaz (lib/deviceQueue.ts). resumeState cihaza özel
  // kalır (settings senkronlanmıyor); cihazlar arası devam bu tablodan gelir.
  void publishDeviceQueue(
    isDiscovery ? "discovery" : "normal",
    win.queue,
    win.index,
    st.positionMs,
    isDiscovery ? null : st.radioPlaylistId ?? c.playlistId ?? null,
    st.discoveryFilters,
    st.discoverySeedArtists
  );
}
