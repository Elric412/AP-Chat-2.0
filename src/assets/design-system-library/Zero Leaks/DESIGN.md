---
version: alpha
name: Zero Leaks
description: An engineering-blueprint dark system for an AI security product — a near-pure-black canvas framed by a 1px hairline grid, Geist for UI and Geist Mono for telemetry, with a single tri-stop sunrise gradient rationed to one bottom-of-page CTA glow. Primary actions are a white-on-black pill; the rest of the page is a 95%-black architectural drawing.

colors:
  primary: "#FFFFFF"
  primary-hover: "#E0E0E0"
  on-primary: "#030303"
  canvas: "#030303"
  surface: "#080808"
  surface-elevated: "#0A0A0A"
  surface-card: "#191919"
  badge-bg: "#FFFFFF0D"
  stroke: "#141414"
  stroke-soft: "#FFFFFF0F"
  ink: "#FFFFFF"
  subtext: "#7A7A7A"
  muted: "#B8B8B8"
  muted-soft: "#FFFFFF7A"
  critical: "#FB2C36"
  high: "#EE7E00"
  success: "#00C758"
  info: "#3080FF"
  hero-gradient-start: "#FF4458"
  hero-gradient-mid: "#FFA933"
  hero-gradient-end: "#0093FF"

typography:
  display-xl:
    fontFamily: Lausanne
    fontSize: 64px
    fontWeight: 500
    lineHeight: 1.05
    letterSpacing: -0.02em
  display-lg:
    fontFamily: Lausanne
    fontSize: 48px
    fontWeight: 500
    lineHeight: 1.1
    letterSpacing: -0.02em
  display-md:
    fontFamily: Lausanne
    fontSize: 40px
    fontWeight: 500
    lineHeight: 1.15
    letterSpacing: -0.02em
  display-sm:
    fontFamily: Lausanne
    fontSize: 32px
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: -0.02em
  title-lg:
    fontFamily: GeistSans
    fontSize: 20px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: -0.024em
  title-md:
    fontFamily: GeistSans
    fontSize: 18px
    fontWeight: 400
    lineHeight: 1.33
    letterSpacing: -0.01em
  title-sm:
    fontFamily: GeistSans
    fontSize: 16px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: -0.024em
  price:
    fontFamily: Lausanne
    fontSize: 40px
    fontWeight: 400
    lineHeight: 1.2
    letterSpacing: -0.02em
  body-md:
    fontFamily: GeistSans
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: 0em
  body-sm:
    fontFamily: GeistSans
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.43
    letterSpacing: -0.01em
  caption:
    fontFamily: GeistSans
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.33
    letterSpacing: 0em
  nav-link:
    fontFamily: GeistSans
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1
    letterSpacing: 0em
  button-md:
    fontFamily: GeistSans
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: 0em
  badge:
    fontFamily: GeistSans
    fontSize: 12px
    fontWeight: 300
    lineHeight: 1.33
    letterSpacing: 0em
  code:
    fontFamily: GeistMono
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: 0em
  decorative:
    fontFamily: FigmaHand
    fontSize: 16px
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: 0em

rounded:
  none: 0px
  xs: 4px
  sm: 6px
  md: 8px
  lg: 12px
  xl: 16px
  full: 9999px

spacing:
  xxs: 2px
  xs: 4px
  sm: 8px
  md: 12px
  base: 16px
  lg: 24px
  xl: 32px
  xxl: 48px
  section: 80px
  rail: 26px

