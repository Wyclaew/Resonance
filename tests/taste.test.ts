import "./fakes/env";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { calls, handlers } from "./fakes/tauri";
import { resetDb, rows, run } from "./fakes/sql";
import { acceptanceRate, buildAcceptance } from "../src/lib/acceptance";
import { filterQueries } from "../src/lib/filters";
import { artistGraph, loadGraph, noteRadioResults } from "../src/lib/graph";
import { recordPlay } from "../src/lib/history";
import { buildPlaylistTaste, loadPlaylistStyles, setPlaylistStyle } from "../src/lib/playlistProfile";
import { recommendFor } from "../src/lib/playlistRadio";
import { blockInPlaylist, LIST_PRIOR_PREFIX, snoozeSong } from "../src/lib/recBlocks";
import { buildSignals, getRecommendations, radioReason, SourcesUnreachable } from "../src/lib/recommender";
import { setSetting } from "../src/lib/settings";
import { buildRanker } from "../src/lib/learning";
import { listArtistNames } from "../src/lib/artistNames";
import { loadMood, moodMultiplier, topStyles } from "../src/lib/mood";
import { passesStyle } from "../src/lib/styleGate";
import { energyBounds, energyOf, playWeight, type PlayRow } from "../src/lib/tasteCore";
import { bumpTasteEpoch } from "../src/lib/tasteParams";
import { usePlayerStore as player } from "../src/store/usePlayerStore";
import type { QueueItem, Track } from "../src/types";

console.error = () => {};
console.warn = () => {};
console.info = () => {};

const CALM = { rms: -24, bright: 0.2, lowFlux: 0.7, pulse: 0.1 };
const LIVELY = { rms: -9, bright: 0.45, lowFlux: 1.2, pulse: 0.4 };
const track = (n: number | string, artist = `Artist ${n}`): Track => ({
  id: `youtube:v${n}`, source: "youtube", sourceId: `v${n}`,
  title: `Song ${n}`, artist, durationMs: 200_000,
});
function addTrack(t: Track): void {
  run(
    `INSERT OR IGNORE INTO tracks (id, source, source_id, title, artist, duration_ms, added_at, updated_at)
     VALUES (?, 'youtube', ?, ?, ?, 200000, 1, 1)`,
    t.id, t.sourceId, t.title, t.artist
  );
}
let uid = 0;
function addPlay(t: Track, over: Partial<Record<string, unknown>> = {}): void {
  addTrack(t);
  const r: any = { ms: 190_000, at: Date.now() - 3600_000, context: null, list: null, rec: null, ...over };
  run(
    `INSERT INTO play_history (track_id, played_at, ms_played, hour, dow, uid, context, playlist_id, is_rec, updated_at)
     VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, 1)`,
    t.id, r.at, r.ms, `h${uid++}`, r.context, r.list, r.rec
  );
}
function addList(id: string, style: object | null, members: Track[]): void {
  run(
    "INSERT INTO playlists (id, name, created_at, updated_at, style_json) VALUES (?, ?, 1, 1, ?)",
    id, id, style ? JSON.stringify(style) : null
  );
  members.forEach((t, i) => {
    addTrack(t);
    run(
      "INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at, updated_at) VALUES (?, ?, ?, 1, 1)",
      id, t.id, i
    );
  });
}
const affinityOf = async (artist: string) => {
  bumpTasteEpoch();
  return (await buildSignals(30)).artistAffinity.get(artist) ?? 0;
};
const recOpts = (playlistId: string) => ({
  playlistId, excludeIds: new Set<string>(), limit: 6,
  useYouTube: true, useLibrary: false, halfLifeDays: 30,
});

beforeEach(() => {
  resetDb();
  for (const k of Object.keys(handlers)) delete handlers[k];
  calls.length = 0;
});

