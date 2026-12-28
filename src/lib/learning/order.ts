// Tohumlu rastgelelik ve sıraya dizme (docs/LEARNING.md, bölüm 5).
//
// Her öğenin şansı yalnız (tohum, kimlik) çiftine bağlıdır: girdi sırası
// değişse de sonuç değişmez, iki platform aynı tohumla aynı sırayı üretir.

/** 32 bit karma (FNV-1a + karıştırma), UTF-16 birimleri üzerinden. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** (0,1) aralığında, tohuma ve kimliğe bağlı sayı. */
export function unit(seed: string, id: string): number {
  return (hash32(`${seed}|${id}`) + 0.5) / 4294967296;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Ağırlıklı, tekrarsız örnekleme sırası. Eşitlikte kimliği küçük olan önde. */
export function weightedOrder<T>(
  items: T[],
  seed: string,
  id: (x: T) => string,
  weight: (x: T) => number,
  floor = 0.02
): T[] {
  return items
    .map((x) => ({
      x,
      id: id(x),
      key: -Math.log(unit(seed, id(x))) / Math.max(floor, weight(x)),
    }))
    .sort((a, b) => a.key - b.key || byText(a.id, b.id))
    .map((e) => e.x);
}

/** Tarafsız karıştırma: her öğe eşit ağırlıkta. */
export function shuffledBy<T>(items: T[], seed: string, id: (x: T) => string): T[] {
  return weightedOrder(items, seed, id, () => 1);
}

export interface Pick<T> {
  item: T;
  stream: number;
}

/**
 * Kaynaklardan SIRAYLA birer öğe alır: ilk radyo bütün kontenjanı doldurmasın.
 * `accept` hem eler hem de kabul edileni not eder (kopya, sanatçı sınırı).
 */
export function takeInTurns<T>(
  streams: T[][],
  limit: number,
  accept: (item: T, stream: number) => boolean
): Pick<T>[] {
  const out: Pick<T>[] = [];
  const cursors = streams.map(() => 0);
  let progressed = true;
  while (out.length < limit && progressed) {
    progressed = false;
    for (let s = 0; s < streams.length && out.length < limit; s++) {
      while (cursors[s] < streams[s].length) {
        const item = streams[s][cursors[s]++];
        if (!accept(item, s)) continue;
        out.push({ item, stream: s });
        progressed = true;
        break;
      }
    }
  }
  return out;
}

export interface AheadRules<T> {
  /** Sırada beklediği sürece değişmeyen kimlik: şansı da bu yüzden değişmez. */
  id: (x: T) => string;
  /** O anki sıralama ağırlığı (`Ranker.weight`). */
  weight: (x: T) => number;
  /** Öneriyi getiren tohum; üst üste aynı tohum gelmesin. Bilinmiyorsa "". */
  source: (x: T) => string;
  /** Yeri değişmeyecek öğe: elle eklenen, taşınan, yoklama, favori. */
  fixed: (x: T) => boolean;
}

/**
 * Bekleyen önerilerin UZAK kısmını güncel ağırlıkla yeniden dizer (docs/LEARNING.md,
 * bölüm 5). Şarkı eklemez, çıkarmaz; ilk `keep` öğe ve `fixed` öğeler yerinde kalır.
 * Şans kimliğe bağlı olduğu için ağırlığı değişmeyen öğeler kendi aralarında yer değiştirmez.
 */
export function sortAhead<T>(items: T[], keep: number, seed: string, rules: AheadRules<T>): T[] {
  const slots: number[] = [];
  for (let i = Math.max(0, keep); i < items.length; i++) if (!rules.fixed(items[i])) slots.push(i);
  const left = weightedOrder(slots.map((i) => items[i]), seed, rules.id, rules.weight);
  const out = [...items];
  for (const slot of slots) {
    const before = slot > 0 ? rules.source(out[slot - 1]) : "";
    const other = before ? left.findIndex((x) => rules.source(x) !== before) : 0;
    out[slot] = left.splice(Math.max(0, other), 1)[0];
  }
  return out;
}
