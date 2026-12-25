import { useEffect, useRef, type RefObject } from "react";
import { usePlayerStore } from "../store/usePlayerStore";
import { useSettingsStore } from "../store/useSettingsStore";
import { useMotion } from "../lib/motion";
import { levels, LEVEL_BANDS, requestLevels } from "../lib/levels";
import { BOOST_MAX } from "../lib/volume";

// ALT BAR SES ÇUBUKLARI — ara sıra dipten yükselip müzikle oynar, sonra çekilir.
// Ses kaydırıcısı oynatılınca çubuklar oraya akıp basamaklı bir ses göstergesine
// dönüşür. Tek canvas, içeriğin ARKASINDA; React'i hiç yeniden çizmez ve görünür
// bir şey yokken kare de istemez.

const GAP = 11; // çubuklar arası adım (px)
const BAR = 3;
const FIRST_DELAY = 1_200;
const SHOW_MS = 13_000;
const REST_MS = 24_000;
const VOLUME_MS = 1_300;
const SLOTS = 22;
/** Bu sesin ve hareketin üstünde renkler gökkuşağına açılır. */
const FULL_VOLUME = 0.97;
const HOT = 0.45;

type Rgb = [number, number, number];

function hexToRgb(raw: string): Rgb {
  const n = parseInt(raw.trim().replace("#", ""), 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [224, 163, 60];
}

function hueToRgb(h: number, l: number): Rgb {
  const f = (n: number) => {
    const k = (n + h * 12) % 12;
    return 255 * (l - 0.85 * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [f(0), f(8), f(4)];
}

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => t * t * (3 - 2 * t);

/** Şarkı adının ve çalma düğmelerinin arkasında soluklaş: yazı okunur kalsın. */
function quiet(x: number, w: number): number {
  const center = Math.abs(x - w / 2) - 190;
  const title = Math.abs(x - 190) - 110;
  const away = Math.max(0, Math.min(1, Math.min(center, title) / 50));
  return mix(0.4, 1, ease(away));
}

/** Beş bandı çubuklara yayar: baslar ortada, tizler kenarlarda. */
function bandAt(u: number): number {
  const x = Math.abs(u * 2 - 1) * (LEVEL_BANDS - 1);
  const i = Math.min(LEVEL_BANDS - 2, Math.floor(x));
  return mix(levels.bands[i], levels.bands[i + 1], ease(x - i));
}

export default function SoundBars({ slider }: { slider: RefObject<HTMLElement> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const motion = useMotion();

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!motion || !canvas || !ctx) return;

    let raf = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let release: (() => void) | undefined;
    let showing = false; // çubuklar sahnede mi (bölüm sürüyor)
    let presence = 0; // 0..1: sahneye giriş/çıkış
    let morph = 0; // 0 = spektrum, 1 = ses göstergesi
    let volumeUntil = 0;
    let rainbow = 0;
    let last = 0;
    let w = 0;
    let h = 0;
    let heights = new Float32Array(0);

    const resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = r.width;
      h = r.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      heights = new Float32Array(Math.max(SLOTS, Math.floor(w / GAP)));
    };

    const wake = () => {
      if (raf) return;
      last = performance.now();
      raf = requestAnimationFrame(draw);
    };

    const playing = () => usePlayerStore.getState().status === "playing";

    // Bölümler: yüksel → oyna → çekil → dinlen. Coşkulu parçada dinlenme kısalır.
    const stopShow = () => {
      showing = false;
      clearTimeout(timer);
      if (playing()) timer = setTimeout(startShow, REST_MS * (1 - 0.6 * levels.heat));
    };
    const startShow = () => {
      clearTimeout(timer);
      if (!playing()) return;
      showing = true;
      release ??= requestLevels();
      timer = setTimeout(stopShow, SHOW_MS * (1 + levels.heat));
      wake();
    };

    function draw(now: number) {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const { volume, muted } = usePlayerStore.getState();
      const boost = useSettingsStore.getState().volumeBoost;
      const inVolume = now < volumeUntil;
      const visible = showing || inVolume;

      presence += ((visible ? 1 : 0) - presence) * (1 - Math.exp(-dt * (visible ? 6 : 4)));
      morph += ((inVolume ? 1 : 0) - morph) * (1 - Math.exp(-dt * 9));
      const hot = !muted && volume >= FULL_VOLUME && levels.heat > HOT;
      rainbow += ((hot ? 1 : 0) - rainbow) * (1 - Math.exp(-dt * 1.5));

      ctx!.clearRect(0, 0, w, h);
      if (!visible && presence < 0.01) {
        presence = 0;
        morph = 0;
        raf = 0;
        // Kimse bakmıyorken ölçüm de dursun.
        release?.();
        release = undefined;
        return;
      }

      const css = getComputedStyle(document.documentElement);
      const accent = hexToRgb(css.getPropertyValue("--color-accent"));
      const over = hexToRgb(css.getPropertyValue("--color-down"));
      const light = document.documentElement.getAttribute("data-theme") === "light";

      const box = canvas!.getBoundingClientRect();
      const s = slider.current?.getBoundingClientRect();
      const sx = s ? s.left - box.left : w - 120;
      const sw = s ? s.width : 96;
      const sy = s ? s.top + s.height / 2 - box.top - 7 : h / 2;
      const cap = boost ? BOOST_MAX : 1;
      const shown = muted ? 0 : volume;

      const n = heights.length;
      const loud = muted ? 0 : Math.min(1, 0.35 + shown * 0.65);
      const m = ease(morph);
      ctx!.lineCap = "round";
      ctx!.lineWidth = BAR;

      for (let i = 0; i < n; i++) {
        const u = i / (n - 1);
        // Komşular birebir aynı kalkmasın: çubuk başına küçük bir salınım.
        const wob = 0.72 + 0.28 * Math.sin(now * 0.0042 + i * 1.9);
        const target = bandAt(u) * wob * loud;
        const k = target > heights[i] ? 26 : 7; // hızlı kalk, yumuşak in
        heights[i] += (target - heights[i]) * (1 - Math.exp(-dt * k));

        const slot = Math.floor((i * SLOTS) / n);
        const su = (slot + 0.5) / SLOTS;
        const lit = su * cap <= shown;
        // Akış: uzaktaki çubuk biraz geç varır.
        const mi = Math.max(0, Math.min(1, m * 1.5 - (1 - u) * 0.5));

        const x = mix(u * (w - BAR) + BAR / 2, sx + su * sw, mi);
        const base = mix(h - 1, sy, mi);
        const barH = mix(2 + heights[i] * (h * 0.62), 2 + su * 20, mi) * presence;

        const hue = hueToRgb((u + now * 0.00012) % 1, light ? 0.42 : 0.62);
        const volColor = su * cap > 1 ? over : accent;
        const c = accent.map((v, j) =>
          mix(mix(v, hue[j], rainbow), volColor[j], mi)
        );
        const alpha =
          mix((light ? 0.32 : 0.38) * quiet(x, w), lit ? 0.85 : 0.16, mi) * presence * (1 + 0.3 * rainbow);
        ctx!.strokeStyle = `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${Math.min(1, alpha)})`;
        ctx!.beginPath();
        ctx!.moveTo(x, base);
        ctx!.lineTo(x, base - barH);
        ctx!.stroke();
      }
      raf = requestAnimationFrame(draw);
    }

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const schedule = () => {
      clearTimeout(timer);
      if (playing()) timer = setTimeout(startShow, FIRST_DELAY);
      else showing = false;
    };
    schedule();
    const unsub = usePlayerStore.subscribe((st, p) => {
      if (st.volume !== p.volume || st.muted !== p.muted) {
        volumeUntil = performance.now() + VOLUME_MS;
        wake();
      }
      const started = (st.status === "playing") !== (p.status === "playing");
      if (started || st.current?.id !== p.current?.id) schedule();
    });

    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      release?.();
      ro.disconnect();
      unsub();
      ctx.clearRect(0, 0, w, h);
    };
  }, [motion, slider]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="pointer-events-none absolute inset-0 -z-10 h-full w-full"
    />
  );
}
