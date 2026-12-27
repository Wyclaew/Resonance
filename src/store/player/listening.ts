// Biten ya da geçilen parçanın dinleme ve zevk sinyali.
import { recordPlay } from "../../lib/history";
import { classifyExit, listenContext } from "../../lib/learning";
import { loadMood } from "../../lib/mood";
import {
  getPlaylistStyle,
  invalidatePlaylistTaste,
  isRealPlaylist,
} from "../../lib/playlistProfile";
import type { ExitReason } from "../../lib/advance";
import { t } from "../../lib/i18n";
import { isOffline } from "../../lib/net";
import { afterExit, NO_STREAK } from "../../lib/skipStreak";
import { useToastStore } from "../useToastStore";
import type { PlayerState } from "./types";
import { DISCOVERY_ID, WEEKLY_ID } from "./types";
import { usePlayerStore } from "../usePlayerStore";

let streak = NO_STREAK;
/** Keşfet'te üst üste geçiliyorsa sıradakileri değiştirmeyi önerir; kendisi değiştirmez. */
function noteSkips(s: PlayerState, verdict: { record: boolean; skipped: boolean }): void {
  if (!s.radioActive || s.radioPlaylistId !== DISCOVERY_ID || !s.current?.isRecommendation) {
    streak = { ...streak, count: 0 };
    return;
  }
  const next = afterExit(streak, verdict, Date.now());
  // Ağ yokken değiştirecek kaynak da yok: teklif hakkı harcanmasın.
  if (next.offer && isOffline()) return;
  streak = next.streak;
  if (!next.offer) return;
  useToastStore.getState().show(
    t("discover.offerStyle"),
    "info",
    { label: t("discover.changeStyle"), fn: () => void usePlayerStore.getState().changeStyle() },
    OFFER_MS
  );
}
const OFFER_MS = 10_000;

let lastPrevAt: number | null = null;
/** "Önceki"ye basıldı: hemen ardından gelen "sonraki" düzeltme sayılır. */
export function notePrev(): void {
  lastPrevAt = Date.now();
}

/**
 * Neyin yazılacağına ortak çekirdek karar verir (learning/listen.ts
 * `classifyExit`): yanlış tuş, gezinme ve çalma hatası zevk sinyali değildir.
 */
export function recordOutgoing(s: PlayerState, reason: ExitReason): void {
  const cur = s.current;
  if (!cur) return;
  // Haftalık Keşif de öneridir: liste gibi çalınır ama şarkıları motor seçti.
  const isRec = !!cur.isRecommendation || cur.playlistId === WEEKLY_ID;
  const verdict = classifyExit({
    reason,
    positionMs: s.positionMs,
    durationMs: s.durationMs,
    sincePrevMs: lastPrevAt === null ? null : Date.now() - lastPrevAt,
    isRec: !!cur.isRecommendation,
  });
  if (verdict.record) {
    // Dinleme hangi listede olduysa o listeye yazılır: liste kendi zevkini
    // buradan türetir.
    const listId = isRealPlaylist(cur.playlistId) ? cur.playlistId : null;
    const context = listenContext({
      filteredDiscovery:
        s.radioActive && s.radioPlaylistId === DISCOVERY_ID && s.discoveryFilters.length > 0,
      isolatedList: !!listId && getPlaylistStyle(listId).isolate,
      virtualList: !!cur.playlistId && cur.playlistId !== DISCOVERY_ID,
      isRec,
    });
    void recordPlay(cur, s.positionMs, context, listId, {
      isRec,
      seedArtist: cur.seedArtist,
    }).then(() => (verdict.mood ? loadMood() : undefined));
    if (listId) invalidatePlaylistTaste(listId);
  }
  noteSkips(s, verdict);
  if (verdict.skipped) {
    usePlayerStore.setState({ skippedRecIds: new Set(s.skippedRecIds).add(cur.id) });
  }
}
