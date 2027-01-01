# Reference: Components & Screen Cheatsheets

> **Curated designer rulebook (design-interfaces).** Shipped-design specs for buttons, rows,
> badges, switches, and whole-screen recipes (app / dashboard / onboarding / AI workspace / minimal
> default) plus dark-mode conversion. Adopt a recipe whole, then adjust within `di-foundations.md`.

Exact specs for common components and proven recipes for full screen types. Values are starting points from shipped designs — adjust within the foundations system (`di-foundations.md`), don't reinvent.

## Component specs

### Buttons
| Property | Value |
|---|---|
| Height | 32px (24px for compact CTAs) |
| Corner radius | 10px (6px for compact CTAs) |
| Label | 13px Medium (or per type scale) |
| Border | ~10% black — makes the button read as crafted chrome |

### Rows / list items
| Context | Height |
|---|---|
| Data rows | 40px |
| Store / media rows | 44px |
| Compact menus / navigation | 28px (9px radius on hover/active) |
| Onboarding steps | 32px, 8px padding and gap |

### Badges
| Property | Value |
|---|---|
| Height | 20px |
| Radius | 6px |
| Fill | Tinted, low-saturation (e.g. `#CAFACE`) |
| Text | Saturated dark-on-tint (e.g. `#15B042`) |

### Switches
| Property | Value |
|---|---|
| Track | 24 × 14px |
| Thumb | 10px |
| Active track | Product accent (e.g. `#0077E6`) |

### Active / selected states
- Subtle surface fill (e.g. `#EDEDED`) + 10px radius. Strong, consistent active states make settings and lists scannable — don't rely on color alone.

## Screen recipes

Each recipe is a coherent system: type + components + colors that were designed together. Adopt whole, then adjust.

### Recipe: General app UI (settings, productivity)
- Type: Inter — 16/20px Medium titles, 13/16px Medium labels, 14px Regular body
- Buttons: 32px / 10px radius · Rows: 40–44px · Badge and Switch: specs above
- Text: `#333333` default, `#777777` subtle
- Why it works: strong state contrast makes settings scannable.

### Recipe: Dashboard / data-heavy
- Type: 12px + 14px base sizes; Regular/Medium (Semi Bold only for key figures)
- Icons: 16px, stroke 1–1.5px
- Page background: neutral gray behind white panels — non-negotiable for heavy data
- A display grotesque for page titles is optional; body stays neutral.
- Color system: neutral palette + one accent.

### Recipe: Product onboarding
- Type: Inter, 0 letter-spacing — 14/20px Semi Bold, 13/16px Medium, 12/16px Regular
- Rows: 32px, 8px padding and gap
- Active state: `#EDEDED`, 10px radius
- CTA: 24px height, 13px label, 6px radius
- Why it works: tight, unambiguous hierarchy keeps users moving through steps.

### Recipe: AI workspace / technical tool
- Type: SF Pro — 24px Medium titles, 16/26px Regular body, −0.15px tracking
- Commands / code: monospace, 14px
- Bars: 38px height, 12px left padding, 10px radius
- Navigation: 28px rows, 13px labels, 9px radius
- Text: `#292929` strong, `#5D5D5D` body, `#7F7F7F` muted
- Why it works: clear primitives make technical onboarding easier.

### Recipe: Minimal default (when nothing else is specified)
- Type: Inter, Regular + Medium only, −0.15 to −0.31px tracking on headings
- Surfaces: `#FFFFFF` + `#FCFCFC` (third layer `#EDEDED` for states)
- Colors: neutral palette
- Radius: 8–12px band
- Icons: one solid family, 16px

## Dark mode conversion

- Keep the same type scale, weights, radii, and spacing — only the color layer changes.
- Swap the text ramp: strong ≈ near-white, body ≈ mid-gray, muted ≈ dim gray on dark surfaces.
- Translucent edges pay off doubly here: white-at-low-opacity borders replace gray hexes; shadows become less visible, so rely more on the 1px translucent edge for separation.
