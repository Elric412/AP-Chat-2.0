---
version: alpha
name: Unkey
description: A precision dev-tool dark UI for an API control plane. Inky `#040406` canvas, near-white foreground, modest Inter display weights, JetBrains Mono for eyebrows and code. Sharp corners on structural surfaces (0px hairline borders), small radii on interactive elements (6–8px). A single white-on-ink primary CTA carries the action story; chartreuse, cyan, and indigo accents appear sparingly — marker-style highlights, status dots, and grain-texture pixels respectively.
colors:
  primary: "#FFFFFF"
  secondary: "#A1A1AA"
  tertiary: "#3B5BFF"
  ink: "#040406"
  neutral: "#040406"
  surface: "#09090B"
  surface-elevated: "#111114"
  surface-light: "#DCE5F2"
  on-surface: "#FFFFFF"
  on-light: "#040406"
  border: "#27272A"
  border-strong: "#464853"
  fg-strong: "#FFFFFF"
  fg-muted: "#A1A1AA"
  fg-subtle: "#E3E4E9"
  highlight: "#D7FF3F"
  on-highlight: "#040406"
  accent-cyan: "#22D3EE"
  accent-indigo: "#3B5BFF"
  focus-ring: "#A3C7FA"
  success: "#22C55E"
  warning: "#F59E0B"
  error: "#EF4444"

typography:
  display-hero:
    fontFamily: Inter
    fontSize: 4rem
    fontWeight: 400
    lineHeight: 1.05
    letterSpacing: -0.025em
  display-lg:
    fontFamily: Inter
    fontSize: 3rem
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: -0.02em
  headline-lg:
    fontFamily: Inter
    fontSize: 2.25rem
    fontWeight: 500
    lineHeight: 1.15
    letterSpacing: -0.02em
  headline-md:
    fontFamily: Inter
    fontSize: 1.5rem
    fontWeight: 500
    lineHeight: 1.25
    letterSpacing: -0.015em
  title-md:
    fontFamily: Inter
    fontSize: 1.125rem
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.01em
  body-lg:
    fontFamily: Inter
    fontSize: 1rem
    fontWeight: 400
    lineHeight: 1.6
  body-md:
    fontFamily: Inter
    fontSize: 0.9375rem
    fontWeight: 400
    lineHeight: 1.55
  body-sm:
    fontFamily: Inter
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.5
  label-md:
    fontFamily: Inter
    fontSize: 0.875rem
    fontWeight: 500
    lineHeight: 1.4
  label-sm:
    fontFamily: Inter
    fontSize: 0.8125rem
    fontWeight: 500
    lineHeight: 1.4
  nav-link:
    fontFamily: Inter
    fontSize: 0.875rem
    fontWeight: 500
    lineHeight: 1.25
  code:
    fontFamily: JetBrains Mono
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.6
  mono-eyebrow:
    fontFamily: JetBrains Mono
    fontSize: 0.75rem
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: 0.02em
  badge:
    fontFamily: JetBrains Mono
    fontSize: 0.6875rem
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: 0.04em

rounded:
  none: 0px
  xs: 4px
  sm: 6px
  md: 8px
  lg: 12px
  xl: 16px
  full: 9999px

spacing:
  xs: 4px
  sm: 8px
  md: 12px
  base: 16px
  lg: 24px
  xl: 32px
  2xl: 48px
  3xl: 64px
  section: 96px

