import { goOnline, net } from "./fakes/env";
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { calls, countCalls, emitEvent, handlers, lastCall } from "./fakes/tauri";
import { resetDb, rows, run } from "./fakes/sql";
import { initPlayer, usePlayerStore as player } from "../src/store/usePlayerStore";
import { useAppStore } from "../src/store/useAppStore";
import { useSettingsStore } from "../src/store/useSettingsStore";
import { useToastStore } from "../src/store/useToastStore";
import { feedQueue } from "../src/store/player/feed";
import { blockArtist, unblockArtist } from "../src/lib/blocked";
import { bumpTasteEpoch } from "../src/lib/tasteParams";
import type { Track } from "../src/types";

mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
console.error = () => {};
console.warn = () => {};

const track = (n: number | string): Track => ({
  id: `youtube:v${n}`,
  source: "youtube",
  sourceId: `v${n}`,
  title: `Song ${n}`,
  artist: `Artist ${n}`,
  durationMs: 200_000,
});
const st = () => player.getState();

/** Zamanı küçük adımlarla ilerletir; aradaki promise'ler de çözülür. */
async function wait(ms: number): Promise<void> {
  const step = 100;
  for (let t = 0; t < ms; t += step) {
    mock.timers.tick(step);
    for (let i = 0; i < 12; i++) await Promise.resolve();
    await new Promise((r) => setImmediate(r));
  }
}
const loadId = (): number => lastCall("play_track")?.input.loadId ?? -1;
function tick(positionMs: number, over: object = {}): void {
  emitEvent("playback-tick", {
    position_ms: positionMs,
    duration_ms: 200_000,
    playing: true,
    paused: false,
    load_id: loadId(),
    ...over,
  });
}
async function finishTrack(): Promise<void> {
  tick(199_000);
  emitEvent("track-ended", loadId());
  await wait(300);
}

await initPlayer();
beforeEach(async () => {
  st().pause();
  await wait(1000);
  resetDb();
  net.onLine = true;
  for (const k of Object.keys(handlers)) delete handlers[k];
  handlers.music_genre_pool = () => []; // geçmişi boş oturumda başlangıç havuzu istenir
  useAppStore.setState({ idle: false });
  useSettingsStore.setState({
    queueEndBehavior: "recommend",
    recEnabled: true,
    recYouTube: true,
    recLibrary: false,
    crossfadeSeconds: 0,
  });
  player.setState({
    queue: [],
    queueIndex: -1,
    current: null,
    status: "idle",
    repeat: "off",
    shuffleMode: "off",
    radioActive: false,
    radioPlaylistId: null,
    sleepAfterTrack: false,
    skippedRecIds: new Set(),
    error: null,
  });
  calls.length = 0;
});

let radioSerial = 0;
/** Radyo her çağrıda yeni, "şarkı gibi" parçalar versin. */
function radioWorks(): void {
  handlers.music_radio = () =>
    Array.from({ length: 30 }, () => track(`rec${radioSerial++}`));
}
function giveListeningHistory(): void {
  for (let i = 0; i < 6; i++) {
    run(
      `INSERT INTO tracks (id, source, source_id, title, artist, duration_ms, added_at, updated_at)
       VALUES (?, 'youtube', ?, ?, ?, 200000, 1, 1)`,
      `youtube:h${i}`, `h${i}`, `Liked ${i}`, `Fav ${i}`
    );
    run(
      `INSERT INTO votes (track_id, value, created_at, hour, dow, uid, updated_at)
       VALUES (?, 1, ?, 1, 1, ?, 1)`,
      `youtube:h${i}`, Date.now() - 1000, `vote${i}`
    );
  }
}

test("kuyruk bitince öneriyle sürer, 'loading'de kalmaz", async () => {
  radioWorks();
  giveListeningHistory();
  st().playNow(track(1), [track(1)]);
  await wait(400);
  tick(1000);
  await finishTrack();
  await wait(2000);
  assert.ok(st().queue.length > 1, "öneri eklenmedi");
  assert.equal(st().queueIndex, 1);
  assert.equal(lastCall("play_track").input.trackId, st().current!.id);
});

test("ambiyans ekranı açıkken de beslenir", async () => {
  radioWorks();
  giveListeningHistory();
  useAppStore.setState({ idle: true });
  st().playNow(track(1), [track(1)]);
  await wait(400);
  await finishTrack();
  await wait(2000);
  assert.equal(st().queueIndex, 1);
});

