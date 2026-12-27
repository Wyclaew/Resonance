// Birden çok cihaz, saat farkı ve ağ kesintisi. Diğer cihaz, sahte buluta
// doğrudan yazılan satırlarla temsil edilir.
import "./fakes/env";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { cloud, cloudRows, resetCloud, seedCloud } from "./fakes/supabase";
import { resetDb, rows, run } from "./fakes/sql";
import { importBackup } from "../src/lib/backup";
import { buildBackupJson } from "../src/lib/backupExport";
import {
  addTrackToPlaylist,
  createPlaylist,
  ensureTrack,
  getPlaylistTracks,
  removeTrackFromPlaylist,
  renamePlaylist,
  reorderPlaylist,
  undoVote,
  voteTrack,
} from "../src/lib/playlists";
import {
  firstSyncPushAll,
  getSyncState,
  onRemoteApplied,
  startSync,
  stopSync,
  syncNow,
} from "../src/lib/sync/engine";
import { listRemoteQueues, publishDeviceQueue, shouldOfferQueue } from "../src/lib/deviceQueue";
import { setPlaylistStyle } from "../src/lib/playlistProfile";
import type { Track } from "../src/types";

console.error = () => {};
console.warn = () => {};
console.info = () => {};

const MIN = 60_000;
const track = (n: number): Track => ({
  id: `youtube:v${n}`, source: "youtube", sourceId: `v${n}`,
  title: `Song ${n}`, artist: `Artist ${n}`, durationMs: 200_000,
});
const settle = async (n = 40) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
const alive = (id: string): number =>
  rows("SELECT COUNT(*) n FROM playlist_tracks WHERE track_id = ? AND deleted = 0", id)[0].n;
const cloudLink = (id: string) => cloudRows("playlist_tracks").find((r) => r.track_id === id)!;

/** Diğer cihazın yazımı: sunucudaki "yeni kazanır" kuralı burada da geçerli. */
function otherDevice(table: string, key: Record<string, unknown>, patch: Record<string, unknown>) {
  const cur = cloudRows(table).find((r) => Object.entries(key).every(([k, v]) => r[k] === v));
  if (cur && !(Number(patch.updated_at) > Number(cur.updated_at))) return;
  cloud.tables.set(table, cloudRows(table).filter((r) => r !== cur));
  seedCloud(table, [{ ...cur, ...key, ...patch }]);
}

beforeEach(() => {
  stopSync();
  resetDb();
  resetCloud();
});

/** Üç şarkılı, iki cihazda da eşit bir liste; eklenme zamanı bir gün önce. */
async function sharedList(): Promise<string> {
  const p = await createPlaylist("Ortak");
  for (const n of [1, 2, 3]) await addTrackToPlaylist(p.id, track(n));
  const day = Date.now() - 24 * 60 * MIN;
  run("UPDATE playlist_tracks SET added_at = ?, updated_at = ?", day, day);
  await firstSyncPushAll();
  return p.id;
}

test("başka cihazda silinen şarkı, burada verilen oyla geri gelmez", async () => {
  const p = await sharedList();
  otherDevice("playlist_tracks", { track_id: "youtube:v1" }, { deleted: 1, updated_at: Date.now() - MIN });
  await voteTrack(p, "youtube:v1", 1); // bu cihaz silmeyi henüz görmedi
  await syncNow();
  assert.equal(alive("youtube:v1"), 0);
  assert.equal(cloudLink("youtube:v1").deleted, 1);
  assert.equal(rows("SELECT COUNT(*) n FROM votes WHERE deleted = 0")[0].n, 1); // oy durur
});

test("silme, başka cihazdaki sonraki sıralama düzeltmesine yenilmez", async () => {
  const p = await sharedList();
  await removeTrackFromPlaylist(p, "youtube:v1");
  await syncNow();
  // Diğer cihaz çevrimdışıyken sıraladı: satır canlı, damgası silmeden yeni.
  otherDevice("playlist_tracks", { track_id: "youtube:v1" }, { deleted: 0, position: 2, updated_at: Date.now() + 1 });
  await syncNow();
  assert.equal(alive("youtube:v1"), 0);
  await syncNow();
  assert.equal(cloudLink("youtube:v1").deleted, 1, "silme buluta yeniden yazılmalı");
});

test("çevrimdışı sıralama sonrası gelen eski silme yine uygulanır", async () => {
  const p = await sharedList();
  await reorderPlaylist(p, ["youtube:v3", "youtube:v2", "youtube:v1"]);
  otherDevice("playlist_tracks", { track_id: "youtube:v1" }, { deleted: 1, updated_at: Date.now() - MIN });
  await syncNow("pull");
  assert.equal(alive("youtube:v1"), 0);
  assert.equal(alive("youtube:v3"), 1);
});

test("silindikten sonra bilerek yeniden eklenen şarkı kalır", async () => {
  const p = await sharedList();
  await removeTrackFromPlaylist(p, "youtube:v1");
  await syncNow();
  const later = Date.now() + 5;
  otherDevice("playlist_tracks", { track_id: "youtube:v1" }, { deleted: 0, added_at: later, updated_at: later });
  await syncNow();
  assert.equal(alive("youtube:v1"), 1);
});

