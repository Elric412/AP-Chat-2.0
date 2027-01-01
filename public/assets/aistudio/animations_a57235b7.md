# Animations

Interruptible animations, enter/exit transitions, and contextual icon animations.

## Interruptible Animations

Users change intent mid-interaction. If animations aren't interruptible, the interface feels broken.

### CSS Transitions vs. Keyframes

| | CSS Transitions | CSS Keyframe Animations |
| --- | --- | --- |
| **Behavior** | Interpolate toward latest state | Run on a fixed timeline |
| **Interruptible** | Yes — retargets mid-animation | No — restarts from beginning |
| **Use for** | Interactive state changes (hover, toggle, open/close) | Staged sequences that run once (enter animations, loading) |
| **Duration** | Adapts to remaining distance | Fixed regardless of state |

```css
/* Good — interruptible transition for a toggle */
.drawer {
  transform: translateX(-100%);
  transition: transform 200ms ease-out;
}
.drawer.open {
  transform: translateX(0);
}

/* Clicking again mid-animation smoothly reverses — no jank */
```

```css
/* Bad — keyframe animation for interactive element */
.drawer.open {
  animation: slideIn 200ms ease-out forwards;
}

/* Closing mid-animation snaps or restarts — feels broken */
```

**Rule:** Always prefer CSS transitions for interactive elements. Reserve keyframes for one-shot sequences.

## Enter Animations: Split and Stagger

Don't animate a single large container. Break content into semantic chunks and animate each individually.

### Step by Step

1. **Split** into logical groups (title, description, buttons)
2. **Stagger** with ~100ms delay between groups
3. **For titles**, consider splitting into individual words with ~80ms stagger
4. **Combine** `opacity`, `blur`, and `translateY` for the enter effect

### Code Example

```tsx
// Motion (Framer Motion) — staggered enter
function PageHeader() {
  return (
    <motion.div
      initial="hidden"
      animate="visible"
      variants={{
        visible: { transition: { staggerChildren: 0.1 } },
      }}
    >
      <motion.h1
        variants={{
          hidden: { opacity: 0, y: 12, filter: "blur(4px)" },
          visible: { opacity: 1, y: 0, filter: "blur(0px)" },
        }}
      >
        Welcome
      </motion.h1>

      <motion.p
        variants={{
          hidden: { opacity: 0, y: 12, filter: "blur(4px)" },
          visible: { opacity: 1, y: 0, filter: "blur(0px)" },
        }}
      >
        A description of the page.
      </motion.p>

      <motion.div
        variants={{
          hidden: { opacity: 0, y: 12, filter: "blur(4px)" },
          visible: { opacity: 1, y: 0, filter: "blur(0px)" },
        }}
      >
        <Button>Get started</Button>
      </motion.div>
    </motion.div>
  );
}
```

### CSS-Only Stagger

```css
.stagger-item {
  opacity: 0;
  transform: translateY(12px);
  filter: blur(4px);
  animation: fadeInUp 400ms ease-out forwards;
}

.stagger-item:nth-child(1) { animation-delay: 0ms; }
.stagger-item:nth-child(2) { animation-delay: 100ms; }
.stagger-item:nth-child(3) { animation-delay: 200ms; }

@keyframes fadeInUp {
  to {
    opacity: 1;
    transform: translateY(0);
    filter: blur(0);
  }
}
```

## Exit Animations

Exit animations should be softer and less attention-grabbing than enter animations. The user's focus is moving to the next thing — don't fight for attention.

### Subtle Exit (Recommended)

```tsx
// Small fixed translateY — indicates direction without drama
<motion.div
  exit={{
    opacity: 0,
    y: -12,
    filter: "blur(4px)",
    transition: { duration: 0.15, ease: "easeIn" },
  }}
>
  {content}
</motion.div>
```

### Full Exit (When Context Matters)

