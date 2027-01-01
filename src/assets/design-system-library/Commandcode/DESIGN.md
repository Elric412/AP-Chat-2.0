---
version: alpha
name: Commandcode
description: A blueprint-dark developer-tool system — pure-black canvas, indigo voltage, and a dashed crosshair grid that turns every page into engineering drafting paper.
colors:
  primary: "#2E1B9C"
  primary-hover: "#3A1EAA"
  primary-foreground: "#FFFFFF"
  link: "#556AF3"
  neutral: "#000000"
  surface: "#09090B"
  surface-elevated: "#18181B"
  surface-code: "#1C1C1E"
  on-surface: "#FAFAFA"
  on-surface-muted: "#A1A1AA"
  on-surface-dim: "#71717A"
  on-light: "#18181B"
  hairline: "#222225"
  hairline-strong: "#27272A"
  pill-light: "#FAFAFA"
  on-pill-light: "#18181B"
  traffic-red: "#F85149"
  traffic-amber: "#D1AA24"
  traffic-green: "#22C55E"
  noise-veil: "#0A0522"
typography:
  display-hero:
    fontFamily: Geist
    fontSize: 3.75rem
    fontWeight: 600
    lineHeight: 1.05
    letterSpacing: -0.04em
  display-lg:
    fontFamily: Geist
    fontSize: 3rem
    fontWeight: 600
    lineHeight: 1.1
    letterSpacing: -0.035em
  display-md:
    fontFamily: Geist
    fontSize: 2.25rem
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: -0.03em
  display-numeric:
    fontFamily: Geist
    fontSize: 3rem
    fontWeight: 700
    lineHeight: 1
    letterSpacing: -0.04em
  headline-md:
    fontFamily: Geist
    fontSize: 1.5rem
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: -0.02em
  headline-sm:
    fontFamily: Geist
    fontSize: 1.125rem
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.015em
  body-lg:
    fontFamily: Geist
    fontSize: 1.125rem
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: -0.005em
  body-md:
    fontFamily: Geist
    fontSize: 1rem
    fontWeight: 400
    lineHeight: 1.5
  body-sm:
    fontFamily: Geist
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.5
  label-md:
    fontFamily: Geist
    fontSize: 0.875rem
    fontWeight: 500
    lineHeight: 1.25
  label-sm:
    fontFamily: Geist
    fontSize: 0.8125rem
    fontWeight: 500
    lineHeight: 1.25
  tag-caps:
    fontFamily: Geist Mono
    fontSize: 0.6875rem
    fontWeight: 500
    lineHeight: 1
    letterSpacing: 0.22em
  comment-marker:
    fontFamily: Geist Mono
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: 0
  code:
    fontFamily: Geist Mono
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.55
  caption:
    fontFamily: Geist
    fontSize: 0.75rem
    fontWeight: 400
    lineHeight: 1.4
rounded:
  none: 0px
  sm: 2px
  md: 4px
  full: 9999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  base: 16px
  lg: 24px
  xl: 36px
  2xl: 64px
  section: 96px
