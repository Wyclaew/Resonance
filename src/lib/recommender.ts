import { invoke } from "@tauri-apps/api/core";
import type { Track, RecReason } from "../types";
import { getDb, isTauri } from "./db";
import { useSettingsStore } from "../store/useSettingsStore";
import { t, dayNameOf, type Lang } from "./i18n";
import { getDeviceId, newUid } from "./device";
import { notifyLocalChange } from "./sync/engine";
import { isProbeCandidate, loadMood, moodMultiplier } from "./mood";
import { filterQueries, type FilterQuery } from "./filters";
import { isBlocked, loadBlockedArtists } from "./blocked";
import { loadArtistPrefs, prefWeight } from "./prefs";
import { artistGraph, loadGraph, neighborSeeds, noteRadioResults } from "./graph";
import { noteGenrePool } from "./tags";
import { loadRecBlocks } from "./recBlocks";
import { newSeed, shuffleArray } from "./shuffle";
import { currentTasteEpoch } from "./tasteParams";
import { PLAY_ROWS_SQL } from "./tasteCore";
import {
  artistKey,
  blockedByHistory,
  buildGeneralSignals,
  buildRanker,
  DAY_MS,
  effectiveArtist,
  EVIDENCE_HALF_LIFE_DAYS,
  FAVORITE_SHARE,
  favoriteWeight,
  HEARD_BLOCK_DAYS,
  isLikelySong,
  isStyledIsolated,
  normKey,
  shuffledBy,
  songCore,
  takeInTurns,
  tasteArtist,
  weightedOrder,
  type GeneralSignals,
  type PlayRow,
  type RecommendedRow,
  type VoteRow,
} from "./learning";

export { isLikelySong, shuffleArray, songCore };

/**
 * RESONANCE ÖNERİ MOTORU: veri toplar ve radyoları açar. Neyin öğrenildiği ve
 * nasıl sıralandığı ortak çekirdektedir (`src/lib/learning/`, docs/LEARNING.md).
 */

/** Hiçbir kaynağa ulaşılamadı: "sonuç yok"tan ayrı, arayüz bağlantıyı söyler. */
export class SourcesUnreachable extends Error {
  constructor() {
    super("öneri kaynaklarına ulaşılamadı");
    this.name = "SourcesUnreachable";
  }
}

export interface Recommendation extends Track {
  recSource: "youtube" | "library";
  // reason ARTIK STRING DEĞİL — {anahtar, parametreler}. Neden: string üretim
  // anındaki dile göre sabitlenirdi; dil sonradan değişince (veya prewarm settings
  // yüklenmeden çalışınca) yanlış dilde kalırdı. Yapısal saklayıp GÖSTERİRKEN
  // çeviriyoruz → dil değişimine ve kalıcı kuyruğa dayanıklı. `dow` sayı olarak
  // saklanır; gün ADI render anında dayNameOf ile üretilir.
  reason: RecReason;
  // Bu öneriyi hangi sanatçının radyosu getirdi ("reroll"da o tarzı dışlamak için).
  seedArtist?: string;
  /** "Modun değişti mi?" denemesi — bilerek mod dışından seçilmiş parça. */
  isProbe?: boolean;
}

// RecReason'i O ANKİ dilde metne çevir (göstericiler bunu çağırır).
// dow → gün ADI render anında üretilir, böylece dil değişince metin de değişir.
export function reasonText(r: RecReason | undefined, lang?: Lang): string {
  if (!r) return "";
  const params: Record<string, string | number> = {};
  if (r.seed !== undefined) params.seed = r.seed;
  if (r.artist !== undefined) params.artist = r.artist;
  if (r.dow !== undefined) params.day = dayNameOf(lang ?? getLang(), r.dow);
  return t(r.key, params);
}

/**
 * Radyodan gelen önerinin gerekçesi. "X sevdiğin için" yalnız X'in puanı
 * gerçekten artıysa yazılır: tohum, filtreden ya da denemeden gelen ve hiç
 * dinlenmemiş biri de olabilir.
 */
export function radioReason(
  seed: string,
  artist: string,
  artistKnown: boolean,
  seedAffinity: number
): RecReason {
  if (!seed) return { key: "rec.starter" };
  return artistKnown && seedAffinity > 0
    ? { key: "rec.contextual", seed }
    : { key: "rec.newDiscovery", seed, artist };
}

