// Şarkı ve sanatçı kimliği: saf metin işlemleri (docs/LEARNING.md, bölüm 1).

/**
 * Aynı girdinin sonucunu hatırlar. Her öneri hesabı aynı birkaç bin adı on binlerce
 * satırda yeniden işliyordu; telefonda arayüzü saniyelerce durduran asıl pay buydu.
 * Sonuç değişmez. Dolunca boşaltılır: sınırsız büyümesin.
 */
const REMEMBER = 40_000;
function remembered(fn: (a: string, b: string) => string): (a: string, b: string) => string {
  const known = new Map<string, Map<string, string>>();
  let size = 0;
  return (a, b) => {
    let inner = known.get(a);
    const hit = inner?.get(b);
    if (hit !== undefined) return hit;
    const value = fn(a, b);
    if (size >= REMEMBER) {
      known.clear();
      size = 0;
      inner = undefined;
    }
    if (!inner) known.set(a, (inner = new Map()));
    inner.set(b, value);
    size += 1;
    return value;
  };
}

/**
 * ⭐ SANATÇI ANAHTARI (v1.9.9): `tracks.artist` YouTube KANAL adıdır ve aynı
 * sanatçı birden çok yazımla geliyor (kullanıcı verisinden: "ImagineDragons" /
 * "Imagine Dragons", "League Of Legends" / "League of Legends", sonda boşluklu
 * "UDIENNX ", "Rammstein Official"). Yakınlık bunlara BÖLÜNÜYOR, "parti başına
 * sanatçı başına 1" kuralı da aynı sanatçıyı iki kez geçiriyordu.
 * BİLEREK TEMKİNLİ: yalnız biçim farkı + kanal ekleri atılır; "X & Y" gibi
 * gerçekten farklı olabilecek adlara dokunulmaz (yanlış birleştirme, ikiye
 * bölünmekten kötü).
 */
const CHANNEL_SUFFIX = /(\s*-\s*topic|\s*vevo|\s+official(\s+(channel|music|artist))?|\s+resmi)\s*$/i;
export function artistKey(raw: string): string {
  return artistKeyOf(raw ?? "", "");
}
const artistKeyOf = remembered((raw) => {
  let s = raw.normalize("NFKC").trim();
  for (let i = 0; i < 2; i++) s = s.replace(CHANNEL_SUFFIX, "").trim();
  // İ, I, ı → i: "ILYAS", "İlyas", "Ilyas" aynı anahtara düşsün. Elle yapılır;
  // `toLocaleLowerCase("tr")` sonucu JS motoruna göre değişebilir (Hermes).
  return s.replace(/[İIı]/g, "i").toLowerCase().replace(/[\s._-]+/g, "");
});

/**
 * Gerçek sanatçı adı. YouTube Music liste girdilerinde `artist` alanı çoğu zaman
 * KANAL adıdır ("MuzikPlay", "netd müzik"); sanatçı başlıkta gizlidir
 * ("Can Koç - Gökyüzünü Tutamam").
 */
export function effectiveArtist(t: { title: string; artist: string }): string {
  const dash = t.title.split(/\s[-–—]\s/);
  if (dash.length > 1 && dash[0].trim().length >= 2) return dash[0].trim();
  return t.artist;
}

/** "Şarkı - Remastered 2019", "Şarkı - Live at …": ikinci yarı şarkı adı değil, sürüm bilgisi. */
const VERSION_START =
  /^\W*(\d{4}\s+)?(live|canlı|remaster(ed)?|acoustic|akustik|official|lyrics?|radio|extended|original|instrumental|bonus|from|feat|ft|demo|single)(\W|$)/i;
const VERSION_END = /(^|\W)(remix|mix|version|versiyon|edit|remaster(ed)?|live|ost|soundtrack)\W*(\d{4})?\W*$/i;

/**
 * ⭐ ZEVK KİMLİĞİ: bütün zevk haritalarının ve aday puanlamasının anahtarı.
 * Kanal başlıkta geçiyorsa ya da başlık "Şarkı - Remastered" biçimindeyse
 * kanal adı, değilse ("netd müzik": "Can Koç - …") başlıktaki sanatçı alınır.
 * Kanıt kanala, puan sanatçıya yazılırsa ikisi hiç buluşmaz.
 */
export function tasteArtist(title: string, artist: string): string {
  return tasteArtistOf(title, artist);
}
const tasteArtistOf = remembered((title, artist) => {
  const channel = artistKey(artist);
  const parts = title.split(/\s[-–—]\s/);
  if (parts.length < 2 || parts[0].trim().length < 2) return channel;
  if (/\s-\s*topic\s*$|vevo\s*$/i.test(artist)) return channel;
  if (channel && artistKey(title).includes(channel)) return channel;
  const rest = parts.slice(1).join(" ");
  if (VERSION_START.test(rest) || VERSION_END.test(rest)) return channel;
  // Konuk sanatçı kimliği bölmesin: "Güneş Ft. Uzi" de Güneş'tir.
  return artistKey(parts[0].replace(/\s+(ft|feat|featuring)\.?\s.*$/i, "")) || channel;
});

