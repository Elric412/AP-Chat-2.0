# Typography

Scope tags as in the other rule files. Every number here is either measured in the corpus, recomputed by `scripts/verify_claims.py` and `evals/test_color_type.py`, or taken from a named outside reference (`external`). The working system (tokens, generator, review table) is `references/type-system.md`; `scripts/type_tools.py` computes the numbers.

### TYPE-01 Pick the register before the size
`scope: universal` `external` `evidence: 4 (+ articles)`
**Principle.** Text belongs to one of four registers, and each has its own size floor: reading (16 px and up), dense UI (13-14 px, weight 500-600), display (any size, tracked tight) and marks (sized by cap height). Choose the register, then the size.
**Why/when.** Bakai Lab's console sets controls and labels at 14, 13, 12.5 and 11.5 px with weight 600 or 500, axis numbers at 10 px, and a hero number at 26-31 px: dense-UI and annotation tiers, never reading text. The articles' 16 px floor is for paragraphs. Inputs stay 16 px so iOS does not zoom.
**Apply.** Name the register in the record. Functional text is at least 12 px; only axis ticks and similar annotation go to 10-11 px. Reading text below 14 px fails `check_output.py`.
**Not when.** A poster or hero where the type is the picture.
**Shown by.** login-gate-card, line-scrubber-tiles, donut-tiles, tumble-type.

### TYPE-02 A scale is a base, a ratio and a step count
`scope: universal` `external` `evidence: 2 (+ articles)`
**Principle.** Sizes come from `base x ratio^step`, with the ratio set by register: 1.125-1.2 for dense UI, 1.25 for content, 1.333-1.5 for display. Every font size in the file is a token from that list.
**Why/when.** A 16 px base at 1.25 gives 16, 20, 25, 31, 39 and 49. Random sizes make a hierarchy that cannot be named; a scale lets a reviewer check it. Between a small and a large viewport interpolate with `clamp()` whose ends are in `rem`, so the user's font setting still moves them.
**Apply.** `scripts/type_tools.py scale` for fluid content, `fixed` for dense UI; at most three sizes inside one card (COMP-01).
**Not when.** A fixed canvas piece that is sized in its own units (GEOM-06).
**Shown by.** line-scrubber-tiles.

### TYPE-03 Line height falls as size grows and rises with line length
`scope: universal` `external` `evidence: 2 (+ articles)`
**Principle.** Leading is unitless and a function of size: about 1.5 at 16 px, 1.3 near 28 px, 1.15-1.2 from 48 px; add 0.05 for every 10 characters past 66.
**Why/when.** Body wants 1.4-1.6 and large headlines 1.1-1.2; one global value is right for one size only. The fit `1.05 + 0.45 x (16/size)^1.1`, clamped to 1.1-1.6, gives 1.50 at 16 px and 1.18 at 48 px.
**Apply.** `scripts/type_tools.py leading SIZE --chars N`. Never fix the height of a text container: WCAG 1.4.12 lets users force 1.5 and the box must grow.
**Not when.** A canvas lockup whose line pitch is a measured ratio (`tumble-type`: 1.132 cap heights).
**Shown by.** tumble-type.

### TYPE-04 Measure is counted in characters, but `ch` is the zero
`scope: universal` `external` `evidence: measured here (9 fonts)`
**Principle.** Aim for 45-75 characters a line, and remember that `1ch` is the width of the digit 0, which is wider than the average letter: set prose to about 49ch (66 characters) and never above 53ch.
**Why/when.** Across nine common faces the average character is 0.70-0.82 of a ch (Inter 0.756), so `max-width: 70ch` holds 85-95 characters in Inter. The skill's own refined-chrome reference said 70ch until this was measured.
**Apply.** `--measure: 49ch`, `--measure-max: 53ch`, `--measure-narrow: 37ch` (cards); `type_tools.py measure --font FILE` for a specific face. Cap the column on wide screens instead of letting it stretch.
**Not when.** Tables, code and captions, which have their own widths.
**Shown by.** (external: type-articles; measured in `references/evidence.md`).

