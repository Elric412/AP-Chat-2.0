# Inspect, diagnose, refine

## Protocol
1. `check.py art.svg` (with `--profile icon|logo` where it applies). Lint errors first: an invisible element changes what you would judge.
2. View the render. Say in one sentence what you see *without* reading the code. Not what you intended? Fix concept and silhouette before details.
3. View the sheet: value structure (grayscale), focal point (squint), balance (mirror), small sizes.
4. `render.py --crop x,y,w,h` on: the focal point, every place two parts should join, every edge of the canvas, thin features. Zoom at least 3x.
5. `probe.py --at x,y` to find the element behind a defect; `--solo` / `--hide` to see what a layer contributes; `--boxes` for layout; `--balance` for margins.
6. Fix the three worst things by changing their cause. Re-render. Repeat.

Critique as a reviewer who did not make it: "what would an art director send back?" The first answer is usually composition or lighting, not a missing detail.

## Rubric (score 1-5; ship when all are 4+)
| Axis | 5 means |
|---|---|
| Recognition | the subject and its specific character read instantly, at target size |
| Silhouette and structure | parts connect plausibly; shapes are designed, not assembled primitives |
| Composition | one focal point, intentional space, nothing cramped or drifting |
| Value and color | holds in grayscale; restrained palette; accent used once |
| Light and depth | every shadow and highlight agrees; contact is grounded |
| Precision | zoomed crops are clean: tangencies, joins, alignment, spacing |
| Style coherence | one rule set for line, corner, shading, texture |
| Craft of code | named layers, derived values, no dead elements, portable |

## Defect → cause → fix
| You see | Usual cause | Fix |
|---|---|---|
| Gap or overlap at a join | two hand-typed points | share one computed coordinate |
| Dent in a curve | handles not collinear | mirror the handle; put control on the tangent line |
| Part floats or sinks | position guessed against a curve or slope | evaluate the host shape at that x |
| Shape missing | gradient/filter with bbox units on a flat shape; broken `url(#)`; duplicate id; bad path data | `lint.py` names it |
| Glow or shadow cut square | filter region too small | userSpaceOnUse region ≥ 3σ + offset |
| Black rectangle in some viewer | unsupported filter on a filled helper | `fill="none"` |
| Muddy shadows | darkened with black/grey | `color.shade` (hue-shifted) |
| Looks flat | values too close; no contact shadow | widen value range; add contact and core shadow |
| Looks plastic, not metal | smooth two-stop gradient | hard light/dark bands from an environment |
| Looks like a sticker | uniform black drop shadow | colored cast + contact, matched to the light |
| Looks busy | equal detail everywhere | strip the periphery, keep the focal point |
| Looks empty | subject too small; one size of shape | scale up; add a medium and small tier with a job |
| Hairline seams between shapes | antialiasing of abutting edges | overlap by 0.5 unit, or one path with one gradient |
| Text overflows elsewhere | font substituted | outline it or leave slack |
| Wrong stacking in 3D | solids intersect | split them |

## Editing someone else's SVG
Render and lint it **before** changing anything, and keep that render to compare. Probe to map regions to elements. Change only what was asked, preserve ids, classes, viewBox and structure, then diff the renders.

## When you cannot see the image
Re-derive every dependent coordinate and write the check next to it. Confirm: each path parses (commands and argument counts), every `url(#)` exists, everything lies inside the viewBox with margin, draw order is back to front, one light direction. Tell the user it has not been rendered.
