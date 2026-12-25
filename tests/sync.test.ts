import "./fakes/env";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { cloud, cloudRows, resetCloud, seedCloud } from "./fakes/supabase";
import { resetDb, rows, run } from "./fakes/sql";
import { importBackup } from "../src/lib/backup";
import { buildBackupJson } from "../src/lib/backupExport";
import { setSetting } from "../src/lib/settings";
import {
  addTrackToPlaylist,
  createPlaylist,
  ensureTrack,
  removeTrackFromPlaylist,
  renamePlaylist,
  reorderPlaylist,
  undoVote,
  voteTrack,
} from "../src/lib/playlists";
import {
  firstSyncPullReplace,
  firstSyncPushAll,
  getSyncState,
  hasSyncedBefore,
  startSync,
  stopSync,
  syncNow,
} from "../src/lib/sync/engine";
import type { Track } from "../src/types";

console.error = () => {};
console.warn = () => {};
console.info = () => {};

const track = (n: number): Track => ({
  id: `youtube:v${n}`, source: "youtube", sourceId: `v${n}`,
  title: `Song ${n}`, artist: `Artist ${n}`, durationMs: 200_000,
});
const cloudTrack = (n: number, at = 1000) => ({
  id: `youtube:v${n}`, source: "youtube", source_id: `v${n}`, title: `Song ${n}`,
  artist: "A", album: null, duration_ms: 1, thumbnail: null, added_at: 1, updated_at: at,
});
const cloudList = (over: object = {}) => ({
  id: "p1", name: "Spor", description: null, source: "local", source_url: null,
  created_at: 1, folder: null, style_json: '{"filters":["calm"]}', updated_at: 1000,
  deleted: 0, ...over,
});

beforeEach(() => {
  stopSync();
  resetDb();
  resetCloud();
});

test("aynı synced_at'li 900 satırın tamamı sayfalar arasında kaybolmadan gelir", async () => {
  seedCloud("tracks", Array.from({ length: 900 }, (_, i) => cloudTrack(i)), true);
  await firstSyncPushAll();
  assert.equal(rows("SELECT COUNT(*) n FROM tracks")[0].n, 900);
});

test("ilk senkron yönü seçilmeden hiçbir şey gönderilmez", async () => {
  await createPlaylist("Yerel");
  await syncNow();
  await startSync();
  assert.equal(cloudRows("playlists").length, 0);
  assert.equal(getSyncState().status, "off");
});

test("hesap değişince teraziler geçersiz, yön yeniden sorulur", async () => {
  await createPlaylist("Yerel");
  await firstSyncPushAll();
  assert.equal(await hasSyncedBefore(), true);
  cloud.userId = "u2";
  assert.equal(await hasSyncedBefore(), false);
  await firstSyncPushAll();
  assert.deepEqual(cloudRows("playlists").map((r) => r.user_id).sort(), ["u1", "u2"]);
});

test("sahip kaydı olmayan eski kurulum kesintisiz sürer", async () => {
  run("INSERT INTO sync_state VALUES ('tracks', '2025-01-01T00:00:00Z', 5)");
  assert.equal(await hasSyncedBefore(), true);
});

test("saati ileri cihazın satırı push damgasını geleceğe taşımaz", async () => {
  await firstSyncPushAll();
  const future = Date.now() + 5 * 3600_000;
  run(
    `INSERT INTO tracks (id, source, source_id, title, added_at, updated_at)
     VALUES ('youtube:f', 'youtube', 'f', 'Future', 1, ?)`, future
  );
  await syncNow("push");
  await createPlaylist("Sonradan");
  await ensureTrack(track(7));
  await syncNow("push");
  assert.ok(rows("SELECT last_pushed p FROM sync_state WHERE table_name = 'tracks'")[0].p <= Date.now());
  assert.ok(cloudRows("tracks").some((r) => r.id === "youtube:v7"));
});