test("saati ileri cihazın eklediği şarkı burada silinebilir ve yeniden eklenebilir", async () => {
  const p = await sharedList();
  const ahead = Date.now() + 10 * MIN;
  otherDevice("playlist_tracks", { playlist_id: p, track_id: "youtube:v2" }, { added_at: ahead, updated_at: ahead });
  otherDevice("playlists", { id: p }, { name: "İleri", updated_at: ahead });
  await syncNow();
  await removeTrackFromPlaylist(p, "youtube:v2");
  await renamePlaylist(p, "Benim adım");
  await syncNow();
  await syncNow();
  assert.equal(alive("youtube:v2"), 0, "silme geri alındı");
  assert.equal(rows("SELECT name FROM playlists")[0].name, "Benim adım");
  await addTrackToPlaylist(p, track(2));
  const row = rows("SELECT added_at a, updated_at u FROM playlist_tracks WHERE track_id = 'youtube:v2'")[0];
  assert.ok(row.a > ahead && row.u > ahead, "yeniden ekleme silmeden yeni görünmeli");
});

test("iki cihazın eşzamanlı oyları toplanır, geri alma her yerde geçer", async () => {
  const p = await sharedList();
  await voteTrack(p, "youtube:v1", 1);
  seedCloud("votes", [{
    uid: "diger", track_id: "youtube:v1", playlist_id: null, value: 1,
    created_at: Date.now() - MIN, hour: 1, dow: 1, device_id: "d2", updated_at: Date.now() - MIN, deleted: 0,
  }]);
  await syncNow();
  assert.equal(rows("SELECT SUM(value) s FROM votes WHERE deleted = 0")[0].s, 2);
  await undoVote(p, "youtube:v1");
  await syncNow();
  assert.equal(cloudRows("votes").filter((r) => !r.deleted).length, 1);
  assert.equal(cloudRows("votes").find((r) => r.uid === "diger")!.deleted, 0);
});

test("tur yarıda kesilirse kalanı sonraki turda gider", async () => {
  await firstSyncPushAll();
  await createPlaylist("Uzun");
  for (let i = 0; i < 900; i++) await ensureTrack(track(i));
  // İlk yığından sonra ağ kopar.
  const real = cloud.requests.push.bind(cloud.requests);
  cloud.requests.push = (...r) => {
    if (r[0].table === "tracks" && r[0].op === "upsert" && cloudRows("tracks").length >= 400) cloud.offline = true;
    return real(...r);
  };
  await syncNow();
  assert.equal(getSyncState().status, "error");
  assert.equal(cloudRows("tracks").length, 400);
  cloud.requests = [];
  cloud.offline = false;
  await syncNow();
  assert.equal(cloudRows("tracks").length, 900);
  assert.equal(cloudRows("playlists").length, 1);
});

test("uzun çevrimdışı dönemden dönüş iki yönde eksiksizdir", async () => {
  await sharedList();
  cloud.offline = true;
  for (let i = 10; i < 40; i++) await ensureTrack(track(i));
  await syncNow();
  const old = Date.now() - 30 * 24 * 60 * MIN;
  seedCloud("tracks", Array.from({ length: 700 }, (_, i) => ({
    id: `youtube:c${i}`, source: "youtube", source_id: `c${i}`, title: `C ${i}`, artist: "A",
    album: null, duration_ms: 1, thumbnail: null, added_at: old, updated_at: old,
  })), true);
  cloud.offline = false;
  await syncNow();
  assert.equal(rows("SELECT COUNT(*) n FROM tracks")[0].n, 733);
  assert.equal(cloudRows("tracks").length, 733);
});

test("çevrimdışı açılışta oturum yoksa senkron, oturum gelince başlar", async () => {
  await sharedList();
  stopSync();
  cloud.userId = null; // jeton süresi dolmuş, ağ yok: istemci oturum vermez
  await startSync();
  assert.equal(getSyncState().status, "off");
  cloud.userId = "u1";
  await startSync(); // App, TOKEN_REFRESHED olayında çağırır
  await settle();
  assert.equal(getSyncState().status, "idle");
});

test("çalışırken düşen oturum geri gelince senkron beklemeden sürer", async () => {
  await sharedList();
  await startSync();
  await settle();
  cloud.userId = null;
  await syncNow();
  assert.equal(getSyncState().status, "off");
  cloud.userId = "u1";
  await startSync();
  await settle();
  assert.equal(getSyncState().status, "idle");
});

test("yedekten dönen oy buluttaki aslıyla çiftlenmez", async () => {
  const p = await sharedList();
  await voteTrack(p, "youtube:v1", 1);
  await syncNow();
  const json = await buildBackupJson();
  resetDb(); // uygulama verisi silindi: önce yedek, sonra hesap
  await importBackup(json);
  await firstSyncPushAll();
  assert.equal(rows("SELECT COUNT(*) n FROM votes WHERE deleted = 0")[0].n, 1);
});