components:
  button-primary:
    backgroundColor: "{colors.fg-strong}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: 8px 14px
    height: 36px
    typography: "{typography.label-md}"
  button-primary-hover:
    backgroundColor: "{colors.fg-subtle}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
  button-primary-disabled:
    backgroundColor: "{colors.fg-subtle}"
    textColor: "{colors.border-strong}"
    rounded: "{rounded.sm}"
  button-secondary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.sm}"
    padding: 8px 14px
    height: 36px
    typography: "{typography.label-md}"
  button-secondary-hover:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.sm}"
  button-ghost:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.sm}"
    padding: 8px 14px
    height: 36px
    typography: "{typography.label-md}"
  nav-button-light:
    backgroundColor: "{colors.fg-strong}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: 6px 12px
    height: 32px
    typography: "{typography.label-sm}"
  nav-button-dark:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.sm}"
    padding: 6px 12px
    height: 32px
    typography: "{typography.label-sm}"
  top-nav:
    backgroundColor: "{colors.fg-strong}"
    textColor: "{colors.ink}"
    height: 56px
    typography: "{typography.nav-link}"
  nav-link:
    backgroundColor: "{colors.fg-strong}"
    textColor: "{colors.ink}"
    typography: "{typography.nav-link}"
    padding: 8px 12px
  card:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.none}"
    padding: 24px
  card-elevated:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.lg}"
    padding: 24px
  feature-card:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.none}"
    padding: 24px
    typography: "{typography.body-sm}"
  product-mock:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.lg}"
    padding: 16px
  light-section:
    backgroundColor: "{colors.surface-light}"
    textColor: "{colors.on-light}"
    rounded: "{rounded.none}"
    padding: 64px
  eyebrow-mono:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.fg-muted}"
    typography: "{typography.mono-eyebrow}"
    padding: 0
  section-badge:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.fg-strong}"
    typography: "{typography.badge}"
    rounded: "{rounded.xs}"
    padding: 4px 8px
  highlight-mark:
    backgroundColor: "{colors.highlight}"
    textColor: "{colors.on-highlight}"
    rounded: "{rounded.none}"
    padding: 2px 4px
    typography: "{typography.display-lg}"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.sm}"
    padding: 8px 12px
    height: 36px
    typography: "{typography.body-sm}"
  code-block:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.md}"
    padding: 16px
    typography: "{typography.code}"
  chip-status-success:
    backgroundColor: "{colors.success}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xs}"
    padding: 2px 6px
    typography: "{typography.label-sm}"
  chip-status-warning:
    backgroundColor: "{colors.warning}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xs}"
    padding: 2px 6px
    typography: "{typography.label-sm}"
  chip-status-error:
    backgroundColor: "{colors.error}"
    textColor: "{colors.fg-strong}"
    rounded: "{rounded.xs}"
    padding: 2px 6px
    typography: "{typography.label-sm}"
  footer:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.fg-muted}"
    padding: 48px 32px
    typography: "{typography.body-sm}"
---

# Unkey

## Overview

Unkey is a developer platform for API key management, gateways, and observability — and the design speaks that audience in its first paragraph. The entire experience is anchored on a single inky canvas, `#040406`: not pure black, slightly blue-shifted and softer on the eye than the `#000` that beginner dark themes default to. White (`#FFFFFF`) carries every line of primary text and the entire top navigation, which inverts to a white plate — an unusual move that gives the global chrome the feel of a separate, almost terminal-style status bar floating above the product canvas.

Typography is dual-stack. **Inter** (served from Adobe Typekit) runs all narrative and UI text — display, headlines, body, labels, buttons. **JetBrains Mono** carries technical metadata: card eyebrows ("Branch Overview", "Manage API Keys"), code snippets, and the small status badges. Crucially, Inter display sizes sit at weight 400–500, not the heavy 700 you'd expect from an enterprise marketing site — the hero `The Developer Platform for Modern APIs` is huge but *unbolded*. The page trusts its noise-textured hero render, its embedded product UI screenshots, and its grain texture to carry visual weight, not typographic muscle.

The shape language is **engineered-sharp**. Most structural surfaces — cards, feature blocks, hairline-bordered grid cells — use a 0px corner radius with a 1px `#27272A` border. Buttons and inputs soften to a small 6–8px radius. Product mocks and elevated panels open up to 12px. There is essentially no pill shape and no full circle anywhere meaningful — the system is deliberately rectilinear, signaling precision and infrastructure rather than friendliness.

A single voltage of action drives the page: **white-on-ink primary buttons** ("Start for free", "Sign Up"). Three accents appear only in tightly scoped roles — a high-vis chartreuse (`#D7FF3F`) marker highlight that underlines exactly one phrase on the page ("access and traffic"); a cyan-teal dot (`#22D3EE`) that sits inside the small section-badge chips ("BUILD & DEPLOY"); and a saturated indigo (`#3B5BFF`) that surfaces only as a few tiny pixel-grain squares scattered through the hero noise texture. Each accent gets *one* job, and the system is unforgiving about reuse.