### TYPE-05 Tracking is a function of size and case
`scope: universal` `external` `evidence: 5 (Bakai within .006 em of the curve)`
**Principle.** Body text keeps the face's own spacing; large type tightens with size and capitals open up: for Inter, `tracking = -0.0223 + 0.185 x e^(-0.1745 x size)` em (-0.011 at 16 px, floor -0.0223 em); for ALL CAPS add +0.04 to +0.12 em, more at smaller sizes.
**Why/when.** Bakai Lab's values (14 px at -0.004 and -0.012 em, 12.5 px at -0.006, a 27 px number at -0.015) all sit within 0.006 em of that published curve; the same curve is in the `inter-metrics` and Tailwind Inter packages. Other faces: leave text at 0 and tighten only above about 20 px, then check pairs by eye on big headlines and logos.
**Apply.** `type_tools.py tracking SIZE [--caps] [--family inter]`. Heavy rounded poster faces tighten further so a word sets to its target width (`tumble-type`: -0.025 em).
**Not when.** Positive tracking on lowercase body text, never.
**Shown by.** line-scrubber-tiles, login-gate-card, tumble-type, molten-wordmark.

### TYPE-06 Weight is the cheapest hierarchy step
`scope: universal` `external` `evidence: 4`
**Principle.** One family, two or three weights: 400 for reading, 500-600 for labels and controls, 700 for headlines; weight and ink separate levels before size does.
**Why/when.** The console's 13 px label at 500 over a 31 px number at 600 reads as two levels without a size explosion; a half-step such as 450 exists only because the face is variable. Fewer weights loaded also means fewer bytes. Light text on a dark surface looks heavier, so re-check a weight on both themes (COL-18).
**Apply.** Name the weight roles as tokens next to the size tokens; no weight under 400 below 16 px.
**Not when.** Display faces designed at one weight.
**Shown by.** line-scrubber-tiles, stacked-bars-tiles, login-gate-card.

### TYPE-07 Align by cap height and baseline, size by x-height
`scope: universal` `external` `evidence: 3`
**Principle.** Two things that sit side by side share a baseline or a cap line, not a box edge; a lowercase word is sized by its x-height and a capital word by its cap height.
**Why/when.** Molten sizes lowercase at `75 x s x 1.55` and capitals at `1.36` for the same visual weight; the login composition nudges the optical centre. Two faces at the same `font-size` look different when their x-heights differ. `text-box: trim-both cap alphabetic` (Baseline since August 2026: Chrome 133, Safari 18.2, Firefox 154) removes the half-leading so an icon or button label centres on the capitals.
**Apply.** In DOM use `text-box`; on canvas set the baseline explicitly and keep the nudge a named constant (COMP-04).
**Not when.** Body text in a flow, which keeps its natural line boxes.
**Shown by.** molten-wordmark, tumble-type, login-gate-card.

### TYPE-08 Numbers that line up or tick are tabular
`scope: universal` `evidence: 5`
**Principle.** `font-variant-numeric: tabular-nums` on prices, counters, timers, table columns, code boxes and anything rewritten on a clock; proportional figures in prose; a slashed or dotted zero in code and IDs.
**Why/when.** Every ticker in the studied console is tabular (donut total, legend values, KPI, axis numbers, the six code boxes). A digit that changes width every frame makes the number and its neighbours shiver.
**Apply.** A `.num` class or a token; `check_output.py` fails numbers rewritten in a loop with no `tabular-nums`.
**Not when.** Running text and headlines, where tabular digits look gappy.
**Shown by.** donut-tiles, line-scrubber-tiles, stacked-bars-tiles, login-gate-card.

### TYPE-09 One family by default; a second must differ in role and structure
`scope: universal` `external` `evidence: articles; Bakai uses one family everywhere`
**Principle.** Use one family with a few weights; add a second only for a different job (serif display over sans text, a mono for code), and choose pairs that clearly differ rather than nearly match.
**Why/when.** Two almost-alike faces read as a mistake, not a choice. Bakai Lab sets every console in Inter. Use the display and text cuts or the `opsz` axis where the family has them: small cuts are more open and sturdier, large cuts finer and tighter.
**Apply.** `font-optical-sizing: auto` on variable faces; at most two families plus a mono; match x-heights when mixing.
**Not when.** A brand that ships its own pairing.
**Shown by.** (external: type-articles; Bakai console is one family).

