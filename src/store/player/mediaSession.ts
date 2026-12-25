// OS medya oturumu.
import { invoke } from "@tauri-apps/api/core";
import type { PlaybackStatus, QueueItem } from "../../types";
import { isTauri } from "../../lib/db";

// --- OS medya oturumu (macOS Now Playing / Windows SMTC) ---
// Kilit ekranı/Control Center'da şarkı bilgisini gösterir ve medya tuşlarının
// asıl kaynağıdır (bkz. src-tauri/src/media_controls.rs — global hotkey yetmiyordu).
export function syncMediaSession(item: QueueItem | null, status: PlaybackStatus) {
  if (!isTauri()) return;
  if (item) {
    invoke("media_set_metadata", {
      title: item.title,
      artist: item.artist,
      album: item.album ?? "",
      artUrl: item.thumbnail ?? "",
    }).catch(() => {});
  }
  invoke("media_set_playback", {
    playing: status === "playing",
    stopped: !item || status === "idle",
  }).catch(() => {});
}
