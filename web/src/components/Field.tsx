import { useEffect, useRef } from "react";

/**
 * Two-source wave interference drawn as stacked contour lines.
 * While unresolved it drifts (superposition); when `collapsed` is set it
 * settles into a still pattern tinted by the verdict.
 */
type Tone = "idle" | "danger" | "caution" | "safe";

const TONES: Record<Tone, [string, string]> = {
  idle: ["#8B6CFF", "#9FE7FF"],
  danger: ["#FF6B8A", "#8B6CFF"],
  caution: ["#C9B6FF", "#9FE7FF"],
  safe: ["#9FE7FF", "#7CF2C8"],
};

export function Field({ collapsed, tone, busy }: { collapsed: boolean; tone: Tone; busy: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const state = useRef({ t: 0, speed: 1, settle: 0, collapsed, tone, busy });
  state.current.collapsed = collapsed;
  state.current.tone = tone;
  state.current.busy = busy;

  useEffect(() => {
    const c = ref.current!;
    const ctx = c.getContext("2d")!;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      c.width = c.clientWidth * dpr;
      c.height = c.clientHeight * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const draw = () => {
      const s = state.current;
      const w = c.clientWidth, h = c.clientHeight;
      // collapse: ease speed to 0 and sharpen
      const target = s.collapsed ? 0 : s.busy ? 3.2 : 1;
      s.speed += (target - s.speed) * 0.06;
      s.settle += ((s.collapsed ? 1 : 0) - s.settle) * 0.05;
      if (!reduce) s.t += 0.012 * s.speed;

      ctx.clearRect(0, 0, w, h);
      const [a, b] = TONES[s.tone];
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, a);
      grad.addColorStop(1, b);
      ctx.strokeStyle = grad;

      const lines = Math.round(h / 14);
      const s1 = { x: w * 0.18, y: h * 0.35 }, s2 = { x: w * 0.86, y: h * 0.7 };
      const k = 0.032;
      for (let i = 0; i < lines; i++) {
        const y0 = (i + 0.5) * (h / lines);
        ctx.globalAlpha = 0.22 + 0.33 * s.settle * (0.5 + 0.5 * Math.sin(i * 0.7));
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        for (let x = 0; x <= w; x += 6) {
          const d1 = Math.hypot(x - s1.x, y0 - s1.y), d2 = Math.hypot(x - s2.x, y0 - s2.y);
          const amp = 7 + 3 * s.settle;
          const y = y0 + amp * (Math.sin(d1 * k - s.t * 4) + Math.sin(d2 * k - s.t * 4 + 1.3));
          x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => { cancelAnimationFrame(raf); window.removeEventListener("resize", resize); };
  }, []);

  return <canvas ref={ref} className="field" aria-hidden="true" />;
}
