import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { isBlocked, loadBlockedArtists } from "./blocked";
import { getDb } from "./db";
import { filterQueries } from "./filters";
import {
  isLikelySong,
  LIST_DISLIKED_SCORE,
  listArtistScore,
  listArtistWeight,
  listFit,
  shuffledBy,
  songCore,
  takeInTurns,
  tasteArtist,
  weightedOrder,
} from "./learning";
import {
  buildPlaylistTaste,
  getPlaylistStyle,
  hasStyle,
  isRealPlaylist,
  type PlaylistStyle,
} from "./playlistProfile";
import { loadRecBlocks } from "./recBlocks";
import {
  dislikedCores,
  getRecommendations,
  recentlyRecommended,
  recordRecommended,
  SourcesUnreachable,
  type Recommendation,
  type RecommendOpts,
} from "./recommender";
import { newSeed } from "./shuffle";
import { dropKnownMisfits } from "./styleGate";
import { noteGenrePool } from "./tags";

/**
 * ⭐ LİSTEYE ÖZEL ÖNERİ — mobildeki `playlistRadio.ts`'in masaüstü karşılığı.
 * Kullanıcı: "spor listemi önerili başlatınca o listedeki gibi şarkılar önersin,
 * zevk profilimden ayrı."
 *
 * Genel motor tohumları HEP genel zevkten seçer; burada tohumlar yalnız listeden,
 * tarzı atanmışsa o tarzın küratörlü havuzundan gelir. Genel zevk karışmaz.
 *
 * ⚠️ "FİLTRE BİR SÜRE SONRA UNUTULMASIN" ÜÇ YERDEN SAĞLANIR:
 *  1. Tarzlı liste genel öneriye HİÇ düşmez.
 *  2. Havuz tekrar engeliyle tükenirse engel gevşetilir (tarz dışına değil, tarzın
 *     içinde tekrar) — Keşfet'te kuyruğu kişisel radyoya bırakan hatanın dersi.
 *  3. Radyo zamanla kayar → havuzun kendisi de iki kaynak olarak döner, ayrıca
 *     listede sonuna kadar dinlenen sanatçılar yeni tohum olur (profil güçlenir).
 *  4. Tarza uymayan şarkı sesinden yakalanır (lib/styleGate.ts): bilinenler burada,
 *     yeni inenler çalmadan önce oynatıcıda elenir.
 */
const SEEDS = 4;
const PER_RADIO = 40;
const PER_ARTIST = 2;
const STYLE_POOL_SEEDS = 3;
const STYLE_MINE_SEEDS = 2;
const STYLE_LEARNED_SEEDS = 1;
const MAX_STYLE_QUERIES = 3;
const RADIO_WAVE = 3;
const WEIGHT_FLOOR = 0.05;

/** Bu oturumda tohum olmuş parçalar — sıradaki besleme FARKLI tohumlarla gelsin. */
const usedSeeds = new Map<string, Set<string>>();

interface Seed {
  sourceId: string;
  artist: string;
}

interface ListRow {
  id: string;
  source_id: string;
  title: string;
  artist: string;
  weight: number;
}

/**
 * Liste çalarken öneri: sonuç çıkmazsa (ağ, çok küçük liste) tarzsız listede
 * genel motora düşülür ki kuyruk boşalıp müzik durmasın. Tarzlı listede DÜŞÜLMEZ.
 */
export async function recommendFor(
  opts: RecommendOpts
): Promise<Recommendation[]> {
  if (!isRealPlaylist(opts.playlistId)) return getRecommendations(opts);
  const styled = hasStyle(getPlaylistStyle(opts.playlistId));
  try {
    const recs = await playlistRecommendations(opts);
    if (recs.length > 0) {
      if (opts.record !== false) await recordRecommended(recs, opts.playlistId);
      return recs;
    }
  } catch (e) {
    console.error("[resonance] liste radyosu başarısız:", e);
    if (styled && e instanceof SourcesUnreachable) throw e;
  }
  return styled ? [] : getRecommendations(opts);
}

interface Failures {
  tried: number;
  failed: number;
}

