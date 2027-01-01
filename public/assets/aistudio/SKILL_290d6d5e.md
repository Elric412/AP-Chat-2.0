---
name: "transition-craft"
description: "Designs and builds premium, buttery-smooth, Apple-style UI motion: spring physics with velocity continuity, gesture-driven sheets and cards (catch, rubber-band, projection, momentum), container and shared-element morphing, goo and glass effects, plus transitions, micro-interactions, popovers, modals, toasts, tabs, toggles, accordions, lists and state swaps. Encodes perception science and Apple, Material, Emil Kowalski and Rauno Freiberg craft rules, a tested JS spring engine and browser-tested recipes. Use whenever the user asks to animate something, add a transition, make UI feel fluid, smooth, premium, polished, native, springy, Apple-like, Linear-like or Sonner-like, morph or drag something, fix janky, laggy, cheap or too-bouncy motion, build any component that opens, closes, swaps or changes state, or review motion in existing code, even if they never say \"animation\".\n"
---

# Transition Craft

Premium motion is invisible in the best way: it makes the interface feel faster, clearer and more continuous, and it never makes people wait. The finest version feels *physical*. It starts the instant you touch, follows your finger, carries your velocity, can be caught and redirected mid-flight, and settles like a real object. That is what Apple's interfaces do, and it is what "buttery" means. Amateur motion is noticeable: slow, identical everywhere, bouncy for no reason.

This skill gives you the human reasons, the numbers, a verified spring engine, and tested recipes for taps, sheets, drags, morphs, shared elements and goo.

## 0. Why agents usually get this wrong (and what to do instead)

| Typical failure | Why it feels bad | Do this |
| --- | --- | --- |
| `transition: all .3s ease` on everything | Weak curve, animates unrelated properties, one speed for every role | Name exact properties, pick the role's duration and a strong ease-out (section 3) |
| Same duration and curve for open and close | Closing is a dismissal; making people watch it is friction | Exit faster and quieter than enter (about 60%), destination state owns the timing |
| Elements pop from `scale(0)` or slide 100px | Nothing real appears from nowhere; big travel reads slow | Start from `scale(.95-.98)` plus opacity, 4-16px travel, origin at the trigger |
| Bounce and overshoot on everything | Reads childish, costs time, triggers discomfort | Overshoot only on rare delight or after a gesture with momentum |
| Animation runs on page load or on a hundred-times-a-day action | Becomes cognitive burden by the 100th time | Gate by frequency (section 1); no motion on keyboard-initiated actions |
| Animation blocks input until it ends | People think and act in parallel with the interface | Everything interruptible; use transitions (retarget), never lock input |
| `@keyframes` on toggled UI | Restarts from zero when retriggered, jumps | Transitions on state attributes; keyframes only for one-shots |
| Hover motion on touch screens | Tap triggers sticky hover | `@media (hover:hover) and (pointer:fine)` |
| No reduced-motion path | Vestibular discomfort, WCAG failure | Motion multiplier `--m` (section 3) plus loop stoppers |
| Closed popover still focusable or clickable | Invisible but interactive | `visibility:hidden` after exit via delayed transition, plus `inert` or `pointer-events:none` |
| Magic numbers invented per component | Product feels inconsistent | One token scale, reused everywhere |
| CSS ease curve on a drag release | Ignores the finger's velocity, so the object seems to forget the throw | JS spring engine with `velocity`, decide by `project()` (section 3) |
| Hard stop at an edge | Reads as a wall | `rubber()` resistance, then spring back |
| Can't grab it while it moves | Breaks "thought and gesture are parallel" | `pointerdown` calls `spring.stop()` and follows the finger |
| Press feedback waits for `click` | Feels laggy by 100ms or more | Show the press on `pointerdown`, make it cancelable |
| Container resizes with a plain ease, content just swaps | Feels like two unrelated events | One spring for width, height and radius, with content crossfade (R15) |
| Never looked at the result | Timing errors are invisible in code | Verify in a browser (section 8) |

## 1. Workflow: brief first, then build

Write this **motion brief** (six short lines, in your head or in the reply) before any code:

1. **Trigger and input**: pointer, touch, keyboard, state change, data arrival?
2. **Purpose**: spatial continuity, feedback, state change, orientation, delight, or "none, so do not animate".
3. **Frequency and novelty**: how often will one person see it? (decides the loudness)
4. **Anchor**: where does it come from and where does it go back to? (decides origin and direction)
5. **Character**: crisp-professional, calm, or playful? (decides ease family and bounce)
6. **Budget**: role from the duration table (section 3), plus distance, scale and blur from the same table.

Then: choose the engine with the table in section 3 (CSS transition, CSS spring, or JS spring), pick the closest recipe in section 5 and adapt it, or compose from the engineering patterns (section 4). Add the reduced-motion path. Verify. Deliver (section 9).

**Frequency gate** (decides how loud, or whether, to animate):

| Seen how often | Decision |
| --- | --- |
| Hundreds of times a day (command palette, list navigation, keyboard shortcuts, context menus) | No motion. Instant. |
| Tens of times a day (hover, tab switch, row select) | Tiny: opacity, colour, or a nudge of 150ms or less |
| Occasionally (menus, modals, toasts, drawers) | Standard role timing, asymmetric |
| Rarely or first time (onboarding, success, empty states) | May have delight: spring, 450-700ms, multi-part |

**If the brief says "do not animate" (high frequency, keyboard-driven, no purpose), the correct deliverable is an instant state change with a one-line reason.** That is expert behaviour, not laziness.

## 2. Human foundations: why good motion feels good

Each principle ends with the rule you apply.

1. **Responsiveness beats beauty.** Under about 100ms reads as instant. Between 100ms and 1s it reads as "the system responded". Past 1s people feel delay. Thought and gesture run in parallel, so people act before the previous animation finishes. *Rule: start on `pointerdown` for press feedback, begin moving in the first frame, never block input, UI motion mostly 100-300ms.*
2. **Continuity and object constancy.** Things move; they do not teleport. When a thing appears, people ask "where did that come from, where does it go?" Motion answers it. *Rule: origin at the trigger, enter and leave from the same side, dismissal reverses the entrance spatially, direction means something (forward goes one way, back the other).*
3. **Physics people already know.** Nothing real moves at constant speed. Things launch fast and settle (deceleration), things leaving speed up, things have mass and momentum, and resist at boundaries. *Rule: ease-out for arrivals, strong curves not built-ins, springs for gestures and playful moments, friction (rubber-banding) at limits instead of hard stops.*
4. **Attention is a budget.** Motion is the strongest pre-attentive cue; the eye jumps to it. Ten things moving means nothing is noticed. *Rule: one focal motion at a time, decide the lead and make the rest follow or stay still, scale loudness to importance.*
5. **Repetition turns delight into burden.** Novelty fades fast. A flourish that charms on day one is a tax on day ten. macOS context menus and app switcher open with no motion for this reason. *Rule: frequency gate; frequent means instant, rare means expressive.*
6. **Intent is fluid.** People change their mind mid-gesture. A page you can flip is interruptible; imagine if you had to wait. *Rule (gesture details in section 3): interruptible and redirectable at any instant; start from the current on-screen value; preserve velocity; destructive actions commit on release, lightweight ones may commit during the gesture.*
7. **Feedback must be brief and precise.** Short, accurate feedback feels lightweight and often communicates better than prominent animation. *Rule: confirmation motion is small and fast; the system says "heard you" in under 150ms.*
8. **Perceived speed is real speed.** A faster spinner makes the same load feel faster. Ease-out feels faster than ease-in at the same duration because motion is immediate. Skeletons and optimistic updates beat waiting. Tooltips after the first should open instantly. *Rule: shave duration before adding anything, show something immediately, remove delay on warm repeats.*
9. **Motion must be optional.** Large-area motion, zoom, parallax, spinning, sustained oscillation and bouncy movement can cause nausea and disorientation (vestibular disorders affect a large share of older adults). Motion must never be the only carrier of meaning. *Rule: honor `prefers-reduced-motion`, replace movement with fades, stop loops, keep state clear without animation.*
10. **Match the hand and the target.** Fitts's law: hit area drives speed. Fingers cover content. Hover does not exist on touch. *Rule: hit targets at least 24px (44px on touch), expand small controls with a pseudo-element, never depend on hover-only motion, keep dragging alive when the pointer leaves the element (pointer capture).*
11. **Robustness is part of the feel.** Interactions that survive button mashing, fast scrolling, a hidden tab and slow devices feel trustworthy. *Rule: test under abuse (section 8), pause timers while the tab is hidden or the user hovers.*
12. **Cohesion.** The motion should fit the product's voice: a trading dashboard is crisp and quiet, a kids' app can bounce. One ease family and one duration scale across the product is what reads as "designed".

## 3. The numbers and the physics

### Durations by role (ms)

| Role | In | Out | Notes |
| --- | --- | --- | --- |
| Press feedback | 80-120 | 120-160 | press in is faster than release |
| Hover / colour / focus ring | 100-160 | 100-160 | transitions, not keyframes |
| Tooltip, small popover | 125-180 | 50-100 | delay in only for the first one |
| Dropdown, select, menu, popover | 180-240 | 120-160 | origin at trigger |
| Modal, dialog | 220-300 | 150-200 | centred origin |
| Toast | 300-350 | 200-250 | stack follows same clock |
| Content swap in place | 150-250 | same | symmetric, both layers share the clock |
| Page / step slide | 250-350 | same | symmetric, small travel |
| Sheet, drawer | 350-500 | 250-350 | large distance means longer; use sheet curve |
| Celebration, success, empty state | 450-700 | 200 | rare moments only |
| Ambient loop (shimmer, pulse) | 1000-2000 | | linear, quiet, stops under reduced motion |

