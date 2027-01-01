/**
 * Transition Craft Motion Engine & Framer Presets
 *
 * Includes:
 * - Closed-form 1-D JS Spring engine (velocity-preserving, retargetable, catchable)
 * - Apple gesture physics (`rubber`, `project`, `tracker`)
 * - Role-based Framer Motion curves & asymmetric enter/exit presets
 */

export type Ease4 = readonly [number, number, number, number];
export type AnimSpeed = 'instant' | 'fast' | 'normal' | 'relaxed';

export const EASE_OUT: Ease4 = [0.23, 1, 0.32, 1];
export const EASE_OUT_FAST: Ease4 = [0.16, 1, 0.3, 1];
export const EASE_OUT_RELAXED: Ease4 = [0.22, 1, 0.36, 1];
export const EASE_MOVE: Ease4 = [0.77, 0, 0.175, 1];
export const EASE_SILK: Ease4 = [0.32, 0.72, 0, 1];
export const EASE_SILK_RELAXED: Ease4 = [0.19, 1, 0.22, 1];
export const EASE_EXIT: Ease4 = [0.3, 0, 0.8, 0.15];

export interface AnimSpeedProfile {
  id: AnimSpeed;
  label: string;
  durationScale: number;
  enterMs: number;
  exitMs: number;
  releaseMs: number;
  travelPx: number;
  waveLeadMs: number;
  waveTailMs: number;
  easeOut: Ease4;
  easeSilk: Ease4;
  spring: { type: 'spring'; stiffness: number; damping: number; mass: number } | { duration: number };
  curveLabel: string;
  character: string;
}

export const ANIM_SPEED_PROFILES: Record<AnimSpeed, AnimSpeedProfile> = {
  instant: {
    id: 'instant',
    label: 'None',
    durationScale: 0,
    enterMs: 0,
    exitMs: 0,
    releaseMs: 0,
    travelPx: 0,
    waveLeadMs: 0,
    waveTailMs: 0,
    easeOut: EASE_OUT,
    easeSilk: EASE_SILK,
    spring: { duration: 0.001 },
    curveLabel: 'Instant cut · 0ms',
    character: 'Zero travel, zero delay, immediate state arrival',
  },
  fast: {
    id: 'fast',
    label: 'Fast',
    durationScale: 0.6,
    enterMs: 135,
    exitMs: 85,
    releaseMs: 85,
    travelPx: 5,
    waveLeadMs: 18,
    waveTailMs: 42,
    easeOut: EASE_OUT_FAST,
    easeSilk: EASE_OUT_FAST,
    spring: { type: 'spring', stiffness: 620, damping: 42, mass: 0.65 },
    curveLabel: 'Expo Out · 135ms · crisp brake',
    character: 'Tight expo deceleration, compact 5px travel, zero overshoot',
  },
  normal: {
    id: 'normal',
    label: 'Normal',
    durationScale: 1,
    enterMs: 175,
    exitMs: 105,
    releaseMs: 105,
    travelPx: 6,
    waveLeadMs: 20,
    waveTailMs: 52,
    easeOut: EASE_OUT,
    easeSilk: EASE_SILK,
    spring: { type: 'spring', stiffness: 540, damping: 38, mass: 0.72 },
    curveLabel: 'Quint Out · 175ms · crisp settle',
    character: 'Asymmetric arrival, light 6px glide, ~60% exit ratio',
  },
  relaxed: {
    id: 'relaxed',
    label: 'Slow',
    durationScale: 1.65,
    enterMs: 350,
    exitMs: 215,
    releaseMs: 215,
    travelPx: 13,
    waveLeadMs: 64,
    waveTailMs: 156,
    easeOut: EASE_OUT_RELAXED,
    easeSilk: EASE_SILK_RELAXED,
    spring: { type: 'spring', stiffness: 230, damping: 28, mass: 1.05 },
    curveLabel: 'Silk Out · 350ms · weighted glide',
    character: 'Unhurried quint tail, expressive 13px travel, soft wave overlap',
  },
};

export function getAnimSpeedProfile(speed: AnimSpeed): AnimSpeedProfile {
  return ANIM_SPEED_PROFILES[speed] ?? ANIM_SPEED_PROFILES.normal;
}

export function getSpeedDuration(baseSeconds: number, speed: AnimSpeed): number {
  if (speed === 'instant') return 0.001;
  return Number((baseSeconds * getAnimSpeedProfile(speed).durationScale).toFixed(3));
}