test("öneri yoksa listenin başına döner", async () => {
  handlers.music_radio = () => [];
  st().playNow(track(2), [track(1), track(2)], "list-1");
  await wait(400);
  await finishTrack();
  await wait(90_000);
  assert.equal(st().queueIndex, 0);
  assert.equal(st().current!.id, "youtube:v1");
});

test("'kuyruk bitince dur' ayarı gerçekten durdurur", async () => {
  useSettingsStore.setState({ queueEndBehavior: "stop" });
  st().playNow(track(1), [track(1)]);
  await wait(400);
  await finishTrack();
  await wait(5000);
  assert.equal(st().status, "idle");
  assert.equal(countCalls("play_track"), 1);
});

test("eski parçanın bitişi ve tick'i yeni seçimi atlatmaz", async () => {
  st().playNow(track(1), [track(1), track(2), track(3)]);
  await wait(400);
  tick(5000);
  const old = loadId();
  st().next();
  emitEvent("track-ended", old);
  tick(6000, { load_id: old });
  await wait(400);
  assert.equal(st().queueIndex, 1);
  assert.equal(st().positionMs, 0);
  assert.equal(st().status, "loading");
});

test("çalınamayan parça atlanır ama zevke sinyal yazmaz", async () => {
  handlers.play_track = (a) => {
    if (a.input.sourceId === "v1") throw new Error("indirilemedi");
  };
  st().playNow(track(1), [track(1), track(2)]);
  await wait(800);
  assert.equal(st().current!.id, "youtube:v2");
  assert.equal(rows("SELECT * FROM play_history").length, 0);
  assert.equal(st().skippedRecIds.size, 0);
});

test("yükleme zaman aşımı duraklatmaz, sıradakine geçer", async () => {
  handlers.play_track = (a) =>
    a.input.sourceId === "v1" ? new Promise(() => {}) : undefined;
  st().playNow(track(1), [track(1), track(2)]);
  await wait(46_000);
  assert.equal(st().current!.id, "youtube:v2");
});

test("ağ yokken bekler, dönünce kendisi sürer; kuyruk boşa harcanmaz", async () => {
  net.onLine = false;
  handlers.play_track = () => {
    if (!net.onLine) throw new Error("ağ yok");
  };
  handlers.is_cached = () => false;
  st().playNow(track(1), [track(1), track(2), track(3)]);
  await wait(4000);
  assert.equal(st().current!.id, "youtube:v1");
  assert.equal(st().status, "loading");
  const before = countCalls("play_track");
  await wait(25_000);
  assert.ok(countCalls("play_track") > before, "aralıklarla denemedi");
  const tries = countCalls("play_track");
  goOnline();
  await wait(1000);
  assert.equal(countCalls("play_track"), tries + 1);
  tick(500);
  assert.equal(st().status, "playing");
});

test("ağ yokken diskteki parça çalınır", async () => {
  net.onLine = false;
  handlers.play_track = (a) => {
    if (a.input.sourceId !== "v3") throw new Error("ağ yok");
  };
  handlers.is_cached = (a) => a.sourceId === "v3";
  st().playNow(track(1), [track(1), track(2), track(3)]);
  await wait(1500);
  assert.equal(st().current!.id, "youtube:v3");
});

test("ağ yokken diskte olmayan parça için indirme hiç denenmez, eldekine hemen geçilir", async () => {
  net.onLine = false;
  handlers.play_track = () => new Promise(() => {}); // indirme yolu 45 sn cevap vermez
  handlers.is_cached = (a) => a.sourceId === "v3";
  st().playNow(track(1), [track(1), track(2), track(3)]);
  await wait(1000);
  assert.equal(st().current!.id, "youtube:v3");
  assert.deepEqual(calls.filter((c) => c.cmd === "play_track").map((c) => c.args.input.sourceId), ["v3"]);
});

test("ağ yokken yeni Keşfet partisi kurmaya çalışmaz, çalanı bozmaz", async () => {
  st().playNow(track(1), [track(1)]);
  await wait(300);
  tick(500);
  net.onLine = false;
  calls.length = 0;
  await st().changeStyle();
  await st().startDiscovery({ force: true });
  assert.equal(countCalls("music_radio"), 0);
  assert.equal(st().status, "playing");
  assert.equal(st().current!.id, "youtube:v1");
});