```tsx
// Slide fully out — use when spatial context is important
// (e.g., a card returning to a list, a drawer closing)
<motion.div
  exit={{
    opacity: 0,
    x: "-100%",
    transition: { duration: 0.2, ease: "easeIn" },
  }}
>
  {content}
</motion.div>
```

### Good vs. Bad

```css
/* Good — subtle exit */
.item-exit {
  opacity: 0;
  transform: translateY(-12px);
  transition: opacity 150ms ease-in, transform 150ms ease-in;
}

/* Bad — dramatic exit that steals focus */
.item-exit {
  opacity: 0;
  transform: translateY(-100%) scale(0.5);
  transition: all 400ms ease-in;
}

/* Bad — no exit animation at all (element just vanishes) */
.item-exit {
  display: none;
}
```

**Key points:**
- Use a small fixed `translateY` (e.g., `-12px`) instead of the full container height
- Keep some directional movement to indicate where the element went
- Exit duration should be shorter than enter duration (150ms vs 300ms)
- Don't remove exit animations entirely — subtle motion preserves context

## Contextual Icon Animations

When icons appear or disappear contextually (on hover, on state change), animate them with `opacity`, `scale`, and `blur` rather than just toggling visibility.

### Motion Example

```tsx
import { AnimatePresence, motion } from "motion/react";

function IconButton({ isActive, icon: Icon }) {
  return (
    <button>
      <AnimatePresence mode="popLayout">
        <motion.span
          key={isActive ? "active" : "inactive"}
          initial={{ opacity: 0, scale: 0.25, filter: "blur(4px)" }}
          animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
          exit={{ opacity: 0, scale: 0.25, filter: "blur(4px)" }}
          transition={{ type: "spring", duration: 0.3, bounce: 0 }}
        >
          <Icon />
        </motion.span>
      </AnimatePresence>
    </button>
  );
}
```

### CSS Transition Approach (No Motion)

If the project doesn't use Motion (Framer Motion), keep both icons in the DOM and cross-fade them with CSS transitions. Because neither icon unmounts, both enter and exit animate smoothly.

The trick: one icon is absolutely positioned on top of the other. Toggling state cross-fades them — the entering icon scales up from `0.25` while the exiting icon scales down to `0.25`, both with opacity and blur.

```tsx
function IconButton({ isActive, ActiveIcon, InactiveIcon }) {
  return (
    <button>
      <div className="relative">
        <div
          className={cn(
            "absolute inset-0 flex items-center justify-center",
            "transition-[opacity,filter,scale] duration-300",
            "cubic-bezier(0.2, 0, 0, 1)",
            isActive
              ? "scale-100 opacity-100 blur-0"
              : "scale-[0.25] opacity-0 blur-[4px]"
          )}
        >
          <ActiveIcon />
        </div>
        <div
          className={cn(
            "transition-[opacity,filter,scale] duration-300",
            "cubic-bezier(0.2, 0, 0, 1)",
            isActive
              ? "scale-[0.25] opacity-0 blur-[4px]"
              : "scale-100 opacity-100 blur-0"
          )}
        >
          <InactiveIcon />
        </div>
      </div>
    </button>
  );
}
```

The non-absolute icon (InactiveIcon) defines the layout size. The absolute icon (ActiveIcon) overlays it without affecting flow.

### Choosing Between Motion and CSS

| | Motion (Framer Motion) | CSS transitions (both icons in DOM) |
| --- | --- | --- |
| **Enter animation** | Yes | Yes |
| **Exit animation** | Yes (via `AnimatePresence`) | Yes (cross-fade — icon never unmounts) |
| **Spring physics** | Yes | No — use `cubic-bezier(0.2, 0, 0, 1)` as approximation |
| **When to use** | Project already uses `motion/react` | No motion dependency, or keeping bundle small |

**Rule:** Check the project's `package.json` for `motion` or `framer-motion`. If present, use the Motion approach. If not, use the CSS cross-fade pattern — don't add a dependency just for icon transitions.

### When to Animate Icons

