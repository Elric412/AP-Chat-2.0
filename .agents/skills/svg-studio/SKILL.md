---
name: svg-studio
description: Design and engineer studio-quality SVG artwork through art direction, computed geometry, a single lighting model, and a render-inspect-refine loop. Use this skill whenever the user wants anything drawn, designed or fixed as vector graphics - icons and icon sets, logos and wordmarks, illustrations, hero art, badges, stickers, diagrams, infographics, isometric or 3D-looking art, glass, metal, chrome, liquid or clay effects, app icons, favicons, "draw me X", "make this SVG look better", "why does my SVG render wrong" - even if they never say "SVG" but the right deliverable is a scalable vector image. Also use it before writing any non-trivial SVG by hand, because unchecked hand-typed coordinates are the main cause of amateur results. Not for raster photo editing, data-driven charts from a plotting library, or CSS-only UI animation.
---

# SVG Studio

Treat SVG as **compiled output**. The source is a set of decisions (what the eye should see first, where the light is, what the units are) plus geometry that follows from them. Models fail at SVG when they skip to typing coordinates: points that should meet do not, each shape gets its own idea of the light, and nobody looks at the result. This skill closes those three gaps.

## 0. Pick the route

| Request | Approach | Read before building |
|---|---|---|
| UI icon, icon set, favicon | Hand-write on a fixed grid | `references/icons-and-logos.md` |
| Logo, wordmark, lockup | Geometry program + outlined type | `references/icons-and-logos.md`, `references/typography.md` |
| Illustration, scene, hero art | Program (loops, curves, seeded variation) | `references/art-direction.md`, `references/geometry.md` |
| Isometric, 3D-looking, product render, materials | `svgkit.space` scene | `references/dimensional.md`, `references/materials-and-lighting.md` |
| Diagram, infographic, anything text-heavy | Grid program, live text | `references/typography.md` (diagram section) |
| Fix, restyle or optimize an existing SVG | Render it first, then probe | `references/review.md`, `references/portability.md` |
| Effects: gradients, filters, masks, patterns | - | `references/techniques.md` |

Adopt the user's existing style, palette, grid or brand if there is one; it overrides every default here.

## 1. Know what you can verify

Check once, then commit to a tier: `python3 scripts/render.py --engines`. If nothing is available, try `pip install resvg-py pillow numpy fonttools` before settling for less.

- **A - run code and view images.** Full loop below. This is the expected case.
- **B - run code, cannot view images.** Build with the program, run `lint.py`, use `probe.py --balance`, and say the result has not been visually inspected.
- **C - text only.** Hand-write with a small viewBox, show the arithmetic for dependent points, reread the file against the checklist in `references/review.md`, and say it has not been rendered.

Never describe artwork as looking good when you have not seen it.

## 2. Design before drawing