components:
  navbar:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label-md}"
    height: 64px
    padding: 16px
  nav-link:
    backgroundColor: transparent
    textColor: "{colors.on-surface-muted}"
    typography: "{typography.label-md}"
    padding: 8px
  nav-link-active:
    backgroundColor: transparent
    textColor: "{colors.on-surface}"
    typography: "{typography.label-md}"
    padding: 8px
  button-pill-primary:
    backgroundColor: "{colors.pill-light}"
    textColor: "{colors.on-pill-light}"
    typography: "{typography.label-md}"
    rounded: "{rounded.full}"
    padding: 16px
    height: 36px
  button-pill-primary-hover:
    backgroundColor: "#E4E4E7"
    textColor: "{colors.on-pill-light}"
    rounded: "{rounded.full}"
  button-brand:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    typography: "{typography.label-md}"
    rounded: "{rounded.none}"
    padding: 12px
    height: 44px
  button-brand-hover:
    backgroundColor: "{colors.primary-hover}"
    textColor: "{colors.primary-foreground}"
  button-secondary:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.on-surface}"
    typography: "{typography.label-md}"
    rounded: "{rounded.none}"
    padding: 12px
    height: 44px
  button-ghost:
    backgroundColor: transparent
    textColor: "{colors.on-surface}"
    typography: "{typography.label-md}"
    rounded: "{rounded.none}"
    padding: 12px
  link-inline:
    backgroundColor: transparent
    textColor: "{colors.link}"
    typography: "{typography.body-md}"
  announcement-bar:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.on-surface-muted}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.none}"
    padding: 8px
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-md}"
    rounded: "{rounded.none}"
    padding: 24px
  pricing-card:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-md}"
    rounded: "{rounded.none}"
    padding: 24px
  pricing-card-featured:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-md}"
    rounded: "{rounded.none}"
    padding: 24px
  badge-tag:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.on-surface}"
    typography: "{typography.tag-caps}"
    rounded: "{rounded.none}"
    padding: 8px
  badge-popular:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    typography: "{typography.tag-caps}"
    rounded: "{rounded.none}"
    padding: 8px
  badge-new:
    backgroundColor: "{colors.pill-light}"
    textColor: "{colors.on-pill-light}"
    typography: "{typography.tag-caps}"
    rounded: "{rounded.none}"
    padding: 8px
  section-header-marker:
    backgroundColor: transparent
    textColor: "{colors.on-surface-muted}"
    typography: "{typography.comment-marker}"
  stat-numeral:
    backgroundColor: transparent
    textColor: "{colors.on-surface}"
    typography: "{typography.display-numeric}"
  terminal-window:
    backgroundColor: "{colors.noise-veil}"
    textColor: "{colors.on-surface}"
    typography: "{typography.code}"
    rounded: "{rounded.md}"
    padding: 16px
  terminal-titlebar:
    backgroundColor: "{colors.noise-veil}"
    textColor: "{colors.on-surface-muted}"
    typography: "{typography.code}"
    rounded: "{rounded.md}"
    padding: 8px
  traffic-dot-red:
    backgroundColor: "{colors.traffic-red}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.full}"
    size: 12px
  traffic-dot-amber:
    backgroundColor: "{colors.traffic-amber}"
    textColor: "{colors.on-light}"
    rounded: "{rounded.full}"
    size: 12px
  traffic-dot-green:
    backgroundColor: "{colors.traffic-green}"
    textColor: "{colors.on-light}"
    rounded: "{rounded.full}"
    size: 12px
  code-inline:
    backgroundColor: "{colors.surface-code}"
    textColor: "{colors.on-surface}"
    typography: "{typography.code}"
    rounded: "{rounded.sm}"
    padding: 4px
  glow-block:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.none}"
    padding: 24px
  input:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-md}"
    rounded: "{rounded.none}"
    padding: 12px
    height: 44px
  divider-hairline:
    backgroundColor: "{colors.hairline}"
    textColor: "{colors.on-surface}"
    height: 1px
  divider-strong:
    backgroundColor: "{colors.hairline-strong}"
    textColor: "{colors.on-surface}"
    height: 1px
  footer:
    backgroundColor: "{colors.neutral}"
    textColor: "{colors.on-surface-muted}"
    typography: "{typography.body-sm}"
    padding: 64px
---

# Commandcode

## Overview

Commandcode is an engineering-drafting-paper interface — a pure-black canvas overlaid with a thin dashed crosshair grid (`{colors.hairline}` at 1px, 5px dash / 7px gap) that makes every section feel like it has been struck out by a pencil on vellum. The hierarchy is built from three voltages: **`{colors.neutral}`** carries the canvas, **`{colors.on-surface}`** carries every primary text and the inverse "Sign Up" pill, and a single deep-indigo voltage (**`{colors.primary}` — "Voltage Indigo" `#2E1B9C`**) carries every brand moment — the glowing skill blocks on the hero, the "Popular" badge on the pricing rail, the "Get started" CTA, and a periwinkle-blue accent (**`{colors.link}` — `#556AF3`**) for inline links inside body copy. There is no decorative color anywhere else; status reds and ambers are reserved for the macOS-style terminal traffic dots.

