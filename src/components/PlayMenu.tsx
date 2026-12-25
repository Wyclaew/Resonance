import { useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ListOrdered,
  Play,
  Shuffle,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import Popover from "./Popover";
import { PLAY_MODES, type PlayMode } from "../lib/playMode";
import { useT, type TrKey } from "../lib/i18n";

const MODES: Record<PlayMode, { icon: LucideIcon; labelKey: TrKey }> = {
  ordered: { icon: ListOrdered, labelKey: "playlist.playOrdered" },
  shuffle: { icon: Shuffle, labelKey: "playlist.playShuffled" },
  smart: { icon: Sparkles, labelKey: "playlist.playSmart" },
};

/**
 * Listenin oynat düğmesi. Büyük düğme bu listede EN SON kullanılan türle çalar
 * (yanındaki simge hangisi olduğunu gösterir), ok üç türü açar.
 */
export default function PlayMenu({
  disabled,
  mode,
  onPlay,
}: {
  disabled: boolean;
  mode: PlayMode;
  onPlay: (mode: PlayMode) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const ModeIcon = MODES[mode].icon;

  return (
    <div ref={boxRef} className="relative mr-1">
      <div className="flex items-stretch overflow-hidden rounded-full bg-accent text-bg">
        <button
          onClick={() => onPlay(mode)}
          disabled={disabled}
          title={t(MODES[mode].labelKey)}
          className="flex items-center gap-2 py-2 pl-4 pr-3 text-sm font-medium transition-opacity hover:opacity-90 disabled:opacity-30"
        >
          <Play size={16} fill="currentColor" /> {t("player.play")}
          {mode !== "ordered" && <ModeIcon size={14} className="opacity-70" />}
        </button>
        <button
          onClick={() => setOpen((v) => !v)}
          disabled={disabled}
          title={t("playlist.playOptions")}
          aria-label={t("playlist.playOptions")}
          aria-expanded={open}
          className="grid w-8 place-items-center border-l border-bg/20 transition-opacity hover:opacity-90 disabled:opacity-30"
        >
          <ChevronDown
            size={15}
            className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`}
          />
        </button>
      </div>

      <Popover anchor={boxRef} open={open} onClose={() => setOpen(false)} width={200}>
        {PLAY_MODES.map((m) => {
          const { icon: Icon, labelKey } = MODES[m];
          return (
            <button
              key={m}
              onClick={() => {
                setOpen(false);
                onPlay(m);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-surface-2"
            >
              <Icon size={15} className="shrink-0 text-accent" />
              <span className="min-w-0 flex-1 truncate">{t(labelKey)}</span>
              {m === mode && <Check size={14} className="shrink-0 text-accent" />}
            </button>
          );
        })}
      </Popover>
    </div>
  );
}
