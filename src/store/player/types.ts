// Oynatıcının durum tipi ve ortak kimlikleri.
import type {
  PlaybackStatus,
  QueueItem,
  RepeatMode,
  ShuffleMode,
  Track,
} from "../../types";
import type { ExitReason } from "../../lib/advance";

export type KarmaTrack = Track & { karma?: number };

export interface PlayerState {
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
  /** Çalanı bozmadan SIRADAKİLERİ başka tohumlardan yeniden kurar. */
  changeStyle: () => Promise<void>;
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
export interface DiscoveryResume {
  queue: QueueItem[];
  queueIndex: number;
  seedArtists: string[];
  /** Kaydedilen Keşfet filtreleri — besleme aynı türle devam etsin. */
  filters?: string[];
  positionMs: number;
}

// Keşif modu: playlist'e bağlı olmayan, tamamen öğrenen algoritmanın önerileriyle
// ilerleyen radyo. Bu özel kimlik radioPlaylistId olarak kullanılır.
export const DISCOVERY_ID = "__discovery__";
export const WEEKLY_ID = "smart:discoverWeek";
