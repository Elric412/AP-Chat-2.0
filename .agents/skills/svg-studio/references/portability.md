# Portability, delivery, optimization

## What was measured
Each feature rendered at 200px and compared with Chromium (resvg 0.6 Python binding, CairoSVG 2.9). Re-run with `render.py --compare` on your file; versions move.

| Feature | resvg | CairoSVG |
|---|---|---|
| linear/radial gradients, `<use href>`, clipPath, luminance mask, patterns, `<style>` classes, markers, paint-order | ok | mostly ok |
| gaussian blur, drop shadow, turbulence, lighting and other filters | ok | **unsupported: draws unfiltered** |
| `var()`, `oklch()` | **fails** | **fails** |
| `vector-effect` | **fails** | **fails** |
| `textPath` | small differences | verify |

So: resolve colors to hex, prefer geometry and gradients where the destination is unknown, and never judge filters from CairoSVG output.

## Destinations
| Destination | Constraints |
|---|---|
| `<img>`, CSS background | no scripts, no external files or fonts, no outside CSS; `currentColor` resolves to black |
| Inline in HTML | ids share the page: keep them prefixed; page CSS can restyle your shapes; `currentColor` works |
| Favicon | one `<svg>`; simple shapes; dark-mode via `prefers-color-scheme` in `<style>`; provide PNG fallback |
| Figma / Illustrator import | expect filters, masks, blend modes, patterns and `<style>` to partly fail: flatten to paths, gradients and presentation attributes; outline text |
| Email | SVG is largely unsupported: export PNG |
| Print / cutting / embroidery | outlines only, no filters or live text, spot colors noted separately |
| Social cards, app stores | export PNG at the exact size (`render.py --width`) |

## Structure
`xmlns`, `viewBox` (add width/height for a default size; omit them to fill the container), `<title>` (and `role="img"`) or `aria-hidden="true"`, `<defs>` first, named groups per layer, presentation attributes over CSS for maximum reach, escape `&` and `<`.

## Optimization
Only after the design is final: `npx svgo@4 --config scripts/svgo.config.mjs -i art.svg -o art.min.svg`, then render both and compare. SVGO's plain defaults shorten ids (`a`, `b`) which collide across inlined files; the config prefixes them. Keep the readable source.

Size guide: icons < 1 KB, logos < 5 KB, spot illustrations < 50 KB, scenes < 250 KB. Above that, reuse with `<use>`, merge same-styled paths, reduce precision and stops.

## Untrusted SVG
SVG can carry script and external references. Before embedding someone else's file inline, sanitise it (DOMPurify with the SVG profile, or serve it only through `<img>`). `lint.py` flags the obvious cases but is not a sanitiser.
