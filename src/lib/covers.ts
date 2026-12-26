import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { isTauri } from "./db";

// ÇEVRİMDIŞI KAPAKLAR (Rust tarafı: covers.rs). Tek yerde çözülür: yüklenemeyen
// HERHANGİ bir uzak <img> için diskteki kopya denenir. Kapak gösteren on küsur
// bileşenin hiçbiri bunu bilmek zorunda değil; çevrimiçiyken hiç çalışmaz.

/** Adres → blob adresi (null = diskte de yok). Aynı kapak bir kez okunur. */
const local = new Map<string, Promise<string | null>>();

async function read(url: string): Promise<string | null> {
  try {
    const bytes = await invoke<ArrayBuffer>("cover_bytes", { url });
    return bytes.byteLength > 0 ? URL.createObjectURL(new Blob([bytes])) : null;
  } catch {
    return null;
  }
}

function onImageError(e: Event): void {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.src.startsWith("https://")) return;
  const url = img.src;
  const found = local.get(url) ?? read(url);
  local.set(url, found);
  void found.then((blob) => {
    if (img.src !== url) return; // bu arada başka kapağa geçti
    if (blob) img.src = blob;
    else img.dataset.missing = ""; // kırık resim simgesi yerine boş zemin (index.css)
  });
}

/** Ağ gelince gösterilemeyen kapaklar yeniden istenir. */
function retryMissing(): void {
  for (const img of document.querySelectorAll<HTMLImageElement>("img[data-missing]")) {
    const url = img.src;
    img.src = url;
  }
}

export function installCoverFallback(): void {
  if (!isTauri()) return;
  // `error` kabarcıklanmaz → yakalama aşamasında dinlenir.
  document.addEventListener("error", onImageError, true);
  document.addEventListener(
    "load",
    (e) => {
      if (e.target instanceof HTMLImageElement) delete e.target.dataset.missing;
    },
    true,
  );
  window.addEventListener("online", retryMissing);
}

/** @param all liste indirilenlerin tamamı mı (gerisi diskten silinir) */
export async function cacheCovers(tracks: Track[], all = false): Promise<void> {
  if (!isTauri()) return;
  const urls = tracks.map((tr) => tr.thumbnail).filter((u): u is string => !!u);
  try {
    await invoke("cache_covers", { urls, all });
    local.clear(); // yeni inen kapaklar "yok" diye hatırlanmasın
  } catch (e) {
    console.warn("[resonance] kapaklar saklanamadı:", e);
  }
}