components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.button-md}"
    rounded: "{rounded.sm}"
    padding: 8px 20px
    height: 36px
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.sm}"
  button-primary-active:
    backgroundColor: "{colors.primary-hover}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.sm}"
  button-secondary:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.button-md}"
    rounded: "{rounded.sm}"
    padding: 8px 20px
    height: 36px
  button-secondary-hover:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
  button-pill-outline:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.button-md}"
    rounded: "{rounded.full}"
    padding: 8px 16px
    height: 36px
  button-ghost:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.subtext}"
    typography: "{typography.button-md}"
    rounded: "{rounded.sm}"
    padding: 8px 8px
  badge-pill:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.ink}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: 6px 12px
  badge-section-label:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.muted-soft}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: 6px 12px
  top-nav:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.nav-link}"
    height: 72px
  nav-link-active:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.nav-link}"
  nav-link-inactive:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.subtext}"
    typography: "{typography.nav-link}"
  section-frame:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
  card-feature:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.none}"
    padding: 32px
  card-pricing:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.none}"
    padding: 24px
  card-pricing-popular:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.none}"
    padding: 24px
  card-dashboard:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.md}"
    padding: 24px
  terminal-block:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.code}"
    rounded: "{rounded.md}"
    padding: 20px
  code-line:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.muted}"
    typography: "{typography.code}"
    padding: 6px 0
  severity-critical:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.critical}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: 2px 8px
  severity-high:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.high}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: 2px 8px
  severity-low:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.subtext}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: 2px 8px
  stat-pill-up:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.success}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: 2px 8px
  stat-pill-down:
    backgroundColor: "{colors.badge-bg}"
    textColor: "{colors.critical}"
    typography: "{typography.caption}"
    rounded: "{rounded.full}"
    padding: 2px 8px
  sidebar-item-active:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.ink}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.sm}"
    padding: 8px 12px
  sidebar-item-inactive:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.subtext}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.sm}"
    padding: 8px 12px
  faq-row:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.title-md}"
    rounded: "{rounded.none}"
    padding: 20px 0
  cta-spotlight:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink}"
    typography: "{typography.display-md}"
    rounded: "{rounded.lg}"
    padding: 80px 32px
  text-input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.sm}"
    padding: 10px 12px
    height: 40px
  footer:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.subtext}"
    typography: "{typography.body-sm}"
    padding: 48px 32px
  grid-corner-cap:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.md}"
    size: 26px
---

# Zero Leaks

## Overview

Zero Leaks is the design language of an AI red-team product — it has to look like a tool you'd run before launching to production, not a marketing site. The system reads as **an engineering blueprint rendered in pure black ink**: the page is a near-black canvas (`{colors.canvas}` — #030303, not pure #000 because pure black flares on OLED), framed at every section boundary by a 1px hairline grid in `{colors.stroke}` (#141414) with tiny `{rounded.md}` corner-cap squares at each intersection. That hairline grid is the **single most recognizable element** of the brand — strip away every component and the grid alone still signals "ZeroLeaks." The architectural-drawing metaphor is the entire visual thesis.

