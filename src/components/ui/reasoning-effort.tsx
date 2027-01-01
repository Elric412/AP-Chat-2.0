/**
 * ReasoningEffort — compact reasoning-depth slider.
 *
 * A single outline whose top edge grows a label shoulder while the pill is
 * being dragged, so the current level reads in place instead of floating in a
 * tooltip. Controlled and capability-driven: the caller supplies the levels the
 * active model actually supports, and receives the chosen one back.
 *
 * Motion model
 *  - Position, bump, label width: damped springs (velocity survives retargeting),
 *    written straight to the DOM each frame. React never re-renders for motion.
 *  - Label reveal, word swap, tick colour, hover, focus ring: CSS transitions.
 *  - Every spring constant and duration is a --re-* token in the stylesheet, so
 *    the engine reads them on each interaction and DevTools edits apply on the
 *    next press. The engine owns every animated attribute and style it writes;
 *    React only renders structure, so a re-render can never snap the pose back.
 */

import { useId, useLayoutEffect, useRef, type CSSProperties } from "react";
import s from "./reasoning-effort.module.css";

export type ReasoningEffortOption = {
  /** Stable identifier handed back through `onValueChange`. */
  id: string;
  /** Text drawn on the slider's label shoulder. */
  label: string;
  /** What this level buys, read out under the track. */
  hint?: string;
};

export type ReasoningEffortProps = {
  /** Supported levels, left to right. The first entry is usually the off state. */
  options: readonly ReasoningEffortOption[];
  /** Currently selected option id. */
  value: string;
  onValueChange: (id: string) => void;
  /** Renders the slider inert — used when the active model can't configure effort. */
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
};

/* ───────────────────────────── geometry ───────────────────────────── */

const TRACK = 224, HEIGHT = 32, RADIUS = 16, BUMP_H = 20;
const REST_W = 27.2, DRAG_W = 33.6, REST_H = 27.2;
const EDGE_PAD = (HEIGHT - REST_H) / 2;
/** First-paint guess for the label width; the real one is measured before paint. */
const LABEL_ESTIMATE = 44;
const LS = 23.572, TEXT_SIDE = 20, PHI_MAX = 0.6, PHI_REACH = 36;

const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));
const centerFor = (v: number, last: number) => RADIUS + (v / Math.max(1, last)) * (TRACK - RADIUS * 2);
const plateauFor = (w: number) => Math.max(8, w + TEXT_SIDE * 2 - LS * 2);
const smooth = (t: number) => { const x = clamp(t, 0, 1); return x * x * (3 - 2 * x); };
const capFoot = (side: -1 | 1, phi: number) => {
  const c = side === -1 ? RADIUS : TRACK - RADIUS;
  return { x: c + side * RADIUS * Math.sin(phi), y: BUMP_H + RADIUS * (1 - Math.cos(phi)) };
};

function shellGeom(cx: number, pw: number) {
  const crownL = RADIUS, crownR = TRACK - RADIUS;
  let topL = cx - pw / 2, topR = topL + pw, phiL = 0, phiR = 0;
  const oL = crownL - (topL - LS);
  if (oL > 0) {
    phiL = PHI_MAX * smooth(oL / PHI_REACH);
    const min = capFoot(-1, phiL).x + LS * Math.cos(phiL);
    if (topL < min) { topR += min - topL; topL = min; }
  }
  const oR = topR + LS - crownR;
  if (oR > 0) {
    phiR = PHI_MAX * smooth(oR / PHI_REACH);
    const max = capFoot(1, phiR).x - LS * Math.cos(phiR);
    if (topR > max) { topL -= topR - max; topR = max; }
  }
  const insetL = phiL > 0 ? LS * (1 - Math.cos(phiL)) : 0;
  const insetR = phiR > 0 ? LS * (1 - Math.cos(phiR)) : 0;
  topR += insetL; topL -= insetR;
  return { topL, topR, phiL, phiR, insetL, insetR };
}