function getLang(): Lang {
  return useSettingsStore.getState().language;
}

interface CandidateRow {
  id: string;
  source: string;
  source_id: string;
  title: string;
  artist: string;
  album: string | null;
  duration_ms: number;
  thumbnail: string | null;
}

function toTrack(r: CandidateRow): Track {
  return {
    id: r.id,
    source: r.source as Track["source"],
    sourceId: r.source_id,
    title: r.title,
    artist: r.artist,
    album: r.album ?? undefined,
    durationMs: r.duration_ms,
    thumbnail: r.thumbnail ?? undefined,
  };
}

export interface RecommendOpts {
  playlistId: string;
  excludeIds: Set<string>;
  // Zaten kuyrukta/önerilmiş şarkıların "şarkı adı çekirdekleri" (songCore).
  // ID dışlaması yetmez: aynı şarkının farklı sanatçı/versiyon kaydının ID'si
  // farklıdır → partiler arası tekrarı yalnızca bu engeller.
  excludeCores?: Set<string>;
  // "Reroll": bu sanatçıların radyosunu açma → gelen tarz değişsin (küçük harf).
  excludeSeedArtists?: Set<string>;
  limit: number;
  useYouTube: boolean;
  useLibrary: boolean;
  halfLifeDays: number;
  // false ise kalıcı geçmişe YAZILMAZ (prewarm için: öneriler kullanılmadan
  // "harcanmasın"). Kullanıldığında recordRecommended ile ayrıca kaydedilir.
  record?: boolean;
  /**
   * Keşfet filtreleri (ruh hali + tür anahtarları, `lib/filters.ts`).
   * Boş/undefined → filtre yok, saf öğrenme algoritması çalışır.
   */
  filters?: string[];
  /** Tarz kilidi: bu sanatçının tohum olma ağırlığı çok yükseltilir. */
  lockedSeedArtist?: string;
  /** "Böyle devam et": bu parçanın radyosu mutlaka açılır. */
  seedTrack?: { sourceId: string; artist: string };
}

// Önerilen parçaları kalıcı geçmişe yaz (45 gün tekrar önlenir).
export async function recordRecommended(
  recs: { id: string; seedArtist?: string }[],
  playlistId: string | null = null
): Promise<void> {
  if (!isTauri() || recs.length === 0) return;
  try {
    const db = await getDb();
    const now = Date.now();
    for (const r of recs) {
      await db.execute(
        `INSERT INTO recommendation_history
           (track_id, recommended_at, uid, device_id, playlist_id, seed_artist, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $2)`,
        [r.id, now, newUid(), getDeviceId(), playlistId, r.seedArtist || null]
      );
    }
    notifyLocalChange();
  } catch (e) {
    console.error("[resonance] öneri geçmişi yazılamadı:", e);
  }
}

// Dış arayüz: önerileri hesaplar VE (record!==false ise) kalıcı geçmişe yazar.
export async function getRecommendations(
  opts: RecommendOpts
): Promise<Recommendation[]> {
  const recs = await computeRecommendations(opts);
  if (recs.length > 0 && opts.record !== false) {
    await recordRecommended(recs);
  }
  return recs;
}

/** Genel zevk + ekranda gösterilecek sanatçı adları. */
export interface Signals extends GeneralSignals {
  /** Okunur sanatçı adı → yakınlık (Zevk Profili sayfası). */
  artistAffinity: Map<string, number>;
}

/**
 * Aynı saat, gün ve yarı ömür için 60 sn önbellekli; oy, dinleme ya da senkron
 * `bumpTasteEpoch` ile boşaltır. Zevk Profili sayfası da bunu okur: ekrandaki
 * model, öneriyi üreten modelin kendisidir.
 */
const SIGNALS_TTL_MS = 60_000;
let signalsCache: { key: string; at: number; value: Signals } | null = null;

