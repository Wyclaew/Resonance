import { shuffleArray } from "./recommender";
import type { TrKey } from "./i18n";

// ═══════════════════════════════════════════════════════════════════════════
// KEŞFET FİLTRELERİ — ruh hali + tür
//
// ⚠️ TEMEL KISIT: veritabanında TÜR/GENRE ALANI YOK. `tracks` yalnız başlık,
// sanatçı, süre tutuyor; YouTube radyosu da video ID'siyle çalışıyor. Yani
// "rock" filtresi için rock TOHUMUNU bir yerden üretmek gerekiyor.
//
// ÇÖZÜM (kullanıcı tercihi: "karışık"):
//  1. Filtrenin arama terimleriyle YouTube'da şarkı aranır → `isLikelySong`ten
//     geçenler radyo TOHUMU olur (tohum "şarkı" olduğu sürece radyo o tarzda
//     gerçek şarkılar döndürür).
//  2. Buna kullanıcının KENDİ yüksek yakınlıklı sanatçılarından da tohum
//     eklenir → gelen parti hem tanıdık hem yeni olur.
//  3. Sonuçlar sıralanırken kullanıcının sevdiği sanatçılar öne çekilir.
//
// NEDEN ARAMA TOHUM OLARAK GÜVENLİ: CLAUDE.md metin aramasının VİDEO (röportaj,
// tepki videosu) döndürdüğünü söyler — bu doğru, o yüzden arama sonuçları
// DOĞRUDAN öneri olarak KULLANILMAZ. Yalnız tohum seçilir ve tohum da
// `isLikelySong` + süre filtresinden geçirilir. Asıl parçalar radyodan gelir.
// ═══════════════════════════════════════════════════════════════════════════

export type FilterKind = "mood" | "genre";

export interface DiscoveryFilter {
  id: string;
  /** Ruh hali × tür BİRLEŞTİRİLİRKEN kullanılan kısa İngilizce terim
   *  ("energetic" + "rock" → "energetic rock songs"). */
  term: string;
  kind: FilterKind;
  labelKey: TrKey;
  /** Tohum aramak için kullanılacak sorgular (rastgele biri seçilir). */
  queries: string[];
}