export function getMotionConfigTransition(speed: AnimSpeed) {
  const profile = getAnimSpeedProfile(speed);
  if (speed === 'instant') return { duration: 0.001 };
  return {
    duration: Number((0.175 * profile.durationScale).toFixed(3)),
    ease: profile.easeOut,
  };
}

export const SHED_BLUR = { filter: 'none' } as const;

export function pinRasterPath(
  _transform: unknown,
  transform: string,
): string {
  return transform;
}

export interface SpringConfig {
  response?: number;
  damping?: number;
  precision?: number;
  onUpdate?: (value: number, velocity: number) => void;
}

export const SPRINGS = {
  smooth: { response: 0.5, damping: 1 },
  snappy: { response: 0.4, damping: 0.85 },
  bouncy: { response: 0.5, damping: 0.7 },
  interactive: { response: 0.15, damping: 0.86 },
} as const;

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** True only on devices with a fine pointer capable of true hover (no sticky touch hover). */
export function canHover(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

const live = new Set<Spring>();
let raf = 0;

function tickLoop(now: number): void {
  raf = 0;
  live.forEach((s) => s._tick(now));
  if (live.size > 0 && typeof requestAnimationFrame !== 'undefined') {
    raf = requestAnimationFrame(tickLoop);
  }
}

/**
 * 1-D analytical spring solver.
 * Preserves current position and velocity across retargets, stops cleanly on touch,
 * and respects `prefers-reduced-motion` by jumping immediately to target.
 */
export class Spring {
  value: number;
  velocity = 0;
  target: number;
  response: number;
  damping: number;
  precision: number;
  onUpdate?: (value: number, velocity: number) => void;

  private _p0: number;
  private _v0 = 0;
  private _t0 = 0;

  constructor(value = 0, { response = 0.5, damping = 1, precision = 0.001, onUpdate }: SpringConfig = {}) {
    this.value = value;
    this.target = value;
    this._p0 = value;
    this.response = response;
    this.damping = damping;
    this.precision = precision;
    this.onUpdate = onUpdate;
  }

  get active(): boolean {
    return live.has(this);
  }

  private _solve(t: number): { p: number; v: number } {
    const w = (2 * Math.PI) / this.response;
    const z = this.damping;
    const d0 = this._p0 - this.target;
    const v0 = this._v0;
    let x = 0;
    let v = 0;

    if (z < 1) {
      const wd = w * Math.sqrt(1 - z * z);
      const e = Math.exp(-z * w * t);
      const c = Math.cos(wd * t);
      const s = Math.sin(wd * t);
      x = e * (d0 * c + ((v0 + z * w * d0) / wd) * s);
      v = e * (v0 * c - ((z * w * v0 + w * w * d0) / wd) * s);
    } else if (z === 1) {
      const e = Math.exp(-w * t);
      const B = v0 + w * d0;
      x = e * (d0 + B * t);
      v = e * (v0 - w * B * t);
    } else {
      const s = w * Math.sqrt(z * z - 1);
      const r1 = -z * w + s;
      const r2 = -z * w - s;
      const c1 = (v0 - r2 * d0) / (r1 - r2);
      const c2 = d0 - c1;
      const e1 = Math.exp(r1 * t);
      const e2 = Math.exp(r2 * t);
      x = c1 * e1 + c2 * e2;
      v = c1 * r1 * e1 + c2 * r2 * e2;
    }

    return { p: this.target + x, v };
  }

  private _now(): { p: number; v: number } {
    if (!live.has(this) || typeof performance === 'undefined') {
      return { p: this.value, v: this.velocity };
    }
    return this._solve(Math.max(0, (performance.now() - this._t0) / 1000));
  }

  _tick(now: number): void {
    const { p, v } = this._solve(Math.max(0, (now - this._t0) / 1000));
    if (Math.abs(p - this.target) < this.precision && Math.abs(v) < this.precision * 10) {
      this.value = this.target;
      this.velocity = 0;
      live.delete(this);
    } else {
      this.value = p;
      this.velocity = v;
    }
    this.onUpdate?.(this.value, this.velocity);
  }

  to(target: number, opts?: { velocity?: number; config?: SpringConfig }): this {
    if (opts?.config) {
      if (opts.config.response !== undefined) this.response = opts.config.response;
      if (opts.config.damping !== undefined) this.damping = opts.config.damping;
      if (opts.config.precision !== undefined) this.precision = opts.config.precision;
      if (opts.config.onUpdate !== undefined) this.onUpdate = opts.config.onUpdate;
    }
    if (prefersReducedMotion() || typeof requestAnimationFrame === 'undefined' || typeof performance === 'undefined') {
      return this.set(target);
    }
    const cur = this._now();
    this.value = this._p0 = cur.p;
    this.velocity = cur.v;
    this._v0 = opts?.velocity ?? cur.v;
    this.target = target;
    this._t0 = performance.now();
    live.add(this);
    if (!raf) raf = requestAnimationFrame(tickLoop);
    return this;
  }

  set(value: number): this {
    live.delete(this);
    this.value = this.target = this._p0 = value;
    this.velocity = this._v0 = 0;
    this.onUpdate?.(value, 0);
    return this;
  }

  stop(): this {
    const cur = this._now();
    live.delete(this);
    this.value = this.target = this._p0 = cur.p;
    this.velocity = this._v0 = 0;
    this.onUpdate?.(this.value, 0);
    return this;
  }

  dispose(): void {
    live.delete(this);
    this.onUpdate = undefined;
  }
}

/** Apple scroll-edge rubber-band resistance: `x` = overshoot past boundary, `d` = dimension */
export function rubber(x: number, d: number, c = 0.55): number {
  const safeD = Math.max(d, 1);
  return Math.sign(x) * (1 - 1 / ((Math.abs(x) * c) / safeD + 1)) * safeD;
}

/** Apple deceleration projection: converts px/s release velocity to projected coast distance in px */
export function project(v: number, rate = 0.998): number {
  return ((v / 1000) * rate) / (1 - rate);
}

/** Rolling ~100ms pointer velocity tracker */
export function createVelocityTracker() {
  let samples: Array<{ x: number; y: number; t: number }> = [];
  return {
    reset() {
      samples = [];
    },
    add(x: number, y: number) {
      const t = performance.now();
      samples.push({ x, y, t });
      while (samples.length > 2 && t - samples[0].t > 100) {
        samples.shift();
      }
    },
    get(): { x: number; y: number } {
      if (samples.length < 2 || performance.now() - samples[samples.length - 1].t > 80) {
        return { x: 0, y: 0 };
      }
      const a = samples[0];
      const b = samples[samples.length - 1];
      const dt = (b.t - a.t) / 1000 || 1e-3;
      return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
    },
  };
}

/* ── Shared Asymmetric Motion Presets (Transition Craft §3) ── */
export const backdropTransition = {
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: { duration: 0.2, ease: EASE_OUT } },
  exit: { opacity: 0, transition: { duration: 0.13, ease: EASE_OUT } },
};

