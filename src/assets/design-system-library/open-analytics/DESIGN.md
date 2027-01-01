---
version: alpha
name: open-analytics
description: The design language of Open Analytics (getopen.so), the AI-native, cookieless Google Analytics alternative. White squircle plates stacked with air on a white body, neutrals that are never picked but derived from one ink at stated percentages, a single royal blue budgeted to roughly three appearances per viewport, type clamped at weight 500, and a seven-tint feature vocabulary that colors icon glyphs and feature names, never card fills. Motion is a seven-spring vocabulary with exact stiffness and damping values; the landing adds exactly one slow family (a 700ms header morph and 14px scroll reveals) and stops. Mobile is designed at 390px, desktop at 1280px, and the page body never scrolls sideways.
colors:
  # ---- the ink and the voices ----
  ink: "#292929"
  muted-foreground: "#6D6D6D"
  # ---- stage and surfaces ----
  background: "#F6F6F6"
  surface: "#FFFFFF"
  inset: "#F6F6F6"
  secondary: "#E9E9E9"
  border: "#E3E3E3"
  input: "#D9D9D9"
  hover-wash: "#F4F4F4"
  # ---- the one accent ----
  primary: "#305DDE"
  primary-hover: "#2748B8"
  on-primary: "#FFFFFF"
  ring: "#3BA6F1"
  chart-1: "#296FF0"
  # ---- the feature tint vocabulary (bg + text always ship as a pair) ----
  tint-blue-bg: "#E2EBFF"
  tint-blue-text: "#1D4ED8"
  tint-purple-bg: "#EEE9FE"
  tint-purple-text: "#6D28D9"
  tint-cyan-bg: "#E0F2F9"
  tint-cyan-text: "#0E7490"
  tint-teal-bg: "#E0F5F0"
  tint-teal-text: "#0F766E"
  tint-green-bg: "#E4F5E9"
  tint-green-text: "#166534"
  tint-pink-bg: "#FBE7F3"
  tint-pink-text: "#BE185D"
  tint-amber-bg: "#FBEEDF"
  tint-amber-text: "#92400E"
  # ---- the one dark plate (not a theme) ----
  dark-plate: "#1C1C21"
  dark-plate-text: "#F5F5F7"
  dark-plate-muted: "#A1A1AA"
  dark-plate-control: "#2C2C33"
  # ---- semantics: words and dots, never panel fills ----
  success: "#047857"
  destructive: "#B91C1C"
  on-destructive: "#FFFFFF"
typography:
  display-hero:
    fontFamily: Inter Tight
    fontSize: 2.625rem
    fontWeight: 500
    lineHeight: 1.08
    letterSpacing: -0.03em
  heading-section:
    fontFamily: Inter Tight
    fontSize: 2rem
    fontWeight: 500
    lineHeight: 1.15
    letterSpacing: -0.02em
  heading-page:
    fontFamily: Inter Tight
    fontSize: 1.25rem
    fontWeight: 500
    lineHeight: 1.25
    letterSpacing: -0.02em
  heading-card:
    fontFamily: Inter Tight
    fontSize: 1.125rem
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: -0.01em
  price-display:
    fontFamily: Inter Tight
    fontSize: 3rem
    fontWeight: 500
    lineHeight: 1
    letterSpacing: -0.02em
    fontFeature: '"tnum" 1'
  lede:
    fontFamily: Inter Tight
    fontSize: 1.125rem
    fontWeight: 400
    lineHeight: 1.55
  body:
    fontFamily: Inter Tight
    fontSize: 1rem
    fontWeight: 400
    lineHeight: 1.6
  body-sm:
    fontFamily: Inter Tight
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: Inter Tight
    fontSize: 0.875rem
    fontWeight: 500
    lineHeight: 1.25
  caption:
    fontFamily: Inter Tight
    fontSize: 0.75rem
    fontWeight: 400
    lineHeight: 1.4
  step-number:
    fontFamily: Inter Tight
    fontSize: 1rem
    fontWeight: 500
    lineHeight: 1
  eyebrow:
    fontFamily: Inter Tight
    fontSize: 0.75rem
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: 0.12em
  mono:
    fontFamily: Geist Mono
    fontSize: 0.8125rem
    fontWeight: 400
    lineHeight: 1.6
rounded:
  none: 0px
  sm: 6px
  md: 8px
  lg: 10px
  xl: 14px
  2xl: 18px
  3xl: 22px
  card: 26px
  card-lg: 50px
  full: 9999px