export async function buildSignals(
  halfLifeDays: number,
  hour: number = new Date().getHours(),
  dow: number = new Date().getDay()
): Promise<Signals> {
  const key = `${halfLifeDays}|${hour}|${dow}|${currentTasteEpoch()}`;
  const now = Date.now();
  if (signalsCache && signalsCache.key === key && now - signalsCache.at < SIGNALS_TTL_MS) {
    return signalsCache.value;
  }
  const value = await readSignals(now, halfLifeDays, hour, dow);
  signalsCache = { key, at: now, value };
  return value;
}

async function readSignals(
  now: number,
  halfLifeDays: number,
  hour: number,
  dow: number
): Promise<Signals> {
  if (!isTauri()) {
    const none = buildGeneralSignals({ now, hour, dow, halfLifeDays, votes: [], members: [], plays: [] });
    return { ...none, artistAffinity: new Map() };
  }
  const db = await getDb();
  const [votes, members, plays] = await Promise.all([
    db.select<VoteRow[]>(
      `SELECT v.track_id, v.value, v.created_at, v.hour, v.dow, t.title, t.artist
       FROM votes v JOIN tracks t ON t.id = v.track_id
       WHERE v.deleted = 0 AND t.artist <> ''`
    ),
    db.select<{ title: string; artist: string; added_at: number; style_json: string | null }[]>(
      `SELECT t.title, t.artist, pt.added_at, p.style_json
       FROM playlist_tracks pt
       JOIN tracks t ON t.id = pt.track_id
       JOIN playlists p ON p.id = pt.playlist_id
       WHERE t.artist <> '' AND pt.deleted = 0 AND p.deleted = 0`
    ),
    // 8 yarı ömürden eski dinleme ağırlığın %0,4'ünden azını taşır.
    db.select<PlayRow[]>(`${PLAY_ROWS_SQL} AND h.played_at > $1`, [
      now - 8 * Math.max(halfLifeDays, EVIDENCE_HALF_LIFE_DAYS) * DAY_MS,
    ]),
  ]);
  const signals = buildGeneralSignals({
    now,
    hour,
    dow,
    halfLifeDays,
    votes,
    members: members.map((m) => ({ ...m, isolated: isStyledIsolated(m.style_json) })),
    plays,
  });

  // Ekranda sanatçının en sık geçen yazımı görünsün.
  const spellings = new Map<string, Map<string, number>>();
  for (const r of [...votes, ...members, ...plays]) {
    const id = tasteArtist(r.title, r.artist);
    const shown = id === artistKey(r.artist) ? r.artist.trim() : effectiveArtist(r);
    const m = spellings.get(id) ?? new Map<string, number>();
    m.set(shown, (m.get(shown) ?? 0) + 1);
    spellings.set(id, m);
  }
  const nameOf = (id: string) =>
    [...(spellings.get(id) ?? [])].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? id;
  return {
    ...signals,
    artistAffinity: new Map([...signals.affinity].map(([id, v]) => [nameOf(id), v])),
  };
}

/**
 * Bekleyen bir öneri ŞU AN ne kadar uygun? Öneri seçildikten ortalama 20 şarkı
 * sonra çalınıyor; o arada öğrenilen, yalnız yeni eklenenleri etkiliyordu.
 * Sinyaller az önceki öneri hesabından önbellektedir.
 */
export async function currentWeight(
  halfLifeDays: number
): Promise<(t: { title: string; artist: string }) => number> {
  const [signals] = await Promise.all([buildSignals(halfLifeDays), loadArtistPrefs(), loadGraph()]);
  const { weight } = buildRanker(signals, artistGraph());
  return (x) => weight(tasteArtist(x.title, x.artist)) * prefWeight(x.artist);
}

/** Bu kadar farklı tohum bulunamazsa parti başlangıç havuzuyla tamamlanır. */
const MIN_SEEDS = 3;
const SEED_POOL = 12;
const RADIO_WAVE = 3;
const RADIO_LIMIT = 50;

interface RadioSeed {
  sourceId: string;
  artist: string;
  probe?: boolean;
}

interface Source {
  seed: RadioSeed;
  tracks: Track[];
}

