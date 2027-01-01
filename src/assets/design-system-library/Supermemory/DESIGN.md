---
version: alpha
name: Supermemory
description: A confidently technical developer-platform marketing system anchored on a near-white "paper-blue" canvas (#f5f9ff) and a single high-voltage electric blue (#0562ef) that carries every primary CTA, every illustration plinth, and every emphasis moment. Type is split-personality on purpose — Space Grotesk semi-bold for headlines (geometric, slightly architectural, tight negative tracking down to -.058em on the biggest counters) and DM Sans for body and UI (humanist, friendly, never trying to upstage the headlines), with DM Mono reserved for code blocks, ordinal step labels ("01 / PLUG IN"), and metric numerals. The shape language is restrained — radii top out at 10–12px on cards and 8px on buttons; there are no pills, no fully-rounded chips, no hard 0px corners outside the dark IDE mockups. Hierarchy comes from generous whitespace (sections breathe at ~96px vertical padding), tonal blue layers (paper canvas → tinted card #ddebff → solid #0562ef plinth → near-black #0a0e13 IDE), and tiny, monospace ordinal tags rather than from shadows — depth is signaled with 1px hairlines in #c5dbf2 and the occasional dashed `--color-grid` rule, never with drop-shadow drama.

colors:
  primary: "#0562ef"
  primary-hover: "#3782f2"
  primary-bright: "#1e78ff"
  primary-deep: "#0452db"
  primary-deeper: "#0263ef"
  primary-tint-05: "#0562ef0d"
  primary-tint-08: "#0562ef14"
  primary-tint-12: "#0562ef1f"
  primary-tint-flat: "#e1ecfd"
  primary-text-strong: "#0345b3"
  card-blue: "#ddebff"
  blue-tint: "#eaf2ff"
  bg: "#f5f9ff"
  bg-alt: "#f4f8ff"
  paper: "#fafafa"
  surface: "#ffffff"
  ink: "#0b1015"
  ink-muted: "#3a4452"
  ink-dim: "#888e94"
  border: "#c5dbf2"
  border-soft: "#4794e04d"
  border-dashed: "#0b101529"
  ide-bg: "#0a0e13"
  ide-surface: "#0f1117"
  ide-elevated: "#151a21"
  on-primary: "#ffffff"
  on-dark: "#ffffff"
  success: "#16a34a"
  success-text: "#166534"
  success-tint: "#f0fdf4"
  warning: "#f59e0b"
  danger: "#ff5f57"
  syntax-string: "#facc15"
  syntax-accent: "#8b5cf6"
  syntax-comment: "#888e94"
  brand-deep-navy: "#001745"

typography:
  display-hero:
    fontFamily: Space Grotesk
    fontSize: 80px
    fontWeight: 600
    lineHeight: 1.04
    letterSpacing: -0.048em
  display-counter:
    fontFamily: Space Grotesk
    fontSize: 112px
    fontWeight: 700
    lineHeight: 1
    letterSpacing: -0.058em
  display-lg:
    fontFamily: Space Grotesk
    fontSize: 60px
    fontWeight: 600
    lineHeight: 1.06
    letterSpacing: -0.04em
  display-md:
    fontFamily: Space Grotesk
    fontSize: 48px
    fontWeight: 600
    lineHeight: 1.08
    letterSpacing: -0.035em
  headline-lg:
    fontFamily: Space Grotesk
    fontSize: 40px
    fontWeight: 600
    lineHeight: 1.1
    letterSpacing: -0.03em
  headline-md:
    fontFamily: Space Grotesk
    fontSize: 32px
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: -0.025em
  headline-sm:
    fontFamily: Space Grotesk
    fontSize: 24px
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: -0.02em
  title-lg:
    fontFamily: Space Grotesk
    fontSize: 20px
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: -0.015em
  title-md:
    fontFamily: Space Grotesk
    fontSize: 18px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.012em
  body-lg:
    fontFamily: DM Sans
    fontSize: 18px
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: -0.01em
  body-md:
    fontFamily: DM Sans
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.6
    letterSpacing: -0.005em
  body-sm:
    fontFamily: DM Sans
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: 0em
  caption:
    fontFamily: DM Sans
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: 0em
  label-ordinal:
    fontFamily: DM Mono
    fontSize: 11px
    fontWeight: 500
    lineHeight: 1
    letterSpacing: 0.18em
    fontFeature: '"tnum" 1, "lnum" 1'
  label-eyebrow:
    fontFamily: DM Mono
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1
    letterSpacing: 0.14em
  micro-tag:
    fontFamily: DM Mono
    fontSize: 10px
    fontWeight: 500
    lineHeight: 1
    letterSpacing: 0.1em
  button-md:
    fontFamily: DM Sans
    fontSize: 15px
    fontWeight: 500
    lineHeight: 1
    letterSpacing: -0.005em
  button-sm:
    fontFamily: DM Sans
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1
    letterSpacing: 0em
  nav-link:
    fontFamily: DM Sans
    fontSize: 15px
    fontWeight: 500
    lineHeight: 1
    letterSpacing: -0.005em
  code:
    fontFamily: DM Mono
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: 0em
    fontFeature: '"liga" 0, "calt" 1'
  numeric-stat:
    fontFamily: Space Grotesk
    fontSize: 60px
    fontWeight: 600
    lineHeight: 1
    letterSpacing: -0.035em
    fontFeature: '"tnum" 1, "lnum" 1'

rounded:
  none: 0px
  xs: 3px
  sm: 4px
  md: 6px
  lg: 8px
  xl: 10px
  2xl: 12px
  pill: 9999px

spacing:
  xxs: 2px
  xs: 4px
  sm: 8px
  md: 12px
  base: 16px
  lg: 24px
  xl: 32px
  2xl: 48px
  3xl: 64px
  section: 96px
  section-lg: 128px
  container: 1232px
  container-narrow: 1024px

components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.button-md}"
    rounded: "{rounded.lg}"
    padding: 14px 22px
    height: 44px
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.lg}"
  button-primary-active:
    backgroundColor: "{colors.primary-deep}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.lg}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.button-md}"
    rounded: "{rounded.lg}"
    padding: 14px 22px
    height: 44px
  button-secondary-hover:
    backgroundColor: "{colors.blue-tint}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
  button-ghost:
    backgroundColor: "#00000000"
    textColor: "{colors.ink}"
    typography: "{typography.button-md}"
    rounded: "{rounded.lg}"
    padding: 10px 14px
  button-on-dark:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.button-md}"
    rounded: "{rounded.lg}"
    padding: 12px 20px
  nav-bar:
    backgroundColor: "{colors.bg}"
    textColor: "{colors.ink}"
    typography: "{typography.nav-link}"
    height: 64px
  nav-link-active:
    backgroundColor: "#00000000"
    textColor: "{colors.ink}"
    typography: "{typography.nav-link}"
  nav-link-inactive:
    backgroundColor: "#00000000"
    textColor: "{colors.ink-dim}"
    typography: "{typography.nav-link}"
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
    padding: 28px
  card-blue-soft:
    backgroundColor: "{colors.card-blue}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
    padding: 28px
  card-blue-plinth:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.headline-md}"
    rounded: "{rounded.xl}"
    padding: 48px
  card-paper:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
    padding: 28px
  pricing-card-default:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
    padding: 28px
  pricing-card-featured:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
    padding: 28px
  stat-plinth-blue:
    backgroundColor: "{colors.primary-deeper}"
    textColor: "{colors.on-primary}"
    typography: "{typography.numeric-stat}"
    rounded: "{rounded.xl}"
    padding: 28px
  ide-window:
    backgroundColor: "{colors.ide-bg}"
    textColor: "{colors.on-dark}"
    typography: "{typography.code}"
    rounded: "{rounded.xl}"
    padding: 18px 22px
  ide-tab-active:
    backgroundColor: "{colors.ide-elevated}"
    textColor: "{colors.on-dark}"
    typography: "{typography.code}"
    rounded: "{rounded.md}"
    padding: 8px 14px
  ide-tab-inactive:
    backgroundColor: "{colors.ide-surface}"
    textColor: "{colors.ink-dim}"
    typography: "{typography.code}"
    rounded: "{rounded.md}"
    padding: 8px 14px
  input-text:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.lg}"
    padding: 12px 14px
    height: 44px
  ordinal-tag:
    backgroundColor: "#00000000"
    textColor: "{colors.ink-dim}"
    typography: "{typography.label-ordinal}"
    rounded: "{rounded.none}"
    padding: 0px
  eyebrow-tag:
    backgroundColor: "#00000000"
    textColor: "{colors.primary}"
    typography: "{typography.label-eyebrow}"
  testimonial-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
    padding: 28px
  badge-soft-blue:
    backgroundColor: "{colors.primary-tint-flat}"
    textColor: "{colors.primary-text-strong}"
    typography: "{typography.micro-tag}"
    rounded: "{rounded.md}"
    padding: 4px 8px
  badge-success:
    backgroundColor: "{colors.success-tint}"
    textColor: "{colors.success-text}"
    typography: "{typography.micro-tag}"
    rounded: "{rounded.md}"
    padding: 4px 8px
  hairline-divider:
    backgroundColor: "{colors.border}"
    textColor: "{colors.ink}"
    height: 1px
  footer-block:
    backgroundColor: "{colors.bg}"
    textColor: "{colors.ink-muted}"
    typography: "{typography.body-sm}"
    padding: 64px 32px
  link-inline:
    backgroundColor: "#00000000"
    textColor: "{colors.primary}"
    typography: "{typography.body-md}"