| Animate | Don't animate |
| --- | --- |
| Icons that appear on hover (action buttons) | Static navigation icons |
| State change icons (play → pause, like → liked) | Decorative icons |
| Icons in contextual toolbars | Icons that are always visible |
| Loading/success state indicators | Icon labels (text next to icon) |

**Important:** Always use exactly these values for contextual icon animations — do not deviate:
- `scale`: `0.25` → `1` (never use `0.5` or `0.6`)
- `opacity`: `0` → `1`
- `filter`: `"blur(4px)"` → `"blur(0px)"`
- `transition`: `{ type: "spring", duration: 0.3, bounce: 0 }` — **bounce must always be `0`**, never `0.1` or any other value

## Scale on Press

A subtle scale-down on click gives buttons tactile feedback. Always use `scale(0.96)`. Never use a value smaller than `0.95` — anything below feels exaggerated. Use CSS transitions for interruptibility — if the user releases mid-press, it should smoothly return.

Not every button needs this. Add a `static` prop to your button component that disables the scale effect when the motion would be distracting.

### CSS Example

```css
.button {
  transition-property: scale;
  transition-duration: 150ms;
  transition-timing-function: ease-out;
}

.button:active {
  scale: 0.96;
}
```

### Tailwind Example

```tsx
<button className="transition-transform duration-150 ease-out active:scale-[0.96]">
  Click me
</button>
```

### Motion Example

```tsx
<motion.button whileTap={{ scale: 0.96 }}>
  Click me
</motion.button>
```

### Static Prop Pattern

Extract the scale class into a variable and conditionally apply it based on a `static` prop:

```tsx
const tapScale = "active:not-disabled:scale-[0.96]";

function Button({ static: isStatic, className, children, ...props }) {
  return (
    <button
      className={cn(
        "transition-transform duration-150 ease-out",
        !isStatic && tapScale,
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

// Usage
<Button>Click me</Button>           {/* scales on press */}
<Button static>Submit</Button>       {/* no scale */}
```

## Skip Animation on Page Load

Use `initial={false}` on `AnimatePresence` to prevent enter animations from firing on first render. Elements that are already in their default state shouldn't animate in on page load — only on subsequent state changes.

### When It Works

```tsx
// Good — icon doesn't animate in on mount, only on state change
<AnimatePresence initial={false} mode="popLayout">
  <motion.span
    key={isActive ? "active" : "inactive"}
    initial={{ opacity: 0, scale: 0.25, filter: "blur(4px)" }}
    animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
    exit={{ opacity: 0, scale: 0.25, filter: "blur(4px)" }}
  >
    <Icon />
  </motion.span>
</AnimatePresence>
```

Works well for: icon swaps, toggles, tabs, segmented controls — anything that has a default state on page load.

### When It Breaks

Don't use `initial={false}` when the component relies on its `initial` prop to set up a first-time enter animation, like a staggered page hero or a loading state. In those cases, removing the initial animation skips the entire entrance.

```tsx
// Bad — initial={false} would skip the staggered page enter entirely
<AnimatePresence initial={false}>
  <motion.div initial="hidden" animate="visible" variants={...}>
    ...
  </motion.div>
</AnimatePresence>
```

Verify the component still looks right on a full page refresh before applying this.

---

# The Animation Decision Framework

Before writing any animation code, answer these questions **in order**. Most motion failures are decisions made implicitly — this makes them explicit.

## 1. Should this animate at all?

Frequency decides. The more often a user sees a motion, the less it should move.

| Frequency | Decision |
| --- | --- |
| 100+ times/day (keyboard shortcuts, command-palette toggle) | **No animation. Ever.** |
| Tens of times/day (hover effects, list navigation) | Remove or drastically reduce |
| Occasional (modals, drawers, toasts) | Standard animation |
| Rare / first-time (onboarding, celebrations) | Can add delight |

**Never animate keyboard-initiated actions.** They repeat hundreds of times daily; animation makes them feel slow and disconnected. A command palette that opens instantly (no transition) is the *correct* experience, not a missing one. The same rule kills animation on typing, fast toggles, and keyboard navigation — there, motion is noise that reads as lag.

