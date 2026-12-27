import { useRef } from "react";
import { FlaskConical, X } from "lucide-react";
import type { QueueItem } from "../../types";
import { formatMs } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { reasonText } from "../../lib/recommender";
import { useListMotion } from "../../lib/useListMotion";
import { usePlayerStore } from "../../store/usePlayerStore";
import { useSettingsStore } from "../../store/useSettingsStore";

/** Sıradaki öneriler. Gerekçe yalnız üstüne gelince görünür: liste sakin kalsın. */
export default function DiscoverQueue({ items, offset }: { items: QueueItem[]; offset: number }) {
  const t = useT();
  const lang = useSettingsStore((s) => s.language);
  const jumpTo = usePlayerStore((s) => s.jumpTo);
  const remove = usePlayerStore((s) => s.removeFromQueue);
  const list = useRef<HTMLDivElement>(null);
  const ghosts = useRef<HTMLDivElement>(null);
  useListMotion(list, ghosts, items.map((i) => i.uid));

  return (
    <div className="relative">
      <div ref={ghosts} aria-hidden className="pointer-events-none absolute inset-0" />
      <div ref={list} className="relative">
        {items.map((item, i) => {
          const reason = reasonText(item.recReason, lang);
          return (
            <div
              key={item.uid}
              data-row={item.uid}
              className="group flex items-center rounded-lg pr-2 transition-colors focus-within:bg-surface hover:bg-surface"
            >
              <button
                onClick={() => jumpTo(offset + i)}
                title={reason || undefined}
                className="flex min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left"
              >
                <span className="h-11 w-11 shrink-0 overflow-hidden rounded-md bg-surface-2">
                  {item.thumbnail && (
                    <img
                      src={item.thumbnail}
                      alt=""
                      loading="lazy"
                      draggable={false}
                      className="h-full w-full object-cover"
                    />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-sm">{item.title}</span>
                    {item.isProbe && (
                      <span title={t("discover.probeHint")} className="shrink-0 text-accent">
                        <FlaskConical size={12} aria-label={t("discover.probe")} />
                      </span>
                    )}
                  </span>
                  <span className="block truncate text-xs text-muted">{item.artist}</span>
                </span>
                {reason && (
                  <span className="hidden max-w-[45%] truncate text-xs text-faint opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 md:block">
                    {reason}
                  </span>
                )}
                <span className="tnum shrink-0 text-xs text-faint">{formatMs(item.durationMs)}</span>
              </button>
              <button
                onClick={() => remove(item.uid)}
                aria-label={t("queue.remove")}
                title={t("queue.remove")}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-faint opacity-0 transition-opacity hover:text-text focus-visible:opacity-100 group-hover:opacity-100"
              >
                <X size={14} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
