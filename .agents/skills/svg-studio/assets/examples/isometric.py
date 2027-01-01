#!/usr/bin/env python3
"""Dimensional 3D: an isometric "edge node" built entirely by projection.

Nothing here has a hand-typed screen coordinate or a hand-picked face color:
objects are placed in world units, svgkit projects them, sorts them, lights every
face from one key light, and casts their shadows along that same light.
The only 2D drawing is the flat art mapped onto faces with Solid.on().
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
from svgkit import Doc, El, color, fx, space  # noqa: E402

W, H = 1400, 1050
doc = Doc(W, H, title="Edge node, isometric", prefix="iso")
doc.add(El("rect", width=W, height=H, fill=fx.radial(doc, (640, 430), 900, [(0, "#2b3263"), (1, "#0d0f24")])))

cam = space.Camera.isometric((700, 605), 1.24)
CORAL, TEAL, VIOLET, INK = "#ff7a66", "#43d9c1", "#8b7cf6", "#1a1e3d"

# soft pool of light under the island, so it does not float in a void
doc.add(El("ellipse", cx=700, cy=935, rx=600, ry=195, fill=fx.radial(
    doc, (700, 935), 600, [(0, "#03040e", 0.7), (1, "#03040e", 0)], squash=0.32)))

# ---- ground: its own scene, so object shadows land ON it -----------------
base = space.Scene(doc, cam)
slab = base.box(-300, -46, -300, 600, 46, 600, space.Material("#59629a"), radius=54, bevel=9, name="slab")


def led(x, y, hue, r=3.6):
    return [El("circle", cx=x, cy=y, r=r * 3.4, fill=fx.radial(doc, (x, y), r * 3.4, [(0, hue, 0.55), (1, hue, 0)])),
            El("circle", cx=x, cy=y, r=r, fill=color.mix(hue, "#ffffff", 0.35))]


# floor markings and data cables, drawn flat in the slab's top plane (origin = back corner)
def world(x, z):
    return x + 300, z + 300


def cable(points, hue):
    pts = [world(*p) for p in points]
    d = "M%g %g" % pts[0] + "".join(" L%g %g" % p for p in pts[1:])
    common = dict(d=d, fill="none", stroke_linejoin="round", stroke_linecap="round")
    return [El("path", stroke="#1c2147", stroke_width=13, stroke_opacity=0.55, **common),
            El("path", stroke=hue, stroke_width=5, **common)]


grid = [El("path", d="".join(f"M{v} 40V560M40 {v}H560" for v in range(40, 561, 65)),
           fill="none", stroke="#aab4ee", stroke_opacity=0.14, stroke_width=1.4)]
slab.on("top", *grid,
        *cable([(-205, -120), (-205, 90), (-70, 90), (-70, 188), (-20, 188)], TEAL),
        *cable([(-140, -200), (60, -200), (100, -160), (150, -150)], CORAL),
        *cable([(60, 188), (210, 188), (210, -60), (165, -130)], VIOLET))
base.render("ground")

# ---- objects ----------------------------------------------------------------
sc = space.Scene(doc, cam)

# server rack
RW, RH, RD = 150, 270, 130
rack = sc.box(-270, 0, -255, RW, RH, RD, space.Material("#3a4170", "plastic", gloss=0.25), radius=12, bevel=7,
              name="rack")
units = [El("rect", x=12, y=14, width=RW - 24, height=RH - 28, rx=8, fill="#171a36")]
for i in range(6):
    y = 22 + i * 39
    units.append(El("rect", x=19, y=y, width=RW - 38, height=32, rx=5, fill="#2c325c"))
    units.append(El("path", d=f"M19 {y + 1.5}H{RW - 19}", stroke="#8c96d0", stroke_opacity=0.5, stroke_width=1,
                    fill="none"))
    for k in range(6):
        units.append(El("rect", x=28 + k * 8, y=y + 9, width=3.4, height=14, rx=1.7, fill="#141731"))
    units += led(RW - 46, y + 16, TEAL if i != 2 else CORAL)
    units += led(RW - 33, y + 16, TEAL, 2.4)
rack.on("left", *units)
rack.on("right", *[El("rect", x=24, y=36 + i * 13, width=RD - 48, height=5, rx=2.5, fill="#0f1228",
                      fill_opacity=0.75) for i in range(15)])

# display on a stand, screen facing the lower-left
sc.box(-20, 0, 158, 84, 10, 58, space.Material("#c9cde6"), radius=16, bevel=4, name="stand-foot")
sc.box(12, 10, 177, 20, 44, 14, space.Material("#aeb3d3"), name="stand-neck")
screen = sc.box(-88, 54, 176, 220, 142, 16, space.Material("#d9dcf0", "plastic", gloss=0.2), name="screen")
ui = [El("rect", x=8, y=8, width=204, height=126, rx=5, fill=fx.linear(
    doc, (8, 8), (212, 134), [(0, "#20264f"), (1, "#121531")]))]
for i, hue in enumerate((CORAL, "#ffd166", TEAL)):
    ui.append(El("circle", cx=20 + i * 11, cy=20, r=3.2, fill=hue))
for row, spans in enumerate([[(0, 34, VIOLET), (40, 58, "#c8ccf0")], [(12, 66, TEAL)],
                             [(12, 28, CORAL), (46, 44, "#7a82b8")], [(24, 52, "#c8ccf0")], [(0, 18, VIOLET)]]):
    for x, w, hue in spans:
        ui.append(El("rect", x=18 + x, y=34 + row * 11, width=w, height=4.5, rx=2.25, fill=hue))
pts = [(18, 128), (44, 116), (68, 121), (94, 102), (120, 108), (148, 90), (176, 96), (202, 76)]
line = "M" + " L".join(f"{x} {y}" for x, y in pts)
ui.append(El("path", d=line + " L202 128 L18 128Z", fill=fx.linear(doc, (0, 76), (0, 128),
                                                                 [(0, TEAL, 0.45), (1, TEAL, 0)])))
ui.append(El("path", d=line, fill="none", stroke=TEAL, stroke_width=2.4, stroke_linejoin="round",
             stroke_linecap="round"))
ui += led(202, 76, TEAL, 3)
ui.append(El("path", d="M8 8H106L42 134H8Z", fill="#ffffff", fill_opacity=0.045))  # glass glare
screen.on("left", *ui)

# database: stacked discs with lit seams
for i in range(3):
    y = i * 50
    sc.cylinder(150, y, -150, 68, 42, space.Material(VIOLET, "plastic", gloss=0.35), bevel=8, name=f"disk{i}")
    if i < 2:
        sc.cylinder(150, y + 42, -150, 54, 8, space.Material("#252a55"), name=f"gap{i}")

# data packets travelling on the cables
for i, (x, z, hue) in enumerate([(-218, 8, TEAL), (-30, -213, CORAL), (197, 40, VIOLET)]):
    sc.box(x, 0, z, 26, 20, 26, space.Material(hue, "plastic"), radius=6, bevel=4, name=f"packet{i}")

# plant: scale reference and a warm, organic counterpoint to all the boxes
sc.cylinder(-228, 0, 205, 34, 46, space.Material("#e9b08f", "clay"), bevel=6, name="pot")
for i, (dx, dy, dz, r) in enumerate([(-12, 70, 6, 27), (16, 80, -6, 24), (2, 104, 4, 22)]):
    sc.sphere(-228 + dx, dy, 205 + dz, r, space.Material("#3fb58a", "clay"), name=f"leaf{i}")

sc.shadows(ground=0, color="#0b0d26", opacity=0.34, softness=7, contact=0.34)
sc.render("objects")

# status chip floating above the rack: UI stays screen-aligned on purpose
chip_x, chip_y = cam.project((-195, RH + 70, -190))
tip_x, tip_y = cam.project((-195, RH + 6, -190))
g = doc.layer("chip")
g.add(El("path", d=f"M{tip_x:.1f} {tip_y - 4:.1f}L{chip_x:.1f} {chip_y + 16:.1f}", stroke=TEAL, stroke_width=1.6,
         stroke_dasharray="2 5", stroke_linecap="round", fill="none"))
bx, by = chip_x - 62, chip_y - 18
g.add(El("rect", x=bx, y=by, width=124, height=36, rx=18, fill="#f4f5ff",
         filter=fx.drop_shadow(doc, (bx, by, 124, 36), dy=8, std=9, color="#03040e", opacity=0.45)))
g.add(El("circle", cx=bx + 21, cy=chip_y, r=6, fill=TEAL))
g.add(El("rect", x=bx + 36, y=chip_y - 7, width=68, height=5, rx=2.5, fill=INK))
g.add(El("rect", x=bx + 36, y=chip_y + 3, width=44, height=5, rx=2.5, fill=INK, fill_opacity=0.35))

out = sys.argv[1] if len(sys.argv) > 1 else os.path.splitext(__file__)[0] + ".svg"
doc.save(out)
print(out)
