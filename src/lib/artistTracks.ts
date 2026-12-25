import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { isTauri } from "./db";
import { isLikelySong, songCore } from "./recommender";
import { artistKey } from "./tasteParams";
import { useSettingsStore } from "../store/useSettingsStore";

// Sanatçı sayfasının "Diğer şarkıları" bölümü: yerelde olmayan parçalar.

const SEARCH_LIMIT = 30;
const RADIO_LIMIT = 50;
/** Arama bundan az verirse sanatçının radyosu da taranır. */
const ENOUGH = 8;
const MAX_TRACKS = 20;

const cache = new Map<string, Track[]>();

/** "A, B & C ft. D" → tek tek adlar. */
const NAME_SPLIT = /\s*(?:,|&|\+|\/|\bx\b|\bfeat\.?|\bft\.?|\bve\b|\band\b)\s*/i;

/**
 * Parça bu sanatçının mı? `artist` alanı YouTube KANALIDIR, sanatçı çoğu zaman
 * başlıktadır ("Sanatçı - Şarkı"). Yalnız tam ad eşleşir: "Queen" ararken
 * "Queen Tribute Band" ya da "Dancing Queen" elenir.
 */
export function belongsToArtist(track: Track, artist: string): boolean {
  const wanted = artistKey(artist);
  if (!wanted) return false;
  if (artistKey(track.artist) === wanted) return true;
  const lead = track.title.split(/\s[-–—]\s/);
  const credits = lead.length > 1 ? [track.artist, lead[0]] : [track.artist];
  return credits.some(
    (c) => artistKey(c) === wanted || c.split(NAME_SPLIT).some((n) => artistKey(n) === wanted)
  );
}

/** Sanatçıya ait, yerelde olmayan, tekrarsız parçalar. */
export function pickArtistTracks(found: Track[], artist: string, known: Track[]): Track[] {
  const ids = new Set(known.map((t) => t.id));
  const cores = new Set(known.map((t) => songCore(t.title, t.artist)).filter(Boolean));
  const out: Track[] = [];
  for (const t of found) {
    if (out.length >= MAX_TRACKS) break;
    if (ids.has(t.id) || !isLikelySong(t) || !belongsToArtist(t, artist)) continue;
    const core = songCore(t.title, t.artist);
    if (core && cores.has(core)) continue;
    ids.add(t.id);
    if (core) cores.add(core);
    out.push(t);
  }
  return out;
}

/** Ağ yoksa ya da sonuç çıkmazsa boş döner; çağıran bölümü göstermez. */
export async function moreFromArtist(artist: string, known: Track[]): Promise<Track[]> {
  const key = artistKey(artist);
  if (!isTauri() || !key) return [];
  const found =
    cache.get(key) ??
    (await invoke<Track[]>("search_youtube", {
      query: artist,
      limit: SEARCH_LIMIT,
      cookiesBrowser: useSettingsStore.getState().cookiesBrowser,
    }).catch(() => []));
  let picked = pickArtistTracks(found, artist, known);
  let all = found;
  const seed = known.find((t) => t.source === "youtube") ?? picked[0];
  if (!cache.has(key) && picked.length < ENOUGH && seed) {
    const radio = await invoke<Track[]>("music_radio", {
      videoId: seed.sourceId,
      limit: RADIO_LIMIT,
    }).catch(() => []);
    all = [...found, ...radio];
    picked = pickArtistTracks(all, artist, known);
  }
  // Boş sonuç saklanmaz: ağ dönünce yeniden denensin.
  if (all.length > 0) cache.set(key, all);
  return picked;
}
