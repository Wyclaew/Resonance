// Kuyruk gecikmesi benzetimi: öneri seçildikten ~20 şarkı sonra çalınır. Zevk
// değişince ya da oturumun havası farklı olunca uyum kaç şarkı sürüyor?
//
//   node scripts/taste/run.mjs queue        # KISI="zevki değişen" TEKRAR=16 ile daraltılır
//
// sabit: seçildiği sırayla çalınır · keskin: yalnız örnekleme keskinleşir (güçlü temel)
// · dizilen: her beslemede bekleyenlerin uzak kısmı yeniden dizilir (`sortAhead`).
//
// Dünya modeli varsayımdır: gerçek kaliteyi kanıtlamaz, gecikmeyi ve gerilemeyi gösterir.
import {
  artistKey, blockedByHistory, buildArtistGraph, buildGeneralSignals, buildRanker, DAY_MS, sortAhead, takeInTurns, unit,
  weightedOrder, type PlayRow, type RecommendedRow,
} from "../../src/lib/learning";
import { artist, PER_STYLE, styleOf, STYLES, world } from "./world";

const DAYS = 32, SHIFT = 16, AHEAD = 20, KEEP = 5;
/** Keşfet'i o gün yenileme olasılığı; 0 = hiç yenilemeyen dinleyici (bekleyen aç kalır mı?). */
const RENEW = Number(process.env.YENILE ?? 0.55);
const POLICIES = ["sabit", "keskin", "dizilen"] as const;
type Policy = (typeof POLICIES)[number];
interface Persona { name: string; likes: (day: number) => number[]; cold?: boolean }
const personas: Persona[] = [
  { name: "sabit zevk", likes: () => [1, 5, 9] },
  { name: "zevki değişen", likes: (d) => (d < SHIFT ? [4, 6] : [10, 12]) },
  { name: "günlük niyet", likes: (d) => [[1], [5], [9]][Math.floor(unit("niyet", String(d)) * 3)] },
  { name: "soğuk başlangıç", likes: () => [2, 8], cold: true },
];
interface Item { id: string; artist: string; seed: string }

