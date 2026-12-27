import { useLayoutEffect, useRef, type RefObject } from "react";
import { motionOn } from "./motion";

const MOVE_MS = 260;
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
/** Aynı anda en çok bu kadar satır girer/çıkar gibi görünür; gerisi hemen yerine oturur. */
const MAX_ANIMATED = 12;

/**
 * Kuyruk değişince satırlar sıçramasın: kalan yerine kayar, yeni gelen belirir,
 * giden yerinde söner. Satırlar `data-row="<kimlik>"` taşır.
 *
 * Giden satırı React silmiştir; kopyası `ghosts` katmanına konur (React'in
 * çocuklarına dışarıdan düğüm eklemek onun ağacını bozardı).
 */
export function useListMotion(
  list: RefObject<HTMLElement>,
  ghosts: RefObject<HTMLElement>,
  ids: string[]
): void {
  const before = useRef<Map<string, { top: number; el: HTMLElement }> | null>(null);
  const signature = ids.join("|");

  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    const now = new Map<string, { top: number; el: HTMLElement }>();
    for (const el of box.querySelectorAll<HTMLElement>("[data-row]")) {
      now.set(el.dataset.row!, { top: el.offsetTop, el });
    }
    const old = before.current;
    before.current = now;
    if (!old || !motionOn()) return;

    let moved = 0;
    for (const [id, { top, el }] of now) {
      if (moved >= MAX_ANIMATED) break;
      const was = old.get(id);
      if (was && was.top === top) continue;
      moved++;
      el.animate(
        was
          ? [{ transform: `translateY(${was.top - top}px)` }, { transform: "none" }]
          : [{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }],
        { duration: MOVE_MS, easing: EASE, delay: was ? 0 : Math.min(moved, 8) * 25, fill: "backwards" }
      );
    }

    const layer = ghosts.current;
    if (!layer) return;
    let left = 0;
    for (const [id, { top, el }] of old) {
      if (now.has(id) || left >= MAX_ANIMATED) continue;
      left++;
      const ghost = el.cloneNode(true) as HTMLElement;
      delete ghost.dataset.row;
      ghost.setAttribute("inert", ""); // sönen kopyaya Tab ile gidilmesin
      Object.assign(ghost.style, { position: "absolute", top: `${top}px`, left: "0", right: "0" });
      layer.append(ghost);
      const out = ghost.animate(
        [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(-24px)" }],
        { duration: 180, easing: "ease-in", fill: "forwards" }
      );
      out.onfinish = out.oncancel = () => ghost.remove();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);
}