spacing:
  2xs: 4px
  xs: 8px
  sm: 12px
  md: 16px
  lg: 24px
  xl: 32px
  2xl: 48px
  3xl: 64px
  4xl: 80px
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.full}"
    padding: 14px
    typography: "{typography.label}"
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
    textColor: "{colors.on-primary}"
  button-secondary:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.ink}"
    rounded: "{rounded.full}"
    padding: 14px
    typography: "{typography.label}"
  button-secondary-hover:
    backgroundColor: "{colors.hover-wash}"
    textColor: "{colors.ink}"
  button-ghost:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.full}"
    padding: 10px
    typography: "{typography.label}"
  button-destructive:
    backgroundColor: "{colors.destructive}"
    textColor: "{colors.on-destructive}"
    rounded: "{rounded.full}"
    padding: 10px
    typography: "{typography.label}"
  plate:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: 28px
    typography: "{typography.body-sm}"
  plate-inset:
    backgroundColor: "{colors.inset}"
    textColor: "{colors.ink}"
    rounded: "{rounded.3xl}"
    padding: 24px
    typography: "{typography.body-sm}"
  step-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.card}"
    padding: 28px
    typography: "{typography.body-sm}"
  feature-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.card}"
    padding: 24px
    typography: "{typography.body-sm}"
  icon-chip:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.tint-blue-text}"
    rounded: "{rounded.full}"
    padding: 8px
  browser-frame:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.2xl}"
    padding: 0px
  terminal-window:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.2xl}"
    padding: 16px
    typography: "{typography.mono}"
  notice-strip:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.2xl}"
    padding: 16px
    typography: "{typography.body-sm}"
  floating-pill:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.full}"
    padding: 8px
    typography: "{typography.caption}"
  header-pill:
    backgroundColor: "rgba(217, 217, 217, 0.5) with backdrop blur"
    textColor: "{colors.ink}"
    rounded: "{rounded.full}"
    padding: 8px
    typography: "{typography.label}"
  menu-overlay:
    backgroundColor: "{colors.dark-plate}"
    textColor: "{colors.dark-plate-text}"
    rounded: "{rounded.2xl}"
    padding: 8px
    typography: "{typography.label}"
  tab-bar:
    backgroundColor: "{colors.dark-plate}"
    textColor: "{colors.dark-plate-muted}"
    rounded: "{rounded.full}"
    padding: 4px
    typography: "{typography.label}"
  tab-active:
    backgroundColor: "{colors.dark-plate-control}"
    textColor: "{colors.dark-plate-text}"
    rounded: "{rounded.full}"
    padding: 6px
    typography: "{typography.label}"
  toggle-track:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.full}"
    padding: 4px
    typography: "{typography.label}"
  toggle-thumb-active:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.full}"
    padding: 8px
    typography: "{typography.label}"
  chip-connected:
    backgroundColor: "{colors.tint-blue-bg}"
    textColor: "{colors.tint-blue-text}"
    rounded: "{rounded.full}"
    padding: 4px
    typography: "{typography.caption}"
  chip-imported:
    backgroundColor: "{colors.tint-cyan-bg}"
    textColor: "{colors.tint-cyan-text}"
    rounded: "{rounded.full}"
    padding: 4px
    typography: "{typography.caption}"
  chip-discount:
    backgroundColor: "{colors.tint-green-bg}"
    textColor: "{colors.tint-green-text}"
    rounded: "{rounded.full}"
    padding: 4px
    typography: "{typography.caption}"
  chip-inline-pill:
    backgroundColor: "{colors.tint-blue-bg}"
    textColor: "{colors.tint-blue-text}"
    rounded: "{rounded.full}"
    padding: 2px
    typography: "{typography.body}"
  chat-question:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.2xl}"
    padding: 12px
    typography: "{typography.body-sm}"
  chat-answer:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.2xl}"
    padding: 12px
    typography: "{typography.body-sm}"
  list-row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: 8px
    typography: "{typography.body-sm}"
  list-row-hover:
    backgroundColor: "{colors.hover-wash}"
    textColor: "{colors.ink}"
  integration-row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xl}"
    padding: 16px
    typography: "{typography.body-sm}"
  input-field:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: 12px
    typography: "{typography.body-sm}"
  pricing-tier:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: 28px
    typography: "{typography.body-sm}"
  pricing-tier-dark:
    backgroundColor: "{colors.dark-plate}"
    textColor: "{colors.dark-plate-text}"
    rounded: "{rounded.card}"
    padding: 28px
    typography: "{typography.body-sm}"
  proof-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xl}"
    padding: 12px
    typography: "{typography.caption}"
  faq-row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: 16px
    typography: "{typography.body-sm}"
---

# Open Analytics

## Overview

For founders and small product teams who want their traffic numbers without the Google Analytics learning curve, Open Analytics is calm, literal, and quietly engineered. The one visual cue is the plate: a large-radius squircle card in white, resting on white, separated from its neighbors by nothing but air, holding a tinted icon chip, a colored feature name in Inter Tight at weight 500, and one or two short sentences of muted grey underneath. Weight 500 is the ceiling of the type system, so hierarchy comes from size, ink-versus-muted color, and spacing, never from heaviness. Blue is budgeted, not sprinkled: at most three appearances per viewport, the primary button, one tinted phrase in the hero, and one active indicator. The product moves like one hand because it owns a seven-spring motion vocabulary and refuses to grow it. The brand refuses the dark-gradient developer-tool dashboard, the acronym-heavy enterprise console, decorative card hover effects, and any page where every element carries the same visual weight. It reads closer to a Linear pricing page or Stripe Press than to Datadog or a stock Tailwind template.

## Colors

