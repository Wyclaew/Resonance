import type { ShuffleMode } from "../types";
import { getDb, isTauri } from "./db";
import { setSetting } from "./settings";
import { PLAY_MODE_PREFIX } from "./sync/engine";

// Listede son kullanılan oynatma türü. `settings` tablosunda liste başına bir
// satır durur; önek senkron beyaz listesinde → cihazlar arası son yazan kazanır.
// Arayüze bağlı değil: mobil aynı dosyayı kullanabilir.

export type PlayMode = "ordered" | "shuffle" | "smart";

export const PLAY_MODES: readonly PlayMode[] = ["ordered", "shuffle", "smart"];
const DEFAULT_MODE: PlayMode = "ordered";

/** Bilinmeyen değer (eski/yeni sürümden) varsayılana düşer. */
export function parsePlayMode(raw: string | null | undefined): PlayMode {
  return PLAY_MODES.find((m) => m === raw) ?? DEFAULT_MODE;
}

/** Oynatıcının karışık durumunun karşılığı. */
export function playModeOf(shuffle: ShuffleMode): PlayMode {
  return shuffle === "off" ? "ordered" : shuffle;
}

export async function loadPlayMode(playlistId: string): Promise<PlayMode> {
  if (!isTauri()) return DEFAULT_MODE;
  const db = await getDb();
  const rows = await db.select<{ value: string }[]>(
    `SELECT value FROM settings WHERE key = $1 AND deleted = 0`,
    [PLAY_MODE_PREFIX + playlistId]
  );
  return parsePlayMode(rows[0]?.value);
}

export async function savePlayMode(playlistId: string, mode: PlayMode): Promise<void> {
  if (!isTauri()) return;
  await setSetting(PLAY_MODE_PREFIX + playlistId, mode);
}