async function computeRecommendations(
  opts: RecommendOpts
): Promise<Recommendation[]> {
  if (!isTauri()) return [];
  const db = await getDb();
  const now = Date.now();
  const seed = newSeed();
  const d = new Date(now);
  const curDow = d.getDay();
  const filterIds = opts.filters ?? [];
  // ⭐ FİLTRELİ KEŞFET ZEVK PROFİLİNDEN AYRIDIR: kullanıcının kararı "filtre
  // kullandığımda zevk profilimden AYRI önersin". Favori dönmez, sıralamaya
  // zevk yalnız KARIŞIM ORANI kadar girer (0 = hiç).
  const filtered = filterIds.length > 0;
  const filterMix = filtered
    ? Math.min(1, Math.max(0, useSettingsStore.getState().discoverFilterMix ?? 0))
    : 0;

  const [signals, blocks, disliked, history, listRows] = await Promise.all([
    buildSignals(opts.halfLifeDays, d.getHours(), curDow),
    loadRecBlocks(now),
    dislikedCores(),
    recommendedRows(now),
    db.select<{ title: string; artist: string }[]>(
      `SELECT t.title, t.artist
       FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
       WHERE pt.playlist_id = $1 AND pt.deleted = 0`,
      [opts.playlistId]
    ),
    loadMood(),
    loadBlockedArtists(),
    loadArtistPrefs(),
    loadGraph(),
  ] as const);
  const rank = buildRanker(signals, artistGraph()).weight;

  // SERT dışlama: kuyrukta ya da bu oturumda var, açıkça beğenilmedi, ertelendi
  // ya da zaten bu listede.
  const taken = new Set<string>(opts.excludeIds);
  const takenCores = new Set<string>([
    ...(opts.excludeCores ?? []),
    ...disliked,
    ...blocks.snoozed.keys(),
    ...listRows.map((r) => songCore(r.title, r.artist)),
  ]);
  const listKeys = new Set(listRows.map((r) => normKey(r.title, r.artist)));
  // Yumuşak dışlama: yakında önerilmiş. Favoriler MUAFTIR ("sevdiklerim dönsün,
  // keşifler dönmesin").
  const recent = blockedByHistory(history, now, filtered);
  const usable = (r: Track) =>
    !taken.has(r.id) &&
    !takenCores.has(songCore(r.title, r.artist)) &&
    !listKeys.has(normKey(r.title, r.artist)) &&
    isLikelySong(r) &&
    !isBlocked(r.artist) &&
    !isBlocked(effectiveArtist(r));
  const recs: Recommendation[] = [];
  const add = (r: Recommendation) => {
    recs.push(r);
    taken.add(r.id);
    takenCores.add(songCore(r.title, r.artist));
  };

  // 1) FAVORİ DÖNÜŞÜ: "geçen hafta bu saatte sevdiğim şarkı yine gelsin".
  // Yalnız açıkça sevilmiş ve ŞU ANKİ gün/saate ait parçalar, partinin %15'i.
  if (opts.useLibrary && !filtered) {
    const last = new Map(history.map((h) => [h.track_id, h.recommended_at]));
    const weightOf = (id: string) =>
      favoriteWeight({
        karma: signals.trackKarma.get(id) ?? 0,
        context: signals.trackContext.get(id) ?? 0,
        lastRecommendedAt: last.get(id) ?? null,
        now,
      });
    const owned = await db.select<CandidateRow[]>(
      `SELECT DISTINCT t.id, t.source, t.source_id, t.title, t.artist, t.album,
              t.duration_ms, t.thumbnail
       FROM tracks t
       JOIN playlist_tracks pt ON pt.track_id = t.id AND pt.playlist_id <> $1
            AND pt.deleted = 0`,
      [opts.playlistId]
    );
    const favorites = weightedOrder(
      owned.map(toTrack).filter((x) => weightOf(x.id) > 0),
      `${seed}|favorite`,
      (x) => x.id,
      (x) => weightOf(x.id)
    );
    const artists = new Set<string>();
    const limit = Math.max(1, Math.round(opts.limit * FAVORITE_SHARE));
    for (const f of favorites) {
      if (artists.size >= limit) break;
      const a = tasteArtist(f.title, f.artist);
      if (artists.has(a) || !usable(f)) continue;
      artists.add(a);
      add({ ...f, recSource: "library", reason: { key: "rec.favorite", dow: curDow } });
    }
  }
  if (!opts.useYouTube || recs.length >= opts.limit) return recs.slice(0, opts.limit);

  // 2) YENİ ŞARKILAR: YouTube Music RADYOSU. Metin araması değil: arama video
  // (röportaj, tepki videosu) döndürüyor, radyo yapısı gereği şarkı.
  //
  // Tohum adayları: sanatçı başına en güçlü TEK parça. "En iyi 12 parça"
  // alınınca hepsi aynı sanatçı oluyor ve tek tarz geliyordu.
  const library = await db.select<
    { id: string; source_id: string; title: string; artist: string }[]
  >(`SELECT id, source_id, title, artist FROM tracks WHERE source = 'youtube' AND artist <> ''`);
  const best = new Map<string, { key: string; t: (typeof library)[number]; score: number }>();
  for (const x of library) {
    const key = tasteArtist(x.title, x.artist);
    const score = (signals.trackKarma.get(x.id) ?? 0) + (signals.affinity.get(key) ?? 0);
    if (score <= 0) continue;
    const prev = best.get(key);
    if (!prev || score > prev.score || (score === prev.score && x.id < prev.t.id)) {
      best.set(key, { key, t: x, score });
    }
  }
  type SeedCandidate = { key: string; t: (typeof library)[number]; score: number };
  const excludedSeeds = new Set([...(opts.excludeSeedArtists ?? [])].map(artistKey));
  const pool: SeedCandidate[] = [...best.values()].filter(
    (x) =>
      !excludedSeeds.has(x.key) &&
      !excludedSeeds.has(artistKey(x.t.artist)) &&
      !isBlocked(x.t.artist)
  );
  const locked = opts.lockedSeedArtist ? artistKey(opts.lockedSeedArtist) : null;
  // Çarpanlar: önerince tutuyor mu × bu oturumun modu × kullanıcının elle kararı.
  const seedWeight = (x: SeedCandidate) =>
    rank(x.key) *
    moodMultiplier(x.t.artist) *
    prefWeight(x.t.artist) *
    // Tarz kilidi: neredeyse kesin seçilsin ama çeşitlilik ölmesin.
    (locked === x.key || locked === artistKey(x.t.artist) ? 8 : 1);
  const draw = (from: SeedCandidate[], tag: string, n: number, w: (x: SeedCandidate) => number) =>
    weightedOrder(from, `${seed}|${tag}`, (x) => x.t.id, w).slice(0, n);

  const seeds: RadioSeed[] = [];
  const seedKeys = new Set<string>();
  const pushSeed = (x: RadioSeed): void => {
    const k = artistKey(x.artist);
    if (!x.sourceId || seedKeys.has(k)) return;
    seedKeys.add(k);
    seeds.push(x);
  };
  const failures = { tried: 0, failed: 0 };
  let genrePool: Track[] = [];

  if (filtered) {
    genrePool = await genrePoolFor(filterQueries(filterIds), failures);
    // Kişisel tohum yalnız bu tür havuzunda GÖRÜLEN kendi sanatçılarından.
    const personal = Math.round(filterMix * 2);
    if (personal > 0) {
      const inGenre = new Set(genrePool.map((x) => tasteArtist(x.title, x.artist)));
      for (const x of draw(pool.filter((p) => inGenre.has(p.key)), "genre", personal, seedWeight)) {
        pushSeed({ sourceId: x.t.source_id, artist: x.t.artist });
      }
    }
    for (const x of shuffledBy(genrePool, `${seed}|pool`, (x) => x.id)) {
      if (seeds.length >= MIN_SEEDS + personal) break;
      if (!isBlocked(effectiveArtist(x))) {
        pushSeed({ sourceId: x.sourceId, artist: effectiveArtist(x) });
      }
    }
  } else {
    if (opts.seedTrack) pushSeed(opts.seedTrack);
    for (const x of draw(pool, "seed", SEED_POOL, seedWeight).slice(0, 4)) {
      pushSeed({ sourceId: x.t.source_id, artist: x.t.artist });
    }
    // Komşu tohumu: sevdiğin sanatçının radyosunda sık çıkan ama sende hiç
    // sinyali olmayan sanatçı. Havuzu kütüphanenin dışına taşıyan yol bu.
    const near = neighborSeeds(
      signals.artistAffinity,
      new Set([
        ...seeds.map((x) => x.artist.trim().toLowerCase()),
        ...(opts.excludeSeedArtists ?? []),
      ])
    ).slice(0, 30);
    const [neighbor] = weightedOrder(near, `${seed}|neighbor`, (x) => x.artist, (x) => x.score);
    if (neighbor) pushSeed({ sourceId: neighbor.sourceId, artist: neighbor.artist });
    // Yoklama: bu oturumda denenmemiş bir tarz ("modun değişti mi?").
    const [probe] = draw(
      pool.filter((x) => isProbeCandidate(x.t.artist) && !seedKeys.has(artistKey(x.t.artist))),
      "probe",
      1,
      (x) => x.score
    );
    if (probe) pushSeed({ sourceId: probe.t.source_id, artist: probe.t.artist, probe: true });
    // SOĞUK BAŞLANGIÇ: yeni kullanıcının tohumu yoktur ve Keşfet boş dönerdi.
    if (seeds.length < MIN_SEEDS) {
      genrePool = await genrePoolFor(starterQueries(getLang(), seed), failures);
    }
  }

  const needed = opts.limit - recs.length;
  const radioCount = filtered ? seeds.length : needed <= 6 ? 3 : 6;
  const sources: Source[] = [];
  if (genrePool.length > 0) {
    // Havuz üç kaynağa bölünür: sırayla alımda partinin çoğu havuzdan gelir.
    const mixed = shuffledBy(genrePool, `${seed}|mix`, (x) => x.id);
    const label = filterIds.join(" · ");
    for (let k = 0; k < 3; k++) {
      sources.push({
        seed: { sourceId: "", artist: label },
        tracks: mixed.filter((_, i) => i % 3 === k),
      });
    }
  }
  for (const radio of await openRadios(seeds.slice(0, radioCount), failures)) {
    // Radyo içinde sıra: "önerince tutar mı?" ağırlıklı rastgele.
    const strength = filtered ? filterMix : 1;
    sources.push({
      seed: radio.seed,
      tracks: weightedOrder(
        radio.tracks,
        `${seed}|${radio.seed.sourceId}`,
        (x) => x.id,
        (x) => rank(tasteArtist(x.title, x.artist), strength)
      ),
    });
  }
  if (failures.tried > 0 && failures.failed === failures.tried && recs.length === 0) {
    throw new SourcesUnreachable();
  }

  // 3) SEÇİM: kaynaklardan sırayla birer parça, parti başına sanatçı başına bir.
  const artistsInBatch = new Set<string>();
  // Dar türde tekrar engeli havuzu bitirebilir; ikinci tur engeli gevşetir:
  // tür dışına çıkmak yerine türün içinde tekrar.
  for (const allowRecent of filtered ? [false, true] : [false]) {
    const picks = takeInTurns(
      sources.map((x) => x.tracks),
      opts.limit - recs.length,
      (r, i) => {
        const a = tasteArtist(r.title, r.artist);
        if (r.sourceId === sources[i].seed.sourceId || artistsInBatch.has(a)) return false;
        if (!usable(r) || (!allowRecent && recent.has(r.id))) return false;
        artistsInBatch.add(a);
        taken.add(r.id);
        takenCores.add(songCore(r.title, r.artist));
        return true;
      }
    );
    for (const { item: r, stream } of picks) {
      const from = sources[stream].seed;
      recs.push({
        ...r,
        recSource: "youtube",
        seedArtist: from.artist || undefined,
        isProbe: from.probe,
        reason: radioReason(
          from.artist,
          r.artist,
          signals.affinity.has(tasteArtist(r.title, r.artist)),
          signals.affinity.get(artistKey(from.artist)) ?? 0
        ),
      });
    }
  }
  return recs.slice(0, opts.limit);
}