function shoulder(footX: number, footY: number, platX: number, platY: number, phi: number, dir: 1 | -1) {
  const xs = Math.abs(platX - footX) / LS;
  const ys = Math.max(0.001, (footY - platY) / 20);
  const tan = { x: dir * Math.cos(phi), y: -Math.sin(phi) };
  const map = (lx: number, ly: number) => ({ x: footX + dir * lx * xs, y: footY + (ly - 20) * ys });
  const h1 = 5.398 * xs;
  const p0 = { x: footX, y: footY };
  const c1 = { x: footX + tan.x * h1, y: footY + tan.y * h1 };
  const c2 = map(10.012, 16.114), p1 = map(10.93, 10.794), c3 = map(11.916, 4.577), c4 = map(17.277, 0);
  const p3 = { x: platX, y: platY };
  const f = (p: { x: number; y: number }) => `${p.x.toFixed(2)} ${p.y.toFixed(2)}`;
  if (dir === 1) return `C${f(c1)} ${f(c2)} ${f(p1)}C${f(c3)} ${f(c4)} ${f(p3)}`;
  return `C${f(c4)} ${f(c3)} ${f(p1)}C${f(c2)} ${f(c1)} ${f(p0)}`;
}

function shellPath(cx: number, open: number, pw: number) {
  const top = BUMP_H, bot = BUMP_H + HEIGHT, cL = RADIUS, cR = TRACK - RADIUS;
  if (open < 0.012) return `M${cL} ${top}H${cR}A${RADIUS} ${RADIUS} 0 0 1 ${cR} ${bot}H${cL}A${RADIUS} ${RADIUS} 0 0 1 ${cL} ${top}Z`;
  const bumpTop = BUMP_H * (1 - open);
  const { topL, topR, phiL, phiR } = shellGeom(cx, pw);
  const c = [`M${cL} ${bot}`];
  if (phiL > 0.001) {
    const ft = capFoot(-1, phiL);
    c.push(`A${RADIUS} ${RADIUS} 0 0 1 ${ft.x.toFixed(2)} ${ft.y.toFixed(2)}`, shoulder(ft.x, ft.y, topL, bumpTop, phiL, 1));
  } else {
    c.push(`A${RADIUS} ${RADIUS} 0 0 1 ${cL} ${top}`);
    const fL = topL - LS;
    if (fL > cL + 0.4) c.push(`H${fL.toFixed(2)}`);
    c.push(shoulder(fL, top, topL, bumpTop, 0, 1));
  }
  if (topR > topL + 0.4) c.push(`H${topR.toFixed(2)}`);
  if (phiR > 0.001) {
    const ft = capFoot(1, phiR);
    c.push(shoulder(ft.x, ft.y, topR, bumpTop, phiR, -1), `A${RADIUS} ${RADIUS} 0 0 1 ${cR} ${bot}`);
  } else {
    const fR = topR + LS;
    c.push(shoulder(fR, top, topR, bumpTop, 0, -1));
    if (fR < cR - 0.4) c.push(`H${cR}`);
    c.push(`A${RADIUS} ${RADIUS} 0 0 1 ${cR} ${bot}`);
  }
  c.push(`H${cL}Z`);
  return c.join("");
}

/** The thumb and the bump have separate positions: the bump trails the thumb on its own spring. */
function layout(tv: number, bv: number, open: number, labelW: number, stretch: number, last: number) {
  const ct = centerFor(tv, last), cb = centerFor(bv, last), pw = plateauFor(labelW), g = shellGeom(cb, pw);
  const thumbW = REST_W + (DRAG_W - REST_W) * open + stretch;
  let left = ct - thumbW / 2, right = left + thumbW;
  if (left < EDGE_PAD) { left = EDGE_PAD; right = left + thumbW; }
  if (right > TRACK - EDGE_PAD) { right = TRACK - EDGE_PAD; left = right - thumbW; }
  return {
    d: shellPath(cb, open, pw), thumbLeft: left, thumbRight: right, thumbW,
    fillW: Math.min(TRACK, right + EDGE_PAD),
    labelLeft: (g.topL + g.topR) / 2 + (g.insetL - g.insetR) / 2,
  };
}

const tickState = (i: number, l: number, r: number, a: number, last: number) => {
  const x = centerFor(i, last);
  return x >= l + 0.5 && x <= r - 0.5 ? "thumb" : i === a ? "active" : "idle";
};
type WordPos = "before" | "active" | "after";
const wordPos = (i: number, a: number): WordPos => (i < a ? "before" : i > a ? "after" : "active");

/* ───────────────────────────── physics ───────────────────────────── */

type Params = [number, number];