The shape language is **architecturally sharp**: the Tailwind `--radius` token is `0px` and every card, pricing tier, code block, and section divider is a true rectangle. The system breaks the rule in only one place — the **pill button** (`{component.button-pill-primary}`), which is fully `{rounded.full}` and used for the single most-tapped CTA on each surface (Sign Up, Get Started in marketing nav, Subscribe). That bimodality — *sharp cards, pill CTAs* — is the visual signature.

Type runs **Geist** for everything narrative and UI, **Geist Mono** for code blocks, terminal output, comment markers (`//`), and tag captions like `// FOR INDIVIDUALS` or `POPULAR`. The headline is a single tight-tracked moment at 60px / weight 600 (`{typography.display-hero}`) with -0.04em letter-spacing — confident but not shouty. Money numerals on the pricing page run at `{typography.display-numeric}` (48px / 700) — the loudest type in the system, because the value claim is the page's hero.

**Key Characteristics:**

- **Pure-black canvas** (`{colors.neutral}` — `#000000`) and **near-white ink** (`{colors.on-surface}` — `#FAFAFA`). Zero gradient on the page surface itself. Light mode does not exist; the system is dark-only by design.
- **Dashed crosshair grid** drawn at `{colors.hairline}` (`#222225`) with `dash-length: 5px`, `dash-gap: 7px`. Corner crosshair "+" marks sit at the intersections of major content cells — a vellum-blueprint motif rather than a CSS-grid grid.
- **Single voltage brand color**: `{colors.primary}` (`#2E1B9C`) used for the hero's grainy glow-blocks (composited with `noise.webp`), the brand CTA, the "Popular" badge, and the terminal-window underlay.
- **One inverse pill**: `{component.button-pill-primary}` — fully rounded, white fill, near-black text. The "Sign Up" button in the nav, the "Subscribe" button on the featured pricing tier. Used scarcely.
- **Comment-marker headings** (`// FOR INDIVIDUALS`, `// COMPARE`) in `{typography.tag-caps}` Geist Mono with 0.22em tracking — borrows from source-code conventions to keep the developer-tool register honest.
- **Three-stop type scale at the top**: 60px hero, 48px numerals, 36px section heads. Everything else compresses to 14–18px body. The system trusts whitespace, not type size, for visual rhythm.
- **8px base spacing scale** anchored on a 4px micro-step. Major sections are `{spacing.section}` (96px) — wide, magazine-like, never marketing-cramped.
- **No box-shadow on body surfaces.** Depth comes from tonal layers (`{colors.surface}` at `#09090B`, `{colors.surface-elevated}` at `#18181B`, `{colors.surface-code}` at `#1C1C1E`) and from the brand-color noise-glow rendered on hero blocks only.

## Colors

### Brand
- **Voltage Indigo** (`{colors.primary}` — `#2E1B9C`): The single brand color. Drives the grainy hero glow-blocks, the "Popular" pricing badge, the "Get started" CTA, and the terminal-window underlay. Never decoration — it always means "this is the moment to act, the moment to look, or the moment to feel the product."
- **Voltage Indigo Hover** (`{colors.primary-hover}` — `#3A1EAA`): One step lighter on the L axis. Used on `{component.button-brand-hover}` and on glow-block over-hover.
- **Voltage Periwinkle** (`{colors.link}` — `#556AF3`): A higher-luminance complement used exclusively for inline body links — "Open models from `$1/mo` with $10–40 in free credits." It is a sibling of the brand, not a second brand color; it never appears as a fill.

### Surface
- **Canvas** (`{colors.neutral}` — `#000000`): True black. The page floor. Used on the navbar, footer, announcement strip, and the body of every section.
- **Surface** (`{colors.surface}` — `#09090B`): A whisper-elevated zinc-950 used for cards on dense surfaces (pricing tier internals when nested inside dashed-bordered containers).
- **Surface Elevated** (`{colors.surface-elevated}` — `#18181B`): A second tonal layer for the secondary button and badge backgrounds.
- **Surface Code** (`{colors.surface-code}` — `#1C1C1E`): Reserved for inline code (`{component.code-inline}`) and certain dense feature cards where the content is code-flavored.
- **Noise Veil** (`{colors.noise-veil}` — `#0A0522`): The deep-violet undertone of the terminal window — a near-black with a 5% indigo bias that makes the macOS traffic dots feel like they sit inside the brand world.

