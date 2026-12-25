import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { register } from "@tauri-apps/plugin-global-shortcut";
import type {
  PlaybackStatus,
  QueueItem,
  RepeatMode,
  ShuffleMode,
  Track,
} from "../types";
import { isTauri } from "../lib/db";
import {
  getRecommendations,
  recordRecommended,
  songCore,
  type Recommendation,
} from "../lib/recommender";
import { recordPlay } from "../lib/history";
import { recommendFor } from "../lib/playlistRadio";
import { passesStyle } from "../lib/styleGate";
import { playModeOf, savePlayMode } from "../lib/playMode";
import {
  getPlaylistStyle,
  invalidatePlaylistTaste,
  isRealPlaylist,
} from "../lib/playlistProfile";
import { ensureTrack, relinkTrack } from "../lib/playlists";
import { noteListen } from "../lib/mood";
import { publishNowPlaying } from "../lib/nowPlaying";
import { publishDeviceQueue } from "../lib/deviceQueue";
import { gainForTrack, knownGain, premeasure } from "../lib/loudness";
import { listDownloads } from "../lib/library";
import {
  MAX_QUICK_SKIPS,
  nextStep,
  queueWindow,
  retryDelay,
  type ExitReason,
} from "../lib/advance";
import { setArtistPref, PREF_MORE } from "../lib/prefs";
import { useSettingsStore } from "./useSettingsStore";
import { volumeCap } from "../lib/volume";
import { useToastStore } from "./useToastStore";
import { useAppStore } from "./useAppStore";
import { t } from "../lib/i18n";

// Oynatıcı durumu — Rust ses motoruna (rodio) Tauri komutlarıyla bağlı.
// Pozisyon/durum, ses thread'inden gelen "playback-tick" olayıyla güncellenir.

type KarmaTrack = Track & { karma?: number };

interface PlayerState {
  status: PlaybackStatus;
  current: QueueItem | null;
  queue: QueueItem[];
  queueIndex: number;

  positionMs: number;
  durationMs: number;
  volume: number;
  muted: boolean;
  /** Çalan parçanın ses eşitleme kazancı (lib/loudness.ts). 1 = düzeltme yok. */
  trackGain: number;
  shuffleMode: ShuffleMode;
  repeat: RepeatMode;

  // Resonance Radyosu
  radioActive: boolean;
  radioPlaylistId: string | null;
  skippedRecIds: Set<string>;
  discovering: boolean; // keşif hazırlanıyor (Sidebar butonu spinner gösterir)
  // Şu anki keşif partisini getiren seed sanatçılar — "reroll"da dışlanır.
  discoverySeedArtists: string[];
  /** Keşfet filtreleri (lib/filters.ts id'leri). Boş = saf öğrenme algoritması. */
  discoveryFilters: string[];
  /** ⭐ TARZ KİLİDİ: bu tohum sanatçı sabitlenirse yeni partiler ağırlıklı
   *  ondan beslenir ("bu tarzda devam et"). null = kilit yok. */
  lockedSeedArtist: string | null;

  // Uyku zamanlayıcı
  sleepTimerEndsAt: number | null;
  setSleepTimer: (minutes: number | null) => void;
  /** Çalan şarkı bitince dur (süreye değil parçaya bağlı uyku). */
  sleepAfterTrack: boolean;
  setSleepAfterTrack: (on: boolean) => void;

  error: string | null;

  playNow: (
    track: Track,
    queue?: Track[],
    playlistId?: string,
    /** Bu milisaniyeden başlat (cihazlar arası "kaldığın yerden devam"). */
    startMs?: number
  ) => void;
  /** Saf rastgele çalma (öneri serpiştirmesi YOK) — listedeki şarkılar karışır. */
  playShuffled: (tracks: Track[], playlistId?: string) => void;
  startSmartShuffle: (tracks: KarmaTrack[], playlistId: string) => Promise<void>;
  startDiscovery: (opts?: { force?: boolean }) => Promise<void>;
  rerollDiscovery: () => Promise<void>;
  /** "Bunu daha çok böyle": çalanı bozmadan SIRADAKİLERİ bu tarza çevirir. */
  moreLikeThis: (item: QueueItem) => Promise<void>;
  setDiscoveryFilters: (ids: string[]) => void;
  setLockedSeedArtist: (artist: string | null) => void;
  restoreState: (track: Track, positionMs: number) => void;
  /** Tam kuyruğu duraklatılmış olarak geri yükler (cihazlar arası devam). */
  restoreQueue: (queue: QueueItem[], index: number, positionMs: number) => void;
  restoreDiscovery: (state: DiscoveryResume) => void;
  toggle: () => void;
  /** Yön belli olan komutlar (medya tuşu, uzaktan kumanda): tekrarı zararsız. */
  pause: () => void;
  resume: () => void;
  next: (reason?: ExitReason) => void;
  prev: () => void;
  jumpTo: (index: number) => void;
  removeFromQueue: (uid: string) => void;
  /** Çalanın hemen ardına koy. */
  playNext: (track: Track) => void;
  /** Elle eklenenlerin sonuna koy — listenin geri kalanından/önerilerden önce. */
  addToQueue: (track: Track) => void;
  moveInQueue: (from: number, to: number) => void;
  seek: (ms: number) => void;
  setVolume: (v: number) => void;
  toggleMute: () => void;
  cycleShuffle: () => void;
  cycleRepeat: () => void;
}

// Kapat-aç arası Keşfet kuyruğunu hatırlamak için kaydedilen hafif durum.
interface DiscoveryResume {
  queue: QueueItem[];
  queueIndex: number;
  seedArtists: string[];
  /** Kaydedilen Keşfet filtreleri — besleme aynı türle devam etsin. */
  filters?: string[];
  positionMs: number;
}

const repeatOrder: RepeatMode[] = ["off", "all", "one"];

// Keşif modu: playlist'e bağlı olmayan, tamamen öğrenen algoritmanın önerileriyle
// ilerleyen radyo. Bu özel kimlik radioPlaylistId olarak kullanılır.
export const DISCOVERY_ID = "__discovery__";
const WEEKLY_ID = "smart:discoverWeek";

function toQueueItem(t: Track, playlistId?: string): QueueItem {
  return { ...t, uid: crypto.randomUUID(), playlistId };
}