export const modalMotion = {
  initial: { opacity: 0, scale: 0.96, y: 8 },
  animate: { opacity: 1, scale: 1, y: 0, transition: { duration: 0.24, ease: EASE_OUT } },
  exit: { opacity: 0, scale: 0.97, y: 4, transition: { duration: 0.15, ease: EASE_OUT } },
};

export const drawerRightMotion = {
  initial: { x: '100%' },
  animate: { x: 0, transition: { duration: 0.38, ease: EASE_SILK } },
  exit: { x: '100%', transition: { duration: 0.24, ease: EASE_SILK } },
};

export const popoverMotion = (yOffset = -6) => ({
  initial: { opacity: 0, y: yOffset, scale: 0.97 },
  animate: { opacity: 1, y: 0, scale: 1, transition: { duration: 0.18, ease: EASE_OUT } },
  exit: { opacity: 0, y: yOffset * 0.5, scale: 0.97, transition: { duration: 0.12, ease: EASE_OUT } },
});

/** Command palette: high-frequency keyboard surface, kept near-instant with minimal travel. */
export const commandPaletteMotion = {
  initial: { opacity: 0, scale: 0.99, y: -4 },
  animate: { opacity: 1, scale: 1, y: 0, transition: { duration: 0.09, ease: EASE_OUT } },
  exit: { opacity: 0, scale: 0.99, y: -2, transition: { duration: 0.06, ease: EASE_OUT } },
};