### Text
- **On Surface** (`{colors.on-surface}` — `#FAFAFA`): Headlines, body copy, the most-tapped CTA pill text (when on a dark navbar), terminal output. Never pure white — pure white on pure black is harsh.
- **On Surface Muted** (`{colors.on-surface-muted}` — `#A1A1AA`): Sub-headlines, nav-link inactive state, body paragraph text under the headline, "Trusted by devs at teams you trust." Cleared at 8.1:1 against canvas — well past AA for normal text.
- **On Surface Dim** (`{colors.on-surface-dim}` — `#71717A`): Reserved for *large* captions only (≥18px) — fee-breakdown lines, footer legal copy, sub-numeral tags like `/month` next to `$1`. Below 18px this color fails AA, so the agent must never reach for it on body text.
- **On Pill Light** (`{colors.on-pill-light}` — `#18181B`): Near-black text used on the white pill button and the white "NEW" tag. Soft black, not pure black, to match Geist's optical weight on a light surface.
- **On Light** (`{colors.on-light}` — `#18181B`): Same hex, used as a role token when text sits over an amber or green dot caption (rare).
- **Primary Foreground** (`{colors.primary-foreground}` — `#FFFFFF`): Pure white text on Voltage Indigo. The only place pure white is allowed — the brand background needs the contrast peak.

### Borders & Status
- **Hairline** (`{colors.hairline}` — `#222225`): The dashed blueprint grid color. Also the 1px divider between pricing tiers, between hero hero-grid cells, and between footer columns.
- **Hairline Strong** (`{colors.hairline-strong}` — `#27272A`): The form-input outline and the inactive tab underline. One step heavier so it reads on a busy surface.
- **Traffic Red** (`{colors.traffic-red}` — `#F85149`): The leftmost macOS traffic-light dot. Also the error/destructive state in the wider system. Never for marketing.
- **Traffic Amber** (`{colors.traffic-amber}` — `#D1AA24`): The middle traffic-light dot and the system warning color. Never for marketing.
- **Traffic Green** (`{colors.traffic-green}` — `#22C55E`): The rightmost traffic-light dot and the success state. Never for marketing.
- **Pill Light** (`{colors.pill-light}` — `#FAFAFA`): The fill of the "Sign Up" / "Subscribe" pill. Same hex as `on-surface` because the system reuses the lightest neutral as a surface when the moment calls for inversion.

## Typography

### Font Family
The system runs **Geist** for everything narrative and UI, **Geist Mono** for code blocks, terminal output, the `//` comment-marker convention, and uppercase tag captions. There is no third typeface in active use; Noto Serif sits in the fallback chain for serif-italic emphasis in long-form copy but does not appear on the marketing surfaces.

- **Display & body:** `Geist`, fallback `system-ui, -apple-system, sans-serif`.
- **Code & tag captions:** `Geist Mono`, fallback `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace`.

### Hierarchy

