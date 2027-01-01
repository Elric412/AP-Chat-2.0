# Icons, logos and marks

## Icon system (decide once, apply to all)
Match the host set if there is one (Lucide, Material, Heroicons...). Otherwise:

| Rule | Default at 24 units |
|---|---|
| Live area | 2..22 centreline with stroke 2 (1 unit clear) |
| Stroke | 2, constant; `round` caps and joins |
| Color | `currentColor`, `fill="none"` on a wrapping `<g>` or the root |
| Keylines | circle d=20; square 18; portrait 16x20; landscape 20x16 |
| Minimum gap between strokes | 2 units; if it cannot fit, drop the detail |
| Corner radius | 2 outer; consistent across the set |
| Coordinates | whole or half units; arcs and diagonals may use decimals |

- One metaphor per icon, at most 3-5 elements. Recognition comes from silhouette.
- Stroke ends that meet must use the **same coordinates**.
- Keep perspective flat and frontal across the family.
- Balance visual weight across the set: view all icons together, not one at a time.
- Design per size band. A 16px icon is redrawn (fewer elements, 1.5 stroke on a 16 grid), not scaled down. Favicons: simplify to one bold shape; test at 16 and 32.
- Verify: `lint.py --profile icon icons/*.svg`, then a sheet showing each at large size over the grid and at 16/24/32 (copy `icons.py`).

## Logos
Process: idea → 3 genuinely different directions (e.g. monogram, abstract geometric, pictorial) sketched as rough SVG → render side by side → choose → construct → test. Variations of one idea are not three directions. Present the choice when the user is available.

Construction
- Built from few relations: one or two radii, one angle, one gap width, repeated. Ratios are useful; golden-ratio overlays added afterwards are decoration.
- Filled paths only in the master: no strokes (they scale differently in some tools), filters, masks or text elements.
- 1-3 colors. It must work in one color and reversed.

Tests (all of them)
1. 16px and 24px: still the same mark?
2. Solid black on white, white on dark.
3. Squint: distinctive silhouette, not a generic circle or hexagon?
4. Turn it upside down and mirror it: accidental shapes, letters, or anything unfortunate?
5. Does it resemble a well-known mark? If so, change it.

Lockups
- Mark height ≈ 1.4-2x the wordmark x-height plus ascender; align the mark's centre to the x-height centre or cap-height centre, not the text bounding box.
- Gap between mark and word ≈ 0.5-0.75 of the mark's radius or one key unit of the mark.
- Deliver: horizontal, stacked if needed, mark alone, one-color. Trim the viewBox to the art with a consistent margin.

## App icons
1024 grid; platforms apply their own mask, so fill the square and keep essentials within the central ~80%. One subject, strong value contrast with its background, depth from one light. Use `shapes.superellipse` only for previewing the mask.
