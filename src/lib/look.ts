// GÖRÜNÜM (look): koyu/açık temadan ve vurgu renginden BAĞIMSIZ üçüncü katman.
// Her görünüm yüzeyi, arka plan sahnesini ve hareket dilini değiştirir; ikisinin
// de koyu ve açık hâli vardır. Stiller index.css'te `data-look` altında.

export const LOOKS = ["plain", "vinyl", "phosphor", "aurora", "print"] as const;
export type Look = (typeof LOOKS)[number];

/** Tanınmayan değer (yeni sürümden senkronlanmış olabilir) sade görünüme düşer. */
export function parseLook(v: unknown): Look {
  return LOOKS.includes(v as Look) ? (v as Look) : "plain";
}

export function applyLook(look: Look): void {
  document.documentElement.setAttribute("data-look", look);
}

// İLK BOYAMA: ayarlar DB'den gelene kadar geçen kısa sürede (açılış animasyonu
// tam o an oynuyor) yanlış tema görünmesin diye son görünüm hatırlanır. Asıl
// kaynak yine DB'dir; bu yalnız başlangıç değeridir.
const KEY = "resonance.firstPaint";

export interface FirstPaint {
  look: Look;
  theme: "dark" | "light" | "system";
  accentColor: string;
}

export function readFirstPaint(): Partial<FirstPaint> {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    const out: Partial<FirstPaint> = { look: parseLook(o.look) };
    if (o.theme === "dark" || o.theme === "light" || o.theme === "system") out.theme = o.theme;
    if (typeof o.accentColor === "string" && /^#[\da-f]{6}$/i.test(o.accentColor))
      out.accentColor = o.accentColor;
    return out;
  } catch {
    return {};
  }
}

export function rememberFirstPaint(p: FirstPaint): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* yalnız ilk boyama etkilenir */
  }
}
