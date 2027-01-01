---
version: alpha
name: Huly
description: A dark-first, open-source "everything app" marketing system anchored on a near-black canvas (#0A0A0C) and a single warm amber voltage (#FF7A2F) that is used almost exclusively as a horizontal light bloom around the primary CTA pill and the hero product render — not as a button fill. Display type runs a heavy modern grotesque (Inter Display at weight 800–900) at very large display sizes (56–72px), trusting weight and scale rather than color to carry the marketing voice. Off-white cream bands (#F5F3F1) reset the rhythm between dark sections and host rounded near-black feature cards (`{rounded.xl}` ~24px). A scoped electric-blue accent (#5BA8FF) appears only inside the "Sync with GitHub" band and a single yellow sticky-note tone (#F5C84C) appears only inside the "Knowledge at Your Fingertips" band — both are sub-system scopes, not mainline tokens.
colors:
  primary: "#FF7A2F"
  primary-soft: "#FFB15C"
  primary-glow: "#FFD08A"
  primary-deep: "#E0571A"
  accent-blue: "#5BA8FF"
  accent-blue-glow: "#7DBBFF"
  accent-yellow: "#F5C84C"
  canvas-dark: "#0A0A0C"
  canvas-deep: "#000000"
  canvas-cream: "#F5F3F1"
  canvas-paper: "#FAF9F7"
  surface-card-dark: "#141416"
  surface-elevated-dark: "#1F2024"
  surface-pill: "#E8E2DA"
  ink: "#F4F5F8"
  ink-soft: "#C4C7CE"
  ink-mute: "#8A8E96"
  ink-dim: "#6F727A"
  ink-dark: "#0A0A0C"
  body-light: "#3F3F45"
  muted-light: "#6F727A"
  on-primary-pill: "#5E3B2D"
  on-dark: "#F4F5F8"
  hairline-dark: "#27272A"
  hairline-light: "#E4E4E7"
  tag-low: "#7DBBFF"
  tag-devops: "#FF9B5C"
  tag-marketing: "#D99A6A"
  tag-sales: "#F2C76D"
  tag-research: "#B89BE0"
  tag-qa: "#88C5A8"
  status-todo: "#FF8A3D"
  status-progress: "#5BA8FF"
  status-done: "#88C5A8"
  scrim: "#000000"
typography:
  display-xxl:
    fontFamily: "'Inter Display', 'Inter', -apple-system, system-ui, 'Helvetica Neue', sans-serif"
    fontSize: 72px
    fontWeight: 800
    lineHeight: 1.05
    letterSpacing: -0.025em
  display-xl:
    fontFamily: "'Inter Display', 'Inter', sans-serif"
    fontSize: 56px
    fontWeight: 800
    lineHeight: 1.08
    letterSpacing: -0.025em
  display-lg:
    fontFamily: "'Inter Display', 'Inter', sans-serif"
    fontSize: 40px
    fontWeight: 800
    lineHeight: 1.15
    letterSpacing: -0.02em
  display-md:
    fontFamily: "'Inter Display', 'Inter', sans-serif"
    fontSize: 32px
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: -0.015em
  title-lg:
    fontFamily: "'Inter', sans-serif"
    fontSize: 24px
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: -0.01em
  title-md:
    fontFamily: "'Inter', sans-serif"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 1.33
    letterSpacing: 0
  title-sm:
    fontFamily: "'Inter', sans-serif"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: 0
  body-lg:
    fontFamily: "'Inter', sans-serif"
    fontSize: 18px
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: 0
  body-md:
    fontFamily: "'Inter', sans-serif"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.6
    letterSpacing: 0
  body-sm:
    fontFamily: "'Inter', sans-serif"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: 0
  caption:
    fontFamily: "'Inter', sans-serif"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: 0
  label:
    fontFamily: "'Inter', sans-serif"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: 0
  button-lg:
    fontFamily: "'Inter', sans-serif"
    fontSize: 13px
    fontWeight: 700
    lineHeight: 1
    letterSpacing: 0.08em
  button-md:
    fontFamily: "'Inter', sans-serif"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 1
    letterSpacing: 0
  nav-link:
    fontFamily: "'Inter', sans-serif"
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: 0
  tag:
    fontFamily: "'Inter', sans-serif"
    fontSize: 11px
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: 0.01em
  date-badge:
    fontFamily: "'Inter', sans-serif"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 1
    letterSpacing: -0.02em
  code:
    fontFamily: "'JetBrains Mono', 'Fira Code', 'SF Mono', monospace"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: 0
rounded:
  none: 0px
  xs: 4px
  sm: 6px
  md: 10px
  lg: 16px
  xl: 24px
  xxl: 32px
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
  section: 96px
  hero: 128px
components:
  button-primary-pill:
    backgroundColor: "{colors.surface-pill}"
    textColor: "{colors.on-primary-pill}"
    typography: "{typography.button-lg}"
    rounded: "{rounded.full}"
    padding: 16px 28px
    height: 44px
  button-primary-pill-hover:
    backgroundColor: "{colors.surface-pill}"
    textColor: "{colors.on-primary-pill}"
    rounded: "{rounded.full}"
  button-secondary-dark:
    backgroundColor: "{colors.surface-elevated-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.button-md}"
    rounded: "{rounded.full}"
    padding: 10px 20px
    height: 36px
  button-ghost-dark:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink-soft}"
    typography: "{typography.nav-link}"
    rounded: "{rounded.full}"
    padding: 8px 16px
  button-signup-dark:
    backgroundColor: "{colors.surface-elevated-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.button-md}"
    rounded: "{rounded.full}"
    padding: 8px 18px
    height: 32px
  button-signin-dark:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.button-md}"
    rounded: "{rounded.full}"
    padding: 8px 18px
    height: 32px
  star-pill:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.nav-link}"
    rounded: "{rounded.full}"
    padding: 8px 14px
    height: 32px
  top-nav-dark:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.nav-link}"
    height: 72px
    padding: 0 32px
  hero-band:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.display-xxl}"
    padding: 96px 32px
  hero-subhead:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink-soft}"
    typography: "{typography.body-lg}"
  light-band:
    backgroundColor: "{colors.canvas-cream}"
    textColor: "{colors.ink-dark}"
    typography: "{typography.body-md}"
    padding: 96px 32px
  section-headline-light:
    backgroundColor: "{colors.canvas-cream}"
    textColor: "{colors.ink-dark}"
    typography: "{typography.display-xl}"
  section-headline-dark:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.display-xl}"
  feature-card-dark:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.xl}"
    padding: 32px
  feature-card-caption:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink-soft}"
    typography: "{typography.body-sm}"
  feature-card-title:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.title-sm}"
  product-mockup-frame:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: 0
  inbox-row:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink-soft}"
    typography: "{typography.body-sm}"
    padding: 12px 16px
  kanban-column-header:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink-soft}"
    typography: "{typography.caption}"
    padding: 8px 12px
  kanban-card:
    backgroundColor: "{colors.surface-elevated-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.md}"
    padding: 12px
  tag-pill:
    backgroundColor: "{colors.surface-elevated-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.tag}"
    rounded: "{rounded.sm}"
    padding: 2px 8px
    height: 20px
  tag-low:
    backgroundColor: "{colors.tag-low}"
    textColor: "{colors.ink-dark}"
    typography: "{typography.tag}"
    rounded: "{rounded.sm}"
    padding: 2px 8px
  tag-devops:
    backgroundColor: "{colors.tag-devops}"
    textColor: "{colors.ink-dark}"
    typography: "{typography.tag}"
    rounded: "{rounded.sm}"
    padding: 2px 8px
  tag-marketing:
    backgroundColor: "{colors.tag-marketing}"
    textColor: "{colors.ink-dark}"
    typography: "{typography.tag}"
    rounded: "{rounded.sm}"
    padding: 2px 8px
  tag-sales:
    backgroundColor: "{colors.tag-sales}"
    textColor: "{colors.ink-dark}"
    typography: "{typography.tag}"
    rounded: "{rounded.sm}"
    padding: 2px 8px
  status-dot-todo:
    backgroundColor: "{colors.status-todo}"
    textColor: "{colors.ink-dark}"
    rounded: "{rounded.full}"
    size: 8px
  status-dot-progress:
    backgroundColor: "{colors.status-progress}"
    textColor: "{colors.ink-dark}"
    rounded: "{rounded.full}"
    size: 8px
  status-dot-done:
    backgroundColor: "{colors.status-done}"
    textColor: "{colors.ink-dark}"
    rounded: "{rounded.full}"
    size: 8px
  date-badge:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.date-badge}"
    rounded: "{rounded.md}"
    padding: 8px 10px
    width: 56px
    height: 56px
  github-card:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.lg}"
    padding: 24px
  github-stat-label:
    backgroundColor: "{colors.surface-card-dark}"
    textColor: "{colors.ink-mute}"
    typography: "{typography.caption}"
  code-block:
    backgroundColor: "{colors.canvas-deep}"
    textColor: "{colors.ink-soft}"
    typography: "{typography.code}"
    rounded: "{rounded.lg}"
    padding: 24px
  knowledge-note:
    backgroundColor: "{colors.accent-yellow}"
    textColor: "{colors.ink-dark}"
    typography: "{typography.body-sm}"
    rounded: "{rounded.md}"
    padding: 16px
  knowledge-doc-card:
    backgroundColor: "{colors.canvas-paper}"
    textColor: "{colors.ink-dark}"
    typography: "{typography.body-md}"
    rounded: "{rounded.lg}"
    padding: 32px
  avatar-circle:
    backgroundColor: "{colors.surface-elevated-dark}"
    textColor: "{colors.ink}"
    rounded: "{rounded.full}"
    size: 24px
  feature-link-row:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.title-sm}"
  text-input-dark:
    backgroundColor: "{colors.surface-elevated-dark}"
    textColor: "{colors.ink}"
    typography: "{typography.body-md}"
    rounded: "{rounded.md}"
    padding: 12px 14px
    height: 44px
  footer-dark:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink-soft}"
    typography: "{typography.body-sm}"
    padding: 64px 32px
  cta-orb-band:
    backgroundColor: "{colors.canvas-deep}"
    textColor: "{colors.ink}"
    typography: "{typography.display-lg}"
    padding: 128px 32px