// Karma ağırlıklı karıştırma: yüksek karma daha öne, downvote'lu geriye.
function weightedShuffle(tracks: KarmaTrack[]): KarmaTrack[] {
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
function toRecItem(r: Recommendation, playlistId: string): QueueItem {
  return {
    ...r,
    uid: crypto.randomUUID(),
    playlistId,
    isRecommendation: true,
    recSource: r.recSource,
    recReason: r.reason,
    // Tarz vekili + prob işareti kuyrukta TAŞINMALI: oturum modu parça
    // bittiğinde bunlara bakıyor (bkz. recordOutgoing → noteListen).
    seedArtist: r.seedArtist,
    isProbe: r.isProbe,
  };
}

// Çeşitlilik: bir öneri dizisinde arka arkaya AYNI sanatçı gelmesin. İki komşu
// öğe aynı sanatçıysa, sonraki farklı sanatçılı öğeyle yer değiştirilir.
function spreadByArtist<T extends { artist: string }>(items: T[]): T[] {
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

// Öneri getir ve MEVCUT kuyruğa, queueIndex sonrasında recEveryN aralıkla
// serpiştir. Hem startSmartShuffle (taze karışık kuyruk) hem de akıllı-karışığa
// geçiş (mevcut kuyruk korunur) tarafından paylaşılır.
async function fetchAndInterleave(
  playlistId: string,
  extraExclude: string[] = []
) {
  const s = useSettingsStore.getState();
  if (!s.recEnabled || (!s.recYouTube && !s.recLibrary)) return;
  const st = usePlayerStore.getState();
  const remaining = Math.max(1, st.queue.length - st.queueIndex);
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
    if (recs.length === 0) return;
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

// ⭐ ÇALMAK İSTENİYOR MU? Tek bayrak. Yalnız kullanıcının isteği değiştirir
// (oynat/duraklat, uyku zamanlayıcı, "bitince dur"). Hata, ağ kopması ya da
// kuyruğun bitmesi DEĞİŞTİRMEZ: o durumlarda oynatıcı kendisi çözüm arar.
let wantPlaying = false;
// Ses motorunda bu yüklemeye ait bir parça var mı? (açılışta "kaldığın yerden
// devam": current var ama yüklenmemiş → play'e basınca konumdan yüklenir.)
let engineLoaded = false;
// `play_track` çağrıldı, cevabı bekleniyor.
let loadPending = false;
// ⭐ YÜKLEME NUMARASI: her yeni istek bunu artırır ve Rust tarafına da gider.
// Motorun tick/bitiş/hata olayları numarayı geri taşır; numarası eski olan
// olay YOK SAYILIR. Aksi hâlde yeni parça inerken biten eski parça yeni
// seçimi atlatıyor, eski bir önerinin hatası çalan şarkıyı geçiyordu.
let currentLoadToken = 1;
function newLoadToken(): number {
  clearTimeout(loadWatchdog);
  clearTimeout(retryTimer);
  retryTimer = undefined;
  loadPending = false;
  return ++currentLoadToken;
}

// ⭐ SES SEVİYESİ EŞİTLEME (v1.8.0). Kazanç artık parçanın KENDİSİYLE birlikte
// ses motoruna gider (`play_track.gain`) ve ilk örnekten itibaren geçerlidir;
// şarkı başladıktan sonra DEĞİŞMEZ. Ölçümü henüz olmayan parça, ölçülmüş
// parçaların ortancasıyla başlar (lib/loudness.ts) ve arka planda ölçülür.
function pushVolume(): void {
  if (!isTauri()) return;
  const { volume, muted } = usePlayerStore.getState();
  invoke("audio_set_volume", { volume: muted ? 0 : Math.min(volume, volumeCap()) }).catch(() => {});
}

const GAIN_WAIT_MS = 400;
async function startGain(item: QueueItem): Promise<number> {
  if (!useSettingsStore.getState().normalizeVolume) return 1;
  if (item.source === "local") return 1;
  // Kazanç okuması çalmayı geciktirmesin.
  const late = new Promise<number>((r) => setTimeout(() => r(1), GAIN_WAIT_MS));
  return Promise.race([knownGain(item.id), late]);
}

/** Eşitleme ayarı çalarken açılıp kapatıldı: çalan parçaya da uygula. */
async function reapplyGain(): Promise<void> {
  const item = usePlayerStore.getState().current;
  if (!item || !isTauri()) return;
  const token = currentLoadToken;
  const on = useSettingsStore.getState().normalizeVolume && item.source !== "local";
  const gain = on ? await gainForTrack(item.id, item.sourceId) : 1;
  if (token !== currentLoadToken) return;
  usePlayerStore.setState({ trackGain: gain });
  invoke("audio_set_gain", { gain }).catch(() => {});
}

// ⭐ YÜKLEME BEKÇİSİ. `play_track` Rust tarafında dört katmanlı indirme +
// alternatif kaynak arayabildiği için uzun sürebilir; ama SONSUZA KADAR
// sürmemeli. Süre aşılırsa bu bir hatadır ve oynatıcı sıradakine geçer
// (eskiden duraklatıyordu: müzik duruyor, kullanıcı fark edince basıyordu).
const LOAD_TIMEOUT_MS = 45_000;
let loadWatchdog: ReturnType<typeof setTimeout> | undefined;
let loadingSince = 0;

async function loadAndPlay(item: QueueItem, startMs: number, token: number) {
  if (!isTauri() || token !== currentLoadToken) return;
  // Bekleme sırasında duraklatıldı: yükleme, play'e basılınca konumdan başlar.
  if (!wantPlaying) {
    usePlayerStore.setState({ status: "paused" });
    return;
  }
  loadingSince = Date.now();
  loadPending = true;
  clearTimeout(loadWatchdog);
  loadWatchdog = setTimeout(
    () => handleFailure(token, t("player.loadStuck")),
    LOAD_TIMEOUT_MS
  );
  // Crossfade YALNIZ normal geçişte anlamlı: kullanıcı elle şarkı seçtiyse
  // (ya da kaldığı yerden devam ediyorsa) anında geçiş beklenir.
  const fadeMs = startMs === 0 && crossfadeArmed ? crossfadeMs() : 0;
  crossfadeArmed = false;
  const gain = await startGain(item);
  if (token !== currentLoadToken) return;
  usePlayerStore.setState({ trackGain: gain });
  try {
    await invoke("play_track", {
      input: {
        sourceId: item.sourceId,
        durationMs: item.durationMs,
        trackId: item.id,
        resumeMs: Math.floor(startMs),
        fadeMs,
        loadId: token,
        gain,
        // Yerel dosya: indirme/akış yolları atlanır (bkz. lib/localFiles.ts).
        localPath: item.source === "local" ? item.sourceId : null,
        // Alternatif kaynak araması için: bu video inmezse aynı şarkının başka
        // yüklemesi bulunup çalınır (Rust: find_alternative).
        title: item.title,
        artist: item.artist,
      },
      cookiesBrowser: useSettingsStore.getState().cookiesBrowser,
    });
    if (token !== currentLoadToken) return;
    loadPending = false;
    engineLoaded = true;
    // Bekçi burada DURDURULMAZ: motor gerçekten çalmaya başlayınca (ilk tick).
    measureLater(item);
  } catch (e) {
    console.error("[resonance] play_track hatası:", e);
    handleFailure(token, String(e));
  }
}

/**
 * Ölçülmemiş parçayı arka planda ölçer; sonuç BİR SONRAKİ çalışta kullanılır.
 * Gecikme: indirirken çalınan parçanın dosyası önce tamamlansın.
 */
const MEASURE_DELAY_MS = 30_000;
function measureLater(item: QueueItem): void {
  if (item.source === "local" || !useSettingsStore.getState().normalizeVolume) return;
  setTimeout(() => void premeasure(item.id, item.sourceId), MEASURE_DELAY_MS);
}

// ── Hata toparlama ─────────────────────────────────────────────────────────

/** Art arda çalınamayan parça sayısı — başarılı çalmada sıfırlanır. */
let failStreak = 0;
let retryAttempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const FAILED_TOAST_MS = 9000;

function notePlaying(): void {
  clearTimeout(loadWatchdog);
  failStreak = 0;
  retryAttempt = 0;
}

/** Bir yükleme ya da çalma başarısız oldu (indirme, çözümleme, zaman aşımı). */
function handleFailure(token: number, message: string): void {
  if (token !== currentLoadToken) return; // eski yükleme: çalanı ETKİLEMEZ
  engineLoaded = false;
  failStreak++;
  const brief = message.split("\n")[0].slice(0, 140);
  usePlayerStore.setState({ error: message });
  if (!wantPlaying) {
    newLoadToken();
    usePlayerStore.setState({ status: "paused" });
    return;
  }
  const online = typeof navigator === "undefined" || navigator.onLine !== false;
  if (online && failStreak <= MAX_QUICK_SKIPS) {
    useToastStore
      .getState()
      .show(
        t("player.trackFailed") + (brief ? ` — ${brief}` : ""),
        "error",
        undefined,
        FAILED_TOAST_MS
      );
    usePlayerStore.getState().next("error");
    return;
  }
  void recover();
}

/** Ağ yok ya da art arda hata: elde olanı çal, o da yoksa aralıklarla dene. */
async function recover(): Promise<void> {
  const token = newLoadToken();
  usePlayerStore.setState({ status: "loading" });
  // Diskteki dosyalar da art arda çalınamıyorsa (ör. ses çıkışı yok) hızlı
  // döngüye girme; sıra zamanlayıcıda.
  if (failStreak <= MAX_QUICK_SKIPS * 2 && (await playFromDisk(token))) return;
  if (token !== currentLoadToken || !wantPlaying) return;
  if (retryAttempt === 0) {
    useToastStore
      .getState()
      .show(t("player.waitingRetry"), "info", undefined, FAILED_TOAST_MS);
  }
  retryTimer = setTimeout(retryNow, retryDelay(retryAttempt++));
}

/** Bekleyen yeniden denemeyi şimdi yap (zamanı geldi ya da ağ döndü). */
function retryNow(): void {
  if (!retryTimer) return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  const st = usePlayerStore.getState();
  if (!wantPlaying || st.status !== "loading") return;
  // Kuyruğun sonunda beklerken öneri kademeleri de yeniden denensin.
  if (waitingForFeed) {
    void feedAndPlay();
    return;
  }
  if (st.current) scheduleLoad(st.current, st.positionMs, true);
}

const DISK_SCAN_LIMIT = 60;

/** Diskte hazır bir parça bulup çalar: önce kuyruk, sonra indirilenler. */
async function playFromDisk(token: number): Promise<boolean> {
  if (!isTauri()) return false;
  const { queue, queueIndex } = usePlayerStore.getState();
  const cached = (i: QueueItem): Promise<boolean> =>
    i.source === "local"
      ? Promise.resolve(true)
      : invoke<boolean>("is_cached", { sourceId: i.sourceId }).catch(() => false);
  const order = [...queue.slice(queueIndex + 1), ...queue.slice(0, Math.max(0, queueIndex))];
  for (const item of order.slice(0, DISK_SCAN_LIMIT)) {
    if (!(await cached(item))) continue;
    if (token !== currentLoadToken || !wantPlaying) return true;
    const at = usePlayerStore.getState().queue.findIndex((q) => q.uid === item.uid);
    if (at < 0) continue;
    startQueueIndex(at);
    return true;
  }
  const downloads = await listDownloads().catch(() => [] as Track[]);
  if (token !== currentLoadToken || !wantPlaying) return true;
  const inQueue = new Set(queue.map((q) => q.id));
  const fresh = downloads.filter((d) => !inQueue.has(d.id));
  if (fresh.length === 0) return false;
  const items = reshuffleQueue(
    fresh.map((d) => toQueueItem(d)),
    -1
  );
  usePlayerStore.setState((st) => ({ queue: [...st.queue, ...items] }));
  startQueueIndex(usePlayerStore.getState().queue.length - items.length);
  return true;
}

/** Kuyruktaki bir öğeyi baştan çalar (sinyal yazmaz; onu çağıran yapar). */
function startQueueIndex(index: number, immediate = true): void {
  const item = usePlayerStore.getState().queue[index];
  if (!item) return;
  waitingForFeed = false;
  usePlayerStore.setState({
    queueIndex: index,
    current: item,
    status: "loading",
    positionMs: 0,
    durationMs: item.durationMs,
  });
  scheduleLoad(item, 0, immediate);
}

// Yüklemeyi kısa süre geciktir (debounce). Kullanıcı hızlıca şarkı geçerken
// HER basış ayrı bir indirme+play_track tetikleyip uygulamayı şişiriyordu; ayrıca
// indirmeler yarışıp ses motoru başka, arayüz başka şarkı gösteriyordu. Bu
// sarmalayıcı yalnızca EN SON seçilen şarkıyı (basış durduktan ~180ms sonra)
// yükler → tek indirme, arayüz-ses her zaman aynı.
let loadTimer: ReturnType<typeof setTimeout> | undefined;
let prefetchTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleLoad(item: QueueItem, startMs = 0, immediate = false) {
  // Yeni yükleme = eski hata geçersiz. `error` yalnız playNow türü girişlerde
  // temizleniyordu; atlama/geri/jump yollarında SON hata takılı kalıyor ve
  // mini oynatıcı çalan şarkının altında eski hatayı göstermeye devam ediyordu.
  if (usePlayerStore.getState().error) usePlayerStore.setState({ error: null });
  // Numara HEMEN alınır: bekleme süresince eski parçanın olayları karışmasın.
  const token = newLoadToken();
  wantPlaying = true;
  engineLoaded = false;
  loadingSince = Date.now();
  clearTimeout(loadTimer);
  // ⭐ 180 ms'lik debounce KULLANICI hızlı hızlı şarkı geçerken gereklidir;
  // ama şarkı KENDİ bitince beklemenin anlamı yok — o gecikme doğrudan
  // parçalar arası sessizliğe dönüşüyordu. Bitişte anında yükle.
  loadTimer = setTimeout(
    () => void loadAndPlay(item, startMs, token),
    immediate ? 0 : 180
  );
  // Prefetch'i daha uzun beklet: kullanıcı hızlıca şarkı geçerken geçilen
  // şarkılar boşuna indirilmesin — yalnızca durduktan sonra sıradakiler hazırlanır.
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => prefetchNext(), 1500);
}

let sleepTimeout: ReturnType<typeof setTimeout> | undefined;
// ⚠️ Fade'in BAŞLAMA zamanlayıcısı da tutulmalı: tutulmazsa iptal edilen bir
// zamanlayıcının fade'i, sonradan kurulan YENİ zamanlayıcının ortasında
// tetikleniyordu (sesi kendiliğinden kısılan, dakikalarca geri gelmeyen müzik).
let sleepFadeStart: ReturnType<typeof setTimeout> | undefined;
let sleepFade: ReturnType<typeof setInterval> | undefined;
let sleepBaseVolume = 0;
/** Fade sırasında kısılan sesi kullanıcının seviyesine geri getirir. */
function restoreVolumeAfterSleep(): void {
  if (sleepBaseVolume > 0) {
    // Sönme sürerken yükseltici kapatılmış olabilir.
    usePlayerStore.setState({ volume: Math.min(sleepBaseVolume, volumeCap()) });
    sleepBaseVolume = 0;
    pushVolume();
  }
}

// Ses düzeyini ayarlara debounce'lu kaydet (sürükleme sırasında DB'yi yormamak için).
let volSaveTimer: ReturnType<typeof setTimeout> | undefined;
function persistVolume(v: number) {
  const s = useSettingsStore.getState();
  if (!s.rememberVolume) return;
  clearTimeout(volSaveTimer);
  volSaveTimer = setTimeout(() => s.update("savedVolume", v), 600);
}

// Son çalan şarkı + pozisyonu ayarlara kaydet (kaldığın yerden devam). Tick her
// 250ms geldiği için throttle'lanır (~5sn'de bir yazılır).
let lastStateSave = 0;
// Çalan durumu settings'e yazar (kaldığın yerden devam).
// ⭐ KEŞFET AKTİFSE tüm kuyruğu kaydeder → kapat-aç son Keşfet partisini aynen
// getirir, reroll atmadıkça değişmez (kullanıcı isteği). Değilse tek şarkı
// (mode yok = geriye dönük uyumlu "single").
let seekPersistTimer: ReturnType<typeof setTimeout> | undefined;
// Son yazılan kuyruk (referansla karşılaştırılır: store kuyruğu yerinde değiştirmez).
let savedQueue: QueueItem[] | null = null;
let savedUid = "";
let savedDiscovery = false;
function persistPlaybackState(force = false) {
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
    JSON.stringify({ id: c.id, ms: Math.floor(st.positionMs) })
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
    st.discoverySeedArtists,
    force
  );
}

// Sıradaki parçaları arka planda indir/hazırla → hızlı arka arkaya geçişler de
// anlık olur. 3 önden hazırlanır (zaten cache'tekiler yt-dlp bile çağırmaz).
/**
 * ⭐ ADRES ISITMA — sıradaki şarkıların indirme adreslerini ÖNDEN çöz.
 *
 * ÖLÇÜM (2026-08-19): bir şarkının hazır olması ~3.3 sn ve bunun 2.45 sn'si
 * ADRES ÇÖZÜMÜ; indirmenin kendisi 0.8 sn. Yani hızlanmanın asıl kaldıracı
 * paralel indirme değil, adresi önceden çözmüş olmak. Dosya indirmek pahalı
 * olduğu için yalnız 2 şarkı prefetch edilir; adres çözümü ucuz ve toplu
 * yapılabildiği için 8 şarkı ısıtılır.
 *
 * ⚠️ prefetchNext'e bağlı BIRAKILAMAZ: o yalnız şarkı yüklenirken çalışır.
 * Uygulama duraklatılmış açıldığında kuyruk hazırdır ama hiç ısıtılmazdı →
 * kullanıcı play'e bastığında yine 2.5 sn beklerdi.
 */
export function prewarmQueueUrls(): void {
  if (!isTauri()) return;
  if (!useSettingsStore.getState().prefetchEnabled) return;
  const { queue, queueIndex } = usePlayerStore.getState();
  const ids = queue
    .slice(Math.max(0, queueIndex), queueIndex + 9)
    .map((i) => i.sourceId)
    .filter(Boolean);
  if (ids.length === 0) return;
  invoke("prewarm_urls", {
    sourceIds: ids,
    cookiesBrowser: useSettingsStore.getState().cookiesBrowser,
  }).catch(() => {});
}

// Crossfade süresi (ms). 0 = kapalı. Ayarlar → Çalma.
function crossfadeMs(): number {
  return Math.round(useSettingsStore.getState().crossfadeSeconds * 1000);
}
// Aynı parça için crossfade'in bir kez tetiklenmesini sağlar; her yeni
// yüklemede sıfırlanır (aksi hâlde tick akışında defalarca next() çağrılırdı).
let crossfadeArmed = false;

// Ağa göre önerilen tampon (native_dl::health). 60 sn'de bir tazelenir.
let dynamicBuffer = 5;
let bufferCheckedAt = 0;
function refreshBufferSize(): void {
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
function scheduleLoadPrefetchOnly(): void {
  prewarmQueueUrls();
  setTimeout(() => prefetchNext(), 300);
}

function prefetchNext() {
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
  // (dl_semaphore), yani 5 istek aynı anda ağa çıkmıyor.
  for (let i = 1; i <= bufferSize; i++) {
    const item = queue[queueIndex + i];
    if (!item) break;
    if (item.source === "local") continue;
    void prepareItem(item).then((kept) => {
      // Sıradaki birkaç parça ÇALMADAN ölçülsün: kazanç başlarken hazır olur.
      if (kept && i <= MEASURE_AHEAD && useSettingsStore.getState().normalizeVolume) {
        void premeasure(item.id, item.sourceId);
      }
    });
  }
}
const MEASURE_AHEAD = 2;

/**
 * Sıradaki parçayı indirir; tarzlı listenin ÖNERİSİYSE sesinden denetler ve
 * tarza uymuyorsa çalmadan sıradan çıkarır (lib/styleGate.ts). Elle eklenene,
 * listenin kendi şarkısına ve çalan parçaya dokunulmaz.
 * @returns parça sırada kaldı mı
 */
async function prepareItem(item: QueueItem): Promise<boolean> {
  try {
    await invoke("prefetch_audio", {
      sourceId: item.sourceId,
      cookiesBrowser: useSettingsStore.getState().cookiesBrowser,
    });
  } catch {
    return true; // indirilemedi: çalma yolu kendi çözümünü arar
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


// ⭐ YANLIŞ TUŞ / GEZİNME GÜRÜLTÜSÜ FİLTRESİ
//
// Problem: kullanıcı sevmediği şarkıyı geçmek için "sonraki"ye basacakken
// yanlışlıkla "önceki"ye basıyor. Eski kod bunu ölçüsüzce sinyale çeviriyordu:
//  • geçilen şarkı 1-2 sn çalmış görünüyordu → recommender'da <5sn = −0.35 ceza,
//  • geri dönülen (SEVDİĞİ) şarkı da 1-2 sn çalıp yine −0.35 yiyordu,
//  • üstüne öneriyse `skippedRecIds`'e giriyordu.
// Yani tek yanlış tuş İKİ şarkıya birden haksız ceza yazıyordu.
//
// Kural: "önceki" ve "sıradan atla" bir YARGIY DEĞİL, GEZİNMEDİR. Kısa süreli
// gezinme çıkışları hiç kaydedilmez (ne olumlu ne olumsuz). Uzun dinlemeden
// sonra geri basmak gerçek bir dinlemedir → normal kaydedilir.
// Çalma HATASI (indirilemedi / bozuk dosya) kullanıcının yargısı DEĞİLDİR:
// şarkının çoğu dinlenmediyse hiçbir şey yazılmaz (bkz. recordOutgoing).
const NAV_NOISE_MS = 10_000; // bu sürenin altında gezinme = gürültü
const CORRECTION_MS = 8_000; // "önceki"den sonra bu süre içindeki "sonraki" = düzeltme
let lastPrevAt = 0;

function recordOutgoing(s: PlayerState, reason: ExitReason) {
  if (!s.current) return;
  if (reason === "error" && s.positionMs < s.durationMs * 0.5) return;
  const short = s.positionMs < NAV_NOISE_MS;
  // Yanlışlıkla geri basıp hemen ileri basarak düzeltme: o "sonraki" de
  // gezinmedir, kullanıcının o şarkıyı beğenmediği anlamına GELMEZ.
  const correcting =
    reason === "next" && Date.now() - lastPrevAt < CORRECTION_MS;
  const navigating = reason === "prev" || reason === "jump" || correcting;

  if (navigating && short) return; // sinyal yazma — yanlış tuş sayılır

  // Filtreli Keşfet dinlemesi işaretlenir: genel zevk profiline tam
  // ağırlıkla girmesin (v1.9.7, bkz. tasteCore.ts playWeight).
  const filtered =
    s.radioActive &&
    s.radioPlaylistId === DISCOVERY_ID &&
    s.discoveryFilters.length > 0;
  // ⭐ LİSTE PROFİLİ: dinleme hangi listede olduysa o listeye yazılır (liste
  // kendi zevkini buradan türetir). Genel zevke: kendi şarkın hiç, öneriye
  // tepkin sayılır; öneri mi olduğu da bu yüzden yazılır.
  const listId = isRealPlaylist(s.current.playlistId)
    ? s.current.playlistId
    : null;
  const isolated = !!listId && getPlaylistStyle(listId).isolate;
  // Haftalık Keşif de öneridir: liste gibi çalınır ama şarkıları motor seçti.
  const isRec = !!s.current.isRecommendation || s.current.playlistId === WEEKLY_ID;
  const otherList =
    !isRec && !!s.current.playlistId && s.current.playlistId !== DISCOVERY_ID;
  recordPlay(
    s.current,
    s.positionMs,
    filtered || isolated ? "filter" : otherList ? "list" : null,
    listId,
    { isRec, seedArtist: s.current.seedArtist }
  );
  if (listId) invalidatePlaylistTaste(listId);

  // ⭐ OTURUM MODU: bu tarzı ne kadar dinledin? (lib/mood.ts)
  // Gezinme gürültüsü yukarıda elendiği için buraya yalnız gerçek dinlemeler
  // ve gerçek atlamalar düşer — mod profili yanlış tuştan bozulmaz.
  if (reason === "error") {
    // hata kaynaklı geçiş — tarzı cezalandırma
  } else if (!isolated && s.current.isRecommendation && s.durationMs > 0) {
    // Yalıtılmış liste dinlemesi Keşfet'in oturum modunu kaydırmasın.
    noteListen(s.current.seedArtist, s.positionMs / s.durationMs);
  }

  // Ceza YALNIZ gerçek atlamada (kullanıcı bilerek "sonraki" dedi).
  if (
    !navigating &&
    reason === "next" &&
    s.current.isRecommendation &&
    s.positionMs < Math.min(20_000, s.durationMs * 0.3)
  ) {
    const skipped = new Set(s.skippedRecIds);
    skipped.add(s.current.id);
    usePlayerStore.setState({ skippedRecIds: skipped });
  }
}

// Bu oturumda önerilen tüm parça id'leri — aynı şarkının tekrar tekrar
// önerilmesini engeller (kullanıcı "sürekli aynı şeyler geliyor" demişti).
const recommendedThisSession = new Set<string>();
// Aynı şarkının FARKLI kaydı/versiyonu (başka sanatçıdan, slowed+reverb vb.)
// farklı ID taşır → ID dışlaması yetmez. Önerilen şarkıların "adı çekirdeği"
// burada tutulur ve her öneri isteğine geçirilir (partiler arası tekrar engeli).
const recommendedCoresThisSession = new Set<string>();

// Öneri isteklerine geçilecek çekirdek dışlama kümesi: bu oturumda önerilenler
// + hâlihazırda kuyrukta olanlar.
function buildExcludeCores(): Set<string> {
  const cores = new Set<string>(recommendedCoresThisSession);
  for (const it of usePlayerStore.getState().queue) {
    cores.add(songCore(it.title, it.artist));
  }
  return cores;
}

// Kabul edilen önerileri oturum hafızasına (id + çekirdek) işle.
// Bir öneri partisini hangi sanatçıların radyoları getirdi (benzersiz).
function seedArtistsOf(recs: Recommendation[]): string[] {
  return [...new Set(recs.map((r) => r.seedArtist).filter(Boolean) as string[])];
}

function rememberRecs(recs: Recommendation[]) {
  for (const r of recs) {
    recommendedThisSession.add(r.id);
    recommendedCoresThisSession.add(songCore(r.title, r.artist));
  }
}

// --- Keşif prewarm: açılışta (ve her keşif başlangıcından sonra) arka planda bir
// öneri partisi hazırlanır ve ilk şarkı indirilir; böylece Keşfet'e basınca
// ANINDA başlar. Kayıt YAPILMAZ (record:false) — kullanılmadan "harcanmasın";
// kullanılınca recordRecommended ile kaydedilir. ---
let discoveryPrewarm: Recommendation[] | null = null;
let prewarming = false;
export async function prewarmDiscovery() {
  if (prewarming || discoveryPrewarm || !isTauri()) return;
  const s = useSettingsStore.getState();
  if (!s.recEnabled || (!s.recYouTube && !s.recLibrary)) return;
  prewarming = true;
  try {
    const recs = await getRecommendations({
      playlistId: DISCOVERY_ID,
      filters: usePlayerStore.getState().discoveryFilters,
      lockedSeedArtist:
        usePlayerStore.getState().lockedSeedArtist ?? undefined,
      excludeIds: new Set(recommendedThisSession),
      excludeCores: buildExcludeCores(),
      limit: 20,
      useYouTube: s.recYouTube,
      useLibrary: s.recLibrary,
      halfLifeDays: s.karmaHalfLifeDays,
      record: false, // kullanılana kadar geçmişe yazma
    });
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
const TARGET_QUEUE_AHEAD = 20;

// Radyo uzun oturumda tükenmesin: kuyruk sonuna yaklaşınca arka planda yeni
// öneri çekip ekler (sonsuz radyo). Ekran koruyucu aktifken çalışmaz.
let feeding: Promise<number> | null = null;
/** Kuyruk bitti ve besleme bekleniyor (yeniden deneme bunu tekrarlar). */
let waitingForFeed = false;
const FEED_TIMEOUT_MS = 40_000;

/**
 * Kuyruğu önerilerle uzatır; kaç parça eklendiğini döndürür. Aynı anda tek
 * besleme çalışır: süren varsa yeni çağrı ONUN sonucunu bekler (eskiden sessizce
 * dönüyordu ve "bitince çal" isteği kayboluyordu).
 *
 * @param relaxed tekrar engelleri gevşetilir (tarz ve filtre AYNI kalır).
 */
function feedQueue(relaxed = false): Promise<number> {
  if (feeding) return feeding;
  const timeout = new Promise<number>((r) => setTimeout(() => r(0), FEED_TIMEOUT_MS));
  const task = Promise.race([addRecommendations(relaxed), timeout])
    .catch((e) => {
      console.error("[resonance] radyo beslenemedi:", e);
      return 0;
    })
    .finally(() => {
      feeding = null;
    });
  feeding = task;
  return task;
}

async function addRecommendations(relaxed: boolean): Promise<number> {
  if (!isTauri()) return 0;
  const st = usePlayerStore.getState();
  if (!st.radioActive || !st.radioPlaylistId) return 0;
  const s = useSettingsStore.getState();
  if (!s.recEnabled || (!s.recYouTube && !s.recLibrary)) return 0;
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
  });
  const now = usePlayerStore.getState();
  if (recs.length === 0) return 0;
  // Bu arada başka bir şey açıldıysa sonuç ona ait değildir.
  if (!now.radioActive || now.radioPlaylistId !== playlistId) return 0;
  rememberRecs(recs);
  const items = spreadByArtist(recs).map((r) => toRecItem(r, playlistId));
  usePlayerStore.setState((state) => ({ queue: [...state.queue, ...items] }));
  prefetchNext();
  return items.length;
}

/** Kuyruk azaldıysa arka planda tamamla. */
function topUpQueue(): void {
  const { queue, queueIndex, radioActive } = usePlayerStore.getState();
  if (radioActive && queue.length - queueIndex - 1 < TARGET_QUEUE_AHEAD) void feedQueue();
}

/** Kuyruk sonunda beslenecek bağlam: çalan liste, yoksa Keşfet. */
function activateRadio(): void {
  const st = usePlayerStore.getState();
  if (st.radioActive && st.radioPlaylistId) return;
  usePlayerStore.setState({
    radioActive: true,
    radioPlaylistId: st.current?.playlistId ?? DISCOVERY_ID,
  });
}

/**
 * Kuyruk bitti: kademeleri sırayla dene ve ilk bulduğunu çal. Kullanıcı bu
 * arada başka bir şey seçerse (yükleme numarası değişir) sessizce çekilir.
 */
async function feedAndPlay(): Promise<void> {
  const token = newLoadToken();
  wantPlaying = true;
  waitingForFeed = true;
  usePlayerStore.setState({ status: "loading", positionMs: 0 });
  activateRadio();
  const mine = () => token === currentLoadToken && wantPlaying;
  const playNextIfAny = (): boolean => {
    const st = usePlayerStore.getState();
    if (st.queueIndex + 1 >= st.queue.length) return false;
    startQueueIndex(st.queueIndex + 1);
    return true;
  };

  for (const relaxed of [false, true]) {
    await feedQueue(relaxed);
    if (!mine()) return;
    if (playNextIfAny()) return;
  }
  // Öneri yok (ağ, kapalı öneri, dar tarz): listenin başına dön.
  const { queue } = usePlayerStore.getState();
  const ownTracks = queue.filter((q) => !q.isRecommendation).length;
  if (navigator.onLine !== false && ownTracks > 1) {
    useToastStore.getState().show(t("rec.exhausted"), "info");
    startQueueIndex(0);
    return;
  }
  await recover();
}

/**
 * Kuyruğu karıştırır; `keepIndex >= 0` ise o öğe YERİNDE kalır ve yalnız
 * SONRASI karıştırılır (çalan şarkı kesilmesin diye). Fisher-Yates —
 * `sort(() => Math.random() - 0.5)` düzgün dağıtmaz.
 */
/** Karışığa girmeden önceki kuyruk sırası (öğe uid'leri) — kapanınca dönülür. */
let preShuffleOrder: string[] | null = null;

/** Alt bardan seçilen tür de listenin "son kullanılan" türüdür. */
function rememberPlayMode(): void {
  const { current, shuffleMode } = usePlayerStore.getState();
  if (!isRealPlaylist(current?.playlistId)) return;
  savePlayMode(current.playlistId, playModeOf(shuffleMode)).catch((e) =>
    console.error("[resonance] oynatma türü kaydedilemedi:", e)
  );
}

function reshuffleQueue<T extends { userQueued?: boolean }>(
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

/**
 * Henüz çalınmamış, kullanıcının ELLE sıraya eklediği parçalar.
 * ⭐ Kuyruğu baştan kuran her yol (yeni liste çal, yeni keşif, başka tarz,
 * böyle devam et) bunları yeni kuyruğa taşır — yoksa "sıraya ekledim"
 * dediğin şarkı başka bir şeye tıklayınca sessizce kaybolurdu.
 */
function pendingUserQueued(): QueueItem[] {
  const st = usePlayerStore.getState();
  return st.queue.slice(st.queueIndex + 1).filter((i) => i.userQueued);
}
function withPending(items: QueueItem[], idx: number, pending: QueueItem[]): QueueItem[] {
  if (pending.length === 0) return items;
  const ids = new Set(pending.map((p) => p.uid));
  const rest = items.filter((i) => !ids.has(i.uid));
  return [...rest.slice(0, idx + 1), ...pending, ...rest.slice(idx + 1)];
}

/**
 * "Sıradakine ekle" (next) / "Sıraya ekle" (end).
 * next: çalanın HEMEN ardı. end: elle eklenenlerin sonu — listenin geri
 * kalanından ve önerilerden ÖNCE (Spotify'ın "Sıradakiler" bölümü gibi).
 */
async function insertUserQueued(track: Track, where: "next" | "end"): Promise<void> {
  // Keşfet/arama parçası tracks'te olmayabilir: oy/dinleme sinyali sayılsın
  // diye ÖNCE ensureTrack (CLAUDE.md gotcha #13).
  try {
    await ensureTrack(track);
  } catch (e) {
    console.error("[resonance] sıraya eklenen parça kaydedilemedi:", e);
  }
  const st = usePlayerStore.getState();
  const item: QueueItem = { ...track, uid: crypto.randomUUID(), userQueued: true };
  if (!st.current || st.queue.length === 0) {
    usePlayerStore.getState().playNow(track);
    return;
  }
  const q = [...st.queue];
  let at = st.queueIndex + 1;
  if (where === "end") {
    while (at < q.length && q[at].userQueued) at++;
  }
  q.splice(at, 0, item);
  usePlayerStore.setState({ queue: q });
  scheduleLoadPrefetchOnly();
}

/** Müziği bitirir (kuyruk sonunda "dur" ayarı, "şarkı bitince dur"). */
function stopPlayback(): void {
  wantPlaying = false;
  newLoadToken();
  engineLoaded = false;
  if (isTauri()) invoke("audio_stop").catch(() => {});
  usePlayerStore.setState({ status: "idle", positionMs: 0 });
}

/** Duraklatılmış kuyruk kurulurken motordaki eski parça bırakılır. */
function detachEngine(): void {
  wantPlaying = false;
  waitingForFeed = false;
  newLoadToken();
  if (engineLoaded && isTauri()) invoke("audio_stop").catch(() => {});
  engineLoaded = false;
}

export const usePlayerStore = create<PlayerState>((set, get) => ({
  status: "idle",
  current: null,
  queue: [],
  queueIndex: -1,

  positionMs: 0,
  durationMs: 0,
  volume: 0.9,
  trackGain: 1,
  muted: false,
  shuffleMode: "off",
  repeat: "off",

  radioActive: false,
  radioPlaylistId: null,
  skippedRecIds: new Set(),
  discoverySeedArtists: [],
  discoveryFilters: [],
  lockedSeedArtist: null,
  discovering: false,

  sleepTimerEndsAt: null,
  setSleepTimer: (minutes) => {
    clearTimeout(sleepTimeout);
    clearTimeout(sleepFadeStart);
    clearInterval(sleepFade);
    set({ sleepAfterTrack: false });
    if (minutes == null) {
      restoreVolumeAfterSleep();
      set({ sleepTimerEndsAt: null });
      return;
    }
    const ms = minutes * 60000;
    set({ sleepTimerEndsAt: Date.now() + ms });

    // ⭐ FADE-OUT (v1.8.3): süre dolarken ses kademeli kısılır. Müziğin
    // ortasında aniden kesilmesi uykuya dalanı UYANDIRIYOR — asıl istenen
    // yumuşak sönme. Kullanıcının ses seviyesi saklanır ve zamanlayıcı
    // iptal edilirse/bittikten sonra geri yüklenir.
    const fadeSec = useSettingsStore.getState().sleepFadeSeconds;
    if (fadeSec > 0 && ms > fadeSec * 1000) {
      const fadeStart = ms - fadeSec * 1000;
      sleepFadeStart = setTimeout(() => {
        const st = get();
        if (!st.sleepTimerEndsAt) return; // iptal edilmiş
        sleepBaseVolume = st.volume;
        const t0 = Date.now();
        sleepFade = setInterval(() => {
          const p = Math.min(1, (Date.now() - t0) / (fadeSec * 1000));
          const v = Math.min(sleepBaseVolume, volumeCap()) * (1 - p);
          if (isTauri()) invoke("audio_set_volume", { volume: v }).catch(() => {});
          if (p >= 1) clearInterval(sleepFade);
        }, 500);
      }, fadeStart);
    }

    sleepTimeout = setTimeout(() => {
      get().pause();
      clearTimeout(sleepFadeStart);
      clearInterval(sleepFade);
      set({ sleepTimerEndsAt: null });
      restoreVolumeAfterSleep();
    }, ms);
  },

  // ⭐ "ŞARKI BİTİNCE DUR": süre yerine parça sonuna bağlı uyku.
  // Dinlediğin şarkı yarıda kesilmesin diye en çok istenen varyant.
  sleepAfterTrack: false,
  setSleepAfterTrack: (on) => {
    clearTimeout(sleepTimeout);
    clearTimeout(sleepFadeStart);
    clearInterval(sleepFade);
    restoreVolumeAfterSleep();
    set({ sleepAfterTrack: on, sleepTimerEndsAt: null });
  },

  error: null,

  playNow: (track, queue, playlistId, startMs = 0) => {
    crossfadeArmed = false; // elle başlatma: geçiş efekti yok
    const items = (queue ?? [track]).map((t) => toQueueItem(t, playlistId));
    const idx = Math.max(0, items.findIndex((i) => i.id === track.id));
    const current = items[idx];
    // ⭐ BUG (v1.8.0'da düzeltildi): playNow shuffleMode'u TAMAMEN yok sayıyor,
    // radioActive'i de false yapıyordu. Sonuç: kullanıcı alt barda "akıllı
    // karışık" görüyor ama şarkılar sırayla çalıyordu (öneri de gelmiyordu),
    // çünkü next() akıllı modda beslemeyi radioActive'e bağlar.
    // Artık mod korunur: "smart" seçiliyken listeden çalmak beslemeyi açar.
    const smart = get().shuffleMode === "smart" && !!playlistId;
    set({
      queue: withPending(items, idx, pendingUserQueued()),
      queueIndex: idx,
      current,
      status: "loading",
      positionMs: startMs,
      durationMs: track.durationMs,
      radioActive: smart,
      radioPlaylistId: smart ? playlistId ?? null : null,
      error: null,
    });
    scheduleLoad(current, startMs);
    if (smart) topUpQueue();
  },

  // Saf rastgele: listedeki şarkılar karıştırılır, ÖNERİ SERPİŞTİRİLMEZ.
  // ("Önerili rastgele" ayrı bir seçenek — startSmartShuffle.)
  playShuffled: (tracks, playlistId) => {
    if (tracks.length === 0) return;
    // Önce ORİJİNAL sırada kuyruk öğeleri → sıra saklanır (karışık kapanınca
    // geri dönülsün), sonra öğeler karıştırılır.
    const ordered = tracks.map((t) => toQueueItem(t, playlistId));
    preShuffleOrder = ordered.map((q) => q.uid);
    const items = reshuffleQueue(ordered, -1);
    set({
      queue: withPending(items, 0, pendingUserQueued()),
      queueIndex: 0,
      current: items[0],
      status: "loading",
      positionMs: 0,
      durationMs: items[0].durationMs,
      shuffleMode: "shuffle",
      radioActive: false,
      radioPlaylistId: null,
      error: null,
    });
    scheduleLoad(items[0]);
  },

  // Akıllı karışık: karma-ağırlıklı karıştırılmış kuyruk + araya Resonance
  // önerileri serpiştirilir (Spotify "smart shuffle" benzeri). shuffleMode="smart"
  // olur ve radyo döngüsü (sonsuz besleme) aktifleşir.
  startSmartShuffle: async (tracks, playlistId) => {
    if (tracks.length === 0) return;
    const baseItems = weightedShuffle(tracks).map((t) =>
      toQueueItem(t, playlistId)
    );
    const first = baseItems[0];
    set({
      queue: withPending(baseItems, 0, pendingUserQueued()),
      queueIndex: 0,
      current: first,
      status: "loading",
      positionMs: 0,
      durationMs: first.durationMs,
      radioActive: true,
      radioPlaylistId: playlistId,
      shuffleMode: "smart",
      error: null,
    });
    scheduleLoad(first);
    // Önerileri arka planda getir ve kuyruğa serpiştir (oynatmayı bekletmeden).
    await fetchAndInterleave(playlistId, tracks.map((t) => t.id));
  },

  // Keşif modu: playlist yok — tamamen öğrenen algoritmanın önerileriyle ilerler.
  // Sürekli beslenir (feedQueue radioPlaylistId=DISCOVERY_ID ile çalışır).
  startDiscovery: async (opts) => {
    // Keşif ZATEN çalışıyorsa yeni sıra kurma — mevcut sırayı koru.
    // force:true (Keşfet sayfasındaki "Yeni keşif" / filtre değişimi) bunu deler.
    const cur = get();
    if (
      !opts?.force &&
      cur.radioActive &&
      cur.radioPlaylistId === DISCOVERY_ID &&
      cur.queue.length > 0
    ) {
      return;
    }
    if (get().discovering) return; // arka arkaya basışları yut

    const s = useSettingsStore.getState();
    if (!s.recEnabled || (!s.recYouTube && !s.recLibrary)) {
      useToastStore
        .getState()
        .show(t("common.recsOff"), "info");
      return;
    }
    set({ discovering: true, status: "loading" });
    try {
      // Prewarm hazırsa anında kullan; değilse taze çek.
      let recs = discoveryPrewarm;
      discoveryPrewarm = null;
      if (!recs) {
        recs = await getRecommendations({
          playlistId: DISCOVERY_ID,
          filters: get().discoveryFilters,
          lockedSeedArtist: get().lockedSeedArtist ?? undefined,
          // Bir önceki partinin seed sanatçılarını dışla → ardışık partiler
          // aynı sanatçı kümesinden beslenmesin ("hep aynı sanatçılar").
          excludeSeedArtists: new Set(
            get().discoverySeedArtists.map((a) => a.toLowerCase())
          ),
          excludeIds: new Set<string>([
            ...get().skippedRecIds,
            ...recommendedThisSession,
          ]),
          excludeCores: buildExcludeCores(),
          limit: 20,
          useYouTube: s.recYouTube,
          useLibrary: s.recLibrary,
          halfLifeDays: s.karmaHalfLifeDays,
        });
      } else {
        // Prewarm kayıt yapmamıştı — kullanıldığı için şimdi kaydet.
        await recordRecommended(recs);
      }
      if (recs.length === 0) {
        useToastStore
          .getState()
          .show(t("home.noData"), "info");
        set({ discovering: false, status: "idle" });
        return;
      }
      rememberRecs(recs);
      // Çeşitlilik: arka arkaya aynı sanatçı gelmesin.
      const items: QueueItem[] = spreadByArtist(recs).map((r) =>
        toRecItem(r, DISCOVERY_ID)
      );
      const first = items[0];
      set({
        queue: withPending(items, 0, pendingUserQueued()),
        queueIndex: 0,
        current: first,
        status: "loading",
        positionMs: 0,
        durationMs: first.durationMs,
        radioActive: true,
        radioPlaylistId: DISCOVERY_ID,
        shuffleMode: "smart",
        discovering: false,
        error: null,
        discoverySeedArtists: seedArtistsOf(recs),
      });
      scheduleLoad(first);
      // Sıradaki TÜM önerileri önden hazırla (backend eşzamanlılık sınırı sırayla
      // indirir; hızlı geçişte gecikme olmaz).
      if (isTauri()) {
        for (const it of items.slice(1)) {
          invoke("prefetch_audio", {
            sourceId: it.sourceId,
            cookiesBrowser: s.cookiesBrowser,
          }).catch(() => {});
        }
      }
      // Sonraki sefer için yeni parti hazırla (arka planda).
      void prewarmDiscovery();
    } catch (e) {
      console.error("[resonance] keşif başlatılamadı:", e);
      set({ discovering: false, status: "idle" });
    }
  },

  // Filtreleri değiştir. Hazır bekleyen prewarm partisi ESKİ filtrelerle
  // kurulduğu için ÇÖPE ATILIR — yoksa kullanıcı "rock" seçtiğinde önüne
  // filtresiz hazırlanmış eski parti gelirdi.
  // Tarz kilidi değişince hazır prewarm partisi ESKİ tarzla kurulmuş olur.
  setLockedSeedArtist: (artist) => {
    set({ lockedSeedArtist: artist ? artist.toLowerCase() : null });
    discoveryPrewarm = null;
  },

  setDiscoveryFilters: (ids) => {
    set({ discoveryFilters: ids });
    discoveryPrewarm = null;
  },

  // "Bu tarzı beğenmedim" → sırayı at, BAŞKA sanatçıların radyolarından yeni
  // parti kur. Şu anki partiyi getiren seed sanatçıları dışlanır, böylece gelen
  // tarz gerçekten değişir (yoksa aynı güçlü sinyaller aynı radyoları açardı).
  // ⭐ "BUNU DAHA ÇOK BÖYLE" (v1.8.2).
  //
  // Tarz kilidi zaten vardı ama TÜM partiyi yeniden kuruyor — çalan şarkı da
  // gidiyordu. Kullanıcının istediği daha yumuşak bir müdahale: "şu an çalan
  // kalsın, SONRASI böyle devam etsin."
  //
  // Üç şey birden yapar:
  //  1. Kalıcı karar: sanatçıya "daha çok öner" (artist_prefs, senkronlanır).
  //  2. Oturum modu: bu tarza güçlü pozitif sinyal (lib/mood.ts).
  //  3. Kuyruğun KALANINI o tohumla yeniden doldurur; çalan parça ve öncesi
  //     olduğu gibi kalır.
  moreLikeThis: async (item) => {
    const artist = item.seedArtist || item.artist;
    if (!artist || get().discovering) return;
    const s = useSettingsStore.getState();
    // Liste çalıyorsa öneriler LİSTENİN tarzında kalır (lib/playlistRadio.ts);
    // eskiden burada genel motora düşülüyor ve tarz kayboluyordu.
    const listId = [get().radioPlaylistId, item.playlistId].find(isRealPlaylist);
    const targetId = listId ?? DISCOVERY_ID;
    set({ discovering: true });
    try {
      await setArtistPref(artist, PREF_MORE);
      if (!listId) {
        noteListen(item.seedArtist, 1); // "sonuna kadar dinlendi" kadar güçlü
        set({ lockedSeedArtist: artist });
      }

      const st = get();
      const keep = st.queue.slice(0, st.queueIndex + 1);
      const recs = await recommendFor({
        playlistId: targetId,
        filters: listId ? undefined : st.discoveryFilters,
        lockedSeedArtist: listId ? undefined : artist,
        seedTrack: { sourceId: item.sourceId, artist: item.artist },
        excludeIds: new Set<string>([
          ...st.skippedRecIds,
          ...recommendedThisSession,
          ...keep.map((k) => k.id),
        ]),
        excludeCores: buildExcludeCores(),
        limit: TARGET_QUEUE_AHEAD,
        useYouTube: s.recYouTube,
        useLibrary: s.recLibrary,
        halfLifeDays: s.karmaHalfLifeDays,
      });
      if (recs.length === 0) {
        useToastStore.getState().show(t("discover.moreLikeEmpty"), "info");
        return;
      }
      rememberRecs(recs);
      const items = spreadByArtist(recs).map((r) =>
        toRecItem(r, targetId)
      );
      set({
        queue: [...keep, ...pendingUserQueued(), ...items],
        // queueIndex DEĞİŞMEZ: çalan şarkı yerinde kalır.
        radioActive: true,
        radioPlaylistId: targetId,
        ...(listId ? {} : { discoverySeedArtists: [artist] }),
      });
      useToastStore
        .getState()
        .show(t("discover.moreLikeDone", { artist }), "success");
      scheduleLoadPrefetchOnly();
    } catch (e) {
      console.error("[resonance] tarz yönlendirme başarısız:", e);
    } finally {
      set({ discovering: false });
    }
  },

  rerollDiscovery: async () => {
    if (get().discovering) return; // arka arkaya basışları yut
    const s = useSettingsStore.getState();
    set({ discovering: true });
    try {
      // Mevcut partiyi getiren seed sanatçılar + kuyruktaki parçalar dışlanır.
      const prevSeeds = new Set(get().discoverySeedArtists);
      const recs = await getRecommendations({
        playlistId: DISCOVERY_ID,
        filters: get().discoveryFilters,
        lockedSeedArtist: get().lockedSeedArtist ?? undefined,
        excludeIds: new Set<string>([
          ...get().skippedRecIds,
          ...recommendedThisSession,
        ]),
        excludeCores: buildExcludeCores(),
        excludeSeedArtists: prevSeeds,
        limit: TARGET_QUEUE_AHEAD,
        useYouTube: s.recYouTube,
        useLibrary: s.recLibrary,
        halfLifeDays: s.karmaHalfLifeDays,
      });
      if (recs.length === 0) {
        useToastStore
          .getState()
          .show(t("queue.noOtherStyle"), "info");
        set({ discovering: false });
        return;
      }
      rememberRecs(recs);
      const items: QueueItem[] = spreadByArtist(recs).map((r) =>
        toRecItem(r, DISCOVERY_ID)
      );
      const first = items[0];
      set({
        queue: withPending(items, 0, pendingUserQueued()),
        queueIndex: 0,
        current: first,
        status: "loading",
        positionMs: 0,
        durationMs: first.durationMs,
        radioActive: true,
        radioPlaylistId: DISCOVERY_ID,
        shuffleMode: "smart",
        discovering: false,
        error: null,
        discoverySeedArtists: seedArtistsOf(recs),
      });
      scheduleLoad(first);
      if (isTauri()) {
        for (const it of items.slice(1)) {
          invoke("prefetch_audio", {
            sourceId: it.sourceId,
            cookiesBrowser: s.cookiesBrowser,
          }).catch(() => {});
        }
      }
      const styles = seedArtistsOf(recs);
      useToastStore
        .getState()
        .show(
          styles.length > 0
            ? t("queue.newStyle", { artists: styles.join(", ") })
            : t("queue.newBatch"),
          "info"
        );
    } catch (e) {
      console.error("[resonance] reroll başarısız:", e);
      set({ discovering: false });
    }
  },

  // Açılışta son çalan şarkıyı DURAKLATILMIŞ geri yükle (çalmaz). Play'e
  // basılınca kaldığı pozisyondan yüklenir.
  restoreState: (track, positionMs) => {
    const item = toQueueItem(track);
    detachEngine();
    set({
      queue: [item],
      queueIndex: 0,
      current: item,
      status: "paused",
      positionMs,
      durationMs: track.durationMs,
    });
  },

  // Açılışta son Keşfet kuyruğunu DURAKLATILMIŞ geri yükle (çalmaz; play'e
  // basınca kaldığı pozisyondan devam). Kuyruk aynen gelir → reroll atmadıkça
  // değişmez. Prewarm'a dokunmaz; Keşfet zaten aktif sayılır.
  // Cihazlar arası devam: kuyruğun tamamı gelir, DURAKLATILMIŞ kurulur.
  // Otomatik çalmaya başlamaz — kullanıcı başka bir cihazın önünde olabilir.
  restoreQueue: (queue, index, positionMs) => {
    if (queue.length === 0) return;
    const items = queue.map((i) => ({ ...i, uid: crypto.randomUUID() }));
    const idx = Math.min(Math.max(0, index), items.length - 1);
    detachEngine();
    set({
      queue: items,
      queueIndex: idx,
      current: items[idx],
      status: "paused",
      positionMs,
      durationMs: items[idx].durationMs,
      radioActive: false,
      radioPlaylistId: null,
      error: null,
    });
  },

  restoreDiscovery: (state) => {
    const items: QueueItem[] = state.queue.map((it) => ({
      ...it,
      uid: crypto.randomUUID(),
    }));
    if (items.length === 0) return;
    const idx = Math.min(Math.max(0, state.queueIndex), items.length - 1);
    const first = items[idx];
    detachEngine();
    rememberRecs(
      items
        .filter((i) => i.isRecommendation)
        .map((i) => ({ ...i, recSource: i.recSource!, reason: { key: "rec.fromPlaylist" } }))
    );
    set({
      queue: items,
      queueIndex: idx,
      current: first,
      status: "paused",
      positionMs: state.positionMs,
      durationMs: first.durationMs,
      radioActive: true,
      radioPlaylistId: DISCOVERY_ID,
      shuffleMode: "smart",
      discoverySeedArtists: state.seedArtists ?? [],
      // Filtreler de geri gelmeli: yoksa besleme (feedQueue) filtresiz devam
      // eder ve birkaç şarkı sonra seçtiğin tür sessizce kaybolur.
      discoveryFilters: state.filters ?? [],
    });
    // Sıradakileri önden indir (play'e basınca hazır olsun).
    if (isTauri()) {
      const s = useSettingsStore.getState();
      for (const it of items.slice(idx, idx + 5)) {
        invoke("prefetch_audio", {
          sourceId: it.sourceId,
          cookiesBrowser: s.cookiesBrowser,
        }).catch(() => {});
      }
    }
  },

  toggle: () => {
    const { status } = get();
    if (status === "playing") {
      get().pause();
      return;
    }
    // ⚠️ YÜKLEME SÜRERKEN İKİNCİ BASIŞ (v1.8.5 düzeltmesi): yavaş bağlantıda
    // sabırsız ikinci basış müziği durdurmasın; birkaç saniye sonraki basış
    // ise "yeniden dene" demektir.
    if (status === "loading") {
      // Ağ beklenirken basmak = "vazgeçtim".
      if (retryTimer) {
        get().pause();
        return;
      }
      if (Date.now() - loadingSince < 4000 || waitingForFeed) return;
      const again = get().current ?? get().queue[get().queueIndex];
      if (!again) return;
      useToastStore.getState().show(t("player.retrying"), "info");
      scheduleLoad(again, get().positionMs, true);
      return;
    }
    get().resume();
  },

  // Kullanıcının durdurması KESİNDİR: süren yükleme ya da yeniden deneme de
  // müziği başlatamaz.
  pause: () => {
    wantPlaying = false;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    if (isTauri()) invoke("audio_pause").catch(() => {});
    const { status } = get();
    if (status === "playing" || status === "loading") set({ status: "paused" });
  },

  resume: () => {
    const { status, current, queue, queueIndex } = get();
    if (status === "playing" || status === "loading") return;
    // Kuyruk var ama `current` boşsa (bazı geri yükleme yolları yalnız kuyruğu
    // kuruyor) play tuşu SESSİZCE hiçbir şey yapmıyordu.
    const item = current ?? queue[queueIndex] ?? queue[0];
    if (!item) return;
    if (!current) set({ current: item });
    wantPlaying = true;
    if (waitingForFeed) {
      void feedAndPlay();
    } else if (engineLoaded) {
      if (isTauri()) invoke("audio_play").catch(() => {});
      set({ status: "playing" });
    } else if (loadPending) {
      // Yükleme hâlâ sürüyor: motor parça gelince çalsın, yeniden indirme.
      if (isTauri()) invoke("audio_play").catch(() => {});
      set({ status: "loading" });
    } else {
      // Motorda bu parça yok (açılış, hata sonrası) → kaldığı konumdan yükle.
      set({ status: "loading" });
      scheduleLoad(item, get().positionMs);
    }
  },

  next: (reason = "next") => {
    // Crossfade geçişinde reason "ended" gelir: kullanıcı ATLAMADI, şarkı
    // bitti → skip cezası ve mod sinyali yazılmamalı.
    recordOutgoing(get(), reason);
    const { queue, queueIndex, shuffleMode, repeat, radioActive } = get();
    const endBehavior = useSettingsStore.getState().queueEndBehavior;
    // ⛔ BUG'DI (v1.9.6): karışık modda "sonraki" HER SEFERİNDE RASTGELE BİR
    // İNDEKSE atlıyordu. Doğrusu Spotify'ınki gibi RASTGELE SIRA: kuyruk bir
    // kez karıştırılır, sonra SIRAYLA çalınır (bkz. lib/advance.ts nextStep).
    const step = nextStep({
      reason,
      queueLength: queue.length,
      queueIndex,
      repeat,
      shuffleMode,
      radioActive,
      endBehavior,
    });
    // Kullanıcının tuşunda kısa bekleme gerekir (hızlı geçişler tek yükleme
    // olsun); kendiliğinden geçişte gecikme sessizlik demektir.
    const immediate = reason !== "next";
    switch (step.kind) {
      case "replay":
        startQueueIndex(queueIndex, immediate);
        return;
      case "reshuffle":
        set({ queue: reshuffleQueue(queue, -1) });
        startQueueIndex(0, immediate);
        return;
      case "feed":
        void feedAndPlay();
        return;
      case "stop":
        if (queue.length === 0) return;
        stopPlayback();
        return;
      case "play":
        startQueueIndex(step.index, immediate);
        topUpQueue();
    }
  },

  prev: () => {
    const { queue, queueIndex, positionMs } = get();
    if (queue.length === 0) return;
    if (positionMs > 3000) {
      get().seek(0);
      return;
    }
    // Düzeltme penceresini başlat: hemen ardından "sonraki"ye basılırsa bu bir
    // yanlış-tuş düzeltmesidir, beğenmeme değil (bkz. recordOutgoing).
    lastPrevAt = Date.now();
    recordOutgoing(get(), "prev");
    const prevIdx = queueIndex - 1 < 0 ? 0 : queueIndex - 1;
    const item = queue[prevIdx];
    set({
      queueIndex: prevIdx,
      current: item,
      status: "loading",
      positionMs: 0,
      durationMs: item.durationMs,
    });
    scheduleLoad(item);
  },

  // Kuyrukta belirli bir indekse atla ve çal (Sıra panelinden tıklama).
  jumpTo: (index) => {
    crossfadeArmed = false;
    const { queue } = get();
    if (index < 0 || index >= queue.length) return;
    recordOutgoing(get(), "jump");
    const item = queue[index];
    set({
      queueIndex: index,
      current: item,
      status: "loading",
      positionMs: 0,
      durationMs: item.durationMs,
    });
    scheduleLoad(item);
  },

  // Bir öğeyi kuyruktan çıkar (çalan öğe çıkarılamaz). current'ı takip eder.
  playNext: (track) => void insertUserQueued(track, "next"),
  addToQueue: (track) => void insertUserQueued(track, "end"),

  removeFromQueue: (uid) => {
    const { queue, queueIndex, current } = get();
    if (current?.uid === uid) return;
    const idx = queue.findIndex((i) => i.uid === uid);
    if (idx < 0) return;
    const nextQueue = queue.filter((i) => i.uid !== uid);
    const nextIndex = idx < queueIndex ? queueIndex - 1 : queueIndex;
    set({ queue: nextQueue, queueIndex: nextIndex });
  },

  // Kuyrukta öğe taşı (sürükle-bırak). Çalan öğenin indeksi korunur.
  moveInQueue: (from, to) => {
    const { queue, current } = get();
    if (
      from === to ||
      from < 0 ||
      to < 0 ||
      from >= queue.length ||
      to >= queue.length
    )
      return;
    const nq = [...queue];
    const [moved] = nq.splice(from, 1);
    nq.splice(to, 0, moved);
    // ⚠️ findIndex -1 dönerse indeks BOZULUR (queue[-1] = undefined → sonraki
    // yükleme çöker). Bulunamazsa eski indekste kal.
    const found = current ? nq.findIndex((i) => i.uid === current.uid) : -1;
    set({ queue: nq, queueIndex: found >= 0 ? found : get().queueIndex });
  },

  seek: (ms) => {
    set({ positionMs: ms });
    if (isTauri()) invoke("audio_seek", { ms: Math.floor(ms) }).catch(() => {});
    // Kumanda eden cihaz yeni konumu hemen görsün — ama kaydırıcı sürüklenirken
    // her adımda DB'ye yazmasın: bırakıldıktan kısa süre sonra bir kez.
    if (seekPersistTimer) clearTimeout(seekPersistTimer);
    seekPersistTimer = setTimeout(() => persistPlaybackState(true), 400);
  },

  setVolume: (v) => {
    // Bozuk kayıt (NaN) sesi kilitlemesin; sınır ses yükselticiye bağlı.
    const vol = Number.isFinite(v) ? Math.max(0, Math.min(volumeCap(), v)) : 1;
    set({ volume: vol, muted: false });
    pushVolume(); // parça kazancıyla çarpılır (ses eşitleme)
    persistVolume(vol);
  },

  toggleMute: () => {
    set({ muted: !get().muted });
    pushVolume();
  },

  // Karışık modunu döndür: off → shuffle → smart → off.
  cycleShuffle: () => {
    const { shuffleMode, radioActive, radioPlaylistId } = get();
    // ⭐ Keşfet'te karışık tuşu KİLİTLİ. Keşfet doğası gereği akıllı-karışık +
    // sürekli öneri akışıdır; buradan "off"a düşürmek radioActive'i kapatıp
    // queueIndex sonrası TÜM önerileri siler. Keşfet'te kuyruğun tamamı öneri
    // olduğu için bu Keşfet'i çökertip "reset" atmasına yol açıyordu. Modu
    // bozmadan smart'ta tut, kullanıcıya nedenini kısaca bildir.
    if (radioActive && radioPlaylistId === DISCOVERY_ID) {
      useToastStore.getState().show(t("player.discoveryShuffleLocked"), "info");
      return;
    }
    if (shuffleMode === "off") {
      // Karışığa geçerken kuyruğun KALANINI karıştır: çalan şarkı yerinde
      // kalır, sonrası yeni bir rastgele sıraya girer. (Eskiden sıra aynı
      // kalıyor, yalnız "sonraki" rastgele zıplıyordu.)
      const { queue, queueIndex } = get();
      preShuffleOrder = queue.map((q) => q.uid);
      set({
        shuffleMode: "shuffle",
        queue: reshuffleQueue(queue, queueIndex),
      });
    } else if (shuffleMode === "shuffle") {
      // shuffle → smart: o anki kuyruk bağlamında öneri serpiştirmeyi başlat.
      const playlistId = get().current?.playlistId;
      set({ shuffleMode: "smart" });
      if (playlistId) {
        set({ radioActive: true, radioPlaylistId: playlistId });
        fetchAndInterleave(playlistId);
      } else {
        // Kuyruk bir listeye bağlı değil → serpiştirilecek bağlam yok, öneri gelmez.
        useToastStore
          .getState()
          .show(t("player.smartShuffleNeedsList"), "info");
      }
    } else {
      // smart → off: radyoyu kapat; kuyrukta queueIndex SONRASI, henüz ÇALINMAMIŞ
      // önerileri kuyruktan çıkar (kalan asıl parçalar korunur).
      const { queue, queueIndex, current } = get();
      let filtered = queue.filter(
        (item, idx) => !(idx > queueIndex && item.isRecommendation)
      );
      // ⭐ KARIŞIK KAPANINCA ESKİ SIRA (v1.9.7, Spotify davranışı): karışığa
      // girmeden önceki sıra saklanıyordu; çalan şarkı yerinde kalır, gerisi
      // orijinal sırasına döner. Sıra bilinmiyorsa (başka kuyruk) dokunulmaz.
      if (preShuffleOrder && current && preShuffleOrder.includes(current.uid)) {
        const rank = new Map(preShuffleOrder.map((u, i) => [u, i]));
        filtered = [...filtered].sort(
          (a, b) => (rank.get(a.uid) ?? 1e9) - (rank.get(b.uid) ?? 1e9)
        );
      }
      preShuffleOrder = null;
      const newIndex = current
        ? filtered.findIndex((i) => i.uid === current.uid)
        : queueIndex;
      set({
        queue: filtered,
        queueIndex: newIndex >= 0 ? newIndex : queueIndex,
        radioActive: false,
        radioPlaylistId: null,
        shuffleMode: "off",
      });
    }
    rememberPlayMode();
  },
  cycleRepeat: () => {
    const cur = get().repeat;
    const idx = repeatOrder.indexOf(cur);
    set({ repeat: repeatOrder[(idx + 1) % repeatOrder.length] });
  },
}));

// Ses thread'inden gelen olayları dinle (uygulama açılışında bir kez).
let initialized = false;
// Arka plan modunda pozisyon güncellemesini kısmak için son uygulanan tick zamanı.
let lastTickApplied = 0;
const PREPARE_FEED_MS = 45_000;
export async function initPlayer() {
  if (initialized || !isTauri()) return;
  initialized = true;

  await listen<{
    position_ms: number;
    duration_ms: number;
    playing: boolean;
    paused: boolean;
    load_id: number;
  }>(
    "playback-tick",
    (e) => {
      const { position_ms, duration_ms, playing, paused, load_id } = e.payload;
      // Eski parçanın (ya da boş motorun) tick'i yeni seçimi ETKİLEMEZ.
      if (load_id !== currentLoadToken) return;
      if (!playing && !paused) return;
      const s = usePlayerStore.getState();
      const patch: Partial<PlayerState> = {};
      // Arka plandayken (odak yok) pozisyon güncellemesini en fazla saniyede 1
      // yap → gereksiz re-render'ları kes, GPU/CPU tasarrufu. playing/status ve
      // süre güncellemeleri her zaman geçer.
      const bg = useAppStore.getState().backgrounded;
      const nowMs = Date.now();
      if (!bg || nowMs - lastTickApplied >= 1000) {
        patch.positionMs = position_ms;
        lastTickApplied = nowMs;
      }
      if (duration_ms > 0) patch.durationMs = duration_ms;
      if (playing) {
        patch.status = "playing";
        notePlaying(); // başarılı çalma → hata sayaçlarını sıfırla
      } else {
        clearTimeout(loadWatchdog);
        if (s.status !== "paused") patch.status = "paused";
      }
      usePlayerStore.setState(patch);
      // Çalarken pozisyonu periyodik kaydet (kaldığın yerden devam).
      if (playing) persistPlaybackState();

      // Kuyruğun son parçası bitmek üzere ve ardından öneri gelecek: ŞİMDİ
      // hazırla ki bitince beklenmesin.
      if (
        playing &&
        duration_ms > 0 &&
        duration_ms - position_ms < PREPARE_FEED_MS &&
        s.queueIndex === s.queue.length - 1 &&
        !s.radioActive &&
        !s.sleepAfterTrack &&
        s.repeat === "off" &&
        useSettingsStore.getState().queueEndBehavior === "recommend"
      ) {
        activateRadio();
        topUpQueue();
      }

      // ⭐ CROSSFADE: parça bitmeye "fade süresi" kala sıradakine GEÇ.
      // `track-ended` beklenirse geçiş sert olur; erken geçince ses motoru
      // eskiyi söndürürken yeniyi açar (audio.rs).
      if (playing && duration_ms > 0) {
        const fadeMs = crossfadeMs();
        const remain = duration_ms - position_ms;
        // ⚠️ "Şarkı bitince dur" AÇIKSA crossfade ile erken geçme: geçiş
        // `track-ended` yerine buradan olurdu ve uyku isteği SESSİZCE
        // yok sayılıp müzik devam ederdi.
        if (
          fadeMs > 0 &&
          remain > 0 &&
          remain <= fadeMs &&
          !crossfadeArmed &&
          !s.sleepAfterTrack
        ) {
          crossfadeArmed = true;
          // "ended" olarak say: bu kullanıcının ATLAMASI değil, şarkı bitti.
          usePlayerStore.getState().next("ended");
          // Sıradaki yoksa (kuyruk sonu, "dur") next hiçbir şey yüklemez —
          // bayrak açık kalırsa kullanıcının SONRADAN elle başlattığı şarkı
          // istenmeyen bir geçişle açılırdı.
          if (usePlayerStore.getState().status !== "loading") crossfadeArmed = false;
        }
      }
    }
  );

  // ⚠️ ÇIKIŞ CİHAZI MÜZİĞE UYGUN DEĞİLSE KULLANICIYA SÖYLE.
  // Oyuncu kulaklıkları mikrofon/sohbet modundayken işletim sistemine yalnız
  // "16 kHz mono" sunabiliyor; o anda açılan uygulama müziği telefon
  // kalitesinde çalar. Sebebi görünmediği için "uygulamanın sesi bozuk"
  // sanılıyordu (ÖLÇÜLDÜ: Arctis Nova 5, 16000 Hz 1 kanal).
  await listen<string>("audio-output-warning", (e) => {
    useToastStore
      .getState()
      .show(t("player.poorOutput", { info: e.payload }), "error");
  });

  await listen<number>("track-ended", (e) => {
    // Yeni parça inerken eskisi bitti: seçim zaten yapıldı, atlama.
    if (e.payload !== currentLoadToken) return;
    engineLoaded = false;
    const st = usePlayerStore.getState();
    // "Şarkı bitince dur": sıradakine geçme, burada bitir.
    if (st.sleepAfterTrack) {
      stopPlayback();
      usePlayerStore.setState({ sleepAfterTrack: false });
      return;
    }
    st.next("ended");
  });

  // ⭐ ALTERNATİF KAYNAK BULUNDU: bu şarkı artık BAŞKA bir videodan çalıyor.
  // `tracks` satırını güncellemezsek her seferinde aynı ölü video yeniden
  // denenir (ve her seferinde alternatif aramanın maliyeti ödenir).
  await listen<{ trackId: string; sourceId: string; title: string }>(
    "track-relinked",
    (e) => {
      const { trackId, sourceId } = e.payload;
      void relinkTrack(trackId, sourceId);
      // Bellekteki kuyruk da güncellensin: sıradaki çalmalar doğrudan yeni
      // kaynağı kullansın.
      const st = usePlayerStore.getState();
      const patch = (i: QueueItem) =>
        i.id === trackId ? { ...i, sourceId } : i;
      usePlayerStore.setState({
        queue: st.queue.map(patch),
        current: st.current ? patch(st.current) : null,
      });
    }
  );

  await listen<{ message: string; loadId: number }>("playback-error", (e) =>
    handleFailure(e.payload.loadId, e.payload.message)
  );

  // Ağ geri geldi → beklemeyi bitir, hemen dene.
  window.addEventListener("online", retryNow);

  // Eşitleme ayarı çalarken değişirse çalan parçaya da uygulansın.
  let normalize = useSettingsStore.getState().normalizeVolume;
  useSettingsStore.subscribe((st) => {
    if (st.normalizeVolume === normalize) return;
    normalize = st.normalizeVolume;
    void reapplyGain();
  });

  // --- OS MEDYA OTURUMU (asıl medya tuşu yolu) ---
  // Rust tarafı (media_controls.rs) macOS Now Playing / Windows SMTC'ye bağlanır
  // ve tuşa basılınca "media-control" olayı yollar. Global hotkey'in AKSİNE:
  //  • macOS'ta F7/F9 (prev/next) burada ÇALIŞIR — sistem olayları buraya düşer.
  //  • Windows'ta tam ekran oyun raw input alsa bile ÇALIŞIR (SMTC OS seviyesi).
  await listen<string>("media-control", (e) => {
    const p = usePlayerStore.getState();
    switch (e.payload) {
      // ⚠️ "play" ve "pause" YÖNLÜDÜR: ikisi de toggle'a bağlıyken duraklatılmış
      // müzik "pause" ile BAŞLIYORDU (kulaklık çıkarınca, telefon görüşmesinde).
      case "play":
        p.resume();
        break;
      case "pause":
        p.pause();
        break;
      case "toggle":
        p.toggle();
        break;
      case "next":
        p.next();
        break;
      case "previous":
        p.prev();
        break;
      case "stop":
        p.pause();
        break;
    }
  });

  // Çalan parça / durum değişince OS'a bildir (kilit ekranı + oynat-duraklat ikonu).
  let lastSynced = "";
  usePlayerStore.subscribe((st) => {
    const key = `${st.current?.id ?? ""}|${st.status}`;
    if (key === lastSynced) return;
    lastSynced = key;
    syncMediaSession(st.current, st.status);
    // Telefon kumandası `now_playing`'den okur: oynat/duraklat ve parça
    // değişimi beklemeden yazılsın (yüklenirken değil, oturunca).
    if (st.status === "playing" || st.status === "paused") persistPlaybackState(true);
  });

  // Medya tuşları — YEDEK yol (global hotkey). OS medya oturumu kurulamazsa
  // (ör. eski Windows, izin sorunu) yine de çalışsın diye tutuluyor. Aynı tuş
  // iki yoldan gelirse çift tetikleme olmaz: SMTC/Now Playing tuşu tüketir.
  const mediaKeys: [string, () => void][] = [
    ["MediaPlayPause", () => usePlayerStore.getState().toggle()],
    ["MediaTrackNext", () => usePlayerStore.getState().next()],
    ["MediaTrackPrevious", () => usePlayerStore.getState().prev()],
  ];
  for (const [key, fn] of mediaKeys) {
    try {
      await register(key, (e) => {
        if (e.state === "Pressed") fn();
      });
    } catch (err) {
      // Yedek kısayol (asıl yol OS medya oturumu, bkz. CLAUDE.md #17): başka
      // bir uygulama tuşu tutuyorsa kaydedilemez — beklenen durum, HATA değil.
      // Eskiden her açılışta log'a üç ERROR satırı düşüyordu.
      console.info(`[resonance] '${key}' yedek kısayolu kaydedilemedi:`, err);
    }
  }

}

// --- OS medya oturumu (macOS Now Playing / Windows SMTC) ---
// Kilit ekranı/Control Center'da şarkı bilgisini gösterir ve medya tuşlarının
// asıl kaynağıdır (bkz. src-tauri/src/media_controls.rs — global hotkey yetmiyordu).
function syncMediaSession(item: QueueItem | null, status: PlaybackStatus) {
  if (!isTauri()) return;
  if (item) {
    invoke("media_set_metadata", {
      title: item.title,
      artist: item.artist,
      album: item.album ?? "",
      artUrl: item.thumbnail ?? "",
    }).catch(() => {});
  }
  invoke("media_set_playback", {
    playing: status === "playing",
    stopped: !item || status === "idle",
  }).catch(() => {});
}