/** Listenin tarz havuzu: serbest tarzlar + filtre sorguları. */
async function stylePool(style: PlaylistStyle, failures: Failures): Promise<Track[]> {
  const queries = [
    ...style.styles
      .map((s) => ({ query: s.trim(), ids: [] as string[] }))
      .filter((q) => q.query),
    ...filterQueries(style.filters, true),
  ].slice(0, MAX_STYLE_QUERIES);
  const waves = await Promise.all(
    queries.map(async ({ query, ids }) => {
      failures.tried += 1;
      try {
        const pool = await invoke<Track[]>("music_genre_pool", { query, limit: 60 });
        void noteGenrePool(ids, pool);
        return pool;
      } catch (e) {
        failures.failed += 1;
        console.error("[resonance] tarz havuzu alınamadı:", query, e);
        return [] as Track[];
      }
    })
  );
  const seen = new Set<string>();
  return waves.flat().filter((t) => {
    if (!t.sourceId || seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
}

async function fetchRadios(seeds: Seed[], failures: Failures): Promise<Track[][]> {
  const radios: Track[][] = [];
  // Aynı anda en fazla 3 yt-dlp (throttle sınırı eşzamanlılıkta).
  failures.tried += seeds.length;
  for (let i = 0; i < seeds.length; i += RADIO_WAVE) {
    const wave = await Promise.all(
      seeds.slice(i, i + RADIO_WAVE).map((s) =>
        invoke<Track[]>("music_radio", {
          videoId: s.sourceId,
          limit: PER_RADIO,
        }).catch((e) => {
          failures.failed += 1;
          console.error("[resonance] liste radyosu açılamadı:", s.artist, e);
          return [] as Track[];
        })
      )
    );
    radios.push(...wave);
  }
  return radios;
}

/** Yalnız listenin kendi kaynakları; genel motora düşmez, kayıt yazmaz. */
export async function playlistRecommendations(
  opts: RecommendOpts
): Promise<Recommendation[]> {
  const playlistId = opts.playlistId;
  const excludeCores = opts.excludeCores ?? new Set<string>();
  const db = await getDb();
  const seed = newSeed();
  const now = Date.now();
  const failures: Failures = { tried: 0, failed: 0 };
  const style = getPlaylistStyle(playlistId);
  const styled = hasStyle(style);
  const [taste, nameRows, rows, blocks] = await Promise.all([
    buildPlaylistTaste(playlistId),
    db.select<{ name: string }[]>(`SELECT name FROM playlists WHERE id = $1`, [
      playlistId,
    ]),
    // ⚠️ Oy ağırlığı PARÇAYA aittir, liste süzgeci yok (CLAUDE.md #13b).
    db.select<ListRow[]>(
      `SELECT t.id, t.source_id, t.title, t.artist,
              1 + MAX(0, COALESCE((SELECT SUM(v.value) FROM votes v
                                   WHERE v.track_id = t.id AND v.deleted = 0), 0)) AS weight
       FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
       WHERE pt.playlist_id = $1 AND pt.deleted = 0
         AND t.source = 'youtube' AND t.title <> ''`,
      [playlistId]
    ),
    loadRecBlocks(now),
    loadBlockedArtists(),
  ] as const);
  if (rows.length === 0 && !styled) return [];
  const listName = nameRows[0]?.name ?? "";

  const inList = new Set(rows.map((r) => r.id));
  const listArtists = new Set(rows.map((r) => tasteArtist(r.title, r.artist)));
  type Song = { title: string; artist: string };
  const disliked = (t: Song) => listArtistScore(taste, t) <= LIST_DISLIKED_SCORE;

  const seeds: Seed[] = [];
  const seedArtists = new Set<string>();
  const pushSeed = (sourceId: string, t: Song): boolean => {
    const a = tasteArtist(t.title, t.artist);
    if (!sourceId || seedArtists.has(a) || isBlocked(t.artist) || disliked(t)) return false;
    seedArtists.add(a);
    seeds.push({ sourceId, artist: t.artist });
    return true;
  };
  const drawRows = (from: ListRow[], tag: string, weight: (x: ListRow) => number) =>
    weightedOrder(from, `${seed}|${tag}`, (x) => x.id, weight, WEIGHT_FLOOR);
  const ownWeight = (x: ListRow) => x.weight * listArtistWeight(taste, x);

  const asked = opts.seedTrack;
  if (asked) pushSeed(asked.sourceId, { title: "", artist: asked.artist });

  let pool: Track[] = [];
  if (styled) {
    pool = (await stylePool(style, failures)).filter((t) => isLikelySong(t));
    pool = await dropKnownMisfits(playlistId, pool);
    const poolArtists = new Set(pool.map((t) => tasteArtist(t.title, t.artist)));
    for (const t of shuffledBy(pool, `${seed}|pool`, (x) => x.id)) {
      if (seeds.length >= STYLE_POOL_SEEDS + (asked ? 1 : 0)) break;
      pushSeed(t.sourceId, t);
    }
    let mine = 0;
    const inPool = rows.filter((r) => poolArtists.has(tasteArtist(r.title, r.artist)));
    for (const r of drawRows(inPool, "mine", ownWeight)) {
      if (mine >= STYLE_MINE_SEEDS) break;
      if (pushSeed(r.source_id, r)) mine++;
    }
    // Havuzla kesişmese bile bu listede en çok tutan sanatçı: tarz ad veriyor,
    // profil tadını veriyor.
    let learned = 0;
    const loved = rows.filter((r) => listArtistScore(taste, r) > 1);
    for (const r of drawRows(loved, "learned", (x) => listArtistWeight(taste, x))) {
      if (learned >= STYLE_LEARNED_SEEDS) break;
      if (pushSeed(r.source_id, r)) learned++;
    }
  } else {
    let used = usedSeeds.get(playlistId);
    if (!used || used.size >= rows.length) {
      used = new Set();
      usedSeeds.set(playlistId, used);
    }
    const usedNow = used;
    for (const r of drawRows(rows.filter((x) => !usedNow.has(x.source_id)), "seed", ownWeight)) {
      if (seeds.length >= SEEDS) break;
      if (pushSeed(r.source_id, r)) usedNow.add(r.source_id);
    }
  }
  if (seeds.length === 0 && pool.length === 0) {
    if (failures.tried > 0 && failures.failed === failures.tried) throw new SourcesUnreachable();
    return [];
  }

  const recent = await recentlyRecommended(now, true);
  const radios = await Promise.all(
    (await fetchRadios(seeds, failures)).map((tracks) => dropKnownMisfits(playlistId, tracks))
  );
  if (failures.failed === failures.tried) throw new SourcesUnreachable();
  const byFit = (tracks: Track[], tag: string) =>
    weightedOrder(tracks, `${seed}|${tag}`, (x) => x.id, (x) => listFit(taste, x), WEIGHT_FLOOR);
  // Havuz İKİ kaynak: radyolar kaysa bile her turda tarz garanti.
  const mixed = byFit(pool, "mix");
  const half = Math.ceil(mixed.length / 2);
  const streams: { seed: string; tracks: Track[] }[] = [
    { seed: listName, tracks: mixed.slice(0, half) },
    { seed: listName, tracks: mixed.slice(half) },
    ...radios.map((tracks, i) => ({
      seed: seeds[i]?.artist ?? listName,
      tracks: byFit(tracks, seeds[i]?.sourceId ?? String(i)),
    })),
  ].filter((s) => s.tracks.length > 0);

  // Kesin dışlama: listede var, beğenilmedi, ertelendi, "bu listede önerme".
  const takenCores = new Set<string>([
    ...rows.map((r) => songCore(r.title, r.artist)),
    ...excludeCores,
    ...(await dislikedCores()),
    ...blocks.snoozed.keys(),
    ...(blocks.byList.get(playlistId) ?? []),
  ]);
  const perArtist = new Map<string, number>();
  const accept = (r: Track, allowRecent: boolean): boolean => {
    const core = songCore(r.title, r.artist);
    const a = tasteArtist(r.title, r.artist);
    if (
      inList.has(r.id) ||
      opts.excludeIds.has(r.id) ||
      taste.skippedTracks.has(r.id) ||
      (!allowRecent && recent.has(r.id)) ||
      takenCores.has(core) ||
      isBlocked(r.artist) ||
      disliked(r) ||
      (perArtist.get(a) ?? 0) >= PER_ARTIST ||
      !isLikelySong(r)
    ) {
      return false;
    }
    takenCores.add(core);
    perArtist.set(a, (perArtist.get(a) ?? 0) + 1);
    return true;
  };

  const out: Recommendation[] = [];
  for (const allowRecent of styled ? [false, true] : [false]) {
    const picks = takeInTurns(
      streams.map((s) => s.tracks),
      opts.limit - out.length,
      (r) => accept(r, allowRecent)
    );
    for (const { item: r, stream } of picks) {
      out.push({
        ...r,
        recSource: "youtube",
        seedArtist: streams[stream].seed,
        reason: listArtists.has(tasteArtist(r.title, r.artist))
          ? { key: "rec.fromPlaylist", seed: listName }
          : { key: "rec.newDiscovery", seed: listName, artist: r.artist },
      });
    }
  }
  return out;
}
