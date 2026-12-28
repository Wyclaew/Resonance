// Benzetimlerin ortak dünyası: tarzlar, sanatçılar ve radyo.
import { unit } from "../../src/lib/learning";

export const STYLES = 14, PER_STYLE = 30, SONGS = 14;
export const artist = (s: number, k: number) => `S${s}A${k}`;
export const styleOf = (a: string) => Number(a.slice(1, a.indexOf("A")));

export function world(seed: string) {
  // Radyo çoğunlukla aynı tarzdan, %25 komşu tarzdan, %10 herhangi bir yerden getirir.
  return (from: string, call: number) => {
    const s = styleOf(from);
    return Array.from({ length: 50 }, (_, i) => {
      const u = unit(seed, `${from}|${call}|${i}`), v = unit(seed, `${from}|${call}|${i}|b`), w = unit(seed, `${from}|${call}|${i}|c`);
      const st = u < 0.65 ? s : u < 0.9 ? (s + 1) % STYLES : Math.floor(v * STYLES);
      const a = artist(st, Math.floor(v * PER_STYLE));
      return { id: `${a}-${Math.floor(w * SONGS)}`, artist: a };
    });
  };
}