/** Damped spring, mass 1. Retargeting keeps velocity; retuning is eased so it never jolts. */
class Spring {
  x: number; t: number; v = 0; w: number; z: number; tw: number; tz: number;
  constructor(x: number, p: Params) { this.x = this.t = x; this.tw = this.w = p[0]; this.tz = this.z = p[1]; }
  tune([w, z]: Params) { this.tw = w; this.tz = z; }
  get live() { return Math.abs(this.x - this.t) > 2e-3 || Math.abs(this.v) > 4e-2; }
  snap() { this.x = this.t; this.v = 0; }
  step(dt: number) {
    const b = 1 - Math.exp(-dt / 0.04);
    this.w += (this.tw - this.w) * b; this.z += (this.tz - this.z) * b;
    const n = Math.max(1, Math.ceil(dt / 0.004)), h = dt / n, k = this.w * this.w, c = 2 * this.z * this.w;
    for (let i = 0; i < n; i++) { this.v += (-k * (this.x - this.t) - c * this.v) * h; this.x += this.v * h; }
    if (!this.live) this.snap();
  }
}

function readTokens(el: HTMLElement) {
  const cs = getComputedStyle(el);
  const n = (k: string, f: number) => { const v = parseFloat(cs.getPropertyValue("--re-" + k)); return Number.isFinite(v) ? v : f; };
  return {
    time: n("time", 1), flick: n("flick", 0.07), stretch: n("stretch", 0.5), tapHold: n("tap-hold", 360), keyHold: n("key-hold", 700),
    magnet: n("magnet", 0.45), magnetR: n("magnet-r", 0.2), rubber: n("rubber", 0.22), wall: n("wall", 24), pulseMs: n("pulse-ms", 240),
    thumb: [n("thumb-w", 32), n("thumb-z", 0.78)] as Params, snap: [n("snap-w", 24), n("snap-z", 0.66)] as Params,
    open: [n("open-w", 26), n("open-z", 0.55)] as Params, close: [n("close-w", 30), n("close-z", 1)] as Params,
    bump: [n("bump-w", 44), n("bump-z", 0.72)] as Params, label: [n("label-w", 34), n("label-z", 0.9)] as Params,
  };
}

/* ───────────────────────────── engine ───────────────────────────── */

type Engine = { destroy: () => void; setValue: (index: number) => void };

