import { invoke } from "@tauri-apps/api/core";
import { getDb, isTauri } from "./db";
import { notifyLocalChange } from "./sync/engine";
import { FEATURES_VERSION, type TrackFeatures } from "./tasteCore";

/**
 * Şarkıların ölçülmüş ses özellikleri (`track_features`). Masaüstü önbellekteki
 * dosyadan ölçer (~0,2 sn); tablo SENKRONLANIR, telefon yalnız okur.
 */
interface FeatureRow {
  track_id: string;
  rms: number;
  bright: number;
  low_flux: number;
  pulse: number;
}

const CHUNK = 400; // SQLite değişken sınırının altında

export async function loadFeatures(ids: string[]): Promise<Map<string, TrackFeatures>> {
  const out = new Map<string, TrackFeatures>();
  if (!isTauri() || ids.length === 0) return out;
  try {
    const db = await getDb();
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const rows = await db.select<FeatureRow[]>(
        `SELECT track_id, rms, bright, low_flux, pulse FROM track_features
          WHERE version = $1 AND track_id IN (${part.map((_, k) => `$${k + 2}`).join(", ")})`,
        [FEATURES_VERSION, ...part]
      );
      for (const r of rows) {
        out.set(r.track_id, {
          rms: r.rms,
          bright: r.bright,
          lowFlux: r.low_flux,
          pulse: r.pulse,
        });
      }
    }
  } catch (e) {
    console.error("[resonance] şarkı özellikleri okunamadı:", e);
  }
  return out;
}

/** Kayıtlı özellik; yoksa önbellekteki dosyadan ölçer. Dosya yoksa null. */
export async function featuresOf(
  trackId: string,
  sourceId: string
): Promise<TrackFeatures | null> {
  const known = (await loadFeatures([trackId])).get(trackId);
  if (known) return known;
  try {
    const f = await invoke<TrackFeatures | null>("measure_features", { sourceId });
    if (!f) return null;
    const db = await getDb();
    await db.execute(
      `INSERT INTO track_features (track_id, rms, bright, low_flux, pulse, version, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT(track_id) DO UPDATE SET
         rms = excluded.rms, bright = excluded.bright, low_flux = excluded.low_flux,
         pulse = excluded.pulse, version = excluded.version, updated_at = excluded.updated_at`,
      [trackId, f.rms, f.bright, f.lowFlux, f.pulse, FEATURES_VERSION, Date.now()]
    );
    notifyLocalChange(60_000); // acele değil: bir sonraki gönderimle gitsin
    return f;
  } catch (e) {
    console.warn("[resonance] şarkı ölçülemedi:", e);
    return null;
  }
}