test("kendi push'unun yankısı pull tetiklemez, yabancı satır yalnız kendi tablosunu çeker", async (t) => {
  await firstSyncPushAll();
  await startSync();
  await new Promise((r) => setTimeout(r, 30));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await createPlaylist("Yeni");
  await syncNow("push");
  const fire = (table: string, row: object) => {
    for (const l of cloud.changeListeners) if (l.table === table) l.fn({ new: row });
  };
  const settle = async () => {
    t.mock.timers.tick(5000);
    for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
  };
  const selects = () => cloud.requests.filter((r) => r.op === "select");
  cloud.requests = [];
  fire("playlists", cloudRows("playlists")[0]);
  await settle();
  assert.equal(selects().length, 0);
  fire("votes", { uid: "x", updated_at: 5 });
  await settle();
  assert.deepEqual([...new Set(selects().map((r) => r.table))], ["votes"]);
});

test("oy, sıralama ve geri alma silinmiş üyeliğin damgasını ilerletmez", async () => {
  const p = await createPlaylist("L");
  await addTrackToPlaylist(p.id, track(1));
  await addTrackToPlaylist(p.id, track(2));
  await removeTrackFromPlaylist(p.id, "youtube:v1");
  run("UPDATE playlist_tracks SET updated_at = 5 WHERE track_id = 'youtube:v1'");
  await voteTrack(p.id, "youtube:v1", 1);
  await undoVote(p.id, "youtube:v1");
  await reorderPlaylist(p.id, ["youtube:v2", "youtube:v1"]);
  await removeTrackFromPlaylist(p.id, "youtube:v1");
  const r = rows("SELECT deleted, updated_at FROM playlist_tracks WHERE track_id = 'youtube:v1'")[0];
  assert.deepEqual({ ...r }, { deleted: 1, updated_at: 5 });
});

test("silinen şarkı senkrondan geri gelmez", async () => {
  const p = await createPlaylist("L");
  await addTrackToPlaylist(p.id, track(1));
  await firstSyncPushAll();
  await new Promise((r) => setTimeout(r, 2));
  await removeTrackFromPlaylist(p.id, "youtube:v1");
  await syncNow();
  await syncNow();
  assert.equal(rows("SELECT deleted FROM playlist_tracks")[0].deleted, 1);
  assert.equal(cloudRows("playlist_tracks")[0].deleted, 1);
});

test("ensureTrack değişmeyen parçayı kirletmez ve albümü silmez", async () => {
  await ensureTrack({ ...track(1), album: "Albüm", thumbnail: "t.jpg" });
  run("UPDATE tracks SET updated_at = 5");
  await ensureTrack(track(1));
  const r = rows("SELECT album, thumbnail, updated_at FROM tracks")[0];
  assert.deepEqual({ ...r }, { album: "Albüm", thumbnail: "t.jpg", updated_at: 5 });
  await ensureTrack({ ...track(1), title: "Yeni ad" });
  assert.ok(rows("SELECT updated_at u FROM tracks")[0].u > 5);
});

test("yeni sütun push'tan önce buluttan dolar: ad değiştirmek tarzı silmez", async () => {
  seedCloud("playlists", [cloudList()]);
  // Eski istemci satırı tarz sütunu yokken almıştı.
  run(`INSERT INTO playlists (id, name, created_at, updated_at) VALUES ('p1', 'Spor', 1, 1000)`);
  run("INSERT INTO sync_state VALUES ('playlists', '2027-01-01T00:00:00Z', 1000)");
  await renamePlaylist("p1", "Spor 2");
  await syncNow();
  assert.equal(cloudRows("playlists")[0].name, "Spor 2");
  assert.equal(cloudRows("playlists")[0].style_json, '{"filters":["calm"]}');
  assert.equal(rows("SELECT style_json s FROM playlists")[0].s, '{"filters":["calm"]}');
});