export function getCommandPaletteMotion(speed: AnimSpeed, reduced = false) {
  const profile = getAnimSpeedProfile(speed);
  const isInstant = speed === 'instant' || reduced || prefersReducedMotion();
  const enterSec = isInstant ? 0.001 : Math.min(0.11, Number(((profile.enterMs * 0.55) / 1000).toFixed(3)));
  const exitSec = isInstant ? 0.001 : Math.min(0.075, Number(((profile.exitMs * 0.6) / 1000).toFixed(3)));
  const travelY = isInstant ? 0 : Math.min(4, Math.max(2, Math.round(profile.travelPx * 0.5)));

  return {
    isInstant,
    profile,
    backdrop: {
      initial: { opacity: 0 },
      animate: { opacity: 1, transition: { duration: enterSec, ease: profile.easeOut } },
      exit: { opacity: 0, transition: { duration: exitSec, ease: profile.easeOut } },
    },
    panel: {
      initial: isInstant
        ? { opacity: 0 }
        : { opacity: 0, scale: 0.99, y: -travelY },
      animate: {
        opacity: 1,
        scale: 1,
        y: 0,
        transition: isInstant ? { duration: 0.001 } : { duration: enterSec, ease: profile.easeOut },
      },
      exit: isInstant
        ? { opacity: 0, transition: { duration: 0.001 } }
        : { opacity: 0, scale: 0.99, y: Math.round(-travelY * 0.5), transition: { duration: exitSec, ease: profile.easeOut } },
    },
    results: {
      initial: { opacity: 1, y: 0 },
      animate: { opacity: 1, y: 0, transition: { duration: 0.001 } },
      exit: { opacity: 0, transition: { duration: exitSec, ease: profile.easeOut } },
    },
  };
}

export type NavDirection = 'forward' | 'back';

