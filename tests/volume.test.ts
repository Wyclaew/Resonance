// Ses yükseltici sınırı ve hareket anahtarı.
import "./fakes/env";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { lastCall } from "./fakes/tauri";
import { usePlayerStore as player } from "../src/store/usePlayerStore";
import { useSettingsStore } from "../src/store/useSettingsStore";
import { snapVolume } from "../src/lib/volume";
import { motionOn, onMotionChange, setMotionBackgrounded, setPowerSave } from "../src/lib/motion";
import { parseLook } from "../src/lib/look";

const boost = (volumeBoost: boolean) => useSettingsStore.setState({ volumeBoost });
const sent = () => lastCall("audio_set_volume").volume;

beforeEach(() => {
  boost(false);
  player.setState({ volume: 0.9, muted: false });
});

test("yükseltici kapalıyken ses %100'ü geçmez (kayıtlı ya da uzaktan gelen değer dahil)", () => {
  player.getState().setVolume(1.8);
  assert.equal(player.getState().volume, 1);
  assert.equal(sent(), 1);
});

test("yükseltici açıkken en çok 2 (+6 dB)", () => {
  boost(true);
  player.getState().setVolume(9);
  assert.equal(player.getState().volume, 2);
  assert.equal(sent(), 2);
});

test("yükseltici kapandıktan sonra motora giden her değer sınırda kalır", () => {
  boost(true);
  player.getState().setVolume(1.6);
  boost(false);
  player.getState().toggleMute();
  player.getState().toggleMute();
  assert.equal(sent(), 1);
});

test("bozuk kayıt sesi kilitlemez", () => {
  player.getState().setVolume(Number.NaN);
  assert.equal(player.getState().volume, 1);
});

test("%100 çentiği yalnız yükseltici açıkken tutar", () => {
  assert.equal(snapVolume(1.03, 2), 1);
  assert.equal(snapVolume(1.2, 2), 1.2);
  assert.equal(snapVolume(0.98, 1), 0.98);
});

test("hareket: güç tasarrufu ve arka plan birbirini ezmez", () => {
  let changes = 0;
  const off = onMotionChange(() => changes++);
  assert.equal(motionOn(), true);
  setPowerSave(true);
  setMotionBackgrounded(true);
  setMotionBackgrounded(false);
  assert.equal(motionOn(), false);
  setPowerSave(false);
  assert.equal(motionOn(), true);
  assert.equal(changes, 2);
  off();
});

test("tanınmayan görünüm sade görünüme düşer", () => {
  assert.equal(parseLook("aurora"), "aurora");
  assert.equal(parseLook("gelecek-surum"), "plain");
  assert.equal(parseLook(undefined), "plain");
});
