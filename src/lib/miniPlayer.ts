import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "../store/useSettingsStore";

// ═══════════════════════════════════════════════════════════════════════════
// MİNİ OYNATICI KÖPRÜSÜ — iki pencerenin ORTAK sözleşmesi.
//
// ⚠️ Mini pencere AYRI bir JS bağlamıdır: zustand store'unu, veritabanını ve
// ayarları görmez. Bu yüzden durumu ana pencere `mini-state` olayıyla iter,
// mini de kullanıcı eylemlerini `mini-command` olayıyla geri yollar. Tipler
// burada tek yerde durur ki iki taraf birbirinden sessizce ayrılmasın.
// ═══════════════════════════════════════════════════════════════════════════

export interface MiniState {
  title: string;
  artist: string;
  thumbnail?: string;
  /** "idle" | "loading" | "playing" | "paused" */
  status: string;
  volume: number;
  muted: boolean;
  /**
   * Yayın anındaki konum ve süre. Akan konum `playback-tick` ile gelir; bu,
   * açılıştan sonra henüz hiç çalınmamış (motora yüklenmemiş) parça içindir.
   */
  positionMs: number;
  durationMs: number;
  /** Sıradaki parça (boşsa kuyruk bitti). */
  nextTitle: string;
  nextArtist: string;
  /** Oy verilebilir mi (parçanın bir liste/Keşfet bağlamı var mı)? */
  canVote: boolean;
  /** Ana pencerede o an GEÇERLİ olan tema/vurgu — mini aynısını uygular. */
  theme: string;
  accent: string;
  lang: string;
  /** Görünüm kimliği (lib/look.ts). */
  look: string;
  /** Güç tasarrufu açıksa mini de kımıldamaz. */
  powerSave: boolean;
  /** Sesin üst sınırı: 1, ses yükseltici açıkken 2. */
  volumeMax: number;
  /** Çalan parçanın (decay'li) karması; oy verilemiyorsa 0. */
  karma: number;
  /** Parçaya son oyun zamanı (cooldown hesabı için, epoch ms). */
  lastVoteAt?: number;
  /** Son oyun yönü (-1 / 0 / 1). */
  myVote: -1 | 0 | 1;
  /** Mini'nin son oy komutuna cevap: `seq` komuttakiyle eşleşir. */
  voteAck?: { seq: number; ok: boolean };
  /** Son çalma hatası (varsa mini'de kırmızı satır). */
  error?: string;
}

export type MiniCommand =
  | { action: "sync" }
  | { action: "toggle" }
  | { action: "next" }
  | { action: "prev" }
  | { action: "seek"; ms: number }
  | { action: "volume"; value: number }
  | { action: "mute" }
  | { action: "vote"; dir: 1 | -1; seq?: number }
  | { action: "showMain" }
  | { action: "geometry"; x: number; y: number; compact: boolean };

/** Mini pencerenin iki boyu. Genişletilmiş: kapak + sıradaki + ses. */
export const MINI_SIZES = {
  full: { w: 372, h: 152 },
  compact: { w: 372, h: 64 },
};

interface Geometry {
  x?: number;
  y?: number;
  compact?: boolean;
}

function readGeometry(): Geometry {
  const raw = useSettingsStore.getState().miniGeometry;
  if (!raw) return {};
  try {
    const g = JSON.parse(raw);
    return typeof g === "object" && g ? g : {};
  } catch {
    return {}; // bozuk kayıt varsayılana düşsün, açılışı engellemesin
  }
}

/** macOS'ta yüzen mini pencere yoktur: oynatıcı menü çubuğundadır. */
const hasMenuBarPlayer =
  typeof navigator !== "undefined" && /Macintosh/i.test(navigator.userAgent);

/** Rust'tan gelen panel durumu (src-tauri/src/menubar/panel.rs). */
export interface MenuBarPhase {
  open: boolean;
  /** Kapanış animasyonu bitene kadar doğru kalır. */
  visible: boolean;
  /** Tıklanarak sabitlendi: klavye panelde. */
  pinned: boolean;
  /** "Saydamlığı azalt" açık: zemin düz, kapak rengi de sızmaz. */
  solid: boolean;
}

/**
 * macOS: menü çubuğu oynatıcısını sabitleyerek açar/kapatır.
 * Windows: mini pencereyi açar/kapatır; son konum ve boyu geri yükler.
 */
export async function toggleMiniPlayer(): Promise<void> {
  if (hasMenuBarPlayer) {
    await invoke("menubar_toggle");
    return;
  }
  const g = readGeometry();
  const size = g.compact ? MINI_SIZES.compact : MINI_SIZES.full;
  await invoke("toggle_mini_player", {
    x: g.x,
    y: g.y,
    w: size.w,
    h: size.h,
  });
}

/** Mini taşındığında/boy değiştirdiğinde çağrılır (ANA pencere tarafında). */
export function saveMiniGeometry(patch: Geometry): void {
  const next = { ...readGeometry(), ...patch };
  void useSettingsStore.getState().update("miniGeometry", JSON.stringify(next));
}
