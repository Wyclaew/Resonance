// Geçmiş dinlemeyle ileri doğru sınama: her öneride model YALNIZ o ana kadarki
// olayları görür. Salt okur, yalnız toplu sayı basar.
//
//   node scripts/taste/run.mjs evaluate <veritabanı kopyası>
//
// Uygulama açıkken canlı dosyayı kilitlememek için KOPYA verin:
//   sqlite3 "file:<canlı>?mode=ro" ".backup kopya.db"
import { DatabaseSync } from "node:sqlite";
import {
  artistKey, buildArtistGraph, buildGeneralSignals, buildRanker, DAY_MS, isComplete, isStyledIsolated,
  listenSignal, tasteArtist, type MemberRow, type PlayRow, type VoteRow,
} from "../../src/lib/learning";
import { PLAY_ROWS_SQL } from "../../src/lib/tasteCore";
import { legacyNeighbors, legacyRanker } from "./legacy";

const path = process.argv[2];
if (!path) throw new Error("veritabanı kopyasının yolunu verin");
const db = new DatabaseSync(path, { readOnly: true });
const all = <T,>(sql: string) => db.prepare(sql).all() as unknown as T[];

const plays = all<PlayRow & { device: string }>(
  PLAY_ROWS_SQL.replace("h.is_rec,", "h.is_rec, COALESCE(h.device_id,'') AS device,") + " ORDER BY h.played_at"
).filter((p) => p.duration_ms > 0);
const votes = all<VoteRow>(
  `SELECT v.track_id, v.value, v.created_at, v.hour, v.dow, t.title, t.artist
     FROM votes v JOIN tracks t ON t.id = v.track_id WHERE v.deleted = 0 ORDER BY v.created_at`);
const members: MemberRow[] = all<{ title: string; artist: string; added_at: number; style_json: string | null }>(
  `SELECT t.title, t.artist, pt.added_at, p.style_json FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
     JOIN playlists p ON p.id = pt.playlist_id WHERE pt.deleted = 0 AND p.deleted = 0 ORDER BY pt.added_at`
).map((m) => ({ title: m.title, artist: m.artist, added_at: m.added_at, isolated: isStyledIsolated(m.style_json) }));

// ⚠️ GELECEK SIZINTISI: komşuluk tablosu yalnız SON hâlini tutar; sonradan sevilen
// sanatçının bağları bugün daha sıktır. rowid ilk eklenme sırasıdır ve bir kez
// görülen bağın updated_at'i tam ekleme anıdır → o günkü tablo geri kurulur.
// Sonradan yeniden görülmüş bağın o günkü ağırlığı bilinmez: 1 sayılır.
const edges = all<{ seed: string; neighbor: string; weight: number; at: number }>(
  "SELECT seed, neighbor, weight, updated_at AS at FROM artist_edges ORDER BY rowid"
).map((e) => ({ a: artistKey(e.seed), b: artistKey(e.neighbor), weight: e.weight, at: e.at, born: 0 }));
for (let i = edges.length - 1, m = Infinity; i >= 0; i--) edges[i].born = m = Math.min(m, edges[i].at);
const count = <T,>(a: T[], at: (x: T) => number, t: number) => {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (at(a[m]) < t) lo = m + 1; else hi = m; }
  return lo;
};
/** GRAF=gun: tablo günde bir tazelenir · GRAF=an (varsayılan): her öneri partisinde. */
const daily = process.env.GRAF === "gun";
let graph = { size: -1, day: -1, now: buildArtistGraph([]), old: legacyNeighbors([]) };
function graphAt(t: number) {
  const day = Math.floor(t / DAY_MS);
  const until = daily ? day * DAY_MS : t;
  const size = count(edges, (e) => e.born, until);
  if (size === graph.size && day === graph.day) return graph;
  const past = edges.slice(0, size).map((e) => ({ ...e, weight: e.at < until ? e.weight : 1 }));
  return (graph = { size, day, now: buildArtistGraph(past), old: legacyNeighbors(past) });
}

