import { shuffledBy } from "./learning";

/** Her öneri partisinin rastgelelik tohumu; çekirdek kendisi üretmez. */
export function newSeed(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Tarafsız karıştırma (kopya döndürür). */
export function shuffleArray<T>(input: T[]): T[] {
  return shuffledBy(input.map((x, i) => ({ x, i })), newSeed(), (e) => String(e.i)).map((e) => e.x);
}