test("yedek, bilinen parça adını bozmaz ve listeyi diriltirken silmeye yenilmez", async () => {
  const p = await sharedList();
  run("UPDATE tracks SET title = '' WHERE id = 'youtube:v1'");
  const json = await buildBackupJson();
  run("UPDATE tracks SET title = 'Gerçek ad' WHERE id = 'youtube:v1'");
  await removeTrackFromPlaylist(p, "youtube:v2");
  await syncNow();
  await importBackup(json);
  assert.equal(rows("SELECT title t FROM tracks WHERE id = 'youtube:v1'")[0].t, "Gerçek ad");
  await syncNow();
  await syncNow();
  assert.equal(alive("youtube:v2"), 1);
});

test("yedekten dönen şarkıyı, buluttan henüz gelmemiş eski silme geri almaz", async () => {
  await sharedList();
  const json = await buildBackupJson();
  otherDevice("playlist_tracks", { track_id: "youtube:v2" }, { deleted: 1, updated_at: Date.now() - MIN });
  await importBackup(json);
  await syncNow("pull"); // canlı bildirim, göndermeden önce gelebilir
  await syncNow();
  assert.equal(alive("youtube:v2"), 1);
  assert.equal(Number(cloudLink("youtube:v2").deleted), 0);
  // Silinmemiş üyeliğin eklenme zamanı yerinde kalır (zevk ve sıralama ona bakar).
  assert.ok(Number(cloudLink("youtube:v1").added_at) < Date.now() - 23 * 60 * MIN);
});

test("uzaktan gelen değişiklik, dinleyiciye yalnız değişen tabloları söyler", async () => {
  await sharedList();
  let seen: string[] = [];
  const off = onRemoteApplied((tables) => (seen = [...tables]));
  seedCloud("now_playing", [{
    device_id: "d2", device_name: "Android", track_id: "youtube:v1", source_id: "v1", title: "S",
    artist: "A", thumbnail: null, duration_ms: 1, position_ms: 1, playing: 1, updated_at: Date.now(), deleted: 0,
  }]);
  await syncNow("pull");
  off();
  assert.deepEqual(seen, ["now_playing"]);
});

test("listedeki 'eklenme' tarihi parçanın değil üyeliğindir", async () => {
  await ensureTrack({ ...track(1), addedAt: 5 });
  const p = await createPlaylist("L");
  await addTrackToPlaylist(p.id, track(1));
  assert.ok((await getPlaylistTracks(p.id))[0].addedAt! > 5);
});

test("değişmeyen kuyruk yeniden yazılmaz, sıradaki yer değişince yazılır", async () => {
  const queue = [1, 2].map((n) => ({ ...track(n), uid: `u${n}` }));
  const write = (index: number, pos: number) =>
    publishDeviceQueue("normal", queue, index, pos, null, [], []);
  const stamp = () => rows("SELECT updated_at u, queue_index i FROM device_queue")[0];
  await write(0, 0);
  run("UPDATE device_queue SET updated_at = 1");
  await write(0, 60_000);
  assert.equal(stamp().u, 1);
  await write(1, 0);
  assert.equal(stamp().i, 1);
  assert.ok(stamp().u > 1);
});

test("diğer cihazın kuyruğu canlı konumla gelir ve dinleme başına bir kez sorulur", async () => {
  const t0 = Date.now() - 60 * MIN;
  const put = (at: number) =>
    run(
      `INSERT INTO now_playing (device_id, device_name, track_id, position_ms, playing, updated_at, deleted)
       VALUES ('d2', 'Android', 'youtube:v1', 90000, 1, ?, 0)
       ON CONFLICT(device_id) DO UPDATE SET updated_at = excluded.updated_at`, at
    );
  run(
    `INSERT INTO device_queue (device_id, device_name, mode, queue_json, queue_index, position_ms, updated_at, deleted)
     VALUES ('d2', 'Android', 'normal', ?, 0, 0, ?, 0)`, JSON.stringify([track(1)]), t0
  );
  put(t0 + 1);
  const [first] = await listRemoteQueues();
  assert.equal(first.positionMs, 90_000);
  assert.equal(shouldOfferQueue(first), true);
  put(t0 + MIN); // çalmaya devam ediyor
  assert.equal(shouldOfferQueue((await listRemoteQueues())[0]), false);
  put(t0 + 50 * MIN); // uzun aradan sonra yeniden
  assert.equal(shouldOfferQueue((await listRemoteQueues())[0]), true);
});

test("liste tarzı, listeyi saati ileri bir cihaz yazmış olsa da kaybolmaz", async () => {
  const p = await createPlaylist("Tarz");
  const ahead = Date.now() + 3_600_000;
  run("UPDATE playlists SET updated_at = ? WHERE id = ?", ahead, p.id);
  await setPlaylistStyle(p.id, { filters: ["calm"], styles: [], isolate: true });
  assert.ok(rows("SELECT updated_at FROM playlists WHERE id = ?", p.id)[0].updated_at > ahead);
});
