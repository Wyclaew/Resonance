// Ortak öğrenme örneklerini üretir: `node scripts/taste/run.mjs fixtures`.
// Hepsi sentetik; kişisel veri yok. Yalnız LEARNING_VERSION değişince çalıştır.
import { writeFileSync } from "node:fs";
import * as core from "../../src/lib/learning";
import { runCase, type FixtureCase } from "../../tests/fixtures/learning/run";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 0, 14, 18, 30); // çarşamba, UTC+3'te 21:30
const HOUR = 21;
const DOW = 3;
const out: Record<string, FixtureCase[]> = {};
const add = (file: string, op: string, name: string, input: unknown) =>
  (out[file] ??= []).push({ name, op, input } as FixtureCase);

// ── kimlik ──
const songs: [string, string, number?][] = [
  ["Aurora Lane", "Mira Vale"], ["Aurora Lane (Official Video)", "MiraValeVEVO"],
  ["Mira Vale - Aurora Lane [HD]", "Global Music TV"], ["Aurora Lane - Remastered 2019", "Mira Vale"],
  ["Aurora Lane - Live at Harbor", "Mira Vale"], ["Aurora Lane", "Mira Vale - Topic"],
  ["IŞIK ÇINAR - Gece Yolu", "netd müzik"], ["Gece Yolu", "Işık Çınar"], ["Gece Yolu", "ıŞık çınar Official"],
  ["İnci Su — Deniz", "Poll Production"], ["Deniz (sped up)", "INCI SU"], ["Red Fox x Blue Owl - Night", "Label Co"],
  ["Summer Mix 2024", "DJ Someone"], ["Remix of Us", "The Hours"], ["Episode 12: talk", "Some Podcast", 1_500_000],
  ["Long Song", "Band", 541_000], ["Short", "Band", 39_000], ["Unknown Length", "Band", 0],
  ["24 Hours", "Sky"], ["10 Hours of Rain", "Noise"], ["  ", ""], ["Ünlü Şarkı | Ayşe Göl", "Ayşe Göl Resmi"],
  ["Ночь", "Группа"], ["夜の歌", "歌手"], ["Ночь моя", "Группа"], ["Утро", "Группа"], ["🎵", "Emoji"], ["The Song (Official Video)", "Mira Vale"], ["Güneş Ft. Uzay - Yol (Official)", "Plak Evi"], ["İSTANBUL", "Biri"], ["Istanbul", "Biri"], ["Song - Tiësto Remix", "Mira Vale"], ["Halo", "Beyonce\u0301"], ["Halo", "Beyonc\u00e9"], ["Imagine", "ＩＭＡＧＩＮＥ"], ["ﬁne line", "Ｆｕｌｌ Ｗｉｄｔｈ"],
];
for (const [title, artist, durationMs = 200_000] of songs) add("identity", "identity", `${title} / ${artist}`, { title, artist, durationMs });

// ── dinleme ──
const exit = (name: string, o: object) =>
  add("listen", "exit", name, { reason: "next", positionMs: 5000, durationMs: 200_000, sincePrevMs: null, isRec: true, ...o });
exit("bilerek geçildi", {});
exit("geçildi, öneri değil", { isRec: false });
exit("sonuna kadar", { reason: "ended", positionMs: 200_000 });
exit("önceki, kısa: gürültü", { reason: "prev", positionMs: 3000 });
exit("önceki, uzun: dinleme", { reason: "prev", positionMs: 90_000 });
exit("atlama sınırı 10 sn", { reason: "jump", positionMs: 10_000 });
exit("düzeltme penceresi içinde", { sincePrevMs: 7999 });
exit("düzeltme penceresi bitti", { sincePrevMs: 8000 });
exit("hiç yüklenmedi", { positionMs: 0 });
exit("hata, süresiz ve konumsuz", { reason: "error", positionMs: 0, durationMs: 0 });
exit("hata, süresiz", { reason: "error", positionMs: 4000, durationMs: 0 });
exit("hata, yarıdan az", { reason: "error", positionMs: 99_999 });
exit("hata, yarıdan çok", { reason: "error", positionMs: 100_000 });
exit("kısa parçada geçme eşiği", { positionMs: 9000, durationMs: 30_000 });
exit("süre bilinmiyor", { positionMs: 50_000, durationMs: 0 });
for (const filteredDiscovery of [false, true]) for (const isolatedList of [false, true]) for (const virtualList of [false, true]) for (const isRec of [false, true])
  add("listen", "context", `bağlam ${+filteredDiscovery}${+isolatedList}${+virtualList}${+isRec}`, { filteredDiscovery, isolatedList, virtualList, isRec });
