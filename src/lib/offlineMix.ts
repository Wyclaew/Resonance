import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { isBlocked, loadBlockedArtists } from "./blocked";
import { getDb, isTauri } from "./db";
import { artistGraph, loadGraph } from "./graph";
import { buildRanker, effectiveArtist, isLikelySong, songCore, tasteArtist, weightedOrder } from "./learning";
import { loadRecBlocks } from "./recBlocks";
import { buildSignals, dislikedCores, type Recommendation } from "./recommender";
import { newSeed } from "./shuffle";

interface Row {
  id: string;
  source: string;
  source_id: string;
  title: string;
  artist: string;
  album: string | null;
  duration_ms: number;
  thumbnail: string | null;
}

/**
 * AĞ YOKKEN KEŞFET: diskte hazır duran şarkılardan (indirilenler ve çalarken
 * inenler) aynı zevk sıralamasıyla karışım. Yeni şarkı bulamaz ama "çevrimdışısın"
 * deyip bırakmaktan iyidir. Öneri geçmişine yazılmaz: bunlar zaten bilinen şarkılar.
 */
export async function offlineMix(limit: number, halfLifeDays: number): Promise<Recommendation[]> {
  if (!isTauri()) return [];
  const files = await invoke<{ sourceId: string }[]>("cache_files");
  const onDisk = new Set(files.map((f) => f.sourceId));
  if (onDisk.size === 0) return [];
  const now = Date.now();
  const db = await getDb();
  const [rows, signals, disliked, blocks] = await Promise.all([
    db.select<Row[]>(
      `SELECT id, source, source_id, title, artist, album, duration_ms, thumbnail
         FROM tracks WHERE source = 'youtube' AND title <> ''`
    ),
    buildSignals(halfLifeDays),
    dislikedCores(),
    loadRecBlocks(now),
    loadBlockedArtists(),
    loadGraph(),
  ] as const);
  const rank = buildRanker(signals, artistGraph()).weight;
  const usable = rows.filter(
    (r) =>
      onDisk.has(r.source_id) &&
      isLikelySong({ title: r.title, artist: r.artist, durationMs: r.duration_ms }) &&
      !isBlocked(r.artist) &&
      !isBlocked(effectiveArtist(r))
  );
  const cores = new Set<string>([...disliked, ...blocks.snoozed.keys()]);
  const out: Recommendation[] = [];
  const perArtist = new Map<string, number>();
  for (const r of weightedOrder(usable, newSeed(), (x) => x.id, (x) => rank(tasteArtist(x.title, x.artist)))) {
    if (out.length >= limit) break;
    const core = songCore(r.title, r.artist);
    const artist = tasteArtist(r.title, r.artist);
    if (cores.has(core) || (perArtist.get(artist) ?? 0) >= 2) continue;
    // Klasörde yarım kalmış indirme de durur; yalnız gerçekten çalınabilen alınır.
    if (!(await invoke<boolean>("is_cached", { sourceId: r.source_id }))) continue;
    cores.add(core);
    perArtist.set(artist, (perArtist.get(artist) ?? 0) + 1);
    out.push({
      id: r.id,
      source: r.source as Track["source"],
      sourceId: r.source_id,
      title: r.title,
      artist: r.artist,
      album: r.album ?? undefined,
      durationMs: r.duration_ms,
      thumbnail: r.thumbnail ?? undefined,
      recSource: "library",
      reason: { key: "rec.offline" },
    });
  }
  return out;
}
