import { useState, useRef, useEffect } from "react";
import Popover from "./Popover";
import { Check, Moon } from "lucide-react";
import { usePlayerStore } from "../store/usePlayerStore";
import { useT } from "../lib/i18n";

const OPTIONS = [15, 30, 45, 60, 90, 120];
const MAX_HOURS = 23;

/** Girdi metni → 0..max arası tam sayı (boş ya da geçersiz = 0). */
function toCount(raw: string, max: number): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
}

export default function SleepTimerButton() {
  const t = useT();
  const sleepEndsAt = usePlayerStore((s) => s.sleepTimerEndsAt);
  const afterTrack = usePlayerStore((s) => s.sleepAfterTrack);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const active = sleepEndsAt != null;

  const remainingMin = useSleepRemaining(sleepEndsAt);

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        title={t("sleep.title")}
        className={`flex items-center gap-1 ${
          active || afterTrack ? "text-accent" : "text-muted hover:text-text"
        }`}
      >
        <Moon size={16} />
        {active && <span className="tnum text-[10px] font-medium">{remainingMin}</span>}
      </button>

      <Popover anchor={ref} open={open} onClose={() => setOpen(false)} placement="up" width={220}>
        <SleepTimerOptions onDone={() => setOpen(false)} />
      </Popover>
    </div>
  );
}

/**
 * Uyku seçenekleri — hem tek başına düğmenin açılır menüsü hem alt barın
 * "⋯" menüsündeki alt sayfa bunu kullanır (tek kaynak).
 */
export function SleepTimerOptions({ onDone }: { onDone: () => void }) {
  const t = useT();
  const sleepEndsAt = usePlayerStore((s) => s.sleepTimerEndsAt);
  const setSleepTimer = usePlayerStore((s) => s.setSleepTimer);
  const afterTrack = usePlayerStore((s) => s.sleepAfterTrack);
  const setSleepAfterTrack = usePlayerStore((s) => s.setSleepAfterTrack);
  const remainingMin = useSleepRemaining(sleepEndsAt);
  const active = sleepEndsAt != null;
  return (
    <>
          {active && (
            <button
              onClick={() => {
                setSleepTimer(null);
                onDone();
              }}
              className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-sm text-muted hover:bg-surface-3"
            >
              <span>{t("sleep.remaining", { n: remainingMin })}</span>
              <span className="text-down">{t("common.cancel")}</span>
            </button>
          )}
          {afterTrack && (
            <button
              onClick={() => {
                setSleepAfterTrack(false);
                onDone();
              }}
              className="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-sm text-accent hover:bg-surface-3"
            >
              <span>{t("sleep.afterTrack")}</span>
              <span className="text-down">{t("common.cancel")}</span>
            </button>
          )}
          {(active || afterTrack) && <div className="my-1 h-px bg-border" />}
          {/* ⭐ "Şarkı bitince dur": süreye değil PARÇAYA bağlı uyku —
              dinlediğin şarkı yarıda kesilmesin. */}
          {!afterTrack && (
            <button
              onClick={() => {
                setSleepAfterTrack(true);
                onDone();
              }}
              className="block w-full rounded px-2.5 py-1.5 text-left text-sm text-muted hover:bg-surface-3 hover:text-text"
            >
              {t("sleep.afterTrack")}
            </button>
          )}
          <div className="mt-1 grid grid-cols-3 gap-1">
            {OPTIONS.map((m) => (
              <button
                key={m}
                onClick={() => {
                  setSleepTimer(m);
                  onDone();
                }}
                className="tnum rounded-md bg-surface-2 py-1.5 text-center text-xs text-muted transition-colors hover:bg-accent hover:text-bg"
              >
                {t("sleep.minShort", { n: m })}
              </button>
            ))}
          </div>
          <CustomSleep
            onStart={(minutes) => {
              setSleepTimer(minutes);
              onDone();
            }}
          />
    </>
  );
}

/** Özel süre: saat + dakika. Enter ya da düğme başlatır. */
function CustomSleep({ onStart }: { onStart: (minutes: number) => void }) {
  const t = useT();
  const [hours, setHours] = useState("");
  const [minutes, setMinutes] = useState("");
  const total = toCount(hours, MAX_HOURS) * 60 + toCount(minutes, 59);

  const field = (
    value: string,
    onChange: (v: string) => void,
    max: number,
    unit: string,
    label: string
  ) => (
    <label className="flex min-w-0 flex-1 items-center gap-1 rounded-md bg-surface-2 px-2 py-1 text-xs text-faint focus-within:ring-1 focus-within:ring-accent">
      <input
        inputMode="numeric"
        value={value}
        maxLength={2}
        placeholder="0"
        aria-label={label}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, "");
          onChange(digits === "" ? "" : String(toCount(digits, max)));
        }}
        className="tnum w-full min-w-0 bg-transparent text-right text-sm text-text outline-none placeholder:text-faint"
      />
      {unit}
    </label>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (total > 0) onStart(total);
      }}
      className="mt-1.5 flex items-center gap-1"
    >
      {field(hours, setHours, MAX_HOURS, t("sleep.hourUnit"), t("sleep.hours"))}
      {field(minutes, setMinutes, 59, t("sleep.minUnit"), t("sleep.minutesLabel"))}
      <button
        type="submit"
        disabled={total === 0}
        title={t("sleep.start")}
        aria-label={t("sleep.start")}
        className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-accent text-bg transition-opacity disabled:opacity-30"
      >
        <Check size={14} />
      </button>
    </form>
  );
}

/** Kalan dakika (saniyede bir tazelenir). */
export function useSleepRemaining(sleepEndsAt: number | null): number {
  const [now, setNow] = useState(Date.now());
  const active = sleepEndsAt != null;
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return active ? Math.max(0, Math.ceil(((sleepEndsAt as number) - now) / 60000)) : 0;
}
