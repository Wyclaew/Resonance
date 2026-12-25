import { useEffect, useRef } from "react";
import type { Look } from "../lib/look";
import { levels, requestLevels } from "../lib/levels";
import { useMotion } from "../lib/motion";
import { usePlayerStore } from "../store/usePlayerStore";

// Görünümün arka plan sahnesi. Hareketlerin hepsi transform/opacity (birleştirici
// katmanda) — tek istisna fosfor ekranındaki küçük canvas. Müzik durunca plak da
// durur. `preview`: ayarlardaki küçük önizleme (canlı veri istemez).

interface LookBackdropProps {
  look: Look;
  preview?: boolean;
}

export default function LookBackdrop({ look, preview = false }: LookBackdropProps) {
  const playing = usePlayerStore((s) => s.status === "playing");
  if (look === "plain") return null;
  return (
    <div
      aria-hidden
      data-playing={preview || playing ? "" : undefined}
      className="scene pointer-events-none absolute inset-0 overflow-hidden"
    >
      {look === "vinyl" && <VinylScene preview={preview} />}
      {look === "phosphor" && <PhosphorScene preview={preview} />}
      {look === "aurora" && (
        <>
          <span className="aurora-ribbon aurora-a" />
          <span className="aurora-ribbon aurora-b" />
          <span className="aurora-ribbon aurora-c" />
        </>
      )}
      {look === "print" && (
        <>
          <span className="print-ink print-a" />
          <span className="print-ink print-b" />
        </>
      )}
    </div>
  );
}

function VinylScene({ preview }: { preview: boolean }) {
  const cover = usePlayerStore((s) => s.current?.thumbnail);
  return (
    <div className="vinyl-disc">
      <div className="vinyl-spin">
        <div className="vinyl-label">
          {!preview && cover && <img src={cover} alt="" draggable={false} />}
        </div>
      </div>
      <div className="vinyl-glint" />
    </div>
  );
}

const STILL_TRACE =
  "M0 60 C40 60 50 18 80 18 S120 102 160 102 200 34 240 34 280 84 320 84 360 48 400 48 440 70 480 70 520 60 640 60";

function PhosphorScene({ preview }: { preview: boolean }) {
  return (
    <>
      <span className="phosphor-grid" />
      {preview ? (
        <svg className="phosphor-trace" viewBox="0 0 640 120" preserveAspectRatio="none">
          <path d={STILL_TRACE} />
        </svg>
      ) : (
        <PhosphorTrace />
      )}
      <span className="phosphor-beam" />
    </>
  );
}

/** Osiloskop çizgisi: beş bandın her biri kendi dalgasını ekler. */
function PhosphorTrace() {
  const ref = useRef<HTMLCanvasElement>(null);
  const motion = useMotion();
  const playing = usePlayerStore((s) => s.status === "playing");

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const amp = new Float32Array(levels.bands.length);
    let raf = 0;
    let last = 0;

    const paint = (now: number) => {
      const w = canvas.width;
      const h = canvas.height;
      const color = getComputedStyle(canvas).color;
      // Fosfor izi: eski çizgi silinmez, söner.
      ctx.globalCompositeOperation = "destination-out";
      ctx.fillStyle = motion ? "rgba(0,0,0,0.28)" : "#000";
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = 0; x <= w; x += 4) {
        const u = x / w;
        let y = 0;
        for (let b = 0; b < amp.length; b++) {
          y += amp[b] * Math.sin(u * (7 + b * b * 9) + now * 0.0016 * (b + 1.5) + b);
        }
        ctx.lineTo(x, h / 2 + y * 0.2 * h * Math.sin(Math.PI * u));
      }
      ctx.stroke();
    };

    const size = () => {
      const r = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.round(r.width));
      canvas.height = Math.max(1, Math.round(r.height));
      paint(last);
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(canvas);

    let release: (() => void) | undefined;
    if (motion && playing) {
      release = requestLevels();
      const step = (now: number) => {
        raf = requestAnimationFrame(step);
        if (now - last < 32) return;
        last = now;
        for (let b = 0; b < amp.length; b++) amp[b] += (levels.bands[b] - amp[b]) * 0.35;
        paint(now);
      };
      raf = requestAnimationFrame(step);
    }
    return () => {
      cancelAnimationFrame(raf);
      release?.();
      ro.disconnect();
    };
  }, [motion, playing]);

  return <canvas ref={ref} className="phosphor-trace" />;
}