// Öneri havuzuna yalnızca GERÇEK şarkılar girsin: süre + başlık/kanal sezgisiyle
// podcast/röportaj/mix/full album/livestream gibi içerikleri ele.
//
// DİKKAT — desenler kelime sınırlı (\b) olmalı, düz `includes` DEĞİL. Eskiden
// düz substring'di ve gerçek şarkıları eliyordu: "hour" → "Hourglass"/"24 Hours",
// "mix" → "Remix"/"Mixed Emotions", "best of" → "The Best of Me".
// \bmix\b bunların hiçbirine takılmaz ama "Summer Mix"i yakalar.
//
// İş bölümü: UZUN içerik (mix, full album, uzun podcast) zaten SÜRE tavanıyla
// elenir. Buradaki desenler ikinci savunma hattı: (a) süresi bilinmeyen (0)
// sonuçlar, (b) süresi şarkı aralığına DÜŞEN müzik-dışı içerik — kısa podcast
// bölümü, röportaj, tepki videosu. Asıl hedef (b).
const NON_SONG_PATTERNS: RegExp[] = [
  // — Uzun/derleme içerik (süre 0 ise buradan yakalanır)
  /\b(mix|megamix|mixtape|nonstop|non-stop|continuous)\b/,
  /\bfull (album|ep|concert|set)\b/,
  /\b(compilation|greatest hits|dj set|all songs)\b/,
  /\btop \d+\b/,
  // "1 Hour of Lofi", "10 Hours Loop" — ama "24 Hours" (Sky Ferreira) GEÇER.
  // Saatlik içerik zaten süre tavanına takılır; bu yalnız süre=0 için yedek.
  /\b\d+\s*hours?\s+(of|loop|nonstop)\b/,
  /\b\d+\s*saat\s+(boyunca|kesintisiz)\b/,
  /\b(live ?stream|canlı yayın)\b/,
  /\bplaylist\b/,

  // — Konuşma içeriği: KISA olabilir, asıl hedef bu
  /\bpodcast\b/,
  /\b(episode|bölüm)\s*#?\s*\d+/, // "Episode 12", "Bölüm 3"
  /\bep\.\s*\d+/, // "Ep. 12"
  /\b(interview|röportaj|söyleşi|sohbet|muhabbet)\b/,
  /\b(talk show|ted talk|konferans|seminer|lecture|sermon|vaaz)\b/,
  /\b(audiobook|audio book|sesli kitap)\b/,
  /\b(asmr|meditation|meditasyon|hypnosis)\b/,
  /\b(reacts? to|reaction video|first reaction)\b/,
  /\b(q&a|soru cevap)\b/,
  // "Nasıl Şarkı Yazılır" → elenir; "Nasıl Geçti Habersiz" (şarkı) → geçer.
  /\btutorial\b/,
  /\bnasıl\b.{0,24}\b(yapılır|yazılır|çalınır|kurulur|olunur)\b/,
  /\b(documentary|belgesel)\b/,
  /\b(explains?|anlatıyor|açıklıyor|yorumluyor)\b/,
  /\b(gündem|son dakika|münazara|tartışma programı)\b/,

  // — Stok / telifsiz "içerik müziği" (gerçek şarkı değil)
  // DİKKAT: tek başına "free" KULLANMA → "Free Bird", "Free" (Florence) elenir.
  // Hepsi iki kelimelik kalıp; gerçek şarkı adlarına çarpma riski çok düşük.
  /\bno copyright\b/,
  /\bcopyright[- ]?free\b/,
  /\broyalty[- ]?free\b/,
  /\bbackground music\b/,
  /\b(vlog|gaming|study|workout) music\b/,
  /\bfree (music|to use|for creators)\b/,
  /\bncs\b/,
  /\bstock music\b/,
  /\bmusic for (videos|content|creators|streamers)\b/,
];
// Kanal adı sinyali: "X Podcast" kanalındaki her şey konuşma içeriğidir.
// Bilerek dar tutuldu — "talk"/"tv"/"fm" gibi kelimeler müzik kanallarında da
// geçtiği için (Kral TV, MTV) yanlış eleme yapar.
const NON_SONG_CHANNEL =
  /\bpodcasts?\b|\bno copyright\b|\bcopyright[- ]?free\b|\broyalty[- ]?free\b|\bncs\b/;

