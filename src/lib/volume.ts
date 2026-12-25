import { useSettingsStore } from "../store/useSettingsStore";

/** Ses yükseltici açıkken üst sınır: doğrusal 2 = +6 dB. */
export const BOOST_MAX = 2;

export function volumeCap(): number {
  return useSettingsStore.getState().volumeBoost ? BOOST_MAX : 1;
}

/** %100'e yaklaşınca otur: sınırın üstüne bilmeden çıkılmasın. */
export function snapVolume(v: number, cap: number): number {
  return cap > 1 && Math.abs(v - 1) < 0.04 ? 1 : v;
}
