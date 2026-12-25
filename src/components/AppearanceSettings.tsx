import { Check } from "lucide-react";
import { useT, type TrKey } from "../lib/i18n";
import { LOOKS, parseLook, type Look } from "../lib/look";
import { useSettingsStore } from "../store/useSettingsStore";
import LookBackdrop from "./LookBackdrop";
import Toggle from "./Toggle";

// Görünüm seçici + güç tasarrufu + ses yükseltici. Kendi kendine yeter;
// SettingsView'a tek satırla takılır: <AppearanceSettings />

const LOOK_LABEL: Record<Look, TrKey> = {
  plain: "look.plain",
  vinyl: "look.vinyl",
  phosphor: "look.phosphor",
  aurora: "look.aurora",
  print: "look.print",
};

export default function AppearanceSettings() {
  const t = useT();
  const look = useSettingsStore((s) => parseLook(s.look));
  const powerSave = useSettingsStore((s) => s.powerSave);
  const volumeBoost = useSettingsStore((s) => s.volumeBoost);
  const update = useSettingsStore((s) => s.update);

  return (
    <div className="max-w-2xl">
      <div
        role="radiogroup"
        aria-label={t("look.title")}
        className="grid grid-cols-3 gap-3 pb-4 sm:grid-cols-5"
      >
        {LOOKS.map((l) => (
          <LookCard
            key={l}
            look={l}
            label={t(LOOK_LABEL[l])}
            selected={l === look}
            onSelect={() => void update("look", l)}
          />
        ))}
      </div>
      <SwitchRow
        label={t("motion.powerSave")}
        checked={powerSave}
        onChange={(v) => void update("powerSave", v)}
      />
      <SwitchRow
        label={t("volume.boost")}
        checked={volumeBoost}
        onChange={(v) => void update("volumeBoost", v)}
      />
    </div>
  );
}

function SwitchRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-6 border-t border-border py-4">
      <span className="text-sm font-medium">{label}</span>
      <Toggle checked={checked} onChange={onChange} />
    </div>
  );
}

/** Uygulamanın küçük bir canlı kopyası; hareket üzerine gelince başlar. */
function LookCard({
  look,
  label,
  selected,
  onSelect,
}: {
  look: Look;
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={`look-card group text-left ${selected ? "is-selected" : ""}`}
    >
      <div
        data-look={look}
        className={`relative aspect-[8/5] overflow-hidden rounded-lg border bg-bg text-text ${
          selected ? "border-accent ring-1 ring-accent" : "border-border"
        }`}
      >
        <div className="look-stage">
          <LookBackdrop look={look} preview />
          <div className="absolute left-8 top-10 h-9 w-52 rounded-lg bg-text opacity-90" />
          <div className="absolute left-8 top-24 h-5 w-80 rounded-md bg-muted opacity-60" />
          <div className="absolute inset-x-0 bottom-0 flex h-20 items-center gap-6 border-t border-border bg-surface px-8">
            <span className="h-11 w-11 rounded-full bg-text" />
            <span className="h-3 flex-1 rounded-full bg-surface-3">
              <span className="block h-full w-2/5 rounded-full bg-accent" />
            </span>
          </div>
        </div>
      </div>
      <span className="mt-1.5 flex items-center gap-1 text-xs text-muted group-hover:text-text">
        {label}
        {selected && <Check size={12} className="text-accent" />}
      </span>
    </button>
  );
}