test("ağ beklenirken kullanıcı durdurursa ağ dönünce başlamaz", async () => {
  net.onLine = false;
  handlers.play_track = () => {
    throw new Error("ağ yok");
  };
  handlers.is_cached = () => false;
  st().playNow(track(1), [track(1)]);
  await wait(2000);
  st().toggle();
  assert.equal(st().status, "paused");
  const n = countCalls("play_track");
  goOnline();
  await wait(70_000);
  assert.equal(countCalls("play_track"), n);
});

test("medya 'pause' tuşu duraklatılmış müziği başlatmaz", async () => {
  st().playNow(track(1), [track(1)]);
  await wait(400);
  tick(1000);
  emitEvent("media-control", "pause");
  assert.equal(st().status, "paused");
  emitEvent("media-control", "pause");
  assert.equal(st().status, "paused");
  assert.equal(countCalls("audio_play"), 0);
  emitEvent("media-control", "play");
  assert.equal(st().status, "playing");
});

test("yüklenirken duraklatılan parça kendiliğinden başlamaz", async () => {
  let done = () => {};
  handlers.play_track = () => new Promise<void>((r) => (done = r));
  st().playNow(track(1), [track(1)]);
  await wait(400);
  st().pause();
  done();
  await wait(300);
  tick(0, { playing: false, paused: true });
  assert.equal(st().status, "paused");
  st().toggle();
  assert.equal(countCalls("play_track"), 1);
  assert.equal(countCalls("audio_play"), 1);
});

test("kaldığın yerden devam: konum tick'le sıfırlanmaz, sarılan yer korunur", async () => {
  st().restoreState(track(1), 90_000);
  tick(0, { playing: false, load_id: 0 });
  assert.equal(st().positionMs, 90_000);
  st().seek(120_000);
  st().toggle();
  await wait(400);
  assert.equal(lastCall("play_track").input.resumeMs, 120_000);
});

test("kazanç yükleme komutuyla gider, ölçülmemiş parça ortancayı alır", async () => {
  for (let i = 0; i < 9; i++) {
    run("INSERT INTO track_loudness VALUES (?, ?, -8, ?)", `youtube:m${i}`, -20, i);
  }
  run("INSERT INTO track_loudness VALUES ('youtube:v2', -8, -1, 99)");
  st().playNow(track(1), [track(1), track(2)]);
  await wait(400);
  assert.ok(Math.abs(lastCall("play_track").input.gain - 10 ** (6 / 20)) < 1e-6);
  st().next();
  await wait(400);
  assert.ok(Math.abs(lastCall("play_track").input.gain - 10 ** (-6 / 20)) < 1e-6);
  assert.equal(countCalls("audio_set_volume"), 0);
});

test("uzun Keşfet kuyruğu pencerelenerek ve yalnız değişince kaydedilir", async () => {
  const queue = Array.from({ length: 500 }, (_, i) => ({ ...track(i), uid: `u${i}` }));
  st().restoreDiscovery({ queue, queueIndex: 300, seedArtists: [], positionMs: 0 });
  st().toggle();
  await wait(400);
  for (let i = 1; i <= 100; i++) {
    tick(i * 250);
    await wait(300);
  }
  const saved = rows("SELECT value FROM settings WHERE key = 'playback.resumeState'")[0];
  const state = JSON.parse(saved.value);
  assert.equal(state.queue.length, 101);
  assert.equal(state.queue[state.queueIndex].id, "youtube:v300");
  const pos = rows("SELECT value FROM settings WHERE key = 'playback.resumePosition'")[0];
  assert.ok(JSON.parse(pos.value).ms > 15_000);
});

test("ağ yokken önden hazırlık süreç açmaz, bağlantı gelince sürer", async () => {
  useSettingsStore.setState({ prefetchEnabled: true });
  net.onLine = false;
  handlers.is_cached = () => true;
  calls.length = 0;
  st().playNow(track(1), [track(1), track(2), track(3)]);
  await wait(500);
  tick(500);
  await wait(4000);
  assert.equal(st().status, "playing");
  assert.equal(countCalls("prefetch_audio") + countCalls("prewarm_urls"), 0);
  goOnline();
  await wait(500);
  assert.ok(countCalls("prefetch_audio") > 0);
});