| Token | Size | Weight | Line Height | Tracking | Use |
|---|---|---|---|---|---|
| `{typography.display-hero}` | 60px | 600 | 1.05 | -0.04em | Homepage h1 ("Command Code with your taste") |
| `{typography.display-numeric}` | 48px | 700 | 1.0 | -0.04em | Pricing page numerals (`$1`, `$100`) |
| `{typography.display-lg}` | 48px | 600 | 1.1 | -0.035em | Section h2 ("Every plan. Side by side.") |
| `{typography.display-md}` | 36px | 600 | 1.15 | -0.03em | "A plan for every kind of code. Pick yours." |
| `{typography.headline-md}` | 24px | 600 | 1.25 | -0.02em | Card heads ("Hello, command code.", "Better, together.") |
| `{typography.headline-sm}` | 18px | 600 | 1.35 | -0.015em | Feature block titles (`**Always learning.** Every accept...`) |
| `{typography.body-lg}` | 18px | 400 | 1.55 | -0.005em | Hero sub-headline ("The coding agent that does it all…") |
| `{typography.body-md}` | 16px | 400 | 1.5 | 0 | Default running text |
| `{typography.body-sm}` | 14px | 400 | 1.5 | 0 | Pricing card line items, footnotes |
| `{typography.label-md}` | 14px | 500 | 1.25 | 0 | Button text, nav links |
| `{typography.label-sm}` | 13px | 500 | 1.25 | 0 | Small UI labels |
| `{typography.tag-caps}` | 11px | 500 | 1.0 | 0.22em (Mono) | `// FOR INDIVIDUALS`, `POPULAR`, `+ NEW` |
| `{typography.comment-marker}` | 13px | 400 | 1.4 | 0 (Mono) | The standalone `//` glyph anchoring feature blocks |
| `{typography.code}` | 13px | 400 | 1.55 | 0 (Mono) | Terminal output, inline code |
| `{typography.caption}` | 12px | 400 | 1.4 | 0 | Footer legal, `/month` and `processing fee` tail labels |

### Principles
Display sits at the loud end (60px / 600) but stays restrained — there is exactly one 60px moment per page, and it almost always carries negative letter-spacing in the -0.03em to -0.04em range so it reads tight and architectural rather than airy. Numerals are the system's exception: `$1`, `$100`, `$200` on the pricing page run heavier (weight 700) than the prose headlines because the value claim *is* the headline. Everything else compresses to the 14–18px band — body copy is small by SaaS-marketing standards because the system trusts the dashed grid and whitespace for rhythm rather than typographic weight.

**Mono usage is structural, not decorative.** `Geist Mono` shows up for: (1) the `//` comment-marker prefix on section heads, (2) all-caps tag captions with 0.22em tracking, (3) inline code, (4) the terminal-window body. Never run prose copy in mono.

### Note on Font Substitutes
If Geist is unavailable, **Inter** is the closest substitute. Adjust tracking +0.005em on display sizes to compensate for Inter's slightly looser native tracking. For Geist Mono, **JetBrains Mono** or **IBM Plex Mono** transfer the developer-tool register cleanly.

## Layout

### Spacing System
- **Base unit:** 4px (with an 8px primary step).
- **Tokens:** `{spacing.xs}` 4px · `{spacing.sm}` 8px · `{spacing.md}` 12px · `{spacing.base}` 16px · `{spacing.lg}` 24px · `{spacing.xl}` 36px · `{spacing.2xl}` 64px · `{spacing.section}` 96px.
- **Section vertical padding:** `{spacing.section}` (96px) on every major page band. Generous on purpose — the dashed grid needs room to breathe.
- **Card internal padding:** `{spacing.lg}` (24px) on pricing cards, feature cards, and the terminal window. `{spacing.base}` (16px) on the navbar and announcement bar.
- **Gutters:** `{spacing.base}` (16px) between pricing tier cards in the desktop 4-column rail; `{spacing.lg}` (24px) inside footer column gutters; `{spacing.2xl}` (64px) between major hero-grid cells.

### Grid & Container
- **Max content width:** 1280px centered. Inside that, the hero uses a ~55/45 left-text / right-glow split, and the pricing page uses a 4-column rail of equal-width sharp-cornered tiers.
- **Blueprint grid overlay:** A 9-column × N-row dashed pattern drawn beneath the content using `border-style: dashed` at `{colors.hairline}` with `dash-length: 5px` and `dash-gap: 7px`. Corner crosshair "+" marks sit at the intersections of major cells (these are SVG decorations, not table borders).
- **Pricing rail:** 4 cards on desktop (Go / Pro / Max / Ultra), 2 cards on tablet, 1 card stacked on mobile. Featured tier ("Max") swaps the `{component.pricing-card}` for `{component.pricing-card-featured}`, which keeps the same sharp rectangle but inverts the CTA to `{component.button-brand}` (Voltage Indigo fill) and surfaces a `{component.badge-popular}` ribbon at the top.

