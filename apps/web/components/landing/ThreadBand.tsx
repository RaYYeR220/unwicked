"use client";
/**
 * The hero object: one real 10x SOL long that a wick closed, drawn as a thread that forks at the wick (the
 * perp stops as a grey stub, the protected twin carries on in the accent), then the other threads of the
 * year bloom behind it. One 2D canvas; the story runs on its own clock, pauses when the band is off-screen
 * or the tab is hidden, and is a still, resolved frame under reduced motion. Hover, tap or the arrow keys
 * isolate any thread.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { CUT_PCT, FLOOR_PCT, HERO, HERO_INDEX, HOURS, LEVERAGE, STORY, THREADS, type Thread, describe, fmtLongDate } from "@/lib/landing/threads";
import s from "./landing.module.css";

type RGB = readonly [number, number, number];

const N = THREADS.length;
const OTHERS = THREADS.filter((t) => !t.hero);
const M = OTHERS.length;

// The story clock, in seconds. Beat 1: the hero draws in (TA-TB), dips to the wick (TC), waits, then runs on to
// the horizon (TD-TE) and lands. Beat 2: the other threads start one after another (TF, over SPREAD), each drawn
// in DUR. Then hold to TG, fade out by TH, loop.
const TA = 0.3;
const TB = 1.5;
const TC = 1.95;
const TD = 2.4;
const TE = 4.9;
const TF = 6.2;
const SPREAD = 3.6;
const DUR = 1.3;
const TR = TF + SPREAD + DUR;
const TG = TR + 4.8;
const TH = TG + 1.1;
const startOf = (j: number) => TF + SPREAD * (j / (M - 1));
const capFor = (t: number) => (t < TC ? 0 : t < TE ? 1 : t < TF ? 2 : 3);

// Vertical scale, % from entry: just above the highest close at the top; below the floor the scale is
// soft-compressed so the few deep dips stay inside the band (the chip still reports the true dip).
const DEEP = 2.3;
const RMAX = Math.max(...THREADS.flatMap((t) => t.v)) + 0.1;
const RMIN = FLOOR_PCT - DEEP - 0.3;

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const eio = (u: number) => 0.5 - 0.5 * Math.cos(Math.PI * u);
const eout = (u: number) => 1 - Math.pow(1 - u, 3);
const rgba = (c: RGB, a: number) => `rgba(${c[0]},${c[1]},${c[2]},${clamp01(a).toFixed(3)})`;
const mix = (a: RGB, b: RGB, u: number, al: number) =>
  rgba([Math.round(a[0] + (b[0] - a[0]) * u), Math.round(a[1] + (b[1] - a[1]) * u), Math.round(a[2] + (b[2] - a[2]) * u)], al);

/** A `#rrggbb` token from styles/tokens.css as RGB, so the canvas follows the theme. */
function token(st: CSSStyleDeclaration, name: string, fallback: RGB): RGB {
  const m = /^#([0-9a-f]{6})$/i.exec(st.getPropertyValue(name).trim());
  if (!m) return fallback;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function valAt(t: Thread, x: number): number {
  const { h, v } = t;
  if (x <= 0) return 0;
  if (x >= HOURS) return v[v.length - 1]!;
  let i = 1;
  while (h[i]! < x) i++;
  return v[i - 1]! + ((v[i]! - v[i - 1]!) * (x - h[i - 1]!)) / (h[i]! - h[i - 1]!);
}

const FIG = STORY.ret;
const DIGITS = "0123456789".split("");

function StubGlyph() {
  return (
    <svg width="18" height="8" viewBox="0 0 18 8" aria-hidden="true">
      <path d="M3 4h12" style={{ stroke: "var(--stub)" }} strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
function ThreadGlyph() {
  return (
    <svg width="18" height="8" viewBox="0 0 18 8" aria-hidden="true">
      <path d="M2 6.5 L7 6 L11 3 L16 1.5" fill="none" style={{ stroke: "var(--accent)" }} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** The caption in plain words: the text alternative of what the band shows. */
const STORY_TEXT =
  `${STORY.opens}. A ${LEVERAGE}× SOL long opens at ${STORY.entry}. ` +
  `${STORY.cutAt}. A wick to ${STORY.low} closes the perp. The protected one stays open. ` +
  `${STORY.endsAt}. SOL settles at ${STORY.settle}, ${STORY.ret} from entry. Only the protected one is still there. ` +
  `${N} of them in one year of SOL: wicked out, back above entry at ${HOURS}h.`;

const CANVAS_LABEL =
  `One real SOL ${LEVERAGE}× long from ${fmtLongDate(HERO.at)}. A wick closes the perp version; the protected version stays open ` +
  `and is ${STORY.ret} from entry ${HOURS} hours later. Behind it, ${M} more SOL ${LEVERAGE}× longs from the past year that a perp ` +
  `closed early and that were back above entry ${HOURS} hours later.`;

function chipText(t: Thread): string {
  const d = describe(t);
  return `${d.when}: dipped ${d.dipped}${d.belowFloor ? ", below the floor" : ""}, ${d.ret} at ${HOURS}h`;
}

export function ThreadBand() {
  const bandRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const figRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLDivElement>(null);
  const textId = useId();

  const [cap, setCap] = useState(0);
  const [capOut, setCapOut] = useState(false);
  const [count, setCount] = useState(N);
  const [fig, setFig] = useState({ on: false, rolled: false });
  const [hover, setHover] = useState<{ t: Thread; x: number; y: number } | null>(null);
  const [said, setSaid] = useState("");
  const [touch, setTouch] = useState(false);

  useEffect(() => {
    const band = bandRef.current;
    const cv = canvasRef.current;
    const figEl = figRef.current;
    const ctx = cv?.getContext("2d");
    if (!band || !cv || !figEl || !ctx) return;
    const settled = document.createElement("canvas");
    const sx = settled.getContext("2d");
    const zc = document.createElement("canvas");
    const zx = zc.getContext("2d");
    if (!sx || !zx) return;

    const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
    // read live: the preference can change while the page is open (see onMotionPreference)
    let reduce = motionQuery.matches;
    setTouch(!matchMedia("(hover: hover) and (pointer: fine)").matches);

    const st = getComputedStyle(band);
    const C = {
      ink: token(st, "--ink", [232, 236, 234]),
      acc: token(st, "--accent", [79, 224, 160]),
      soft: token(st, "--thread-soft", [96, 196, 150]),
      stub: token(st, "--thread-cut", [132, 140, 136]),
      ground: token(st, "--ground", [10, 13, 12]),
    };

    // ---- geometry ----
    let W = 0;
    let H = 0;
    let x0 = 0;
    let x1 = 0;
    let y0 = 0;
    let y1 = 0;
    let mob = false;
    let stubHours = 3.4; // at least ~26px, so the cut stays legible on a phone
    const X = (h: number) => x0 + (h / HOURS) * (x1 - x0);
    const Y = (r: number) => {
      const rr = r < FLOOR_PCT ? FLOOR_PCT - DEEP * (1 - Math.exp((r - FLOOR_PCT) / DEEP)) : r;
      return y0 + ((RMAX - rr) / (RMAX - RMIN)) * (y1 - y0);
    };

    function trace(c: CanvasRenderingContext2D, t: Thread, a: number, b: number) {
      if (b <= a) return;
      const { h, v } = t;
      c.moveTo(X(a), Y(valAt(t, a)));
      let i = 0;
      while (i < h.length && h[i]! <= a) i++;
      for (; i < h.length && h[i]! < b; i++) c.lineTo(X(h[i]!), Y(v[i]!));
      c.lineTo(X(b), Y(valAt(t, b)));
    }
    function split(c: CanvasRenderingContext2D, t: Thread, hEnd: number, pre: string, post: string, lw: number) {
      c.lineWidth = lw;
      c.strokeStyle = pre;
      c.beginPath();
      trace(c, t, 0, Math.min(hEnd, t.hc));
      c.stroke();
      if (hEnd > t.hc) {
        c.strokeStyle = post;
        c.beginPath();
        trace(c, t, t.hc, hEnd);
        c.stroke();
      }
    }
    function flat(c: CanvasRenderingContext2D, a: number, b: number, dy: number, style: string, lw: number) {
      c.strokeStyle = style;
      c.lineWidth = lw;
      c.beginPath();
      const y = Y(CUT_PCT) + dy;
      c.moveTo(X(a), y);
      c.lineTo(X(b), y);
      c.stroke();
    }
    function dot(c: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string) {
      c.fillStyle = fill;
      c.beginPath();
      c.arc(x, y, r, 0, Math.PI * 2);
      c.fill();
    }
    function glow(c: CanvasRenderingContext2D, x: number, y: number, r: number, col: RGB, a: number) {
      const g = c.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, rgba(col, a));
      g.addColorStop(1, rgba(col, 0));
      c.fillStyle = g;
      c.fillRect(x - r, y - r, 2 * r, 2 * r);
    }
    function ring(c: CanvasRenderingContext2D, alpha: number) {
      c.strokeStyle = rgba(C.ink, alpha);
      c.lineWidth = 1.3;
      c.beginPath();
      c.arc(X(0), Y(0), 3.4, 0, Math.PI * 2);
      c.stroke();
    }

    // finished background threads are cached on their own layer
    let committed = 0;
    const commit = (t: Thread) => split(sx, t, HOURS, rgba(C.ink, mob ? 0.085 : 0.07), rgba(C.soft, mob ? 0.12 : 0.1), mob ? 0.7 : 0.65);
    const commitAll = () => {
      for (let j = committed; j < M; j++) commit(OTHERS[j]!);
      committed = M;
    };

    function layout() {
      if (!band || !cv || !figEl || !ctx || !sx || !zx) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const r = band.getBoundingClientRect();
      W = r.width;
      H = r.height;
      for (const c of [cv, settled, zc]) {
        c.width = Math.round(W * dpr);
        c.height = Math.round(H * dpr);
      }
      for (const c of [ctx, sx, zx]) c.setTransform(dpr, 0, 0, dpr, 0, 0);
      mob = W < 640;
      x0 = mob ? 6 : 8;
      x1 = W - (mob ? 60 : 82);
      y0 = mob ? 14 : 18;
      y1 = H - 2;
      stubHours = Math.max(3.4, 26 / ((x1 - x0) / HOURS));
      // the rolling figure sits just right of the hero's end point
      figEl.style.transform = `translate(${Math.round(X(HOURS) + (mob ? 9 : 13))}px, ${Math.round(Y(HERO.ret) - figEl.offsetHeight / 2)}px)`;
      sx.lineCap = sx.lineJoin = "round";
      for (let j = 0; j < committed; j++) commit(OTHERS[j]!);
      // the floor: a quiet shaded zone under floor level, feathered at both ends so it reads as ground, not a box
      zx.clearRect(0, 0, W, H);
      const yt = Y(FLOOR_PCT);
      const gv = zx.createLinearGradient(0, yt - 6, 0, H);
      gv.addColorStop(0, rgba(C.acc, 0));
      gv.addColorStop(0.12, rgba(C.acc, 0.1));
      gv.addColorStop(0.55, rgba(C.acc, 0.035));
      gv.addColorStop(1, rgba(C.acc, 0));
      zx.fillStyle = gv;
      zx.fillRect(x0, yt - 6, x1 - x0, H - yt + 6);
      zx.globalCompositeOperation = "destination-in";
      const gh = zx.createLinearGradient(x0, 0, x1, 0);
      gh.addColorStop(0, "rgba(0,0,0,0)");
      gh.addColorStop(0.08, "rgba(0,0,0,1)");
      gh.addColorStop(0.92, "rgba(0,0,0,1)");
      gh.addColorStop(1, "rgba(0,0,0,0)");
      zx.fillStyle = gh;
      zx.fillRect(0, 0, W, H);
      zx.globalCompositeOperation = "source-over";
    }

    const zone = (c: CanvasRenderingContext2D, a: number) => {
      if (a <= 0) return;
      c.globalAlpha = a;
      c.drawImage(zc, 0, 0, W, H);
      c.globalAlpha = 1;
    };
    function trail(hx: number, a: number) {
      if (!ctx || a <= 0 || hx <= 0) return;
      ctx.save();
      ctx.strokeStyle = rgba(C.ink, 0.16 * a);
      ctx.lineWidth = 1;
      ctx.setLineDash([1.5, 4.5]);
      const y = Math.round(Y(0)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(X(0), y);
      ctx.lineTo(X(hx), y);
      ctx.stroke();
      ctx.restore();
    }
    function heroH(t: number) {
      if (t < TA) return 0;
      if (t < TB) return (13 * (t - TA)) / (TB - TA);
      if (t < TC) {
        const u = (t - TB) / (TC - TB);
        return 13 + (HERO.hc - 13) * u * u;
      }
      if (t < TD) return HERO.hc;
      if (t < TE) return HERO.hc + (HOURS - HERO.hc) * eio((t - TD) / (TE - TD));
      return HOURS;
    }

    function draw(t: number) {
      if (!ctx) return;
      const gA = t < TG ? 1 : 1 - clamp01((t - TG) / (TH - TG));
      ctx.clearRect(0, 0, W, H);
      ctx.lineCap = ctx.lineJoin = "round";
      zone(ctx, clamp01((t - TC) / 0.9) * gA);
      const h = heroH(t);
      trail(t >= TE ? HOURS : h, gA);
      if (committed) {
        ctx.globalAlpha = gA;
        ctx.drawImage(settled, 0, 0, W, H);
        ctx.globalAlpha = 1;
      }

      // beat 2: the other threads, each cut at its own real hour and continuing in the accent
      if (t >= TF) {
        ctx.globalCompositeOperation = "lighter";
        for (let j = committed; j < M; j++) {
          const start = startOf(j);
          if (start > t) break;
          const u = (t - start) / DUR;
          const th = OTHERS[j]!;
          if (u >= 1) {
            if (j === committed) {
              commit(th);
              committed++;
            }
            continue;
          }
          const he = HOURS * u;
          split(ctx, th, he, rgba(C.ink, 0.34 * gA), rgba(C.acc, 0.42 * gA), 0.75);
          const tc = start + (DUR * th.hc) / HOURS;
          // a grey stub flickers once at the cut, then goes
          if (t >= tc && t - tc < 0.75) flat(ctx, th.hc + 0.25, th.hc + 2, 0, rgba(C.stub, 0.7 * (1 - (t - tc) / 0.75) * gA), 1);
          dot(ctx, X(he), Y(valAt(th, he)), 1.1, rgba(he < th.hc ? C.ink : C.acc, 0.55 * gA));
        }
        ctx.globalCompositeOperation = "source-over";
      }

      // beat 1: the hero thread
      if (h > 0 && t >= TF) {
        ctx.strokeStyle = rgba(C.ground, 0.85 * gA);
        ctx.lineWidth = 5;
        ctx.beginPath();
        trace(ctx, HERO, 0, h);
        ctx.stroke();
      }
      if (h > 0) {
        ctx.strokeStyle = rgba(C.ink, 0.94 * gA);
        ctx.lineWidth = 1.7;
        ctx.beginPath();
        trace(ctx, HERO, 0, Math.min(h, HERO.hc));
        ctx.stroke();
      }
      if (h > HERO.hc) {
        ctx.strokeStyle = rgba(C.acc, gA);
        ctx.lineWidth = 2;
        ctx.beginPath();
        trace(ctx, HERO, HERO.hc, h);
        ctx.stroke();
      }
      if (t >= TC) {
        // the perp version: it snaps at the cut, goes flat (closed), drops a hair and fades to a short grey stub
        const u1 = eout(clamp01((t - TC) / 0.3));
        const u2 = eout(clamp01((t - TC - 0.3) / 0.5));
        const u3 = clamp01((t - TC - 0.15) / 0.8);
        const a = HERO.hc + 0.3 * u2;
        const b = HERO.hc + stubHours * u1;
        if (t >= TF) flat(ctx, a, b, 2 * u2, rgba(C.ground, 0.85 * gA), 5);
        flat(ctx, a, b, 2 * u2, mix(C.ink, C.stub, u3, (0.94 - 0.1 * u3) * gA), 1.7);
        if (u3 < 1) dot(ctx, X(b), Y(CUT_PCT) + 2 * u2, 2.3, mix(C.ink, C.stub, u3, (1 - u3) * gA));
      }
      ring(ctx, 0.9 * gA);
      if (t >= TA && t < TE) {
        const hx = X(h);
        const hy = Y(valAt(HERO, h));
        const col = t < TC ? C.ink : C.acc;
        glow(ctx, hx, hy, 14, col, 0.28);
        dot(ctx, hx, hy, 2.7, rgba(col, 1));
      }
      if (t >= TE) {
        // landing: one ring pulse, then the dot
        const qx = X(HOURS);
        const qy = Y(HERO.ret);
        const p = clamp01((t - TE) / 1.1);
        if (p < 1) {
          ctx.strokeStyle = rgba(C.acc, 0.55 * (1 - p) * gA);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(qx, qy, 3 + 16 * eout(p), 0, Math.PI * 2);
          ctx.stroke();
        }
        glow(ctx, qx, qy, 16, C.acc, 0.22 * gA);
        dot(ctx, qx, qy, 3.2, rgba(C.acc, gA));
      }
    }

    // one thread isolated under a veil: ink to the cut, the grey stub, the accent to the end dot
    function drawHover(t: Thread) {
      if (!ctx) return;
      ctx.fillStyle = rgba(C.ground, 0.74);
      ctx.fillRect(0, 0, W, H);
      ctx.lineCap = ctx.lineJoin = "round";
      zone(ctx, 0.8);
      split(ctx, t, HOURS, rgba(C.ink, 0.95), rgba(C.acc, 1), 1.6);
      flat(ctx, t.hc + 0.3, t.hc + stubHours, 2, rgba(C.stub, 0.85), 1.5);
      ring(ctx, 0.9);
      dot(ctx, X(HOURS), Y(t.ret), 3, rgba(C.acc, 1));
    }

    // ---- clock and React-facing state ----
    let started = false;
    let vt = 0;
    let last = 0;
    let raf = 0;
    let paused = false;
    let onScreen = true;
    let hoverT: Thread | null = null;
    let capI = -1;
    let capTimer = 0;
    let shownCount = N;
    let figOn = false;
    let figRolled = false;

    const render = () => {
      if (!started) return;
      draw(vt);
      if (hoverT) drawHover(hoverT);
    };
    function setCapTo(i: number, now = false) {
      if (i === capI) return;
      capI = i;
      window.clearTimeout(capTimer);
      if (now || reduce) {
        setCap(i);
        setCapOut(false);
        return;
      }
      setCapOut(true);
      capTimer = window.setTimeout(() => {
        setCap(i);
        setCapOut(false);
      }, 200);
    }
    function setFigTo(on: boolean, rolled: boolean) {
      if (on === figOn && rolled === figRolled) return;
      figOn = on;
      figRolled = rolled;
      setFig({ on, rolled });
    }
    function setCountTo(n: number) {
      if (n === shownCount) return;
      shownCount = n;
      setCount(n);
    }
    function resolve() {
      if (vt < TR || vt >= TG) {
        commitAll();
        vt = TR + 0.01;
      }
      setFigTo(true, true);
      setCapTo(3, true);
      setCountTo(N);
    }
    function reset() {
      vt = 0;
      committed = 0;
      sx?.clearRect(0, 0, W, H);
      setFigTo(false, false);
      setCapTo(0);
    }
    function tick(ms: number) {
      raf = 0;
      const dt = last ? Math.min(0.05, (ms - last) / 1000) : 0;
      last = ms;
      vt += dt;
      if (vt >= TH) reset();
      setCapTo(capFor(vt));
      if (vt >= TE && vt < TG) setFigTo(true, true);
      if (vt >= TG && figOn) setFigTo(false, true);
      if (capI === 3) setCountTo(Math.min(N, 1 + committed));
      render();
      sync();
    }
    // run only while started, moving, on screen, visible and not held on a thread
    function sync() {
      const run = started && !reduce && !paused && onScreen && document.visibilityState === "visible";
      if (run && !raf) {
        raf = requestAnimationFrame(tick);
      } else if (!run && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
        last = 0;
      }
    }

    // ---- isolate one thread ----
    function select(t: Thread | null, ax = 0, ay = 0) {
      if (!t) {
        if (!hoverT) return;
        hoverT = null;
        paused = false;
        setHover(null);
        render();
        sync();
        return;
      }
      hoverT = t;
      paused = true;
      sync();
      resolve();
      setHover({ t, x: ax, y: ay });
      render();
    }
    function pick(mx: number, my: number): Thread | null {
      if (mx < x0 - 6 || mx > x1 + 10) return null;
      const h = Math.max(0, Math.min(HOURS, ((mx - x0) / (x1 - x0)) * HOURS));
      let best: Thread | null = null;
      let bd = mob ? 22 : 14;
      for (const t of THREADS) {
        const d = Math.abs(Y(valAt(t, h)) - my);
        if (d < bd) {
          bd = d;
          best = t;
        }
      }
      return best;
    }
    const onPoint = (e: PointerEvent) => {
      const r = band.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      const t = pick(mx, my);
      if (t) select(t, mx, my);
      else if (e.pointerType !== "touch") select(null);
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "touch") onPoint(e);
    };
    const onLeave = (e: PointerEvent) => {
      if (e.pointerType !== "touch") select(null);
    };
    const onDocDown = (e: PointerEvent) => {
      if (hoverT && !band.contains(e.target as Node)) select(null);
    };
    // keyboard: the arrows step through the threads in time order, Escape clears
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        select(null);
        setSaid("");
        return;
      }
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      if (!started) return;
      const k = hoverT ? (hoverT.k + (e.key === "ArrowRight" ? 1 : N - 1)) % N : HERO_INDEX;
      const t = THREADS[k]!;
      select(t, X(t.hc), Y(CUT_PCT));
      setSaid(`${k + 1} of ${N}. ${chipText(t)}.`);
    };
    const onBlur = () => select(null);

    band.addEventListener("pointermove", onMove);
    band.addEventListener("pointerdown", onPoint);
    band.addEventListener("pointerleave", onLeave);
    band.addEventListener("keydown", onKey);
    band.addEventListener("blur", onBlur);
    document.addEventListener("pointerdown", onDocDown);

    const onVisibility = () => sync();
    document.addEventListener("visibilitychange", onVisibility);
    const io = new IntersectionObserver((es) => {
      onScreen = es[es.length - 1]!.isIntersecting;
      sync();
    });
    io.observe(band);
    let rz = 0;
    const ro = new ResizeObserver(() => {
      window.clearTimeout(rz);
      rz = window.setTimeout(() => {
        if (!started) return;
        layout();
        render();
      }, 120);
    });
    ro.observe(band);

    let alive = true;
    let goTimer = 0;
    const go = () => {
      if (started || !alive) return;
      started = true;
      // whichever of the two starters (faces loaded, or the 1.2 s fallback) came second has nothing left to do
      window.clearTimeout(goTimer);
      layout();
      if (reduce) {
        // a still, resolved frame: both beats at once
        vt = TR + 0.01;
        commitAll();
        setFigTo(true, true);
        setCapTo(3, true);
        setCountTo(N);
        render();
        return;
      }
      setCapTo(0, true);
      render();
      sync();
    };
    // start once the faces are in (the figure is placed by its measured height), or after 1.2 s regardless
    void document.fonts?.ready.then(go);
    goTimer = window.setTimeout(go, 1200);

    // the reduced-motion preference flips while the page is open: settle to the resolved still frame, or start moving again
    const onMotionPreference = () => {
      if (motionQuery.matches === reduce) return;
      reduce = motionQuery.matches;
      if (!started) return; // go() reads the preference when it runs
      if (reduce) {
        select(null);
        vt = TR + 0.01;
        commitAll();
        setFigTo(true, true);
        setCapTo(3, true);
        setCountTo(N);
        setSaid("");
      } else {
        reset();
        setCapTo(0, true);
      }
      render();
      sync();
    };
    motionQuery.addEventListener("change", onMotionPreference);

    return () => {
      alive = false;
      if (raf) cancelAnimationFrame(raf);
      window.clearTimeout(goTimer);
      motionQuery.removeEventListener("change", onMotionPreference);
      window.clearTimeout(capTimer);
      window.clearTimeout(rz);
      io.disconnect();
      ro.disconnect();
      band.removeEventListener("pointermove", onMove);
      band.removeEventListener("pointerdown", onPoint);
      band.removeEventListener("pointerleave", onLeave);
      band.removeEventListener("keydown", onKey);
      band.removeEventListener("blur", onBlur);
      document.removeEventListener("pointerdown", onDocDown);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // place the chip next to the pointer (or the cut, from the keyboard), inside the band
  useLayoutEffect(() => {
    const chip = chipRef.current;
    const band = bandRef.current;
    if (!chip || !band || !hover) return;
    const W = band.clientWidth;
    const w = chip.offsetWidth;
    const ch = chip.offsetHeight;
    let x = hover.x + 14;
    let y = hover.y - ch - 14;
    if (x + w > W - 4) x = hover.x - w - 14;
    if (x < 4) x = 4;
    if (y < 4) y = hover.y + 16;
    chip.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
  }, [hover]);

  const dim = !!hover && !hover.t.hero;
  const chipInfo = hover ? describe(hover.t) : null;
  let digit = 0;

  return (
    <>
      <div
        ref={bandRef}
        className={s.band}
        tabIndex={0}
        role="group"
        aria-label={`${N} threads. Use the left and right arrow keys to step through them, Escape to clear.`}
        aria-describedby={textId}
        data-testid="thread-band"
      >
        <canvas ref={canvasRef} className={s.canvas} role="img" aria-label={CANVAS_LABEL} data-testid="thread-canvas" />
        <div
          ref={figRef}
          className={`${s.fig} ${fig.on ? s.figOn : ""} ${dim ? s.figDim : ""}`}
          aria-hidden="true"
          data-testid="thread-figure"
          data-on={fig.on ? "true" : "false"}
        >
          {FIG.split("").map((ch, i) => {
            if (!/\d/.test(ch)) return <span key={i}>{ch}</span>;
            const di = digit++;
            return (
              <span key={i} className={s.col}>
                <span
                  className={s.strip}
                  style={{ transform: `translateY(${fig.rolled ? -Number(ch) * 10 : 0}%)`, transitionDelay: fig.rolled ? `${di * 110}ms` : "0ms" }}
                >
                  {DIGITS.map((d) => (
                    <span key={d}>{d}</span>
                  ))}
                </span>
              </span>
            );
          })}
        </div>
        <div ref={chipRef} className={`${s.chip} ${hover ? s.chipOn : ""}`} aria-hidden="true" data-testid="thread-chip">
          {chipInfo ? (
            <>
              <b>{chipInfo.when}</b>
              <br />
              dipped {chipInfo.dipped}
              {chipInfo.belowFloor ? <span className={s.fl}> · below the floor</span> : null} · <span className={s.up}>{chipInfo.ret}</span> at{" "}
              {HOURS}h
            </>
          ) : null}
        </div>
      </div>
      <p className={`${s.cap} ${capOut ? s.capOut : ""}`} aria-hidden="true" data-testid="thread-caption" data-state={cap}>
        {cap === 0 ? (
          <>
            {STORY.opens}. A {LEVERAGE}× SOL long opens at {STORY.entry}.
          </>
        ) : cap === 1 ? (
          <>
            {STORY.cutAt}. A wick to {STORY.low} closes the <StubGlyph />
            <b>perp</b>. The <ThreadGlyph />
            <b>protected</b> one stays open.
          </>
        ) : cap === 2 ? (
          <>
            {STORY.endsAt}. SOL settles at {STORY.settle}, <b className={s.acc}>{STORY.ret}</b> from entry. Only the protected one is still there.
          </>
        ) : (
          <>
            <span className={s.num}>{count}</span> of them in one year of SOL: wicked out, back above entry at {HOURS}h.
            <span className={s.hint}> {touch ? "Tap" : "Hover"} any thread.</span>
          </>
        )}
      </p>
      <p id={textId} className="sr-only" data-testid="thread-text">
        {STORY_TEXT}
      </p>
      <p className="sr-only" aria-live="polite">
        {said}
      </p>
    </>
  );
}
