# Reference: Foundations — Typography, Color, Spacing, Edges, Icons

> **Curated designer rulebook (design-interfaces).** Exact, opinionated numbers collected from
> practising designers and design engineers — the *specific values* layer under this pack's Part-1
> system rules. Where a range here conflicts with a token you already set, keep the current design
> internally consistent and hold one value everywhere. Companion files: `di-components.md`
> (component/screen specs), `di-motion.md` (interaction physics).

Visual rules for static UI. Applies to every screen, component, and review. Ranges are deliberate: pick one value per project and hold it everywhere.

## Typography

### Weight discipline
- Use **only 2 font weights**: Regular for body, Medium for headings and emphasis. Add Semi Bold only when a data-dense screen genuinely needs a third tier.
- Never use Bold as a substitute for hierarchy — size and color do that job.

### Scale
- Fixed size ladder; **12/13/14px are the working sizes**, not an afterthought:
  `12px · 13px · 14px (base) · 16px · 18px · 24px`
- Body text base: 14px (13px acceptable in dense products).
- Dashboards: 12px + 14px as the base pair.
- Proven pairings: Inter (single family, widest fit) · SF Pro (Apple-adjacent products) · a display grotesque for headings + a neutral text face for body.

### Letter-spacing
- Headings get **negative tracking**: `-0.15px` to `-0.31px`. This is the subtle detail most developers miss, and it does a large share of "polish."
- Larger type → tighter tracking. Body text at 13–16px stays at 0 or near-0.

### Line-height
- Compact UIs: 13/16, 14/20, 16/20, 16/26 (size/leading).
- Never leave line-height at browser default for UI text.

## Color

### The text ramp (3 stops, no more)
| Role | Light mode | Use for |
|---|---|---|
| Strong | `#292929` – `#333333` | Titles, primary data, active labels |
| Body / default | `#5D5D5D` | Body text, standard labels |
| Muted / subtle | `#777777` – `#7F7F7F` | Captions, placeholders, inactive states |

### Surfaces
- Two to three background layers max: e.g. page `#FCFCFC`, card/menu `#FFFFFF` (plus a subtle third layer like `#EDEDED` for active/hover states when needed).
- A neutral gray page behind white cards adds depth for free — always use it behind heavy data interfaces.
- Palette source: a **neutral gray palette** (Tailwind Neutral or equivalent). One accent color, used sparingly, for primary actions and active states.

### Interactive colors
- For interactive elements that must work across light/dark, prefer **translucent black/white** over hardcoded hex — elements lift off their background automatically in either mode.

## Spacing, grid & hierarchy

- **4px grid**: all spacing in 4px increments (4, 8, 12, 16, 20, 24, 32…). Elements don't need a baseline grid, but gaps must be multiples of 4.
- **One star per screen.** Choose the most important message; make it the easiest thing to see and understand. Don't say everything at once.
- Fix weak hierarchy by: sizing with intention → grouping related items by proximity → cutting competing elements → re-checking the screen in 5 seconds.
- Asymmetry ≠ randomness. Off-center layouts still align to the grid and to each other.
- Overlapping images add depth — separate them with a border that matches the background color so the stack reads clean.
- In portfolios / landing pages: a strong testimonial belongs directly under the headline (or *as* the headline), not buried mid-page.

## Edges: borders & shadows

The highest-leverage rule set in this file. Edges are where amateur UIs fail.

### Borders
- **Default to translucent over solid**: `rgba(0,0,0,0.08–0.10)` instead of a gray hex. Solid strokes look fine on white but turn muddy or blurry over color; opacity-based strokes stay crisp on any background.
- Keep border/line stroke at 8–10% black.
- Default to **outside borders** (or border-width box-shadows) so the edge doesn't eat into the content box.
- For crisp component chrome (e.g. buttons), a ~10% black border elevates the whole design.

### Shadows
- **Never pair a gray border with a shadow** — the bottom edge blends into the shadow and turns to mud. Use a semi-transparent outline instead, so the edge darkens with the shadow.
- Prefer a **stacked shadow as the edge itself** instead of a border; it adds depth and stays clean:
  ```css
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.06),   /* the "border" */
    0 1px 2px -1px rgba(0, 0, 0, 0.06),
    0 2px 4px 0 rgba(0, 0, 0, 0.04);
  ```
- On elements that already have a subtle shadow, let the shadow "poke through" a translucent border — the edge reads crisper.

### Corner radius
- **Stay in a narrow band: 6–16px.** Pick per component size and hold it.
- **Scale radius with component size** to keep visual softness consistent:
  `XS → 12px · S → 16px · M → 24px` (or the tighter 6/8/10 equivalent for compact UIs — one system per project).
- **Nested radii must follow the concentric rule**: `outer radius = inner radius + padding`. Equal inner/outer radii look subtly broken — once seen, never unseen.

## Icons

Library-agnostic. Prescribe properties, never a brand:

- **One family per product** — no mixing outline and solid sets.
- Base size: **16px**.
- Stroke width: **1–1.5px**, consistent across the set (1.2px is the proven sweet spot at 16px).
- Solid vs. outline: pick per product; solid reads better at small sizes and in dense nav.
- **Dots slightly larger than stroke width** — same-size dots make icons feel unbalanced.

## Avatars & imagery

- One illustration/avatar style per product, from a single source — mixed avatar styles break the system faster than any other element.

## Foundations checklist (for reviews)

- [ ] ≤ 2 font weights; headings have negative tracking
- [ ] Text uses the 3-stop ramp (strong/body/muted), not ad-hoc grays
- [ ] All spacing on the 4px grid
- [ ] Borders translucent, not solid gray; no gray border + shadow combination
- [ ] Radii within one 6–16px band; nested radii concentric
- [ ] Icons: one family, 16px, consistent stroke
- [ ] One obvious star per screen
