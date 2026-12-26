// Kapalı döngü benzetim: gizli zevki bilinen sentetik dinleyiciler motorun
// önerdiğini dinler, motor onlardan öğrenir. Gerçek geçmiş yalnız önerilmiş
// olanı gösterir; bu, "başka ne önerseydi ne olurdu"yu ve uzun dönemi sınar.
//
//   node scripts/taste/run.mjs simulate
import {
  artistKey, blockedByHistory, buildGeneralSignals, buildMood, buildNeighborMap, DAY_MS, moodWeight,
  rankWeight, takeInTurns, unit, weightedOrder, type MoodRow, type PlayRow, type RecommendedRow, type VoteRow,
} from "../../src/lib/learning";
import { legacyAcceptance, legacyRank } from "./legacy";

const STYLES = 14, PER_STYLE = 30, SONGS = 14, DAYS = 40, BATCH = 20;
type Engine = "eski" | "yeni" | "rastgele";
interface Persona { name: string; likes: (day: number) => number[]; strictness: number; library: number; devices: number }
const personas: Persona[] = [
  { name: "tek tarz", likes: () => [0], strictness: 1, library: 12, devices: 1 },
  { name: "geniş zevk", likes: () => [1, 3, 5, 7, 9, 11], strictness: 0.7, library: 30, devices: 1 },
  { name: "soğuk başlangıç", likes: () => [2, 8], strictness: 0.9, library: 0, devices: 1 },
  { name: "zevki değişen", likes: (d) => (d < 20 ? [4] : [10]), strictness: 0.9, library: 12, devices: 1 },
  { name: "çok geçen", likes: () => [6, 12], strictness: 1.6, library: 15, devices: 1 },
  { name: "üç cihaz", likes: () => [0, 13], strictness: 0.9, library: 15, devices: 3 },
];
const artist = (s: number, k: number) => `S${s}A${k}`;
const styleOf = (a: string) => Number(a.slice(1, a.indexOf("A")));

function world(seed: string) {
  // Radyo çoğunlukla aynı tarzdan, %25 komşu tarzdan, %10 herhangi bir yerden getirir.
  return (from: string, call: number) => {
    const s = styleOf(from);
    return Array.from({ length: 50 }, (_, i) => {
      const u = unit(seed, `${from}|${call}|${i}`), v = unit(seed, `${from}|${call}|${i}|b`), w = unit(seed, `${from}|${call}|${i}|c`);
      const st = u < 0.65 ? s : u < 0.9 ? (s + 1) % STYLES : Math.floor(v * STYLES);
      const a = artist(st, Math.floor(v * PER_STYLE));
      return { id: `${a}-${Math.floor(w * SONGS)}`, artist: a };
    });
  };
}

