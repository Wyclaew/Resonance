import "../styles/ui.css";
import { useT } from "../lib/i18n";

/** "Bu liste çalıyor" göstergesi. Duraklatılınca çubuklar olduğu yerde donar. */
export default function PlayingBars({
  moving,
  size = 14,
  className = "",
}: {
  moving: boolean;
  size?: number;
  className?: string;
}) {
  const t = useT();
  const label = t(moving ? "playlist.nowPlaying" : "playlist.nowPaused");
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-moving={moving}
      className={`playing-bars text-accent ${className}`}
      style={{ width: size, height: size }}
    >
      <i />
      <i />
      <i />
    </span>
  );
}