export function getWorkspaceMotion(speed: AnimSpeed) {
  const profile = getAnimSpeedProfile(speed);
  const isInstant = speed === 'instant' || prefersReducedMotion();
  const enterSec = isInstant ? 0.001 : Math.max(0.16, Number((profile.enterMs / 1000).toFixed(3)));
  const exitSec = isInstant ? 0.001 : Math.max(0.1, Number((profile.exitMs / 1000).toFixed(3)));
  const pushX = isInstant ? 0 : 24 + profile.travelPx * 1.5;
  const pullX = isInstant ? 0 : 14 + profile.travelPx * 0.75;

  return {
    isInstant,
    profile,
    spring: isInstant ? { duration: 0.001 } : profile.spring,
    backdrop: {
      initial: { opacity: 0 },
      animate: { opacity: 1, transition: { duration: enterSec * 0.9, ease: profile.easeOut } },
      exit: { opacity: 0, transition: { duration: exitSec, ease: profile.easeOut } },
    },
    pageVariants: {
      initial: (dir: NavDirection) => ({
        opacity: isInstant ? 1 : 0,
        x: isInstant ? 0 : dir === 'forward' ? pushX : -pullX,
      }),
      animate: {
        opacity: 1,
        x: 0,
        transition: isInstant
          ? { duration: 0.001 }
          : {
              x: { duration: enterSec, ease: profile.easeSilk },
              opacity: { duration: enterSec * 0.75, ease: profile.easeOut },
            },
      },
      exit: (dir: NavDirection) => ({
        opacity: 0,
        x: isInstant ? 0 : dir === 'forward' ? -pullX : pushX,
        transition: isInstant
          ? { duration: 0.001 }
          : {
              x: { duration: exitSec, ease: profile.easeSilk },
              opacity: { duration: exitSec * 0.85, ease: profile.easeOut },
            },
      }),
    },
    titleVariants: {
      initial: (dir: NavDirection) => ({
        opacity: isInstant ? 1 : 0,
        x: isInstant ? 0 : dir === 'forward' ? 6 + profile.travelPx * 0.3 : -(6 + profile.travelPx * 0.3),
      }),
      animate: {
        opacity: 1,
        x: 0,
        transition: isInstant
          ? { duration: 0.001 }
          : { duration: enterSec * 0.85, ease: profile.easeOut },
      },
      exit: (dir: NavDirection) => ({
        opacity: 0,
        x: isInstant ? 0 : dir === 'forward' ? -(6 + profile.travelPx * 0.25) : 6 + profile.travelPx * 0.25,
        transition: isInstant
          ? { duration: 0.001 }
          : { duration: exitSec * 0.8, ease: profile.easeOut },
      }),
    },
    backButton: {
      initial: { opacity: 0, x: isInstant ? 0 : -8, scale: isInstant ? 1 : 0.9 },
      animate: {
        opacity: 1,
        x: 0,
        scale: 1,
        transition: isInstant ? { duration: 0.001 } : { duration: enterSec * 0.8, ease: profile.easeOut },
      },
      exit: {
        opacity: 0,
        x: isInstant ? 0 : -6,
        scale: isInstant ? 1 : 0.9,
        transition: isInstant ? { duration: 0.001 } : { duration: exitSec * 0.75, ease: profile.easeOut },
      },
    },
    popover: {
      initial: { opacity: 0, y: isInstant ? 0 : -6, scale: isInstant ? 1 : 0.97 },
      animate: {
        opacity: 1,
        y: 0,
        scale: 1,
        transition: isInstant ? { duration: 0.001 } : { duration: enterSec * 0.8, ease: profile.easeOut },
      },
      exit: {
        opacity: 0,
        y: isInstant ? 0 : -4,
        scale: isInstant ? 1 : 0.97,
        transition: isInstant ? { duration: 0.001 } : { duration: exitSec * 0.8, ease: profile.easeOut },
      },
    },
    disclosure: {
      initial: { opacity: 0, height: 0, y: isInstant ? 0 : -4 },
      animate: {
        opacity: 1,
        height: 'auto' as const,
        y: 0,
        transition: isInstant
          ? { duration: 0.001 }
          : {
              height: { duration: enterSec * 0.95, ease: profile.easeSilk },
              opacity: { duration: enterSec * 0.75, ease: profile.easeOut },
              y: { duration: enterSec * 0.85, ease: profile.easeOut },
            },
      },
      exit: {
        opacity: 0,
        height: 0,
        y: isInstant ? 0 : -3,
        transition: isInstant
          ? { duration: 0.001 }
          : {
              height: { duration: exitSec * 0.95, ease: profile.easeSilk },
              opacity: { duration: exitSec * 0.7, ease: profile.easeOut },
              y: { duration: exitSec * 0.8, ease: profile.easeOut },
            },
      },
    },
    item: {
      initial: { opacity: 0, y: isInstant ? 0 : 6, scale: isInstant ? 1 : 0.985 },
      animate: {
        opacity: 1,
        y: 0,
        scale: 1,
        transition: isInstant ? { duration: 0.001 } : { duration: enterSec * 0.85, ease: profile.easeOut },
      },
      exit: {
        opacity: 0,
        y: isInstant ? 0 : -4,
        scale: isInstant ? 1 : 0.985,
        transition: isInstant ? { duration: 0.001 } : { duration: exitSec * 0.8, ease: profile.easeOut },
      },
    },
    tap: isInstant ? undefined : { scale: 0.975, transition: { duration: 0.08, ease: profile.easeOut } },
    tapMicro: isInstant ? undefined : { scale: 0.95, transition: { duration: 0.07, ease: profile.easeOut } },
  };
}

export const tooltipMotion = {
  initial: { opacity: 0, scale: 0.98, y: 2 },
  animate: { opacity: 1, scale: 1, y: 0, transition: { duration: 0.14, ease: EASE_OUT } },
  exit: { opacity: 0, scale: 0.98, transition: { duration: 0.08, ease: EASE_OUT } },
};

export const tapSubtle = {
  scale: 0.96,
  transition: { duration: 0.09, ease: EASE_OUT },
};

export type RouteDestinationKey =
  | 'chat'
  | 'studio'
  | 'work'
  | 'intelligence'
  | 'extensions'
  | 'apni'
  | 'settings'
  | 'ai-sdk-demo'
  | 'ai-elements';

export interface RouteMeta {
  key: RouteDestinationKey;
  kind: 'peer' | 'utility';
  order: number;
}