export const DISCOVERY_FILTERS: DiscoveryFilter[] = [
  // — Ruh hali
  { id: "calm", term: "calm", kind: "mood", labelKey: "filter.calm",
    // "chill hits" çıkarıldı: canlı sorguda Nirvana ve Foo Fighters getiriyordu.
    queries: ["calm hits", "sakin şarkılar"] },
  { id: "energetic", term: "energetic", kind: "mood", labelKey: "filter.energetic",
    queries: ["energetic hits", "hareketli şarkılar", "upbeat hits"] },
  { id: "sad", term: "sad", kind: "mood", labelKey: "filter.sad",
    queries: ["sad songs", "hüzünlü şarkılar", "melancholic music"] },
  { id: "focus", term: "instrumental focus", kind: "mood", labelKey: "filter.focus",
    queries: ["lofi beats", "instrumental focus hits"] },
  { id: "night", term: "late night", kind: "mood", labelKey: "filter.night",
    queries: ["late night songs", "gece müzikleri", "midnight vibes music"] },
  { id: "happy", term: "feel good", kind: "mood", labelKey: "filter.happy",
    queries: ["feel good songs", "neşeli şarkılar", "happy music"] },

  { id: "romantic", term: "romantic", kind: "mood", labelKey: "filter.romantic",
    queries: ["romantic hits", "aşk şarkıları", "love songs"] },
  { id: "nostalgic", term: "nostalgic", kind: "mood", labelKey: "filter.nostalgic",
    queries: ["nostalgic hits", "nostaljik şarkılar", "throwback hits"] },
  { id: "party", term: "party", kind: "mood", labelKey: "filter.party",
    queries: ["party hits", "parti şarkıları", "dance party hits"] },
  { id: "rainy", term: "rainy day", kind: "mood", labelKey: "filter.rainy",
    queries: ["rainy day hits", "yağmurlu hava şarkıları", "cozy rainy songs"] },
  { id: "driving", term: "driving", kind: "mood", labelKey: "filter.driving",
    queries: ["driving hits", "yolculuk şarkıları", "road trip hits"] },

  // — Tür
  { id: "rock", term: "rock", kind: "genre", labelKey: "filter.rock",
    queries: ["rock hits", "classic rock hits", "best rock songs"] },
  { id: "pop", term: "pop", kind: "genre", labelKey: "filter.pop",
    queries: ["pop hits", "best pop songs", "indie pop hits"] },
  { id: "rap", term: "rap", kind: "genre", labelKey: "filter.rap",
    queries: ["rap hits", "hip hop hits", "türkçe rap"] },
  { id: "electronic", term: "electronic", kind: "genre", labelKey: "filter.electronic",
    queries: ["electronic hits", "house music hits", "edm hits"] },
  { id: "turkish", term: "turkish", kind: "genre", labelKey: "filter.turkish",
    queries: ["türkçe şarkılar", "türkçe pop", "anadolu rock"] },
  { id: "jazz", term: "jazz", kind: "genre", labelKey: "filter.jazz",
    queries: ["jazz songs", "smooth jazz", "jazz standards"] },
  { id: "rnb", term: "r&b", kind: "genre", labelKey: "filter.rnb",
    queries: ["r&b songs", "soul songs", "neo soul music"] },
  { id: "metal", term: "metal", kind: "genre", labelKey: "filter.metal",
    queries: ["metal songs", "heavy metal", "metalcore songs"] },
  { id: "acoustic", term: "acoustic", kind: "genre", labelKey: "filter.acoustic",
    queries: ["acoustic songs", "akustik şarkılar", "singer songwriter"] },
  { id: "classical", term: "classical", kind: "genre", labelKey: "filter.classical",
    queries: ["classical music", "piano classical pieces"] },
  { id: "indie", term: "indie", kind: "genre", labelKey: "filter.indie",
    queries: ["indie hits", "indie rock hits", "bedroom pop hits"] },
  { id: "arabesk", term: "arabesk", kind: "genre", labelKey: "filter.arabesk",
    queries: ["arabesk şarkılar", "arabesk hits", "türk sanat müziği"] },
  { id: "kpop", term: "k-pop", kind: "genre", labelKey: "filter.kpop",
    queries: ["k-pop hits", "kpop best songs"] },
  { id: "latin", term: "latin", kind: "genre", labelKey: "filter.latin",
    queries: ["latin hits", "reggaeton hits", "latin pop hits"] },
  { id: "funk", term: "funk", kind: "genre", labelKey: "filter.funk",
    queries: ["funk hits", "disco hits", "groove classics"] },
  { id: "country", term: "country", kind: "genre", labelKey: "filter.country",
    queries: ["country hits", "country classics"] },
  { id: "blues", term: "blues", kind: "genre", labelKey: "filter.blues",
    queries: ["blues hits", "blues classics"] },
  { id: "soundtrack", term: "soundtrack", kind: "genre", labelKey: "filter.soundtrack",
    queries: ["movie soundtrack hits", "film müzikleri", "epic soundtrack"] },
  { id: "ambient", term: "ambient", kind: "genre", labelKey: "filter.ambient",
    queries: ["ambient music", "atmospheric ambient"] },
  // Mobilin isteği (2026-10): kullanıcının en çok istediği tür, listede yoktu.
  { id: "phonk", term: "phonk", kind: "genre", labelKey: "filter.phonk",
    queries: ["phonk hits", "drift phonk", "brazilian phonk"] },
];

export function filterById(id: string): DiscoveryFilter | undefined {
  return DISCOVERY_FILTERS.find((f) => f.id === id);
}

/**
 * Seçili filtreler için tohum arama sorguları.
 *
 * ⭐ RUH HALİ × TÜR ÇAPRAZLANIR. "Enerjik + Rock" seçen kullanıcı ENERJİK ROCK
 * bekler; her filtreye ayrı sorgu yapılsaydı sonuç bir BİRLEŞİM olurdu ve
 * kuyruğa enerjik Türkçe pop + rock karışık düşerdi (ölçüldü: Gülben Ergen
 * rock filtresiyle aynı partide çıkıyordu). Aynı GRUP içinde ise çoklu seçim
 * "veya" demektir (Rock + Metal → ikisinden de gelir).
 */
