# Reference: Motion & Interaction Physics

> **Curated designer rulebook (design-interfaces).** The *physics* layer — velocity-preserving
> springs, deformation with travel, grounded shadows, boundary resistance, shared-axis transitions,
> layout-animation pitfalls, backdrop-blur budgets, intent/anticipation, and a precise motion
> vocabulary. Complements this pack's own `animations.md` (component-level enter/exit recipes) with
> the *why it feels physical* reasoning behind them.

Rules for animation and micro-interaction. Framework-agnostic — examples use Motion (Framer Motion) and CSS where they're the common case; translate to whatever stack is in use.

## Core physics principles

### Velocity is continuous, never reset
- Use spring transitions that **preserve current velocity** instead of restarting from zero. Rapid hover/press/state changes stay smooth because the spring inherits the motion already in progress.
- Time-based easing curves (cubic-bezier) can't do this — they always restart. Default to springs for anything interactive.

### Objects deform with travel
- Don't move objects at constant shape: **stretch along the direction of travel, proportional to velocity**, plus subtle motion blur at high speed.
- **React to cursor velocity, not just position** — extra rotation, stretch, or blur on fast movement; settle on slow.

### Depth is a relationship, not a filter
- **Separate an object from its shadow.** The shadow stays grounded; the object lifts. Fade and shrink the shadow as the object's distance from the surface grows. A shadow glued to the object kills the depth illusion.

### Boundaries push back
- Drag interactions: add **resistance near edges** (dragElastic, constraints, snap points) and a **spring on release**. Content that hits a wall and stops dead feels broken; content that resists and settles feels physical.
- Scroll interactions: add **friction at the boundary** — subtle resistance, slowdown, or a small bounce at the end of a scroll.

## Transitions between states & screens

- **Shared-axis over crossfade.** Don't just fade between steps — move content along the axis of travel so users see where the next step comes from and where the previous one went.
- **Overlap page transitions.** Don't wait for a page transition to finish before animating content in — start the content around 60% of the page transition. One continuous motion reads better than two disconnected ones.
- **Animate the hierarchy, not just the layer.** Stagger a card *and* its internal text (small delay, same spring family) so the reveal feels intentional, not mechanical.
- **Reordered items keep their identity.** Keep each item mounted with a stable ID (`layoutId`) and animate position, size, and corner radius — don't unmount/remount. Add an arc to the travel path (`arc()`) for a more natural, physical move.
- **Grouped tooltips move, they don't swap.** For tooltips in one group (a toolbar, a nav), don't fade one out and fade another in — use a single shared tooltip container that animates position and content seamlessly.

## Text & layout animation pitfalls

- **Layout animation scales text like an image.** If text inside a container deforms when the container animates, the layout system is scaling, not re-typesetting. Fix: `layout="position"` on the text so it moves with the container but stays at its real size.
- **`height: auto` causes most ugly expand animations.** Prefer the grid trick:
  ```css
  .collapsible { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 0.3s; }
  .collapsible.open { grid-template-rows: 1fr; }
  /* child needs overflow: hidden; min-height: 0 */
  ```

## Scrollbar & overscroll hygiene

- **Page shifts when a modal opens** = the scrollbar disappeared. Fix globally:
  ```css
  html { scrollbar-gutter: stable; }
  ```
- **Modal scrolls the page behind it**: `overscroll-behavior: contain;` on the modal's scroll container.

## Performance budgets

- **Never put `backdrop-filter` directly on an animated element** (e.g. the modal itself). Move the blur to a separate pseudo-layer or dedicated element so the animating layer's paint/compositing stays cheap.
- **Reduce backdrop blur during fast scroll** — lower blur while velocity is high, restore after a short idle delay. Perceived smoothness goes up; real GPU cost goes down.

## Intent & anticipation

- **Reveal controls on intent, not by default** — hover, focus, nearby scroll, cursor proximity. Interfaces stay calm; controls appear exactly when reachable. (Always keep a keyboard/focus path to anything hover-revealed.)
- **Input anticipation**: react to intent *before* the interaction lands — e.g. a button subtly responds as the cursor approaches. Feels faster without being faster.
- **Direction-aware hover**: detect cursor entry direction (top/bottom/left/right) and move content/images accordingly — reads as spatial, not decorative.
- **Tooltips flip at viewport edges**: use anchored positioning with fallback detection (e.g. Anchored Container Queries or a floating-ui style library) and **animate from the direction of the fallback position**, not a hardcoded origin.

## Vocabulary — use precise motion terms

When describing animation to developers or AI tools, use precise terms instead of "make it move":

- **Motion verbs**: Bounce, Scale, Rotate, Pulse, Wiggle, Breathe, Stretch, Settle, Snap
- **Hover-effect names** (useful when prompting): lift, tilt, glow, shine/sweep, magnetic, ripple, underline-slide, icon-nudge, border-draw, scale-press
- **Physics terms**: spring, damping, stiffness, velocity, elastic, overshoot, settle

## Motion checklist (for reviews)

- [ ] Interactive animations use springs that preserve velocity
- [ ] Fast-moving elements deform/blur with velocity
- [ ] Shadows are separate layers that stay grounded
- [ ] Drag and scroll boundaries resist and settle
- [ ] Step/screen changes use shared-axis, not plain fades
- [ ] Reordered lists keep stable identity (no remounts)
- [ ] No text scaling during layout animation (`layout="position"`)
- [ ] No `height: auto` animation (grid-rows trick used)
- [ ] `scrollbar-gutter: stable` set; modals use `overscroll-behavior: contain`
- [ ] Blur lives on a separate layer; heavy blur backs off during fast scroll