test("sıradaki şarkının hazırlığı kısa kopmadan sonra yeniden denenir, sınırsız değil", async () => {
  useSettingsStore.setState({ prefetchEnabled: true });
  const tries = () => calls.filter((c) => c.cmd === "prefetch_audio" && c.args.sourceId === "v2").length;
  let broken = true;
  handlers.prefetch_audio = () => {
    if (broken) throw new Error("bağlantı koptu");
  };
  calls.length = 0;
  st().playNow(track(1), [track(1), track(2), track(3)]);
  await wait(2500);
  tick(1000);
  assert.equal(tries(), 1);
  broken = false;
  await wait(21_000);
  assert.equal(tries(), 2);
  await wait(60_000);
  assert.equal(tries(), 2); // hazır olunca durur

  broken = true;
  calls.length = 0;
  st().playNow(track(1), [track(1), track(2)]);
  await wait(120_000);
  assert.equal(tries(), 4); // ilk deneme + 3
});

/** Keşfet'i sahte radyoyla kurar; dönen: çalan parça. */
async function startDiscover(): Promise<void> {
  radioWorks();
  giveListeningHistory();
  await st().startDiscovery({ force: true });
  await wait(500);
}
const offers = () => useToastStore.getState().toasts.filter((x) => x.action?.label === "Başka tarz");

test("üst üste iki geçiş yalnız teklif çıkarır; kabul edilince çalan kalır, geri alınabilir", async () => {
  await startDiscover();
  const before = st().queue.map((q) => q.uid);
  for (let i = 0; i < 2; i++) {
    tick(6000);
    st().next();
    await wait(400);
  }
  assert.equal(offers().length, 1);
  // Kendiliğinden DEĞİŞTİRİLMEZ: aynı şarkılar durur, hemen sıradakiler yerindedir.
  assert.ok(before.every((u) => uids().includes(u)));
  assert.deepEqual(uids().slice(0, 6), before.slice(0, 6));

  const playing = st().current!.uid;
  const loads = countCalls("play_track");
  const ahead = st().queue.slice(st().queueIndex + 1).map((q) => q.uid);
  await st().changeStyle();
  await wait(400);
  assert.equal(st().current!.uid, playing);
  assert.equal(countCalls("play_track"), loads); // çalan yeniden yüklenmez
  const changed = st().queue.slice(st().queueIndex + 1).map((q) => q.uid);
  assert.ok(changed.length > 5);
  assert.ok(changed.every((u) => !ahead.includes(u)));

  useToastStore.getState().toasts.at(-1)!.action!.fn();
  assert.deepEqual(st().queue.slice(st().queueIndex + 1).map((q) => q.uid), ahead);
});

test("arada tutan şarkı seriyi bozar, teklif çıkmaz", async () => {
  await wait(3_600_000 / 60); // önceki testin bildirimi kapansın
  await startDiscover();
  for (const ms of [6000, 190_000, 6000]) {
    tick(ms);
    st().next();
    await wait(400);
  }
  assert.equal(offers().length, 0);
});

test("ağ yokken Keşfet diskteki şarkılardan kurulur, radyo denenmez", async () => {
  giveListeningHistory();
  ["Kıyı", "Pusula", "Fener", "Vapur"].forEach((name, i) =>
    run("UPDATE tracks SET title = ? WHERE source_id = ?", name, `h${i}`));
  net.onLine = false;
  handlers.cache_files = () => ["h0", "h1", "h2", "h3"].map((sourceId) => ({ sourceId, bytes: 1 }));
  handlers.is_cached = (a: { sourceId: string }) => a.sourceId !== "h3"; // yarım kalmış indirme
  calls.length = 0;
  await st().startDiscovery({ force: true });
  await wait(1000);
  assert.deepEqual(st().queue.map((q) => q.sourceId).sort(), ["h0", "h1", "h2"]);
  assert.equal(st().radioPlaylistId, "__discovery__");
  assert.equal(countCalls("music_radio"), 0);
  assert.equal(rows("SELECT COUNT(*) n FROM recommendation_history")[0].n, 0);
  assert.equal(lastCall("play_track").input.trackId, st().current!.id);

  // Filtre türü garanti eder; diskte tür bilinmediği için tahmin edilmez.
  st().setDiscoveryFilters(["rock"]);
  const kept = st().current!.uid;
  await st().startDiscovery({ force: true });
  assert.equal(st().current!.uid, kept);
  st().setDiscoveryFilters([]);
});

