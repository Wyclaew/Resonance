// Geçmiş dinlemeyle ileri doğru sınama: her öneride model YALNIZ o ana kadarki
// olayları görür. Yerel veritabanını salt okur açar, yalnız toplu sayı basar.
//
//   node scripts/taste/run.mjs evaluate [veritabanı yolu]
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  artistKey, artistPrior, artistRank, buildGeneralSignals, buildNeighborMap, DAY_MS, isComplete,
  isStyledIsolated, listenRatio, listenSignal, RANK_WEIGHTS, tasteArtist, type MemberRow, type PlayRow, type VoteRow,
} from "../../src/lib/learning";
import { PLAY_ROWS_SQL } from "../../src/lib/tasteCore";
import { legacyAcceptance, legacyRank } from "./legacy";

const path = process.argv[2] ?? join(homedir(), "Library/Application Support/com.resonance.app/resonance.db");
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
// KIMLIK=kanal: sanatçı kimliği yalnız kanal adı olsaydı?
if (process.env.KIMLIK === "kanal") for (const r of [...plays, ...votes, ...members]) r.title = "";
const moved = plays.filter((p) => tasteArtist(p.title, p.artist) !== artistKey(p.artist)).length;
console.log(`kimliği başlıktan gelen dinleme: ${moved} / ${plays.length}`);
const neighbors = buildNeighborMap(
  all<{ seed: string; neighbor: string; weight: number }>("SELECT seed, neighbor, weight FROM artist_edges").map(
    (e) => ({ a: artistKey(e.seed), b: artistKey(e.neighbor), weight: e.weight })));

interface Case { session: string; done: number; fresh: boolean; legacy: number; now: number; f: number[] }
const cases: Case[] = [];
const accepted = new Map<string, { at: number; r: number }[]>();
const sessions = new Map<string, { at: number; id: string }>();
const from = Math.floor(plays.length * 0.35);
const count = <T,>(a: T[], at: (x: T) => number, t: number) => {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (at(a[m]) < t) lo = m + 1; else hi = m; }
  return lo;
};
const logit = (p: number) => Math.log(p / (1 - p));
let cached: { at: number; key: string; s: ReturnType<typeof buildGeneralSignals> } | null = null;
plays.forEach((p, i) => {
  const a = tasteArtist(p.title, p.artist);
  const last = sessions.get(p.device);
  const session = last && p.played_at - last.at < 45 * 60_000 ? last.id : `${p.device}|${p.played_at}`;
  sessions.set(p.device, { at: p.played_at, id: session });
  const rec = Number(p.is_rec ?? p.was_rec) === 1;
  const ratio = listenRatio(p.ms_played, p.duration_ms);
  const done = isComplete(p.ms_played, p.duration_ms);
  if (i >= from && rec && (done || listenSignal(p.ms_played, p.duration_ms) < 0)) {
    // Uygulamadaki gibi sinyaller öneri partisi başına kurulur: en çok 10 dk eski.
    const key = `${p.hour}|${p.dow}`;
    if (!cached || cached.key !== key || p.played_at - cached.at > 10 * 60_000) {
      cached = { at: p.played_at, key, s: buildGeneralSignals({
        now: p.played_at, hour: p.hour, dow: p.dow, halfLifeDays: 30,
        votes: votes.slice(0, count(votes, (v) => v.created_at, p.played_at)),
        members: members.slice(0, count(members, (m) => m.added_at, p.played_at)),
        plays: plays.slice(0, i) }) };
    }
    const s = cached.s;
    const e = s.evidence.get(a);
    const acc = (accepted.get(a) ?? []).filter((x) => p.played_at - x.at < 120 * DAY_MS).map((x) => x.r);
    const prior = artistPrior(a, s, neighbors);
    const rate = ((e?.completes ?? 0) + 4 * prior) / ((e?.plays ?? 0) + 4);
    cases.push({ session, done: +done, fresh: !e || e.plays === 0,
      legacy: legacyRank(e, s.affinity.get(a) ?? 0, legacyAcceptance(acc), s.baseRate),
      now: artistRank(a, s, neighbors),
      f: [logit(rate), Math.tanh(s.affinity.get(a) ?? 0), Math.log1p(e?.recent ?? 0), +(!e || e.plays === 0)] });
  }
  if (rec && !(ratio < 0.4 && isStyledIsolated(p.style_json))) {
    const l = accepted.get(a) ?? []; l.push({ at: p.played_at, r: ratio }); accepted.set(a, l);
  }
});