/** Attaches the physics to the rendered markup. Returns a handle for later value changes. */
function mount(root: HTMLElement, initial: number, commit: (index: number) => void): Engine {
  const q = <T extends Element>(sel: string) => root.querySelector(sel) as T;
  const track = q<HTMLElement>('[data-re="track"]'), path = q<SVGPathElement>('[data-re="shell"]');
  const label = q<HTMLElement>('[data-re="label"]'), fill = q<HTMLElement>('[data-re="fill"]');
  const thumb = q<HTMLElement>('[data-re="thumb"]');
  const words = [...root.querySelectorAll<HTMLElement>('[data-re="word"]')];
  const ticks = [...root.querySelectorAll<HTMLElement>('[data-re="tick"]')];
  const LAST = Math.max(1, ticks.length - 1);
  ticks.forEach((t, i) => { t.style.left = `${centerFor(i, LAST)}px`; });
  const grip = { l: 0, w: TRACK };   // track rect, cached at press so pointermove never forces layout

  const ac = new AbortController();
  const on = { signal: ac.signal };
  let dead = false;

  const T = readTokens(root);
  const m = {
    tk: T, target: initial, from: initial, dragging: false, engaged: false, moved: false, sx: 0, px: 0,
    closeAt: 0, raf: 0, last: 0, reduce: false,
    /** Stop the track currently reads as (label, ticks, ARIA). */
    active: initial,
    /** Stop the thumb is travelling to on purpose; tracking resumes once it lands. */
    hold: initial as number | null,
    emitted: initial,
    open: new Spring(0, T.close), disp: new Spring(initial, T.thumb), bump: new Spring(initial, T.bump), labW: new Spring(LABEL_ESTIMATE, T.label),
    widths: [] as number[],
  };
  const retune = () => { m.bump.tune(m.tk.bump); m.labW.tune(m.tk.label); };

  const labelTarget = (index: number) => (m.widths[index] > 0 ? m.widths[index] : LABEL_ESTIMATE);

  /** Announce a committed stop once; the caller owns the value from there. */
  function emit(index: number) {
    if (index === m.emitted) return;
    m.emitted = index;
    commit(index);
  }

  /** Select a stop now: label, ticks and value follow immediately, the thumb springs after. */
  function select(index: number) {
    m.active = index;
    m.hold = index;
    words.forEach((w, i) => { w.dataset.pos = wordPos(i, index); });
    m.labW.t = labelTarget(index);
    emit(index);
  }

  function apply() {
    const tv = clamp(m.disp.x, 0, LAST), bv = clamp(m.bump.x, 0, LAST);
    const open = clamp(m.open.x, 0, 1.15);
    const wall = Math.abs(m.disp.x - tv) * m.tk.wall;   // pressing into an end squashes the thumb
    const stretch = clamp(Math.abs(m.disp.v) * m.tk.stretch + wall, 0, 9);
    if (m.hold !== null && Math.abs(tv - m.hold) <= 0.35) m.hold = null;
    // Hysteresis: ringing at a boundary can't flicker, and a selected stop owns the label until the thumb lands on it.
    const a = m.hold === null && Math.abs(tv - m.active) > 0.56 ? clamp(Math.round(tv), 0, LAST) : m.active;
    const f = layout(tv, bv, open, m.labW.x, stretch, LAST);
    path.setAttribute("d", f.d);
    thumb.style.translate = `${f.thumbLeft.toFixed(2)}px 0`;
    thumb.style.width = `${f.thumbW.toFixed(2)}px`;
    fill.style.translate = `${(f.fillW - TRACK).toFixed(2)}px 0`;
    label.style.translate = `${(f.labelLeft - m.labW.x / 2).toFixed(2)}px 0`;
    ticks.forEach((t, i) => {
      const next = tickState(i, f.thumbLeft, f.thumbRight, a, LAST);
      if (t.dataset.state !== next) t.dataset.state = next;
    });
    if (a !== m.active) {
      m.active = a;
      pulse(a);
      words.forEach((w, i) => { w.dataset.pos = wordPos(i, a); });
      m.labW.t = labelTarget(a);
      emit(a);
    }
  }

  /** Crossing a detent: its tick flicks taller and settles back, plus a tiny haptic on touch. */
  function pulse(i: number) {
    if (m.dragging && !m.reduce && navigator.vibrate) navigator.vibrate(6);
    if (m.reduce || !ticks[i].animate) return;
    const ease = "cubic-bezier(0.22, 1, 0.36, 1)";
    ticks[i].animate([
      { transform: "translateY(-50%) scaleY(1)", easing: ease },
      { transform: "translateY(-50%) scaleY(1.9)", offset: 0.28, easing: ease },
      { transform: "translateY(-50%) scaleY(1)" },
    ], { duration: m.tk.pulseMs / m.tk.time });
  }

  const anyLive = () => m.open.live || m.disp.live || m.bump.live || m.labW.live;

  function tick(now: number) {
    m.raf = 0;
    if (dead) return;
    const dt = (m.last ? clamp((now - m.last) / 1000, 0, 0.032) : 1 / 60) * m.tk.time;   // no dead first frame
    m.last = now;
    if (m.dragging && m.moved) { m.target = dragTarget(rawFrom(m.px)); m.disp.t = m.target; }   // one pointer sample per frame
    m.bump.t = clamp(m.disp.x, 0, LAST);
    if (m.reduce) {
      [m.open, m.disp, m.bump, m.labW].forEach((spring) => spring.snap());
    } else {
      m.open.step(dt); m.disp.step(dt); m.bump.step(dt); m.labW.step(dt);
      m.bump.x = clamp(m.bump.x, m.disp.x - 0.35, m.disp.x + 0.35);   // may swing, never loses the thumb
    }
    if (m.closeAt && !m.dragging && now >= m.closeAt && !m.disp.live) dismiss();
    apply();
    if (anyLive() || m.closeAt) m.raf = requestAnimationFrame(tick);
  }

  function kick() {
    if (m.raf) return;
    m.last = 0;
    m.raf = requestAnimationFrame(tick);
  }

  function engage() {
    if (m.engaged) return;
    m.engaged = true;
    root.dataset.dragging = "true";
    m.open.tune(m.tk.open); m.open.t = 1;
  }
  function peek(ms: number) {
    engage();
    m.closeAt = performance.now() + ms / m.tk.time;
    kick();
  }
  function dismiss() {
    m.engaged = false; m.closeAt = 0;
    root.dataset.dragging = "false";
    m.open.tune(m.tk.close); m.open.t = 0;
  }

  function measure() {
    const k = root.offsetWidth ? root.getBoundingClientRect().width / root.offsetWidth : 1;   // undo any ancestor scale
    m.widths = words.map((w) => w.getBoundingClientRect().width / k);
    m.labW.t = labelTarget(m.active);
    if (!m.engaged) m.labW.snap(); else kick();
  }

  const mq = matchMedia("(prefers-reduced-motion: reduce)");
  const onMq = () => { m.reduce = mq.matches; };
  onMq();
  mq.addEventListener("change", onMq, on);

  // Cold load: write the resting pose, nothing animates. data-dragging starts
  // "false" (not absent) so hover styling works before the first press.
  root.dataset.dragging = "false";
  words.forEach((w, i) => { w.dataset.pos = wordPos(i, initial); });
  measure();
  apply();
  document.fonts?.ready.then(() => { if (!dead) { measure(); apply(); } });

  function rawFrom(x: number) {
    const k = grip.w / TRACK, span = grip.w - RADIUS * 2 * k;
    if (!span) return 0;   // not laid out yet (or a zero-width host): treat as the first stop
    return ((x - grip.l - RADIUS * k) / span) * LAST;
  }
  const valueFrom = (x: number) => clamp(rawFrom(x), 0, LAST);

  /** Drag feel: each detent pulls gently, and the ends resist like rubber. */
  function dragTarget(raw: number) {
    const { magnet, magnetR, rubber } = m.tk;
    if (m.reduce) return clamp(raw, 0, LAST);
    if (raw < 0 || raw > LAST) {
      const edge = raw < 0 ? 0 : LAST, over = Math.abs(raw - edge);
      return edge + Math.sign(raw - edge) * rubber * (1 - Math.exp(-over / rubber));
    }
    const d = raw - Math.round(raw), a = Math.abs(d);
    return a < magnetR ? raw - d * magnet * (1 - a / magnetR) : raw;
  }

  function letGo(e: PointerEvent) {
    try { if (track.hasPointerCapture(e.pointerId)) track.releasePointerCapture(e.pointerId); } catch { /* untrusted event */ }
  }

  track.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || root.dataset.disabled === "true") return;
    m.tk = readTokens(root); retune();
    try { track.setPointerCapture(e.pointerId); } catch { /* untrusted event */ }
    const r = track.getBoundingClientRect(); grip.l = r.left; grip.w = r.width;
    m.from = clamp(Math.round(m.target), 0, LAST);
    m.dragging = true; m.moved = false; m.sx = e.clientX; m.closeAt = 0;
    engage();
    // A press selects the nearest stop straight away: the value commits, the thumb is thrown there on the detent spring.
    const nearest = clamp(Math.round(valueFrom(e.clientX)), 0, LAST);
    m.target = nearest;
    m.disp.tune(m.tk.snap); m.disp.t = nearest;
    select(nearest);
    kick();
  }, on);

  track.addEventListener("pointermove", (e) => {
    if (!m.dragging) return;
    if (!m.moved) {   // past a few pixels it becomes a drag: follow the finger
      if (Math.abs(e.clientX - m.sx) < 4) return;
      m.moved = true;
      m.hold = null;
      m.disp.tune(m.tk.thumb);
    }
    m.px = e.clientX;
    kick();
  }, on);

  track.addEventListener("pointerup", (e) => {
    if (!m.dragging) return;
    m.dragging = false;
    letGo(e);
    // Tap: the thumb is already travelling. Hold the bump open until it lands so the change reads.
    if (!m.moved) { peek(m.tk.tapHold); return; }
    // Drag: project the current velocity forward, then fall into the nearest detent.
    const stop = clamp(Math.round(m.target + m.disp.v * m.tk.flick), 0, LAST);
    m.target = stop;
    m.disp.tune(m.tk.snap); m.disp.t = stop;
    select(stop);
    dismiss();
    kick();
  }, on);

  // A cancelled gesture (the browser took over) restores the previous stop instead of committing.
  track.addEventListener("pointercancel", (e) => {
    if (!m.dragging) return;
    m.dragging = false;
    letGo(e);
    m.target = m.from;
    m.disp.tune(m.tk.snap); m.disp.t = m.from;
    select(m.from);
    dismiss();
    kick();
  }, on);

  track.addEventListener("keydown", (e) => {
    if (root.dataset.disabled === "true" || m.dragging || e.altKey || e.ctrlKey || e.metaKey) return;   // leave browser shortcuts (Alt+Left = Back) alone
    const cur = clamp(Math.round(m.target), 0, LAST);
    let next = cur;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = Math.min(LAST, cur + 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = Math.max(0, cur - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = LAST;
    else return;
    e.preventDefault();
    if (next === cur) return;
    m.tk = readTokens(root); retune();
    m.target = next;
    m.disp.tune(m.tk.thumb); m.disp.t = next;
    select(next);
    peek(m.tk.keyHold);
  }, on);

  return {
    /** Follow a value chosen outside the slider (model switch, preset, undo). */
    setValue(next: number) {
      const index = clamp(Math.round(next), 0, LAST);
      if (index === m.emitted) return;
      m.tk = readTokens(root); retune();
      m.target = index;
      m.disp.tune(m.tk.thumb); m.disp.t = index;
      select(index);
      kick();
    },
    destroy() {
      dead = true;
      ac.abort();
      cancelAnimationFrame(m.raf);
    },
  };
}

/* ───────────────────────────── component ───────────────────────────── */

export function ReasoningEffort({
  options,
  value,
  onValueChange,
  disabled = false,
  className,
  "aria-label": ariaLabel = "Reasoning effort",
}: ReasoningEffortProps) {
  const count = options.length;
  const active = Math.max(0, options.findIndex((option) => option.id === value));
  const gradId = useId().replace(/:/g, "");
  const rootRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<Engine | null>(null);

  // Read through a ref so a commit always reaches the current props without
  // remounting (or rebuilding) the engine on every render.
  const latest = useRef({ options, active, onValueChange });
  latest.current = { options, active, onValueChange };
  const lastValue = useRef(active);

  // A different scale (model switch) is a different slider: rebuild the springs
  // and tick positions rather than remapping a stale coordinate space.
  const scaleKey = options.map((option) => option.id).join(" ");

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const engine = mount(el, latest.current.active, (index) => {
      const props = latest.current;
      const id = props.options[index]?.id ?? props.options[0]?.id;
      if (id !== undefined) props.onValueChange(id);
    });
    engineRef.current = engine;
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
  }, [scaleKey]);

  // The caller owns the value: follow it whenever it changes from outside.
  useLayoutEffect(() => {
    if (lastValue.current === active) return;
    lastValue.current = active;
    engineRef.current?.setValue(active);
  });

  if (count < 2) return null;

  const step = options[active] ?? options[0];

  return (
    <div
      ref={rootRef}
      className={className ? `${s.root} ${className}` : s.root}
      data-disabled={disabled ? "true" : "false"}
      onClick={(event) => event.stopPropagation()}
    >
      <svg className={s.shell} viewBox={`0 0 ${TRACK} ${BUMP_H + HEIGHT}`} aria-hidden="true">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--color-surface-2)" />
            <stop offset="1" stopColor="var(--color-surface-1)" />
          </linearGradient>
        </defs>
        <path
          data-re="shell"
          fill={`url(#${gradId})`}
          stroke="var(--color-border-2)"
          strokeWidth="0.5"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>

      <div className={s.label} data-re="label" aria-hidden="true">
        {options.map((option) => (
          <span key={option.id} className={s.word} data-re="word">
            {option.label}
          </span>
        ))}
      </div>

      <div
        data-re="track"
        className={s.track}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel}
        aria-disabled={disabled || undefined}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={active}
        aria-valuetext={step.hint ? `${step.label} — ${step.hint}` : step.label}
      >
        <div className={s.fillwrap}>
          <div className={s.fill} data-re="fill" />
        </div>
        <div className={s.thumb} data-re="thumb" />
        {options.map((option, index) => (
          <span
            key={option.id}
            data-re="tick"
            className={s.tick}
            style={{ "--re-tick-h": `${4.8 + (index / (count - 1)) * 4.8}px` } as CSSProperties}
          />
        ))}
      </div>

      {/* What the level actually buys. The level name rides the label shoulder
          while dragging; this line stays put so the control reads at rest too.
          Redundant to AT, which hears it through valuetext. */}
      <div className={s.detail} aria-hidden="true">
        <span key={step.id} className={s.swap}>
          {step.hint ?? ""}
        </span>
      </div>
    </div>
  );
}

export default ReasoningEffort;
