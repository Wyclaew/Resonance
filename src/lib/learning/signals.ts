// Genel zevk: olay geçmişinden sinyal haritaları (docs/LEARNING.md, bölüm 3).
import { tasteArtist } from "./identity";
import { isComplete, listenSignal, playWeight, FILTERED_DISCOVERY_WEIGHT, type PlayRow } from "./listen";

export const DAY_MS = 86_400_000;
export const EVIDENCE_HALF_LIFE_DAYS = 45;
/** Listeye eklemek beğenidir ama oy kadar taze ve güçlü değildir. */
export const MEMBER_WEIGHT = 0.6;
/** Liste tercihi kalıcıdır: yarı ömrü oyunkinin bu katı. */
export const MEMBER_HALF_LIFE_FACTOR = 4;
export const FATIGUE_WINDOW_MS = 3 * DAY_MS;
export const REPEAT_BONUS = 0.3;
export const REPEAT_MAX = 3;
/** Sabaha karşı açınca genel zevk sıfırlanmasın diye bağlam çarpanının tabanı. */
export const CONTEXT_FLOOR = 0.25;

export interface VoteRow {
  track_id: string;
  title: string;
  artist: string;
  value: number;
  created_at: number;
  hour: number;
  dow: number;
}

export interface MemberRow {
  title: string;
  artist: string;
  added_at: number;
  /** Tarz atanmış ve genel zevkten yalıtılmış listede mi? */
  isolated: boolean;
}

export interface ArtistEvidence {
  /** Genel zevke sayılan dinlemeler (45 gün yarı ömür × ağırlık). */
  plays: number;
  completes: number;
  /** Son 3 günde kaç kez çalındı (bıkkınlık). */
  recent: number;
}

/** Sanatçı haritalarının anahtarı `tasteArtist`'tir. */
export interface GeneralSignals {
  /** "KİMİ seviyorum": hangi radyoların açılacağını seçer. */
  affinity: Map<string, number>;
  /** "HANGİ PARÇAYI seviyorum": yalnız favori dönüşünde kullanılır. */
  trackKarma: Map<string, number>;
  /** Parçanın şu anki gün ve saate en iyi uyumu (0..1). */
  trackContext: Map<string, number>;
  evidence: Map<string, ArtistEvidence>;
  /** Sayılan dinlemelerin tamamlanma oranı: az verili sanatçının önseli. */
  baseRate: number;
}

export interface SignalInput {
  now: number;
  hour: number;
  dow: number;
  halfLifeDays: number;
  votes: VoteRow[];
  members: MemberRow[];
  plays: PlayRow[];
}

export function decay(ageMs: number, halfLifeDays: number): number {
  return Math.pow(0.5, Math.max(0, ageMs) / DAY_MS / halfLifeDays);
}

const weekend = (dow: number) => dow === 0 || dow === 6;

/** Tabansız bağlam uyumu (0..1): "bu dinleme TAM ŞU ANA mı ait?" */
export function contextMatch(hour: number, dow: number, curHour: number, curDow: number): number {
  const d = Math.abs(hour - curHour);
  const hourW = Math.exp(-Math.min(d, 24 - d) / 3);
  const dowW = dow === curDow ? 1 : weekend(dow) === weekend(curDow) ? 0.6 : 0.35;
  return hourW * dowW;
}

/**
 * Dinlemenin YEREL günü. Satırda saat dilimi yok ama yerel saat var; ikisinin
 * farkı dilimi verir. UTC günü kullanılsaydı Türkiye'de gece 01:00 ile 04:00
 * iki ayrı gün sayılırdı.
 */
export function localDay(playedAt: number, hour: number): number {
  const utcHour = Math.floor((playedAt % DAY_MS) / 3_600_000);
  let off = hour - utcHour;
  if (off > 14) off -= 24;
  if (off < -11) off += 24;
  return Math.floor((playedAt + off * 3_600_000) / DAY_MS);
}

const bump = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);