function run(p: Persona, engine: Engine, seed: string) {
  const radio = world(seed);
  const plays: PlayRow[] = [], votes: VoteRow[] = [], recs = new Map<string, RecommendedRow>();
  const accept = new Map<string, number[]>(), edges = new Map<string, { a: string; b: string; weight: number }>();
  const start = Date.UTC(2026, 0, 1, 17);
  const love = new Map<string, number>(); // sanatçı başına sabit sapma: tarzın hepsi sevilmez
  const taste = (a: string, day: number) => {
    if (!love.has(a)) love.set(a, unit(seed, `love|${a}`));
    const base = p.likes(day).includes(styleOf(a)) ? 0.93 : 0.45;
    return Math.max(0.02, Math.min(0.98, base - (love.get(a)! < 0.25 ? 0.4 : 0) - (p.strictness - 1) * 0.25));
  };
  const members = Array.from({ length: p.library }, (_, i) => {
    const l = p.likes(0);
    return { title: "", artist: artist(l[i % l.length], i), added_at: start - 30 * DAY_MS, isolated: false };
  });
  let done = 0, total = 0, call = 0, afterShift = [0, 0], first = [0, 0], fresh = [0, 0];
  const heard = new Set<string>(), counts = new Map<string, number>();
  for (let day = 0; day < DAYS; day++) {
    const now = start + day * DAY_MS;
    const signals = buildGeneralSignals({ now, hour: 20, dow: day % 7, halfLifeDays: 30, votes, members, plays });
    const neighbors = buildNeighborMap([...edges.values()]);
    const mood = buildMood(plays.map((x) => ({ ...x, seed_artist: (x as unknown as MoodRow).seed_artist })), now);
    const weight = (a: string) => {
      if (engine === "rastgele") return 1;
      const k = artistKey(a);
      return engine === "yeni" ? rankWeight(k, signals, neighbors)
        : Math.exp(2 * legacyRank(signals.evidence.get(k), signals.affinity.get(k) ?? 0, legacyAcceptance(accept.get(k) ?? []), signals.baseRate));
    };
    const known = [...new Set([...members.map((m) => m.artist), ...plays.map((x) => x.artist)])].filter((a) => (signals.affinity.get(artistKey(a)) ?? 0) > 0);
    const s = `${seed}|${engine}|${day}`;
    const seeds = weightedOrder(known, s, (a) => a, (a) => weight(a) * (engine === "rastgele" ? 1 : moodWeight(mood, a))).slice(0, 6);
    while (seeds.length < 3) seeds.push(artist(Math.floor(unit(s, `cold${seeds.length}`) * STYLES), Math.floor(unit(s, `c${seeds.length}`) * PER_STYLE)));
    const streams = seeds.map((a) => {
      const got = radio(a, call++);
      for (const b of new Set(got.map((x) => x.artist))) if (b !== a) {
        const k = `${a}|${b}`, e = edges.get(k) ?? { a: artistKey(a), b: artistKey(b), weight: 0 };
        e.weight++; edges.set(k, e);
      }
      return weightedOrder(got, `${s}|${a}`, (x) => x.id, (x) => weight(x.artist));
    });
    const blocked = engine === "yeni" ? blockedByHistory([...recs.values()], now, false)
      : new Set([...recs.values()].filter((r) => now - r.recommended_at < 45 * DAY_MS).map((r) => r.track_id));
    const batchArtists = new Set<string>();
    const picks = takeInTurns(streams, BATCH, (x) => !blocked.has(x.id) && !batchArtists.has(x.artist) && !!batchArtists.add(x.artist));
    // Partinin tamamı dinlenmez: gerçekte önerilerin üçte biri hiç sıraya gelmiyor.
    const listened = Math.ceil(picks.length * 0.65);
    picks.forEach(({ item, stream }, i) => {
      const at = now + i * 240_000;
      recs.set(item.id, { track_id: item.id, recommended_at: at, heard_at: i < listened ? at : null });
      if (i >= listened) return;
      const ok = unit(`${seed}|listen`, `${item.id}|${day}`) < taste(item.artist, day);
      const isNew = !heard.has(item.artist); heard.add(item.artist);
      counts.set(item.artist, (counts.get(item.artist) ?? 0) + 1);
      total++; done += +ok;
      if (isNew) { fresh[1]++; fresh[0] += +ok; }
      if (day < 5) { first[1]++; first[0] += +ok; }
      if (day >= 20 && day < 30) { afterShift[1]++; afterShift[0] += +ok; }
      const row = { track_id: item.id, title: "", artist: item.artist, ms_played: ok ? 195_000 : 4000, duration_ms: 200_000, played_at: at,
        hour: 20, dow: day % 7, context: null, playlist_id: null, is_rec: 1, was_rec: null, in_list: null, style_json: null, seed_artist: seeds[stream] };
      plays.push(row);
      accept.set(artistKey(item.artist), [...(accept.get(artistKey(item.artist)) ?? []), ok ? 0.98 : 0.02]);
      if (ok && unit(seed, `vote|${item.id}`) < 0.04) votes.push({ track_id: item.id, title: "", artist: item.artist, value: 1, created_at: at, hour: 20, dow: day % 7 });
    });
  }
  const shares = [...counts.values()].map((n) => n / total);
  return { rate: done / total, first: first[0] / first[1], shift: afterShift[0] / afterShift[1], fresh: fresh[0] / fresh[1],
    effective: Math.exp(-shares.reduce((x, q) => x + q * Math.log(q), 0)) };
}

const SEEDS = Number(process.env.TEKRAR ?? 12);
const keys = ["rate", "first", "shift", "fresh", "effective"] as const;
console.log("tamamlanma: genel · ilk 5 gün · 20.–30. gün · ilk kez duyulan sanatçı · etkin sanatçı sayısı");
for (const p of personas) {
  const res = Object.fromEntries((["rastgele", "eski", "yeni"] as Engine[]).map((e) =>
    [e, Array.from({ length: SEEDS }, (_, i) => run(p, e, `w${i}`))])) as Record<Engine, ReturnType<typeof run>[]>;
  const mean = (e: Engine, k: (typeof keys)[number]) => res[e].reduce((s, r) => s + r[k], 0) / SEEDS;
  for (const e of ["rastgele", "eski", "yeni"] as Engine[])
    console.log(`${(e === "rastgele" ? p.name : "").padEnd(17)}${e.padEnd(9)} ${keys.map((k) => mean(e, k).toFixed(k === "effective" ? 0 : 3).padStart(7)).join("")}`);
  const d = res.yeni.map((r, i) => r.rate - res.eski[i].rate), m = d.reduce((a, b) => a + b, 0) / SEEDS;
  const sd = Math.sqrt(d.reduce((a, b) => a + (b - m) ** 2, 0) / (SEEDS - 1) / SEEDS);
  console.log(`${"".padEnd(17)}yeni − eski ${m >= 0 ? "+" : ""}${m.toFixed(3)} ± ${(2.2 * sd).toFixed(3)}`);
}