function run(p: Persona, policy: Policy, seed: string) {
  const radio = world(seed);
  const sharp = policy === "keskin" ? 1.5 : 1; // güçlü temel: yalnız örneklemeyi keskinleştirmek
  const plays: PlayRow[] = [], recs = new Map<string, RecommendedRow>();
  const edges = new Map<string, { a: string; b: string; weight: number }>();
  const start = Date.UTC(2026, 0, 1, 17);
  const members = p.cold ? [] : Array.from({ length: 15 }, (_, i) => ({ title: "", artist: artist([...new Set([0, 1, 2, 3, 4].flatMap((d) => p.likes(d)))][i % new Set([0, 1, 2, 3, 4].flatMap((d) => p.likes(d))).size], i), added_at: start - 30 * DAY_MS, isolated: false }));
  let call = 0, batchNo = 0, queue: Item[] = [], offered = 0, moved = 0;
  const after: number[][] = [], counts = new Map<string, number>(), known = new Set<string>();
  let done = 0, total = 0, fresh = 0, ownFresh = 0;
  const build = (now: number, day: number) => {
    const signals = buildGeneralSignals({ now, hour: 20, dow: day % 7, halfLifeDays: 30, votes: [], members, plays });
    return { signals, ranker: buildRanker(signals, buildArtistGraph([...edges.values()])) };
  };
  const feed = (n: number, now: number, day: number) => {
    const { signals, ranker } = build(now, day), s = `${seed}|${batchNo++}`;
    const pool = [...new Set([...members.map((m) => m.artist), ...plays.map((x) => x.artist)])].filter((a) => (signals.affinity.get(artistKey(a)) ?? 0) > 0);
    const seeds = weightedOrder(pool, s, (a) => a, (a) => ranker.weight(artistKey(a), sharp)).slice(0, n <= 6 ? 3 : 6);
    while (seeds.length < 3) seeds.push(artist(Math.floor(unit(s, `x${seeds.length}`) * STYLES), Math.floor(unit(s, `y${seeds.length}`) * PER_STYLE)));
    const streams = seeds.map((a) => {
      const got = radio(a, call++);
      for (const b of new Set(got.map((x) => x.artist))) if (b !== a) {
        const k = `${a}|${b}`, e = edges.get(k) ?? { a: artistKey(a), b: artistKey(b), weight: 0 };
        e.weight++; edges.set(k, e);
      }
      return weightedOrder(got, `${s}|${a}`, (x) => x.id, (x) => ranker.weight(artistKey(x.artist), sharp)).map((x) => ({ ...x, seed: a }));
    });
    const blocked = blockedByHistory([...recs.values()], now, false), used = new Set<string>(), inQueue = new Set(queue.map((q) => q.id));
    for (const { item } of takeInTurns(streams, n, (x) => !blocked.has(x.id) && !inQueue.has(x.id) && !used.has(x.artist) && !!used.add(x.artist))) {
      queue.push(item); offered++;
      recs.set(item.id, { track_id: item.id, recommended_at: now, heard_at: null });
    }
    return ranker;
  };
  const sort = (r: ReturnType<typeof buildRanker>) => {
    const next = sortAhead(queue, KEEP, seed, { id: (x) => x.id, weight: (x) => r.weight(artistKey(x.artist)), source: (x) => x.seed, fixed: () => false });
    moved += +next.some((x, i) => x !== queue[i]);
    queue = next;
  };
  for (let day = 0, sinceShift = 0; day < DAYS; day++) {
    let now = start + day * DAY_MS;
    if (unit(seed, `yeni|${day}`) < RENEW) queue = []; // "Yeni keşif": bekleyenler duyulmadan gider
    if (queue.length === 0) feed(AHEAD, now, day);
    const length = 10 + Math.floor(unit(seed, `uzunluk|${day}`) * 26);
    for (let i = 0; i < length && queue.length > 0; i++, now += 200_000) {
      const x = queue.shift()!;
      const base = p.likes(day).includes(styleOf(x.artist)) ? 0.93 : 0.45;
      const ok = unit(`${seed}|dinle`, `${x.id}|${day}`) < Math.max(0.05, base - (unit(seed, `sev|${x.artist}`) < 0.25 ? 0.4 : 0));
      total++; done += +ok; counts.set(x.artist, (counts.get(x.artist) ?? 0) + 1);
      if (!known.has(x.artist)) { fresh++; ownFresh += +ok; known.add(x.artist); }
      if (day >= SHIFT) (after[Math.floor(sinceShift++ / 20)] ??= []).push(+ok);
      recs.get(x.id)!.heard_at = now;
      plays.push({ track_id: x.id, title: "", artist: x.artist, ms_played: ok ? 195_000 : 4000, duration_ms: 200_000, played_at: now, hour: 20, dow: day % 7,
        context: null, playlist_id: null, is_rec: 1, was_rec: null, in_list: null, style_json: null });
      if (queue.length < AHEAD) { const r = feed(Math.max(AHEAD - queue.length, 6), now, day); if (policy === "dizilen") sort(r); }
    }
  }
  const m = (v?: number[]) => (v?.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);
  const shares = [...counts.values()].map((n) => n / total);
  return { hepsi: done / total, "0-20": m(after[0]), "20-40": m(after[1]), "40-80": m([...(after[2] ?? []), ...(after[3] ?? [])]), "80+": m(after.slice(4).flat()),
    yeniPay: fresh / total, yeniTut: ownFresh / fresh, duyulmayan: 1 - total / offered, etkin: Math.exp(-shares.reduce((x, q) => x + q * Math.log(q), 0)), oynama: moved / total };
}

const N = Number(process.env.TEKRAR ?? 12);
type Result = ReturnType<typeof run>;
for (const p of personas) {
  if (process.env.KISI && p.name !== process.env.KISI) continue;
  const res = POLICIES.map((e) => [e, Array.from({ length: N }, (_, i) => run(p, e, `k${i}`))] as const);
  const keys = Object.keys(res[0][1][0]) as (keyof Result)[];
  console.log(`\n${p.name}\n${"".padEnd(11)}${keys.map((k) => k.padStart(11)).join("")}`);
  for (const [e, rs] of res) console.log(`${e.padEnd(11)}${keys.map((k) => (rs.reduce((s, r) => s + r[k], 0) / N).toFixed(k === "etkin" ? 0 : 3).padStart(11)).join("")}`);
  for (const [e, rs] of res.slice(1)) console.log(`  ${e} − sabit: ` + (["hepsi", "0-20", "20-40", "40-80", "80+"] as (keyof Result)[]).map((k) => {
    const d = rs.map((r, i) => r[k] - res[0][1][i][k]), a = d.reduce((x, y) => x + y, 0) / N, sd = Math.sqrt(d.reduce((x, y) => x + (y - a) ** 2, 0) / (N - 1) / N);
    return `${k} ${a >= 0 ? "+" : ""}${a.toFixed(3)}±${(2.2 * sd).toFixed(3)}`; }).join(" · "));
}