Write these decisions down (a few lines in your reasoning, or as the program's docstring). Skipping this is what produces centred clip art on a random gradient.

1. **Purpose and size.** Where it appears and the smallest size it must survive.
2. **Idea.** The one thing that makes this image specific, not generic. For a subject, name the 3 features that make it recognisable and how its parts physically connect.
3. **Style.** Name it and list its rules (line weight, corner treatment, shading method, texture). One style per piece.
4. **Focal point and composition.** What is seen first, where it sits, what leads the eye to it.
5. **Values.** 3-5 light-to-dark planes. Decide this before hue: if it fails in grayscale it fails.
6. **Light.** One direction for the whole piece (default: upper left front).
7. **Palette.** One dominant, one support, one accent, plus their shades. Reserve the accent.

For a visual reference, extract the same seven answers from it, then build from those. Do not trace shapes one by one, and do not reproduce a protected character, logo or artwork.

## 3. Construct

**Choose the medium.** Under about 30 elements with no dependencies between coordinates: write SVG directly. Otherwise write a program that emits it. A program lets you name dimensions, derive points from each other, repeat with seeded variation, and fix a problem by changing one number.

```python
import sys; sys.path.insert(0, "<this skill>/scripts")
from svgkit import Doc, El, Path, shapes, color, fx, space, text

doc = Doc(1200, 800, title="Lighthouse at dawn", prefix="lh")   # prefixed ids, deduped <defs>
g = doc.layer("sky")                                            # name layers; probe.py isolates them
g.add(El("rect", width=1200, height=800,
         fill=fx.linear(doc, (0, 0), (0, 800), [(0, "#1b2150"), (1, "#f2a07b")])))
doc.add(El("path", d=shapes.smooth([(0, 600), (300, 540), (700, 640), (1200, 560)])
                     .L(1200, 800).L(0, 800).Z(), fill="#241d45"))
doc.save("out.svg")
```

Key tools: `shapes.rounded_polygon / superellipse / smooth / two_link / belt_points` (exact tangency and joints), `color.shade / ramp / mix` (perceptual ramps), `fx.linear / radial / blur / drop_shadow / grain / clip` (regions computed so nothing clips), `text.outline` (type to paths), `space.Scene` (boxes, polyhedra, lathes, spheres, glass, materials, shadows). Signatures: `references/api.md`; do not guess them.

Working order: **silhouette, then value masses, then form shading, then detail, then atmosphere.** Do not add detail to a composition that does not yet read. Spend most detail at the focal point and let the edges stay quiet.

### Rules that prevent the common failures

- **Derive dependent coordinates.** A door on a curved wall, a line ending on a slope, a label centred in a box: compute it. Eyeballed values are where gaps and floating parts come from.
- **One light.** Highlights face it, shadows fall away from it, contact areas darken. In 3D, let `space` compute it.
- **Shadows are colored and layered:** a soft cast shadow plus a tight contact shadow. Flat black reads as a sticker.
- **Gradients and filters use `userSpaceOnUse`.** Bounding-box units paint nothing on a straight line and cut glows off with a hard edge.
- **Effects must fail invisibly.** A noise or glow helper gets `fill="none"` or low opacity, so a renderer without filters does not paint a black block over the art.
- **Standalone files carry resolved values:** hex colors, not `var()` or `oklch()`; no web fonts or external links.
- **Build form with geometry, not filters.** Blur cannot rescue a weak shape.

## 4. Verify, diagnose, refine

```bash
python3 scripts/check.py art.svg            # lint + render + review sheet + engine compare (--profile icon|logo)
python3 scripts/render.py art.svg --crop x,y,w,h   # zoom on every join and on the focal point
python3 scripts/probe.py art.svg --at x,y          # which element made this pixel?
python3 scripts/probe.py art.svg --solo ID         # one layer alone (--hide, --boxes, --balance)
```
`check.py` produces the images; **you have to open them.** The review sheet shows actual sizes, light and dark, grayscale, squint and mirrored views.

Each pass: **look, name the three worst defects with their location, find the responsible element, change the parameter that causes it, render again.** Judge the picture first and the code second. Look at the whole for composition and at crops for construction; each hides the other's defects. When patching the same coordinates twice, the construction is wrong: replace it with a derived one.

Finish when all of these are true (rubric and defect table in `references/review.md`):

- lint: no errors, and every warning fixed or justified
- the subject reads at the smallest target size and in grayscale
- zoomed crops show no gaps, kinks, floating parts, seams or clipped effects
- light and perspective agree everywhere
- you would not be able to tell which part was added last

Usually 2-4 passes. A first render that looks fine has not been zoomed yet.

## 5. Deliver

Ship the `.svg` (and the program, if one built it, so the user can change it). State in a sentence or two what it is, what you assumed, and anything you could not verify. For a specific destination (inline HTML, `<img>`, Figma, email, print, favicon) check `references/portability.md` first.

## Worked examples

Each is a runnable program in `assets/examples/` with its output beside it. Read the one closest to the task.

| File | Shows |
|---|---|
| `illustration.py` | layered 2D scene: atmosphere, leading line, exact crescent boolean, meridian math on a dome |
| `isometric.py` | 3D scene: projection, face art, shadows onto a ground scene |
| `materials.py` | glass with liquid, chrome, gold, plastic, clay under one light |
| `icons.py` | 8-icon family with keylines and computed tangencies |
| `brand.py` | constructed logo mark, outlined typography, identity board |
