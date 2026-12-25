import { SKIP_MS, SKIP_RATIO, listenRatio } from "./tasteParams";

/**
 * ⭐ ZEVK ÇEKİRDEĞİ — saf hesap (veritabanı, ağ, Tauri yok); mobil aynen alır.
 *
 *  1. Bir dinleme GENEL ZEVKE ne kadar sayılır? (`playWeight`)
 *  2. Sanatçı önerilince tutar mı? (`artistRank`)
 *  3. Şarkı ne kadar hareketli, listenin tarzına uyuyor mu? (`energyOf`, `energyBounds`)
 *
 * Katsayılar kullanıcı geçmişinden ölçüldü: `scripts/taste/`.
 */

// ── 1) Hangi dinleme sayılır ───────────────────────────────────────────────

/** Filtreli Keşfet: şarkıyı sen değil filtre seçti. */
export const FILTERED_DISCOVERY_WEIGHT = 0.2;
/** Tarzlı listede tamamlanan / geçilen öneri. Sakin listede phonk geçmek
 *  "phonk sevmiyorum" demek değildir → atlama genel zevke hiç işlemez. */
export const STYLED_REC_LIKED_WEIGHT = 0.5;
export const STYLED_REC_SKIPPED_WEIGHT = 0;

export interface PlayRow {
  track_id: string;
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

/** `PlayRow` sorgusu. Sonuna `AND …` / `ORDER BY …` eklenebilir. */
export const PLAY_ROWS_SQL = `
  SELECT h.track_id, t.artist, h.ms_played, t.duration_ms, h.played_at, h.hour, h.dow,
         h.context, h.playlist_id, h.is_rec, p.style_json,
         CASE WHEN h.is_rec IS NULL THEN EXISTS (
           SELECT 1 FROM recommendation_history r
            WHERE r.track_id = h.track_id AND r.recommended_at <= h.played_at
              AND r.recommended_at > h.played_at - 172800000) END AS was_rec,
         CASE WHEN h.is_rec IS NULL THEN EXISTS (
           SELECT 1 FROM playlist_tracks m
            WHERE m.track_id = h.track_id AND m.deleted = 0) END AS in_list
    FROM play_history h
    JOIN tracks t ON t.id = h.track_id
    LEFT JOIN playlists p ON p.id = h.playlist_id
   WHERE t.artist <> ''`;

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

// ── 2) Sanatçı sıralaması ──────────────────────────────────────────────────

export interface ArtistEvidence {
  /** Genel zevke sayılan dinlemeler (45 gün yarı ömür × ağırlık). */
  plays: number;
  completes: number;
  /** Son 3 günde kaç kez çalındı (bıkkınlık). */
  recent: number;
}

export const EVIDENCE_HALF_LIFE_DAYS = 45;

const logit = (p: number) => Math.log(p / (1 - p));

/**
 * "Bu sanatçı önerilince sonuna kadar dinlenir mi?" — log-olasılık.
 *
 * ÖLÇÜLDÜ (`scripts/taste/replay.py`, 4989 öneri, son %30'u sınama): oturum içi
 * ayırt etme 0.624 → 0.676, eşli fark +0.052 [+0.002, +0.098]. Kazanç küçük ve
 * sınırda; oturum modu ve enerji ekleri fark getirmediği için EKLENMEDİ.
 *
 * @param baseRate kullanıcının genel tamamlama oranı (az veride önsel)
 */
export function artistRank(
  e: ArtistEvidence | undefined,
  affinity: number,
  acceptance: number,
  baseRate: number
): number {
  const g = Math.min(0.98, Math.max(0.02, baseRate));
  const plays = e?.plays ?? 0;
  const rate = ((e?.completes ?? 0) + 4 * g) / (plays + 4);
  return (
    0.505 * logit(rate) +
    0.26 * Math.tanh(affinity) -
    0.157 * Math.log1p(e?.recent ?? 0) +
    (plays === 0 ? 0.348 : 0) +
    1.275 * Math.log(Math.max(0.1, acceptance))
  );
}

// ── 3) Enerji ve tarz denetimi ─────────────────────────────────────────────

/** Rust `features.rs` çıktısı (60 sn'lik kesit). */
export interface TrackFeatures {
  /** Ortalama seviye (dB). */
  rms: number;
  /** Parlaklık: farkın RMS'i / RMS. */
  bright: number;
  /** Bas bandında ortalama yükseliş (dB/kare). */
  lowFlux: number;
  /** Vuruş belirginliği: 60–200 BPM arasındaki en güçlü özilinti. */
  pulse: number;
}

/** Ölçüm tanımı değişirse artır: eski satırlar yeniden ölçülür. */
export const FEATURES_VERSION = 1;

// [ortalama, sapma, katsayı] — kullanıcının sakin (47) ve hareketli (14)
// listelerinden. 44 kör etiketli başka şarkıda AUC 0.99; belirsiz şarkılar o
// kümede yok, gerçek başarı daha düşük olabilir.
const ENERGY_MODEL: Record<keyof TrackFeatures, [number, number, number]> = {
  rms: [-15.2105, 6.2266, 2.2761],
  bright: [0.2938, 0.1077, 1.0388],
  lowFlux: [0.8805, 0.3077, 0.3208],
  pulse: [0.2177, 0.1452, 0.3356],
};
const ENERGY_BIAS = -1.9469;

/** 0 (sakin) … 1 (hareketli). */
export function energyOf(f: TrackFeatures): number {
  let z = ENERGY_BIAS;
  for (const k of Object.keys(ENERGY_MODEL) as (keyof TrackFeatures)[]) {
    const [mean, sd, w] = ENERGY_MODEL[k];
    z += (w * (f[k] - mean)) / sd;
  }
  return 1 / (1 + Math.exp(-z));
}

export interface EnergyBounds {
  min: number;
  max: number;
}

const MIN_MEMBERS = 8;
/** Üye sayısı yetmezse sınır (sakin filtre / hareketli filtre). */
const DEFAULT_CALM_MAX = 0.4;
const DEFAULT_LIVELY_MIN = 0.4;

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Listenin kabul ettiği enerji aralığı; belirgin bir yönü yoksa null (denetim
 * yapılmaz). Yönü önce SEÇİLEN tarz, yoksa listedeki şarkılar söyler; sınırın
 * yerini listenin kendi şarkıları belirler.
 */
export function energyBounds(
  direction: "calm" | "lively" | null,
  memberEnergies: number[]
): EnergyBounds | null {
  const m = [...memberEnergies].sort((a, b) => a - b);
  const enough = m.length >= MIN_MEMBERS;
  const median = enough ? percentile(m, 0.5) : 0.5;
  const dir = direction ?? (median < 0.35 ? "calm" : median > 0.65 ? "lively" : null);
  if (!dir) return null;
  if (dir === "calm") {
    const max = enough ? clamp(percentile(m, 0.9), 0.3, 0.6) : DEFAULT_CALM_MAX;
    return { min: 0, max };
  }
  const min = enough ? clamp(percentile(m, 0.1), 0.3, 0.5) : DEFAULT_LIVELY_MIN;
  return { min, max: 1 };
}

export function fitsEnergy(energy: number, b: EnergyBounds): boolean {
  return energy >= b.min && energy <= b.max;
}
