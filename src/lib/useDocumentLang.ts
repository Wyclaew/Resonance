import { useEffect } from "react";
import { useSettingsStore } from "../store/useSettingsStore";

/**
 * `<html lang>` arayüz diliyle aynı olsun. CSS `uppercase` harf çevirisini
 * buna göre yapar: "tr" kalınca İngilizce başlık "PLAYLİSTS" görünüyordu.
 */
export function useDocumentLang(): void {
  const lang = useSettingsStore((s) => s.language);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
}