test("zevk kuralı: kendi listeni dinlemek 0, öneriye tepki sayılır", () => {
  const styled = '{"filters":["calm"],"styles":[],"isolate":true}';
  const row = (o: Partial<PlayRow>): PlayRow => ({
    track_id: "x", title: "X", artist: "A", ms_played: 190_000, duration_ms: 200_000, played_at: 1, hour: 1,
    dow: 1, context: null, playlist_id: null, is_rec: 0, was_rec: null, in_list: null, style_json: null, ...o,
  });
  const skip = { ms_played: 2000 };
  const cases: [Partial<PlayRow>, number][] = [
    [{ playlist_id: "p", context: "filter" }, 0],
    [{ context: "list" }, 0],
    [{}, 1], // arayıp çaldı
    [{ is_rec: 1 }, 1],
    [{ is_rec: 1, context: "filter" }, 0.2],
    [{ is_rec: 1, playlist_id: "p", context: "filter" }, 1],
    [{ is_rec: 1, playlist_id: "p", style_json: styled }, 0.5],
    [{ is_rec: 1, playlist_id: "p", style_json: styled, ...skip }, 0],
    // v13'ten eski satırlar
    [{ is_rec: null, was_rec: 1, in_list: 1 }, 1],
    [{ is_rec: null, was_rec: 0, in_list: 1 }, 0],
    [{ is_rec: null, was_rec: 0, in_list: 0 }, 1],
  ];
  for (const [o, want] of cases) assert.equal(playWeight(row(o)), want, JSON.stringify(o));
});

test("genel zevk yalnız sayılan dinlemelerden kurulur", async () => {
  addList("p1", null, [track(1, "Own")]);
  for (let i = 0; i < 5; i++) addPlay(track(1, "Own"), { list: "p1", context: "filter", rec: 0 });
  const member = await affinityOf("Own");
  assert.ok(member > 0 && member <= 0.6, "yalnız üyelik sayılmalı");
  addPlay(track(2, "Rec"), { rec: 1, list: "p1", context: "filter" });
  assert.ok((await affinityOf("Rec")) > 0);
});

test("dinleme, öneri olup olmadığını ve tohumunu yazar", async () => {
  await recordPlay(track(1), 5000, null, null, { isRec: true, seedArtist: "Seed" });
  await recordPlay(track(2), 5000);
  assert.deepEqual(
    rows("SELECT is_rec, seed_artist FROM play_history ORDER BY id").map((r) => ({ ...r })),
    [{ is_rec: 1, seed_artist: "Seed" }, { is_rec: 0, seed_artist: null }]
  );
});

test("sırası gelmeyen öneri 'tutmadı' sayılmaz, filtreyle dinlenen sayılır", async () => {
  const now = Date.now();
  for (let i = 0; i < 4; i++) {
    addTrack(track(`w${i}`, "Waiting"));
    addPlay(track(`g${i}`, "Good"), { context: "filter", at: now });
    for (const id of [`youtube:vw${i}`, `youtube:vg${i}`]) {
      run("INSERT INTO recommendation_history (track_id, recommended_at, uid, updated_at) VALUES (?, ?, ?, 1)",
        id, now - 1000, id);
    }
  }
  await buildAcceptance(true);
  assert.equal(acceptanceRate("Waiting"), null);
  assert.equal(acceptanceRate("Good"), 1);
});

test("liste önerisi gerçek şemada çalışır ve listeyle birlikte kaydedilir", async () => {
  addList("p1", null, [track(1), track(2)]);
  await loadPlaylistStyles();
  let n = 0;
  handlers.music_radio = () => Array.from({ length: 20 }, () => track(`r${n++}`));
  const recs = await recommendFor(recOpts("p1"));
  assert.equal(recs.length, 6);
  assert.ok(recs.every((r) => r.id.startsWith("youtube:vr")));
  const saved = rows("SELECT playlist_id, seed_artist FROM recommendation_history");
  assert.equal(saved.length, 6);
  assert.ok(saved.every((r) => r.playlist_id === "p1" && r.seed_artist));
});