The system's one idea: derive, do not pick. A neutral is never chosen by eye. It is the ink mixed into transparency at a stated percentage, so every grey in the product agrees by construction. The hexes below are the rendered equivalents for token systems that cannot express `color-mix`. The percentages are the law. The product uses only 4, 5, 10, 12, and 14 percent.

`ink #292929` is every word that matters. Use on headlines, body copy, prices, and button labels on grey fills. Not for fills, not for hairlines, and pure black `#000000` never appears anywhere, not even in the dark plate. Edge: when a heading feels weak, raise its size or move its muted half to ink. Never darken past ink and never raise the weight.

`muted-foreground #6D6D6D` is the second voice. Use on the muted half of a two-tone headline, sub-copy under headings, feature-card body text, metadata, inactive tab and toggle labels. Not for text the user must act on. Edge: on the grey stage it still reads at 4.8:1, so it may sit on `background` when the copy is genuinely secondary.

`background #F6F6F6` is the grey stage, and it is NOT the page background. Use it as card insets (`plate-inset` wells) and as the full-height backdrop of standalone moments such as login, onboarding, and marketing hero art. Not as the body color of an app screen. The body is white; the body shows through overscroll bounce, and grey peeking past a white screen reads as a different page. Edge: a screen that wants the stage paints its own full-height backdrop, deliberately.

`surface #FFFFFF` is the plate. Use on every card, bubble, panel, tier, popover, and menu that sits above the page. Not as a text color. Edge: any surface below a modal gets a low-opacity black scrim, never a dimmed `surface`.

`secondary #E9E9E9` is the quiet control fill. Use on the "Watch demo" button, the toggle track, and the pending or disabled chip. Flat, borderless, no shadow. Not for hover states (that is `hover-wash`), not for dividers. Edge: its hover mixes 5 percent ink in, which is `hover-wash`.

`border #E3E3E3` and `input #D9D9D9` are hairlines. In truth they are ink at 12 and 14 percent; the hexes are those mixes resolved on white. Use `border` on plates, rows, and popover rims, and `input` on form fields at rest and the floating header's rim. Not for decoration, not at 2px. Edge: need a stronger divider? Raise the ink percentage within the 4 to 14 ladder. Never reach for a grey hex from a stock palette.

`hover-wash #F4F4F4` is ink at 5 percent, resolved. It is the only hover geometry this system allows: rows and quiet buttons take this wash. Cards do not lift, and the wash never appears on a card surface. Edge: on the grey stage the wash is still ink at 5 percent, so it darkens the stage rather than lightening it.

`primary #305DDE` is the action color and the brand voltage. Use on the primary CTA, one tinted phrase in the hero headline, the chat-question bubble, the filled dots of the compare table, the logo mark, and the inline MCP pill in the hero sub-copy. Not for backgrounds of sections, not for dividers, not for decorative shapes, not for links in body copy en masse. Budget: at most three appearances per viewport; a fourth is decoration and gets removed. Edge: `primary-hover #2748B8` exists only as the hovered and pressed state of a primary surface. `chart-1 #296FF0` is the accent's chart cousin: the primary line on every chart, with secondary series staying ink at 40 percent alpha rather than picking a second hue.

`ring #3BA6F1` is focus only. Use as a 3px ring at 50 percent opacity on `:focus-visible` of every interactive element. Never removed, never repurposed for hover, selection, or decoration. Edge: on the dark plate the same ring applies; the plate is dark, the ring is not re-themed.

**The tint vocabulary.** Seven tints, each a bg and text pair that always ships together: `tint-blue-bg` with `tint-blue-text`, `tint-purple-bg` with `tint-purple-text`, `tint-cyan-bg` with `tint-cyan-text`, `tint-teal-bg` with `tint-teal-text`, `tint-green-bg` with `tint-green-text`, `tint-pink-bg` with `tint-pink-text`, `tint-amber-bg` with `tint-amber-text`. The pair is referred to below by its short name (`tint-blue` means both halves). They appear in exactly three places: the halftone-dot gradient painted into a step card's top-left corner (bg tint, fading to surface before the card's midpoint), the feature-name heading, and the icon glyph beside it. The icon's tile stays white; the glyph carries the color, not the chip. The shipped mapping: tint-cyan is step 01 and Live globe. tint-green is step 02, Revenue attribution, Visitor journeys. tint-pink is step 03, Realtime, Campaigns and UTMs, Fast by construction. tint-purple is Integrations, Custom events. tint-amber is Web vitals, Privacy first. tint-teal is No cookies, Team and roles. tint-blue is the hero's inline MCP pill, Public dashboards, and the `Connected` status chip. Status chips are the only other consumers: Connected is tint-blue, Imported is tint-cyan, the yearly `-20%` marker on the pricing toggle is tint-green. Edge: never use a tint as a card fill, button fill, section background, or body-copy color. If a tint appears on a large area, the area is wrong, not the tint.