const calm = '{"filters":["calm"],"styles":[],"isolate":true}';
const play = (track: string, artist: string, daysAgo: number, ratio: number, o: object = {}) => {
  const at = NOW - Math.round(daysAgo * DAY);
  const local = new Date(at + 3 * 3_600_000);
  return { track_id: track, title: `Song ${track}`, artist, ms_played: Math.round(200_000 * ratio), duration_ms: 200_000,
    played_at: at, hour: local.getUTCHours(), dow: local.getUTCDay(), context: null as string | null, playlist_id: null as string | null,
    is_rec: 1 as number | null, was_rec: null as number | null, in_list: null as number | null, style_json: null as string | null, ...o };
};
const weigh = (name: string, ratio: number, o: object) => add("listen", "playWeight", name, play("w", "W", 1, ratio, o));
weigh("öneri tamamlandı", 1, {});
weigh("öneri geçildi", 0.01, {});
weigh("kendi listesi: sayılmaz", 1, { is_rec: 0, playlist_id: "p" });
weigh("sanal liste: sayılmaz", 1, { is_rec: 0, context: "list" });
weigh("arayıp çaldı", 1, { is_rec: 0 });
weigh("filtreli Keşfet", 1, { context: "filter" });
weigh("listede öneri", 1, { playlist_id: "p", context: "filter" });
weigh("tarzlı listede öneri tuttu", 1, { playlist_id: "p", style_json: calm });
weigh("tarzlı listede öneri geçildi", 0.05, { playlist_id: "p", style_json: calm });
weigh("tarzlı ama yalıtılmamış", 0.05, { playlist_id: "p", style_json: calm.replace("true", "false") });
weigh("eski satır: önerilmişti", 1, { is_rec: null, was_rec: 1, in_list: 1 });
weigh("eski satır: listede", 1, { is_rec: null, was_rec: 0, in_list: 1 });
weigh("eski satır: serbest", 1, { is_rec: null, was_rec: 0, in_list: 0 });
weigh("yarım dinleme", 0.5, {});
weigh("süre bilinmiyor", 1, { duration_ms: 0 });