/** Son 45 günün önerileri: ne zaman önerildi, o günden beri çalındı mı? */
async function recommendedRows(now: number): Promise<RecommendedRow[]> {
  const db = await getDb();
  return db.select<RecommendedRow[]>(
    `SELECT r.track_id, MAX(r.recommended_at) AS recommended_at,
            (SELECT MAX(h.played_at) FROM play_history h
              WHERE h.track_id = r.track_id AND h.played_at >= MIN(r.recommended_at)) AS heard_at
       FROM recommendation_history r
      WHERE r.recommended_at >= $1 GROUP BY r.track_id`,
    [now - HEARD_BLOCK_DAYS * DAY_MS]
  );
}

/** Yakında önerilmiş, geri gelmemesi gereken parçalar (liste radyosu da kullanır). */
export async function recentlyRecommended(now: number, narrow: boolean): Promise<Set<string>> {
  return blockedByHistory(await recommendedRows(now), now, narrow);
}

/** Radyoları 3'erli dalgalarla açar (YouTube sınırı eşzamanlılıkta). */
async function openRadios(
  seeds: RadioSeed[],
  failures: { tried: number; failed: number }
): Promise<Source[]> {
  const out: Source[] = [];
  for (let i = 0; i < seeds.length; i += RADIO_WAVE) {
    const wave = await Promise.all(
      seeds.slice(i, i + RADIO_WAVE).map(async (seed) => {
        failures.tried += 1;
        try {
          const tracks = await invoke<Track[]>("music_radio", {
            videoId: seed.sourceId,
            limit: RADIO_LIMIT,
          });
          // Kuyruğa girmeyen sonuçlar da benzerlik bilgisidir (lib/graph.ts).
          if (tracks.length > 0) void noteRadioResults(seed.artist, tracks);
          return { seed, tracks };
        } catch (e) {
          failures.failed += 1;
          console.error("[resonance] radyo alınamadı:", e);
          return { seed, tracks: [] as Track[] };
        }
      })
    );
    out.push(...wave);
  }
  return out;
}

