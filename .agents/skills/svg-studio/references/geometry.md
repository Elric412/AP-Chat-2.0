# Geometry: precise construction

Contents: coordinate setup | curves and continuity | arcs | computed points | cut-outs without filters | optical corrections | circles in space

## Coordinate setup
- Pick the viewBox so important sizes are round numbers: icons `0 0 24 24`, app icons `0 0 1024 1024`, scenes ~`1200-1600` wide. Two decimals is enough at these sizes.
- y points down; positive angles turn clockwise on screen.
- Draw symmetric objects around x=0 inside `<g transform="translate(cx cy)">`, or mirror points (`2*cx - x`) instead of typing them twice.
- Transforms compose right to left. Prefer computing final coordinates for geometry and keep transforms for placement, rotation and reuse.

## Curves and continuity
- **G0** points meet. **G1** tangents align (no kink). **G2** curvature matches (no visible "where the corner starts"). Icons and logos want G1 everywhere not intentionally sharp; premium corners want G2 (`shapes.superellipse`).
- At a smooth join, incoming handle, node and outgoing handle are collinear. `S`/`T` commands enforce it.
- Put nodes at extrema (top, bottom, left, right) with handles horizontal or vertical. Fewer nodes give smoother curves: if a shape needs 30 nodes, it is being traced, not designed.
- Handle lengths: about 1/3 of the chord for gentle curves. Quarter circle: `0.5523 * r` (`shapes.KAPPA`).
- Through given points: `shapes.smooth(points)` (centripetal Catmull-Rom: no cusps or loops). Organic blobs: `shapes.blob_points` then `smooth(closed=True)`.
- Fillets: `shapes.rounded_polygon` computes tangent length `r / tan(angle/2)`; hand-typed `Q` corners usually are not circular or tangent.
- To end a curve tangent to a straight side, put the control point on the extension of that side (see `flask()` in `icons.py`). A few degrees off is visible as a dent; `lint.py` reports it as `kink`.

## Arcs
`A rx ry rotation large-arc sweep x y`
- sweep 1 = clockwise on screen; large-arc 1 = the longer way round.
- A full circle needs two arcs (start = end draws nothing).
- Radii too small for the endpoints are silently scaled up: a wrong radius changes the shape instead of failing.
- Flags may be written without separators (`a1 1 0 011 1`); do not rely on tools parsing that, write spaces.

## Computed points
Keep these handy; show the arithmetic if you cannot run code.
- On a circle: `(cx + r cos t, cy + r sin t)`.
- Circle meets horizontal line at y: `x = cx ± sqrt(r² - (y-cy)²)`.
- Two circles: with `d` between centres, `a = (r1² - r2² + d²) / 2d`, `h = sqrt(r1² - a²)`; points are `P1 + a·u ± h·n`.
- Point on a line at y: `x = x1 + (x2-x1)·(y-y1)/(y2-y1)`.
- Tangent from external point P to circle: angle offset `acos(r / |P-C|)` either side of direction C→P.
- Offset a curve for tapering roads, ribbons, tails: sample it, move each sample along its normal by a width function, join both sides (see the lantern path in `illustration.py`).

## Mechanisms, limbs and layering
Figures and machines look wrong when parts are placed one by one. Fix the joints first.
- Name the anchor points (hubs, pivot, seat, grip, hip, shoulder) and build every part between two of them.
- A limb that must reach something: `shapes.two_link(hip, foot, upper, lower, bend)` gives the knee. A foot "near" a pedal is not on it.
- Chains, belts, ropes, tangent struts: `shapes.belt_points(c1, r1, c2, r2)`.
- Wheels touch the ground line: `hub_y + radius = ground_y`.
- **Draw order is anatomy:** far limbs, frame, *near limbs whose root is inside the body*, body, then whatever wraps in front (near wing or arm over a handlebar). A limb painted on top of the torso it grows from looks glued on.

## Cut-outs without filters
- Holes: one path, two subpaths, `fill-rule="evenodd"`.
- Crescent / lens / overlap: intersect the circles (above) and join two arcs. It works on any background.
- Gaps between interlocking shapes: draw the gap into the geometry (preferred for logos) or use a `<mask>`; a background-colored stroke only works on one background.
- Logo geometry should survive as filled paths with no strokes, masks or clips.

## Optical corrections
Mathematically equal is not visually equal.
- Circles and points overshoot flat edges by 1-3% so they look the same size.
- A square looks bigger than a circle of equal width: use ~16/20 of the circle's diameter for a comparably heavy square... then check by eye.
- The optical centre sits slightly above the geometric centre.
- Play triangles: centre the centroid, not the bounding box (shift about width/6 toward the point).
- Horizontal strokes look heavier than vertical: in display lettering and large marks make horizontals 3-8% thinner.
- Light shapes on dark look bigger and bolder than dark on light: thin them slightly when reversing.
- Nested rounded corners: outer radius = inner radius + gap.

## Circles in space
A circle on a plane seen at an angle is an ellipse. Seen from `p` degrees above, a horizontal circle of radius `r` has `rx = r`, `ry = r·sin(p)`, and `ry` grows for circles farther below eye level in perspective. A flat bottom on a cylinder seen from above is a classic error: the base must curve. Points along a cylinder wall at azimuth `t` project to `x = cx + r·sin(t)`, so evenly spaced features compress toward the edges.