// Süre tavanı 9 dk: kullanıcının 225 parçalık kütüphanesinde 8 dk'yı geçen TEK
// parça var (Master of Puppets, 8:35). Eski 12 dk tavanı gereksiz gevşekti ve
// 10 dk'lık bir podcast'in öneri olarak gelmesine izin verdi.
const MIN_SONG_MS = 40_000;
const MAX_SONG_MS = 9 * 60_000;
export function isLikelySong(t: { title: string; artist: string; durationMs: number }): boolean {
  const ms = t.durationMs;
  // Süre 0 = bilinmiyor → eleme, desenlere bırak.
  if (ms > 0 && (ms < MIN_SONG_MS || ms > MAX_SONG_MS)) return false;
  const title = t.title.toLowerCase();
  if (NON_SONG_PATTERNS.some((re) => re.test(title))) return false;
  // t.artist YouTube sonuçlarında kanal/uploader adıdır.
  return !NON_SONG_CHANNEL.test(t.artist.toLowerCase());
}

/**
 * Harf sayılanlar: Latin + Türkçe + Yunan, Kiril, Arap, Asya yazıları. Eskiden
 * yalnız Latin'di: Kiril ve Japonca başlıkların hepsi BOŞ çekirdeğe iniyor,
 * biri kuyruğa girince ötekiler "aynı şarkı" sanılıp eleniyordu.
 */
const NOT_LETTER = /[^a-z0-9çğıöşü\u0370-\u1fff\u3040-\ud7af]+/gi;
/** "İ" küçülünce ardında kalan birleşen nokta kelimeyi ikiye bölüyordu. */
const lower = (s: string) => s.toLowerCase().replace(/\u0307/g, "");

// Şarkı kimlik anahtarı (başlık+sanatçı, normalize). Aynı şarkının farklı
// YouTube video id'lerini de eşleştirir → mevcut listedeki bir parçanın
// "başka bir kaydı" öneri olarak gelmesin.
export function normKey(title: string, artist: string): string {
  return lower(`${title} ${artist}`)
    .replace(/\(.*?\)|\[.*?\]/g, "") // (Official Video), [HD] vb.
    .replace(NOT_LETTER, "")
    .trim();
}

// "Şarkı adı çekirdeği" — SANATÇIDAN BAĞIMSIZ. Aynı şarkının hem farklı
// kayıtlarını (sped up, slowed, remix, official/audio, lyrics, canlı…) hem de
// FARKLI SANATÇILARIN aynı adlı versiyonlarını (cover vb.) tek anahtara indirir.
// Başlıktaki sanatçı kısmı ayıklanır, versiyon etiketleri ve dolgu kelimeleri
// atılır, kalan kelimeler sıralanır:
//   "The Weeknd - Blinding Lights (Official Video)" → "blinding lights"
//   "Blinding Lights (sped up)"                     → "blinding lights"
//   "Creep (Radiohead Cover)"                       → "creep"
const VERSION_MARKERS =
  /\b(sped ?up|slowed|reverb|remix|cover|lyrics?|official|audio|video|hd|4k|remaster(ed)?|live|acoustic|instrumental|karaoke|8d|nightcore|edit|version|mix|extended|radio|clip|mv|hq|visualizer|performance)\b/gi;
const STOP_WORDS = new Set([
  "the", "a", "an", "feat", "ft", "featuring", "and", "ve", "x", "with",
  "music", "song", "prod", "by", "de", "la", "el",
]);
export function songCore(title: string, artist: string): string {
  return songCoreOf(title, artist);
}
const songCoreOf = remembered((title, artist) => {
  const clean = lower(title)
    .replace(/\(.*?\)|\[.*?\]/g, " ") // parantez/köşeli içi
    .replace(VERSION_MARKERS, " ");
  const name = lower(artist).replace(NOT_LETTER, "");
  // "Sanatçı - Şarkı" ya da "Şarkı - Sanatçı": sanatçıya karşılık gelen parçayı at.
  const segs = clean
    .split(/[-–—|:]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  let parts = segs;
  if (segs.length > 1 && name) {
    const kept = segs.filter((sg) => {
      const k = sg.replace(NOT_LETTER, "");
      if (!k) return false;
      // VEVO/Topic gibi kanal adlarını da yakalamak için iki yönlü içerme.
      return !(name.includes(k) || k.includes(name));
    });
    if (kept.length > 0) parts = kept;
  }
  const words = parts
    .join(" ")
    .replace(NOT_LETTER, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  const core = [...new Set(words)].sort().join(" ");
  // Boş çekirdek her şarkıyı "aynı" yapardı: elenen kelimelere, sonra başlığa düş.
  return core || parts.join(" ").replace(NOT_LETTER, " ").trim() || lower(title).trim();
});
