// Bir dinleme ne anlatır, genel zevke ne kadar sayılır (docs/LEARNING.md, bölüm 2).

/** Dinlemeden "tamamlandı / atlandı" kararı — motorun eşikleriyle aynı. */
export const COMPLETE_RATIO = 0.7;
export const SKIP_RATIO = 0.15;
export const SKIP_MS = 5000;

export function listenRatio(msPlayed: number, durationMs: number): number {
  return durationMs > 0 ? Math.min(1, msPlayed / durationMs) : 0;
}

export function isComplete(msPlayed: number, durationMs: number): boolean {
  return listenRatio(msPlayed, durationMs) > COMPLETE_RATIO;
}

export function isSkip(msPlayed: number, durationMs: number): boolean {
  return msPlayed < SKIP_MS || listenRatio(msPlayed, durationMs) < SKIP_RATIO;
}

/** Filtreli Keşfet: şarkıyı sen değil filtre seçti. */
export const FILTERED_DISCOVERY_WEIGHT = 0.2;
/** Tarzlı listede tamamlanan / geçilen öneri. Sakin listede phonk geçmek
 *  "phonk sevmiyorum" demek değildir → atlama genel zevke hiç işlemez. */
export const STYLED_REC_LIKED_WEIGHT = 0.5;
export const STYLED_REC_SKIPPED_WEIGHT = 0;

export interface PlayRow {
  track_id: string;
  title: string;
  artist: string;
  ms_played: number;
  duration_ms: number;
  played_at: number;
  hour: number;
  dow: number;
  /** 'filter' (filtreli Keşfet / yalıtılmış liste) · 'list' (akıllı liste, indirilenler…) */
  context: string | null;
  playlist_id: string | null;
  /** 1 öneri · 0 kendi seçimi · NULL migration v13'ten eski satır. */
  is_rec: number | null;
  /** Yalnız eski satırlarda dolu: son 2 günde önerilmiş miydi, bir listede mi? */
  was_rec: number | null;
  in_list: number | null;
  style_json: string | null;
}

export interface LooseStyle {
  filters: string[];
  styles: string[];
  isolate: boolean;
}

/** `playlists.style_json` → tarz; bozuk ya da boşsa null. */
export function parseStyle(raw: string | null | undefined): LooseStyle | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<LooseStyle>;
    return {
      filters: Array.isArray(p.filters) ? p.filters : [],
      styles: Array.isArray(p.styles) ? p.styles : [],
      isolate: p.isolate !== false,
    };
  } catch {
    return null;
  }
}

/** Tarz atanmış VE genel zevkten yalıtılmış liste mi? */
export function isStyledIsolated(raw: string | null | undefined): boolean {
  const s = parseStyle(raw);
  return !!s && s.isolate && s.filters.length + s.styles.length > 0;
}

/** Dinlemeden beğeni sinyali: −0.35 … +0.4. */
export function listenSignal(msPlayed: number, durationMs: number): number {
  const ratio = listenRatio(msPlayed, durationMs);
  if (msPlayed < SKIP_MS) return -0.35;
  if (ratio < SKIP_RATIO) return -0.25;
  if (ratio > 0.7) return 0.4;
  return ratio > 0.4 ? 0.15 : 0;
}

/**
 * ⭐ KULLANICININ KURALI (2026-12-24): Keşfet dışındaki listelerde kendi
 * şarkılarını dinlemek genel zevke HİÇ sayılmaz; önerilen şarkıya verilen tepki
 * sayılır. (Listeye eklemek ve oy vermek ayrıca sayılır, buradan geçmez.)
 */
export function playWeight(r: PlayRow): number {
  const legacy = r.is_rec === null || r.is_rec === undefined;
  const rec = Number(legacy ? r.was_rec : r.is_rec) === 1;
  if (!rec) {
    if (r.playlist_id || r.context === "list") return 0;
    if (legacy && Number(r.in_list) === 1) return 0;
    return r.context === "filter" ? FILTERED_DISCOVERY_WEIGHT : 1;
  }
  if (r.playlist_id) {
    if (!isStyledIsolated(r.style_json)) return 1;
    return listenSignal(r.ms_played, r.duration_ms) > 0
      ? STYLED_REC_LIKED_WEIGHT
      : STYLED_REC_SKIPPED_WEIGHT;
  }
  return r.context === "filter" ? FILTERED_DISCOVERY_WEIGHT : 1;
}

// ── Çıkış sınıflaması ──────────────────────────────────────────────────────

/** Parça neden bitti? `src/lib/advance.ts` ile aynı adlar. */
export type ListenExit = "ended" | "next" | "prev" | "jump" | "error";

/** Bu sürenin altında gezinme (önceki / sıradan atlama) yargı sayılmaz. */
export const NAV_NOISE_MS = 10_000;
/** "Önceki"den sonra bu süre içindeki "sonraki" yanlış tuşu düzeltmektir. */
export const CORRECTION_MS = 8_000;

export interface ExitInput {
  reason: ListenExit;
  positionMs: number;
  durationMs: number;
  /** Son "önceki" basışından bu yana geçen süre; hiç basılmadıysa null. */
  sincePrevMs: number | null;
  /** Parçayı öneri motoru mu seçti? */
  isRec: boolean;
}

export interface ExitVerdict {
  /** Dinleme geçmişine yazılsın mı? */
  record: boolean;
  /** Oturum modunu etkilesin mi? */
  mood: boolean;
  /** Bu oturumda yeniden önerilmesin mi? */
  skipped: boolean;
}

/**
 * Tek yanlış tuş iki şarkıya birden haksız ceza yazıyordu; çalma hatası da
 * "sevmedim" sanılıyordu. Kural: hata ve kısa gezinme hiçbir şey anlatmaz.
 */
export function classifyExit(i: ExitInput): ExitVerdict {
  const none = { record: false, mood: false, skipped: false };
  // Hiç çalmadan bırakılan parça (yüklenmedi ya da hemen geçildi) yargı değildir.
  if (i.positionMs <= 0) return none;
  if (i.reason === "error") {
    return { ...none, record: i.durationMs > 0 && i.positionMs >= i.durationMs * 0.5 };
  }
  const correcting =
    i.reason === "next" && i.sincePrevMs !== null && i.sincePrevMs < CORRECTION_MS;
  const navigating = i.reason === "prev" || i.reason === "jump" || correcting;
  if (navigating && i.positionMs < NAV_NOISE_MS) return none;
  return {
    record: true,
    mood: i.isRec && i.durationMs > 0,
    skipped:
      i.isRec &&
      i.reason === "next" &&
      !navigating &&
      i.positionMs < Math.min(20_000, i.durationMs * 0.3),
  };
}

/**
 * `play_history.context`: filtrenin seçtiği ya da yalıtılmış liste → 'filter', sanal
 * liste → 'list'. Filtreli Keşfet'te elle açılan şarkıyı filtre değil sen seçtin.
 */
export function listenContext(i: {
  filteredDiscovery: boolean;
  isolatedList: boolean;
  virtualList: boolean;
  isRec: boolean;
}): "filter" | "list" | null {
  if ((i.filteredDiscovery && i.isRec) || i.isolatedList) return "filter";
  return i.virtualList && !i.isRec ? "list" : null;
}