// ── genel zevk ve sıralama ──
const history = {
  now: NOW, hour: HOUR, dow: DOW, halfLifeDays: 30,
  votes: [
    { track_id: "a1", title: "Song a1", artist: "Alder", value: 1, created_at: NOW - 2 * DAY, hour: 21, dow: 1 },
    { track_id: "b1", title: "Song b1", artist: "Birch", value: -1, created_at: NOW - 5 * DAY, hour: 9, dow: 6 },
    { track_id: "a1", title: "Song a1", artist: "ALDER - Topic", value: 1, created_at: NOW - 40 * DAY, hour: 22, dow: 3 },
  ],
  members: [
    { title: "Song c1", artist: "Cedar", added_at: NOW - 100 * DAY, isolated: false },
    { title: "Song d1", artist: "Dogwood", added_at: NOW - 10 * DAY, isolated: true },
    { title: "Elm - Song e1", artist: "Label Channel", added_at: NOW - 1 * DAY, isolated: false },
  ],
  plays: [
    play("a1", "Alder", 0.1, 1), play("a1", "Alder", 0.2, 1), play("a2", "Alder", 1, 0.9), play("a3", "Alder", 20, 0.02),
    play("b1", "Birch", 0.5, 0.01), play("b2", "Birch", 3.5, 0.1), play("b3", "Birch", 8, 0.03),
    play("c1", "Cedar", 1, 1, { is_rec: 0, playlist_id: "p1", context: "filter" }), play("c2", "Cedar", 6, 0.5),
    play("d1", "Dogwood", 2, 1, { context: "filter" }), play("d2", "Dogwood", 2.5, 0.05, { playlist_id: "p2", style_json: calm }),
    play("e1", "Label Channel", 4, 1, { title: "Elm - Song e1" }),
    // UTC'de iki ayrı gün, yerelde aynı gece: tekrar bonusu bir kez birleşmeli.
    play("f1", "Fir", 3.85, 1), play("f1", "Fir", 3.8, 1),
    play("g1", "Ginkgo", 400, 1), play("h1", "Hazel", 30, 1, { is_rec: null, was_rec: 1 }), play("h2", "Hazel", 31, 1, { is_rec: null, was_rec: 0, in_list: 1 }),
  ],
};
const edges = [
  { a: "ivy", b: "alder", weight: 5 }, { a: "alder", b: "ivy", weight: 2 }, { a: "ivy", b: "fir", weight: 1 },
  { a: "juniper", b: "birch", weight: 4 }, { a: "juniper", b: "unknown", weight: 9 }, { a: "alder", b: "alder", weight: 7 },
];
const t = (id: string, artist: string, title = `Song ${id}`) => ({ id, title, artist, durationMs: 200_000 });
const artists = ["alder", "birch", "cedar", "dogwood", "elm", "fir", "ginkgo", "hazel", "ivy", "juniper", "kauri", "larch"];
const streams = [
  { name: "s1", tracks: [t("r1", "Alder"), t("r2", "Birch"), t("r3", "Ivy"), t("r4", "Juniper"), t("r5", "Kauri")] },
  { name: "s2", tracks: [t("r6", "Label Channel", "Elm - Other"), t("r7", "Ivy"), t("r8", "Larch"), t("r9", "Fir")] },
  { name: "s3", tracks: [] },
  { name: "s4", tracks: [t("r10", "Alder - Topic"), t("r11", "Cedar"), t("r12", "Hazel")] },
];
const empty = { ...history, votes: [], members: [], plays: [] };
for (const seed of ["seed-1", "seed-2", "gece"]) add("rank", "rank", `geçmişle, tohum ${seed}`, { history, edges, artists, streams, seed, limit: 6, exclude: ["r11"] });
add("rank", "rank", "başka saat ve gün", { history: { ...history, hour: 8, dow: 6 }, edges, artists, streams, seed: "seed-1", limit: 20, exclude: [] });
add("rank", "rank", "soğuk başlangıç: hiç geçmiş yok", { history: empty, edges: [], artists, streams, seed: "seed-1", limit: 5, exclude: [] });
add("rank", "graph", "benzerlik vektörleri: çok çıkan sanatçı az, iki yön toplanır, kendisi dahil", [...edges, { a: "", b: "x", weight: 1 }, { a: "y", b: "z", weight: 0 }]);

// ── sıra ve eşitlik ──
const items = Array.from({ length: 12 }, (_, k) => ({ id: `id${k}`, weight: k % 3 === 0 ? 4 : k % 3 === 1 ? 1 : 0 }));
add("order", "order", "ağırlıklı sıra", { seed: "s", items });
add("order", "order", "girdi ters verilince sonuç aynı", { seed: "s", items: [...items].reverse() });
add("order", "order", "Türkçe ve emoji kimlik", { seed: "çığ", items: ["ı", "i", "İ", "ş", "🎵", ""].map((id) => ({ id, weight: 1 })) });
// ── bekleyen öneriler ──
const waiting = Array.from({ length: 14 }, (_, k) => ({ id: `w${k}`, weight: [0.1, 1, 6][k % 3], source: ["Alder", "Birch", "Cedar", ""][k % 4] }));
add("order", "ahead", "uzak kısım dizilir, ilk beş yerinde", { seed: "s", keep: 5, items: waiting });
add("order", "ahead", "elle konan ve yoklama yerinde", { seed: "s", keep: 2, items: waiting.map((x, k) => ({ ...x, fixed: k === 6 || k === 13 })) });
add("order", "ahead", "tek kaynak: ara verilemez, sıra yine tam", { seed: "s", keep: 0, items: waiting.map((x) => ({ ...x, source: "Alder" })) });
add("order", "ahead", "kısa sıra: dokunulmaz", { seed: "s", keep: 20, items: waiting });
{
  // Gerçek eşitlik: aynı tohumla karması çakışan iki kimlik.
  const seen = new Map<number, string>();
  let tie: string[] = [];
  for (let k = 0; tie.length === 0; k++) {
    const id = `k${k}`; const h = core.hash32(`tie|${id}`); const prev = seen.get(h);
    if (prev) tie = [prev, id]; else seen.set(h, id);
  }
  const both = tie.map((id) => ({ id, weight: 1 }));
  add("order", "order", "karma çakışması: küçük kimlik önde", { seed: "tie", items: both });
  add("order", "order", "karma çakışması, ters girdi", { seed: "tie", items: [...both].reverse() });
}

