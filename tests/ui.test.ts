import "./fakes/env";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { calls, countCalls, handlers } from "./fakes/tauri";
import { resetDb, rows } from "./fakes/sql";
import { loadPlayMode, parsePlayMode, savePlayMode } from "../src/lib/playMode";
import { belongsToArtist, moreFromArtist, pickArtistTracks } from "../src/lib/artistTracks";
import { isSyncedSetting } from "../src/lib/sync/engine";
import type { Track } from "../src/types";

const track = (id: string, title: string, artist: string): Track => ({
  id: `youtube:${id}`,
  source: "youtube",
  sourceId: id,
  title,
  artist,
  durationMs: 200_000,
});

beforeEach(() => {
  resetDb();
  calls.length = 0;
  for (const k of Object.keys(handlers)) delete handlers[k];
});

test("oynatma türü liste başına hatırlanır ve senkron damgası taşır", async () => {
  assert.equal(await loadPlayMode("a"), "ordered");
  await savePlayMode("a", "smart");
  await savePlayMode("b", "shuffle");
  await savePlayMode("a", "shuffle");
  await savePlayMode("a", "smart");
  assert.equal(await loadPlayMode("a"), "smart");
  assert.equal(await loadPlayMode("b"), "shuffle");
  const [row] = rows("SELECT * FROM settings WHERE key = 'playlist.playMode.a'");
  assert.ok(row.updated_at > 0 && row.device_id);
  assert.ok(isSyncedSetting(row.key));
  assert.equal(parsePlayMode("bilinmeyen"), "ordered");
});

test("sanatçıya ait olmayan sonuçlar elenir", () => {
  const yes = [
    track("1", "Song", "Queen - Topic"),
    track("2", "Queen - Other Song", "Some Channel"),
    track("3", "Duet", "Someone & Queen"),
  ];
  const no = [
    track("4", "Dancing Queen", "ABBA"),
    track("5", "Song", "Queen Tribute Band"),
    track("6", "Song by Queen", "Cover Channel"),
  ];
  for (const t of yes) assert.ok(belongsToArtist(t, "Queen"), t.title);
  for (const t of no) assert.ok(!belongsToArtist(t, "Queen"), t.title);
});

test("bilinen parça ve onun başka yüklemesi yeniden gösterilmez", () => {
  const known = [track("k", "First Light", "Queen")];
  const found = [
    known[0],
    track("k2", "Queen - First Light (Official Video)", "Queen"),
    track("n", "Second Wave", "Queen"),
    track("n2", "Second Wave", "Queen"),
  ];
  assert.deepEqual(
    pickArtistTracks(found, "Queen", known).map((t) => t.sourceId),
    ["n"]
  );
});

test("ağ yokken bölüm boş kalır, ağ dönünce yeniden denenir", async () => {
  const known = [track("k", "First Light", "Net Artist")];
  const offline = () => {
    throw new Error("network");
  };
  handlers.search_youtube = offline;
  handlers.music_radio = offline;
  assert.deepEqual(await moreFromArtist("Net Artist", known), []);
  handlers.search_youtube = () => [track("n", "Second Wave", "Net Artist")];
  handlers.music_radio = () => [track("r", "Third Rail", "Net Artist"), track("x", "Else", "Other")];
  const more = await moreFromArtist("Net Artist", known);
  assert.deepEqual(more.map((t) => t.sourceId), ["n", "r"]);
  const before = countCalls("search_youtube");
  await moreFromArtist("Net Artist", known);
  assert.equal(countCalls("search_youtube"), before);
});

test("alt bardaki karışık düğmesi listenin türünü hatırlatır, Keşfet'te yazmaz", async () => {
  const { usePlayerStore } = await import("../src/store/usePlayerStore");
  const item = {
    id: "youtube:x", source: "youtube" as const, sourceId: "x", title: "X", artist: "X",
    durationMs: 1000, uid: "x", playlistId: "liste-c",
  };
  usePlayerStore.setState({ queue: [item], queueIndex: 0, current: item, shuffleMode: "off" });
  usePlayerStore.getState().cycleShuffle();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await loadPlayMode("liste-c"), "shuffle");
  const other = { ...item, playlistId: "smart:night" };
  usePlayerStore.setState({ current: other, shuffleMode: "off" });
  usePlayerStore.getState().cycleShuffle();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rows("SELECT 1 FROM settings WHERE key = 'playlist.playMode.smart:night'").length, 0);
});