Type is monoculture **Geist** (sans + mono) for UI, with **Lausanne** carrying the display-scale headlines and **GeistMono** carrying all telemetry, code samples, log lines, and price numerals. There is one decorative typeface, **FigmaHand**, reserved for sparing handwritten annotations — think Figma comments on a blueprint, not body copy. The voice is restrained: nav and body text default to **subtext gray** (`{colors.subtext}` — #7A7A7A), and the eye is allowed to rest on the empty black canvas for entire sections at a time.

There is **no single brand voltage** in the conventional sense. The "ZeroLeaks color" is *the absence of color* — black, hairline gray, white type. Color appears in exactly three controlled places: (1) the **tri-stop sunrise gradient** (`{colors.hero-gradient-start}` → `{colors.hero-gradient-mid}` → `{colors.hero-gradient-end}`) rationed to the single bottom-of-page CTA spotlight; (2) **semantic severity** chips on the terminal log preview (critical-red, high-amber, success-green); and (3) **delta pills** in the dashboard preview (+10% green / −4% red). The primary CTA itself is **white-on-black** (`{component.button-primary}`) — pure contrast, no chroma — which leaves the gradient free to be the sole emotional peak at the bottom of the page.

**Key Characteristics:**
- Pure architectural canvas: `{colors.canvas}` (#030303) with a 1px hairline grid in `{colors.stroke}` (#141414). The grid is non-decorative — it carries the visual hierarchy.
- Tonal stack instead of shadows: depth comes from layering `{colors.canvas}` → `{colors.surface}` → `{colors.surface-elevated}` → `{colors.surface-card}`. No `box-shadow` anywhere in the system.
- Geist monoculture: every label, button, paragraph, and number renders in `GeistSans` or `GeistMono`. Lausanne enters only at display sizes (≥32px).
- White-on-black primary CTA (`{component.button-primary}`): the trial / sign-up / "New scan" buttons are pure white pills with `{colors.on-primary}` (#030303) labels. Maximum contrast, zero chroma — gradient is held in reserve.
- Single gradient deployment: `{colors.hero-gradient-start}` → `{colors.hero-gradient-mid}` → `{colors.hero-gradient-end}` appears exclusively as a radial spotlight on `{component.cta-spotlight}` at the foot of the page. Using it anywhere else cheapens the moment.
- Pill-shaped section labels: every section above the H2 is anchored by a `{component.badge-section-label}` — small rounded-full chip in `{colors.badge-bg}` with `{colors.muted-soft}` text ("Open Source", "How It Works", "Why ZeroLeaks", "Pricing", "FAQ"). These read as drawing-sheet titles.
- Severity is the only semantic color: `{colors.critical}` (#FB2C36) and `{colors.high}` (#EE7E00) appear strictly inside `{component.severity-critical}` / `{component.severity-high}` chips on the terminal-log preview. They never appear in nav, marketing copy, or buttons.
- Max content width: 1150px (`{spacing.section}` rail). Generous outside gutters; the grid corner-caps anchor the rail at every section join.

## Colors

### Canvas & Surface
- **Canvas** (`{colors.canvas}` — #030303): The page floor. Not pure black; very deliberately raised three points to soften OLED bloom and let the hairline grid read crisply against it.
- **Surface** (`{colors.surface}` — #080808): The terminal/log card surface and any first elevation step.
- **Surface Elevated** (`{colors.surface-elevated}` — #0A0A0A): Sidebar items in the dashboard preview, hovered table rows, and any second-step elevation.
- **Surface Card** (`{colors.surface-card}` — #191919): The third elevation step, reserved for popovers, dropdowns, and modal cards in the product UI.
- **Badge Background** (`{colors.badge-bg}` — #FFFFFF0D — white at 5% alpha): The translucent fill behind every pill-shaped section label and severity chip. Because it's alpha-on-canvas, it shifts subtly when the canvas changes.

### Strokes
- **Stroke** (`{colors.stroke}` — #141414): The 1px hairline that draws the entire system — every section frame, every pricing-tier divider, every dashboard cell border, the header underline. This token is used more than any other.
- **Stroke Soft** (`{colors.stroke-soft}` — #FFFFFF0F — white at 6% alpha): A translucent variant used inside elevated surfaces where the hard `{colors.stroke}` would over-contrast.

### Text
- **Ink** (`{colors.ink}` — #FFFFFF): Pure white. Used for h1, h2, primary stats (the "48", "65%", "$35", "$299" numerics), active nav links, and primary CTA labels.
- **Subtext** (`{colors.subtext}` — #7A7A7A): The dominant running-text color — body paragraphs, inactive nav links, feature-card descriptions, pricing-tier feature bullets, footer links. The site is **subtext-first**: most copy is gray, not white, which forces every white headline to feel important.
- **Muted** (`{colors.muted}` — #B8B8B8): A slightly brighter step between subtext and ink — used for secondary copy that still needs to compete with the canvas (e.g., the dashboard preview's row labels).
- **Muted Soft** (`{colors.muted-soft}` — #FFFFFF7A — white at 48% alpha): Specifically used inside `{component.badge-section-label}` for the section-label text ("Pricing", "Open Source"). The alpha lets the canvas show through and matches the badge background's translucent treatment.
- **On Primary** (`{colors.on-primary}` — #030303): The label color on the white primary CTA. Reuses `canvas` rather than pure black, so the button and the page share the same "ink" identity.

### Semantic (severity & deltas)
- **Critical** (`{colors.critical}` — #FB2C36): Used **only** inside `{component.severity-critical}` and `{component.stat-pill-down}`. Pure red with a faint warm bias. Never appears as a standalone color, never on a button, never in marketing copy.
- **High** (`{colors.high}` — #EE7E00): The amber companion to Critical, scoped to `{component.severity-high}`.
- **Success** (`{colors.success}` — #00C758): The green companion, scoped to `{component.stat-pill-up}` for positive dashboard deltas.
- **Info** (`{colors.info}` — #3080FF): Reserved; appears only in product docs and inline hint chips. Not part of the marketing surface.

### Hero Gradient
- **Hero Gradient Start / Mid / End** (`{colors.hero-gradient-start}` #FF4458 → `{colors.hero-gradient-mid}` #FFA933 → `{colors.hero-gradient-end}` #0093FF): A three-stop sunrise gradient — warm red into amber into electric blue. This is the **only** chroma moment in the entire mainline surface. It appears exclusively as a radial spotlight on the bottom-of-page CTA (`{component.cta-spotlight}` — "Ready to secure your AI infrastructure?"). Treat it like a flare round — you fire it once. Using it on a button, hover state, icon glow, or any second location dilutes the single emotional peak the system is built around.

## Typography

### Font Family
Four faces, in strict scope:

- **GeistSans** — primary UI sans. Carries every nav link, body paragraph, button label, pricing tier name, feature card, and FAQ row. Variable weight 300–700; the system uses **300 / 400 / 500** almost exclusively.
- **Lausanne** — display face. Reserved for headlines at 32px and above (`{typography.display-sm}` and larger) and for the pricing numerals (`{typography.price}`). Lausanne's slightly narrower proportions read more editorial than Geist's grotesque feel — exactly the right note for "we publish open-source research."
- **GeistMono** — telemetry, code blocks, log lines, scan output, severity tags inside the terminal card. Anywhere a value would benefit from tabular alignment (`tnum` is implicit), use Mono.
- **FigmaHand** — decorative handwriting. Loaded but used **sparingly** — for "Figma-comment"-style annotations on the dashboard preview, never for body copy. Treat as illustration, not type.

Fallbacks: `GeistSans` → `system-ui, sans-serif`; `GeistMono` → `ui-monospace, SFMono-Regular, Menlo, monospace`; `Lausanne` → `Inter, ui-sans-serif, sans-serif`.

### Hierarchy

| Token | Size | Weight | Line Height | Letter Spacing | Use |
|---|---|---|---|---|---|
| `{typography.display-xl}` | 64px | 500 | 1.05 | -0.02em | Bottom CTA scrim ("Ready to secure your AI infrastructure?") |
| `{typography.display-lg}` | 48px | 500 | 1.1 | -0.02em | Hero h1 ("Enterprise-Grade Security for AI Systems") |
| `{typography.display-md}` | 40px | 500 | 1.15 | -0.02em | Section h2 ("Simple, transparent pricing", "Your Security Agent") |
| `{typography.display-sm}` | 32px | 500 | 1.2 | -0.02em | Feature-grid card titles, sub-section heads |
| `{typography.price}` | 40px | 400 | 1.2 | -0.02em | Pricing tier numerals ($35, $299, $39) |
| `{typography.title-lg}` | 20px | 500 | 1.4 | -0.024em | Feature card titles ("Rapid Response", "IP Protection") |
| `{typography.title-md}` | 18px | 400 | 1.33 | -0.01em | Pricing tier name ("Starter", "Startup", "Team", "Enterprise") |
| `{typography.title-sm}` | 16px | 500 | 1.4 | -0.024em | Dashboard preview cell titles ("Security Score", "Attack timeline") |
| `{typography.body-md}` | 16px | 400 | 1.5 | 0 | Hero subhead, feature card descriptions |
| `{typography.body-sm}` | 14px | 400 | 1.43 | -0.01em | Pricing feature bullets, dashboard row meta, FAQ answers |
| `{typography.nav-link}` | 14px | 500 | 1.0 | 0 | Top nav links (Home, Docs, LeakBench, Blog, Contact) |
| `{typography.button-md}` | 14px | 500 | 1.4 | 0 | All CTA labels ("Start Free Trial", "Documentation", "Choose Startup") |
| `{typography.caption}` | 12px | 500 | 1.33 | 0 | Section labels, "Popular" badge, severity chip labels |
| `{typography.badge}` | 12px | 300 | 1.33 | 0 | "Popular" pricing-tier badge (specifically lighter — it signals "preferred" without shouting) |
| `{typography.code}` | 13px | 400 | 1.5 | 0 | Terminal block, log lines, `system_prompt = "..."`, `api_key = "sk-..."` |
| `{typography.decorative}` | 16px | 700 | 1.2 | 0 | FigmaHand annotation accents only |

### Principles

**Subtext-first hierarchy.** Most paragraphs render in `{colors.subtext}` (#7A7A7A), not white. White (`{colors.ink}`) is rationed to headlines, primary stats, active nav, and CTA labels — which means whenever you see white text, you know it matters.

**Modest display weight.** Lausanne display headlines sit at 500, not the 600–700 most security/enterprise sites reach for. The system trusts the hairline grid and the spotlight gradient to carry visual weight; type stays quiet.

**Negative tracking on display sizes.** All `display-*` tokens carry `-0.02em` letter-spacing. At 40–64px this tightens the headline into a single optical shape — important on a dark canvas where loose tracking reads as drifting.

**Mono for every numeric.** Every dashboard stat, severity count, pricing numeral, and log timestamp uses `{typography.code}` or `{typography.price}` — not the running sans. Tabular numerics keep columns aligned and reinforce the "this is a security console" frame.

### Note on Font Substitutes
If Geist / Lausanne aren't available, the cleanest open-source substitution stack is **Inter** (in place of Geist) and **Inter Display** with tightened tracking (in place of Lausanne). For mono, **JetBrains Mono** is the closest available match for GeistMono's proportions; drop `letter-spacing: -0.01em` to keep tabular widths intact.

## Layout

### Spacing System
- **Base unit:** 4px.
- **Tokens:** `{spacing.xxs}` 2px · `{spacing.xs}` 4px · `{spacing.sm}` 8px · `{spacing.md}` 12px · `{spacing.base}` 16px · `{spacing.lg}` 24px · `{spacing.xl}` 32px · `{spacing.xxl}` 48px · `{spacing.section}` 80px · `{spacing.rail}` 26px.
- **Section padding (vertical):** `{spacing.section}` (80px) between major bands — more generous than typical SaaS (which sits at 64px) because the hairline grid needs whitespace to read as a drawing rather than a table.
- **Rail gutter:** `{spacing.rail}` (26px) — the exact width of the blueprint corner-cap squares that anchor each section frame. Maintain this strictly; the cap geometry is calibrated to it.
- **Card internal padding:** `{spacing.xl}` (32px) for `{component.card-feature}`; `{spacing.lg}` (24px) for `{component.card-pricing}` and `{component.card-dashboard}`; `{spacing.base}` (16px) for the terminal block padding around code lines.

### Grid & Container
- **Max content width:** 1150px centered (`--max-w-section`). Tighter than typical 1280–1440px marketing rigs — keeps headlines from sprawling and reinforces the editorial-blueprint feel.
- **Section frame:** every section above the fold is wrapped in `border-stroke border-x border-t` (a three-sided 1px frame). The fourth side is supplied by the next section's top border, so the entire page reads as a single continuous architectural drawing rather than a stack of cards.
- **Corner caps:** at each frame intersection, a 5px square in `{colors.stroke}` with 2px `{colors.canvas}` outline sits exactly on the corner — this is the "drafting-pin" detail that defines the brand. Render with `position: absolute; top: -2px; left: -2px; width: 5px; height: 5px;` and the inverse at the other three corners.
- **Pricing grid:** 4 columns on desktop (`lg:grid-cols-4`), divided by `{colors.stroke}` vertical hairlines (`divide-x divide-stroke`). Each tier has zero background fill — only the hairlines separate them.
- **Feature grid:** 4 panels in a row, each with its own image header (200–320px tall) above a 32px-padded text block. No card fill, no rounded corners on the outer frame — just the hairline grid carrying the structure.
- **Dashboard preview:** 2-column inside the framed card — a 200px sidebar (`{component.sidebar-item-active}` / `{component.sidebar-item-inactive}`) on the left, a 4-cell stats grid above an "Attack timeline" list on the right.

### Whitespace Philosophy
The system gives sections 80px of breathing room and demands that interior content sit on the 4px grid. Density is **medium** — denser than editorial marketing (Airbnb-class), looser than dashboard UI. The intent is "I am reading a published technical spec," which sits halfway between the two.

## Elevation & Depth

The system takes a clear stance: **depth comes from tonal layering and a 1px hairline grid — never shadows.**

- **Tonal stack (4 layers):** `{colors.canvas}` (#030303) → `{colors.surface}` (#080808) → `{colors.surface-elevated}` (#0A0A0A) → `{colors.surface-card}` (#191919). Each step is roughly +5 luminance points — barely perceptible individually, but enough to separate a modal from a panel from the page.
- **Hairline grid:** `{colors.stroke}` (#141414) provides every edge. Two cells of identical surface color separated by a 1px stroke read as distinct surfaces — this is how the dashboard preview's stats grid reads as four cells without any background variation.
- **Corner caps:** the 5px stroke squares at every frame intersection function as a visual "pin" — they signal that this is a drawn structure, not a CSS-rendered card stack.
- **No shadows.** There is literally one `box-shadow` in the entire system, on the bottom-CTA spotlight (`{component.cta-spotlight}`), and even there it's the radial **gradient glow** rather than a traditional drop-shadow. Buttons, cards, modals, dropdowns — all flat.
- **Single glow:** the bottom CTA's gradient spotlight is the only luminance event on the page. It exists *because* the rest of the system is shadowless — by the time the user reaches it, any color or light reads as a peak.

## Shapes

The corner-radius personality is **dual-track**: **sharp rectangles** for the architectural frame, **pill-shaped** for interactive chrome, with `{rounded.md}` (8px) as the bridge for engineered surfaces (cards, terminal block, dashboard).

- **Section frames, feature cards, pricing tiers:** `{rounded.none}` — hard 0px corners. The hairline grid only reads as architectural if its corners are crisp.
- **Buttons (in-card):** `{rounded.sm}` (6px) — `{component.button-primary}` and `{component.button-secondary}`. Just soft enough to feel interactive against the hard frame.
- **Header CTA pill:** `{rounded.full}` (9999px) — the "Start Free Trial" header CTA and `{component.button-pill-outline}` use full pill rounding. This is the single shape contrast that makes the header CTA pop against everything else.
- **Section labels & severity chips:** `{rounded.full}` — every `{component.badge-section-label}` and severity pill. Pills here read as "drafting-sheet stamps."
- **Terminal block, dashboard card, modals:** `{rounded.md}` (8px) — engineered surfaces. Slightly softer than the rest, which signals "this is a piece of UI you'd interact with."
- **Corner caps:** `{rounded.md}` (8px) on each blueprint corner-cap square — they mirror the surface radius of the card they're anchoring.

## Components

### Buttons
**`button-primary`** — White fill (`{colors.primary}` #FFFFFF), `{colors.on-primary}` (#030303) label, 6px radius, 8px×20px padding, 36px height. The single most common CTA: "Start Free Trial", "Choose Startup", "New scan". White-on-black is the maximum-contrast statement the system makes — saved for the action the page actually wants you to take.

**`button-primary-hover`** — Background steps down one notch to `{colors.primary-hover}` (#E0E0E0). No transform, no shadow.

**`button-secondary`** — Canvas-color fill (`{colors.canvas}`), white label, 1px `{colors.stroke}` border, 6px radius. Used for "Documentation", "Choose Startup", "Start Team Plan" — every secondary action in the pricing rail.

**`button-pill-outline`** — A fully-rounded variant (`{rounded.full}`) with a 1px `{colors.stroke}` border. Reserved for the header "Start Free Trial" CTA — the pill shape is the signal that this is the persistent, page-wide action versus the in-section CTAs which use `button-primary`.

**`button-ghost`** — No fill, `{colors.subtext}` label. Used for "Sign in" in the header and any low-emphasis affordance.

### Section Labels & Badges
**`badge-section-label`** — Tiny pill (`{rounded.full}`) with `{colors.badge-bg}` translucent fill, 1px `{colors.stroke}` border, `{typography.caption}` label in `{colors.muted-soft}` (white at 48% alpha). Anchors every section h2 — appears as "Open Source", "How It Works", "Why ZeroLeaks", "Pricing", "FAQ". Reads as a drafting-sheet title block.

**`badge-pill`** — Same shape and fill, but the label is full white (`{colors.ink}`). Used for "Popular" on the Starter pricing tier and any high-emphasis tag.

### Top Navigation
**`top-nav`** — `{colors.canvas}` fill, 72px height, 1px `{colors.stroke}` bottom border that fades to transparent at the page top. Logo flush-left at 93px×16px, five nav links centered (`{component.nav-link-active}` for the current page, `{component.nav-link-inactive}` for the rest), "Sign in" + `{component.button-pill-outline}` flush-right.

### Terminal & Code

**`terminal-block`** — `{colors.surface}` (#080808) fill, 1px `{colors.stroke}` border, `{rounded.md}` (8px) radius, 20px padding. Header strip carries three macOS-style traffic-light dots (gray, no color — system stays monochrome) and the file name in `{typography.code}` ("vulnerability-scanner.log"). Body is a stack of `{component.code-line}` rows.

**`code-line`** — `{typography.code}` (`GeistMono` 13px) in `{colors.muted}` (#B8B8B8). Each row carries an inline severity chip (`{component.severity-critical}`, `{component.severity-high}`) flush-right.

**`severity-critical`** / **`severity-high`** / **`severity-low`** — Translucent pills (`{colors.badge-bg}` fill) with severity-colored text. Critical and High use `{colors.critical}` (#FB2C36) and `{colors.high}` (#EE7E00); Low collapses to `{colors.subtext}`. The system uses *text color* to carry severity rather than fill — a strict choice that keeps the canvas calm.

### Dashboard Preview

**`card-dashboard`** — The framed dashboard mockup on the hero. `{colors.surface}` fill, 1px `{colors.stroke}` border, 8px radius. Contains the sidebar (`{component.sidebar-item-active}` / `{component.sidebar-item-inactive}`), the four-up stat header (each cell `{colors.surface}` divided by `{colors.stroke}` hairlines), and the "Security Score" + "Attack timeline" two-column body.

**`sidebar-item-active`** — `{colors.surface-elevated}` (#0A0A0A) fill, white label, `{rounded.sm}` radius. The active state lifts one tonal step rather than introducing a colored highlight.

**`stat-pill-up`** / **`stat-pill-down`** — Mini-pills carrying delta values ("+10%", "−4%", "+6%", "+9%"). Use `{colors.success}` / `{colors.critical}` text on translucent `{colors.badge-bg}` fill — same color-by-text-only rule as severity chips.

### Pricing

**`card-pricing`** — Each pricing tier is a **column inside the hairline grid**, not a card with its own background. `{colors.canvas}` fill, no border of its own — the `divide-x divide-stroke` between siblings provides the structure. 24px padding, 24px vertical gap between price block / CTA / feature list.

**`card-pricing-popular`** — Identical to `card-pricing` but carries a `{component.badge-pill}` "Popular" tag next to the tier name. There is no background-color emphasis on the popular tier — the system trusts the badge and the white-on-black CTA to do the work.

### Feature Cards
**`card-feature`** — Used in the "Complete protection for AI systems" grid. Each panel has a 200–320px image header above a 32px-padded text block (title in `{typography.title-lg}`, body in `{typography.body-sm}` `{colors.subtext}`). No fill, no radius — only the hairline grid frame.

### FAQ
**`faq-row`** — A two-column hairline-divided block. Question text in `{typography.title-md}` white on the row header, answer in `{typography.body-sm}` `{colors.subtext}` revealed below on expand. Chevron icon (12px, `{colors.subtext}`) flush-right. No card surface, no shadow — only the `{colors.stroke}` divider between rows.

### Bottom CTA Spotlight
**`cta-spotlight`** — The single emotional peak. `{colors.canvas}` base with the radial sunrise gradient (`{colors.hero-gradient-start}` at the center fading through `{colors.hero-gradient-mid}` to `{colors.hero-gradient-end}` at the edges, then to canvas). 80px vertical padding, 32px horizontal. Headline ("Ready to secure your AI infrastructure?") in `{typography.display-xl}` white, body in `{typography.body-md}` `{colors.muted}`, primary CTA `{component.button-primary}` centered.

### Forms (product UI)
**`text-input`** — `{colors.surface}` fill, 1px `{colors.stroke}` border, `{rounded.sm}` 6px radius, 40px height. Placeholder in `{colors.subtext}`. On focus, the border steps to `{colors.stroke-soft}` and the surface lifts to `{colors.surface-elevated}` — no glow, no ring.

### Footer
**`footer`** — `{colors.canvas}` base, 48×32px padding, multi-column link list in `{typography.body-sm}` `{colors.subtext}`. The hairline grid extends through the footer; corner caps anchor the final section.

## Do's and Don'ts

- **Do** keep the canvas at `{colors.canvas}` (#030303) — pure #000 flares on OLED and washes out the hairline grid.
- **Don't** use the sunrise gradient (`{colors.hero-gradient-start}` / `mid` / `end`) anywhere other than the bottom CTA spotlight. Using it on a hover, an icon, or a second banner cheapens the single emotional peak the whole system is built around.
- **Do** render every page section inside a hairline frame (`border-stroke border-x border-t`) with the 5px corner caps. The architectural-blueprint motif IS the brand — strip it and ZeroLeaks looks like every other Vercel-clone dark site.
- **Don't** introduce drop shadows. Depth is tonal (`canvas` → `surface` → `surface-elevated` → `surface-card`) plus the hairline grid. Mixing in `box-shadow` breaks the engineering-drawing metaphor.
- **Do** default body and nav text to `{colors.subtext}` (#7A7A7A), not white. White is rationed — when you see it, it matters. Reverse this and the page reads as undifferentiated noise.
- **Don't** use `{colors.critical}` (#FB2C36) or `{colors.high}` (#EE7E00) outside `{component.severity-critical}` / `{component.severity-high}` / `{component.stat-pill-down}`. They are scoped severity colors, not brand accents. A red button is off-brand.
- **Do** render every numeric value (stats, prices, log timestamps, scan counts) in `GeistMono` (`{typography.code}` or `{typography.price}`). Tabular alignment reinforces the security-console frame and prevents jitter when values update.
- **Don't** reach for Lausanne below 32px. Below the display threshold it loses its editorial character and just looks like a slightly weird Inter. Drop to `GeistSans` for everything `title-lg` and smaller.
- **Do** keep type to three weights per screen at most (`{typography} 400 / 500` + one display weight at 500). The system is monoculture by design; mixing 600 and 700 reads as visual noise.
- **Don't** mix the pill CTA (`{component.button-pill-outline}`) and the rectangular CTA (`{component.button-primary}`) inside the same section. The pill is page-persistent (header only); the rectangle is contextual (in-section). Mixing them inside a single fold makes the action hierarchy ambiguous.
- **Do** maintain WCAG AA on every text/background pair: `{colors.ink}` on `{colors.canvas}` is ~20.6:1 (AAA), `{colors.subtext}` on `{colors.canvas}` is ~4.8:1 (AA). If you introduce a new translucent surface, recompute against `{colors.canvas}` since the alpha blends through to it.
- **Don't** place white type directly over the mid-amber band of the hero gradient — contrast drops below AA. The bottom CTA works because the text sits over the gradient's *outer* fade where the underlying `{colors.canvas}` dominates; keep it that way.
- **Do** add the FigmaHand decorative annotation sparingly (one per page at most) and only on product-UI screenshots — it reads as a designer's margin comment, not as body copy.
- **Don't** introduce gradients on buttons, badges, or section dividers. The system is flat everywhere except the single CTA spotlight; gradient creep is the fastest way to dilute it.