### Whitespace Philosophy
The system gives major bands 96px of vertical breathing room — wider than typical SaaS marketing (64–80px). This is deliberate: the dashed blueprint grid needs visual room to register, and the developer-tool register feels mechanical, not editorial, if sections compress. Card-to-card spacing inside the pricing rail tightens to 16px so the rail still reads as a unit.

## Elevation & Depth

The system has **no `box-shadow` on body surfaces.** Depth is built from three sources, in priority order:

1. **Tonal layers.** The canvas (`{colors.neutral}` — `#000000`) sits underneath cards on `{colors.surface}` (`#09090B`), which sit underneath chrome on `{colors.surface-elevated}` (`#18181B`). The deltas are tiny (≤5 L*) but enough to register against pure black.
2. **Dashed-line containment.** Sharp-cornered cells are separated by 1px dashed `{colors.hairline}` lines rather than fills. This is the dominant containment strategy on the pricing page and the FAQ accordion.
3. **Brand-color noise-glow.** A radial Voltage Indigo (`{colors.primary}`) composited with `noise.webp` is used *only* on the hero's right-side stack of "skill blocks" to communicate energy and the product's central promise (taste-learning). It is not available for general card hover or focus states.

There are no shadow tiers because the canvas is black — shadows would be invisible. There is no light/dark mode toggle: this system is dark-only.

## Shapes

**Architectural sharpness with a single pill exception.** The default `--radius` is `0px`. Cards, pricing tiers, code blocks, the terminal window, badges, and dividers are all true rectangles. The exceptions, in order of frequency:

- `{rounded.full}` — used *only* on `{component.button-pill-primary}` (the inverse white pill) and on the three macOS traffic-light dots. The pill carries the single most-tapped action on each page; the dots are circular by macOS convention.
- `{rounded.md}` (4px) — used on the terminal window outer frame because true zero-radius on a chrome element with traffic dots reads as a screenshot bug.
- `{rounded.sm}` (2px) — used on `{component.code-inline}` so inline code visually separates from running prose.

Everywhere else — including the brand CTA, secondary buttons, badge tags, pricing cards, and feature blocks — corners are `{rounded.none}`. The system's visual signature is *sharp rectangle + one pill*. Do not introduce additional radii.

## Components

### Buttons

**`button-pill-primary`** — White fill (`{colors.pill-light}`) with near-black text (`{colors.on-pill-light}`), fully rounded (`{rounded.full}`), 16px horizontal padding, 36px height. The "Sign Up" button in the top navbar and the "Subscribe" CTA on the featured pricing card. The single inverse moment per surface.

**`button-pill-primary-hover`** — Background steps down one notch to `#E4E4E7` (zinc-200). No transform, no shadow.

**`button-brand`** — Voltage Indigo fill (`{colors.primary}`) with white text (`{colors.primary-foreground}`), sharp corners (`{rounded.none}`), 12px padding, 44px height. The "Get started" CTA on the Max pricing tier and the secondary "Read the launch announcement" link transformation when expanded.

**`button-brand-hover`** — Background lightens to `{colors.primary-hover}` (`#3A1EAA`).

**`button-secondary`** — Surface-elevated fill (`{colors.surface-elevated}` — `#18181B`) with on-surface text, sharp corners. Used for "Subscribe" on non-featured pricing tiers and for the "Reject" button on the cookie consent banner.

**`button-ghost`** — Transparent fill, on-surface text, sharp corners. Used for tertiary actions inside cards and for nav links in their expanded state.

### Navigation

**`navbar`** — Pure-black surface, 64px height, no bottom border (the dashed grid handles separation). The blocky "COMMANDCODE" wordmark sits flush left in a custom display geometry; six nav links (Docs, Features, About, Pricing, Contact) sit center-right in `{typography.label-md}` muted gray; a single `{component.button-pill-primary}` ("Sign Up") sits flush right.