test("sakin listede ana kaynak calm/focus; yönsüz filtre en çok bir sorgu", () => {
  const ids = ["calm", "focus", "nostalgic", "rainy", "driving"];
  for (let i = 0; i < 100; i++) {
    const q = filterQueries(ids, true);
    assert.equal(q.length, 3);
    assert.equal(q.filter((x) => ["calm", "focus"].includes(x.ids[0])).length, 2);
    assert.equal(new Set(q.map((x) => x.query)).size, 3);
  }
});

test("sanatçı yalnız çıktığı havuzun filtresiyle etiketlenir", async () => {
  addList("p1", { filters: ["calm", "nostalgic"], styles: [], isolate: true }, [track(1)]);
  await loadPlaylistStyles();
  handlers.music_genre_pool = ({ query }) => [track(query, `by ${query}`)];
  await recommendFor(recOpts("p1"));
  await new Promise((r) => setTimeout(r, 20));
  const tags = rows("SELECT artist, COUNT(*) n FROM artist_tags GROUP BY artist");
  assert.ok(tags.length >= 2);
  assert.ok(tags.every((t) => t.n === 1));
});

test("enerji modeli ve liste aralığı", () => {
  assert.ok(energyOf(CALM) < 0.1);
  assert.ok(energyOf(LIVELY) > 0.9);
  assert.equal(energyBounds(null, Array(20).fill(0.5)), null);
  assert.deepEqual(energyBounds("calm", []), { min: 0, max: 0.4 });
  assert.equal(energyBounds("calm", Array(20).fill(0.9))!.max, 0.6);
});

test("tarza uymayan öneri çalmadan elenir; elle eklenen ve çalan kalır", async () => {
  addList("p1", null, [track(1)]);
  await setPlaylistStyle("p1", { filters: ["calm"], styles: [], isolate: true });
  handlers.measure_features = ({ sourceId }) => (sourceId.startsWith("vloud") ? LIVELY : CALM);
  assert.equal(await passesStyle("p1", track("loudX")), false);
  assert.equal(await passesStyle("p1", track("softX")), true);
  assert.equal(await passesStyle(null, track("loudX")), true);
  assert.equal(rows("SELECT COUNT(*) n FROM track_features").length, 1);

  const item = (n: string, over: Partial<QueueItem> = {}): QueueItem => ({
    ...track(n), uid: n, playlistId: "p1", isRecommendation: true, ...over,
  });
  const queue = [
    item("loudPlaying"), item("loudRec"), item("soft"), item("loudMine", { userQueued: true }),
    item("loudOwn", { isRecommendation: false }),
  ];
  player.setState({ queue, queueIndex: 0, current: queue[0], status: "playing" });
  player.getState().jumpTo(0);
  await new Promise((r) => setTimeout(r, 2200));
  assert.deepEqual(
    player.getState().queue.map((q) => q.uid),
    ["loudPlaying", "soft", "loudMine", "loudOwn"]
  );
  player.getState().pause();
});

test("art arda çok öneri elenirse denetim susar, müzik durmaz", async () => {
  addList("p2", null, [track(1)]);
  await setPlaylistStyle("p2", { filters: ["calm"], styles: [], isolate: true });
  handlers.measure_features = () => LIVELY;
  const got: boolean[] = [];
  for (let i = 0; i < 9; i++) got.push(await passesStyle("p2", track(`n${i}`)));
  assert.deepEqual(got, [...Array(8).fill(false), true]);
});

test("'böyle devam et' tarzlı listede liste motorunda kalır", async () => {
  addList("p1", null, [track(1)]);
  await setPlaylistStyle("p1", { filters: ["calm"], styles: [], isolate: true });
  let n = 0;
  handlers.music_genre_pool = () => Array.from({ length: 10 }, () => track(`pool${n++}`));
  handlers.music_radio = () => Array.from({ length: 10 }, () => track(`rad${n++}`));
  const cur: QueueItem = { ...track("cur"), uid: "cur", playlistId: "p1", isRecommendation: true };
  player.setState({ queue: [cur], queueIndex: 0, current: cur, radioActive: true, radioPlaylistId: "p1" });
  await player.getState().moreLikeThis(cur);
  assert.ok(player.getState().queue.length > 5);
  assert.ok(player.getState().queue.every((q) => q.playlistId === "p1"));
  assert.ok(calls.some((c) => c.cmd === "music_genre_pool"));
  assert.ok(calls.some((c) => c.cmd === "music_radio" && c.args.videoId === "vcur"));
});

