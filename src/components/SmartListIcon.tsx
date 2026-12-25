import "../styles/ui.css";
import {
  CheckCheck,
  Compass,
  Flame,
  Hourglass,
  MoonStar,
  SkipForward,
  type LucideIcon,
} from "lucide-react";
import type { CSSProperties } from "react";
import type { SmartListId } from "../lib/smartLists";

// Her akıllı listenin kendi rengi (oklch ton açısı) ve simgesi var; eskiden
// altısı da aynı kutuydu ve ada bakmadan ayırt edilemiyordu.
const ICONS: Record<SmartListId, { icon: LucideIcon; hue: number }> = {
  discoverWeek: { icon: Compass, hue: 175 },
  mostPlayed: { icon: Flame, hue: 40 },
  completed: { icon: CheckCheck, hue: 145 },
  night: { icon: MoonStar, hue: 270 },
  forgotten: { icon: Hourglass, hue: 225 },
  neverFinished: { icon: SkipForward, hue: 5 },
};

export default function SmartListIcon({ id }: { id: SmartListId }) {
  const { icon: Icon, hue } = ICONS[id];
  return (
    <div
      className="smart-icon h-12 w-12 rounded-lg"
      style={{ "--hue": hue } as CSSProperties}
    >
      <Icon size={22} strokeWidth={2} />
    </div>
  );
}