**`nav-link`** — Muted gray (`{colors.on-surface-muted}`) at rest, transitions to `{colors.on-surface}` on hover and on active. There is no underline or pill on the active state; the only signal is the color shift.

**`announcement-bar`** — A 1-line strip beneath the navbar carrying flash content ("Command Code raises $5M • Read the launch announcement"). Sits on `{colors.neutral}`, text in `{colors.on-surface-muted}` at `{typography.body-sm}`. The announcement-link portion ("Read the launch announcement") is `{colors.on-surface}` with an underline.

### Cards

**`card`** — Pure-black or `{colors.surface}` fill, sharp corners, 24px padding, separated from neighbours by 1px dashed `{colors.hairline}` lines rather than borders. The default container for feature blocks, testimonials, and content cells inside the hero grid.

**`pricing-card`** — Same structure as `card` but with a defined internal layout: a stacked numeric (`$X`) + `/month` tail, a one-line tagline, a primary CTA (either `{component.button-secondary}` for non-featured tiers or `{component.button-pill-primary}` for the featured tier), and a "WHAT'S INCLUDED" feature list in `{typography.body-sm}`.

**`pricing-card-featured`** — Identical to `{component.pricing-card}` but the CTA is `{component.button-brand}` (Voltage Indigo fill, white text, sharp corners) and a `{component.badge-popular}` ribbon sits at the top edge.

### Badges & Tags

**`badge-tag`** — A flat rectangle (not a pill) with `{colors.surface-elevated}` fill and `{typography.tag-caps}` text in `Geist Mono` at 0.22em tracking. The `// FOR INDIVIDUALS` and `// COMPARE` section markers use this token, often paired with a leading `//` slash.

**`badge-popular`** — Voltage Indigo fill, white text, same flat rectangle and same `{typography.tag-caps}` styling. Reserved for the single most-prominent tier on the pricing page (currently "Max").

**`badge-new`** — White pill (`{colors.pill-light}`) with black text. The "+ NEW" tag on the Go pricing tier.

### Code & Terminal

**`terminal-window`** — A wide rectangle on `{colors.noise-veil}` (the deep-violet undertone, `#0A0522`) with `{rounded.md}` (4px) outer corners — the only place in the system where a card is rounded. A title bar at the top holds the three macOS traffic-light dots (`{component.traffic-dot-red}`, `{component.traffic-dot-amber}`, `{component.traffic-dot-green}`) and a path label (`~/project`) in `{typography.code}` muted.

**`code-inline`** — A short slice of `{colors.surface-code}` (`#1C1C1E`) fill with 4px horizontal padding and `{rounded.sm}` (2px) corners, wrapping a Geist Mono token inside running prose. Used for CLI commands like `npm link`, `npx taste pull`.

### Decoration

**`section-header-marker`** — The `//` glyph in `{typography.comment-marker}` (Geist Mono, muted gray) that prefixes feature blocks. Sits on its own line above the headline-sm of the block. This is the system's signature anchoring move — every body section opens with `//`.

**`stat-numeral`** — A bare numeric in `{typography.display-numeric}` (48px / 700) used for the "10×", "2×", "5×", "100+" stat block. The "×" multiplier glyph stays in the same weight; the trailing word ("faster", "quicker") drops to `{typography.body-md}` on a new line.

**`glow-block`** — A Voltage Indigo rectangle composited with `noise.webp` at low opacity to create a grainy bloom. Used exclusively for the hero's right-side skill stack. Never as a button or card background — it is decoration with intent, not a UI surface.

### Dividers & Inputs

**`divider-hairline`** — 1px dashed line at `{colors.hairline}` (`#222225`). The default separator between feature cells and between footer columns.

**`divider-strong`** — 1px solid line at `{colors.hairline-strong}` (`#27272A`). Used on the form-input outline and on inactive tab underlines where the dashed style would compete with input legibility.

**`input`** — Black fill, `{colors.hairline-strong}` 1px outline, sharp corners, 12px padding, 44px height. Stacked label in `{typography.label-sm}` above; placeholder in `{typography.body-md}` muted. On focus, the border thickens to 2px and the color flips to `{colors.on-surface}` — no glow, no ring.