---

# Huly

## Overview

Huly is a dark-first marketing system for an open-source "everything app" that positions itself as the unified replacement for Linear, Jira, Slack, and Notion. The page is structured as a rhythm of dark and light bands: a near-black hero (`{colors.canvas-dark}` — #0A0A0C) carrying the headline and the product mockup, then an off-white cream band (`{colors.canvas-cream}` — #F5F3F1) hosting "Unmatched productivity" feature cards, then dark again for "Sync with GitHub", and so on, ending in a dramatic deep-black CTA band (`{colors.canvas-deep}` — #000000) with a luminous orb. The contrast between bands is intentional — it gives the page a cinematic, almost trailer-like cadence rather than the flat one-tone feel of most SaaS marketing.

The single most identifiable thing about Huly's visual identity is the **warm amber lens-flare bloom** (`{colors.primary}` — #FF7A2F, fading through `{colors.primary-soft}` — #FFB15C and `{colors.primary-glow}` — #FFD08A) that wraps the primary CTA pill and the hero product mockup edge. Crucially, amber is *not* a button fill — the actual "SEE IN ACTION" surface is a warm ivory pill (`{colors.surface-pill}` — #E8E2DA) with deep-brown text (`{colors.on-primary-pill}` — #5E3B2D); the amber lives outside the button as a horizontal halo, behaving like a light source rather than a chip. This is the brand's defining trick — color as illumination, not as fill.

Display type runs **Inter Display** at weights 800–900 with `Inter` as the running fallback. The hero h1 ("Everything App for your teams") sits at ~72px / 800 with tight tracking, and section heads ("Unmatched productivity", "Sync with GitHub. Both ways.") at ~56px / 800. This is heavy — closer to the weight a fintech challenger or media brand would use than the modest 500–600 most SaaS marketing reaches for. The system trusts weight and size to carry voice rather than typographic flourish.

The shape language is **soft-confident**. Feature cards are 24px radius (`{rounded.xl}`), the product mockup frame is 16px (`{rounded.lg}`), buttons and pills are fully rounded (`{rounded.full}`), kanban cards are 10px (`{rounded.md}`), tag chips are 6px (`{rounded.sm}`). There is essentially no hard 0px corner anywhere in the marketing surface — even the deepest dark feature cards are softened.

**Key Characteristics:**
- **Single brand voltage as light, not fill:** `{colors.primary}` (#FF7A2F) is rendered as a horizontal bloom around the CTA and the hero render, never as a button background. The CTA itself is a warm ivory pill (`{component.button-primary-pill}`).
- **Banded cadence:** Dark hero → cream "Unmatched productivity" → cream "Work together" → dark "Sync with GitHub" → mixed "Huly MetaBrain" → cream "Knowledge at Your Fingertips" → deep-black CTA orb. Each transition is a hard hand-off, not a gradient.
- **Heavy display type:** Inter Display at 800/900 carries the marketing voice. Body type stays at Inter regular — the system is bi-modal in weight, not in family.
- **Scoped accent colors:** `{colors.accent-blue}` (#5BA8FF) only appears inside the "Sync with GitHub" band as neon outline glow on the code editor mockup. `{colors.accent-yellow}` (#F5C84C) only appears as a sticky-note tone inside the "Knowledge" band. Neither is a mainline brand token.
- **Rounded near-black feature cards on cream:** The "Unmatched productivity" grid is the visual signature of the cream bands — `{colors.surface-card-dark}` (#141416) cards with `{rounded.xl}` (24px) corners, holding a captioned product still inside.
- **Tag pills carry desaturated category color:** Low, Devops, Marketing, Sales, Research, QA each get a soft, muted tone (`{colors.tag-low}` etc.) — no shouting reds or greens. The product UI reads as calm despite holding many colors.
- **One illuminated orb moment:** The closing "Join the Movement" CTA band uses `{colors.canvas-deep}` (true #000000, not the slightly warm hero black) with a luminous amber orb. This is the only place pure black appears.
- **8px base spacing** with major sections at `{spacing.section}` (96px) — generous, magazine-like vertical rhythm rather than the dense card-per-scroll feel of a marketplace.

## Colors

### Brand & Accent
- **Amber Bloom** (`{colors.primary}` — #FF7A2F): The single brand voltage. Used almost exclusively as a *horizontal lens-flare bloom* around the primary CTA pill and the hero product render. Does not fill any button or card surface in the marketing system. The most identifiable color in the brand.
- **Amber Soft** (`{colors.primary-soft}` — #FFB15C): The mid-stop of the bloom gradient — the falloff between the bright amber core and the outer halo.
- **Amber Glow** (`{colors.primary-glow}` — #FFD08A): The outer halo of the bloom — the edge tone that fades to transparent over the dark canvas.
- **Amber Deep** (`{colors.primary-deep}` — #E0571A): The press / pointer-down variant for the bloom — slightly more saturated, used when the CTA is being interacted with.
- **Electric Blue** (`{colors.accent-blue}` — #5BA8FF): Sub-section accent. Only appears inside the "Sync with GitHub. Both ways." band as a neon outline glow on the code-editor mockup. Never appears in the hero, footer, or any other band.
- **Electric Blue Glow** (`{colors.accent-blue-glow}` — #7DBBFF): The outer halo of the GitHub band glow — same scoping as `accent-blue`.
- **Sticky Yellow** (`{colors.accent-yellow}` — #F5C84C): Sub-section accent. Only appears as the sticky-note background inside the "Knowledge at Your Fingertips" band.

### Surface — Dark
- **Canvas Dark** (`{colors.canvas-dark}` — #0A0A0C): The hero, top nav, GitHub band, and footer base. Slightly warm near-black — never pure #000.
- **Canvas Deep** (`{colors.canvas-deep}` — #000000): True black, used only inside the closing "Join the Movement" CTA band where the luminous orb appears. The contrast against `canvas-dark` is intentional — it makes the orb feel like the deepest point of the page.
- **Surface Card Dark** (`{colors.surface-card-dark}` — #141416): The default dark feature card surface — sits on `canvas-cream` in the "Unmatched productivity" grid, on `canvas-dark` in the GitHub band.
- **Surface Elevated Dark** (`{colors.surface-elevated-dark}` — #1F2024): A slightly warmer/lighter dark used for kanban cards, tag pill backgrounds, secondary buttons, and avatar surfaces — anything that needs to read as "raised" within the dark mockups.

### Surface — Light
- **Canvas Cream** (`{colors.canvas-cream}` — #F5F3F1): The off-white reset band. Carries a slight warm/gray cast — never pure white. The "Unmatched productivity", "Work together", and "Knowledge at Your Fingertips" bands all sit on this floor.
- **Canvas Paper** (`{colors.canvas-paper}` — #FAF9F7): A whisper warmer than `canvas-cream`. Used for the document mockup card inside the Knowledge band — gives it a subtle "page on a page" lift.
- **Surface Pill** (`{colors.surface-pill}` — #E8E2DA): The warm ivory used as the "SEE IN ACTION" CTA fill. The only place this tone appears — it is the *receiving surface* of the amber bloom, not a generic button color.

### Text — On Dark
- **Ink** (`{colors.ink}` — #F4F5F8): The dominant on-dark text color. Headlines, body, nav. Cool off-white — never pure white.
- **Ink Soft** (`{colors.ink-soft}` — #C4C7CE): Body copy on dark canvas — used for the hero subhead ("Huly, an open-source platform...") and feature card body.
- **Ink Mute** (`{colors.ink-mute}` — #8A8E96): Secondary metadata, GitHub stat labels, inactive sidebar items in the product mockup.
- **Ink Dim** (`{colors.ink-dim}` — #6F727A): The faintest on-dark text — used for caption-level micro-text inside dense product UI.

### Text — On Light
- **Ink Dark** (`{colors.ink-dark}` — #0A0A0C): The dominant on-cream text color. Headlines on light bands ("Unmatched productivity") and tag-pill text. The same hex as `canvas-dark` — the system uses one near-black for both purposes.
- **Body Light** (`{colors.body-light}` — #3F3F45): Running body copy on cream bands. A notch lighter than `ink-dark` — keeps long descriptive paragraphs from feeling oppressive.
- **Muted Light** (`{colors.muted-light}` — #6F727A): Captions, sub-titles, "Tap here to continue…" hint text on light bands.

### Special
- **On Primary Pill** (`{colors.on-primary-pill}` — #5E3B2D): Deep cocoa brown for the "SEE IN ACTION" label. Reads as warm and grounded against the ivory pill — does not use plain ink-dark, because the pill is so warm that ink would feel cold.
- **On Dark** (`{colors.on-dark}` — #F4F5F8): The same value as `ink`, scoped to button labels on dark surfaces.

### Hairlines & Borders
- **Hairline Dark** (`{colors.hairline-dark}` — #27272A): 1px borders inside dark product mockups (sidebar dividers, kanban column splits).
- **Hairline Light** (`{colors.hairline-light}` — #E4E4E7): 1px borders on cream bands — almost invisible, used only on the rare card-on-cream that needs an outline.

### Tag Pills (product UI)
The product mockups display many task tags. Each carries a desaturated, friendly tone — no shouting:
- `{colors.tag-low}` — #7DBBFF (sky blue, "Low")
- `{colors.tag-devops}` — #FF9B5C (warm peach, "Devops")
- `{colors.tag-marketing}` — #D99A6A (tan, "Marketing")
- `{colors.tag-sales}` — #F2C76D (amber, "Sales")
- `{colors.tag-research}` — #B89BE0 (lavender, "Research")
- `{colors.tag-qa}` — #88C5A8 (sage, "QA")

### Status
- `{colors.status-todo}` — #FF8A3D (warm orange dot)
- `{colors.status-progress}` — #5BA8FF (cool blue dot)
- `{colors.status-done}` — #88C5A8 (calm green dot)

### Scrim
- **Scrim** (`{colors.scrim}` — #000000 at 60% opacity): The modal backdrop tone — opacity is applied at render time over the base hex.

## Typography

### Font Family
The system runs **Inter Display** for display sizes (≥32px) and **Inter** for everything else, with a `-apple-system, system-ui, 'Helvetica Neue', sans-serif` fallback stack. Inter Display is Inter's optical-display variant, with slightly tighter spacing and subtly different proportions designed for big sizes — the hero headline uses it; body type uses standard Inter.

A monospaced face — **JetBrains Mono** with `Fira Code, SF Mono` fallback — appears only inside the GitHub-band code blocks. There is no third sans family.

### Hierarchy

| Token | Size | Weight | Line Height | Letter Spacing | Use |
|---|---|---|---|---|---|
| `{typography.display-xxl}` | 72px | 800 | 1.05 | -0.025em | Hero h1 ("Everything App for your teams") |
| `{typography.display-xl}` | 56px | 800 | 1.08 | -0.025em | Section heads ("Unmatched productivity", "Sync with GitHub. Both ways.") |
| `{typography.display-lg}` | 40px | 800 | 1.15 | -0.02em | Mid-section heads ("Huly MetaBrain", "Knowledge at Your Fingertips") |
| `{typography.display-md}` | 32px | 700 | 1.20 | -0.015em | CTA-band headline ("Join the Movement") |
| `{typography.title-lg}` | 24px | 700 | 1.25 | -0.01em | Sub-section heads ("Two-way synchronization") |
| `{typography.title-md}` | 18px | 600 | 1.33 | 0 | Card-stack titles |
| `{typography.title-sm}` | 16px | 600 | 1.40 | 0 | Feature card titles ("Keyboard shortcuts.", "Team Planner.") |
| `{typography.body-lg}` | 18px | 400 | 1.55 | 0 | Hero subhead and section intro paragraphs |
| `{typography.body-md}` | 16px | 400 | 1.60 | 0 | Default running body |
| `{typography.body-sm}` | 14px | 400 | 1.50 | 0 | Card meta, feature descriptions, footer copy |
| `{typography.caption}` | 13px | 500 | 1.40 | 0 | Sidebar labels, kanban column headers, GitHub stat labels |
| `{typography.label}` | 14px | 500 | 1.40 | 0 | Form labels, "Everything you need for productive team work:" inline link rows |
| `{typography.button-lg}` | 13px | 700 | 1.0 | 0.08em | "SEE IN ACTION" — uppercase tracked CTA label |
| `{typography.button-md}` | 14px | 600 | 1.0 | 0 | Sign in / Sign up / Star Us nav buttons |
| `{typography.nav-link}` | 14px | 500 | 1.40 | 0 | Top-nav links (Pricing, Resources, Community, Download) |
| `{typography.tag}` | 11px | 600 | 1.20 | 0.01em | Task tag pills (Low, Devops, Marketing) inside product mockups |
| `{typography.date-badge}` | 28px | 700 | 1.0 | -0.02em | The "08" calendar date badge in the MetaBrain section |
| `{typography.code}` | 13px | 400 | 1.55 | 0 | Code-block contents in the GitHub band |

### Principles
The system is **bi-modal in weight**: 400 for body and 700–800 for everything that wants to carry voice. There is almost nothing in the 500–600 middle except UI labels. The hero headline is genuinely large (72px) and genuinely heavy (800) — that combination is the brand's typographic statement. Section heads stay nearly as loud (56px / 800), which is why the page reads as confident and unhedged rather than corporate-careful.

The "SEE IN ACTION" CTA is the one place uppercase + tracked type appears (`{typography.button-lg}` — 13px / 700 / 0.08em uppercase). This is intentional — uppercase tracked labels feel like a "press play" stamp, not a generic button, and the amber bloom around them reinforces the cinematic-premiere vibe.

### Note on Font Substitutes
If Inter Display is unavailable, **standard Inter** at the same weights is the closest substitute — adjust display headline tracking from -0.025em to -0.02em to compensate for the slightly looser proportions. **General Sans** or **Satoshi** also transfer cleanly. Avoid swapping in a humanist sans (Source Sans, Lato) — it softens the engineered character the brand depends on.

## Layout

### Spacing System
- **Base unit:** 4px (with 2px micro-step for tag pill padding).
- **Tokens:** `{spacing.xxs}` 2px · `{spacing.xs}` 4px · `{spacing.sm}` 8px · `{spacing.md}` 12px · `{spacing.base}` 16px · `{spacing.lg}` 24px · `{spacing.xl}` 32px · `{spacing.xxl}` 48px · `{spacing.section}` 96px · `{spacing.hero}` 128px.
- **Section padding (vertical):** `{spacing.section}` (96px) for every band transition; `{spacing.hero}` (128px) for the opening hero and closing CTA orb. This is on the high end of SaaS marketing — Huly leans editorial-airy rather than dense.
- **Card internal padding:** `{spacing.xl}` (32px) for `{component.feature-card-dark}`; `{spacing.lg}` (24px) for `{component.github-card}` and `{component.knowledge-doc-card}`; `{spacing.md}` (12px) for `{component.kanban-card}` and `{component.inbox-row}`.
- **Gutters:** `{spacing.lg}` (24px) between feature cards in the "Unmatched productivity" grid; `{spacing.xl}` (32px) horizontally between hero text and the right-rail negative space.

### Grid & Container
- **Max content width:** 1280px centered. Hero and CTA bands let the amber bloom and orb extend slightly beyond this width — the glow is allowed to bleed.
- **Hero band:** Single-column, left-aligned text block (~640px wide), product mockup centered below at full content width.
- **"Unmatched productivity" grid:** 2-column at desktop with mixed card spans — tall and wide cards intermix to give the rhythm a magazine feel rather than a uniform grid.
- **GitHub band:** 1+6 layout — a large code-editor mockup on top with a 6-up icon-and-caption row beneath (Two-way synchronization / Private tasks / Multiple repositories / Milestone migration / Track progress / Advanced filtering).
- **MetaBrain band:** Asymmetric collage — UI tiles, mobile mockups, and the "08" date badge are arranged as a loose constellation rather than a strict grid.
- **Footer:** Single horizontal row of feature links (Team Planner · Project Management · Virtual Office · Chat · Documents · Inbox) — separated by interpunct dots, not a column grid.

### Whitespace Philosophy
The page reads as **cinematic, not dense**. 96px between bands and 128px around the hero/CTA are deliberately generous — the page wants the reader to breathe between ideas. Inside each band, however, content is permitted to crowd: the dark product mockup in the hero is full-bleed within its container; the kanban cards inside it sit just 8px apart. The rhythm is "wide outside, tight inside."

## Elevation & Depth

The system departs from typical SaaS shadow systems. Depth comes from **light, not shadow.**

- **Flat (no shadow):** All cream bands, the top nav, the footer link row — 70% of the page surface.
- **Glow elevation (signature):** The hero CTA pill, the hero product mockup, and the closing CTA orb sit inside a soft amber radial bloom — `radial-gradient` from `{colors.primary}` core through `{colors.primary-soft}` mid through `{colors.primary-glow}` outer to transparent. The glow extends ~80–120px beyond the element edge. This is the system's primary elevation cue. It reads as cinematic, not webby.
- **Cool glow elevation (scoped):** Inside the GitHub band, the code-editor mockup uses the same gradient pattern but in `{colors.accent-blue}` / `{colors.accent-blue-glow}`. This is the only place a non-amber glow appears.
- **Subtle card shadow:** Dark feature cards on cream use a barely-there shadow: `box-shadow: 0 1px 2px rgba(0,0,0,0.04), 0 8px 24px rgba(0,0,0,0.06)`. The contrast between the near-black card and the cream canvas does most of the elevation work — the shadow is just an edge softener.
- **No gradients on surfaces:** Surfaces themselves are flat. Gradients exist only as light bloom *behind* surfaces.
- **Modal scrim:** `{colors.scrim}` rendered at 60% opacity — used over the dark canvas when a modal is open.

The conscious decision: shadows would feel cheap against the cinematic dark canvas. Light bloom feels expensive.

## Shapes

The corner-radius personality is **soft-confident**: nothing is hard-edged, but nothing is over-rounded either. The full scale steps up cleanly — `{rounded.xs}` 4px (status dots, micro-icons) → `{rounded.sm}` 6px (tag pills) → `{rounded.md}` 10px (kanban cards, date badge) → `{rounded.lg}` 16px (product mockup frame, code blocks, GitHub cards) → `{rounded.xl}` 24px (the signature feature card on cream) → `{rounded.xxl}` 32px (rare, used on the floating sticky-note in the Knowledge band) → `{rounded.full}` 9999px (every CTA, every nav button, the Star-Us pill, all avatars).

The system has **no 0px corner anywhere on the marketing surface** — even the deepest dark feature cards are at 24px. This is what gives Huly its "premium app, not enterprise tool" register; sharp corners would push the brand toward Linear/Notion's rigorous edge, while these soft 24px feature cards give it warmth and approachability.

The signature pairing: **a 24px rounded near-black feature card holding a fully-bleeding product still inside it.** The product still does not get its own border — the card's rounding clips it directly. This single pattern repeats across the "Unmatched productivity", "MetaBrain", and "Knowledge" bands and is most of why those bands feel cohesive.

## Components

### Buttons & Pills

**`button-primary-pill`** — The signature CTA. Warm ivory fill (`{colors.surface-pill}` — #E8E2DA), deep cocoa label (`{colors.on-primary-pill}` — #5E3B2D), uppercase tracked label in `{typography.button-lg}` (13px / 700 / 0.08em), full-pill radius, 16×28px padding, 44px height. **The amber bloom is rendered as a separate layer behind the pill** — typically a horizontal radial gradient extending ~100px beyond the right edge. Do not bake the bloom into a single asset; render the pill and the glow as separate layers so the glow can be tuned per surface.

**`button-secondary-dark`** — Used for in-mockup secondary actions. Surface-elevated-dark fill, ink label, 36px height, 10×20px padding, full-pill radius.

**`button-signin-dark`** / **`button-signup-dark`** — The top-right pair. Sign-in is a transparent ghost over the canvas (`{colors.canvas-dark}` fill = same as background, so reads as flat with just the label); Sign-up sits one tone elevated on `{colors.surface-elevated-dark}` to read as the preferred action. Both are 32px tall, full-pill, 8×18px padding.

**`star-pill`** — The "Star Us" GitHub badge in the top nav. Same 32px / full-pill geometry as the sign-in/up pair, with the GitHub mark glyph inline.

**`button-ghost-dark`** — Plain text-only nav links (Pricing, Resources, Community, Download). No surface, just `{typography.nav-link}` in `{colors.ink-soft}`. Underlines on hover.

### Top Navigation

**`top-nav-dark`** — 72px tall, flush against the canvas-dark hero. Wordmark + Huly mark flush left, four nav links centered (Pricing / Resources ▾ / Community ▾ / Download), then "Star Us" pill + Sign in + Sign up flush right. Total horizontal padding 32px. No bottom border — the nav dissolves into the hero.

### Hero Surface

**`hero-band`** — The opening band. `{colors.canvas-dark}` floor, 128px vertical padding (`{spacing.hero}`), single-column left-aligned. Holds: h1 in `{typography.display-xxl}`, subhead in `{typography.body-lg}` `{colors.ink-soft}`, then the `{component.button-primary-pill}` with its amber bloom, then a wide gap before the product mockup begins.

**`hero-subhead`** — `{typography.body-lg}` body in `{colors.ink-soft}`, 2-line max ("Huly, an open-source platform, serves as an all-in-one replacement of Linear, Jira, Slack, and Notion."). The `{ink-soft}` rather than `{ink}` choice is deliberate — the subhead is supporting cast, not co-lead.

### Light Bands

**`light-band`** — `{colors.canvas-cream}` floor, 96px vertical padding, holds section heads in `{typography.display-xl}` `{colors.ink-dark}` and feature card grids.

**`section-headline-light`** / **`section-headline-dark`** — The same `{typography.display-xl}` token, switched only by surface. Both stay at 56px / 800 — the system does not down-step head sizes between dark and light bands.

### Feature Cards

**`feature-card-dark`** — The signature card. `{colors.surface-card-dark}` (#141416) fill, `{rounded.xl}` (24px) corners, 32px internal padding. Holds a full-bleed product still in the upper portion (clipped by the card radius — no inner border) and a 2-line caption block at the bottom — title in `{typography.title-sm}` `{colors.ink}` followed by body in `{typography.body-sm}` `{colors.ink-soft}`. This is the most-repeated component on the page.

**`feature-card-title`** / **`feature-card-caption`** — The title-and-body pair inside `feature-card-dark`. Title is `{typography.title-sm}` `{colors.ink}`; caption is `{typography.body-sm}` `{colors.ink-soft}`. The caption is permitted to run 2–3 lines.

### Product Mockup Surfaces

**`product-mockup-frame`** — The hero product mockup wrapper. `{colors.surface-card-dark}` fill, `{rounded.lg}` (16px) — slightly tighter than the feature card to read as "an actual product window" rather than "a marketing card". 1px `{colors.hairline-dark}` border.

**`kanban-card`** — Tasks shown inside the kanban mockup. `{colors.surface-elevated-dark}` fill (one tone above the column), `{rounded.md}` (10px), 12px padding, body in `{typography.body-sm}`.

**`kanban-column-header`** — `{typography.caption}` 13px / 500 in `{colors.ink-soft}`, with a small status dot to the left (`{component.status-dot-todo}` etc.). Column titles are uppercase ("BACKLOG", "TO DO", "IN PROGRESS").

**`inbox-row}`** — A single notification row in the right-rail Inbox panel. 12×16px padding, avatar + name + activity description in `{typography.body-sm}` `{colors.ink-soft}`. No row borders — separation is by spacing alone.

### Tag Pills

**`tag-low`**, **`tag-devops`**, **`tag-marketing`**, **`tag-sales`** — Solid-fill pills with desaturated category color (see § Colors). 11px / 600 label in `{colors.ink-dark}`, `{rounded.sm}` (6px), 2×8px padding, 20px tall. The colors are intentionally muted — no shouting reds or saturated greens — so a kanban card holding 3 tags does not read as visual chaos.

**`tag-pill`** (default) — A neutral fallback for tags without a category color: `{colors.surface-elevated-dark}` fill, `{colors.ink}` text, otherwise identical geometry.

### Status Dots

**`status-dot-todo}`** — 8px circle, `{colors.status-todo}` (#FF8A3D, warm orange).
**`status-dot-progress}`** — 8px circle, `{colors.status-progress}` (#5BA8FF, cool blue).
**`status-dot-done}`** — 8px circle, `{colors.status-done}` (#88C5A8, sage green).

These three are the only place semantic color appears in the product UI. They are tiny on purpose — meaning is read by position, not by color volume.

### Date Badge

**`date-badge`** — The "08" calendar chip inside the MetaBrain band. 56×56px square at `{rounded.md}` (10px), `{colors.surface-card-dark}` fill, the "08" rendered in `{typography.date-badge}` (28px / 700 / -0.02em) in `{colors.ink}`. A small "TO DO" or weekday caption in `{typography.tag}` may sit beneath the digits.

### GitHub Band

**`github-card}`** — Cards inside the 6-up integration grid. `{colors.surface-card-dark}` fill, `{rounded.lg}` (16px), 24px padding. Each holds a small icon, a `{typography.title-md}` title ("Two-way synchronization"), and a 1–2 line `{typography.body-sm}` caption in `{colors.ink-soft}`.

**`code-block}`** — Code editor mockup. `{colors.canvas-deep}` (true #000) fill, `{rounded.lg}` (16px), 24px padding, code in `{typography.code}` (13px JetBrains Mono / 400). Sits inside the cool blue glow.

### Knowledge Band

**`knowledge-doc-card`** — The document mockup. `{colors.canvas-paper}` (#FAF9F7) fill — slightly warmer than the cream band it sits on, giving it a "page on a page" lift. `{rounded.lg}` (16px), 32px padding.

**`knowledge-note}`** — The yellow sticky-note. `{colors.accent-yellow}` (#F5C84C) fill, `{rounded.md}` (10px), 16px padding, body in `{typography.body-sm}` `{colors.ink-dark}`. The only place sticky-yellow appears in the system — do not reuse this color elsewhere.

### Forms

**`text-input-dark}`** — Used inside product mockups (sidebar search field). `{colors.surface-elevated-dark}` fill, `{rounded.md}` (10px), 12×14px padding, 44px tall. No outline at rest; on focus the border becomes a 1px `{colors.primary}` ring (the only place the amber appears as an outline rather than a bloom).

### Footer

**`footer-dark}`** — Dark `{colors.canvas-dark}` floor, 64×32px padding. Holds the inline feature link row ("Team Planner · Project Management · Virtual Office · Chat · Documents · Inbox") in `{typography.title-sm}` `{colors.ink}` separated by interpunct dots. No column grid — the footer reads as a single sentence.

### CTA Orb

**`cta-orb-band}`** — The closing "Join the Movement" surface. `{colors.canvas-deep}` (true #000) floor, 128px vertical padding, holds a centered headline in `{typography.display-lg}` `{colors.ink}` and a luminous amber orb beneath. The orb is the most dramatic single moment in the system — render it as a layered radial gradient (`{colors.primary}` core → `{colors.primary-soft}` → `{colors.primary-glow}` → transparent) over the deep-black floor, ~400px diameter.

## Responsive Behavior

| Name | Width | Key Changes |
|---|---|---|
| Mobile | < 744px | Top nav collapses to logo + hamburger; hero h1 drops from `display-xxl` (72px) to `display-lg` (40px); CTA pill stays full-pill but goes full-width; "Unmatched productivity" grid stacks 1-up; GitHub 6-up grid stacks 1-up; product mockups crop to a stylized mobile-frame still rather than full-detail UI. |
| Tablet | 744–1128px | Nav still horizontal, no hamburger; hero h1 at `display-xl` (56px); feature card grid 2-up; GitHub grid 2-up; MetaBrain collage simplifies — date badge and 1–2 mobile mockups visible, the rest hidden. |
| Desktop | 1128–1440px | Full layout. Hero h1 at full `display-xxl` (72px); feature cards in mixed 2-up spans; GitHub 6-up; MetaBrain full collage; orb at full ~400px diameter. |
| Wide | > 1440px | Content width caps at 1280px; the amber bloom and the closing orb are allowed to bleed beyond the content cap into the gutter. |

### Touch Targets
- Primary CTA pill is 44×~140px — well above WCAG AAA.
- Top-nav buttons (Sign in, Sign up, Star Us) are 32px tall — borderline for AAA but sized for a desktop-first marketing surface where all are mouse-targets.
- Tag pills are 20px tall and not interactive — they are visual labels inside a product still, not real touch targets.

### Collapsing Strategy
- Top-nav links collapse into a hamburger sheet below 744px; Sign in / Sign up stay outside the sheet.
- The hero amber bloom scales proportionally with the CTA — at mobile, the bloom is smaller but still present; do not drop it.
- The CTA orb at the bottom always renders at minimum 240px diameter, even on the smallest mobile — it is the brand's closing note and cannot disappear.
- Feature card grids reduce columns rather than reflow rows — 2 → 1 at the mobile breakpoint, never 4 → 3 → 2 → 1 in a single resize sweep.

## Do's and Don'ts

- **Do** treat the amber (`{colors.primary}` — #FF7A2F) as light, not as fill. The CTA pill surface is `{colors.surface-pill}` (#E8E2DA); the amber lives behind and around it as a horizontal bloom.
- **Don't** fill any button, card, or nav surface with `{colors.primary}`. There is no orange fill anywhere in the system on purpose.
- **Do** restrict `{colors.accent-blue}` to the "Sync with GitHub. Both ways." band only. It is a sub-section accent, not a brand color.
- **Don't** mix amber bloom and blue bloom in the same band. The two glows are scoped to different sections; pairing them on one surface breaks the cinematic cadence.
- **Do** use `{colors.accent-yellow}` exclusively as the sticky-note tone in the "Knowledge at Your Fingertips" band. It is a single-moment color.
- **Don't** introduce new accent colors. The system is intentionally a near-monochrome dark/cream + one amber; adding a third brand voltage will erode the "everything app, one statement" positioning.
- **Do** lean on heavy weight (700–800) for display type — Huly's voice is confident, not careful. Use weight 400 for body and weight 700+ for everything else; avoid the 500–600 middle range outside UI labels.
- **Don't** use Inter Display below 32px. At small sizes, switch to standard `Inter` — Inter Display's display-optical adjustments make it look loose at body sizes.
- **Do** use `{rounded.xl}` (24px) for the signature dark feature card on cream. This is the most-repeated shape on the page.
- **Don't** use 0px hard corners anywhere on the marketing surface. The brand has no sharp edges — even kanban cards are 10px rounded.
- **Do** alternate the band rhythm: dark hero → cream → cream → dark → cream → deep-black orb. The cadence is the page, not just decoration.
- **Don't** gradient-blend between bands. Transitions are hard hand-offs from `{colors.canvas-dark}` to `{colors.canvas-cream}` (or vice versa) — no fades.
- **Do** render the amber bloom as a separate layer behind the CTA, not baked into a button asset. The bloom needs to extend ~100px beyond the pill edge and tune per surface.
- **Don't** drop shadows on dark surfaces. Use the amber/blue bloom for elevation on dark; reserve the subtle 0 8px 24px / 0.06 shadow for dark cards on cream only.
- **Do** keep tag-pill colors desaturated. A kanban card may show 3 tags at once — saturated reds and greens would turn the product mockup into visual noise.
- **Don't** mix sentence case and title case in the same surface. Section heads are sentence case ("Unmatched productivity", "Sync with GitHub. Both ways.") — keep it consistent.
- **Do** meet WCAG AA on every component pair (this file's pairings clear AA — `{ink}` on `{canvas-dark}` ≈ 17:1, `{ink-dark}` on `{canvas-cream}` ≈ 18:1, `{on-primary-pill}` on `{surface-pill}` ≈ 7.5:1).
- **Don't** put `{colors.ink-mute}` (#8A8E96) text on `{colors.canvas-cream}` — it falls below AA at body sizes. Use `{colors.muted-light}` for muted copy on cream instead.