// ── Oturum içi ayırt etme: aynı oturumda tamamlanan, geçilenden yüksek mi? ──
type Score = (c: Case) => number;
const groups = new Map<string, Case[]>();
for (const c of cases) groups.set(c.session, [...(groups.get(c.session) ?? []), c]);
const mixed = [...groups.values()].filter((g) => g.some((c) => c.done) && g.some((c) => !c.done));
const pairs = (g: Case[], score: Score) => {
  let win = 0, n = 0;
  for (const x of g) if (x.done) for (const y of g) if (!y.done) { n++; const d = score(x) - score(y); win += d > 1e-12 ? 1 : d < -1e-12 ? 0 : 0.5; }
  return [win, n];
};
let r = 12345;
const rand = () => ((r = (Math.imul(r, 1103515245) + 12345) >>> 0) / 4294967296);
function compare(name: string, pick: (c: Case) => boolean, a: Score, b: Score) {
  const gs = mixed.map((g) => g.filter(pick)).filter((g) => g.some((c) => c.done) && g.some((c) => !c.done));
  const pa = gs.map((g) => pairs(g, a)), pb = gs.map((g) => pairs(g, b));
  const auc = (ps: number[][]) => ps.reduce((s, p) => s + p[0], 0) / ps.reduce((s, p) => s + p[1], 0);
  const boot: number[] = [];
  for (let k = 0; k < 2000; k++) {
    let d = 0, n = 0;
    for (let j = 0; j < gs.length; j++) { const q = Math.floor(rand() * gs.length); d += pb[q][0] - pa[q][0]; n += pa[q][1]; }
    boot.push(d / n);
  }
  boot.sort((x, y) => x - y);
  const f = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(3);
  console.log(`${name.padEnd(26)} ${auc(pa).toFixed(3)} → ${auc(pb).toFixed(3)}  fark ${f(auc(pb) - auc(pa))} [${f(boot[50])}, ${f(boot[1949])}]  (${gs.length} oturum, ${pa.reduce((s, p) => s + p[1], 0)} çift)`);
}
console.log(`${cases.length} öneri, ${cases.filter((c) => !c.done).length} geçilen, ${cases.filter((c) => c.fresh).length} yeni sanatçı`);
const legacy: Score = (c) => c.legacy, now: Score = (c) => c.now;
compare("tümü", () => true, legacy, now);
compare("yeni sanatçı", (c) => c.fresh, legacy, now);
compare("tanınan sanatçı", (c) => !c.fresh, legacy, now);
const W = RANK_WEIGHTS;
for (const [k, j] of [["rate", 0], ["affinity", 1], ["recent", 2], ["unheard", 3]] as const)
  compare(`− ${k}`, () => true, now, (c) => c.now - W[k] * c.f[j]);

// Katsayılar bu geçmişte ne çıkardı? (düzenlileştirilmiş lojistik, bilgi amaçlı)
const w = [0, 0, 0, 0, 0];
for (let it = 0; it < 4000; it++) {
  const g = [0, 0, 0, 0, 0];
  for (const c of cases) {
    const z = c.f.reduce((s, v, j) => s + v * w[j], w[4]);
    const e = 1 / (1 + Math.exp(-z)) - c.done;
    c.f.forEach((v, j) => (g[j] += e * v)); g[4] += e;
  }
  for (let j = 0; j < 5; j++) w[j] -= 0.5 * (g[j] / cases.length + (j < 4 ? 0.001 * w[j] : 0));
}
console.log("uydurulan katsayılar  rate, affinity, recent, unheard:", w.slice(0, 4).map((v) => v.toFixed(2)).join("  "));
