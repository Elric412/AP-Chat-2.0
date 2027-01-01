# Dimensional and 3D-looking work

Contents: choose the camera | svgkit.space | recipes | hand-writing isometric | limits

The illusion comes from three things agreeing: one projection, one light, correct occlusion and contact. Effects cannot rescue a disagreement.

## Choose the camera
| Camera | `Camera(...)` | Use |
|---|---|---|
| Isometric | `isometric(origin, scale)` (yaw 45, pitch 35.264) | tech scenes, objects, maps |
| 2:1 dimetric | `dimetric(...)` (pitch 30) | pixel-friendly, game-like |
| Studio | `studio(origin, scale, pitch=10..25)` | product shots, packaging |
| Custom | `Camera(yaw, pitch, scale, origin)` | yaw within ±80 |

True perspective is not in `svgkit`. To draw it: pick a horizon and vanishing points, and compute every receding edge toward them; never estimate convergence by eye.

## svgkit.space
World: x right, y **up**, z toward viewer. Sizes in world units.

```python
cam = space.Camera.isometric((700, 600), 1.2)

ground = space.Scene(doc, cam)                      # draw the ground as its own scene...
ground.box(-300, -40, -300, 600, 40, 600, space.Material("#59629a"), radius=50, bevel=9)
ground.render("ground")

sc = space.Scene(doc, cam)                          # ...so shadows land on top of it
rack = sc.box(-200, 0, -200, 150, 260, 130, space.Material("#3a4170", "plastic"), radius=12, bevel=6, name="rack")
rack.on("left", El("rect", x=12, y=14, width=126, height=230, fill="#171a36"))   # flat art on a face
sc.cylinder(150, 0, -120, 60, 40, space.Material("gold", "metal"), bevel=8)
sc.sphere(60, 70, 120, 70, space.Material("chrome", "metal"))
sc.lathe(-60, 180, [(40, 0), (55, 30), (20, 90), (24, 100), (0, 100)], space.Material("#3fb58a", "clay"))
sc.vessel(200, 100, profile, liquid="#c8641e", level=110)                       # glass
sc.polyhedron([[p1, p2, p3], ...], space.Material("#8fd", "plastic"), clarity=0.4)  # roof, wedge, gem
sc.shadows(ground=0)                                # cast + contact, along the same light
sc.render("objects")                                # depth-sorts, then draws
```
- `Solid.on(face, ...)` faces: `top` (origin back-left corner, u=+x, v=+z), `left` (+z face), `right` (+x face); units are world units from the face's top-left. Works for boxes. Art is transformed exactly, including gradients.
- `cam.project((x,y,z))` gives screen points for labels, leader lines and anything screen-aligned.
- `cam.face_matrix(origin, u, v)` maps flat art onto any plane.
- `space.Light(direction=(x,y,z))` is in view space toward the light; default upper left front.
- `space.Environment(zenith, sky, horizon, floor, cards)` controls every metal reflection.

## Recipes
- **Extrude a 2D shape** (letters, badges): `sc.extrude([(x, z), ...], y0, y1, mat)` for convex footprints lying on the ground. For front-facing extruded text or logos without the camera: draw the back copy offset along one vector, connect it with the side color (stack 8-20 offset copies, or build side quads), then the front face with its own gradient, then a 1px lit edge.
- **Bevels:** `bevel=` on boxes and cylinders. A thin lit line where the top meets the front is the cheapest convincing detail there is.
- **Pitched roof, ramp, pyramid, gem:** `polyhedron` with each face as a list of 3D points (winding does not matter, the solid must be convex). A house is a `box` plus a triangular-prism `polyhedron` with `y0` at the box top. Gems: two rings of points plus apexes, many facets, `clarity=0.4`; raise contrast by alternating ring rotation.
- **Profiles (lathe):** list `(radius, height)` bottom to top. A recess or rim is just more points: `(74,15), (71,18), (62,18), (60,15), (0,15)`.
- **Contact:** objects rest at exactly `y = ground`. Floating reads instantly; if floating is the idea, separate the shadow clearly and soften it.
- **Occlusion:** the sorter handles non-intersecting boxes. Build L-shapes and arches from several boxes. If two solids overlap in space, split them.

## Hand-writing isometric (no code)
`X = ox + (x - z) * 0.866`, `Y = oy + (x + z) * 0.5 - y` (scale-true 30° form).
A box at origin with sizes w, h, d has these corners: compute all seven visible ones first, then write three polygons: top (lightest), left face (+z, mid), right face (+x, darkest). Face art: top `matrix(0.866 0.5 -0.866 0.5 e f)`, left `matrix(0.866 0.5 0 1 e f)`, right `matrix(0.866 -0.5 0 1 e f)` where (e,f) is the face's top-left corner on screen.

## Limits
Convex solids, orthographic camera, shadows onto the ground plane only, no solid-on-solid shadows or reflections. Add those by hand where they matter (a clipped, soft shape on the receiving face). Strongly tapered metal cones keep vertical reflection bands. When a brief needs true global illumination or organic 3D, say so: render in a 3D tool and vectorise, or use raster.