interface Case { at: number; session: string; done: boolean; fresh: boolean; filtered: boolean; old: number; now: number }
const cases: Case[] = [];
const sessions = new Map<string, { at: number; id: string }>();
const from = Math.floor(plays.length * 0.35);
let batch: { at: number; key: string; old: (a: string) => number; now: (a: string) => number; known: (a: string) => boolean } | null = null;
plays.forEach((p, i) => {
  const last = sessions.get(p.device);
  const session = last && p.played_at - last.at < 45 * 60_000 ? last.id : `${p.device}|${p.played_at}`;
  // ⚠️ GELECEK SIZINTISI: `played_at` parçadan ÇIKIŞ anıdır. Şarkı çalarken verilen
  // oy ya da listeye ekleme kendi sonucunu tahmin ederdi → sınır, başlangıç anı.
  const began = Math.min(p.played_at - p.ms_played, last && session === last.id ? last.at + 1 : Infinity);
  sessions.set(p.device, { at: p.played_at, id: session });
  const done = isComplete(p.ms_played, p.duration_ms);
  if (i < from || Number(p.is_rec ?? p.was_rec) !== 1 || (!done && listenSignal(p.ms_played, p.duration_ms) >= 0)) return;
  // Uygulamadaki gibi sinyaller öneri partisi başına kurulur: en çok 10 dk eski.
  const key = `${p.hour}|${p.dow}`;
  if (!batch || batch.key !== key || p.played_at - batch.at > 10 * 60_000) {
    const s = buildGeneralSignals({
      now: p.played_at, hour: p.hour, dow: p.dow, halfLifeDays: 30, plays: plays.slice(0, i),
      votes: votes.slice(0, count(votes, (v) => v.created_at, began)),
      members: members.slice(0, count(members, (m) => m.added_at, began)),
    });
    const g = graphAt(p.played_at);
    batch = { at: p.played_at, key, old: legacyRanker(s, g.old), now: buildRanker(s, g.now).rank,
      known: (a) => (s.evidence.get(a)?.plays ?? 0) > 0 };
  }
  const a = tasteArtist(p.title, p.artist);
  cases.push({ at: p.played_at, session, done, fresh: !batch.known(a), filtered: p.context === "filter" && !p.playlist_id, old: batch.old(a), now: batch.now(a) });
});

// ── Oturum içi ayırt etme: aynı oturumda tamamlanan, geçilenden yüksek mi? ──
type Score = (c: Case) => number;
const pairs = (g: Case[], score: Score) => {
  let win = 0, n = 0;
  for (const x of g) if (x.done) for (const y of g) if (!y.done) { n++; const d = score(x) - score(y); win += d > 1e-12 ? 1 : d < -1e-12 ? 0 : 0.5; }
  return [win, n];
};
let r = 12345;
const rand = () => ((r = (Math.imul(r, 1103515245) + 12345) >>> 0) / 4294967296);
function compare(name: string, set: Case[]) {
  const by = new Map<string, Case[]>();
  for (const c of set) by.set(c.session, [...(by.get(c.session) ?? []), c]);
  const gs = [...by.values()].filter((g) => g.some((c) => c.done) && g.some((c) => !c.done));
  const pa = gs.map((g) => pairs(g, (c) => c.old)), pb = gs.map((g) => pairs(g, (c) => c.now));
  const auc = (ps: number[][]) => ps.reduce((s, p) => s + p[0], 0) / ps.reduce((s, p) => s + p[1], 0);
  const boot = Array.from({ length: 2000 }, () => {
    let d = 0, n = 0;
    for (let j = 0; j < gs.length; j++) { const q = Math.floor(rand() * gs.length); d += pb[q][0] - pa[q][0]; n += pa[q][1]; }
    return d / n;
  }).sort((x, y) => x - y);
  const f = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(3);
  console.log(`  ${name.padEnd(18)} ${auc(pa).toFixed(3)} → ${auc(pb).toFixed(3)}  fark ${f(auc(pb) - auc(pa))} [${f(boot[50])}, ${f(boot[1949])}]  (${gs.length} oturum)`);
}
// Oturum bölünmez: ilk %60 ayar, son %40 sınav.
const start = new Map<string, number>();
for (const c of cases) if (!start.has(c.session)) start.set(c.session, c.at);
const order = [...start].sort((a, b) => a[1] - b[1]);
const sizes = new Map<string, number>();
for (const c of cases) sizes.set(c.session, (sizes.get(c.session) ?? 0) + 1);
let seen = 0, cut = Infinity;
for (const [id, at] of order) if ((seen += sizes.get(id)!) >= 0.6 * cases.length) { cut = at; break; }
for (const [name, set] of [["AYAR (ilk %60)", cases.filter((c) => start.get(c.session)! < cut)], ["SINAV (son %40)", cases.filter((c) => start.get(c.session)! >= cut)]] as const) {
  console.log(`${name}: ${set.length} öneri, ${set.filter((c) => !c.done).length} geçilen · sürüm 2 → bugünkü`);
  compare("hepsi", set);
  compare("yeni sanatçı", set.filter((c) => c.fresh));
  compare("tanınan sanatçı", set.filter((c) => !c.fresh));
  compare("genel", set.filter((c) => !c.filtered));
  compare("filtreli Keşfet", set.filter((c) => c.filtered));
}
