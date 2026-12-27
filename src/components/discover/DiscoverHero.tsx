import { Ban, Lock, Shuffle, TrendingUp, X } from "lucide-react";
import type { QueueItem } from "../../types";
import { useT } from "../../lib/i18n";
import { reasonText } from "../../lib/recommender";
import { usePlayerStore } from "../../store/usePlayerStore";
import { useSettingsStore } from "../../store/useSettingsStore";

/**
 * Çalan öneri ve onu yönlendiren iki karar: "böyle devam et" ya da "başka tarz".
 * İkisi de çalanı bozmaz, yalnız sıradakileri değiştirir. Oynat/duraklat burada
 * yok: alt barda zaten var.
 */
export default function DiscoverHero({
  item,
  onBlock,
}: {
  item: QueueItem;
  onBlock: (artist: string) => void;
}) {
  const t = useT();
  const lang = useSettingsStore((s) => s.language);
  const busy = usePlayerStore((s) => s.discovering);
  const locked = usePlayerStore((s) => s.lockedSeedArtist);
  const setLocked = usePlayerStore((s) => s.setLockedSeedArtist);
  const moreLikeThis = usePlayerStore((s) => s.moreLikeThis);
  const changeStyle = usePlayerStore((s) => s.changeStyle);
  const reason = reasonText(item.recReason, lang);
  const pill =
    "flex h-9 items-center gap-1.5 rounded-full px-4 text-sm font-medium transition active:scale-[0.97] disabled:opacity-40";

  return (
    <section className="relative isolate overflow-hidden rounded-xl border border-border bg-surface">
      {item.thumbnail && (
        <img
          key={`wash-${item.uid}`}
          src={item.thumbnail}
          alt=""
          aria-hidden
          draggable={false}
          className="animate-wash absolute inset-0 -z-10 h-full w-full object-cover"
        />
      )}
      <div className="flex items-center gap-6 p-5">
        <div className="h-36 w-36 shrink-0 overflow-hidden rounded-lg bg-surface-2 shadow-xl shadow-black/30">
          {item.thumbnail && (
            <img
              key={item.uid}
              src={item.thumbnail}
              alt=""
              draggable={false}
              className="animate-pop-in h-full w-full object-cover"
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div key={item.uid} className="animate-fade-in">
            {reason && <p className="truncate text-xs text-muted">{reason}</p>}
            <h2 className="font-display mt-1 truncate text-2xl font-semibold leading-tight">
              {item.title}
            </h2>
            <p className="mt-0.5 truncate text-sm text-muted">{item.artist}</p>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              onClick={() => void moreLikeThis(item)}
              disabled={busy}
              title={t("discover.moreLikeHint")}
              className={`${pill} bg-text text-bg hover:opacity-90`}
            >
              <TrendingUp size={15} />
              {t("discover.moreLike")}
            </button>
            <button
              onClick={() => void changeStyle()}
              disabled={busy}
              title={t("discover.changeStyleHint")}
              className={`${pill} bg-surface-3 text-text hover:bg-border-strong`}
            >
              <Shuffle size={15} />
              {t("discover.changeStyle")}
            </button>
            <button
              onClick={() => onBlock(item.artist)}
              title={t("discover.blockHint")}
              aria-label={t("discover.blockHint")}
              className="grid h-9 w-9 place-items-center rounded-full text-muted transition hover:bg-surface-3 hover:text-down active:scale-[0.97]"
            >
              <Ban size={16} />
            </button>
            {locked && (
              <button
                onClick={() => setLocked(null)}
                title={t("discover.unlock")}
                className="animate-pop-in flex h-9 min-w-0 items-center gap-1.5 rounded-full bg-accent/15 px-3 text-xs text-accent"
              >
                <Lock size={12} className="shrink-0" />
                <span className="truncate capitalize">{locked}</span>
                <X size={12} className="shrink-0" />
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