test("kuyruk sonunda öneri beklenirken duraklatma ve yeni seçim geçerlidir", async () => {
  giveListeningHistory();
  let release = () => {};
  const slow = () => new Promise((r) => (release = () => r([track("late1"), track("late2")])));
  for (const act of ["pause", "pick"] as const) {
    handlers.music_radio = slow;
    st().playNow(track(1), [track(1)]);
    await wait(400);
    await finishTrack();
    calls.length = 0;
    if (act === "pause") st().pause();
    else st().playNow(track(9), [track(9), track(8)]);
    release();
    await wait(1500);
    assert.equal(st().current!.id, act === "pause" ? "youtube:v1" : "youtube:v9");
    assert.equal(countCalls("play_track"), act === "pause" ? 0 : 1);
  }
});

test("çevrimdışı Keşfet'e çift basış karışımı bir kez kurar", async () => {
  giveListeningHistory();
  net.onLine = false;
  handlers.cache_files = () => [{ sourceId: "h0", bytes: 1 }];
  handlers.is_cached = () => true;
  calls.length = 0;
  void st().startDiscovery({ force: true });
  void st().startDiscovery({ force: true });
  await wait(1000);
  assert.equal(countCalls("cache_files"), 1);
  assert.equal(countCalls("play_track"), 1);
  assert.equal(st().discovering, false);
});

const uids = () => st().queue.map((q) => q.uid);
const upcoming = () => st().queue.slice(st().queueIndex + 1);
const recorded = () => rows("SELECT COUNT(*) n FROM recommendation_history")[0].n;
/** Radyoyu bekletir; dönen işlev bekleyen bütün istekleri cevaplar. */
function holdRadio(): () => void {
  const waiting: (() => void)[] = [];
  handlers.music_radio = () =>
    new Promise((r) =>
      waiting.push(() => r(Array.from({ length: 30 }, () => track(`rec${radioSerial++}`))))
    );
  return () => waiting.splice(0).forEach((f) => f());
}
/** Sorgular (radyodan önce ve sonra) bitsin diye birkaç kez salar. */
async function settle(release: () => void): Promise<void> {
  for (let i = 0; i < 5; i++) {
    release();
    await wait(500);
  }
}

test("tarz değişimini geri almak elle eklenen şarkıyı iki kez sıraya koymaz", async () => {
  await startDiscover();
  st().playNext(track("own1"));
  st().addToQueue(track("own2"));
  await st().changeStyle();
  const undo = useToastStore.getState().toasts.at(-1)!.action!.fn;
  tick(60_000);
  st().next(); // own1 çalmaya başlar
  await wait(400);
  assert.equal(st().current!.id, "youtube:vown1");
  const own2 = upcoming().find((q) => q.id === "youtube:vown2")!;
  st().removeFromQueue(own2.uid);
  undo();
  assert.equal(new Set(uids()).size, uids().length);
  assert.ok(!upcoming().some((q) => q.userQueued)); // çalınan tekrar gelmez, silinen dönmez
});

test("çevrimdışı karışım kurulurken seçilen şarkı ezilmez", async () => {
  giveListeningHistory();
  net.onLine = false;
  let release = () => {};
  handlers.cache_files = () =>
    new Promise((r) => (release = () => r([{ sourceId: "h0", bytes: 1 }])));
  handlers.is_cached = () => true;
  void st().startDiscovery({ force: true });
  await wait(300);
  st().playNow(track(5), [track(5)]);
  release();
  await wait(1000);
  assert.equal(st().current!.id, "youtube:v5");
  assert.equal(st().discovering, false);
});

test("hazırlanan keşif, o arada seçilen şarkıyı ezmez ve geçmişe yazılmaz", async () => {
  await startDiscover();
  st().setDiscoveryFilters([]); // hazır partiyi at: radyo gerçekten beklensin
  const release = holdRadio();
  const n = recorded();
  void st().startDiscovery({ force: true });
  await wait(300);
  assert.equal(st().discovering, true);
  st().playNow(track(7), [track(7)]);
  await settle(release);
  assert.equal(st().current!.id, "youtube:v7");
  assert.equal(recorded(), n);
  assert.equal(st().discovering, false);
});

test("hazırlanan yeni tarz, o arada yüklenen Keşfet kuyruğunu ezmez", async () => {
  await startDiscover();
  const release = holdRadio();
  const n = recorded();
  void st().changeStyle();
  await wait(300);
  // Başka cihazın Keşfet kuyruğu: radyo kimliği AYNI, kuyruk farklı.
  st().restoreDiscovery({
    queue: st().queue.slice(0, 2),
    queueIndex: 0,
    positionMs: 0,
    seedArtists: [],
    filters: [],
  } as never);
  const kept = uids();
  await settle(release);
  assert.deepEqual(uids(), kept);
  assert.equal(recorded(), n);
  assert.equal(st().discovering, false);
});