// ── tekrar ──
const rows = [
  { track_id: "heard-recent", recommended_at: NOW - 20 * DAY, heard_at: NOW - 20 * DAY + 1000 },
  { track_id: "heard-old", recommended_at: NOW - 44 * DAY, heard_at: NOW - 44 * DAY },
  { track_id: "heard-later", recommended_at: NOW - 40 * DAY, heard_at: NOW - 2 * DAY },
  { track_id: "waiting", recommended_at: NOW - 2 * DAY, heard_at: null },
  { track_id: "never-reached", recommended_at: NOW - 3 * DAY, heard_at: null },
];
add("repeat", "repeat", "genel Keşfet: 45 gün", { rows, now: NOW, narrow: false });
add("repeat", "repeat", "filtre ya da liste: 14 gün", { rows, now: NOW, narrow: true });
const fav = { karma: 0.8, context: 0.6, lastRecommendedAt: null as number | null, now: NOW };
add("repeat", "favorite", "favori dönebilir", fav);
add("repeat", "favorite", "4 gün dolmadı", { ...fav, lastRecommendedAt: NOW - 4 * DAY });
add("repeat", "favorite", "başka saatin şarkısı", { ...fav, context: 0.34 });
add("repeat", "favorite", "sevilmeyen", { ...fav, karma: 0 });

// ── liste zevki ──
const lp = (id: string, artist: string, daysAgo: number, ratio: number, title = `Song ${id}`, ms = 200_000) =>
  ({ track_id: id, title, artist, duration_ms: ms, ms_played: Math.round(ms * ratio), played_at: NOW - daysAgo * DAY });
const list = {
  now: NOW,
  members: [{ title: "Gece Işığı", artist: "Alder", duration_ms: 180_000 }, { title: "Song m2", artist: "Birch", duration_ms: 210_000 }, { title: "Song m3", artist: "Birch", duration_ms: 0 }],
  plays: [lp("x1", "Cedar", 1, 1), lp("x1", "Cedar", 200, 1), lp("x2", "Dogwood", 2, 0.01), lp("x2", "Dogwood", 3, 0.02), lp("x3", "Dogwood", 4, 0.1), lp("x4", "Elm", 5, 0.5), lp("x5", "Label", 5, 1, "Fir - Yağmur")],
  votes: [{ value: 1, created_at: NOW - DAY, title: "Song x1", artist: "Cedar" }, { value: -1, created_at: NOW - DAY, title: "Song m2", artist: "Birch" }],
};
const candidates = [t("c1", "Cedar"), t("c2", "Dogwood"), t("c3", "Alder", "Gün Işığı"), t("c4", "Kauri", "Ночь"), { ...t("c5", "Larch"), durationMs: 480_000 }, t("c6", "Fir"), t("c7", "Label", "Fir - Kar")];
add("list", "list", "listenin kendi geçmişi", { history: list, candidates, seed: "l1" });
add("list", "list", "eski telefon sayacı başlangıç puanı olur", { history: { ...list, prior: { at: NOW - 180 * DAY, artists: { Kauri: 5, "Cedar ": 4, Dogwood: -5 } } }, candidates, seed: "l1" });
add("list", "list", "boş liste", { history: { now: NOW, members: [], plays: [], votes: [] }, candidates, seed: "l1" });

// ── oturum modu ──
const mood = (seed: string | null, minutesAgo: number, ratio: number, o: object = {}) =>
  ({ seed_artist: seed, ms_played: Math.round(200_000 * ratio), duration_ms: 200_000, played_at: NOW - minutesAgo * 60_000, context: null, playlist_id: null, ...o });
add("mood", "mood", "son üç saat", { now: NOW, seeds: ["Alder", "birch", "Cedar", "Dogwood", "Elm"], rows: [
  mood("Alder", 5, 1), mood("ALDER", 20, 0.6), mood("Birch", 30, 0.02), mood("Cedar", 181, 1), mood("Dogwood", 10, 0.01, { context: "filter", playlist_id: "p" }), mood("Elm", 15, 0.5, { context: "filter" }), mood(null, 1, 1), mood("Birch", -5, 1)] });

for (const [file, cases] of Object.entries(out)) {
  for (const c of cases) c.expected = runCase(core, c);
  writeFileSync(`tests/fixtures/learning/${file}.json`, JSON.stringify({ learningVersion: core.LEARNING_VERSION, cases }, null, 1) + "\n");
  console.log(`${file}.json: ${cases.length} örnek`);
}