### Footer

**`footer`** — Pure-black surface (matches the canvas — there is no contrast footer), 64px vertical padding, 3-column link list on desktop collapsing to 1 column on mobile. Column heads in `{typography.label-md}` on-surface; link rows in `{typography.body-sm}` muted. A bottom strip carries the copyright in `{typography.caption}` dim.

## Responsive Behavior

| Name | Width | Key Changes |
|---|---|---|
| Mobile | < 640px | Navbar collapses to logo + hamburger; nav links and the "Sign Up" pill move into a full-screen sheet. Hero text stacks above the glow blocks, and the glow stack reduces from 4-column to 2-column. Pricing rail goes 1-column stacked. Section padding compresses from `{spacing.section}` (96px) to `{spacing.2xl}` (64px). The dashed grid persists but the column count drops from 9 to 4. |
| Tablet | 640–1024px | Navbar keeps the full link row but `{component.button-pill-primary}` shrinks one notch. Hero stays in 2-column. Pricing rail becomes 2-column (Go + Pro on top row, Max + Ultra on bottom). Glow stack becomes 3-column. |
| Desktop | 1024–1440px | Full 9-column dashed grid, hero in 55/45 split, pricing rail in 4-column, glow stack at full 4-column. The canonical experience. |
| Wide | > 1440px | Content width caps at 1280px; the dashed grid continues to the viewport edges, but headlines and pricing tiers do not stretch beyond 1280px. |

### Touch Targets
- `{component.button-pill-primary}` is 36px tall but pad to 44px effective tap height with surrounding margin.
- `{component.button-brand}` is 44px — meets WCAG AAA at desktop and AA on mobile.
- Nav links pad to 44×44px effective tap target on mobile via inline padding.
- Traffic-light dots on the terminal window are 12px and are *not* interactive — they're decorative chrome.

### Collapsing Strategy
- The dashed blueprint grid reduces column count cleanly at each breakpoint (9 → 6 → 4) rather than reflowing.
- Pricing tiers drop columns one step at a time (4 → 2 → 1).
- Hero glow blocks stay in the same proportional arrangement but pack tighter on tablet.
- The announcement bar truncates the secondary clause ("Read the launch announcement") to a `→` chevron on mobile.

## Do's and Don'ts

- Do use Voltage Indigo (`{colors.primary}`) for exactly one moment per page — the hero glow, the featured pricing CTA, the brand badge. Pick the moment carefully.
- Don't use Voltage Indigo as a card background, a decorative tint, or a hover state on a non-brand button. It is voltage; voltage is rare.
- Do prefix every body-section head with a `//` comment marker in `Geist Mono` muted gray. It is the system's signature anchoring move.
- Don't introduce a third typeface. Geist + Geist Mono is the whole system.
- Do keep corner radii at `0px` on every interactive element except the pill button and the macOS traffic dots.
- Don't mix radii inside a single component group (e.g., a 4px pricing card next to a 0px pricing card). The visual signature is sharp rectangles, full stop.
- Do contain sections with 1px dashed `{colors.hairline}` lines, not shadows. The system has no shadow tier — depth lives in tonal layers and dashed-grid containment.
- Don't reach for `{colors.on-surface-dim}` (`#71717A`) for body text smaller than 18px — it fails WCAG AA below that size. Stick to `{colors.on-surface-muted}` (`#A1A1AA`) for body copy.
- Do pair every pricing numeral with `{typography.display-numeric}` (48px / 700) — money is the loudest type in the system. Subtitle the trailing `/month` in `{typography.caption}` dim so the numeral reads as the headline.
- Don't use traffic-light colors (`{colors.traffic-red}`, `{colors.traffic-amber}`, `{colors.traffic-green}`) for marketing or decoration. They are reserved for the macOS chrome dots and for system status meaning.
- Do honor 96px vertical section padding (`{spacing.section}`) on desktop. The dashed blueprint grid only registers when sections have room to breathe.
- Don't introduce a light mode. The brand is dark-only; light-mode tokens exist in the codebase for sub-routes but are not part of the marketing system.