## 2. What is the purpose?

Every animation must answer "why does this move?" with one of:

- **Spatial consistency** — a toast enters and exits from the same edge, so swipe-to-dismiss feels intuitive.
- **State indication** — a morphing button shows the state change.
- **Explanation** — a marketing animation shows how a feature works.
- **Feedback** — a button scales down on press, confirming the input registered.
- **Preventing jarring change** — elements appearing/disappearing without transition feel broken.

If the only answer is "it looks cool" and the user sees it often, don't animate.

## 3. Spring or easing? — the one question that fixes most motion

Ask: **is this motion reacting to the user, or is the system speaking?**

| Motion type | Choice | Why |
| --- | --- | --- |
| User-driven (drag, flick, gesture) | **Spring** | Survives interruption, preserves input velocity |
| Interruptible (can be re-triggered mid-flight) | **Spring** | Retargets smoothly from current position + velocity |
| System-driven (state change, toast, feedback) | **Easing** | Clear start/end, predictable, calm |
| Time representation (progress, loading bar) | **Linear** | 1:1 between time and progress |
| High-frequency (typing, fast toggles) | **None** | Animation adds noise, feels slower |

A toast that springs feels *restless* for a simple announcement — use easing. A dragged drawer that uses a fixed-duration ease feels *dead* on release — use a spring seeded with the gesture's velocity.

## 4. What easing curve? (when easing wins)

The built-in CSS easings are too weak — they lack the punch that reads as intentional. **Always use named custom curves** (consume `MOTION_TOKENS`, never inline). Reference families:

```css
--ease-out:      cubic-bezier(0.16, 1, 0.3, 1);    /* expo-out — the UI workhorse */
--ease-out-soft: cubic-bezier(0.23, 1, 0.32, 1);   /* slightly gentler arrival */
--ease-in-out:   cubic-bezier(0.65, 0, 0.35, 1);   /* on-screen movement / morphs */
--ease-drawer:   cubic-bezier(0.32, 0.72, 0, 1);   /* iOS-like drawer (Ionic) */
```

