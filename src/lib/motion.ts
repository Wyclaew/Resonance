import { useSyncExternalStore } from "react";

// ═══════════════════════════════════════════════════════════════════════════
// HAREKET ANAHTARI — "şu an bir şey kımıldasın mı?" sorusunun TEK cevabı.
//
// Üç neden kapatır: güç tasarrufu ayarı, işletim sisteminin hareket azaltma
// tercihi, pencerenin arka planda olması. Sonuç köke `data-motion="off"` diye
// yazılır (CSS'i index.css durdurur); JS ile çizen her şey `motionOn()` ya da
// `useMotion()` ile buraya uyar.
//
// Ayar DB'den geç yüklenir; açılış animasyonu yanlışlıkla görünmesin diye son
// değer localStorage'a da yansıtılır ve ilk boyamadan önce okunur.
// ═══════════════════════════════════════════════════════════════════════════

const KEY = "resonance.powerSave";
const listeners = new Set<() => void>();
const reducedQuery =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;

function storedPowerSave(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

let powerSave = storedPowerSave();
let backgrounded = false;
let on = compute();

function compute(): boolean {
  return !powerSave && !backgrounded && !reducedQuery?.matches;
}

function paint(): void {
  if (typeof document === "undefined") return;
  if (on) document.documentElement.removeAttribute("data-motion");
  else document.documentElement.setAttribute("data-motion", "off");
}

function refresh(): void {
  const next = compute();
  if (next === on) return;
  on = next;
  paint();
  listeners.forEach((fn) => fn());
}

paint();
reducedQuery?.addEventListener("change", refresh);

export function motionOn(): boolean {
  return on;
}

export function onMotionChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useMotion(): boolean {
  return useSyncExternalStore(onMotionChange, motionOn);
}

export function setPowerSave(v: boolean): void {
  powerSave = v;
  try {
    localStorage.setItem(KEY, v ? "1" : "0");
  } catch {
    /* saklanamazsa ayar yine DB'den gelir */
  }
  refresh();
}

/** Pencere odağı yok (arka plan FPS modu). */
export function setMotionBackgrounded(v: boolean): void {
  backgrounded = v;
  refresh();
}
