# Art direction: deciding what to draw

Contents: from request to idea | references | composition | value and color | detail budget | style playbooks | tells of machine-made SVG

## From request to idea
A request names a subject. The work needs an idea. "A rocket" gets a clip-art rocket; "a rocket seen from the launch tower the second the engines light" gives composition, light (from below, orange) and scale.

Ask in this order, and answer yourself unless the answer changes what you would build:
1. What must a viewer understand in one second?
2. What would make this unmistakably *this* subject and not its category? List three features.
3. How do the parts connect mechanically? (Chain wraps two sprockets; a mug handle joins at two points; a bird's knee bends backward.) Draw the structure before the skin.
4. What is one unexpected, ownable detail?

For anything with real structure (vehicles, instruments, animals, buildings), write a part list with attachment points as coordinates **before** writing any path. Check it: does every part touch what carries it? Would it work as an object?

## Reading a visual reference
Decompose, then rebuild. Note: silhouette and proportions (as ratios); grid or projection; shape vocabulary (what radii, what angles); line (weight, caps, or none); value plan; palette and saturation; shading method (flat, cel, gradient, grain, rendered); light direction; edge treatment; density and negative space; type. Match the *rules*, not the specific shapes. Copying a specific artwork, logo or character is out.

## Composition
- One focal point. It gets the highest contrast, the sharpest edges and the accent color. Everything else gives way.
- Place it off-centre (thirds, or 0.38/0.62) unless symmetry is the idea (icons, emblems, products).
- Lead the eye with lines that exist in the scene: a path, a gaze, a beam, a diagonal of repeated items.
- Big / medium / small: vary sizes clearly. Three equal things in a row read as a diagram.
- Overlap objects to make depth. Either overlap decisively or leave a clear gap; shapes that barely touch look like errors.
- Negative space is a shape. Check it in the mirrored and squint tiles of `render.py --sheet`.
- Margins: 8-12% of the short side for posters and spots; the subject of an app icon fills 60-75%.

## Value and color
**Value first.** Assign each depth plane a lightness before choosing hues. Landscapes: distance = lighter, lower contrast, shifted toward the sky color. Studio shots: the object separates from the backdrop by value, not by outline.

**Palette.** Roughly 60% dominant, 30% support, 10% accent. One accent used in one place beats four used everywhere.

**Ramps.** Build shades in OKLCH (`color.shade`, `color.ramp`): as a surface turns from light, lower lightness, drift hue toward blue-violet and keep chroma up; toward light, drift warm and lose a little chroma. Darkening by mixing black gives mud.

**Harmony that rarely fails:** neighbouring hues for the body of the piece plus one complement as accent. Neutrals tinted toward the dominant hue, never pure grey next to saturated color.

**Contrast.** Text 4.5:1 (large text 3:1); meaningful non-text shapes 3:1 (`color.contrast`).

## Detail budget
Detail reads as quality only when it is uneven. Three tiers:
- structure (silhouette, big value masses): everywhere
- form (shading, edges, a few secondary shapes): on main subjects
- finish (seams, rivets, reflections, texture, tiny lights): at the focal point only

Every detail should explain the object (how it is made, used, lit or scaled). Remove anything that is there to fill space. Repetition needs controlled variation: seed a random generator, vary size 0.8-1.2x, never let spacing look like a grid unless it is one.

## Style playbooks
Each is a set of rules. Mixing rules across styles is the fastest way to look incoherent.

| Style | Construction | What breaks it |
|---|---|---|
| Flat editorial | 4-6 flat colors, big simple shapes, shadow as a second flat shape, optional grain | soft 3D gradients, outlines on some shapes only |
| Atmospheric landscape | stacked depth planes, gradient per plane, haze between, rim light | equal contrast at all depths |
| Isometric | one projection for everything, three face values, soft contact shadows | mixed angles, per-face random colors |
| Soft 3D / clay | rounded forms, wrap lighting, broad soft shadows, pastel ramps | sharp speculars, hard edges |
| Product render | environment reflections, crisp speculars, contact shadow, restrained set | decorative shapes, flat fills |
| Glass UI | blurred color behind, frosted panel (low-alpha white + 1px top-left highlight), strong text contrast | glass with nothing behind it to refract |
| Line art | one weight (two at most), round joins, open where forms meet light | mixed weights, fills that fight lines |
| Risograph / retro | 2-3 inks, offset layers, grain, misregistration on purpose | smooth gradients, many hues |
| Blueprint / technical | thin uniform lines, dimension marks, one paper color, monospaced labels | shading, shadows |
| Neo-brutalist | thick black outlines, hard offset shadows, saturated blocks | blur anywhere |

## Tells of machine-made SVG
Look for these in your own render and remove them:
- a lone centred object floating on a gradient circle
- primitives stacked without structure (circle head, rect body, line limbs that do not join)
- every shape given its own gradient direction
- the same drop shadow on everything
- white blobs as "highlights" unrelated to the light
- black shadows; neon gradients chosen because gradients exist
- evenly spaced identical decorations (dots, stars, leaves)
- a background "bite" circle faking a crescent or cut-out (breaks on any other background)
- uniform outline thickness at every scale, including hair-thin details that vanish
