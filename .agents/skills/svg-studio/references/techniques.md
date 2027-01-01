# SVG techniques

## Paint
- `gradientUnits="userSpaceOnUse"` so coordinates are the drawing's own. Reuse one definition across shapes that share a light.
- Hard edge: two stops at the same offset. Fades: repeat the **same color** with `stop-opacity="0"`; fading to `transparent` or another color drags in grey.
- `radialGradient` `fx fy` moves the focus; `gradientTransform` squashes it into an elliptical light pool.
- Long subtle gradients band. Add a middle stop, raise contrast, or add grain.
- There is no conic or mesh gradient. Fake conic with thin wedges; fake mesh with 3-6 overlapping radial fades.
- `<pattern patternUnits="userSpaceOnUse">` for textures; `patternTransform="rotate(45)"` for hatching.

## Reuse
`<symbol viewBox>` + `<use href="#id" x y width height>` for repeated objects. Style what should vary with `currentColor`: rules inside a symbol cannot be overridden from outside. For variation in scale and rotation, `<use transform>`.

## Clip and mask
- `clipPath`: hard geometric edge, cheap, portable. Use it to keep shading inside a form: draw the form, then `<g clip-path>` with loose shading shapes. This is the single most useful technique for rich illustration.
- `mask`: luminance = opacity (white shows). Fades and knock-outs. Set `maskUnits="userSpaceOnUse"` with an explicit region.

## Filters (sparingly, last)
Set `color-interpolation-filters="sRGB"` (default linearRGB shifts colors) and an explicit `userSpaceOnUse` region of at least geometry + 3σ + offset. `svgkit.fx` does both.

**The region numbers belong to one shape. Recompute them for yours:** `pad = 3 × stdDeviation + offset`, `x = shape.x - pad`, `width = shape.width + 2·pad`. A userSpaceOnUse region that misses the shape makes it disappear entirely.

```xml
<!-- layered soft shadow (contact + ambient) for <rect x="100" y="100" width="200" height="120">: pad 60 -->
<filter id="shadow" filterUnits="userSpaceOnUse" x="40" y="40" width="320" height="240" color-interpolation-filters="sRGB">
  <feDropShadow dx="0" dy="2" stdDeviation="2" flood-color="#1a1440" flood-opacity=".25"/>
  <feDropShadow dx="0" dy="14" stdDeviation="14" flood-color="#1a1440" flood-opacity=".22"/>
</filter>

<!-- inner shadow -->
<filter id="inner" color-interpolation-filters="sRGB">
  <feOffset in="SourceAlpha" dy="3"/><feGaussianBlur stdDeviation="3" result="b"/>
  <feComposite in="SourceAlpha" in2="b" operator="out" result="edge"/>
  <feFlood flood-color="#10102a" flood-opacity=".5"/><feComposite in2="edge" operator="in" result="s"/>
  <feMerge><feMergeNode in="SourceGraphic"/><feMergeNode in="s"/></feMerge>
</filter>

<!-- grain: apply to <rect fill="none">; harmless where unsupported -->
<filter id="grain" filterUnits="userSpaceOnUse" x="0" y="0" width="1200" height="800" color-interpolation-filters="sRGB">
  <feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" seed="7" stitchTiles="stitch"/>
  <feColorMatrix type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  .3 0 0 0 -.15"/>
</filter>
```
Also useful: `feSpecularLighting` / `feDiffuseLighting` on a blurred alpha for embossed or puffy type (verify visually, they are touchy); `feTurbulence` + `feDisplacementMap` for hand-drawn wobble or water; blur + high-contrast `feColorMatrix` for gooey merges.

Cost rises with filtered area × blur radius. Do not filter hundreds of elements one by one: filter their group. Do not animate filtered layers.

## Strokes
- `vector-effect="non-scaling-stroke"` keeps hairlines in browsers only.
- `pathLength="1"` plus `stroke-dasharray` for draw-on effects and exact dash counts.
- `paint-order="stroke"` draws the outline behind the fill.
- Variable-width strokes do not exist: build the outline as a filled shape.

## Simple motion
CSS animation in a `<style>` block runs in `<img>` too. Animate `transform` and `opacity`; set `transform-box: fill-box; transform-origin: center`; respect `@media (prefers-reduced-motion: reduce)`. The first frame must be a complete image, because many renderers show only that.