Scale with size and distance: bigger things and longer travel need more time to feel the same speed; small things should be quicker. Exits run about 60% of the enter. Outside ambient loops, nothing in UI chrome should exceed about 700ms.

### Easing: pick by what the element is doing

| Situation | Curve | Value |
| --- | --- | --- |
| Entering, responding, hover, press (default) | strong ease-out | `cubic-bezier(.23,1,.32,1)` |
| Element moving or morphing while staying on screen | strong ease-in-out | `cubic-bezier(.77,0,.175,1)` |
| Sheets, drawers, measured height | sheet curve | `cubic-bezier(.32,.72,0,1)` |
| Leaving the viewport entirely (large, fast) | ease-in accent | `cubic-bezier(.3,0,.8,.15)` |
| Two layers cross-fading in place | symmetric | `ease-in-out` |
| Constant motion (shimmer, progress, spinner) | linear | `linear` |
| Gesture release, morph, toggle, playful pop | spring | JS engine (gestures, morphs) or `--spring-*` tokens (state changes) |

Built-in `ease`, `ease-out` and `linear` are too weak for UI; plain `ease-in` delays the exact moment the eye is watching, so avoid it for UI except the viewport-exit curve above. Overshoot curves apply to **transform only**, never opacity (opacity clamps at 1 and the overshoot looks like a pulse).

### Springs: the model Apple uses (and why it feels alive)

A spring is described by **response** (how quickly it acts: the period of one undamped oscillation, roughly "how long it takes to get there") and **damping ratio** (1 is no bounce, lower bounces more). There is no duration, because a real spring never "finishes", and forcing a duration makes motion feel fake. Stiffness is `(2π / response)²` and damping is `4π · ratio / response`. SwiftUI's `duration` + `bounce` is the same model (`ratio = 1 − bounce`; bounce 0 smooth, .15 snappy, .3 bouncy).

