import { useSyncExternalStore } from "react";

// Ağ durumu. `navigator.onLine` yalnız "arayüz yok"u kesin bilir: false ise
// gerçekten çevrimdışıyız, true ise internet yine de olmayabilir. Bu yüzden
// burada yalnız BOŞUNA bekletmemek için kullanılır (yt-dlp ağ yokken tek
// çağrıda ~30 sn deniyor, ölçüldü).

export function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function subscribe(fn: () => void): () => void {
  window.addEventListener("online", fn);
  window.addEventListener("offline", fn);
  return () => {
    window.removeEventListener("online", fn);
    window.removeEventListener("offline", fn);
  };
}

/** Ağ gidip gelince yeniden çizer; bekleyen işler bununla kendiliğinden döner. */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, () => !isOffline());
}