export function buildGeneralSignals(i: SignalInput): GeneralSignals {
  const affinity = new Map<string, number>();
  const trackKarma = new Map<string, number>();
  const trackContext = new Map<string, number>();
  const evidence = new Map<string, ArtistEvidence>();
  // 24 × 7 olası değer var; on binlerce satırda üstel hesabı yinelemeye gerek yok.
  const matches = new Map<number, number>();
  const match = (r: { hour: number; dow: number }): number => {
    const slot = r.hour * 7 + r.dow;
    let m = matches.get(slot);
    if (m === undefined) matches.set(slot, (m = contextMatch(r.hour, r.dow, i.hour, i.dow)));
    return m;
  };
  const weight = (r: { hour: number; dow: number }) => CONTEXT_FLOOR + (1 - CONTEXT_FLOOR) * match(r);
  const noteContext = (id: string, m: number) =>
    trackContext.set(id, Math.max(trackContext.get(id) ?? 0, m));

  // Oy: en güçlü, açık beyan.
  for (const v of i.votes) {
    const w = v.value * decay(i.now - v.created_at, i.halfLifeDays) * weight(v);
    bump(affinity, tasteArtist(v.title, v.artist), w);
    bump(trackKarma, v.track_id, w);
    if (v.value > 0) noteContext(v.track_id, match(v));
  }

  // Liste üyeliği yalnız sanatçıyı besler; parçayı beslese Keşfet'i kendi
  // listelerindeki şarkılar doldururdu.
  for (const m of i.members) {
    const share = m.isolated ? FILTERED_DISCOVERY_WEIGHT : 1;
    bump(
      affinity,
      tasteArtist(m.title, m.artist),
      MEMBER_WEIGHT * share * decay(i.now - m.added_at, i.halfLifeDays * MEMBER_HALF_LIFE_FACTOR)
    );
  }

  let counted = 0;
  let completed = 0;
  const repeats = new Map<string, { track: string; artist: string; count: number; lastAt: number }>();
  for (const p of i.plays) {
    const artist = tasteArtist(p.title, p.artist);
    const complete = isComplete(p.ms_played, p.duration_ms);
    const ev = evidence.get(artist) ?? { plays: 0, completes: 0, recent: 0 };
    evidence.set(artist, ev);
    // Bıkkınlık: nereden çaldığı fark etmez.
    if (i.now - p.played_at < FATIGUE_WINDOW_MS) ev.recent += 1;

    const share = playWeight(p);
    if (share === 0) continue;
    const e = share * decay(i.now - p.played_at, EVIDENCE_HALF_LIFE_DAYS);
    ev.plays += e;
    counted += e;
    if (complete) {
      ev.completes += e;
      completed += e;
    }
    const w =
      share *
      listenSignal(p.ms_played, p.duration_ms) *
      decay(i.now - p.played_at, i.halfLifeDays) *
      weight(p);
    if (w !== 0) bump(affinity, artist, w);
    // Kısmi sayılan dinlemede şarkıyı sen değil filtre seçti: parça sinyali yok.
    if (share < 1) continue;
    if (w !== 0) bump(trackKarma, p.track_id, w);
    if (!complete) continue;
    noteContext(p.track_id, match(p));
    const key = `${p.track_id}|${localDay(p.played_at, p.hour)}`;
    const r = repeats.get(key) ?? { track: p.track_id, artist, count: 0, lastAt: 0 };
    r.count += 1;
    r.lastAt = Math.max(r.lastAt, p.played_at);
    repeats.set(key, r);
  }
  // Aynı gün yeniden dinlemek güçlü beğenidir; üst sınır, döngüde unutulan tek
  // şarkının bütün zevki ele geçirmesini önler.
  for (const r of repeats.values()) {
    const extra = Math.min(REPEAT_MAX, r.count - 1);
    if (extra <= 0) continue;
    const w = REPEAT_BONUS * extra * decay(i.now - r.lastAt, i.halfLifeDays);
    bump(trackKarma, r.track, w);
    bump(affinity, r.artist, w);
  }

  return {
    affinity,
    trackKarma,
    trackContext,
    evidence,
    baseRate: (completed + 1) / (counted + 2),
  };
}