**The dark plate `#1C1C21`** is one accented moment, not a theme. Use it on the enterprise (Custom) pricing tier, the closing CTA block, the floating tab bar over the hero screenshot, and the mobile menu overlay. Inside it, headings flip to `dark-plate-text #F5F5F7` (never pure white; pure white glows against it), sub-copy to `dark-plate-muted #A1A1AA`, quiet controls and the active tab pill to `dark-plate-control #2C2C33`, and the primary button keeps its light-mode hex. Not for sidebars, not for footers, not for code blocks. Edge: the product does ship a true dark mode built from the same recipe, re-inked from `#EDEDED` on `#191919` with border percentages raised 2 points and semantic text moving from the 700 row to the 400 row. This file specifies the light system the marketing page lives in.

**Semantics.** `success #047857` and `destructive #B91C1C` are words and small dots, never panel fills. A success state is a sentence with an emerald dot beside "All systems operational", the ✓ line in the terminal window, a green circle-check in the install card. Destructive is a red dot in the compare-table legend and the fill of `button-destructive`, which exists only as the confirm step of a destructive flow. Edge: a green card is never the answer. If the state deserves emphasis, the sentence gets stronger, not the surface.

State coverage for interactive surfaces: default is the rest state. Hover changes color only, either `hover-wash` on quiet elements or `primary-hover` on the accent, in 100 to 180ms. Active adds the physical press (`translate-y-px` plus scale 0.98) on buttons. Focus is the 3px `ring` at 50 percent on `:focus-visible`, never removed. Disabled is opacity 0.5 on the control itself, never on the plate that holds it. Loading keeps the label and adds a 14px ring spinner to its left; the control's width must not jump.

## Typography

Two families, both self-hosted. Inter Tight (variable, weight range 300 to 500) carries everything: display, body, labels, prices, buttons. Geist Mono (400 to 500) is applied at the base layer to `code, kbd, samp, pre` and appears in the terminal snippet and code-formatted paths, never for prose emphasis. A font CDN is a build-time network dependency and has failed in production; keep the woff2 files in the repo.

The weight ceiling is the identity. Weights above 500 do not exist visually; the variable font clamps there. `font-semibold` and `font-bold` are the fastest way to make the page look like a different product. Hierarchy comes from size, from ink-versus-muted color, and from spacing, never from heaviness. Everything is sentence case: buttons, tabs, titles, labels. Title Case reads as decorated, not written.

`display-hero` opens the page, once per page. Use on the hero statement only, with `text-wrap: balance`; one phrase may carry `primary` while the rest stays ink. Not for section headings, not for pricing. Edge: it steps down toward 2rem under 640px and holds two lines; a two-line hero never wraps to three, and it never clips past the viewport. If the sentence does not fit at 390px, shorten the sentence, not the font.

`heading-section` carries the statements between bands, centered above their plates. Use it as a two-tone sentence: first clause ink, second clause `muted-foreground`, inline in the same element, never two separate headings and never a colored second half. Not for card titles. Edge: a section statement longer than about twelve words is two sections.

`heading-page` is the app screen title (`text-xl`, weight 500, tight tracking) in the title row, with exactly one control beside it. `heading-card` names what is inside a plate. On feature cards the name takes the card's tint-text color; structural titles (Installation, Referrers) stay ink. Edge: if the icon glyph and the tinted name disagree in color, the icon is wrong. Recolor the glyph, never the heading.

`price-display` fills the $9 / $19 / $49 slot. Use with tabular figures; the `/mo` suffix drops to `body-sm` muted on the same baseline. Not for stat counters elsewhere. Edge: the yearly toggle shows the real math ("$7.20/mo billed yearly"), never the slogan "save 20%".

`lede` is the hero sub-copy, one or two sentences in muted-foreground. `body` is long-form prose. `body-sm` is the UI voice: 14px does almost all the talking inside cards. Use it for subtitles, FAQ questions, table cells, visitor names, list rows. Not captions to fake density. Edge: do not shrink to `caption` to fit more rows; the card scrolls instead.

`label` marks buttons, tabs, and toggle segments. Weight 500, no tracking, no uppercase, ever. `caption` is 12px secondary lines: timestamps, legend text, the "No card required" reassurance. `eyebrow` is the one permitted uppercase, 0.12em tracked muted, and only where a section genuinely needs naming. Most sections skip it. `step-number` is the small muted 01 / 02 / 03 above a step-card title, only for true sequences; this brand does not number features.

Numbers that sit in columns or update in place always set `tabular-nums`. Money and counts always. An odometer that jitters its neighbors as it ticks is a bug, not a flourish.

## Layout

The page is not divided by rules; it is composed of plates. Each section is a self-contained squircle panel and the page background showing between plates is the only boundary. No `<hr>`, no full-width border-b between sections. Sibling plates are spaced by the parent's `gap`, never by per-child margins that collapse or double. The last plate is not pinned to the viewport bottom; the page ends with the same breathing room it uses between plates.

