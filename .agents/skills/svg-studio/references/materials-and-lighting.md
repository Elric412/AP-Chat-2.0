# Materials and lighting

Contents: the light rig | layer stack | recipes | 2D shading without svgkit

## The rig
One key light (direction), one fill (the sky or wall color, soft), one rim or bounce. Write it down and obey it: highlights face the key, core shadows sit just past where the surface turns away, the far edge picks up reflected color, contact is darkest.

## Layer stack (back to front)
1. cast shadow: soft, offset away from the key, tinted with the environment color
2. contact shadow: tight, darker, only where surfaces touch
3. base form: gradient following the surface (linear across cylinders, radial on spheres, flat on planes)
4. core shadow: a band inside the edge on the dark side
5. reflected light: a faint lift along that dark edge
6. highlight: small, shaped like the light source, placed by geometry
7. rim light: thin crescent on the lit silhouette, never a uniform outline

A material is mostly the *contrast and sharpness* of these layers.

## Recipes
| Material | Diffuse | Highlight | Edges | Signature |
|---|---|---|---|---|
| Matte | soft, narrow range | none | soft | even falloff |
| Clay | wrap light, saturated shadow | broad, faint | rounded | warm bounce |
| Plastic | medium range | small, white | slightly lighter | crisp speckle on color |
| Polished metal | **none** | hard, tinted | dark | abrupt light/dark bands |
| Brushed metal | tinted mid | wide streak along the grain | soft | many thin low-alpha lines |
| Gold | as metal, shadows go brown-olive, lights pale yellow | | | never a yellow-to-orange gradient |
| Glass | almost none | sharp vertical strips | darker, reflective (Fresnel) | background shows, bent |
| Liquid | rich, saturated | surface line | darker | brightest **opposite** the light; colored caustic on the table |
| Crystal / gem | flat facets of strongly alternating value | pin sparkles | hard | adjacent facets never similar |
| Frosted glass | low-alpha white over a blurred backdrop | 1px top-left edge | soft shadow | needs color behind |
| Emissive / neon | core near white | halo of its hue | | halo lights nearby surfaces |

**Metal is a picture of its surroundings.** With `svgkit`, `Material(..., "metal")` samples an `Environment` with softbox and black "cards"; adjust cards to art-direct reflections. By hand: stops like dark 0%, light 18%, white 24%, mid 30%, *hard step* to dark at 62%, mid 85%, dark 100%. Smooth two-stop gray gradients look like plastic.

**Glass is drawn by its edges.** Faint tint; dark-then-light bands at the sides; one broad and one hairline vertical highlight; bright rim ellipse at the mouth; thicker base; the backdrop visibly continues through it. Glass on a flat white background with nothing behind it cannot read.

**Refraction:** duplicate the backdrop inside a `clipPath` of the glass, scaled about its centre (1.1-1.3x). This is exact, portable and cheaper than `feDisplacementMap`.

## Shading by hand
- Sphere: `radialGradient` with `cx cy` at the highlight (toward the light, ~55% of radius), `r` reaching the far edge; stops: light, base, core shadow ~80%, then slightly lighter at 100% (bounce).
- Cylinder: horizontal `linearGradient`: mid, light at ~30% from the lit side, base, core at ~80%, reflected at 100%. The cap is a lighter ellipse.
- Cube: three flat values, top > lit side > shaded side, each with a subtle gradient; 1px lit edge.
- Soft shadow without filters: an ellipse filled with a radial gradient from alpha to 0. Portable and fast.
- Colors for these: `color.shade(base, t)` with t = 0 (shadow) to 1 (light).
