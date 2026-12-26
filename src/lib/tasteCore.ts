/**
 * Zevk çekirdeğinin SQL'i ve şarkı enerjisi. Öğrenme kuralları
 * `src/lib/learning/` altında (docs/LEARNING.md); mobil ikisini de aynen alır.
 */
export {
  EVIDENCE_HALF_LIFE_DAYS,
  isStyledIsolated,
  listenSignal,
  parseStyle,
  playWeight,
  type ArtistEvidence,
  type LooseStyle,
  type PlayRow,
} from "./learning";

/** `PlayRow` sorgusu. Sonuna `AND …` / `ORDER BY …` eklenebilir. */
export const PLAY_ROWS_SQL = `
  SELECT h.track_id, t.title, t.artist, h.ms_played, t.duration_ms, h.played_at, h.hour, h.dow,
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

// ── Enerji ve tarz denetimi ─────────────────────────────────────────────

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
