#!/usr/bin/env python3
"""Material study: glass + liquid, chrome, gold, glazed plastic and clay on one set.

The lesson is that materials differ in WHAT THEY DO WITH LIGHT, not in color:
  matte/clay  soft wrap-around falloff, reflected light in the shadow side
  plastic     the same diffuse body plus a small white (un-tinted) highlight
  metal       no diffuse color at all: a tinted picture of the environment
  glass       clear in the middle, reflective and dark at the edges (Fresnel)
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
from svgkit import Doc, El, fx, space  # noqa: E402

W, H = 1400, 1000
doc = Doc(W, H, title="Material study", prefix="mat")
HORIZON = 560
doc.add(El("rect", width=W, height=H, fill=fx.linear(
    doc, (0, 0), (0, H), [(0, "#d9d2c8"), (HORIZON / H - 0.004, "#ece6dc"),
                          (HORIZON / H + 0.05, "#d8cfc2"), (1, "#c3b8a9")])))
doc.add(El("rect", width=W, height=H, fill=fx.radial(
    doc, (420, 260), 900, [(0, "#fffaf0", 0.75), (1, "#fffaf0", 0)])))

cam = space.Camera.studio((700, 735), scale=1.45, pitch=17)
light = space.Light(direction=(-0.55, 0.68, 0.48))

plinth = space.Scene(doc, cam, light)
plinth.cylinder(0, -34, 0, 360, 34, space.Material("#e7ded2", "matte"), bevel=8, name="plinth")
plinth.shadows(ground=-34, color="#4a3828", opacity=0.3, softness=22, contact=0.34)
plinth.render("set")

sc = space.Scene(doc, cam, light)

# bottle: a handful of meaningful profile points, smoothed by the library
bottle = [(70, 0), (78, 6), (80, 16), (80, 90), (80, 165), (77, 190), (66, 212), (48, 230), (30, 246),
          (24, 262), (23, 300), (23, 330), (27, 334), (27, 344)]
sc.vessel(-160, -60, bottle, liquid="#c8641e", level=176, wall=5, name="bottle")
sc.cylinder(-160, 344, -60, 24, 26, space.Material("gold", "metal"), bevel=5, name="cap")

# gold discs: thin, slightly offset so the stack reads as individual objects
for i, dx in enumerate((0, 5, -3, 7)):
    y = i * 19
    # raised rim + recessed field: a profile, not a plain cylinder
    sc.lathe(190 + dx, -30, [(70, y), (74, y + 3), (74, y + 15), (71, y + 18), (62, y + 18), (60, y + 15),
                             (30, y + 15), (28, y + 17.5), (0, y + 17.5)], space.Material("gold", "metal"),
             name=f"coin{i}")

sc.sphere(35, 78, 70, 78, space.Material("chrome", "metal"), name="chrome")
sc.sphere(-292, 40, 105, 40, space.Material("#e86a52", "clay"), name="clay-ball")
sc.box(205, 0, 120, 92, 64, 92, space.Material("#2f5d8c", "plastic", gloss=0.6), radius=26, bevel=22,
       name="block")
sc.sphere(251, 98, 166, 34, space.Material("#f2c14e", "plastic"), name="marble")

sc.shadows(ground=0, color="#4a3828", opacity=0.3, softness=11, contact=0.4)
sc.render("objects")

# amber light the bottle throws onto the set: the detail that sells transmission
cx, cy = cam.project((-70, 0, -40))
doc.body.insert(len(doc.body) - 1, El("ellipse", cx=cx, cy=cy, rx=78, ry=17, fill=fx.radial(
    doc, (cx, cy), 78, [(0, "#ffa640", 0.62), (1, "#ffa640", 0)], squash=0.22)))

doc.layer("grade").add(El("rect", width=W, height=H, fill="none", filter=fx.grain(doc, (0, 0, W, H), 0.9, 0.05)))

out = sys.argv[1] if len(sys.argv) > 1 else os.path.splitext(__file__)[0] + ".svg"
doc.save(out)
print(out)