/** Yeni kullanıcı için: dilinin popüleri ve birbirinden uzak üç tür. */
const STARTER_FILTERS = ["pop", "rock", "rap", "electronic", "rnb", "indie"];

export function starterQueries(lang: Lang, seed: string): FilterQuery[] {
  const own = lang === "tr" ? ["turkish"] : [];
  const others = shuffledBy(STARTER_FILTERS, seed, (id) => id);
  return [...own, ...others].slice(0, 3).flatMap((id) => filterQueries([id]));
}

/**
 * TÜR HAVUZU: YouTube Music'in küratörlü tür/ruh hali listelerinden şarkılar
 * (bkz. ytdlp::music_genre_pool).
 */
async function genrePoolFor(
  queries: FilterQuery[],
  failures: { tried: number; failed: number }
): Promise<Track[]> {
  const waves = await Promise.all(
    queries.map(async (q) => {
      failures.tried += 1;
      try {
        const pool = await invoke<Track[]>("music_genre_pool", { query: q.query, limit: 60 });
        // Sanatçı yalnız bu sorgunun filtreleriyle etiketlenir (lib/tags.ts).
        void noteGenrePool(q.ids, pool);
        return pool;
      } catch (e) {
        failures.failed += 1;
        console.error("[resonance] tür havuzu alınamadı:", q.query, e);
        return [] as Track[];
      }
    })
  );
  const seen = new Set<string>();
  return waves.flat().filter((x) => {
    if (!x.sourceId || seen.has(x.id)) return false;
    seen.add(x.id);
    return true;
  });
}

/**
 * ⭐ BEĞENMEDİĞİN ŞARKI GERİ GELMESİN (v1.9.9): net oyu negatif olan
 * parçaların şarkı çekirdekleri (`songCore`). Eskiden eksi oy yalnız karma ve
 * sanatçı yakınlığını düşürüyordu; 45 günlük tekrar engeli bitince aynı şarkı
 * başka bir radyodan yeniden geliyordu. Yalnız AÇIK oy sayılır (dinleme değil):
 * atlamak "şimdi istemiyorum" olabilir, eksi oy ise karardır.
 */
export async function dislikedCores(): Promise<Set<string>> {
  if (!isTauri()) return new Set();
  try {
    const db = await getDb();
    const rows = await db.select<{ title: string; artist: string }[]>(
      `SELECT t.title, t.artist
       FROM votes v JOIN tracks t ON t.id = v.track_id
       WHERE v.deleted = 0
       GROUP BY v.track_id
       HAVING SUM(v.value) < 0`
    );
    return new Set(rows.map((r) => songCore(r.title, r.artist)));
  } catch (e) {
    console.error("[resonance] beğenilmeyen şarkılar okunamadı:", e);
    return new Set();
  }
}