export function resolveRouteMeta(pathname: string): RouteMeta {
  if (pathname.startsWith('/settings')) {
    return { key: 'settings', kind: 'utility', order: 99 };
  }
  if (
    pathname.startsWith('/studio') ||
    pathname.startsWith('/projects') ||
    pathname.startsWith('/research')
  ) {
    return { key: 'studio', kind: 'peer', order: 1 };
  }
  if (
    pathname.startsWith('/work') ||
    pathname.startsWith('/jobs') ||
    pathname.startsWith('/commitments')
  ) {
    return { key: 'work', kind: 'peer', order: 2 };
  }
  if (pathname.startsWith('/intelligence')) {
    return { key: 'intelligence', kind: 'peer', order: 2.5 };
  }
  if (pathname.startsWith('/extensions') || pathname.startsWith('/plugins')) {
    return { key: 'extensions', kind: 'peer', order: 3 };
  }
  if (pathname.startsWith('/apni')) {
    return { key: 'apni', kind: 'peer', order: 3.5 };
  }
  if (pathname.startsWith('/ai-sdk-demo')) {
    return { key: 'ai-sdk-demo', kind: 'peer', order: 4 };
  }
  if (pathname.startsWith('/ai-elements')) {
    return { key: 'ai-elements', kind: 'peer', order: 5 };
  }
  return { key: 'chat', kind: 'peer', order: 0 };
}

export interface RouteTransitionContext {
  mode: 'peer' | 'utility-enter' | 'utility-exit';
  dir: 1 | -1;
}

export function computeRouteTransitionContext(
  prev: RouteMeta,
  next: RouteMeta,
): RouteTransitionContext {
  if (next.kind === 'utility' && prev.kind !== 'utility') {
    return { mode: 'utility-enter', dir: 1 };
  }
  if (prev.kind === 'utility' && next.kind !== 'utility') {
    return { mode: 'utility-exit', dir: -1 };
  }
  return {
    mode: 'peer',
    dir: next.order >= prev.order ? 1 : -1,
  };
}

export function getRouteTransitionMotion(speed: AnimSpeed, reduced = false) {
  const profile = getAnimSpeedProfile(speed);
  const isInstant = speed === 'instant';
  const isReduced = reduced || prefersReducedMotion();
  const noSpatial = isInstant || isReduced;

  const enterSec = isInstant
    ? 0.001
    : isReduced
      ? 0.1
      : Math.max(0.14, Number((profile.enterMs / 1000).toFixed(3)));
  const exitSec = isInstant
    ? 0.001
    : isReduced
      ? 0.07
      : Math.max(0.085, Number((profile.exitMs / 1000).toFixed(3)));
  const utilityEnterSec = isInstant
    ? 0.001
    : isReduced
      ? 0.12
      : Math.min(0.22, Number((enterSec * 1.18).toFixed(3)));
  const utilityExitSec = isInstant
    ? 0.001
    : isReduced
      ? 0.08
      : Math.min(0.14, Number((exitSec * 1.1).toFixed(3)));

  const peerTravel = noSpatial ? 0 : Math.min(10, Math.max(5, Math.round(profile.travelPx * 1.1)));
  const utilityTravel = noSpatial ? 0 : Math.min(14, Math.max(8, Math.round(profile.travelPx * 1.5)));

  return {
    isInstant,
    noSpatial,
    variants: {
      initial: (ctx: RouteTransitionContext) => {
        if (isInstant) return { opacity: 1, y: 0, scale: 1 };
        if (noSpatial) return { opacity: 0, y: 0, scale: 1 };
        if (ctx.mode === 'utility-enter') {
          return { opacity: 0, y: utilityTravel, scale: 1 };
        }
        if (ctx.mode === 'utility-exit') {
          return { opacity: 0, y: -Math.round(peerTravel * 0.4), scale: 1 };
        }
        return {
          opacity: 0,
          y: ctx.dir * peerTravel,
          scale: 1,
        };
      },
      animate: (ctx: RouteTransitionContext) => {
        if (isInstant) {
          return { opacity: 1, y: 0, scale: 1, transition: { duration: 0.001 } };
        }
        const dur = ctx.mode === 'utility-enter' ? utilityEnterSec : enterSec;
        const ease = ctx.mode === 'utility-enter' ? profile.easeSilk : profile.easeOut;
        return {
          opacity: 1,
          y: 0,
          scale: 1,
          transition: {
            y: { duration: dur, ease },
            opacity: { duration: Number((dur * 0.85).toFixed(3)), ease: profile.easeOut },
          },
        };
      },
      exit: (ctx: RouteTransitionContext) => {
        if (isInstant) {
          return { opacity: 0, y: 0, scale: 1, transition: { duration: 0.001 } };
        }
        if (noSpatial) {
          return { opacity: 0, y: 0, scale: 1, transition: { duration: exitSec, ease: profile.easeOut } };
        }
        if (ctx.mode === 'utility-exit') {
          return {
            opacity: 0,
            y: Math.round(utilityTravel * 0.75),
            scale: 1,
            transition: {
              y: { duration: utilityExitSec, ease: profile.easeOut },
              opacity: { duration: Number((utilityExitSec * 0.9).toFixed(3)), ease: profile.easeOut },
            },
          };
        }
        if (ctx.mode === 'utility-enter') {
          return {
            opacity: 0,
            y: -Math.round(peerTravel * 0.5),
            scale: 1,
            transition: { duration: exitSec, ease: profile.easeOut },
          };
        }
        return {
          opacity: 0,
          y: -ctx.dir * Math.round(peerTravel * 0.6),
          scale: 1,
          transition: {
            y: { duration: exitSec, ease: profile.easeOut },
            opacity: { duration: exitSec, ease: profile.easeOut },
          },
        };
      },
    },
  };
}