### TYPE-10 Left-align paragraphs, balance headings, never justify blindly
`scope: universal` `external` `evidence: verified support, Dec 2026`
**Principle.** Paragraphs are left-aligned with a natural rag; short headings and centred blocks use `text-wrap: balance`; paragraphs may add `text-wrap: pretty`; justified text needs `hyphens: auto` and a `lang`.
**Why/when.** `balance` is Baseline (Chrome 114, Safari 17.5, Firefox 121). `pretty` works in Chromium (117) and Safari 26 but not Firefox, so it is an enhancement, never a layout dependency. Centred paragraphs lose the left edge the eye returns to. A one-word last line is the usual fault to fix by wrapping rather than by editing.
**Apply.** `h1, h2, h3 { text-wrap: balance }`, `p { text-wrap: pretty }`.
**Not when.** Pre-formatted text and code.
**Shown by.** (external: type-articles; support from caniuse, Dec 2026).

### TYPE-11 Sentence case for UI; capitals only for short labels, and tracked
`scope: universal` `external` `evidence: 3`
**Principle.** Sentence case is the default; Title Case reads formal; ALL CAPS is for a few words, set with `text-transform` and positive tracking, never for a sentence.
**Why/when.** Capitals have no ascenders or descenders to build word shapes, so long runs read slowly; tight capitals look cramped. Transforming in CSS keeps the source text normal for screen readers and search.
**Apply.** `.caps { text-transform: uppercase; letter-spacing: var(--tracking-caps) }`; `check_output.py` fails uppercase with no `letter-spacing`.
**Not when.** A poster or mark whose letterform is the point (`tumble-type`).
**Shown by.** tumble-type, molten-wordmark.

### TYPE-12 Typographic details are part of the finish
`scope: universal` `external` `evidence: articles`
**Principle.** Real apostrophes and quotation marks for the text's language, en and em dashes, a non-breaking space between a number and its unit, hanging punctuation on pull quotes where supported (Safari only), and round glyphs optically aligned with flat ones.
**Why/when.** These are invisible when right and noticed when wrong; typed straight quotes in headlines are the commonest tell. Keep straight quotes in code and attributes.
**Apply.** Write curly punctuation in the copy itself; leave a visitor's input as typed.
**Not when.** Code, data and anything a user typed.
**Shown by.** (external: type-articles).

### TYPE-13 Loading is part of typography
`scope: universal` `evidence: 3`
**Principle.** A face that has not loaded must not change the layout or the canvas: give the fallback metrics that match (`size-adjust`, ascent and descent overrides), preload only the body face, and on canvas wait for the face before measuring.
**Why/when.** Canvas measures synchronously, so an unloaded face silently falls back and every advance is wrong; `ctx.font` cannot parse `var(--x)` and keeps 10 px sans-serif. Both are recorded traps of the studied wordmarks.
**Apply.** `document.fonts.load` then re-run layout; resolve variables against the live element; every `font-family` ends in a generic family.
**Not when.** A system-font stack.
**Shown by.** molten-wordmark, tumble-type.

### TYPE-14 Marks are set in cap-height units
`scope: style-bound: wordmarks and canvas lockups` `evidence: 2`
**Principle.** Express a lockup's sizes as ratios of cap height (cap, line pitch, outline band, extrusion), choose the tracking so the word reaches its target width, and keep a live text equivalent in the DOM.
**Why/when.** Tumble: cap 0.244 of the canvas, pitch 1.132 cap heights, word 3.26 cap heights, tracking -0.025 em. Ratios survive a change of canvas or face; pixel values do not. Canvas text is invisible to assistive technology.
**Apply.** Name each proportion once as a constant; `aria-label` on the canvas; re-derive the tracking when the face changes.
**Not when.** Text that is meant to be read in a flow.
**Shown by.** tumble-type, molten-wordmark.

### TYPE-15 Text must scale and re-space without breaking
`scope: universal` `external` `evidence: standards`
**Principle.** Sizes are in `rem`, zoom to 200% stays usable, and a user's line-height, letter-spacing and word-spacing overrides (WCAG 1.4.12) must not clip or overlap: no fixed heights on text boxes, no `vw`-only sizes, no blocked zoom.
**Why/when.** A pure `vw` size ignores the user's font setting and can fail to reach 200%; a `rem` term in the `clamp()` ends fixes both.
**Apply.** `min-height` instead of `height`; `check_output.py` fails `font-size` in `vw` alone; test at 200% and with 1.5 leading.
**Not when.** A fixed-size canvas piece that is not text content.
**Shown by.** (external: WCAG 2.2 1.4.4, 1.4.12).