Curve-by-intent (the harness's authoritative resolution of the "exit easing" debate):

- **Entering / arriving** → `ease-out`. Starts fast, settles gently — instant feedback at the moment the user is watching most closely.
- **Exiting** → **`ease-out` for UI surfaces** (dropdowns, popovers, tooltips, toasts, modals) so the curve family stays cohesive with the entrance; the *softness* of an exit comes from a **shorter duration and smaller travel**, not from switching to `ease-in`. Reserve `ease-in` (build momentum, then leave) only for **full-screen page/route transitions and large hero departures**, where momentum-before-exit reads as intentional. A dropdown using `ease-in` feels sluggish because the slow start lands exactly where the eye is.
- **Moving / morphing on screen** (position swap, reflow, view transition) → `ease-in-out`.
- **Hover / color change** → a gentle `ease` or short `ease-out`.
- **Constant motion** (marquee, progress) → `linear`.

**Never use `ease-in` on entering UI.** Its slow start delays the exact frame the user is watching, so a 300ms `ease-in` *feels* slower than a 300ms `ease-out`.

## 5. How fast?

| Element | Duration |
| --- | --- |
| Button press feedback | 100–160ms |
| Tooltips, small popovers | 125–200ms |
| Dropdowns, selects | 150–250ms |
| Modals, drawers | 200–360ms (cap 500ms) |
| Marketing / explanatory | can be longer |

**UI animations stay under 300ms.** With `mode="wait"` on `AnimatePresence`, total time nearly doubles (out + in) — halve each half (~0.15s) to stay under the budget.

**If an animation feels slow, shorten the duration before reaching for a sharper curve.** A 400ms move with an aggressive curve still feels slow; a 200ms `ease-out` does not.

## 6. Perceived performance

Speed of motion changes how fast the whole app *feels*, independent of real load time:

- A **faster-spinning spinner** makes loading feel faster (identical load time).
- A **180ms select** feels more responsive than a 400ms one.
- **Instant tooltips after the first** (skip delay + skip animation on adjacent triggers) make a whole toolbar feel faster — keep the initial delay to prevent accidental activation, then set `transition-duration: 0ms` on `[data-instant]` siblings.

---

# Springs — physics that survives interruption

Springs simulate real physics, so they have no fixed duration — they settle on parameters. Their superpower: **they preserve velocity when interrupted.** CSS transitions and keyframes restart from zero; a spring reverses smoothly from its current position and speed. That makes springs the right tool for any gesture the user might change mid-motion.

**Use springs for:** drag with momentum, elements that should feel "alive" (Dynamic-Island-style), interruptible open/close, decorative mouse-tracking.

**Configure (Apple's model is easier to reason about):**

```js
{ type: "spring", duration: 0.5, bounce: 0.2 }   // bounce 0.1–0.3, subtle
// or traditional physics for fine control:
{ type: "spring", stiffness: 500, damping: 30 }  // balanced, settles quickly
```

Keep `bounce` subtle (0.1–0.3) and reserve it for drag-to-dismiss / playful surfaces. **Default UI springs use `bounce: 0`** — overshoot-and-settle is a signature flourish, not a routine. Avoid the failure mode of high stiffness + low damping (e.g. `stiffness: 1000, damping: 5`) — that's a wobble, not a spring.

Seed gesture springs with the input velocity so a fast flick travels faster than a slow one:

```jsx
onDragEnd={(e, info) => animate(target, { x: 0 }, { type: "spring", velocity: info.velocity.x })}
```

Spring-based mouse tracking feels natural because raw `mouseX` mapping is instant and lifeless — interpolate through `useSpring` instead:

```jsx
const springRotation = useSpring(mouseX * 0.1, { stiffness: 100, damping: 10 });
```

This is legitimate *because it's decorative*. On a functional graph (a banking chart), no animation beats a pretty one.

---

# AnimatePresence — exit-animation correctness (Motion / Framer Motion)

Exit animations only run if Motion can see the element leave. Audit these whenever a `motion.*` element is conditionally rendered:

| Rule | Requirement |
| --- | --- |
| `exit-requires-wrapper` | Any `{cond && <motion.div exit=… />}` MUST be inside `<AnimatePresence>`. Without it, `exit` never fires. |
| `exit-prop-required` | Elements inside `AnimatePresence` that animate in should define `exit`. |
| `exit-matches-initial` | `exit` should mirror `initial` for symmetry (`initial:{y:20}` → `exit:{y:20}`), unless an asymmetric exit is intentional. |
| `exit-key-required` | Dynamic lists need a stable, unique `key` (`item.id`, never the array index) or exits track the wrong node. |
| `presence-hook-in-child` | `useIsPresent` / `usePresence` must be called inside the *child*, never the parent that renders `AnimatePresence`. |
| `presence-safe-to-remove` | With `usePresence`, always call `safeToRemove` after async cleanup, or the element never unmounts. |
| `presence-disable-interactions` | Disable clicks on exiting elements (`disabled={!isPresent}`) so a leaving card isn't clickable. |
| `mode-wait-doubles-duration` | `mode="wait"` ≈ doubles total time (out then in) — halve each half to stay under 300ms. |
| `mode-popLayout-for-lists` | Use `mode="popLayout"` for list reorder/removal so remaining items don't fight the exiting one for space (`sync` causes layout conflicts). |
| `nested-propagate-required` | Nested `AnimatePresence` needs `propagate` on both, or children vanish instantly when the parent exits. |
| `nested-consistent-timing` | Coordinate parent/child exit durations — a 100ms parent over a 500ms child clips the children. |

```tsx
// Correct: wrapped, keyed, symmetric, interruption-safe
<AnimatePresence initial={false} mode="popLayout">
  {items.map((item) => (
    <motion.li
      key={item.id}
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 12 }}
      transition={{ type: "spring", duration: 0.3, bounce: 0 }}
    />
  ))}
</AnimatePresence>
```

---

# clip-path — an underused animation primitive

`clip-path` is GPU-cheap and unlocks reveals that color/opacity transitions can't fake. `inset(top right bottom left)` eats into the element from each side.

```css
.hidden  { clip-path: inset(0 100% 0 0); }   /* clipped from the right */
.visible { clip-path: inset(0 0 0 0); }      /* fully shown */
```

Signature uses:

- **Tab color transition** — duplicate the tab row, style the copy as "active", clip it so only the active tab shows, animate the clip on change. Seamless in a way per-tab color transitions can't match.
- **Hold-to-delete** — `inset(0 100% 0 0)` overlay → `inset(0 0 0 0)` over `2s linear` on `:active`; snap back `200ms ease-out` on release. Slow where the user *decides*, fast where the system *responds* — the asymmetric-timing principle.
- **Scroll image reveal** — `inset(0 0 100% 0)` → `inset(0 0 0 0)` via `IntersectionObserver` / `useInView({ once: true, margin: "-100px" })`.
- **Comparison slider** — overlay two images, clip the top `inset(0 50% 0 0)`, drive the right inset from drag position. No extra DOM, hardware-accelerated.

---

# View Transitions API — prefer native over JS shared-element

For page/route and shared-element transitions, prefer the **View Transitions API** over JS layout libraries (`motion` `layoutId`). It runs off the main thread and degrades gracefully.

```ts
sourceEl.style.viewTransitionName = "card";          // 1. name the participant
document.startViewTransition(() => {
  sourceEl.style.viewTransitionName = "";            // 3. clean up the old one
  targetEl.style.viewTransitionName = "card";        // 2. hand the name over
});
```

```css
::view-transition-group(card) {                      /* style the pseudo-elements */
  animation-duration: 300ms;
  animation-timing-function: cubic-bezier(0.215, 0.61, 0.355, 1);
}
```

Rules: every participant needs a `view-transition-name`; each name must be **unique on the page during the transition** (suffix with an id: `card-${id}`); **always clear the name afterward** or the next transition conflicts.

---

# Gesture & drag interactions

- **Momentum dismissal** — don't require crossing a distance threshold; compute velocity (`Math.abs(distance) / elapsedMs`) and dismiss when it exceeds ~0.11. A quick flick should be enough.
- **Damping at boundaries** — past the natural edge, move less per pixel dragged. Real objects slow before they stop; an invisible wall feels broken.
- **Pointer capture** — capture pointer events once a drag starts so it continues when the pointer leaves the element bounds.
- **Multi-touch guard** — ignore extra touch points after the first (`if (isDragging) return`), or switching fingers jumps the element.

---

# Reduced motion — fewer and gentler, not zero

`prefers-reduced-motion: reduce` means *remove movement*, **keep comprehension**. Preserve opacity/color transitions that explain state; drop transform-based motion, parallax, autoplay, and infinite marquees.

```jsx
const reduce = useReducedMotion();
const transition = reduce ? { duration: 0 } : springConfig;
const closedX = reduce ? 0 : "-100%";
```

For morphing/grouped motion (icon rotation, springs), collapse to `{ duration: 0 }` rather than disabling the state change — the *end state* must still be reached, only the *journey* is removed.

---

# Debugging motion

- **Slow-motion pass** — temporarily 2–5× the duration (or use DevTools' animation inspector) and watch for: two states overlapping in a crossfade, abrupt start/stop, wrong `transform-origin`, out-of-sync properties.
- **When a crossfade looks off**, add a brief `filter: blur(2px)` during the transition — it blends the two states into one perceived object instead of two overlapping ones. Keep blur < 20px (expensive in Safari).
- **Review the next day** with fresh eyes — imperfections invisible during the build surface overnight.
- **Test gestures on real hardware**, not just the simulator — touch momentum and damping only feel right on a physical device.