test("eski tarzın geç biten beslemesi yeni sıraya karışmaz", async () => {
  await startDiscover();
  const release = holdRadio();
  const asked = countCalls("music_radio");
  // Kuyruğu azalt: arka plan beslemesi eski tarzla başlasın.
  player.setState((x) => ({ queue: x.queue.slice(0, x.queueIndex + 3) }));
  tick(60_000);
  st().next();
  await wait(300);
  assert.ok(countCalls("music_radio") > asked, "besleme başlamış olmalı");
  const tail = st().queue.at(-1)!;
  st().restoreDiscovery({
    queue: [st().current!, tail],
    queueIndex: 0,
    positionMs: 0,
    seedArtists: [],
    filters: [],
  } as never);
  const kept = uids();
  const n = recorded();
  await settle(release);
  assert.deepEqual(uids(), kept);
  assert.equal(recorded(), n);
});

test("engellenen sanatçı başka kanaldan da çevrimdışı karışıma girmez", async () => {
  giveListeningHistory();
  run("UPDATE tracks SET title = 'Can Koç - Fener', artist = 'netd müzik' WHERE source_id = 'h0'");
  await blockArtist("Can Koç");
  net.onLine = false;
  handlers.cache_files = () => ["h0", "h1"].map((sourceId) => ({ sourceId, bytes: 1 }));
  handlers.is_cached = () => true;
  await st().startDiscovery({ force: true });
  await wait(500);
  assert.deepEqual(st().queue.map((q) => q.sourceId), ["h1"]);
  await unblockArtist("Can Koç");
});

/** Çalan şarkı ve `n` bekleyen öneri; `sour` olanların sanatçısı eksi oylu, ötekilerinki artı oylu. */
async function waitingQueue(n: number, sour: (i: number) => boolean, over: (i: number) => object = () => ({})) {
  await startDiscover();
  for (let i = 0; i < n; i++) {
    run(
      `INSERT INTO tracks (id, source, source_id, title, artist, duration_ms, added_at, updated_at)
       VALUES (?, 'youtube', ?, ?, ?, 200000, 1, 1)`,
      `youtube:v${i}`, `v${i}`, `Voted ${i}`, `Waiting ${i}`
    );
    for (let k = 0; k < 3; k++) {
      run(
        `INSERT INTO votes (track_id, value, created_at, hour, dow, uid, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1)`,
        `youtube:v${i}`, sour(i) ? -1 : 1, Date.now() - 1000, new Date().getHours(), new Date().getDay(), `w${i}-${k}`
      );
    }
  }
  const waiting = Array.from({ length: n }, (_, i) => ({
    ...track(`wait${i}`), artist: `Waiting ${i}`, uid: `wait${i}`, playlistId: "__discovery__",
    isRecommendation: true, recSource: "youtube" as const, seedArtist: `Seed ${i % 4}`, ...over(i),
  }));
  bumpTasteEpoch();
  player.setState((x) => ({ queue: [x.queue[x.queueIndex], ...waiting] as never, queueIndex: 0 }));
}
const waitingUids = () => uids().filter((u) => u.startsWith("wait"));

test("besleme bekleyen önerileri güncel zevke göre dizer; yakındakiler ve şarkı seti aynı kalır", async () => {
  await waitingQueue(16, (i) => i < 11);
  const before = waitingUids();
  assert.ok((await feedQueue()) > 0);
  const after = waitingUids();
  assert.deepEqual(after.slice(0, 5), before.slice(0, 5), "hemen sıradaki beş şarkı oynamaz");
  assert.deepEqual([...after].sort(), [...before].sort(), "şarkı eklenmez, kaybolmaz");
  const place = (from: number, to: number) => {
    const at = before.slice(from, to).map((u) => uids().indexOf(u));
    return at.reduce((a, b) => a + b, 0) / at.length;
  };
  assert.ok(place(11, 16) < place(5, 11), "sevilen sanatçılar sevilmeyenlerin önüne geçmeli");
});