export function queriesFor(ids: string[]): string[] {
  return filterQueries(ids).map((q) => q.query);
}

/** Enerjisi belli ruh halleri: karışık seçimde listenin tarzını bunlar taşır. */
const DIRECTION: Record<string, "calm" | "lively"> = {
  calm: "calm",
  focus: "calm",
  energetic: "lively",
  party: "lively",
};

/** Seçili filtrelerin enerji yönü; yoksa ya da çelişiyorsa null. */
export function energyDirection(ids: string[]): "calm" | "lively" | null {
  const dirs = new Set(ids.map((id) => DIRECTION[id]).filter(Boolean));
  return dirs.size === 1 ? [...dirs][0] : null;
}

export interface FilterQuery {
  query: string;
  /** Sorgunun GERÇEKTEN temsil ettiği filtreler (sanatçı etiketi bunlardan). */
  ids: string[];
}

const MAX_QUERIES = 3;
/** Yönlü seçimde en çok bu kadar sorgu yönsüz filtreden gelir. */
const MAX_SIDE_QUERIES = 1;

/**
 * @param anchored Liste tarzı için: `calm`/`focus` (ya da `energetic`/`party`)
 *   ana kaynak olur, "nostaljik", "yolculuk" gibi enerjisi belirsiz filtreler en
 *   çok bir sorguyla katkı verir. Eskiden hepsi eşitti; sakin listede seçimlerin
 *   %90'ında sakin olmayan bir havuz vardı.
 */
export function filterQueries(ids: string[], anchored = false): FilterQuery[] {
  const sel = ids.map(filterById).filter(Boolean) as DiscoveryFilter[];
  const moods = sel.filter((f) => f.kind === "mood");
  const genres = sel.filter((f) => f.kind === "genre");
  const main = anchored && energyDirection(ids) ? sel.filter((f) => DIRECTION[f.id]) : [];

  if (moods.length > 0 && genres.length > 0) {
    // ⭐ HER TÜRE BİR SORGU GARANTİSİ. Eskiden tüm mood×genre çiftleri üretilip
    // baştan kırpılıyordu; 4 filtre seçilince (ör. Sakin+Türkçe+Jazz+R&B)
    // rastgele sırada TÜRKÇE eleniyordu ve kullanıcı seçtiği türden tek şarkı
    // görmüyordu (ölçüldü). Artık her tür sırayla, rastgele bir ruh haliyle
    // eşleştirilir.
    // "songs" yerine "hits": stok/telifsiz müzik kanalları "… songs" ifadesine
    // SEO yapıyor.
    return shuffleArray(genres)
      .slice(0, MAX_QUERIES)
      .map((g) => {
        const m = shuffleArray(main.length > 0 ? main : moods)[0];
        return { query: `${m.term} ${g.term} hits`, ids: [m.id, g.id] };
      });
  }

  const ask = (f: DiscoveryFilter, query: string): FilterQuery => ({ query, ids: [f.id] });
  if (main.length > 0 && main.length < sel.length) {
    const side = shuffleArray(sel.filter((f) => !DIRECTION[f.id]))
      .slice(0, MAX_SIDE_QUERIES)
      .map((f) => ask(f, shuffleArray(f.queries)[0]));
    const core = shuffleArray(main.flatMap((f) => f.queries.map((q) => ask(f, q))));
    return [...core.slice(0, MAX_QUERIES - side.length), ...side];
  }

  // Tek grup: her filtrenin kendi hazır sorgularından rastgele biri.
  return shuffleArray(sel)
    .slice(0, MAX_QUERIES)
    .map((f) => ask(f, shuffleArray(f.queries)[0]));
}

/** Tamamen rastgele bir filtre seti ("Rastgele" düğmesi). */
export function randomFilters(): string[] {
  const moods = DISCOVERY_FILTERS.filter((f) => f.kind === "mood");
  const genres = DISCOVERY_FILTERS.filter((f) => f.kind === "genre");
  const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];
  return [pick(moods).id, pick(genres).id];
}