---

# Supermemory

## Overview

Supermemory is a developer-platform marketing system that wants to read as *technical confidence without arrogance*. The base canvas is **paper-blue** (`{colors.bg}` — #f5f9ff), not pure white — a barely-tinted off-white that feels engineered rather than sterile, the kind of background you'd find in a research paper PDF rather than a consumer e-commerce site. A single high-voltage electric blue (`{colors.primary}` — #0562ef) does almost all the work — every primary CTA, every illustration plinth, the featured pricing tier, the bottom-of-page counter block, the eyebrow accents in `## How it works`. There is no secondary brand color and no accent palette; the system trusts one blue to carry the entire interaction story.

Type is deliberately **split-personality**. **Space Grotesk** runs every headline at semi-bold (600) with tight negative tracking — the hero "The context cloud for agents." sits around 80px with -0.048em letter-spacing, which gives the geometric proportions of Grotesk a confident, architectural read. **DM Sans** runs everything else (body, navigation, button labels, captions) at regular and medium weights — its humanist roundness offsets Grotesk's coolness so the page never feels like a SaaS template. **DM Mono** is reserved for two roles only: code blocks inside the IDE mockups, and ordinal tags ("01 / PLUG IN", "MEMORY", "02 / INGEST") — those uppercase tracked labels are the system's distinctive metadata voice, and using a mono there signals "this is structured data, not prose."

Shape is restrained. The radius scale tops out at **10px** (`{rounded.xl}`) for cards, illustration plinths, and the IDE window; **8px** (`{rounded.lg}`) for buttons and inputs; **6px** (`{rounded.md}`) for IDE editor tabs; **4px** (`{rounded.sm}`) for the tiniest chips and code annotations. There are **no pill-shaped buttons anywhere** — Supermemory is consciously rejecting the "friendly SaaS pill" of products like Stripe or Linear, opting for engineered rectangles instead. The only fully circular geometry on the page is the brain-icon avatar in the hero and a couple of testimonial profile photos.

Depth comes from **tonal blue layers**, not shadows. The stack reads: paper-blue canvas (`{colors.bg}`) → tinted feature card (`{colors.card-blue}` — #ddebff) → solid blue plinth (`{colors.primary}` — #0562ef) → near-black IDE window (`{colors.ide-bg}` — #0a0e13). That four-tier ladder is the elevation model — drop shadows appear nowhere on the marketing pages. Hairlines in `{colors.border}` (#c5dbf2 — a barely-there desaturated sky blue) carry the card edges; dashed grid rules in `{colors.border-dashed}` (#0b101529 — 16% black) divide tabular sections and the rate-card FAQ rows.

**Key characteristics:**
- **One brand color, used everywhere with discipline:** `{colors.primary}` (#0562ef) carries every primary CTA, the featured pricing tier ("Pro"), the 40% callout, the bottom counter, the eyebrow accent text, and the illustration plinths. Hover bumps to `{colors.primary-hover}` (#3782f2); pressed deepens to `{colors.primary-deep}` (#0452db). No royal-blue cousin, no indigo, no teal — one blue.
- **Three families, one job each:** Space Grotesk (display + headlines, weight 600, negative tracking), DM Sans (body + UI, weight 400/500), DM Mono (code + ordinal/eyebrow tags only, weight 500, positive tracking 0.1–0.18em). Mixing roles is forbidden — body text never renders in Grotesk, headlines never render in DM Sans.
- **The signature numeric moment:** the live counter at the bottom rendering at **112px** Space Grotesk 700 with -0.058em tracking. This is the *only* place the system trusts type alone to carry hierarchy — every other large size is paired with a card surface or a color block.
- **Tonal-layer depth, no shadows:** paper-blue → card-blue → primary blue → IDE near-black. Four layers, ordered. Shadows would break the engineered feel.
- **Mono-mono ordinal tags:** the "01 / PLUG IN", "02 / INGEST", "MEMORY" labels render in DM Mono at 11–12px with 0.14–0.18em positive tracking. They are the system's most distinctive small-type voice.
- **1232px max container, 96px section padding:** generous but not editorial-magazine. The page wants to feel like documentation, not a glossy brochure.
- **No pills, no fully rounded chips:** maximum radius is 12px. Buttons are 8px. The brand is consciously *not* friendly-SaaS.

## Colors

### Brand & Action

- **Primary** (`{colors.primary}` — #0562ef): The single brand voltage. Every primary CTA ("Start building", "Get Pro", "Talk to founder"), the featured "Pro" pricing tier card background, the bottom counter plinth, the 40% callout block, the 3D-cube illustration card, the eyebrow ordinal accent ("01 / PLUG IN"). When this color appears, it is the most important thing on screen — never decorative.
- **Primary Hover** (`{colors.primary-hover}` — #3782f2): The pointer-hover state for `button-primary`. Lighter, not darker — bumps brightness rather than deepening, which keeps the page feeling responsive rather than heavy. Note: white text on this hover fill is 3.72:1 — below WCAG AA for normal text. Accepted because (a) this is a transient hover state, not a sustained surface, and (b) the resting `button-primary` state passes AA at 5.25:1.
- **Primary Bright** (`{colors.primary-bright}` — #1e78ff): A slightly brighter sibling used inside the dark IDE mockups where the standard primary would lose contrast against #0a0e13. Reserved for that context.
- **Primary Deep** (`{colors.primary-deep}` — #0452db): The press / active state. Deepens on pointer-down.
- **Primary Deeper** (`{colors.primary-deeper}` — #0263ef): A very near twin to primary, used on the bottom counter block and a couple of stat plinths to subtly distinguish stat surfaces from CTA surfaces. The difference is intentionally invisible at a glance — agents should treat them as effectively equivalent.

### Primary Tints (RGBA-style; agents should treat as overlays)

- **Primary Tint 05** (`{colors.primary-tint-05}` — #0562ef0d, 5% alpha): The faintest blue wash, used for table-row hover and inactive tab backgrounds.
- **Primary Tint 08** (`{colors.primary-tint-08}` — #0562ef14, 8% alpha): The soft-blue badge fill (e.g., `badge-soft-blue`) and feature-icon backgrounds.
- **Primary Tint 12** (`{colors.primary-tint-12}` — #0562ef1f, 12% alpha): The strongest tint — used on hover for soft-blue badges and on selected list items.
- **Primary Tint Flat** (`{colors.primary-tint-flat}` — #e1ecfd): A pre-blended flat hex equivalent of `primary-tint-08` rendered against `bg`. Used directly on the `badge-soft-blue` background so contrast against text is computable (alpha-on-canvas can't be measured at lint time).
- **Primary Text Strong** (`{colors.primary-text-strong}` — #0345b3): A darkened sibling of `primary` used as the *text* color inside `badge-soft-blue` and other places where the primary on a tinted blue background needs to clear WCAG AA (it lands at 7:1 on `primary-tint-flat`).

### Surface

- **Bg** (`{colors.bg}` — #f5f9ff): The default page canvas. Not pure white — a barely-there cool tint that reads as "engineered paper." The signature ground of the system.
- **Bg Alt** (`{colors.bg-alt}` — #f4f8ff): A near-identical sibling used on alternating sections to create the faintest possible banding. Often visually indistinguishable from `bg`; agents should treat the two as interchangeable when in doubt.
- **Paper** (`{colors.paper}` — #fafafa): A neutral off-white used inside the rate-card FAQ accordion and the documentation-style content surfaces. Warmer than `bg` — the only place the cool blue undertone leaves the page.
- **Surface** (`{colors.surface}` — #ffffff): Pure white reserved for cards, secondary CTAs, and content panels that need maximum contrast against the `bg` canvas.
- **Card Blue** (`{colors.card-blue}` — #ddebff): The tinted feature-card background — the "memory & continual learning" intro card, the "bring your data" callout, the lighter feature plinths. The second tonal layer above `bg`.
- **Blue Tint** (`{colors.blue-tint}` — #eaf2ff): An even softer blue tint used on `button-secondary-hover` and on a few editorial dividers. Sits between `bg` and `card-blue`.

### IDE / Dark Surfaces

- **IDE Bg** (`{colors.ide-bg}` — #0a0e13): The near-black ground of the code-editor mockup ("quickstart.ts"). Slightly cool, not pure black.
- **IDE Surface** (`{colors.ide-surface}` — #0f1117): The inactive tab background inside the editor mockup.
- **IDE Elevated** (`{colors.ide-elevated}` — #151a21): The active tab and the slightly raised IDE inner panel.
- **Brand Deep Navy** (`{colors.brand-deep-navy}` — #001745): The dark hero band background that sits behind the brain glyph in the hero. Used once on the page; not a general dark-mode token.

### Text

- **Ink** (`{colors.ink}` — #0b1015): The dominant text color. Every headline, every body paragraph on light surfaces, every primary nav link. Near-black with the faintest blue undertone so it harmonizes with `{colors.bg}` rather than fighting it. Never pure black.
- **Ink Muted** (`{colors.ink-muted}` — #3a4452): A pre-resolved version of the design system's `#0b101599` (60% opacity ink). Used for secondary running text and FAQ body copy where full-strength ink would feel heavy. Authored as a flat hex here so contrast ratios are computable.
- **Ink Dim** (`{colors.ink-dim}` — #888e94): Captions, ordinal tag text, inactive nav links, "$0/mo of usage built in" type meta lines, and inactive IDE editor tabs.

### Borders

- **Border** (`{colors.border}` — #c5dbf2): The default 1px hairline tone. Used on card outlines, the IDE window frame, the pricing-card edges, the nav-bar underline. A desaturated sky blue that harmonizes with `bg` instead of fighting it; pure gray would feel foreign here.
- **Border Soft** (`{colors.border-soft}` — #4794e04d, 30% alpha): A lighter, blue-tinged hairline used on hover-state outlines and on the inner dividers of the rate-card sections.
- **Border Dashed** (`{colors.border-dashed}` — #0b101529, 16% alpha): The dashed-rule color for tabular benchmark rows (Supermemory vs Mem0 vs Zep) and FAQ row separators. The only place a non-solid border appears.

### Semantic

- **Success** (`{colors.success}` — #16a34a): Checkmark glyphs inside the comparison table — used as an icon fill where contrast against `bg` is non-text. Pairs with `{colors.success-tint}` (#f0fdf4) as the soft fill on `badge-success`.
- **Success Text** (`{colors.success-text}` — #166534): A darkened sibling of `success` used as the *text* color inside `badge-success` so the badge clears WCAG AA against its tint background (6.8:1). Use `success` for fills and icons; `success-text` for labels.
- **Warning** (`{colors.warning}` — #f59e0b): Reserved for "Partial" status in the feature comparison table.
- **Danger** (`{colors.danger}` — #ff5f57): The macOS-style red traffic-light dot in the IDE window chrome. Not used for error semantics on the marketing site (the marketing site has no error states); it's a decorative system-window cue.

### Syntax (inside IDE mockup only)

- **Syntax String** (`{colors.syntax-string}` — #facc15): Yellow string-literal highlight inside code blocks.
- **Syntax Accent** (`{colors.syntax-accent}` — #8b5cf6): Purple keyword/import highlight.
- **Syntax Comment** (`{colors.syntax-comment}` — same as `ink-dim` #888e94): Dimmed slate for `// ...` comment lines. Intentionally identical to the body-page `ink-dim` so the comment voice is consistent between IDE and prose.

## Typography

### Font Families

- **Space Grotesk** — display and headlines, weight 600 only. Loaded from Google Fonts (`fonts.gstatic.com/s/spacegrotesk/...`) and preloaded in `<head>`. The face's geometric grotesk proportions with very slight humanist curves give headlines an "engineered but not cold" feel. Negative tracking (-0.025em to -0.058em) tightens display sizes — without it, Space Grotesk reads slightly loose at 60px+.
- **DM Sans** — body, UI, navigation, buttons. Weights 400 (regular) and 500 (medium). Also preloaded from Google Fonts. Humanist sans with slightly higher x-height than Grotesk — pairs cleanly without competing for attention.
- **DM Mono** — code, ordinal tags ("01 / PLUG IN"), eyebrow labels, monetary numerics. Weight 500. The system uses mono *exclusively* for structured metadata and code — never for body prose, never for headlines.

### Hierarchy

| Token | Size | Weight | Line Height | Letter Spacing | Use |
|---|---|---|---|---|---|
| `{typography.display-counter}` | 112px | 700 | 1.0 | -0.058em | Bottom live counter ("1,506,650,017"). The single loudest type moment in the system. |
| `{typography.display-hero}` | 80px (clamp 36px / 6.2vw / 80px) | 600 | 1.04 | -0.048em | Hero h1 ("The context cloud for agents.") |
| `{typography.display-lg}` | 60px (clamp 34px / 4.6vw / 60px) | 600 | 1.06 | -0.04em | Major section heads ("All the legos to build the perfect context") |
| `{typography.display-md}` | 48px | 600 | 1.08 | -0.035em | Sub-section heads ("How it works", "Simple pricing, by usage") |
| `{typography.headline-lg}` | 40px | 600 | 1.1 | -0.03em | Feature-card titles ("Bring your data. We build understanding.") |
| `{typography.headline-md}` | 32px | 600 | 1.15 | -0.025em | Step titles ("Plug into your stack in minutes.") |
| `{typography.headline-sm}` | 24px | 600 | 1.2 | -0.02em | Pricing-tier names ("Free", "Pro", "Scale", "Enterprise") |
| `{typography.numeric-stat}` | 60px | 600 | 1.0 | -0.035em | Stat plinth numbers ("40%", "12s", "40s") |
| `{typography.title-lg}` | 20px | 600 | 1.3 | -0.015em | In-card titles, FAQ question text |
| `{typography.title-md}` | 18px | 600 | 1.35 | -0.012em | Sub-titles inside dense pricing-feature lists |
| `{typography.body-lg}` | 18px | 400 | 1.55 | -0.01em | Hero subheadline ("Supermemory gives your agents state-of-the-art memory…") |
| `{typography.body-md}` | 16px | 400 | 1.6 | -0.005em | Default body running-text, pricing feature bullets |
| `{typography.body-sm}` | 14px | 400 | 1.55 | 0 | Card meta, table cells, footer link text |
| `{typography.caption}` | 13px | 500 | 1.4 | 0 | Image captions, table headers |
| `{typography.label-ordinal}` | 11px | 500 | 1.0 | 0.18em (DM Mono) | "01 / PLUG IN", "02 / INGEST" step labels |
| `{typography.label-eyebrow}` | 12px | 500 | 1.0 | 0.14em (DM Mono) | Eyebrows above section heads ("MEMORY", "USE CASES", "ENTERPRISE") |
| `{typography.micro-tag}` | 10px | 500 | 1.0 | 0.1em (DM Mono) | Pill-less badge labels ("SOC 2", "NEW", "PLAIN TEXT") |
| `{typography.button-md}` | 15px | 500 | 1.0 | -0.005em | Primary and secondary CTA labels |
| `{typography.button-sm}` | 14px | 500 | 1.0 | 0 | Compact CTA labels, footer links |
| `{typography.nav-link}` | 15px | 500 | 1.0 | -0.005em | Top-nav link labels ("Research", "Pricing", "Docs", "Blog") |
| `{typography.code}` | 13px | 400 | 1.55 | 0 (DM Mono) | Code block content inside `ide-window` |

### Principles

- **Tracking gets tighter as type gets bigger.** Body at 16px sits at -0.005em (nearly default); display at 48px sits at -0.035em; the 112px counter sits at -0.058em. This is the single hardest-to-replicate detail of the system — Space Grotesk at large sizes *needs* aggressive negative tracking or it reads loose and amateurish.
- **Mono carries metadata, never prose.** If text answers "what kind of thing is this" (an ordinal step, a section label, a structured tag), it goes in DM Mono with positive tracking. If text answers "what does this say" (a sentence, a headline, a CTA), it goes in Grotesk or DM Sans. Mono prose violates the system.
- **Hero headline weight is 600, not 700.** Space Grotesk semi-bold is loud enough at 80px; bumping to 700 would tip the page from "confident" to "shouty." The 112px bottom counter is the *only* legitimate 700-weight moment.
- **Line-height tightens with size.** Body at 16px is 1.6; headline at 40px is 1.1; display at 112px is 1.0. Long-form prose breathes; display set is locked tight to feel intentional.
- **Letter-spacing on DM Mono is always positive** (0.1em–0.22em range). The same goes for any uppercase label. Uppercase set at default tracking always reads cramped.

### Note on substitutes

If Space Grotesk + DM Sans + DM Mono aren't available, the closest open-source swap is **Inter (semibold, with `cv11` stylistic set)** for headlines and **Inter** body. Note: Inter is *not* a perfect Grotesk substitute — adjust display headlines down by ~3% size and bump negative tracking another step to compensate. **JetBrains Mono** or **Geist Mono** are workable substitutes for DM Mono; keep the 0.1em+ tracking on labels either way.

## Layout

### Spacing System

- **Base unit:** 4px. Tailwind-style scale.
- **Tokens:** `{spacing.xxs}` 2px · `{spacing.xs}` 4px · `{spacing.sm}` 8px · `{spacing.md}` 12px · `{spacing.base}` 16px · `{spacing.lg}` 24px · `{spacing.xl}` 32px · `{spacing.2xl}` 48px · `{spacing.3xl}` 64px · `{spacing.section}` 96px · `{spacing.section-lg}` 128px.
- **Section padding (vertical):** `{spacing.section}` (96px) for standard bands; `{spacing.section-lg}` (128px) for major hero and pricing transitions. The page intentionally breathes — Supermemory wants to read as a research document, not a Cyber Monday landing page.
- **Card internal padding:** 28px for default cards, 48px for the big blue plinth (`card-blue-plinth`), 22px for inner IDE chrome.
- **Card gutters:** 24px between cards on desktop, 16px on mobile.

### Grid & Container

- **Max container:** `{spacing.container}` (1232px) for primary content. A `{spacing.container-narrow}` (1024px) variant exists for editorial/long-form sections like FAQ and the rate card.
- **Hero:** centered, ~720px text-block max-width inside the 1232px container. The headline + subhead + two CTAs sit on the centerline.
- **Feature grid ("All the legos…"):** 2-column on desktop, single column at <1024px. Cards in the grid are equal-height with the photo or illustration on top and meta beneath.
- **"How it works" stepper:** alternating left/right layout — text column 5 columns, illustration column 7 columns on desktop. On mobile, illustration stacks above text.
- **Pricing:** 4-column equal-width on desktop (Free / Pro / Scale / Enterprise), 2-column on tablet, 1-column on mobile. The "Pro" tier is the featured card — same dimensions, different fill.
- **Footer:** 3-column link grid + a wide newsletter / logo column on the left.

### Whitespace Philosophy

The system is *generous but not editorial-magazine generous*. Sections at 96px breathe enough to feel premium without becoming so airy that the page reads as marketing slop. Cards inside sections sit close (24px gutters) to signal density and information richness — Supermemory wants to read as "we have a lot to show you" without overwhelming. The contrast is deliberate: open between sections, dense inside them.

## Elevation & Depth

The system has **no shadows on marketing surfaces.** Depth is signaled through:

1. **Tonal blue layers.** The stack from background to foreground:
   - Layer 0 — paper-blue canvas (`{colors.bg}` — #f5f9ff)
   - Layer 1 — white card (`{colors.surface}` — #ffffff)
   - Layer 2 — tinted blue card (`{colors.card-blue}` — #ddebff)
   - Layer 3 — solid blue plinth (`{colors.primary}` — #0562ef)
   - Layer 4 (special) — near-black IDE window (`{colors.ide-bg}` — #0a0e13)

2. **1px hairlines.** Every card and panel takes a 1px `{colors.border}` (#c5dbf2) stroke. The IDE window takes a slightly darker 1px stroke (~#222 or pure black at low alpha) against `{colors.ide-bg}`. Pricing-tier cards take 1px `{colors.border}`; the featured "Pro" tier replaces the border with a solid `{colors.primary}` fill.

3. **Dashed rules.** Benchmark-table row separators and FAQ accordion dividers use a dashed 1px stroke in `{colors.border-dashed}` (#0b101529 — 16% black). The dash signals "structured data row" — solid would feel too heavy.

Shadows would break the engineered feel. If a future modal or popover *must* have one, use a minimal `rgba(11, 16, 21, 0.06) 0 4px 16px` — single-tier, low-spread, no second shadow.

## Shapes

**Engineered, not friendly.** The radius personality is consciously *not* pill-shaped, *not* fully rounded. The scale tops out at 12px:

- **`{rounded.none}` 0px** — hard corners (only inside IDE syntax tokens and tiny status dots).
- **`{rounded.xs}` 3px** — micro-chips and inline code annotations.
- **`{rounded.sm}` 4px** — checkboxes, inline tags inside feature lists.
- **`{rounded.md}` 6px** — IDE editor tabs, dense form controls.
- **`{rounded.lg}` 8px** — **buttons** (primary and secondary), inputs, small CTAs.
- **`{rounded.xl}` 10px** — **cards**, illustration plinths, the IDE window outer frame, pricing tiers.
- **`{rounded.2xl}` 12px** — the largest container cards (the "Bring your data" hero card).
- **`{rounded.pill}` 9999px** — defined but reserved for circular avatars and brand-glyph badges only. **No pill-shaped buttons.**

The corner-radius story in one sentence: *engineered rectangles, never friendly pills.*

## Components

### Buttons

- **`button-primary`** — solid `{colors.primary}` fill, white text, 8px radius, 14×22px padding, 44px height, DM Sans 15px medium. The most common CTA — "Start building", "Get Pro", "Talk to founder", "Apply now". Hover bumps to `{colors.primary-hover}` (brighter, not darker); active deepens to `{colors.primary-deep}`.
- **`button-secondary`** — white fill on the page canvas, ink text, 1px `{colors.border}` outline, 8px radius. Used for the secondary hero CTA ("Talk to founder") and the pricing-tier "Start free". Hover gets the faintest `{colors.blue-tint}` fill.
- **`button-on-dark`** — used *only* on dark surfaces (the hero brain band, the bottom counter section). White fill, ink text, 8px radius. Acts as primary when the canvas is dark.
- **`button-ghost`** — text-only, no fill, no border. Used for tertiary nav and the "Copy" button on the npx-install snippet. Hover gets `{colors.primary-tint-05}` background.

### Navigation

- **`nav-bar`** — 64px height, paper-blue `{colors.bg}` background (matches the page so the nav reads as ambient rather than chrome), 1px bottom `{colors.border}` hairline, `bg/95` backdrop-blur on scroll. The Supermemory wordmark sits flush-left, four text links (Research / Pricing / Docs / Blog) center, and a Login dropdown + "Start building" primary CTA flush-right.
- **`nav-link-active` / `nav-link-inactive`** — DM Sans 15px medium, ink (active) vs ink-dim (inactive). No underline, no pill backdrop — minimal chrome. The active state is signaled by ink color alone.

### Cards

- **`card`** — default white card, 10px radius, 1px `{colors.border}` outline, 28px internal padding. Used for testimonial cards, feature blocks, the "How it works" right-rail screenshots.
- **`card-blue-soft`** — `{colors.card-blue}` (#ddebff) fill, same 10px radius and 28px padding. The "memory & continual learning" intro card and the secondary feature plinths.
- **`card-blue-plinth`** — solid `{colors.primary}` fill, white text, 10px radius, 48px padding. The big illustration plinths (the 3D-cube card, the brain-icon card, the "40%" stat plinth). These are the loudest blue moments on the page.
- **`card-paper`** — `{colors.paper}` (#fafafa) fill for the rate-card FAQ accordion — the *only* place the cool-blue undertone leaves the page.

### Pricing

- **`pricing-card-default`** — white fill, 10px radius, 1px `{colors.border}` outline, 28px padding. Used for "Free", "Scale", "Enterprise". Tier name in `{typography.headline-sm}`, price in `{typography.headline-lg}`, feature bullets in `{typography.body-md}` muted.
- **`pricing-card-featured`** — same dimensions as `pricing-card-default` but with `{colors.primary}` fill and white text. Used *only* on the "Pro" tier — the single visual emphasis in the pricing row. The CTA inside is `button-on-dark` (white fill on the blue card).

### IDE / Code Surfaces

- **`ide-window`** — `{colors.ide-bg}` (#0a0e13) ground, 10px radius, 18×22px internal padding. Contains macOS-style traffic-light dots (`{colors.danger}`, `{colors.warning}`, `{colors.success}`) top-left, a tab strip ("quickstart.ts" / "TS TypeScript" / "PY Python" / "$_ cURL"), and the code body. The single dark surface in the marketing system.
- **`ide-tab-active`** — `{colors.ide-elevated}` fill, white text, 6px radius. Top-rounded only on the most realistic IDE tabs.
- **`ide-tab-inactive`** — `{colors.ide-surface}` fill, dim text.

### Stats & Plinths

- **`stat-plinth-blue`** — `{colors.primary-deeper}` fill, white text, 10px radius, 28px padding. The "40%" callout and the bottom counter card. Numbers render in `{typography.numeric-stat}` (60px) or `{typography.display-counter}` (112px for the bottom number).

### Tags & Badges

- **`ordinal-tag`** — no surface, DM Mono 11px medium, 0.18em tracking, ink-dim color. Reads "01 / PLUG IN", "02 / INGEST". Never has a background — the type alone carries the role.
- **`eyebrow-tag`** — no surface, DM Mono 12px medium, 0.14em tracking, `{colors.primary}` color. The blue eyebrow above section heads.
- **`badge-soft-blue`** — `{colors.primary-tint-08}` fill, `{colors.primary}` text, DM Mono 10px medium, 0.1em tracking, 6px radius. "NEW", "BETA", "SOC 2" style indicators.
- **`badge-success`** — `{colors.success-tint}` fill, `{colors.success}` text, same dimensions as `badge-soft-blue`.

### Forms

- **`input-text`** — white fill, 1px `{colors.border}` outline, 8px radius, 44px height, DM Sans 16px regular. On focus, the border thickens to 2px and switches to `{colors.primary}`. No glow ring.

### Footer

- **`footer-block`** — paper-blue `{colors.bg}` (matches page — no contrast footer), 64px top padding, 32px side padding. Three columns of link blocks (Product / Resources / Company) in DM Sans 14px ink-muted. Wordmark left, social icons right.

## Iconography

- **Stroke icons at 1.5px weight, 18–24px box.** Lucide-style outline icons are the default — the brain glyph, the cube, the plug, the document icons inside feature cards.
- **Flat solid illustrations for hero plinths.** The white 3D cube on the blue card is solid white shapes with soft shading, not a line drawing. The brain glyph is a stylized cyan-dithered pixel illustration — the only place a pixelated/8-bit aesthetic appears.
- **Mac traffic-light dots** in the IDE window: 12px circles in `{colors.danger}` / `{colors.warning}` / `{colors.success}`.

## Responsive Behavior

| Name | Width | Key Changes |
|---|---|---|
| Mobile | < 640px | Nav collapses to logo + hamburger; product link list moves into a slide-down sheet; hero CTAs stack vertically and run full-width; feature grid drops to single-column; pricing tiers stack 1-up; "How it works" step illustrations move above text instead of beside it; section padding reduces from 96px to 56–64px; the 112px bottom counter clamps down to ~80px. |
| Tablet | 640–1024px | Nav keeps wordmark + CTA visible but collapses the four center links into a menu; feature grid runs 2-up; pricing tiers run 2-up (Free + Pro top row, Scale + Enterprise bottom row); IDE mockup remains side-by-side with the step text. |
| Desktop | 1024–1232px | Full nav with four center links; feature grid 2–3 up; pricing runs full 4-up at the upper end; container caps at 1232px. |
| Wide | > 1232px | Content width caps at 1232px and gutters absorb the rest. Nothing scales up beyond the cap — the system is bounded, not fluid-at-the-top. |

### Touch Targets

- All primary CTAs at minimum 44×44px (above WCAG AAA touch-target floor of 44px).
- Nav links have a 12px tap-pad even though the visible label is smaller.
- IDE editor tabs are 32px tall, which is tight; they're not primary interactive surfaces.

### Collapsing Strategy

- Nav center-links collapse into a slide-down sheet below 1024px.
- "How it works" alternating-side layout flattens into a vertical sequence: ordinal tag → headline → body → illustration, repeated four times.
- Pricing-card 4-up collapses to 2-up then 1-up cleanly — never reflows mid-row.
- The bottom 112px counter clamps via `font-size: clamp(36px, 6.2vw, 80px)` so it never overflows the viewport on small screens.
- Tabs inside the IDE mockup ("TS TypeScript" / "PY Python" / "$_ cURL") remain visible at all breakpoints — they're functional, not decorative.

## Do's and Don'ts

- **Do** reserve `{colors.primary}` (#0562ef) for primary CTAs, the featured pricing tier, illustration plinths, and the bottom counter. One blue, used with discipline.
- **Don't** introduce a secondary brand color, a gradient pair, or a "complementary" warm accent — the system trusts one blue, and every "we should add an orange" instinct is wrong here.
- **Do** use DM Mono for ordinal tags, eyebrows, code blocks, and metric numerals. The mono voice is what makes the system feel like a developer platform instead of a generic SaaS landing page.
- **Don't** set body prose, headlines, or button labels in DM Mono. Mono is metadata only.
- **Do** apply tight negative letter-spacing to every Space Grotesk display size (-0.025em at 32px, scaling toward -0.058em at 112px). Without it, Grotesk looks loose and unprofessional at scale.
- **Don't** mix Space Grotesk with body copy or DM Sans with headlines. The roles are non-fungible.
- **Do** use the tonal layer stack (paper-blue → white → tinted blue → solid blue → IDE near-black) to signal depth. No drop shadows on marketing surfaces.
- **Don't** introduce drop shadows, glow effects, or radial-blur halos to make a card "pop" — the tonal layers do that work.
- **Do** keep button radius at 8px (`{rounded.lg}`) and card radius at 10px (`{rounded.xl}`). The radius scale tops out at 12px.
- **Don't** use pill-shaped buttons (`rounded-full`) anywhere on the marketing site. Supermemory is engineered rectangles, not friendly pills.
- **Do** anchor every spacing decision to the 4px scale. Use the tokens; if a value isn't in the scale, the scale is wrong, not the design.
- **Don't** use pure white (#ffffff) as the page canvas — it breaks the "engineered paper" feel. The page background is `{colors.bg}` (#f5f9ff). White is for *cards on* the canvas.
- **Do** clear WCAG AA contrast on every component pair. The system is mostly safe (`ink` on `bg` ≈ 17:1, `on-primary` on `primary` ≈ 6.4:1), but `ink-dim` (#888e94) on `bg` is only ~3.4:1 — use ink-dim only for captions ≥14px, never for body running text.
- **Don't** pair `ink-dim` with `card-blue` — the contrast drops below 3:1 and even large text becomes unreadable. On `card-blue`, use `ink` or `ink-muted` instead.
- **Do** label any data row in DM Mono with positive tracking (0.1em+) so structured data reads as structured. Tables, benchmark rows, FAQ accordion headers all get this treatment.
- **Don't** use uppercase set without tracking. Uppercase at default tracking reads cramped and amateurish — every uppercase moment in this system has at least 0.1em of positive letter-spacing.
- **Do** use the dashed `{colors.border-dashed}` rule for tabular and benchmark row separators. The dash signals "structured comparison."
- **Don't** scale the page beyond 1232px max width. The system is bounded by design; fluid-at-the-top breaks the engineered-document feel.