test("elle eklenen, taşınan ve yoklama şarkıları yeniden dizilirken yerinde kalır", async () => {
  await waitingQueue(16, (i) => i < 11, (i) => (i === 8 ? { userQueued: true } : i === 10 ? { isProbe: true } : {}));
  st().moveInQueue(13, 7);
  const before = uids();
  await feedQueue();
  for (const i of [7, 10, 12]) assert.equal(uids()[i], before[i]);
  assert.notDeepEqual(uids().slice(0, 17), before);
});

test("filtreli Keşfet ve kilitli tarz yeniden dizilmez", async () => {
  for (const over of [{ discoveryFilters: ["rock"] }, { lockedSeedArtist: "Seed 1" }]) {
    await waitingQueue(16, (i) => i < 11);
    handlers.music_genre_pool = () => Array.from({ length: 30 }, () => track(`pool${radioSerial++}`));
    player.setState(over as never);
    const before = uids();
    assert.ok((await feedQueue()) > 0);
    assert.deepEqual(uids().slice(0, before.length), before);
    player.setState({ discoveryFilters: [], lockedSeedArtist: null });
    resetDb();
  }
});

const listens = () => rows("SELECT track_id, context, is_rec, ms_played, played_at, hour, updated_at FROM play_history ORDER BY id");

test("dinleme, şarkıyı getiren filtreyle yazılır; çıkıştaki filtreyle değil", async () => {
  await startDiscover();
  tick(60_000);
  st().setDiscoveryFilters(["rock"]); // filtre seçildi, şarkı filtresiz gelmişti
  handlers.music_genre_pool = () => Array.from({ length: 30 }, () => track(`pool${radioSerial++}`));
  await st().startDiscovery({ force: true });
  await wait(400);
  assert.deepEqual(listens().map((r) => r.context), [null]);
  tick(60_000);
  st().setDiscoveryFilters([]); // tersi: filtrenin şarkısı filtre kalkınca çıkar
  st().next();
  await wait(400);
  assert.deepEqual(listens().map((r) => r.context), [null, "filter"]);
});

test("filtreli Keşfet'te elle açılan şarkı filtre dinlemesi sayılmaz", async () => {
  st().setDiscoveryFilters(["rock"]);
  handlers.music_genre_pool = () => Array.from({ length: 30 }, () => track(`pool${radioSerial++}`));
  radioWorks();
  await st().startDiscovery({ force: true });
  await wait(400);
  st().playNext(track("mine"));
  await wait(200);
  st().next();
  await wait(400);
  tick(150_000);
  st().next();
  await wait(400);
  const mine = listens().find((r) => r.track_id === "youtube:vmine")!;
  assert.equal(mine.context, null);
  assert.equal(mine.is_rec, 0);
  st().setDiscoveryFilters([]);
});

test("gece duraklatılıp sabah geçilen şarkı gecenin dinlemesidir, buluta yine çıkar", async () => {
  st().playNow(track("night"), [track("night"), track("day")]);
  await wait(400);
  tick(150_000);
  const night = Date.now();
  st().pause();
  mock.timers.setTime(night + 9 * 3_600_000);
  st().next();
  await wait(400);
  const [r] = listens();
  assert.ok(Math.abs(r.played_at - night) < 1000);
  assert.equal(r.hour, new Date(night).getHours());
  assert.ok(r.updated_at >= night + 9 * 3_600_000);
});

test("başka cihazın sırası devralınınca buradaki dinleme yazılır, çalmayan şarkı yazılmaz", async () => {
  st().playNow(track("here"), [track("here")]);
  await wait(400);
  tick(150_000);
  const queue = ["far1", "far2"].map((n) => ({ ...track(n), uid: n }));
  st().restoreQueue(queue, 0, 90_000);
  await wait(400);
  assert.deepEqual(listens().map((r) => r.track_id), ["youtube:vhere"]);
  st().jumpTo(1);
  await wait(400);
  assert.deepEqual(listens().map((r) => r.track_id), ["youtube:vhere"]);
});

test("filtre seçilip parti gelmeden kapanınca bekleyen filtresiz şarkılar filtreli sayılmaz", async () => {
  await startDiscover();
  const queue = JSON.parse(JSON.stringify(st().queue));
  st().restoreDiscovery({ queue, queueIndex: 0, positionMs: 0, seedArtists: [], filters: ["rock"] } as never);
  assert.ok(st().queue.every((q) => q.filtered === false));
  st().setDiscoveryFilters([]);
});
