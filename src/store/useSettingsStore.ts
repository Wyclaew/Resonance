import { create } from "zustand";
import { isTauri } from "../lib/db";
import { loadSettings, setSetting } from "../lib/settings";
import { DEFAULT_HALF_LIFE_DAYS } from "../lib/karma";
import { detectLang, type Lang } from "../lib/i18n";
import { readFirstPaint } from "../lib/look";

export type Theme = "dark" | "light" | "system";

// Uygulama ayarları (kalıcı). M6'da genişleyecek; şimdilik öneri + karma.
export interface Settings {
  recEnabled: boolean; // Resonance önerileri araya eklensin mi
  recYouTube: boolean; // öneri kaynağı: YouTube benzerleri
  recLibrary: boolean; // öneri kaynağı: kendi playlistlerin/indirdiklerin
  recEveryN: number; // kaç şarkıda bir öneri eklensin
  karmaHalfLifeDays: number; // karma decay yarı ömrü
  cookiesBrowser: string; // YouTube girişi için tarayıcı ("" = kapalı)
  spotifyClientId: string; // Spotify API client_id
  spotifyClientSecret: string; // Spotify API client_secret
  accentColor: string; // vurgu rengi (CSS hex)
  rememberVolume: boolean; // ses düzeyini hatırla
  savedVolume: number; // hatırlanan ses düzeyi
  prefetchEnabled: boolean; // sıradakini önceden indir
  screensaverSeconds: number; // kaç sn etkileşimsizlikte ambiyans ekranı (0=kapalı)
  /** Ses önbelleği üst sınırı (GB). 0 = sınırsız. İndirilenler ASLA silinmez. */
  cacheLimitGb: number;
  /** İndirme ses kalitesi. "low" ≈ 48k (dosyalar ~3 kat küçük), "high" ≈ 128k. */
  audioQuality: "high" | "medium" | "low";
  /** Şarkılar arası ses seviyesi farkını eşitle (ReplayGain mantığı). */
  normalizeVolume: boolean;
  /** Şarkı geçişinde yumuşak geçiş (saniye). 0 = kapalı. */
  crossfadeSeconds: number;
  /** Ekolayzer (JSON, bkz. lib/eq.ts). Cihaza özel — senkronlanmaz. */
  eqJson: string;
  /** Kuyruk bitince ne olsun: öneriyle devam / listeyi tekrarla / dur. */
  queueEndBehavior: "recommend" | "repeat" | "stop";
  /** Uyku zamanlayıcı dolarken sesi kademeli kıs (saniye). 0 = kapalı. */
  sleepFadeSeconds: number;
  /** Profil avatarı (data URI). Hesapla birlikte cihazlar arası senkronlanır. */
  avatarDataUrl: string;
  /** En çok dinlenen kaç şarkı otomatik indirilsin (çevrimdışı). 0 = kapalı. */
  autoDownloadTop: number;
  resumeState: string; // son çalan şarkı + pozisyon (JSON) — kaldığın yerden devam
  resumePosition: string; // {id, ms, at}: çalarken sık yazılan küçük konum kaydı
  /** Mini oynatıcının son konumu + boyu (JSON). YERELDE kalır (senkron dışı). */
  miniGeometry: string;
  /** Filtreli Keşfet'te zevk karışımı: 0 = yalnız filtre, 1 = zevkimle karıştır (v1.9.8). */
  discoverFilterMix: number;
  language: Lang; // arayüz dili ("tr" | "en")
  theme: Theme; // "dark" | "light" | "system"
  onboardingDone: boolean; // ilk açılış rehberi gösterildi mi
  /** Görünüm kimliği (bkz. lib/look.ts). Tanınmayan değer sade sayılır. */
  look: string;
  /** Güç tasarrufu: bütün animasyonlar kapalı. Cihaza özel. */
  powerSave: boolean;
  /** Ses yükseltici: üst sınır %200 (+6 dB). Cihaza özel. */
  volumeBoost: boolean;
}