| Preset | response (s) | damping | Use for |
| --- | --- | --- | --- |
| `smooth` | 0.5 | 1.0 | the default for physical motion: arrives with no bounce |
| `snappy` | 0.4 | 0.85 | small bounce: toggles, chips, a flick that lands |
| `bouncy` | 0.5 | 0.7 | playful, rare, large moves only |
| `interactive` | 0.15 | 0.86 | tracks live input (Apple's `interactiveSpring` defaults) |

Rules that separate fluid from merely springy:
1. **Most springs have damping 1.** Bounce is seasoning, not the meal. Apple's apps are nearly all critically damped.
2. **Bounce is proportional to distance travelled.** A 4% scale press cannot visibly bounce at any setting; do not fake it with extreme values. Bounce lives on big moves (sheets, morphs, pops).
3. **Reward momentum.** Tap lands smoothly; flick lands with a little bounce. Same component, spring chosen by the gesture's energy.
4. **Carry velocity.** Release starts from the finger's velocity; a retarget keeps the current velocity. Velocity continuity is the difference between "animated" and "physical".
5. **One spring per morph.** Size, position and radius share one config so they arrive together.
6. **Interruptible always.** A spring spends its last third nearly still, so people act before it ends. A touch must catch it where it is.
7. **Use the right engine** for the job:

| Need | Use |
| --- | --- |
| hover, focus, fade, colour, simple state change | CSS `transition` + ease-out |
| spring feel, no gesture, rarely interrupted | CSS `linear()` spring (below) |
| finger-driven, flick, snap points, interruption mid-flight, redirect | JS spring engine (below) |
| morph a container's size, position, radius | JS spring engine, one spring per channel, same config |
| element moves between two views | View Transitions with spring easing |
| two shapes that melt together | goo filter (section 4.14) |

### Spring engine (JS): velocity-preserving, retargetable

CSS transitions and `linear()` curves cannot carry velocity, so an interrupted CSS spring restarts from rest (a visible hitch). This engine solves the spring in closed form each frame (stable at any frame rate), keeps position and velocity on retarget, jumps to the target under reduced motion, and shares one `requestAnimationFrame` loop. Verified against a 0.1ms numerical integrator.

```js
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)");
const SPRINGS = {
  smooth:      { response: 0.5,  damping: 1 },
  snappy:      { response: 0.4,  damping: 0.85 },
  bouncy:      { response: 0.5,  damping: 0.7 },
  interactive: { response: 0.15, damping: 0.86 },
};
const live = new Set(); let raf = 0;
const frame = (now) => { raf = 0; live.forEach((s) => s._tick(now)); if (live.size) raf = requestAnimationFrame(frame); };

class Spring {   // 1-D. Units: value (px, deg, scale), time in seconds, velocity per second.
  constructor(value = 0, { response = 0.5, damping = 1, precision = 0.001, onUpdate } = {}) {
    Object.assign(this, { value, velocity: 0, target: value, response, damping, precision, onUpdate, _p0: value, _v0: 0, _t0: 0 });
  }
  get active() { return live.has(this); }
  _solve(t) {                                   // state t seconds after the last retarget
    const w = (2 * Math.PI) / this.response, z = this.damping, d0 = this._p0 - this.target, v0 = this._v0; let x, v;
    if (z < 1) { const wd = w * Math.sqrt(1 - z * z), e = Math.exp(-z * w * t), c = Math.cos(wd * t), s = Math.sin(wd * t);
      x = e * (d0 * c + ((v0 + z * w * d0) / wd) * s); v = e * (v0 * c - ((z * w * v0 + w * w * d0) / wd) * s); }
    else if (z === 1) { const e = Math.exp(-w * t), B = v0 + w * d0; x = e * (d0 + B * t); v = e * (v0 - w * B * t); }
    else { const s = w * Math.sqrt(z * z - 1), r1 = -z * w + s, r2 = -z * w - s, c1 = (v0 - r2 * d0) / (r1 - r2), c2 = d0 - c1, e1 = Math.exp(r1 * t), e2 = Math.exp(r2 * t);
      x = c1 * e1 + c2 * e2; v = c1 * r1 * e1 + c2 * r2 * e2; }
    return { p: this.target + x, v };
  }
  _now() { return live.has(this) ? this._solve(Math.max(0, (performance.now() - this._t0) / 1000)) : { p: this.value, v: this.velocity }; }
  _tick(now) {
    const { p, v } = this._solve(Math.max(0, (now - this._t0) / 1000));
    if (Math.abs(p - this.target) < this.precision && Math.abs(v) < this.precision * 10) { this.value = this.target; this.velocity = 0; live.delete(this); }
    else { this.value = p; this.velocity = v; }
    this.onUpdate?.(this.value, this.velocity);
  }
  to(target, { velocity, config } = {}) {       // retarget: keeps position AND velocity unless you pass one
    if (config) Object.assign(this, config);
    if (REDUCED.matches) return this.set(target);
    const cur = this._now(); this.value = this._p0 = cur.p; this.velocity = cur.v; this._v0 = velocity ?? cur.v;
    this.target = target; this._t0 = performance.now(); live.add(this); if (!raf) raf = requestAnimationFrame(frame); return this;
  }
  set(value) {                                  // follow the finger: jump, zero velocity
    live.delete(this); this.value = this.target = this._p0 = value; this.velocity = this._v0 = 0; this.onUpdate?.(value, 0); return this;
  }
  stop() { const cur = this._now(); live.delete(this); this.value = this.target = this._p0 = cur.p; this.velocity = this._v0 = 0; this.onUpdate?.(this.value, 0); return this; }   // catch it where it is
}

// Gesture physics
const rubber = (x, d, c = 0.55) => Math.sign(x) * (1 - 1 / ((Math.abs(x) * c) / d + 1)) * d;   // Apple's scroll-edge curve: x = distance past the edge, d = the dimension
const project = (v, rate = 0.998) => ((v / 1000) * rate) / (1 - rate);                         // px/s to px it would coast (Apple's projection; .998 normal, .99 fast)
const tracker = () => { let s = [];                                                              // velocity from the last ~100ms of pointer samples
  return { reset: () => (s = []),
    add(x, y) { const t = performance.now(); s.push({ x, y, t }); while (s.length > 2 && t - s[0].t > 100) s.shift(); },
    get() { if (s.length < 2 || performance.now() - s[s.length - 1].t > 80) return { x: 0, y: 0 };   // paused before release means zero velocity
      const a = s[0], b = s[s.length - 1], dt = (b.t - a.t) / 1000 || 1e-3; return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt }; } }; };
```

**Gesture rules (the Apple "fluid" checklist):**
- **Catch on touch.** `pointerdown` calls `spring.stop()`: the thing freezes where it is and follows the finger. Never wait for an animation to finish before accepting a touch.
- **Respond instantly, decide late.** Highlight and begin following on `pointerdown`/first move with no slop threshold; decide tap vs drag on release. Pressed states are cancelable (drag out cancels, drag back re-arms).
- **Decide by projection, not position.** Where would it coast to? `lands = value + project(velocity)`; snap to the target nearest `lands`. A short fast flick should win over a slow long drag.
- **Never a hard stop.** Past a boundary use `rubber(overshoot, dimension)` so resistance grows smoothly and the finger still moves the thing.
- **Hand velocity to the spring.** `spring.to(target, { velocity })`, in px/s from the tracker.
- **Pick the spring by intent.** Flick means `snappy`/`bouncy`; slow settle means `smooth`.
- **Overshoot needs room.** A bouncing sheet needs background beneath it (extend with `::after`) so no gap appears.
- **Destructive actions commit on release**, lightweight ones may commit during the gesture.

### CSS springs for non-gesture motion (`linear()`)

For a spring feel on a plain state change (no finger, rarely interrupted) bake the spring into `linear()` and use the settle time as the duration. Map the models with `duration = response`, `bounce = 1 − damping`.

```js
// springToLinear(duration_s, bounce, points) -> { css, ms }. Run once, paste the result into your tokens.
function springToLinear(duration = 0.5, bounce = 0.2, points = 28) {
  const w0 = (2 * Math.PI) / duration;
  const z = bounce >= 0 ? 1 - bounce : 1 / (1 + bounce); // damping ratio
  const x = (t) => {
    if (z < 1) { const wd = w0 * Math.sqrt(1 - z * z);
      return 1 - Math.exp(-z * w0 * t) * (Math.cos(wd * t) + ((z * w0) / wd) * Math.sin(wd * t)); }
    if (z === 1) return 1 - Math.exp(-w0 * t) * (1 + w0 * t);
    const s = Math.sqrt(z * z - 1), r1 = w0 * (-z + s), r2 = w0 * (-z - s);
    return 1 - (r2 * Math.exp(r1 * t) - r1 * Math.exp(r2 * t)) / (r2 - r1);
  };
  let T = duration;
  for (let t = duration; t < duration * 8; t += 0.005) if (Math.abs(x(t) - 1) > 0.004) T = t + 0.005;
  const p = Array.from({ length: points + 1 }, (_, i) => +x((i / points) * T).toFixed(3)); p[points] = 1;
  return { css: `linear(${p.join(", ")})`, ms: Math.round(T * 1000) };
}
```

### Token block (paste once; every recipe below reads it)

```css
:root {
  /* Easing */
  --ease-out: cubic-bezier(.23, 1, .32, 1);
  --ease-move: cubic-bezier(.77, 0, .175, 1);
  --ease-sheet: cubic-bezier(.32, .72, 0, 1);
  --ease-exit: cubic-bezier(.3, 0, .8, .15);
  --ease-swap: ease-in-out;
  /* Springs: fallback first, real spring where linear() exists. ms = settle time. */
  --spring-snappy: cubic-bezier(.34, 1.3, .64, 1);  --spring-snappy-ms: 415ms;  /* about 1.5% overshoot */
  --spring-bouncy: cubic-bezier(.34, 1.56, .64, 1); --spring-bouncy-ms: 710ms;  /* about 7% overshoot */
  /* Durations by role */
  --dur-press: 100ms;   --dur-release: 160ms;
  --dur-exit: 150ms;    --dur-enter: 220ms;
  --dur-large: 320ms;   --dur-sheet: 420ms;   --dur-ceremony: 500ms;
  /* Travel, pose, blur */
  --d-1: 4px; --d-2: 8px; --d-3: 12px; --d-4: 16px;
  --pop: .03;           /* surface starts at 1 - pop (small surfaces .02-.03, modals .04) */
  --blur: 2px;
  /* Motion multiplier: 1 normally, 0 under reduced motion. Multiply travel and scale deltas by it. */
  --m: 1;
}
@supports (transition-timing-function: linear(0, 1)) {
  :root {
    --spring-snappy: linear(0, .031, .106, .207, .318, .43, .536, .631, .715, .786, .844, .892, .929, .957, .978, .993, 1.003, 1.01, 1.013, 1.015, 1.015, 1.014, 1.013, 1.011, 1.01, 1.008, 1.007, 1.005, 1);
    --spring-bouncy: linear(0, .044, .152, .293, .445, .591, .721, .83, .916, .98, 1.024, 1.051, 1.064, 1.068, 1.065, 1.057, 1.048, 1.038, 1.028, 1.019, 1.011, 1.006, 1.001, .998, .997, .996, .995, .996, 1);
  }
}
@media (prefers-reduced-motion: reduce) {
  :root { --m: 0; }                         /* travel and scale collapse; opacity and colour still fade */
  .t-loop, .t-loop::before { animation: none !important; }   /* ambient loops stop */
}
```

Use `--m` like this: `transform: translateY(calc(var(--d-3) * var(--m))) scale(calc(1 - var(--pop) * var(--m)))`. Under reduced motion the pose equals the rest pose, so only the opacity fade remains: the vestibular trigger is gone and the feedback survives. Elements that must still *move* to be functional (toggle thumb, tab pill, sheet) get an instant or very short transition in a local reduced-motion rule.


## 4. Engineering patterns that make motion robust

**4.1 Pose model.** Every animated thing has a *rest pose* and a *shown pose*, switched by a state attribute (`data-state`, `aria-checked`, `aria-expanded`), never by animating from JS frames. CSS then interpolates between poses and any change retargets from wherever it currently is. **The destination state owns the timing**: a transition uses the `transition` declared on the state you are moving *into*, so put the exit timing on the base rule and the enter timing on the active rule. One toggle gives you free enter/exit asymmetry.

**4.2 Hide properly after exit, without timers.** A closed popover must not be clickable or focusable, but it must stay visible while it fades out. Delay `visibility` by the exit duration on the closed rule and set it to `0s` on the open rule. No `is-closing` class and no cleanup timeout needed. Use `inert` for large regions.

**4.3 Transitions vs keyframes.** Anything that can be retriggered while moving (menus, toasts, tabs, toggles, lists) uses **transitions**: they retarget smoothly, keyframes restart from zero and jump. Use `@keyframes` for one-shots that must replay from a clean start (shake, success pop, stroke draw, ambient loops). Replay with remove, reflow, add.

**4.4 Entering without keyframes.** Insert the element in its start pose, force a reflow, then set the shown state in the same task (no `requestAnimationFrame` hop: it can be skipped when frames are throttled). `@starting-style` does the same natively in modern browsers; keep the reflow version when you must support older ones.

**4.5 Layers, not containers.** The wrapper owns position, size, clipping and hit area; the child owns motion. For in-place swaps, stack old and new in one grid cell (`grid-area: 1 / 1`) so the box never resizes and both layers share one duration and curve. Cross-fade with 2px blur so two objects read as one. Put scale and rotate on an HTML wrapper, not the `<svg>` (Chromium rasterises transformed inline SVG at 1x and softens it).

**4.6 Measure, never guess.** `height: auto` does not tween and `max-height` guesses clip or crawl. Use `grid-template-rows: 0fr to 1fr` for disclosure (padding on the inner element, never the grid track). For lateral content swaps measure the incoming content with `offsetHeight` or a `ResizeObserver` and tween between two known numbers. Measure SVG strokes with `getTotalLength()`, tab pills with `offsetLeft/offsetWidth`. `interpolate-size: allow-keywords` can tween to `auto` but was Chromium-only when checked: use it only as an `@supports` enhancement.

**4.7 Pointer work.** Use Pointer Events. On `pointerdown` call `setPointerCapture` so the drag survives leaving the element. Ignore non-primary pointers. Track hover on a flat outer wrapper, never on the element that transforms (its edges slip out from under the cursor and the hover flickers). Fill dead gaps between stacked items with a `::after` so hover persists. Expand small hit areas with a negative-inset pseudo-element. Use `touch-action: none` on drag handles. Full gesture rules (catch, rubber-band, project, hand over velocity) are in section 3.

**4.8 Choreography.** Lead then follow: the primary element moves first, secondary 40-80ms later (`transition-delay: calc(var(--i) * 40ms)`), total stagger under about 300ms, exits never stagger, nothing blocks interaction. Delay is only for filtering accidental triggers (first tooltip) or sequencing (draw after fill), never to pad. If it feels late, cut duration before adding delay. **Never delay a close or a hover-out.**

**4.9 Asymmetry.** Slow where the person is deciding, fast where the system is responding. Hold-to-confirm is the clearest example:

```css
.t-hold::after { clip-path: inset(0 100% 0 0); transition: clip-path 200ms var(--ease-out); }
.t-hold:active::after { clip-path: inset(0); transition: clip-path 2s linear; }   /* press: slow; release: snaps back fast */
```

**4.10 Shared element and route changes.** Prefer the View Transitions API over layout libraries for page and shared-element moves; give each participant a unique `view-transition-name`, clear it afterwards, and add the reduced-motion reset. Degrades to an instant swap.

```js
if (!document.startViewTransition) update();
else { a.style.viewTransitionName = "card"; document.startViewTransition(() => { a.style.viewTransitionName = ""; b.style.viewTransitionName = "card"; update(); }); }
```
```css
::view-transition-group(card) { animation-duration: var(--dur-large); animation-timing-function: var(--ease-move); }
@media (prefers-reduced-motion: reduce) { ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none; } }
```

**4.11 Performance.** Animate `transform`, `opacity`, small `filter`, `clip-path`. Size/radius/grid-row tweens are fine when small and rare, not across long lists. Blur stays at 2-3px for UI (8px for one-off moments, never above 20px; Safari pays most). `will-change` only on the exact properties and elements that animate. Update `transform` on the element itself during drags, not a CSS variable on a parent (forces child restyle). CSS runs off the main thread, so predetermined motion belongs in CSS even when the page is busy.

**4.12 Robustness details people never notice.** No animation on first paint (transitions already do not fire on load; keyframes need a guard). Pause auto-dismiss timers while the tab is hidden or the item is hovered. Horizontal slides flip under RTL (`:dir(rtl)`). `hover` motion only behind `(hover:hover) and (pointer:fine)`, keep an equivalent `:focus-visible` state. Ambient loops get class `t-loop` so the reduced-motion rule stops them. Animate state changes that real data can trigger rapidly (counters, lists) as transitions.

**4.13 Ambient shimmer (loop).** Duplicate the text into `data-text`, paint a transparent-highlight-transparent gradient on `::before` clipped to glyphs, animate `background-position` linear:

```css
.t-shimmer{position:relative;display:inline-block;color:#888}
.t-shimmer::before{content:attr(data-text);position:absolute;inset:0;color:transparent;-webkit-text-fill-color:transparent;
  background:linear-gradient(90deg,transparent 40%,#111 50%,transparent 60%) 100% 0/400% 100% no-repeat;
  -webkit-background-clip:text;background-clip:text;animation:t-shimmer 2s linear infinite}
@keyframes t-shimmer{to{background-position:0 0}}
```
(add `t-loop` to the element so reduced motion stops it).

**4.14 Morphing toolbox.** Pick by what is changing:
- **A container changes size or shape** (island, expanding card, search becomes panel): spring width, height and radius together with one config (`R15`). Stack the content states in the box; the outgoing layer leaves fast (scale .9, blur, about 150ms), the incoming layer arrives about 90ms later so it appears *after* the shape has started moving. Radius target is `min(height / 2, R)` so a pill becomes a card instead of a lump.
- **An element moves between two views** (card to detail): View Transitions with spring easing (`R16`). Name the source, then the destination, clear names afterwards, fall back to an instant swap. Use FLIP only without View Transitions, and never scale an element whose children or corners would distort: animate size, or counter-scale the children.
- **Shapes melt together** (floating action cluster, merging pills): a goo filter blurs a layer of flat blobs and thresholds the alpha, so nearby blobs fuse and stretch apart (`R17`). Only flat shapes go through the filter; icons and labels live in an unfiltered sibling driven by identical transforms.
- **Corners**: continuous (squircle) corners read as Apple. `corner-shape: squircle` is progressive (Chromium first), so keep `border-radius` as the base and let unsupported browsers ignore the rest. Inner radius equals outer radius minus padding. Animate radius with the shape.
- **Glass** (a material for floating controls above content, not for content itself): translucent fill, blur plus saturation, a 1px light edge, a soft shadow. It reacts to touch (press scales and brightens) and neighbours morph rather than pop. Provide a solid fallback for users who reduce transparency.

```css
.t-glass { background: rgb(255 255 255 / .14); -webkit-backdrop-filter: blur(20px) saturate(1.8); backdrop-filter: blur(20px) saturate(1.8);
  border: 1px solid rgb(255 255 255 / .28); box-shadow: inset 0 1px 0 rgb(255 255 255 / .4), 0 8px 32px rgb(0 0 0 / .18); corner-shape: squircle; }
@media (prefers-reduced-transparency: reduce) { .t-glass { background: rgb(30 30 34 / .92); -webkit-backdrop-filter: none; backdrop-filter: none; } }
```

---

## 5. Recipes (complete, copy, then adapt)

**Recipe index** (find the closest, then adapt):

| You need | Recipe |
| --- | --- |
| button that responds instantly and cancels on drag-out | R1 |
| menu, popover, dropdown | R2 |
| modal dialog | R3 |
| toasts, notification stack | R4 |
| tooltip | R5 |
| segmented control or tabs with sliding pill | R6 |
| accordion, disclosure | R7 |
| switch with stretching thumb | R8 |
| state swap ("Copy" to "Copied", Save to Saving to Saved) | R9 |
| list rows entering and leaving | R10 |
| multi-step flow with measured height | R11 |
| bottom sheet or drawer (drag, flick, rubber-band) | R12 |
| skeleton to content | R13 |
| draggable thing that snaps to corners (PiP, floating button) | R14 |
| container that morphs size and shape (island, expanding card) | R15 |
| card to detail, element moving between views | R16 |
| floating action cluster, liquid merging shapes | R17 |
| counters, prices, timers that change | R18 |

Each recipe reads the token block from section 3 and the toolkit below. R12 and R14-R15 also need the spring engine from section 3. Every recipe was run in headless Chromium: states, interruption, hidden-after-exit, gestures, and reduced motion. Visual styling (colour, border, shadow, spacing) is yours; the motion rules are the point.

### Toolkit

```js
const ms = (name, fb) => { const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name)); return Number.isFinite(v) ? v : fb; };
const reflow = (el) => void el.offsetWidth;
const swapTo = (root, key) => { root.dataset.state = key; root.querySelectorAll(".t-swap > [data-for]").forEach((n) => n.classList.toggle("is-on", n.dataset.for === key)); };   // N-state swap
const snap = (el, fn) => { const p = el.style.transition; el.style.transition = "none"; fn(); reflow(el); el.style.transition = p; };
```

### R1 · Tap button (instant, cancelable, alive on release)

```html
<button class="t-tap" id="r1-btn">Calculate</button>
```
```css
/* Destination owns timing: base = release (a spring), [data-pressed] = press (fast). */
.t-tap { transition: scale var(--spring-snappy-ms) var(--spring-snappy), background-color var(--dur-release) var(--ease-out); }
.t-tap[data-pressed] { scale: calc(1 - .04 * var(--m)); background-color: var(--pressed, #e4e4e7);
  transition: scale 90ms var(--ease-out), background-color 60ms var(--ease-out); }
@media (hover: hover) and (pointer: fine) { .t-tap:hover:not([data-pressed]) { background-color: var(--hover, #f4f4f5); } }
/* Controls under 24px: .t-tap { position: relative } .t-tap::after { content: ""; position: absolute; inset: -6px; } */
```
```js
(() => {
  const b = document.getElementById("r1-btn"), on = () => b.setAttribute("data-pressed", ""), off = () => b.removeAttribute("data-pressed");
  b.addEventListener("pointerdown", (e) => { if (e.pointerType === "mouse" && e.button !== 0) return; try { b.releasePointerCapture(e.pointerId); } catch {} on(); });   // react on touch-down, not on click
  b.addEventListener("pointerenter", (e) => { if (e.buttons & 1) on(); });                // dragging back in re-arms it
  b.addEventListener("pointerleave", off); b.addEventListener("pointerup", off); b.addEventListener("pointercancel", off);   // dragging out cancels
  b.addEventListener("keydown", (e) => { if (e.key === " " || e.key === "Enter") on(); }); b.addEventListener("keyup", off); b.addEventListener("blur", off);
})();
```
The press shows on the first frame of touch-down, not after the tap resolves. The click only fires if the pointer is released inside, so the visual state and the action always agree.

### R2 · Popover, menu, dropdown (origin at the trigger)

```html
<button id="r2-btn" aria-expanded="false" aria-controls="r2-pop">Options</button>
<div class="t-pop" id="r2-pop" role="menu" data-state="closed"><button role="menuitem">Rename</button><button role="menuitem">Delete</button></div>
```
```css
.t-pop {
  transform-origin: var(--ox, 50%) var(--oy, 0%);
  transform: scale(calc(1 - var(--pop) * var(--m)));
  opacity: 0; visibility: hidden; pointer-events: none;
  transition: transform var(--dur-exit) var(--ease-out), opacity var(--dur-exit) var(--ease-out), visibility 0s linear var(--dur-exit);
}
.t-pop[data-state="open"] {
  transform: scale(1); opacity: 1; visibility: visible; pointer-events: auto;
  transition: transform var(--dur-enter) var(--ease-out), opacity var(--dur-enter) var(--ease-out), visibility 0s;
}
```
```js
(() => {
  const btn = document.getElementById("r2-btn"), pop = document.getElementById("r2-pop");
  const origin = () => { const t = btn.getBoundingClientRect(), p = pop.getBoundingClientRect();   // measure before changing state
    pop.style.setProperty("--ox", t.left + t.width / 2 - p.left + "px"); pop.style.setProperty("--oy", t.top + t.height / 2 - p.top + "px"); };
  const set = (open) => { if (open) origin(); pop.dataset.state = open ? "open" : "closed"; btn.setAttribute("aria-expanded", open); };
  btn.addEventListener("click", (e) => { e.stopPropagation(); set(pop.dataset.state !== "open"); });
  document.addEventListener("click", (e) => { if (!pop.contains(e.target)) set(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") set(false); });
})();
```
Opening a menu with the keyboard hundreds of times a day? Make `--dur-enter` and `--dur-exit` `0ms` for that menu (see the gate).

### R3 · Modal dialog (native `<dialog>`, centred)

```html
<button id="r3-open">Open dialog</button>
<dialog class="t-dialog" id="r3-dlg" data-state="closed"><h2>Title</h2><p>Body</p><button id="r3-close">Done</button></dialog>
```
```css
.t-dialog { opacity: 0; transform: scale(calc(1 - .04 * var(--m)));
  transition: transform var(--dur-exit) var(--ease-out), opacity var(--dur-exit) var(--ease-out); }
.t-dialog[data-state="open"] { opacity: 1; transform: scale(1);
  transition: transform var(--dur-enter) var(--ease-out), opacity var(--dur-enter) var(--ease-out); }
.t-dialog::backdrop { background: rgb(0 0 0 / .4); opacity: 0; transition: opacity var(--dur-exit) var(--ease-out); }
.t-dialog[data-state="open"]::backdrop { opacity: 1; transition-duration: var(--dur-enter); }
```
```js
(() => {
  const dlg = document.getElementById("r3-dlg"); let timer;
  const open = () => { clearTimeout(timer); if (!dlg.open) dlg.showModal(); reflow(dlg); dlg.dataset.state = "open"; };
  const close = () => { dlg.dataset.state = "closed"; clearTimeout(timer); timer = setTimeout(() => dlg.close(), ms("--dur-exit", 150) + 30); };
  document.getElementById("r3-open").addEventListener("click", open);
  document.getElementById("r3-close").addEventListener("click", close);
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(); });         // Escape
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });        // backdrop
})();
```
Native `<dialog>` gives focus trap, top layer, Escape and inert background for free; the dialog stays `open` until the exit finishes. Reopening during the exit cancels the pending close.

### R4 · Toast with stacking (newest in front, older recede, hover fans out)

```html
<div class="t-toasts" id="r4-toasts" aria-live="polite"></div><button id="r4-add">Add toast</button>
```
```css
.t-toasts { position: fixed; right: 16px; bottom: 16px; width: 320px; height: 0; z-index: 1000; }   /* fixed layers need their own z-index */
.t-toast {
  position: absolute; right: 0; bottom: 0; width: 100%; box-sizing: border-box; min-height: 48px; padding: 12px 14px;
  --depth: 0; transform-origin: 50% 100%;
  transform: translateY(calc(var(--depth) * -12px)) scale(calc(1 - var(--depth) * .05));
  opacity: calc(1 - var(--depth) * .2); z-index: calc(10 - var(--depth));
  transition: transform var(--dur-large) var(--ease-out), opacity var(--dur-large) var(--ease-out), filter var(--dur-large) var(--ease-out);
}
.t-toast::after { content: ""; position: absolute; left: 0; right: 0; top: 100%; height: 12px; }   /* gap filler keeps hover alive */
.t-toast[data-mounted="false"] { transform: translateY(calc(var(--d-4) * var(--m))) scale(calc(1 - var(--pop) * var(--m))); opacity: 0; filter: blur(var(--blur)); transition: none; }
.t-toast[data-leaving="true"] { opacity: 0; filter: blur(var(--blur)); pointer-events: none; transition-duration: var(--dur-exit); }
@media (hover: hover) and (pointer: fine) {
  .t-toasts:hover .t-toast:not([data-leaving="true"]) { transform: translateY(calc(var(--depth) * (-100% - 8px))) scale(1); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) { .t-toast { transition: opacity var(--dur-exit) linear; } }
```
```js
(() => {
  const stack = document.getElementById("r4-toasts"); let items = [];
  const layout = () => items.forEach((el, i) => el.style.setProperty("--depth", i));
  const dismiss = (el) => { if (el.dataset.leaving) return; el.dataset.leaving = "true"; items = items.filter((x) => x !== el); layout();
    setTimeout(() => el.remove(), ms("--dur-exit", 150) + 60); };
  window.toast = (text, ttl = 4000) => {
    const el = document.createElement("div"); el.className = "t-toast"; el.dataset.mounted = "false"; el.setAttribute("role", "status"); el.textContent = text; el._ttl = ttl;
    stack.append(el); items.unshift(el); layout(); reflow(el); el.dataset.mounted = "true";
    items.slice(3).forEach(dismiss); return el;                       // the fourth leaves
  };
  setInterval(() => { if (document.hidden || stack.matches(":hover")) return;   // pause while hidden or hovered
    items.slice().forEach((el) => { el._ttl -= 250; if (el._ttl <= 0) dismiss(el); }); }, 250);
  document.getElementById("r4-add").addEventListener("click", () => window.toast("Saved " + new Date().toLocaleTimeString()));
})();
```
Transitions, not keyframes: toasts arrive faster than one animation can finish, and each older toast retargets mid-flight instead of jumping. Give all toasts the same min-height so the stack aligns.

### R5 · Tooltip (delay once, then instant while warm)

```html
<div class="t-tt-group" id="r5-group">
  <span class="t-tt-wrap"><button aria-describedby="r5-a">A</button><span class="t-tt" id="r5-a" role="tooltip">Alpha</span></span>
  <span class="t-tt-wrap"><button aria-describedby="r5-b">B</button><span class="t-tt" id="r5-b" role="tooltip">Beta</span></span>
</div>
```
```css
.t-tt-wrap { position: relative; display: inline-block; }
.t-tt { position: absolute; bottom: calc(100% + 8px); left: 50%; white-space: nowrap; pointer-events: none;
  transform: translate(-50%, 0) scale(calc(1 - .02 * var(--m))); transform-origin: 50% 100%; opacity: 0;
  transition: opacity 80ms var(--ease-out), transform 80ms var(--ease-out); }                      /* leave: short, no delay */
.t-tt-wrap:focus-within .t-tt { opacity: 1; transform: translate(-50%, 0) scale(1); transition: opacity var(--dur-exit) var(--ease-out), transform var(--dur-exit) var(--ease-out); }
@media (hover: hover) and (pointer: fine) {
  .t-tt-wrap:hover .t-tt { opacity: 1; transform: translate(-50%, 0) scale(1);
    transition: opacity var(--dur-exit) var(--ease-out) 250ms, transform var(--dur-exit) var(--ease-out) 250ms; }  /* delay only on the way in */
  .t-tt-group[data-warm] .t-tt-wrap:hover .t-tt { transition-duration: 0s; transition-delay: 0s; }              /* next tooltips open instantly */
}
```
```js
(() => {
  const group = document.getElementById("r5-group"); let openT, coolT;
  group.querySelectorAll(".t-tt-wrap").forEach((w) => {
    w.addEventListener("pointerenter", () => { clearTimeout(coolT); openT = setTimeout(() => (group.dataset.warm = ""), 250); });
    w.addEventListener("pointerleave", () => { clearTimeout(openT); coolT = setTimeout(() => delete group.dataset.warm, 300); });
  });
})();
```

### R6 · Tabs with a sliding indicator

```html
<div class="t-tabs" role="tablist" id="r6-tabs"><span class="t-pill" aria-hidden="true"></span>
  <button class="t-tab" role="tab" aria-selected="true">Plan</button><button class="t-tab" role="tab" aria-selected="false">Debug</button><button class="t-tab" role="tab" aria-selected="false">Ask</button></div>
```
```css
.t-tabs { position: relative; display: inline-flex; gap: 2px; padding: 3px; border-radius: 999px; background: var(--bar, #f1f1f2); }
.t-tab { position: relative; z-index: 1; border: 0; background: none; padding: 6px 14px; border-radius: 999px; cursor: pointer; color: var(--muted, #666);
  transition: color var(--dur-enter) var(--ease-out); }
.t-tab[aria-selected="true"] { color: var(--fg, #111); }
.t-pill { position: absolute; z-index: 0; top: 3px; bottom: 3px; left: 0; width: 0; border-radius: 999px; background: var(--pill, #fff); box-shadow: 0 1px 2px rgb(0 0 0 / .12);
  transition: transform var(--dur-enter) var(--ease-out), width var(--dur-enter) var(--ease-out); }   /* ease-out: it answers a click, so it must start instantly */
@media (prefers-reduced-motion: reduce) { .t-pill { transition-duration: .01ms; } }
```
```js
(() => {
  const bar = document.getElementById("r6-tabs"), pill = bar.querySelector(".t-pill"), tabs = [...bar.querySelectorAll(".t-tab")];
  const place = (tab) => { pill.style.transform = `translateX(${tab.offsetLeft}px)`; pill.style.width = tab.offsetWidth + "px"; };
  const active = () => tabs.find((t) => t.getAttribute("aria-selected") === "true") || tabs[0];
  tabs.forEach((tab) => tab.addEventListener("click", () => { tabs.forEach((t) => t.setAttribute("aria-selected", String(t === tab))); place(tab); }));
  const settle = () => snap(pill, () => place(active()));           // first paint and resize: no animation
  settle(); new ResizeObserver(settle).observe(bar); document.fonts?.ready.then(settle);
})();
```
For a signature tab bar, clip a duplicate "active" label row to the pill (`clip-path` or an `overflow: hidden` window) and let the labels travel behind it at full opacity; fading labels turns the swap to mush.

### R7 · Accordion / disclosure (no height measuring)

```html
<div class="t-acc" id="r7-acc" data-open="false">
  <button class="t-acc-head" aria-expanded="false" aria-controls="r7-panel">Details
    <svg class="t-chev" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5L8 10.5L12 6.5"/></svg></button>
  <div class="t-acc-panel" id="r7-panel"><div class="t-acc-inner"><p>Hidden content of any height.</p></div></div>
</div>
```
```css
.t-acc-panel { display: grid; grid-template-rows: 0fr; transition: grid-template-rows var(--dur-exit) var(--ease-out); }
.t-acc[data-open="true"] .t-acc-panel { grid-template-rows: 1fr; transition-duration: var(--dur-enter); }
.t-acc-inner { overflow: hidden; min-height: 0; padding: 0; opacity: 0; filter: blur(var(--blur)); visibility: hidden;      /* padding goes on children, not the track */
  transition: opacity var(--dur-exit) var(--ease-out), filter var(--dur-exit) var(--ease-out), visibility 0s linear var(--dur-exit); }
.t-acc[data-open="true"] .t-acc-inner { opacity: 1; filter: blur(0); visibility: visible;
  transition: opacity var(--dur-enter) var(--ease-out), filter var(--dur-enter) var(--ease-out), visibility 0s; }
.t-chev { transition: rotate var(--dur-enter) var(--ease-out); }
.t-acc[data-open="true"] .t-chev { rotate: 180deg; }
@media (prefers-reduced-motion: reduce) { .t-acc-panel, .t-chev { transition-duration: .01ms; } }
```
```js
document.querySelector("#r7-acc .t-acc-head").addEventListener("click", (e) => {
  const acc = e.currentTarget.parentElement, open = acc.dataset.open !== "true";
  acc.dataset.open = String(open); e.currentTarget.setAttribute("aria-expanded", String(open));
});
```

### R8 · Switch (spring thumb that stretches under the finger)

```html
<button class="t-switch" id="r8-sw" role="switch" aria-checked="false"><span class="t-thumb"></span></button>
```
```css
.t-switch { --w: 44px; --h: 26px; --pad: 3px; --grow: 5px; position: relative; width: var(--w); height: var(--h); border: 0; border-radius: 999px; background: #d4d4d8; cursor: pointer;
  transition: background-color var(--dur-enter) var(--ease-out); }
.t-switch[aria-checked="true"] { background: #22c55e; }
.t-thumb { position: absolute; top: var(--pad); left: var(--pad); width: calc(var(--h) - var(--pad) * 2); height: calc(var(--h) - var(--pad) * 2);
  border-radius: 999px; background: #fff; box-shadow: 0 1px 3px rgb(0 0 0 / .3); translate: 0 0;
  transition: translate var(--spring-snappy-ms) var(--spring-snappy), width var(--dur-release) var(--ease-out); }
.t-switch:active .t-thumb { width: calc(var(--h) - var(--pad) * 2 + var(--grow)); transition-duration: var(--spring-snappy-ms), var(--dur-press); }   /* stretches under the finger */
.t-switch[aria-checked="true"] .t-thumb { translate: calc(var(--w) - var(--h)) 0; }
.t-switch[aria-checked="true"]:active .t-thumb { translate: calc(var(--w) - var(--h) - var(--grow)) 0; }                                           /* stays right-anchored while stretched */
@media (prefers-reduced-motion: reduce) { .t-thumb { transition-duration: .01ms; } }
```
```js
const sw = document.getElementById("r8-sw"); sw.addEventListener("click", () => sw.setAttribute("aria-checked", String(sw.getAttribute("aria-checked") !== "true")));
```
Transitions never fire on page load, so no "initialised" hack is needed (that is only for keyframe versions).

### R9 · State swap with stroke-draw ("Copy" becomes "Copied")

```html
<button class="t-copy t-press" id="r9-btn" data-state="idle">
  <span class="t-swap t-icon" aria-hidden="true">
    <span data-for="idle" class="is-on"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg></span>
    <span data-for="done"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path class="t-draw" d="M5 12.5l4.5 4.5L19 7"/></svg></span>
  </span>
  <span class="t-swap t-label" style="--swap-pose: translateY(calc(var(--d-1) * var(--m)))"><span data-for="idle" class="is-on">Copy</span><span data-for="done">Copied</span></span>
</button>
```
```css
.t-swap { --swap-pose: scale(calc(1 - .75 * var(--m))); display: inline-grid; }
.t-swap > * { grid-area: 1 / 1; place-self: center; display: block;
  transition: opacity var(--dur-enter) var(--ease-swap), transform var(--dur-enter) var(--ease-swap), filter var(--dur-enter) var(--ease-swap); }
.t-swap > :not(.is-on) { opacity: 0; filter: blur(var(--blur)); transform: var(--swap-pose); }          /* any number of states */
.t-draw { stroke-dasharray: var(--len, 30); stroke-dashoffset: var(--len, 30); transition: stroke-dashoffset var(--dur-enter) var(--ease-out) 60ms; }   /* draw starts after the fill */
.t-swap > .is-on .t-draw { stroke-dashoffset: 0; }
```
```js
(() => {
  const b = document.getElementById("r9-btn"); let t;
  b.style.setProperty("--len", Math.ceil(b.querySelector(".t-draw").getTotalLength()) + 1);   // measured, not guessed
  b.addEventListener("click", () => { swapTo(b, "done"); clearTimeout(t); t = setTimeout(() => swapTo(b, "idle"), 1800); });
})();
```
Layers sit in one grid cell, so the button never changes width, and `swapTo(root, key)` works for any number of states (idle, busy, done): give each state a `data-for` child. Put `aria-live="polite"` on the button if the change matters to screen readers.

### R10 · List item enter and exit (neighbours glide, no jump)

```html
<ul id="r10-list"></ul><button id="r10-add">Add row</button>
```
```css
.t-row { display: grid; grid-template-rows: 1fr; opacity: 1;
  transition: grid-template-rows var(--dur-enter) var(--ease-out), opacity var(--dur-enter) var(--ease-out) 40ms; }
.t-row-in { overflow: hidden; min-height: 0; }
.t-row[data-state="enter"] { grid-template-rows: 0fr; opacity: 0; transition: none; }
.t-row[data-state="exit"] { grid-template-rows: 0fr; opacity: 0; pointer-events: none;
  transition: grid-template-rows var(--dur-enter) var(--ease-out), opacity var(--dur-exit) var(--ease-out); }  /* fade faster than it collapses */
```
```js
(() => {
  const list = document.getElementById("r10-list"); let n = 0;
  const remove = (li) => { li.dataset.state = "exit"; setTimeout(() => li.remove(), ms("--dur-enter", 220) + 40); };
  window.addRow = (text) => { const li = document.createElement("li"); li.className = "t-row"; li.dataset.state = "enter";
    const inner = document.createElement("div"); inner.className = "t-row-in"; inner.textContent = text; li.append(inner); list.append(li);
    li.addEventListener("click", () => remove(li)); reflow(li); li.dataset.state = "open"; return li; };
  document.getElementById("r10-add").addEventListener("click", () => window.addRow("Row " + ++n));
})();
```

### R11 · Steps in one frame (direction-aware, measured height)

```html
<div class="t-steps" id="r11">
  <section class="t-step"><p>Step one</p></section>
  <section class="t-step"><p>Step two with more content</p><p>and another line</p></section>
  <section class="t-step"><p>Done</p></section>
</div>
```
```css
.t-steps { position: relative; overflow: hidden; transition: height var(--dur-large) var(--ease-sheet); }
.t-step { position: absolute; top: 0; left: 0; width: 100%; opacity: 0; visibility: hidden;
  transition: opacity var(--dur-enter) var(--ease-out), translate var(--dur-large) var(--ease-out), visibility 0s linear var(--dur-enter); }
.t-step[data-pos="before"] { translate: calc(var(--d-3) * var(--m) * -1) 0; }       /* steps keep a pose; none ever jumps */
.t-step[data-pos="after"]  { translate: calc(var(--d-3) * var(--m)) 0; }
.t-step[data-pos="active"] { opacity: 1; visibility: visible; translate: 0 0; transition: opacity var(--dur-enter) var(--ease-out) 40ms, translate var(--dur-large) var(--ease-out), visibility 0s; }
.t-steps:dir(rtl) .t-step[data-pos="before"] { translate: calc(var(--d-3) * var(--m)) 0; }
.t-steps:dir(rtl) .t-step[data-pos="after"]  { translate: calc(var(--d-3) * var(--m) * -1) 0; }
@media (prefers-reduced-motion: reduce) { .t-steps { transition-duration: .01ms; } }
```
```js
(() => {
  const frame = document.getElementById("r11"), steps = [...frame.querySelectorAll(".t-step")];
  const ro = new ResizeObserver(([e]) => { frame.style.height = Math.round(e.borderBoxSize?.[0]?.blockSize ?? e.contentRect.height) + "px"; });
  window.goStep = (i, animate = true) => {
    steps.forEach((s, j) => { s.dataset.pos = j < i ? "before" : j > i ? "after" : "active"; s.inert = j !== i; });
    ro.disconnect(); if (!animate) snap(frame, () => (frame.style.height = steps[i].offsetHeight + "px")); ro.observe(steps[i]);
  };
  window.goStep(0, false);
})();
```
Direction comes from where each step sits relative to the active one, so forward and back reverse automatically and jumping from step 4 to 2 still reads as "back". The outgoing step is out of the measurement because every step is absolutely positioned.

### R12 · Sheet / drawer (catch, drag, rubber-band, project, spring)

```html
<button id="r12-open">Open sheet</button>
<div class="t-sheet" id="r12-sheet"><div class="t-handle" id="r12-handle"></div><p>Sheet content</p><button id="r12-close">Close</button></div>
```
```css
.t-sheet { position: fixed; left: 0; right: 0; bottom: 0; z-index: 100; min-height: 260px; background: var(--sheet, #fff); border-radius: 20px 20px 0 0; box-shadow: 0 -8px 40px rgb(0 0 0 / .15);
  transform: translate3d(0, 100%, 0); visibility: hidden; will-change: transform; }
.t-sheet::after { content: ""; position: absolute; left: 0; right: 0; top: 100%; height: 100vh; background: inherit; }   /* hides the gap if a bounce overshoots upward */
.t-handle { height: 28px; touch-action: none; cursor: grab; }
```
```js
(() => {
  const sheet = document.getElementById("r12-sheet"), handle = document.getElementById("r12-handle"), closedY = () => sheet.offsetHeight;
  const y = new Spring(0, { ...SPRINGS.smooth, precision: 0.05, onUpdate: (v) => { sheet.style.transform = `translate3d(0, ${v}px, 0)`; sheet.style.visibility = v >= closedY() - 0.5 ? "hidden" : "visible"; } });
  y.set(closedY());
  let startY = 0, grab = 0, drag = false; const vt = tracker();
  handle.addEventListener("pointerdown", (e) => { if (!e.isPrimary) return; drag = true; handle.setPointerCapture(e.pointerId);
    y.stop(); startY = e.clientY; grab = y.value; vt.reset(); vt.add(e.clientX, e.clientY); });                      // catch it where it is
  handle.addEventListener("pointermove", (e) => { if (!drag) return; vt.add(e.clientX, e.clientY);
    const raw = grab + (e.clientY - startY); y.set(raw < 0 ? rubber(raw, innerHeight) : raw); });                    // friction above the open position
  const release = () => { if (!drag) return; drag = false; const v = vt.get().y, flick = Math.abs(v) > 500;
    const lands = y.value + project(v);                                                                              // where it would coast to
    y.to(lands > closedY() * 0.5 ? closedY() : 0, { velocity: v, config: flick ? SPRINGS.snappy : SPRINGS.smooth }); };   // bounce only on a flick
  handle.addEventListener("pointerup", release); handle.addEventListener("pointercancel", release);
  const setOpen = (open) => y.to(open ? 0 : closedY(), { config: SPRINGS.smooth });
  document.getElementById("r12-open").addEventListener("click", () => setOpen(true));
  document.getElementById("r12-close").addEventListener("click", () => setOpen(false));
  addEventListener("keydown", (e) => { if (e.key === "Escape") setOpen(false); });
})();
```
Every Apple detail is here: it stops under your finger, resists at the top, decides by where it would land rather than where it is, inherits your velocity, and only bounces if you threw it.

### R13 · Content arrival (skeleton to content)

```html
<div class="t-reveal" id="r13" data-state="loading">
  <div class="t-skel"><div class="t-bar t-loop"></div><div class="t-bar t-loop"></div></div>
  <div class="t-real"><h3>Loaded</h3><p>Real content, same slot.</p></div>
</div>
```
```css
.t-reveal { display: grid; }
.t-reveal > * { grid-area: 1 / 1; transition: opacity var(--dur-large) var(--ease-swap), filter var(--dur-large) var(--ease-swap); }
.t-reveal[data-state="loading"] > .t-real, .t-reveal:not([data-state="loading"]) > .t-skel { opacity: 0; filter: blur(var(--blur)); pointer-events: none; }
.t-bar { height: 12px; margin: 8px 0; border-radius: 6px; background: #e4e4e7; animation: t-pulse 1.4s ease-in-out infinite; }   /* pulse on children: the layer's opacity stays free */
@keyframes t-pulse { 50% { opacity: .5; } }
```
```js
window.reveal = () => (document.getElementById("r13").dataset.state = "ready");
```
Show the skeleton immediately (no spinner delay), keep it in the exact slot of the content so nothing shifts, and cross-fade with blur rather than swapping.


### R14 · Snap-to-corner (picture-in-picture)

```html
<div class="t-pip-area" id="r14-area"><div class="t-pip" id="r14-pip">PiP</div></div>
```
```css
.t-pip-area { position: relative; width: 360px; height: 240px; background: #f4f4f5; border-radius: 16px; overflow: hidden; }
.t-pip { position: absolute; left: 0; top: 0; width: 96px; height: 128px; border-radius: 14px; background: #18181b; color: #fff; display: grid; place-items: center; cursor: grab; touch-action: none; user-select: none; will-change: transform; }
```
```js
(() => {
  const area = document.getElementById("r14-area"), pip = document.getElementById("r14-pip"), M = 12;
  const apply = () => (pip.style.transform = `translate3d(${x.value}px, ${y.value}px, 0)`);
  const x = new Spring(0, { ...SPRINGS.smooth, precision: 0.05, onUpdate: apply }), y = new Spring(0, { ...SPRINGS.smooth, precision: 0.05, onUpdate: apply });
  const corners = () => { const W = area.clientWidth - pip.offsetWidth - M, H = area.clientHeight - pip.offsetHeight - M; return [[M, M], [W, M], [M, H], [W, H]]; };
  const home = corners()[3]; x.set(home[0]); y.set(home[1]);
  let drag = false, ox = 0, oy = 0; const vt = tracker();
  pip.addEventListener("pointerdown", (e) => { if (!e.isPrimary) return; drag = true; pip.setPointerCapture(e.pointerId); x.stop(); y.stop(); ox = e.clientX - x.value; oy = e.clientY - y.value; vt.reset(); vt.add(e.clientX, e.clientY); });
  pip.addEventListener("pointermove", (e) => { if (!drag) return; vt.add(e.clientX, e.clientY); x.set(e.clientX - ox); y.set(e.clientY - oy); });
  const release = () => { if (!drag) return; drag = false; const v = vt.get();
    const px = x.value + project(v.x), py = y.value + project(v.y);                                  // where a flick would coast to
    const [tx, ty] = corners().reduce((best, c) => (Math.hypot(c[0] - px, c[1] - py) < Math.hypot(best[0] - px, best[1] - py) ? c : best));
    x.to(tx, { velocity: v.x }); y.to(ty, { velocity: v.y }); };                                     // inherits the throw
  pip.addEventListener("pointerup", release); pip.addEventListener("pointercancel", release);
})();
```
A tiny nudge falls back to the nearest corner; a flick toward a corner reaches it even from far away. One spring config for both axes keeps the path natural.

### R15 · Container morph (Dynamic-Island style)

```html
<div class="t-island" id="r15">
  <div class="t-layer is-on" data-for="idle">Idle</div>
  <div class="t-layer" data-for="call">Incoming call from Alex</div>
  <div class="t-layer" data-for="timer">04:32 &nbsp; Pause &nbsp; Stop</div>
</div>
<p><button data-island="idle">Idle</button> <button data-island="call">Call</button> <button data-island="timer">Timer</button></p>
```
```css
.t-island { position: relative; overflow: hidden; margin: 0 auto; background: #000; color: #fff; }
.t-layer { position: absolute; left: 50%; top: 50%; translate: -50% -50%; width: max-content; padding: 12px 20px; white-space: nowrap;
  opacity: 0; filter: blur(6px); scale: calc(1 - .1 * var(--m)); pointer-events: none;
  transition: opacity var(--dur-exit) var(--ease-out), filter var(--dur-exit) var(--ease-out), scale var(--dur-exit) var(--ease-out); }          /* leaves fast */
.t-layer.is-on { opacity: 1; filter: blur(0); scale: 1; pointer-events: auto;
  transition: opacity var(--dur-enter) var(--ease-out) 90ms, filter var(--dur-enter) var(--ease-out) 90ms, scale var(--dur-enter) var(--ease-out) 90ms; }   /* arrives after the shape starts moving */
```
```js
(() => {
  const root = document.getElementById("r15"), layers = [...root.querySelectorAll(".t-layer")], cfg = { response: 0.5, damping: 0.78, precision: 0.05 };
  const paint = () => { root.style.width = w.value + "px"; root.style.height = h.value + "px"; root.style.borderRadius = Math.max(r.value, 0) + "px"; };
  const w = new Spring(0, { ...cfg, onUpdate: paint }), h = new Spring(0, { ...cfg, onUpdate: paint }), r = new Spring(0, { ...cfg, onUpdate: paint });   // one config: all arrive together
  const radius = (hh) => Math.min(hh / 2, 32);
  window.t_island = { w, h, r, go(key) {
    const l = layers.find((x) => x.dataset.for === key); layers.forEach((x) => x.classList.toggle("is-on", x === l));
    w.to(l.offsetWidth); h.to(l.offsetHeight); r.to(radius(l.offsetHeight)); } };                                                              // retarget keeps velocity
  const first = layers[0]; w.set(first.offsetWidth); h.set(first.offsetHeight); r.set(radius(first.offsetHeight));
})();
document.querySelectorAll("[data-island]").forEach((b) => b.addEventListener("click", () => t_island.go(b.dataset.island)));
```
Click states in quick succession: each retarget continues with the current velocity, so the shape bends toward the new size instead of restarting. Layers are measured at their natural `max-content` size; add content states by adding layers.

### R16 · Shared element between views (View Transitions + spring)

```html
<div id="r16">
  <button class="t-vt-card" id="r16-card">Open</button>
  <div class="t-vt-detail" id="r16-detail" hidden><h3>Detail</h3><p>The card became this panel.</p><button id="r16-close">Close</button></div>
</div>
```
```css
.t-vt-card { width: 140px; height: 90px; border: 0; border-radius: 16px; background: #6366f1; color: #fff; }
.t-vt-detail { width: 320px; min-height: 220px; border-radius: 24px; background: #6366f1; color: #fff; padding: 20px; box-sizing: border-box; }
::view-transition-group(t-hero) { animation-duration: var(--spring-snappy-ms); animation-timing-function: var(--spring-snappy); }
::view-transition-old(t-hero), ::view-transition-new(t-hero) { height: 100%; width: 100%; object-fit: cover; }
@media (prefers-reduced-motion: reduce) { ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none; } }
```
```js
(() => {
  const card = document.getElementById("r16-card"), detail = document.getElementById("r16-detail");
  const morph = (from, to, swap) => {
    if (!document.startViewTransition || REDUCED.matches) return swap();
    from.style.viewTransitionName = "t-hero";
    const vt = document.startViewTransition(() => { from.style.viewTransitionName = ""; swap(); to.style.viewTransitionName = "t-hero"; });
    vt.finished.finally(() => (to.style.viewTransitionName = "")); return vt;
  };
  card.addEventListener("click", () => morph(card, detail, () => { card.hidden = true; detail.hidden = false; }));
  document.getElementById("r16-close").addEventListener("click", () => morph(detail, card, () => { detail.hidden = true; card.hidden = false; }));
})();
```
The browser morphs position and size between the two real elements; the spring easing gives it the Apple settle. Give each simultaneous shared element a unique name.

### R17 · Goo action cluster (shapes that melt apart)

```html
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><filter id="t-goo"><feGaussianBlur in="SourceGraphic" stdDeviation="7" result="b"/>
  <feColorMatrix in="b" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 19 -8" result="g"/><feComposite in="SourceGraphic" in2="g" operator="atop"/></filter></svg>
<div class="t-cluster" id="r17" data-open="false">
  <div class="t-goo" aria-hidden="true"><i class="t-blob"></i><i class="t-blob" style="--i:1"></i><i class="t-blob" style="--i:2"></i><i class="t-blob" style="--i:3"></i></div>
  <button class="t-item" style="--i:1" aria-label="Photo" inert>A</button><button class="t-item" style="--i:2" aria-label="Note" inert>B</button><button class="t-item" style="--i:3" aria-label="Mic" inert>C</button>
  <button class="t-fab" id="r17-fab" aria-expanded="false" aria-label="Add">+</button>
</div>
```
```css
.t-cluster { position: relative; width: 56px; height: 56px; margin: 210px 0 0 24px; }
.t-goo { position: absolute; inset: 0; filter: url(#t-goo); }
.t-blob, .t-item, .t-fab { position: absolute; left: 0; top: 0; width: 56px; height: 56px; border-radius: 50%; }
.t-blob { background: #111; translate: 0 0; transition: translate var(--spring-bouncy-ms) var(--spring-bouncy); }
.t-item { border: 0; background: none; color: #fff; opacity: 0; scale: .6; translate: 0 0; pointer-events: none;
  transition: translate var(--spring-bouncy-ms) var(--spring-bouncy), opacity var(--dur-exit) var(--ease-out), scale var(--dur-exit) var(--ease-out); }
.t-fab { border: 0; background: none; color: #fff; font-size: 24px; transition: rotate var(--spring-snappy-ms) var(--spring-snappy); }
.t-cluster[data-open="true"] .t-blob { translate: 0 calc(var(--i, 0) * -72px); transition: translate var(--spring-bouncy-ms) var(--spring-bouncy) calc(var(--i, 0) * 35ms); }
.t-cluster[data-open="true"] .t-item { translate: 0 calc(var(--i, 0) * -72px); opacity: 1; scale: 1; pointer-events: auto;
  transition: translate var(--spring-bouncy-ms) var(--spring-bouncy) calc(var(--i, 0) * 35ms), opacity var(--dur-enter) var(--ease-out) calc(var(--i, 0) * 35ms), scale var(--dur-enter) var(--ease-out) calc(var(--i, 0) * 35ms); }
.t-cluster[data-open="true"] .t-fab { rotate: 45deg; }
@media (prefers-reduced-motion: reduce) { .t-blob, .t-item, .t-fab { transition-duration: .01ms !important; transition-delay: 0s !important; } }
```
```js
(() => {
  const c = document.getElementById("r17"), fab = document.getElementById("r17-fab");
  fab.addEventListener("click", () => { const open = c.dataset.open !== "true"; c.dataset.open = String(open); fab.setAttribute("aria-expanded", String(open)); c.querySelectorAll(".t-item").forEach((i) => (i.inert = !open)); });
})();
```
Blobs and icons use identical transforms and delays, so they stay locked together while the filter fuses the blobs. The stagger exists only on the way out; closing has no delay (destination owns timing).

### R18 · Numeric text (digits roll, direction-aware)

```html
<span class="t-num" id="r18" role="text" aria-live="polite"></span>
```
```css
.t-num { display: inline-flex; font-variant-numeric: tabular-nums; }
.t-d { display: inline-grid; }
.t-d-in { grid-area: 1 / 1; transition: transform var(--dur-enter) var(--ease-out), opacity var(--dur-enter) var(--ease-out), filter var(--dur-enter) var(--ease-out); }
.t-d-in.is-enter { transform: translateY(calc(var(--dir, 1) * .6em * var(--m))); opacity: 0; filter: blur(var(--blur)); }
.t-d-in.is-out { transform: translateY(calc(var(--dir, 1) * -.6em * var(--m))); opacity: 0; filter: blur(var(--blur)); transition-duration: var(--dur-exit); }
```
```js
window.setNum = (el, next) => {
  const prev = el.dataset.v ?? "", cur = String(next); el.dataset.v = cur; el.setAttribute("aria-label", cur);
  el.style.setProperty("--dir", prev === "" || Number(cur) >= Number(prev) ? 1 : -1);          // rises roll up, falls roll down
  const cells = () => [...el.children].filter((c) => !c.dataset.leaving);
  while (cells().length < cur.length) { const c = document.createElement("span"); c.className = "t-d"; el.prepend(c); }
  cells().reverse().forEach((cell, i) => {                                                      // i counts from the right
    const o = prev[prev.length - 1 - i] ?? "", n = cur[cur.length - 1 - i] ?? "";
    if (o === n && cell.children.length) return;
    const old = cell.querySelector(".t-d-in:not(.is-out)");
    if (old) { old.classList.add("is-out"); setTimeout(() => old.remove(), ms("--dur-enter", 220) + 40); }
    if (n !== "") { const s = document.createElement("span"); s.className = "t-d-in is-enter"; s.textContent = n; s.setAttribute("aria-hidden", "true"); cell.append(s); reflow(s); s.classList.remove("is-enter"); }
    else { cell.dataset.leaving = "true"; setTimeout(() => cell.remove(), ms("--dur-enter", 220) + 40); }
  });
};
```
Only digits that changed roll; the rest hold still. Use for counters, prices and timers that change occasionally; never for values updating many times a second.

---

## 6. Feel diagnosis

| It feels | Likely cause | Fix |
| --- | --- | --- |
| Sluggish, laggy | ease-in or built-in ease, over 300ms for frequent UI, delay on a close, big stagger total | strong ease-out, cut duration first, remove delay, cap stagger |
| Mushy, smeared | cross-fade without blur, or layers on different clocks, or blur too heavy | 2px blur, same duration and curve on both layers |
| Cheap, cartoonish | overshoot on exits or frequent actions, big travel | no overshoot on exits, 4-16px travel, lower bounce, spring only after gestures |
| Pops from nowhere | `scale(0)`, or no origin | start .95-.98 with opacity, origin at the trigger |
| Stuck or jumps when retriggered | keyframes on toggled UI | transitions on state attributes |
| Snaps at the end | guessed height or dasharray, padding on a collapsing track | measure, move padding inside |
| Flickers on hover | pointer tracked on the transforming element, gaps between items | flat wrapper, `::after` gap filler |
| Plays on load | keyframes with no guard | transitions, or `@starting-style`, or snap then restore |
| Close looks like the open in reverse | same pose and duration both ways | exit about 60% duration, drop distance and blur |
| Wrong on phones | sticky hover, big travel at 375px | hover media query, shrink distances |
| Dead after first run | no reflow between remove and add | `reflow(el)` |
| Nothing wrong, still not right | too many things moving at once | one lead motion, the rest quiet; look again tomorrow |

## 7. Review mode (existing code)

Scan CSS, CSS-in-JS, Tailwind arbitrary values and Motion variants for transitions, keyframes, durations, easings, distances, scales and blurs. Infer what each motion *does*, then judge by role, not nearest number. Report one table, one row per issue, then offer to apply. Do not edit during the review.

| Before | After | Why |
| --- | --- | --- |
| `transition: all .3s ease` | `transition: transform 200ms var(--ease-out), opacity 200ms var(--ease-out)` | exact properties, strong curve, role duration |
| `scale(0)` entry | `scale(.97)` plus `opacity: 0` | nothing real appears from nothing |
| `ease-in` on a menu | `var(--ease-out)` | ease-in delays the moment the eye is watching |
| same 300ms open and close | open 220ms, close 150ms | dismissal is quieter and quicker |
| `transform-origin: center` on a popover | origin at the trigger (modals stay centred) | spatial continuity |
| keyframes on a toast stack | transitions on a depth variable | keyframes restart when interrupted |
| animation on a keyboard shortcut | none | high frequency turns delight into delay |
| 8 items x 120ms stagger | 40ms offset, cap the count | total under about 300ms |
| hover motion with no media query | `@media (hover:hover) and (pointer:fine)` | touch fires sticky hover |
| no reduced-motion path | `--m` multiplier plus loop stopper | vestibular comfort, WCAG 2.3.3 |
| closed menu still clickable | delayed `visibility` or `inert` | invisible should be inert |

## 8. Verify in a browser (do not skip when a browser is available)

Timing mistakes are invisible in code. If you have Playwright and Chromium, run a probe: trigger the interaction, sample computed style at intervals, and screenshot a filmstrip.

```js
// probe.mjs: node probe.mjs  (needs: npm i playwright, a chromium build)
import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
await page.goto("file:///abs/path/to/page.html");
const read = (sel, props) => page.$eval(sel, (el, props) => { const s = getComputedStyle(el); return Object.fromEntries(props.map((p) => [p, s[p]])); }, props);
async function film(sel, props, trigger, times = [0, 50, 100, 150, 220, 320]) {
  const out = []; await trigger(); let t0 = Date.now();
  for (const t of times) { await page.waitForTimeout(Math.max(0, t - (Date.now() - t0))); out.push({ t, ...(await read(sel, props)) }); }
  return out;                                          // fast first, then settle. The first sample already includes 30-60ms of tool latency
}
console.table(await film("#r2-pop", ["opacity", "transform", "visibility"], () => page.click("#r2-btn")));
await page.emulateMedia({ reducedMotion: "reduce" });  // then re-run: transform deltas must be gone, end state still correct
await browser.close();
```

Checklist (state which you could not run):
- [ ] Filmstrip: fast start, soft landing, properties in sync, no snap at the end, origin correct.
- [ ] Interrupt: trigger 3x mid-motion; it retargets and never gets stuck. For spring-driven motion also check that velocity is continuous across a retarget (no visible hitch).
- [ ] Gestures: a slow short drag returns, a fast short flick commits, an edge drag resists, touching mid-flight catches.
- [ ] Abuse: mash the control, resize, hide the tab; nothing breaks, timers pause.
- [ ] Cold load: nothing animates on first paint.
- [ ] Reduced motion: travel and scale gone, loops stopped, end state correct and visible.
- [ ] Touch: no sticky hover; hit targets at least 24px (44px on touch); drag survives leaving the element.
- [ ] Keyboard and AT: focus-visible, ARIA mirrored, hidden content inert, nothing meaning-bearing only in motion.
- [ ] Narrow (375px) and dark mode; RTL for horizontal motion.
- [ ] No `transition: all`, no stray `will-change`, no new motion library.

## 9. Deliver

Output in this order and nothing extra: (1) the motion brief in two lines (role, frequency call, anchor, character); (2) tokens only if the project lacks them; (3) HTML hooks; (4) CSS with the reduced-motion path; (5) JS only if required, token-reading, with cleanup; (6) a three-row tuning table (knob, effect, safe range). Use the project's naming and framework (translate recipes to React or Vue state, keep the same CSS). Keep the diff small, add no dependencies, keep decorative styling out of motion rules. State what you verified and what you could not.

**The standard:** if someone notices the animation, it is probably too loud; if they feel the product is fast, calm and well made, it is right. When unsure, make it faster, quieter and smaller, then look again tomorrow.