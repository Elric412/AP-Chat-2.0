# Type in SVG

## Live text or outlines?
| Use outlines (`svgkit.text.outline`) | Keep `<text>` |
|---|---|
| logos, posters, artwork, anything where metrics matter | diagrams and UI that people will edit or search |
| standalone files and `<img>` (web fonts do not load there) | inline SVG in a page that already has the font |

Outlined text is no longer readable by machines: give the file a `<title>` or `aria-label` with the words. Check the font's licence allows it.

```python
o = text.outline("meridian", "DM Sans", 120, x=600, y=300, weight=600, tracking=-0.025, anchor="middle")
doc.add(El("path", d=o.d, fill="#14213d"))      # o.width, o.cap_height, o.x_height for layout
```
It raises if the family is missing (rather than silently substituting) and for scripts that need shaping (Arabic, Indic): use HarfBuzz (`uharfbuzz`) there.

## Craft
- Two voices at most: a display face and a utility face. One family in two weights is often enough.
- Sizes from a ratio (1.25 or 1.333). Skip levels to make hierarchy obvious: headline ≥2.5x body.
- Tracking: display tighter (-0.01 to -0.04em), body 0, all-caps labels looser (+0.08 to +0.2em).
- Line height 1.1-1.2 for headlines, 1.4-1.6 for body. 45-75 characters per line.
- Align to baselines and cap heights, not bounding boxes. Center caps at `y + cap_height/2`; do not rely on `dominant-baseline` for artwork.
- Large round letters and punctuation may hang past a left margin (optical alignment).

## Live text in SVG
- SVG does not wrap lines: place each with `<tspan x=".." dy="..">`, and measure before sizing boxes. A safe width estimate is `0.6 × size × characters` for sans; leave room, fonts differ between machines.
- `font-family="Inter, Helvetica, Arial, sans-serif"` with a generic fallback.
- `text-anchor="middle"` for centred labels; `font-variant-numeric: tabular-nums` for columns.
- `<textPath href="#arc">` for curved text: the path direction sets which side the letters sit; for badges use two arcs (top clockwise, bottom counter-clockwise) so both read upright.
- Halo for labels over busy areas: `paint-order="stroke"` with a background-colored stroke.

## Diagrams and infographics
The craft is layout, not decoration.
1. List nodes and edges. Choose one reading direction.
2. Set a grid (e.g. 8px): equal node sizes per kind, equal gaps, aligned centres. Compute positions from row/column indices in code.
3. Route edges orthogonally or as smooth curves; they start and end exactly on node borders, never cross labels, and cross each other as little as possible. Arrowheads via one `<marker>` with `orient="auto-start-reverse"`.
4. Encode meaning consistently (color = category, dash = optional) and add a legend if color carries meaning. Never color alone.
5. Label edges near their middle with a halo. Body text ≥12px at final display size.
6. Render, then check every label fits its box and every arrow touches both ends.

For large graphs use a layout engine (Graphviz, ELK) and restyle its output rather than placing by hand.
