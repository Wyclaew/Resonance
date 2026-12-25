import type { Track } from "../types";
import { getDb, isTauri } from "./db";
import { featuresOf, loadFeatures } from "./features";
import { energyDirection } from "./filters";
import { getPlaylistStyle, hasStyle, isRealPlaylist } from "./playlistProfile";
import {
  energyBounds,
  energyOf,
  fitsEnergy,
  type EnergyBounds,
} from "./tasteCore";

/**
 * ⭐ TARZ DENETİMİ: tarzlı listeye gelen öneri, çalmadan önce SESİNDEN ölçülür;
 * listenin enerji aralığına uymuyorsa çalınmaz. Havuz ve radyo yalnız ada
 * bakıyor: "chill hits" Nirvana, sakin listenin radyosu phonk getirebiliyordu.
 */
const BOUNDS_TTL_MS = 10 * 60_000;
/** Bir turda en çok bu kadar üye ölçülür (şarkı başına ~0,2 sn). */
const MEASURE_MEMBERS = 40;
/** Art arda bu kadar öneri elenirse denetim bir süre susar: müzik durmasın. */
const MAX_REJECTS = 8;
const PAUSE_MS = 10 * 60_000;

const boundsCache = new Map<
  string,
  { at: number; style: string; bounds: Promise<EnergyBounds | null> }
>();
const rejects = new Map<string, { n: number; pausedUntil: number }>();
const measuring = new Set<string>();

async function computeBounds(playlistId: string): Promise<EnergyBounds | null> {
  const db = await getDb();
  const members = await db.select<{ id: string; source_id: string }[]>(
    `SELECT t.id, t.source_id FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = $1 AND pt.deleted = 0 AND t.source = 'youtube'
      ORDER BY pt.added_at DESC`,
    [playlistId]
  );
  const known = await loadFeatures(members.map((m) => m.id));
  const missing = members.filter((m) => !known.has(m.id)).slice(0, MEASURE_MEMBERS);
  if (missing.length > 0) void measureMembers(playlistId, missing);
  return energyBounds(
    energyDirection(getPlaylistStyle(playlistId).filters),
    [...known.values()].map(energyOf)
  );
}

/** Ölçülmemiş üyeleri arka planda, tek tek ölçer; sonra sınır yeniden kurulur. */
async function measureMembers(
  playlistId: string,
  members: { id: string; source_id: string }[]
): Promise<void> {
  if (measuring.has(playlistId)) return;
  measuring.add(playlistId);
  let added = 0;
  try {
    for (const m of members) if (await featuresOf(m.id, m.source_id)) added++;
  } finally {
    measuring.delete(playlistId);
  }
  if (added > 0) boundsCache.delete(playlistId);
}

/** Listenin aralığı; tarzsız liste, yönsüz tarz ya da hata → null (denetim yok). */
export function styleBounds(playlistId: string | null | undefined): Promise<EnergyBounds | null> {
  if (!isTauri() || !isRealPlaylist(playlistId) || !hasStyle(getPlaylistStyle(playlistId))) {
    return Promise.resolve(null);
  }
  // Tarz değişince aralık da değişsin diye seçim anahtara girer.
  const style = getPlaylistStyle(playlistId).filters.join();
  const hit = boundsCache.get(playlistId);
  if (hit && hit.style === style && Date.now() - hit.at < BOUNDS_TTL_MS) return hit.bounds;
  const bounds = computeBounds(playlistId).catch((e) => {
    console.error("[resonance] liste aralığı hesaplanamadı:", e);
    return null;
  });
  boundsCache.set(playlistId, { at: Date.now(), style, bounds });
  return bounds;
}

/** İnmiş öneri bu listede çalınabilir mi? Ölçülemiyorsa evet. */
export async function passesStyle(
  playlistId: string | null | undefined,
  track: Pick<Track, "id" | "sourceId">
): Promise<boolean> {
  const bounds = await styleBounds(playlistId);
  if (!bounds || !playlistId) return true;
  const state = rejects.get(playlistId) ?? { n: 0, pausedUntil: 0 };
  if (Date.now() < state.pausedUntil) return true;
  const f = await featuresOf(track.id, track.sourceId);
  if (!f) return true;
  if (fitsEnergy(energyOf(f), bounds)) {
    rejects.set(playlistId, { n: 0, pausedUntil: 0 });
    return true;
  }
  const n = state.n + 1;
  rejects.set(
    playlistId,
    n >= MAX_REJECTS ? { n: 0, pausedUntil: Date.now() + PAUSE_MS } : { n, pausedUntil: 0 }
  );
  return false;
}

/** Daha önce ölçülmüş ve uymadığı bilinen adayları baştan eler. */
export async function dropKnownMisfits(playlistId: string, tracks: Track[]): Promise<Track[]> {
  const bounds = await styleBounds(playlistId);
  if (!bounds) return tracks;
  const known = await loadFeatures(tracks.map((t) => t.id));
  return tracks.filter((t) => {
    const f = known.get(t.id);
    return !f || fitsEnergy(energyOf(f), bounds);
  });
}
