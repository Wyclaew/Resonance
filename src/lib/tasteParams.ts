// Öğrenme eşikleri çekirdekte (`src/lib/learning/`); burada yalnız önbellek sürümü var.
export {
  artistKey,
  COMPLETE_RATIO,
  durationFit,
  isComplete,
  isSkip,
  listenRatio,
  scriptFit,
  SKIP_MS,
  SKIP_RATIO,
  titleScript,
  type TitleScript,
} from "./learning";

/**
 * Zevk sinyalleri önbelleğinin sürümü. Oy, dinleme ya da senkronla gelen veri
 * sinyalleri değiştirdiğinde artırılır → bir sonraki öneri taze hesaplar.
 * (Burada, çünkü bu dosyanın hiç bağımlılığı yok: history/playlists/engine
 * döngüsel import olmadan çağırabilir.)
 */
let tasteEpoch = 0;
export function bumpTasteEpoch(): void {
  tasteEpoch += 1;
}
export function currentTasteEpoch(): number {
  return tasteEpoch;
}