const DEFAULTS: Settings = {
  recEnabled: true,
  recYouTube: true,
  recLibrary: true,
  recEveryN: 3,
  karmaHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
  cookiesBrowser: "",
  spotifyClientId: "",
  spotifyClientSecret: "",
  accentColor: "#e0a33c",
  rememberVolume: true,
  savedVolume: 0.9,
  prefetchEnabled: true,
  screensaverSeconds: 90,
  cacheLimitGb: 2,
  audioQuality: "high" as "high" | "medium" | "low",
  normalizeVolume: true,
  // Varsayılan KAPALI: crossfade sırasında iki parça birlikte çalar (2× kod
  // çözme) ve albüm/gapless dinleyen için istenmeyen bir etki olabilir.
  crossfadeSeconds: 0,
  eqJson: "",
  queueEndBehavior: "recommend" as "recommend" | "repeat" | "stop",
  sleepFadeSeconds: 20,
  avatarDataUrl: "",
  autoDownloadTop: 0,
  resumeState: "",
  resumePosition: "",
  miniGeometry: "",
  discoverFilterMix: 0,
  language: detectLang(),
  theme: "system", // sistem tercihini izle (kullanıcının isteği)
  onboardingDone: false,
  look: "plain",
  powerSave: false,
  volumeBoost: false,
};

// Ayar alanı ↔ DB anahtarı eşlemesi.
const KEYS: Record<keyof Settings, string> = {
  recEnabled: "rec.enabled",
  recYouTube: "rec.source.youtube",
  recLibrary: "rec.source.library",
  recEveryN: "rec.everyN",
  karmaHalfLifeDays: "karma.halfLifeDays",
  cookiesBrowser: "yt.cookiesBrowser",
  spotifyClientId: "spotify.clientId",
  spotifyClientSecret: "spotify.clientSecret",
  accentColor: "appearance.accent",
  rememberVolume: "playback.rememberVolume",
  savedVolume: "playback.savedVolume",
  prefetchEnabled: "playback.prefetch",
  screensaverSeconds: "appearance.screensaverSeconds",
  cacheLimitGb: "storage.cacheLimitGb",
  audioQuality: "storage.audioQuality",
  normalizeVolume: "playback.normalizeVolume",
  crossfadeSeconds: "playback.crossfadeSeconds",
  eqJson: "playback.eq",
  queueEndBehavior: "playback.queueEndBehavior",
  sleepFadeSeconds: "playback.sleepFadeSeconds",
  avatarDataUrl: "profile.avatarDataUrl",
  autoDownloadTop: "storage.autoDownloadTop",
  resumeState: "playback.resumeState",
  resumePosition: "playback.resumePosition",
  miniGeometry: "mini.geometry",
  discoverFilterMix: "discover.filterMix",
  language: "appearance.language",
  theme: "appearance.theme",
  onboardingDone: "app.onboardingDone",
  look: "appearance.look",
  powerSave: "appearance.powerSave",
  volumeBoost: "playback.volumeBoost",
};

interface SettingsState extends Settings {
  ready: boolean;
  load: () => Promise<void>;
  update: <K extends keyof Settings>(key: K, value: Settings[K]) => Promise<void>;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  ...DEFAULTS,
  ...readFirstPaint(),
  ready: false,

  load: async () => {
    if (!isTauri()) {
      set({ ready: true });
      return;
    }
    try {
      const raw = await loadSettings();
      // İlk boyama kopyası eskimiş olabilir: DB'de satır yoksa varsayılan geçerli.
      const next: Partial<Settings> = {
        look: DEFAULTS.look,
        theme: DEFAULTS.theme,
        accentColor: DEFAULTS.accentColor,
      };
      (Object.keys(KEYS) as (keyof Settings)[]).forEach((k) => {
        const v = raw[KEYS[k]];
        if (v === undefined) return;
        if (typeof DEFAULTS[k] === "boolean") {
          (next as any)[k] = v === "1" || v === "true";
        } else if (typeof DEFAULTS[k] === "number") {
          (next as any)[k] = Number(v);
        } else {
          (next as any)[k] = v;
        }
      });
      set({ ...next, ready: true });
    } catch (e) {
      console.error("[resonance] ayarlar yüklenemedi:", e);
      set({ ready: true });
    }
  },

  update: async (key, value) => {
    set({ [key]: value } as Pick<Settings, typeof key>);
    if (!isTauri()) return;
    const str =
      typeof value === "boolean" ? (value ? "1" : "0") : String(value);
    try {
      await setSetting(KEYS[key], str);
    } catch (e) {
      console.error("[resonance] ayar kaydedilemedi:", e);
    }
    void get; // (ileride türetilmiş alanlar için)
  },
}));