const discover = (over: object = {}) =>
  getRecommendations({ ...recOpts("__discovery__"), useLibrary: false, limit: 8, ...over });
let made = 0;
const fresh = (n: number) => Array.from({ length: n }, () => track(`new${made++}`));

test("yeni kullanıcı: hiç geçmiş yokken Keşfet boş dönmez", async () => {
  handlers.music_genre_pool = () => fresh(20);
  const recs = await discover();
  assert.equal(recs.length, 8);
  assert.ok(recs.every((r) => r.reason.key === "rec.starter" && !r.seedArtist));
  assert.equal(new Set(recs.map((r) => r.artist)).size, 8);
});

test("hiçbir kaynağa ulaşılamayınca 'sonuç yok' değil, bağlantı hatası", async () => {
  handlers.music_genre_pool = () => { throw new Error("ağ yok"); };
  handlers.music_radio = () => { throw new Error("ağ yok"); };
  await assert.rejects(discover(), SourcesUnreachable);
  addList("p1", { filters: ["calm"], styles: [], isolate: true }, [track(1)]);
  await loadPlaylistStyles();
  await assert.rejects(recommendFor(recOpts("p1")), SourcesUnreachable);
});

test("sırası gelmemiş öneri kısa, duyulan uzun süre bekler", async () => {
  const old = Date.now() - 10 * 86_400_000;
  for (const id of ["heard", "waiting"]) {
    addTrack(track(id));
    run("INSERT INTO recommendation_history (track_id, recommended_at, uid, updated_at) VALUES (?, ?, ?, 1)", `youtube:v${id}`, old, id);
  }
  addPlay(track("heard"), { at: old + 1000, rec: 1 });
  handlers.music_genre_pool = () => [track("heard"), track("waiting")];
  handlers.music_radio = () => [track("heard"), track("waiting")];
  assert.deepEqual((await discover()).map((r) => r.id), ["youtube:vwaiting"]);
});

test("ertelenen ve listede istenmeyen şarkı, başka yüklemesiyle de gelmez", async () => {
  addList("p1", null, [track(1)]);
  await loadPlaylistStyles();
  await snoozeSong(track("s"));
  await blockInPlaylist("p1", track("b"));
  const pool = [track("s"), { ...track("s2"), title: "Song s (Official Video)" }, track("b"), track("ok")];
  handlers.music_genre_pool = () => pool;
  handlers.music_radio = () => pool;
  // Tekrar engeli araya girmesin: burada yalnız kullanıcının kararları sınanıyor.
  const forget = () => run("DELETE FROM recommendation_history");
  assert.deepEqual((await discover()).map((r) => r.sourceId).sort(), ["vb", "vok"]);
  forget();
  assert.deepEqual((await recommendFor(recOpts("p1"))).map((r) => r.sourceId), ["vok"]);
  await snoozeSong(track("s"), 0);
  forget();
  assert.ok((await discover()).some((r) => r.title.startsWith("Song s")));
});

test("telefonun eski liste sayacı liste zevkinin başlangıcı olur", async () => {
  addList("p9", null, [track(1)]);
  await setSetting(`${LIST_PRIOR_PREFIX}p9`, JSON.stringify({ at: Date.now(), artists: { Eski: 4 } }));
  const taste = await buildPlaylistTaste("p9");
  assert.ok(Math.abs(taste.artists.get("eski")! - 4) < 1e-3);
});

