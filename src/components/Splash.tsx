import { useEffect, useState } from "react";
import Logo from "./Logo";
import { motionOn, useMotion } from "../lib/motion";

// AÇILIŞ: perde yedi çubuktur (logodaki gibi). Logo nabız gibi atar, sonra
// çubuklar ortadan kenara doğru alt bara iner ve uygulama arkadan görünür.
// Uygulama bu sırada altta normal kurulur; hiçbir şey beklemez. Tıklayınca geçilir.

const TOTAL_MS = 1_150;
const COLUMNS = [0, 1, 2, 3, 4, 5, 6];
const CENTER = 3;

export default function Splash() {
  const motion = useMotion();
  const [done, setDone] = useState(() => !motionOn());

  useEffect(() => {
    if (done) return;
    const id = setTimeout(() => setDone(true), TOTAL_MS);
    return () => clearTimeout(id);
  }, [done]);

  if (done || !motion) return null;
  return (
    <div
      aria-hidden
      onPointerDown={() => setDone(true)}
      className="splash fixed inset-0 z-[120] overflow-hidden"
    >
      {COLUMNS.map((i) => (
        <span
          key={i}
          className="splash-col"
          style={{
            left: `${(i * 100) / COLUMNS.length}%`,
            animationDelay: `${520 + Math.abs(i - CENTER) * 60}ms`,
          }}
        />
      ))}
      <Logo className="splash-logo text-accent" />
    </div>
  );
}