**Key Characteristics:**
- Canvas: `{colors.ink}` (#040406) — warmer-than-black, the floor of nearly every section.
- Inverted top navigation: a white plate that sits above the canvas, with logo, links, and small dark CTAs (`{component.nav-button-dark}`).
- Type stack: Inter for narrative and UI; JetBrains Mono for eyebrows, code, and badges. Display weights stay light (400–500).
- Corner discipline: hairline cards at 0px, buttons at 6px, code blocks at 8px, product mocks at 12px.
- One action color: white. The primary CTA is the only consistently filled non-canvas surface.
- Three scoped accents: chartreuse highlight, cyan badge dot, indigo grain pixels. Each used at most once per section.
- Noise + grain hero: a textured, almost cyber/photogrammetric image carries the top of the page rather than a stock illustration or gradient.

## Colors

### Brand & Foreground
- **Foreground / Primary (`{colors.primary}` — #FFFFFF):** Pure white. Carries every line of body and display text on the dark canvas, the logo on the top nav (inverted), and the primary CTA fill. The single most-used pixel in the system.
- **Subtle Foreground (`{colors.fg-subtle}` — #E3E4E9):** Used on disabled buttons and hover states where the primary white needs to dim one notch without losing legibility.
- **Muted Foreground (`{colors.fg-muted}` — #A1A1AA):** Mono eyebrows ("Branch Overview"), secondary captions, footer text. Reads as supportive — never carries meaning alone.

### Surface
- **Ink / Background (`{colors.ink}` — #040406):** The default canvas. Used everywhere except the top nav and the one light section.
- **Surface (`{colors.surface}` — #09090B):** A barely-perceptible tonal step up from ink, used inside code blocks and elevated product mocks to separate them from the canvas.
- **Surface Elevated (`{colors.surface-elevated}` — #111114):** A second tonal step for popovers and floating panels where the differentiation against `surface` needs to read.
- **Surface Light (`{colors.surface-light}` — #DCE5F2):** A single pale icy-blue background appears mid-page as a deliberate palette inversion — the only break from the dark canvas in the entire flow. It signals an editorial "pause" between dense product sections.

### Borders & Lines
- **Border (`{colors.border}` — #27272A):** The 1px hairline that defines every card edge, every grid cell, every divider. The single most important non-text token in the system — the system's visual structure depends on it.
- **Border Strong (`{colors.border-strong}` — #464853):** Heavier strokes on disabled controls and switch tracks. Non-text UI use — does not need to pass body-text contrast.

### Accents (scoped, single-use)
- **Highlight (`{colors.highlight}` — #D7FF3F):** A bright chartreuse used as a `<mark>`-style background behind the phrase "access and traffic" in the second-section headline. This is the brand's only true editorial flourish — a deliberate yellow-marker moment that signals what Unkey actually does. Never use it for buttons, icons, or borders.
- **Accent Cyan (`{colors.accent-cyan}` — #22D3EE):** The teal dot that sits to the left of every section-eyebrow badge ("BUILD & DEPLOY", "GATEWAY", "OBSERVE"). Functions as a status-indicator analog — reads as "section live" rather than carrying brand identity.
- **Accent Indigo / Tertiary (`{colors.tertiary}` — #3B5BFF):** The saturated indigo blue that appears only as small pixel-grain squares scattered through the hero noise texture and as the GitHub stat-button glyph hue. Used at single-digit pixel sizes — never as a fill.

### Semantic
- **Focus Ring (`{colors.focus-ring}` — #A3C7FA):** A light periwinkle that draws the 2px focus ring around any focused interactive element. Extracted directly from Unkey's CSS focus-visible block; chosen to clear AA against `#040406` (11.8:1).
- **Success (`{colors.success}` — #22C55E):** Reserved for status chips where status is the point. Never decorative.
- **Warning (`{colors.warning}` — #F59E0B):** Soft amber, only inside chips and inline warnings.
- **Error (`{colors.error}` — #EF4444):** Form validation and destructive-action chips. Distinct from the indigo tertiary so it never reads as a generic accent.

## Typography

### Font families

Two faces, each with a fixed job:

- **Inter** (Adobe Typekit / Google Fonts) — all narrative and UI. Display, headlines, body, labels, buttons, navigation. Inter's neo-grotesque proportions and tight tracking match a tool aesthetic without leaning corporate.
- **JetBrains Mono** (Google Fonts) — all monospace work: card eyebrows, code blocks, status badges, technical metadata. Chosen over Geist Mono or IBM Plex Mono for its slightly heavier vertical strokes that read at small sizes on dark backgrounds.

The site loads both via Typekit (`use.typekit.net/tcb4uyw.css`) and ships them self-hosted as `.woff2` for the critical path. If neither face is available, the recommended fallbacks are:

- Inter → `ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`
- JetBrains Mono → `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace`

### Hierarchy

| Token | Size | Weight | Line Height | Letter Spacing | Use |
|---|---|---|---|---|---|
| `{typography.display-hero}` | 64px | 400 | 1.05 | -0.025em | Homepage hero (`The Developer Platform for Modern APIs`) |
| `{typography.display-lg}` | 48px | 400 | 1.1 | -0.02em | Section headlines (`Unify your fragmented API stack…`) |
| `{typography.headline-lg}` | 36px | 500 | 1.15 | -0.02em | Sub-section heads (`Deploy in minutes. Roll back in seconds.`) |
| `{typography.headline-md}` | 24px | 500 | 1.25 | -0.015em | Feature block titles (`High availability`) |
| `{typography.title-md}` | 18px | 600 | 1.35 | -0.01em | Card titles inside the 4-up grid (`Faster to ship.`) |
| `{typography.body-lg}` | 16px | 400 | 1.6 | 0 | Hero subhead, long-form running text |
| `{typography.body-md}` | 15px | 400 | 1.55 | 0 | Feature descriptions, default running-text |
| `{typography.body-sm}` | 14px | 400 | 1.5 | 0 | Card meta, captions, footer links |
| `{typography.label-md}` | 14px | 500 | 1.4 | 0 | Primary CTA labels |
| `{typography.label-sm}` | 13px | 500 | 1.4 | 0 | Small nav CTAs (Login / Sign Up) |
| `{typography.nav-link}` | 14px | 500 | 1.25 | 0 | Top-nav text links (Resources, Pricing, Docs) |
| `{typography.code}` | 13px | 400 | 1.6 | 0 | Code blocks, JSON snippets in hero, terminal output |
| `{typography.mono-eyebrow}` | 12px | 400 | 1.4 | 0.02em | Card eyebrow labels (`Branch Overview`, `Manage API Keys`) |
| `{typography.badge}` | 11px | 500 | 1.2 | 0.04em | Section-badge labels (`BUILD & DEPLOY`) — uppercase |

### Principles

Unkey's most distinctive typographic move is **light display weight**. The hero at 64px / weight 400 would feel under-confident on a typical SaaS marketing page. Here it works because the noise-textured hero render and the embedded product UI carry the visual heft — the type doesn't need to shout. Reach for weight 600 only on small title-md cards, where the type is doing the work alone.

The second distinctive move is **JetBrains Mono for eyebrows**. Card titles inside feature grids ("Branch Overview", "Manage API Keys", "Control Plane", "Usage 30 Days") run in mono — a strong genre signal that this is an infrastructure product, not a consumer one. Use mono only for these eyebrow labels, code, and the small uppercase section badges. Never use it for body copy or buttons.

Letter-spacing is negative on display sizes (-0.025em → -0.015em) and zero on body. The badge token uses positive tracking (0.04em) when uppercase — small caps at this size need the breathing room.

## Layout

### Spacing scale
- **Base unit:** 4px. The Unkey CSS uses `--spacing: 0.25rem` (4px) directly, so every spacing token snaps to that grid.
- **Tokens:** `{spacing.xs}` 4px · `{spacing.sm}` 8px · `{spacing.md}` 12px · `{spacing.base}` 16px · `{spacing.lg}` 24px · `{spacing.xl}` 32px · `{spacing.2xl}` 48px · `{spacing.3xl}` 64px · `{spacing.section}` 96px.
- **Section padding (vertical):** `{spacing.section}` (96px) between top-level marketing bands. The system breathes more than a typical dense dashboard but less than a luxury editorial site.
- **Card internal padding:** `{spacing.lg}` (24px) is the default for feature cards and product mocks. Tight 4-up grids drop to `{spacing.base}` (16px) when card density matters more than air.
- **Gutters:** `{spacing.lg}` (24px) between grid cards at desktop; `{spacing.base}` (16px) inside dense product-mock toolbars.

### Grid & container
- **Max content width:** `--container-7xl` (1280px / 80rem) for the bulk of marketing surfaces; `--container-5xl` (1024px / 64rem) for long-form documentation; `--spacing-content` (1536px / 96rem) for full-bleed hero sections.
- **4-up feature grid:** the signature layout — four equal cells separated by hairline 1px `{colors.border}` rulings on both axes, no card backgrounds, no shadows. The hairlines do all the structural work.
- **2-up "feature pair":** large mock on one side, headline + bullet list on the other. Switches sides every other section so the page never feels symmetric.
- **3-up logo strip:** the customer-logo band ("Fireworks AI · Cal.com · Mintlify · Symbolica · BlindPay · Magic Patterns · Plain") uses equal-spaced inline-flex with logos rendered as flat monochrome glyphs in `{colors.fg-muted}`.

### Whitespace philosophy

Unkey gives top-level sections 96px of vertical breathing room but lets the 4-up card grids compress to 0px gutters with hairline dividers — the resulting density signals "lots of capability per square inch" without feeling cluttered. The contrast between airy section padding and dense card grids is deliberate: it gives the page a rhythm of *open / tight / open / tight* that reads as confident and product-led.

The one **light section** mid-page (a single icy `#DCE5F2` band) intentionally breaks the dark rhythm at exactly one point on the scroll — like a paragraph break in a long-form essay. Don't add a second light section without a structural reason; the visual surprise depends on it being singular.

## Elevation & Depth

The system has **almost no shadow**. Depth is carried by three complementary mechanisms:

1. **Hairline borders.** A 1px `{colors.border}` (#27272A) stroke defines every card, every grid cell, every divider. This is the dominant elevation mechanism — surfaces don't lift off the canvas; they're *drawn* onto it.
2. **Tonal layers.** Three discrete tones: `{colors.ink}` (canvas) → `{colors.surface}` (#09090B, panels and code blocks) → `{colors.surface-elevated}` (#111114, popovers). The steps are deliberately small so the layers read as *materially the same surface* at different depths, not as different surface types.
3. **Noise & grain texture.** The hero and footer use a heavy photogrammetric noise overlay that creates a tactile depth field — almost like looking at concrete or eroded film grain. This is the system's only "decorative" depth move and it's reserved for full-bleed image regions, never for component surfaces.

There are **no drop shadows on cards** anywhere in the marketing flow. The single permissible elevation lift is on the inverted top-nav surface, which sits one z-step above the dark canvas — implemented via the contrast jump (white plate over ink canvas), not via a shadow.

Modal scrim, when needed, should be `#040406` rendered at 70% opacity — the same canvas color, just used as a translucent veil so the underlying texture is still faintly visible.

## Shapes

**Engineered rectilinearity.** The system tells you it's an infrastructure product in its corners alone.

- **Cards, grids, dividers, the light section, the footer:** `{rounded.none}` (0px). The hairline border defines the edge; the corner is sharp.
- **Buttons, inputs, nav CTAs:** `{rounded.sm}` (6px). Just enough softness to read as interactive without losing the precision aesthetic.
- **Status chips, small badges:** `{rounded.xs}` (4px). Subtler than buttons — chips are signaling tokens, not interactive surfaces.
- **Code blocks, terminal panels:** `{rounded.md}` (8px). Code regions get one extra notch of softness to differentiate them from the structural cards around them.
- **Product mocks, elevated cards:** `{rounded.lg}` (12px). The "this is a screen capture / app preview" tier — distinctly rounder than the marketing scaffolding around them.

Never use `{rounded.full}` for buttons. Never use it for chips. The only acceptable use of `{rounded.full}` is on tiny status dots (4–8px circles), if you need them — they're not part of the documented system, and you should question the need before reaching for one.

## Components

### Top Navigation

**`top-nav`** — A 56px-tall **white plate** that sits above the dark canvas. This is the single most distinctive structural choice in the system — most dark-themed dev sites use a dark nav; Unkey inverts. The logo (a wordmark in `{colors.ink}`) sits flush left, primary product links (Resources / Pricing / Docs) sit center-right in `{typography.nav-link}` ink, and on the far right a `{component.nav-button-dark}` (a small dark-on-white pill carrying GitHub star count) plus a `{component.nav-button-light}` Login and `{component.nav-button-dark}` Sign Up cap the bar.

**`nav-link`** — Plain ink text on the white plate. No underline, no hover surface; just an opacity drop on hover.

### Buttons

**`button-primary`** — White fill, ink text, 6px radius (`{rounded.sm}`), 8×14px padding, 36px height. The "Start for free" CTA. The only consistently filled non-canvas surface in the system. Use exactly one per visible section.

**`button-secondary`** — Ink fill with a 1px `{colors.border}` outline, white text. The "View on GitHub" CTA. Lives next to the primary; never appears alone.

**`button-ghost`** — Identical to secondary but without the border — used for tertiary actions where even the hairline outline would compete with the surrounding card border. Cursor pointer; opacity drops on hover.

**`nav-button-light`** / **`nav-button-dark`** — The small (32px) nav-bar variants. The dark variant carries an ink fill with white text and a 1px white-tinted border so it reads on the white nav plate. The light variant is the inverse.

### Cards & Surfaces

**`card`** — The signature surface: an ink-fill rectangle with a 1px `{colors.border}` hairline outline, 0 radius, 24px padding. Holds an eyebrow (`{component.eyebrow-mono}`) at the top, a product visualization mid-card, and a bold title + description at the bottom in `{typography.title-md}` and `{typography.body-sm}`.

**`feature-card`** — The 4-up grid variant of `card`. Identical visual treatment, but cards share their edge hairlines (no double-stroke between adjacent cells).

**`card-elevated`** — A rare tonal-step-up variant used inside the embedded product mocks. `{colors.surface}` fill, 12px radius (`{rounded.lg}`), 24px padding. Distinguishes the product UI from the marketing scaffolding around it.

**`product-mock`** — Embedded screenshots of the actual Unkey dashboard, framed with a 12px outer radius and a 1px `{colors.border}` outline. The "demonstration" tier of surface — what makes the page feel product-led rather than illustration-led.

### Mono Eyebrows & Badges

**`eyebrow-mono`** — Tiny 12px JetBrains Mono labels in `{colors.fg-muted}` that sit at the top of every feature card. Examples: `Branch Overview`, `Manage API Keys`, `Control Plane`, `Usage 30 Days`. No background, no border — they're text-only signals. **This is the most "Unkey" component in the system** — using mono eyebrows on cards is the single fastest way to make a UI feel like an Unkey UI.

**`section-badge`** — Small dark pills carrying a `{colors.accent-cyan}` leading dot plus an uppercase JetBrains Mono label (`BUILD & DEPLOY`, `GATEWAY`, `OBSERVE`). 4px radius, 4×8px padding. Anchored top-left of major page sections — they function as section IDs, not status indicators.

### Inline Highlight

**`highlight-mark`** — A bright chartreuse `<mark>` rendered behind a single phrase inside a display heading. 0 radius (sharp edges, like a highlighter), 2×4px padding around the inner text. There is **exactly one** of these on the page (under "access and traffic"). The rule: at most one highlight-mark per page. Multiple uses kill the surprise.

### Inputs

**`input`** — `{colors.surface}` fill (a tonal step up from canvas so the field reads as recessed), 1px `{colors.border}` outline, 6px radius, 8×12px padding, 36px height. On focus, the border thickens to 2px and shifts to `{colors.focus-ring}` (#A3C7FA) — no glow, no inner shadow.

### Code & Terminals

**`code-block`** — `{colors.surface}` fill, 8px radius, 16px padding, JetBrains Mono at 13px / 1.6 line height. Used for JSON snippets in the hero ("namespace": "demo.global"), inline curl commands, and any technical excerpt. Syntax color tokens are not formalized in the marketing system; inside the product, the editor uses a separate Shiki-derived palette.

### Status Chips

**`chip-status-success`** / **`chip-status-warning`** / **`chip-status-error`** — Solid-fill tiny chips, 4px radius, 2×6px padding. Used only inside the embedded product mocks. They follow Unkey's product UI conventions, not the marketing palette — solid fills, ink-on-color text, no borders. **Use them only when the status is the point.**

### Footer

**`footer`** — Ink-fill, no top border (lets the bleed into the canvas read as continuous), 48×32px padding. Three columns of `{typography.body-sm}` links in `{colors.fg-muted}`, headed by `{typography.label-sm}` labels in `{colors.fg-strong}`. A grain-texture overlay carries the bottom edge — the only place outside the hero where the texture surface appears.

## Responsive Behavior

| Name | Width | Key Changes |
|---|---|---|
| Mobile | < 640px (`--breakpoint-sm`) | Top nav collapses to logo + hamburger; product links and CTAs hide behind a sheet. The 4-up feature grid stacks to 1-up; the 2-up feature pair stacks to single-column. Section padding compresses from 96px to 48px. Hero type drops from 64px to ~40px. |
| Tablet | 640–1024px | Top nav keeps product links but moves auth CTAs into a "More" menu. The 4-up grid drops to 2-up. The 2-up feature pair stays 2-up but balances width 50/50 instead of the desktop's 60/40 split. |
| Desktop | 1024–1280px | Full top nav. 4-up grid at full width. The 2-up feature pair switches to 60/40 (mock dominant) or 40/60 (copy dominant) per section. Section padding at 96px. |
| Wide | > 1280px | Content width caps at 1280px (`--container-7xl`); the noise-textured hero allows full bleed up to `--spacing-content` (1536px) before capping. Gutters absorb additional width. |

### Touch Targets
- Primary CTAs at 36px height — borderline for AAA. Compensate with at least 12px horizontal padding so the total tap region clears 44×44px in practice.
- Top-nav CTAs at 32px height — only acceptable because they sit on a wide non-tappable plate that provides surrounding margin.
- Section badges are decorative (not tappable) and are exempt from touch-target minimums.

### Collapsing Strategy
- The white top nav stays white at every breakpoint. Inverting to dark on mobile would break the brand signature.
- The mono eyebrow inside cards stays at 12px at every breakpoint — never shrink it; if it doesn't fit, the card padding needs to give.
- The highlight-mark phrase stays on its own visual line when possible — wrap the highlight as a single inline-block at the line break.
- The mid-page light section keeps its `{colors.surface-light}` background at every breakpoint; it never inverts back to dark on mobile.

## Do's and Don'ts

- **Do** reserve the white primary CTA for exactly one action per visible section. Two whites compete.
- **Don't** use weight 700 on display headlines. The system intentionally runs Inter at 400–500 across display sizes; bolder weights make the page feel like a generic SaaS template.
- **Do** put a JetBrains Mono eyebrow at the top of every feature card. It's the single fastest way to make a card read as Unkey.
- **Don't** introduce a second `highlight-mark` on the same page. The chartreuse marker only works because there's exactly one of them.
- **Do** prefer 1px `{colors.border}` hairlines over shadows for separation. The whole system reads "engineered" because nothing lifts off the canvas with a soft drop shadow.
- **Don't** round structural surfaces. Feature cards and grid cells are 0px radius — the hairline border defines the edge, and rounding it makes the system look softer than the brand intends.
- **Do** keep the top nav inverted to white. The white-plate-over-dark-canvas is the single most distinctive structural move in the brand — don't "dark-mode" it for consistency.
- **Don't** use the indigo `{colors.tertiary}` as a fill. It's a grain-texture pixel accent, not a button color. White-on-ink is the action story.
- **Do** snap every padding decision to the 4px scale (`{spacing.xs}` through `{spacing.section}`). If you need 13px, the answer is 12px (`{spacing.md}`) or 16px (`{spacing.base}`).
- **Don't** mix Inter and JetBrains Mono in the same component. Eyebrow is mono, title is sans — never the reverse.
- **Do** allow the noise-texture hero to bleed full-width on desktop. The texture is a brand-defining asset; cropping or boxing it kills the cinematic feel.
- **Don't** use status chips outside embedded product mocks. They're product-UI tokens; in marketing copy they read as Datadog screenshots rather than as Unkey design.
- **Do** meet WCAG AA contrast (4.5:1 normal, 3:1 large) for every text-on-surface pair. Every component pair in this file clears AA; many clear AAA. Hold the line.
- **Don't** introduce a second light-background section. The one icy-blue band mid-page works because it's the only visual breath in a long dark scroll — adding a second one destroys the rhythm.
