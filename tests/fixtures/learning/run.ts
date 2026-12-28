// Ortak örnek koşucusu: masaüstü ve mobil AYNI dosyayı kullanır. Çekirdek
// (`src/lib/learning`) dışarıdan verilir, bu yüzden hiçbir yolu içe aktarmaz.
// Beklenen değerler: `node scripts/taste/run.mjs fixtures`.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Core = Record<string, any>;

export interface FixtureCase {
  name: string;
  /** Çekirdekteki işlem; aşağıdaki `ops` tablosunda. */
  op: string;
  input: any;
  expected?: any;
}
export interface FixtureFile {
  learningVersion: number;
  cases: FixtureCase[];
}

/** Map/Set → sıralı düz JSON: iki motorda da aynı metin. */
export function plain(v: any): any {
  if (v instanceof Map) {
    return Object.fromEntries(
      [...v].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, x]) => [k, plain(x)])
    );
  }
  if (v instanceof Set) return [...v].sort();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  }
  return v === undefined ? null : v;
}

const ops: Record<string, (c: Core, i: any) => any> = {
  identity: (c, i) => ({
    artistKey: c.artistKey(i.artist),
    effectiveArtist: c.effectiveArtist(i),
    tasteArtist: c.tasteArtist(i.title, i.artist),
    songCore: c.songCore(i.title, i.artist),
    normKey: c.normKey(i.title, i.artist),
    likelySong: c.isLikelySong(i),
  }),
  exit: (c, i) => c.classifyExit(i),
  context: (c, i) => c.listenContext(i),
  playWeight: (c, i) => ({
    weight: c.playWeight(i),
    signal: c.listenSignal(i.ms_played, i.duration_ms),
  }),
  /** Olay geçmişi → sinyaller, sanatçı puanları ve belirlenimci seçim. */
  rank: (c, i) => {
    const signals = c.buildGeneralSignals(i.history);
    const ranker = c.buildRanker(signals, c.buildArtistGraph(i.edges));
    const score = (a: string) => ranker.rank(a);
    const streams = i.streams.map((s: any) =>
      c.weightedOrder(
        s.tracks,
        `${i.seed}|${s.name}`,
        (t: any) => t.id,
        (t: any) => ranker.weight(c.tasteArtist(t.title, t.artist))
      )
    );
    const used = new Set<string>();
    const picks = c.takeInTurns(streams, i.limit, (t: any) => {
      const a = c.tasteArtist(t.title, t.artist);
      if (used.has(a) || i.exclude.includes(t.id)) return false;
      used.add(a);
      return true;
    });
    return {
      signals,
      priors: Object.fromEntries(i.artists.map((a: string) => [a, ranker.prior(a)])),
      scores: Object.fromEntries(i.artists.map((a: string) => [a, score(a)])),
      ranking: [...i.artists].sort((a: string, b: string) => score(b) - score(a) || (a < b ? -1 : 1)),
      picks: picks.map((p: any) => p.item.id),
    };
  },
  graph: (c, i) => c.buildArtistGraph(i),
  order: (c, i) => ({
    hashes: i.items.map((x: any) => c.hash32(`${i.seed}|${x.id}`)),
    order: c.weightedOrder(i.items, i.seed, (x: any) => x.id, (x: any) => x.weight).map((x: any) => x.id),
    shuffled: c.shuffledBy(i.items, i.seed, (x: any) => x.id).map((x: any) => x.id),
  }),
  ahead: (c, i) => ({
    order: c
      .sortAhead(i.items, i.keep, i.seed, {
        id: (x: any) => x.id,
        weight: (x: any) => x.weight,
        source: (x: any) => x.source,
        fixed: (x: any) => !!x.fixed,
      })
      .map((x: any) => x.id),
  }),
  repeat: (c, i) => c.blockedByHistory(i.rows, i.now, i.narrow),
  favorite: (c, i) => c.favoriteWeight(i),
  list: (c, i) => {
    const taste = c.buildListTaste(i.history);
    return {
      taste,
      fits: Object.fromEntries(i.candidates.map((t: any) => [t.id, c.listFit(taste, t)])),
      order: c
        .weightedOrder(i.candidates, i.seed, (t: any) => t.id, (t: any) => c.listFit(taste, t), 0.05)
        .map((t: any) => t.id),
    };
  },
  mood: (c, i) => {
    const mood = c.buildMood(i.rows, i.now);
    return { mood, weights: Object.fromEntries(i.seeds.map((s: string) => [s, c.moodWeight(mood, s)])) };
  },
};

export function runCase(core: Core, c: FixtureCase): any {
  return plain(ops[c.op](core, c.input));
}

/** İlk farkın yolu; aynıysa null. Sayılar 1e-9 göreli toleransla karşılaştırılır. */
export function firstDifference(actual: any, expected: any, path = ""): string | null {
  if (typeof actual === "number" && typeof expected === "number") {
    const tolerance = 1e-9 * Math.max(1, Math.abs(expected));
    return Math.abs(actual - expected) <= tolerance ? null : `${path}: ${actual} ≠ ${expected}`;
  }
  if (actual && expected && typeof actual === "object" && typeof expected === "object") {
    const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
    for (const k of keys) {
      const d = firstDifference(actual[k], expected[k], `${path}/${k}`);
      if (d) return d;
    }
    return null;
  }
  return actual === expected ? null : `${path}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`;
}
