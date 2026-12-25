// Biten ya da geçilen parçanın dinleme ve zevk sinyali.
import { recordPlay } from "../../lib/history";
import {
  getPlaylistStyle,
  invalidatePlaylistTaste,
  isRealPlaylist,
} from "../../lib/playlistProfile";
import { noteListen } from "../../lib/mood";
import type { ExitReason } from "../../lib/advance";
import type { PlayerState } from "./types";
import { DISCOVERY_ID, WEEKLY_ID } from "./types";
import { usePlayerStore } from "../usePlayerStore";

// ⭐ YANLIŞ TUŞ / GEZİNME GÜRÜLTÜSÜ FİLTRESİ
//
// Problem: kullanıcı sevmediği şarkıyı geçmek için "sonraki"ye basacakken
// yanlışlıkla "önceki"ye basıyor. Eski kod bunu ölçüsüzce sinyale çeviriyordu:
//  • geçilen şarkı 1-2 sn çalmış görünüyordu → recommender'da <5sn = −0.35 ceza,
//  • geri dönülen (SEVDİĞİ) şarkı da 1-2 sn çalıp yine −0.35 yiyordu,
//  • üstüne öneriyse `skippedRecIds`'e giriyordu.
// Yani tek yanlış tuş İKİ şarkıya birden haksız ceza yazıyordu.
//
// Kural: "önceki" ve "sıradan atla" bir YARGIY DEĞİL, GEZİNMEDİR. Kısa süreli
// gezinme çıkışları hiç kaydedilmez (ne olumlu ne olumsuz). Uzun dinlemeden
// sonra geri basmak gerçek bir dinlemedir → normal kaydedilir.
// Çalma HATASI (indirilemedi / bozuk dosya) kullanıcının yargısı DEĞİLDİR:
// şarkının çoğu dinlenmediyse hiçbir şey yazılmaz (bkz. recordOutgoing).
export const NAV_NOISE_MS = 10_000; // bu sürenin altında gezinme = gürültü
export const CORRECTION_MS = 8_000; // "önceki"den sonra bu süre içindeki "sonraki" = düzeltme
export let lastPrevAt = 0;
/** "Önceki"ye basıldı: hemen ardından gelen "sonraki" düzeltme sayılır. */
export function notePrev(): void {
  lastPrevAt = Date.now();
}

export function recordOutgoing(s: PlayerState, reason: ExitReason) {
  if (!s.current) return;
  if (reason === "error" && s.positionMs < s.durationMs * 0.5) return;
  const short = s.positionMs < NAV_NOISE_MS;
  // Yanlışlıkla geri basıp hemen ileri basarak düzeltme: o "sonraki" de
  // gezinmedir, kullanıcının o şarkıyı beğenmediği anlamına GELMEZ.
  const correcting =
    reason === "next" && Date.now() - lastPrevAt < CORRECTION_MS;
  const navigating = reason === "prev" || reason === "jump" || correcting;

  if (navigating && short) return; // sinyal yazma — yanlış tuş sayılır

  // Filtreli Keşfet dinlemesi işaretlenir: genel zevk profiline tam
  // ağırlıkla girmesin (v1.9.7, bkz. tasteCore.ts playWeight).
  const filtered =
    s.radioActive &&
    s.radioPlaylistId === DISCOVERY_ID &&
    s.discoveryFilters.length > 0;
  // ⭐ LİSTE PROFİLİ: dinleme hangi listede olduysa o listeye yazılır (liste
  // kendi zevkini buradan türetir). Genel zevke: kendi şarkın hiç, öneriye
  // tepkin sayılır; öneri mi olduğu da bu yüzden yazılır.
  const listId = isRealPlaylist(s.current.playlistId)
    ? s.current.playlistId
    : null;
  const isolated = !!listId && getPlaylistStyle(listId).isolate;
  // Haftalık Keşif de öneridir: liste gibi çalınır ama şarkıları motor seçti.
  const isRec = !!s.current.isRecommendation || s.current.playlistId === WEEKLY_ID;
  const otherList =
    !isRec && !!s.current.playlistId && s.current.playlistId !== DISCOVERY_ID;
  recordPlay(
    s.current,
    s.positionMs,
    filtered || isolated ? "filter" : otherList ? "list" : null,
    listId,
    { isRec, seedArtist: s.current.seedArtist }
  );
  if (listId) invalidatePlaylistTaste(listId);

  // ⭐ OTURUM MODU: bu tarzı ne kadar dinledin? (lib/mood.ts)
  // Gezinme gürültüsü yukarıda elendiği için buraya yalnız gerçek dinlemeler
  // ve gerçek atlamalar düşer — mod profili yanlış tuştan bozulmaz.
  if (reason === "error") {
    // hata kaynaklı geçiş — tarzı cezalandırma
  } else if (!isolated && s.current.isRecommendation && s.durationMs > 0) {
    // Yalıtılmış liste dinlemesi Keşfet'in oturum modunu kaydırmasın.
    noteListen(s.current.seedArtist, s.positionMs / s.durationMs);
  }

  // Ceza YALNIZ gerçek atlamada (kullanıcı bilerek "sonraki" dedi).
  if (
    !navigating &&
    reason === "next" &&
    s.current.isRecommendation &&
    s.positionMs < Math.min(20_000, s.durationMs * 0.3)
  ) {
    const skipped = new Set(s.skippedRecIds);
    skipped.add(s.current.id);
    usePlayerStore.setState({ skippedRecIds: skipped });
  }
}
