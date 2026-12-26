import { useCallback, useEffect, useMemo, useRef } from "react";
import { useMotion } from "./motion";

/** Tick ile animasyon arasında bu kadar fark olunca düzeltilir (ms). */
const DRIFT_MS = 180;

/**
 * İlerleme çubuğu: parçanın tamamı TEK tarayıcı animasyonudur, tick'ler yalnız
 * kayma olursa düzeltir. Böylece çubuk tam akıcı yürür ama JS kare başına
 * çalışmaz. Hareket kapalıysa animasyon durur, konum tick'lerle atlar.
 */
export function usePlaybackBar() {
  const fill = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const anims = useRef<{ dur: number; list: Animation[] } | null>(null);
  const motion = useMotion();
  const motionRef = useRef(motion);
  motionRef.current = motion;

  const stop = useCallback(() => {
    anims.current?.list.forEach((a) => a.cancel());
    anims.current = null;
  }, []);

  const sync = useCallback(
    (ms: number, dur: number, playing: boolean) => {
      if (dur <= 0) return stop();
      if (anims.current?.dur !== dur) {
        stop();
        const opts: KeyframeAnimationOptions = { duration: dur, fill: "both" };
        const list = [
          fill.current?.animate(
            [{ transform: "translateX(-100%)" }, { transform: "translateX(0)" }],
            opts
          ),
          knob.current?.animate(
            [{ transform: "translateX(0)" }, { transform: "translateX(100%)" }],
            opts
          ),
        ].filter((a): a is Animation => Boolean(a));
        list.forEach((a) => a.pause());
        anims.current = { dur, list };
      }
      const run = playing && motionRef.current;
      for (const a of anims.current.list) {
        const at = Number(a.currentTime ?? 0);
        // Sona gelmiş animasyona play() demek başa sarardı.
        const to = Math.min(ms, dur - 1);
        if (!run && a.playState !== "paused") a.pause();
        if (!run || Math.abs(at - to) > DRIFT_MS) a.currentTime = to;
        if (run && a.playState !== "running") a.play();
      }
    },
    [stop]
  );

  useEffect(() => stop, [stop]);
  return useMemo(() => ({ fill, knob, dragging, sync, stop }), [sync, stop]);
}