test("oturum modu geçmişten türetilir: uygulama kapansa da sürer", async () => {
  await recordPlay(track("m1"), 190_000, null, null, { isRec: true, seedArtist: "Tutan" });
  await recordPlay(track("m2"), 2000, null, null, { isRec: true, seedArtist: "Tutmayan" });
  await loadMood();
  assert.equal(moodMultiplier("TUTAN"), 2);
  assert.equal(moodMultiplier("Tutmayan"), 0.5);
  assert.deepEqual(topStyles(), ["tutan"]);
});

test("kanal ile başlıktaki sanatçı aynı kanıtı paylaşır", async () => {
  addPlay({ ...track("k1", "Büyük Plak"), title: "Can Deniz - Gece" }, { rec: 1 });
  const s = await buildSignals(30);
  assert.ok(s.evidence.get("candeniz")!.plays > 0);
  assert.ok(s.artistAffinity.get("Can Deniz")! > 0);
});

test("listenin öğrendiği sanatçı ekranda okunur adıyla görünür", async () => {
  addList("p8", null, [track(1, "Işık Tonu"), { ...track(2, "Büyük Plak"), title: "Can Deniz - Gece" }]);
  await setSetting(`${LIST_PRIOR_PREFIX}p8`, JSON.stringify({ at: Date.now(), artists: { "Yalnız Telefonda": 4 } }));
  const names = await listArtistNames("p8");
  const shown = [...(await buildPlaylistTaste("p8")).artists.keys()].map((id) => names.get(id));
  assert.deepEqual(shown.sort(), ["Can Deniz", "Işık Tonu", "Yalnız Telefonda"]);
});

test("benzer sanatçıya verilen tepki yeni sanatçıya taşınır, uygulama açıkken de", async () => {
  for (const [name, ms] of [["Liked", 190_000], ["Skipped", 4000]] as const) {
    for (let k = 0; k < 6; k++) addPlay(track(`${name}${k}`, name), { ms, rec: 1 });
  }
  await loadGraph();
  assert.equal(artistGraph().has("newcomer"), false);

  // Hiç birlikte çıkmadılar; yalnız aynı sanatçılarla çıkıyorlar.
  await noteRadioResults("Hub A", [track("l", "Liked"), track("n", "Newcomer")]);
  await noteRadioResults("Hub B", [track("s", "Skipped"), track("o", "Outsider")]);
  await loadGraph();
  bumpTasteEpoch();
  const { prior } = buildRanker(await buildSignals(30), artistGraph());
  assert.ok(prior("newcomer") > prior("nobody") + 0.05);
  assert.ok(prior("outsider") < prior("nobody") - 0.05);
});

test("büyük benzerlik tablosu her radyoda değil, altı saatte bir yeniden kurulur", async (t) => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5200)
       INSERT INTO artist_edges (seed, neighbor, weight, updated_at) SELECT 'big' || (i % 50), 'n' || i, 1, 1 FROM n`);
  await noteRadioResults("Warm Up", [track("w", "Warm Guest")]);
  now += 7 * 3_600_000;
  await loadGraph();
  assert.equal(artistGraph().has("warmguest"), true);
  await noteRadioResults("Late Hub", [track("q", "Late Guest")]);
  await loadGraph();
  assert.equal(artistGraph().has("lateguest"), false);
  now += 7 * 3_600_000;
  await loadGraph();
  assert.equal(artistGraph().has("lateguest"), true);
});

test("'X sevdiğin için' yalnız X gerçekten seviliyorsa yazılır", () => {
  assert.equal(radioReason("X", "A", true, 1.2).key, "rec.contextual");
  assert.equal(radioReason("X", "A", true, 0).key, "rec.newDiscovery"); // filtre/deneme tohumu
  assert.equal(radioReason("X", "A", true, -0.4).key, "rec.newDiscovery");
  assert.equal(radioReason("X", "A", false, 1.2).key, "rec.newDiscovery");
  assert.equal(radioReason("", "A", true, 1).key, "rec.starter");
});