Frames and widths are per-scope, not global. The marketing frame is one column at `max-w-6.5xl` (76rem, halfway between Tailwind's 6xl and 7xl), padded `px-4 sm:px-6`, sections stacked 48px apart on mobile and 80px on desktop, with matching bottom padding. App screens sit on a white body under a fixed 56px header compensated by 56px of top padding; content runs `max-w-6xl` on dashboard pages and `max-w-5xl` on list and picker screens, plates stacked at 24px gaps, with a deliberate deep bottom padding (about 144px) so content never ends pressed against the viewport edge. Reading surfaces (docs, legal) hold roughly 65ch of running text. Center everything with `mx-auto`.

The responsive contract is exact, because viewport mismatch is the failure this file exists to kill. Design at 390px and at 1280px; the middle takes care of itself. Below the 640px breakpoint: plates stack to one column; any horizontal arrangement (sentence plus button, label plus toggle) becomes a vertical stack with the action last; squircle radii step down (card 50px to 26px, inset 44px to 22px); the header collapses to logo, primary CTA, hamburger; CTAs go full-width inside their plate's padding; the display steps down toward 2rem and the hero holds two balanced lines. Wide content (tables, code, charts, the compare table) scrolls inside its own `overflow-x: auto` container. The page body never scrolls sideways, and the root sets `overflow-x: clip` as the guarantee. Nothing, not a headline, not a button label, not a badge, ever clips past the viewport edge.

Density. Inner card grids gap at 12px; stat cards run `grid-cols-2 sm:grid-cols-4`, content cards `sm:grid-cols-2`. App content plates stack at 24px; marketing bands at 48px mobile and 80px desktop. All spacing comes from the 4px-anchored scale: if 13px seems right, the answer is 12 or 16.

Optical alignment is a system, not a taste. Card header strips hold the 16px muted icon, the `body-sm` title at 80 percent ink, and the optional status chip on one shared centerline. List rows are exactly 32px tall so baselines align across adjacent cards. The title row of an app screen holds the page title and exactly one control, right-aligned on the same centerline; two controls means one belongs inside a plate. In a chat vignette, questions align right and answers align left, and the bubble column shares one max width. When two elements look like they should line up and do not, the fix is a shared centerline or a shared slot, never a one-off margin.

One idea per plate. A plate holds one vignette and at most two short sentences of `body-sm`. If it wants more, it becomes two plates. Cards in a row share a fixed content height and scroll internally rather than growing with their data; the grid's baseline is sacred.

## Elevation & Depth

Elevation is binary: a thing is resting or it is floating. There is no ramp, and nothing in between. Blur-heavy halos and ten-step elevation scales read as foreign.

Resting is every plate: a 1px `border` hairline plus `0 1px 2px rgba(0,0,0,0.06)`. That pair is the plate at rest, and it never changes on hover.

Floating is dropdown panels, the floating pill, proof cards, the browser frame over the hero, the mobile menu overlay: `0 1px 2px rgba(0,0,0,0.08), 0 8px 24px rgba(0,0,0,0.08)`.

Cards do not lift, deepen, scale, or glow on hover. Hover changes color only. The one glass surface is the scrolled landing header: a translucent grey fill (#D9D9D9 at 50 percent), a faint #8F8F8F-at-30-percent rim, backdrop blur around 24px with saturate 1.25, a white top inset highlight at 35 percent and a hairline bottom inset at 12 percent, plus the floating shadow, plus a whisper of noise texture at `mix-blend-overlay` so the blur does not read as plastic. Every other surface is opaque.

## Shapes

Corners are large and continuous. Every plate reads as a squircle, meaning continuous-curvature corners (Apple-style), not circular arcs. The production implementation is a CSS `shape()` clip-path parameterized by two custom properties (clip radius 14px and handle 2.25px at mobile, 20px and 3px at desktop), with `corner-shape: squircle` where supported and plain `border-radius` as the fallback (26px mobile, 50px desktop). A sharp-cornered box, or a Tailwind `rounded-lg` plate, reads as a different product.

The radius scale is one base multiplied: `--radius` is 0.625rem (10px) and the ladder runs `sm` at 0.6x, `md` at 0.8x, `lg` at 1x, `xl` at 1.4x, `2xl` at 1.8x (notices and strips), `3xl` at 2.2x, `card` at 26px, `card-lg` at 50px. The ladder is the whole vocabulary; a bespoke one-off radius is never allowed.

`full` (9999px) is reserved for true pills: buttons, tabs, chips, the floating header, the toggle track and thumb, the icon chip. Plates and their insets ride the squircle silhouette. Insets and nested wells sit at `3xl` (22px, stepping to 44px on desktop inside the largest plates) so they read as carved from the plate, not pasted on it. Small inner elements (inputs, row hover shapes, table cells) take `lg` or `md`. `sm` exists only for tiny visuals like the terminal's traffic-light dots. The brand refuses sharp corners on anything a user can touch, and refuses roundness as decoration on anything they cannot.

## Motion

Motion is a small vocabulary that refuses to grow, and it is specified here with the same precision as the colors because the header morph and the traveling tab indicator are the two moves an implementation most often gets wrong. The app moves in springs (the `motion` package); the landing moves on a slower CSS clock. Micro fades that accompany springs run 0.1s to 0.18s `easeOut`. No chrome animation uses a duration tween longer than 0.2s. If it feels slow, lower the damping before lengthening the duration.

The spring vocabulary, all of it:

| Name | stiffness / damping | Used for |
| --- | --- | --- |
| PANEL | 550 / 38 | dropdowns, menus, boards, toggles, anything that opens in place |
| LAYOUT | 550 / 40 | measured height and width animation, sliding pills, marker moves |
| POP | 400 / 26 | modal and dialog entrance |
| POP_EXIT | 380 / 28 | modal exit, slightly softer so it gets out of the way |
| BANNER | 400 / 30 | the floating pill, page-level banners |
| FLICK | 900 / 50 | icon micro-moves: a chevron turning, a glyph swap |
| CHART | 300 / 25-30 | chart tooltips and crosshair followers |

Do not add an eighth spring. When a new component appears, it borrows from this table, and that inheritance is why a menu, a modal, and a tab bar built months apart feel like siblings.

Signature moves, in the order an implementation meets them.

The header morph is the landing's signature. The header begins as a full-width transparent bar (56px tall, 64px on desktop, max-width 4xl, borderless) and, past a scroll threshold, morphs into a floating glass pill: margin-top 12px, height 44px (48px on desktop), max-width narrowing to roughly 42rem (full width minus 24px on mobile), wearing the glass recipe from Elevation and Depth. The transition runs 700ms at `cubic-bezier(0.32, 0.72, 0, 1)` across max-width, height, margin, padding, background-color, border-color, and box-shadow in one composited pass, driven by a `data-scrolled` attribute so the browser interpolates everything rather than JS animating styles. The header keeps constant flow height so the page never reflows under it; only the pill inside morphs. The noise texture fades in with the glass over the same 700ms. Scrolling back to the very top restores the bar. Menus that open from the header still use the snappy PANEL spring: the slow clock is for scroll effects only, and pointer interactions never wait on it. On mobile the pill holds exactly three items, logo, primary CTA, hamburger, and they keep their slots through the morph; the menu opens as a dark overlay panel directly beneath the pill, never a full-height drawer sliding from the edge.

Scroll reveals are one primitive used everywhere: opacity 0 to 1 and translate 14px to 0 over 0.7s `ease-out`, fired once by an IntersectionObserver with `rootMargin: "0px 0px -10% 0px"`, after which the observer disconnects. Reveals never replay on scroll-up. Stagger siblings in 80ms beats (the hero runs 80, 160, 320). Three staggered children is the tasteful maximum; a ten-item cascade is a loading screen. 14px is the whole travel. Sections do not fly in from off-screen. Hero product shots enter slightly springier (stiffness 420, damping 30 to 34) than the text around them.

The sliding highlight covers menus, segmented controls, tab bars, and the pricing toggle: the active state is one shared element that travels between items (a `layoutId` pill at LAYOUT), never a per-item background flip. The eye follows the object; repainting reads as flicker. This is exactly how the Overview, Visitors, Funnels, Live globe indicator behaves, and how the Monthly and Yearly thumb slides.

The label mask is how the floating tab bar changes words. The active pill is a fixed window and labels slide behind it: the incoming label enters from the travel direction at 110 percent of its own width, the outgoing exits a fixed 130px the other way (a percentage would leave the old label's tail visible when the pill grows toward a longer word). Both ride LAYOUT, clipped by the pill, at full opacity throughout. The pill's width and height follow the measured label via LAYOUT springs. The mask does the work, not a fade.

Measured-height choreography runs multi-step dialogs and FAQ disclosures: one constant panel whose height animates to the measured size of each step (LAYOUT, via ResizeObserver on the border box) while steps slide horizontally through it (x ±12px, 0.16s, popLayout; Back reverses the direction). The panel is the constant; the content travels.

Data arrives by focus, not by pop. When skeleton content lands, run a one-shot animation, not a transition, from opacity 0.4 plus blur(4px) to sharp over 0.3s, and keep `filter: blur(0)` on the element afterwards. Chrome never waits: frames, headers, titles, and toggles render real on the first frame; only the data area skeletons, and each skeleton line sits in the same line-height slot as the text it stands for so the swap moves nothing. The skeleton bar itself is `muted-foreground` at 15 percent, pulsing by a slow background-position sweep (2s linear, started out of phase so two bars never sync).

Hover is color transitions only, plus at most one 2px translate on an inline arrow (`duration-200`). Cards do not lift, scale, or glow. The button press (`translate-y-px` plus scale 0.98) is the only geometry the pointer ever causes.

Toasts have two physical signatures, both under 0.35s at `cubic-bezier(0.5, 1, 0.89, 1)`: success is a contented pulse (scale 1, 1.025, 0.99, 1 over 0.32s) and error is a refusal shake (translateX 0, -3px, 3px, -3px, 0 over 0.28s). Alternate odd and even keyframe copies so repeated toasts of the same kind still replay.

Ambients are rare and tiny, one per screen at most: a scroll chevron bobbing 2.5px on a 1.4s `easeInOut` loop, a pulsing status dot, a shimmer sweeping a primary CTA every 3.5s with the sweep spanning the first 75 percent of the cycle and then resting.

Rules. Everything that unmounts exits (AnimatePresence or equivalent); nothing blinks out. Enter and exit are asymmetric: exits are always faster than entrances (0.1s fades out against 0.16s in, POP against POP_EXIT). Things arrive with presence and leave without ceremony. Respect `prefers-reduced-motion`: reveals collapse to visible, ambient loops stop, springs may snap. Information never lives only in the motion. Never animate layout you did not measure; a `height: auto` tween is not the measured-height choreography. The wall clock is not a render input: countdowns and clocks subscribe to a ticking store in minute buckets rather than reading `Date.now()` in render.

## Components

Buttons. All pills, all physically press (`active:translate-y-px active:scale-[0.98]`). `button-primary` carries a crafted bevel: border and background are color-mixed from primary toward a deep indigo (#3A3480), with `inset 0 1px 0 rgba(255,255,255,0.22)` on top and a dark inset at the bottom, lightening toward pure primary on hover. A trailing chevron appears only when the button advances a flow: "Get started free ›" earns it, "Watch demo" does not. Default is label typography on 14px vertical padding, full-width on mobile inside its plate's padding. Hover is `primary-hover`. Active is the press. Focus is the 3px ring at 50 percent. Disabled is opacity 0.5 on the control. Loading keeps the label and adds a 14px ring spinner to its left; the width must not jump. `button-secondary` is the flat grey workhorse (footer actions, "Back", notice buttons), hover washing to `hover-wash`. `button-ghost` is text-only for tertiary actions like "See all ›". `button-destructive` fills red only at the confirm step, and its label names the object: "Delete site", not "Yes". App chrome sizes run h-9 default, h-8 small, h-7 extra-small; marketing CTAs run larger.

The mini card, meaning every data card, is the same two-layer sandwich. An outer squircle plate (surface, border, resting shadow, 4px padding) holds a header strip (16px muted icon plus a `body-sm` title at 80 percent ink, an optional status chip on the title's own centerline, and a "See all ›" whose arrow slides 2px on hover) and an inner `plate-inset` well with a fixed height, five 32px rows plus padding, inside which longer lists scroll. Fixed height is load-bearing: cards never grow with their data, and the grid's baseline is sacred. When content overflows, a 24px round chip with a chevron sits bottom-right, bobbing 2.5px on a 1.4s loop and fading out at the scroll end so it never covers the last row's numbers. Scrollbars are hidden; a bottom scroll fade masks mid-list overlap. Rows are 32px tall with a full-bleed hover-wash, percentage bars behind numbers where relevant, tabular-nums on values.

The tab bar floats over the hero product shot on the dark plate: `tab-bar` (dark-plate, full radius, 4px padding) holding `tab-active` (dark-plate-control pill, dark-plate-text label). The active pill is the sliding highlight; the label change is the label mask. On mobile the bar centers over the shot and its pill never widens past the shot's inner padding. Menus that open from chrome use the dropdown panel pattern: a pill trigger anchors a floating panel (floating shadow, border, 18px-plus radius, surface) entering at PANEL with a small y and scale offset, exiting faster. Items are 32px rows with hover-wash; the active item gets the moving highlight, not a repaint. Close on outside pointerdown and on Escape, always.

The header exists in two states and one mobile menu. At rest it is the transparent bar with the logo left, the GitHub mark and primary CTA right, and the hamburger on mobile. Scrolled, it is `header-pill`: the glass recipe, full radius, the same three slots in the same order, morphing over 700ms as specified in Motion. The hamburger opens `menu-overlay`: a dark-plate panel directly beneath the pill, full radius on the container, items as 32px rows in dark-plate-text with dark-plate-muted for secondary lines, entering at PANEL, icon swaps inside it on FLICK. The overlay never becomes a full-height edge drawer, and the page behind it does not jump when it opens.

Modals pop, never slide from an edge: a low-opacity black backdrop fading over about 0.15s, the panel at POP from opacity 0 and scale 0.96, exiting at POP_EXIT. Multi-step flows use the measured-height choreography. The footer strip is a fixed 48px row with "Back" (secondary, extra-small) left and the primary action right. Escape hatches are honest: offer "I'll do this later" only when later is genuinely fine, and make it go somewhere real.

Notices, pills, and empty states. A `notice-strip` is one bold opening claim plus one muted sentence plus one secondary action, stacked vertically with the action last under 640px, living exactly as long as the state it describes. No dismiss button. The `floating-pill` is the app-wide standing condition (a failed payment): fixed, centered, full radius, floating shadow, an 8px status dot pulsing when urgent, entering at BANNER from y -8, the whole pill linking to where the state resolves. State pills never dismiss themselves; event pills retire after about 6s. Empty states are invitations: one claim, one plain sentence, one action, and never fake data without labeling it as sample.

Marketing furniture. `step-card` wears its tint as the halftone-dot corner (bg tint fading to surface before the midpoint) with a muted `step-number` and an ink heading, and holds one vignette: the terminal window in step 01, the installation card with its green circle-check in step 02, the live referrers list in step 03. `feature-card` pairs a white `icon-chip` (the glyph takes the tint-text color; the tile stays white) with a tinted heading and one muted sentence. `chat-question` bubbles are primary-filled and right-aligned; `chat-answer` bubbles are surface with a hairline border, left-aligned, numbers in tabular-nums staying ink. `integration-row` carries the source's own brand glyph at low saturation, with Connected (tint-blue) and Imported (tint-cyan) chips meaning different things (connected reports live, imported reports history); a pending row drops to 50 percent opacity with a secondary "Import" button. `pricing-tier` marks the recommended plan with a primary 1px inner border, never a scale transform; the monthly and yearly `toggle-track` rides the sliding-highlight spring with `toggle-thumb-active` traveling between segments, and the yearly label carries the `chip-discount` marker with real math, not "save 20%". `pricing-tier-dark` is the enterprise plate wearing the one dark moment, its primary button keeping the light hex. The compare table speaks in symbols: filled primary dot is included, hollow primary circle is limited, destructive dot is not available, with a legend in caption type. `faq-row` is a plain disclosure: question left in ink, chevron right turning on FLICK, answer opening with measured-height choreography, separation between rows a hairline rather than cards. `proof-card` entries ("#2 Product of the Day", the Startup Fame badge) live only in the closing strip: icon left, a muted caption over an ink label, floating shadow. The `browser-frame` around the hero product shot keeps the traffic-light triad and clips the shot to its silhouette, and the warm bokeh behind it is the only photograph on the page. The `terminal-window` runs Geist Mono with a `$` prompt and a success line in `success`, traffic-light dots at `sm` radius.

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

## Do's and Don'ts

- Do design at 390px and 1280px and stack horizontal arrangements vertically under 640px with the action last. Don't ship a layout where the headline, the primary button, or a badge clips past the viewport edge on a phone; the root carries `overflow-x: clip` and wide content scrolls inside its own container, never the body.
- Do let the gap between plates be the only section divider, 48px on mobile and 80px on desktop of white page background. Don't paint the page background grey, and don't drop an `<hr>` or a full-width border-b between bands; the body is white and the stage lives inside cards and standalone moments.
- Do respect the weight ceiling: nothing above 500, ever. Don't reach for `font-semibold` when a heading feels weak; raise the size or move the muted half to ink.
- Do keep sentence case everywhere and the two-family system (Inter Tight, Geist Mono). Don't set buttons or tabs in Title Case, add a third typeface, or put an uppercase tracked eyebrow over a section that did not earn one.
- Do keep primary to at most three appearances per viewport: the one CTA, one hero phrase, one active indicator. Don't paint a fourth blue into an icon background, a link paragraph, or a section header; the fourth blue is decoration and gets removed.
- Do keep tints on the halftone corner, the feature name, the icon glyph, and the three status chips. Don't use a tint as a card fill, a button fill, a section background, or a body-copy color; the icon tile stays white and the glyph carries the color.
- Do derive every neutral from ink at 4, 5, 10, 12, or 14 percent. Don't pick grey hexes by eye or let a Tailwind slate, gray, or zinc palette sneak into the build.
- Don't invent elevation: resting is the hairline plus `0 1px 2px rgba(0,0,0,0.06)`, floating is the two-part 8 percent shadow, and nothing exists between them. Do keep hover a color wash only; a card that lifts, scales, glows, or grows a shadow under the pointer is a different product, and the button press is the only geometry the pointer causes.
- Do give every plate the squircle silhouette, 26px on mobile stepping to 50px on desktop, with insets at 22px (44px inside the largest plates). Don't ship a `rounded-lg` plate, a bespoke one-off radius, or a pill-shaped card; `full` belongs to buttons, tabs, chips, and the header.
- Do implement the header morph as one 700ms `cubic-bezier(0.32, 0.72, 0, 1)` transition driven by a `data-scrolled` attribute, with constant flow height so the page never reflows. Don't animate the header's styles from JS frame by frame, don't let content jump when the pill forms, and don't slow the menus that open from it; they stay on the PANEL spring.
- Do build the tab bar as a fixed pill window with labels sliding behind the mask (in at 110 percent of width, out a fixed 130px, full opacity, LAYOUT spring). Don't flip per-item backgrounds or crossfade the labels; repainting reads as flicker and fading reads as a slideshow.
- Do run reveals once, 0.7s ease-out over a 14px travel with 80ms staggers and a disconnected observer. Don't fly sections in from off-screen, cascade ten children, or replay reveals on scroll-up.
- Do keep exits faster than entrances and route every unmount through an exit animation. Don't let elements blink out, and don't add an eighth spring to the seven named ones.
- Do hold every interactive element to the 3px `ring` at 50 percent on `:focus-visible`, keep loading labels in place beside their spinner, and mark disabled by opacity on the control alone. Don't remove the focus ring, swap a label for a spinner, or fade a whole plate because one control is off.
- Do compute contrast rather than claim it: every text and background pair in this file passes WCAG AA (muted-foreground on white is 5.2:1, the lightest permitted pairing is muted on the stage at 4.8:1, every tint-text on its tint-bg passes, and the dark plate pairs pass at 6.6:1 and above). Don't introduce a new pairing without checking it the same way.
- Do keep copy plain and specific: a control says exactly what happens, an error names the cause and the way out, a zero renders only when it is a measurement. Don't write "Oops! Something went wrong!!", don't label a button "Submit" or "OK", and don't show fake data without labeling it as sample.
