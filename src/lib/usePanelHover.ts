import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";

const HOVERABLE = ".mb-btn, .mb-track";

/**
 * Menü çubuğu panelinde `:hover` yerine `data-hover`.
 *
 * Panel odağı çalmadan açılır; WebKit ise anahtar olmayan pencerede imleç
 * hareketini sayfaya vermez, `:hover` ya hiç gelmez ya da son tıklanan düğmede
 * takılı kalır. İki kaynak aynı işareti yürütür: üstüne gelerek açıkken Rust'tan
 * gelen konum, sabitken sayfanın kendi olayları.
 */
export function usePanelHover(visible: boolean): void {
  useEffect(() => {
    if (!visible) return;
    let current: Element | null = null;
    const moveTo = (x: number, y: number) => {
      const next = document.elementFromPoint(x, y)?.closest(HOVERABLE) ?? null;
      if (next === current) return;
      current?.removeAttribute("data-hover");
      next?.setAttribute("data-hover", "");
      current = next;
    };
    const clear = () => moveTo(-1, -1);
    const onMove = (e: PointerEvent) => {
      // Sürüklerken işaret, tutulan çubukta kalır.
      if (e.buttons === 0) moveTo(e.clientX, e.clientY);
    };
    window.addEventListener("pointermove", onMove);
    document.documentElement.addEventListener("pointerleave", clear);
    const sub = listen<[number, number]>("menubar-pointer", ({ payload: [x, y] }) => moveTo(x, y));
    return () => {
      window.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", clear);
      void sub.then((off) => off());
      clear();
    };
  }, [visible]);
}
