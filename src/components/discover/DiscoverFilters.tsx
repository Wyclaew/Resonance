import { ChevronDown, SlidersHorizontal, X } from "lucide-react";
import { DISCOVERY_FILTERS } from "../../lib/filters";
import { useT } from "../../lib/i18n";
import { useSettingsStore } from "../../store/useSettingsStore";

const MIX = [
  { value: 0, label: "discover.mix0" },
  { value: 0.5, label: "discover.mix1" },
  { value: 1, label: "discover.mix2" },
] as const;

/** Seçim taslaktır: "Yeni keşif"e basılınca uygulanır (her parti ~6 radyo çağrısı). */
export default function DiscoverFilters({
  draft,
  onChange,
  open,
  onToggle,
}: {
  draft: string[];
  onChange: (ids: string[]) => void;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const mix = useSettingsStore((s) => s.discoverFilterMix);
  const update = useSettingsStore((s) => s.update);
  const flip = (id: string) =>
    onChange(draft.includes(id) ? draft.filter((x) => x !== id) : [...draft, id]);
  const chosen = draft.flatMap((id) => DISCOVERY_FILTERS.find((f) => f.id === id) ?? []);
  const nearestMix = MIX.reduce((a, b) => (Math.abs(b.value - mix) < Math.abs(a.value - mix) ? b : a));

  return (
    <section data-tour="filters">
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={onToggle}
          aria-expanded={open}
          className={`flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors ${
            open ? "border-border-strong bg-surface-2 text-text" : "border-border text-muted hover:text-text"
          }`}
        >
          <SlidersHorizontal size={13} />
          {t("discover.filters")}
          <ChevronDown size={13} className={`transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        {!open &&
          chosen.map((f) => (
            <button
              key={f.id}
              onClick={() => flip(f.id)}
              title={t("common.remove")}
              className="animate-pop-in flex h-8 items-center gap-1 rounded-full bg-accent/15 px-3 text-xs text-accent"
            >
              {t(f.labelKey)}
              <X size={12} />
            </button>
          ))}
      </div>

      {open && (
        <div className="animate-fade-in mt-3 space-y-3 rounded-xl border border-border bg-surface p-4">
          {(["mood", "genre"] as const).map((kind) => (
            <div key={kind} className="flex gap-4">
              <div className="w-16 shrink-0 pt-1.5 text-xs text-faint">
                {t(kind === "mood" ? "discover.moodGroup" : "discover.genreGroup")}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {DISCOVERY_FILTERS.filter((f) => f.kind === kind).map((f) => {
                  const on = draft.includes(f.id);
                  return (
                    <button
                      key={f.id}
                      onClick={() => flip(f.id)}
                      aria-pressed={on}
                      className={`h-7 whitespace-nowrap rounded-full px-3 text-xs transition active:scale-95 ${
                        on ? "bg-accent text-bg" : "bg-surface-2 text-muted hover:text-text"
                      }`}
                    >
                      {t(f.labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          {/* Filtre varsayılan olarak zevkten AYRIDIR; isteyen buradan katar. */}
          {draft.length > 0 && (
            <div className="animate-fade-in flex flex-wrap items-center gap-1 border-t border-border pt-3">
              {MIX.map((m) => (
                <button
                  key={m.value}
                  onClick={() => void update("discoverFilterMix", m.value)}
                  aria-pressed={m === nearestMix}
                  className={`h-7 rounded-full px-3 text-xs transition-colors ${
                    m === nearestMix ? "bg-surface-3 text-text" : "text-muted hover:text-text"
                  }`}
                >
                  {t(m.label)}
                </button>
              ))}
              <button
                onClick={() => onChange([])}
                className="ml-auto h-7 px-2 text-xs text-muted hover:text-text"
              >
                {t("discover.clear")}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
