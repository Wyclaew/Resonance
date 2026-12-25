import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "./db";
import { motionOn, onMotionChange } from "./motion";
import { usePlayerStore } from "../store/usePlayerStore";

// CANLI SEVİYE — ses motorundan ~30 Hz gelen 5 bant + RMS.
//
// Ölçüm yalnız ÜÇÜ birden doğruyken açık: bir görsel istiyor, müzik çalıyor,
// hareket açık ve pencere görünür. Biri bile düşerse Rust hesabı da durur.
// Değerler React'e GİRMEZ: çizen bileşen her karede `levels` nesnesini okur.

export const LEVEL_BANDS = 5;

interface RawFrame {
  bands: number[];
  rms: number;
}

/** 0..1'e oturtulmuş, okunmaya hazır son değerler. */
export const levels = {
  bands: new Float32Array(LEVEL_BANDS),
  /** Genel yükseklik. */
  rms: 0,
  /** Parçanın ne kadar yoğun ve hareketli olduğu (yavaş değişir). */
  heat: 0,
};

// Tiz bantların enerjisi doğal olarak düşük: bant başına referans tepe.
const REF_DB = [-13, -14, -18, -24, -32];
const RANGE_DB = 30;

let flux = 0;
const prev = new Float32Array(LEVEL_BANDS);

function toUnit(v: number, refDb: number): number {
  if (!(v > 0)) return 0;
  const db = 20 * Math.log10(v);
  return Math.max(0, Math.min(1, (db - refDb + RANGE_DB) / RANGE_DB));
}

export function takeFrame(f: RawFrame): void {
  let rise = 0;
  for (let i = 0; i < LEVEL_BANDS; i++) {
    const v = toUnit(f.bands[i] ?? 0, REF_DB[i]);
    rise += Math.max(0, v - prev[i]);
    prev[i] = v;
    levels.bands[i] = v;
  }
  levels.rms = toUnit(f.rms, -9);
  // Hareket = bantlardaki ani yükselişlerin ortalaması; yükseklikle çarpılır
  // ki sakin ama tıkırtılı bir parça "coşkulu" sayılmasın.
  flux += (rise / LEVEL_BANDS - flux) * 0.03;
  const target = Math.min(1, flux * 11) * levels.rms;
  levels.heat += (target - levels.heat) * 0.03;
}

let users = 0;
let active = false;
let wired = false;

function sync(): void {
  const want =
    users > 0 &&
    motionOn() &&
    document.visibilityState === "visible" &&
    usePlayerStore.getState().status === "playing";
  if (want === active) return;
  active = want;
  if (!want) {
    levels.bands.fill(0);
    prev.fill(0);
    levels.rms = 0;
  }
  void invoke("audio_set_levels", { on: want }).catch(() => {});
}

function wire(): void {
  if (wired) return;
  wired = true;
  void listen<RawFrame>("audio-levels", (e) => {
    if (active) takeFrame(e.payload);
  });
  onMotionChange(sync);
  document.addEventListener("visibilitychange", sync);
  usePlayerStore.subscribe((s, p) => {
    if (s.status !== p.status) sync();
    if (s.current?.id !== p.current?.id) {
      levels.heat = 0;
      flux = 0;
    }
  });
}

/** Canlı seviyeyi iste; dönen işlev bırakır. */
export function requestLevels(): () => void {
  if (!isTauri()) return () => {};
  wire();
  users++;
  sync();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    users--;
    sync();
  };
}
