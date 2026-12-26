import { songCore } from "./learning";
import { loadSettings, setSetting } from "./settings";

/**
 * AÇIK "ÖNERME" KARARLARI: "bu şarkıyı 30 gün önerme" ve "bu listede önerme".
 *
 * Şarkı başına bir ayar satırı: iki cihaz farklı şarkıları işaretleyince
 * son-yazan-kazanır birinin kararını ezmez. Anahtar `songCore`, yani aynı
 * şarkının başka yüklemesi de gelmez. Bulut şeması değişmez.
 */
export const SNOOZE_PREFIX = "rec.snooze.";
export const LIST_BLOCK_PREFIX = "playlist.block.";
export const LIST_PRIOR_PREFIX = "playlist.prior.";
export const SNOOZE_MS = 30 * 86_400_000;

export interface RecBlocks {
  /** Ertelenen şarkılar → bitiş zamanı (yalnız süresi dolmamışlar). */
  snoozed: Map<string, number>;
  /** liste kimliği → o listede önerilmeyecek şarkılar */
  byList: Map<string, Set<string>>;
}

export function parseRecBlocks(settings: Record<string, string>, now: number): RecBlocks {
  const snoozed = new Map<string, number>();
  const byList = new Map<string, Set<string>>();
  for (const [key, value] of Object.entries(settings)) {
    if (key.startsWith(SNOOZE_PREFIX)) {
      const until = Number(value);
      if (until > now) snoozed.set(key.slice(SNOOZE_PREFIX.length), until);
    } else if (key.startsWith(LIST_BLOCK_PREFIX) && value === "1") {
      // Liste kimliğinde nokta yok; çekirdekte olabilir.
      const rest = key.slice(LIST_BLOCK_PREFIX.length);
      const dot = rest.indexOf(".");
      if (dot <= 0) continue;
      const id = rest.slice(0, dot);
      byList.set(id, (byList.get(id) ?? new Set()).add(rest.slice(dot + 1)));
    }
  }
  return { snoozed, byList };
}

export async function loadRecBlocks(now = Date.now()): Promise<RecBlocks> {
  try {
    return parseRecBlocks(await loadSettings(), now);
  } catch (e) {
    console.error("[resonance] önerilmeyecekler okunamadı:", e);
    return { snoozed: new Map(), byList: new Map() };
  }
}

type Song = { title: string; artist: string };

/** `until` verilmezse 30 gün; 0 = geri al. */
export function snoozeSong(t: Song, until = Date.now() + SNOOZE_MS): Promise<void> {
  return setSetting(SNOOZE_PREFIX + songCore(t.title, t.artist), String(until));
}

export function blockInPlaylist(listId: string, t: Song, blocked = true): Promise<void> {
  const key = `${LIST_BLOCK_PREFIX}${listId}.${songCore(t.title, t.artist)}`;
  return setSetting(key, blocked ? "1" : "0");
}

export interface ListPrior {
  at: number;
  artists: Record<string, number>;
}

/** Eski telefon sayacının bir defalık aktarımı; bozuksa yok sayılır. */
export async function loadListPrior(listId: string): Promise<ListPrior | undefined> {
  try {
    const raw = (await loadSettings())[LIST_PRIOR_PREFIX + listId];
    const p = raw ? (JSON.parse(raw) as Partial<ListPrior>) : null;
    if (!p || typeof p.at !== "number" || !p.artists || typeof p.artists !== "object") return undefined;
    return { at: p.at, artists: p.artists };
  } catch {
    return undefined;
  }
}