export function getTabSlideMotion(speed: AnimSpeed, reduced = false) {
  const profile = getAnimSpeedProfile(speed);
  const isInstant = speed === 'instant';
  const isReduced = reduced || prefersReducedMotion();
  const noSpatial = isInstant || isReduced;

  const enterSec = isInstant ? 0.001 : isReduced ? 0.1 : Number((profile.enterMs / 1000).toFixed(3));
  const exitSec = isInstant ? 0.001 : isReduced ? 0.07 : Number((profile.exitMs / 1000).toFixed(3));
  const travel = noSpatial ? 0 : Math.min(18, Math.max(8, Math.round(profile.travelPx * 1.5)));

  return {
    isInstant,
    noSpatial,
    variants: {
      initial: (dir: 1 | -1) =>
        isInstant
          ? { opacity: 1, x: 0 }
          : { opacity: 0, x: noSpatial ? 0 : dir * travel },
      animate: {
        opacity: 1,
        x: 0,
        transition: isInstant
          ? { duration: 0.001 }
          : {
              x: { duration: enterSec, ease: profile.easeOut },
              opacity: { duration: Number((enterSec * 0.85).toFixed(3)), ease: profile.easeOut },
            },
      },
      exit: (dir: 1 | -1) =>
        isInstant
          ? { opacity: 0, x: 0, transition: { duration: 0.001 } }
          : {
              opacity: 0,
              x: noSpatial ? 0 : -dir * Math.round(travel * 0.65),
              transition: {
                x: { duration: exitSec, ease: profile.easeOut },
                opacity: { duration: exitSec, ease: profile.easeOut },
              },
            },
    },
  };
}

export function getConversationTransitionMotion(speed: AnimSpeed, reduced = false) {
  const profile = getAnimSpeedProfile(speed);
  const isInstant = speed === 'instant';
  const isReduced = reduced || prefersReducedMotion();
  const noSpatial = isInstant || isReduced;

  const enterSec = isInstant
    ? 0.001
    : isReduced
      ? 0.1
      : Math.max(0.14, Number((profile.enterMs / 1000).toFixed(3)));
  const exitSec = isInstant
    ? 0.001
    : isReduced
      ? 0.065
      : Math.max(0.08, Number((profile.exitMs / 1000).toFixed(3)));
  const travel = noSpatial ? 0 : Math.min(10, Math.max(5, profile.travelPx));

  return {
    isInstant,
    noSpatial,
    enterSec,
    exitSec,
    variants: {
      initial: (dir: 1 | -1) =>
        isInstant
          ? { opacity: 1, y: 0, scale: 1 }
          : {
              opacity: 0,
              y: noSpatial ? 0 : dir * travel,
              scale: 1,
            },
      animate: {
        opacity: 1,
        y: 0,
        scale: 1,
        transition: isInstant
          ? { duration: 0.001 }
          : {
              y: { duration: enterSec, ease: profile.easeOut },
              opacity: { duration: Number((enterSec * 0.85).toFixed(3)), ease: profile.easeOut },
            },
      },
      exit: (dir: 1 | -1) =>
        isInstant
          ? { opacity: 0, y: 0, scale: 1, transition: { duration: 0.001 } }
          : {
              opacity: 0,
              y: noSpatial ? 0 : -dir * Math.round(travel * 0.55),
              scale: 1,
              transition: {
                y: { duration: exitSec, ease: profile.easeOut },
                opacity: { duration: exitSec, ease: profile.easeOut },
              },
            },
    },
  };
}