test("'buluttan al' ağ koparsa yereli silmez, başarınca yerine koyar", async () => {
  const p = await createPlaylist("Yerel");
  await addTrackToPlaylist(p.id, track(1));
  cloud.offline = true;
  await assert.rejects(firstSyncPullReplace());
  assert.equal(rows("SELECT COUNT(*) n FROM playlist_tracks")[0].n, 1);
  cloud.offline = false;
  seedCloud("playlists", [cloudList()]);
  seedCloud("tracks", [cloudTrack(9)]);
  seedCloud("playlist_tracks", [
    { playlist_id: "p1", track_id: "youtube:v9", position: 0, added_at: 1, vote: 0, updated_at: 5, deleted: 0 },
  ]);
  await firstSyncPullReplace();
  assert.deepEqual(rows("SELECT id FROM playlists").map((r) => r.id), ["p1"]);
  assert.equal(rows("SELECT track_id t FROM playlist_tracks")[0].t, "youtube:v9");
});

test("yedek gidiş dönüş: geçmiş, tercihler, klasör ve tarz korunur; gizli anahtar girmez", async () => {
  const p = await createPlaylist("L");
  await addTrackToPlaylist(p.id, track(1));
  await voteTrack(p.id, "youtube:v1", 1);
  run("UPDATE playlists SET folder = 'K', style_json = '{}'");
  run(`INSERT INTO play_history (track_id, played_at, ms_played, hour, dow, uid, playlist_id, context)
       VALUES ('youtube:v1', 9, 5000, 1, 2, 'h1', ?, 'filter')`, p.id);
  run("INSERT INTO artist_prefs VALUES ('a', 2, 1, 1, 0, 'd')");
  run("INSERT INTO blocked_artists VALUES ('b', 1, 1, 0, 'd')");
  await setSetting("spotify.clientSecret", "GIZLI");
  await setSetting("appearance.theme", "dark");
  const json = await buildBackupJson();
  assert.ok(!json.includes("GIZLI"));
  assert.ok(json.includes("appearance.theme"));

  resetDb();
  await importBackup(json);
  await importBackup(json); // ikinci kez: çift kayıt yok
  assert.deepEqual(
    { ...rows("SELECT folder, style_json FROM playlists")[0] },
    { folder: "K", style_json: "{}" }
  );
  assert.deepEqual(
    rows("SELECT uid, playlist_id, context FROM play_history").map((r) => ({ ...r })),
    [{ uid: "h1", playlist_id: p.id, context: "filter" }]
  );
  assert.equal(rows("SELECT COUNT(*) n FROM votes")[0].n, 1);
  assert.equal(rows("SELECT weight w FROM artist_prefs")[0].w, 2);
  assert.equal(rows("SELECT COUNT(*) n FROM blocked_artists")[0].n, 1);
});

test("sunucuda olmayan yeni sütun ve tablo senkronu durdurmaz; gelince eksikler gönderilir", async () => {
  await ensureTrack(track(1));
  run(`INSERT INTO play_history (track_id, played_at, ms_played, hour, dow, uid, is_rec, seed_artist, updated_at)
       VALUES ('youtube:v1', 9, 5000, 1, 2, 'h1', 1, 'Tohum', 1000)`);
  run("INSERT INTO track_features VALUES ('youtube:v1', -10, 0.3, 1, 0.2, 1, 1000)");
  cloud.missing = { play_history: ["is_rec", "seed_artist"], track_features: ["*"] };
  await firstSyncPushAll();
  assert.equal(getSyncState().status, "idle");
  assert.equal(cloudRows("play_history").length, 1);
  assert.equal("is_rec" in cloudRows("play_history")[0], false);
  assert.equal(cloudRows("track_features").length, 0);

  cloud.missing = {}; // şema yenilendi
  run("UPDATE settings SET value = '0' WHERE key = 'sync.lastDeepPull'");
  await syncNow();
  assert.equal(cloudRows("play_history")[0].is_rec, 1);
  assert.equal(cloudRows("play_history")[0].seed_artist, "Tohum");
  assert.equal(cloudRows("track_features").length, 1);
});
