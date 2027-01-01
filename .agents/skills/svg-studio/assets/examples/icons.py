#!/usr/bin/env python3
"""Precise iconography: an 8-icon family on one 24-unit grid.

The system comes first, the pictures second:
  canvas 24, live area 2..22 (stroke 2 leaves 1 unit of padding), round caps and joins
  keylines: circle d=20 | square 18 | portrait 16x20 | landscape 20x16
  curves join tangentially; every point that should meet is computed, not eyeballed
Outputs one clean file per icon plus a review sheet.
"""
import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
from svgkit import Doc, El, Path, fmt, shapes  # noqa: E402

STYLE = dict(fill="none", stroke="currentColor", stroke_width=2, stroke_linecap="round", stroke_linejoin="round")


def p(path):
    return El("path", d=path)


def circle(cx, cy, r):
    return El("circle", cx=cx, cy=cy, r=r)


def observatory():
    r, base = 8, 13
    slit_y = base - math.sqrt(r * r - 2 * 2)  # where x = 12 +/- 2 meets the dome
    return [p(f"M4 {base}a{r} {r} 0 0 1 16 0"), p("M4 13h16v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"),
            p(f"M10 {fmt(slit_y, 2)}V13M14 {fmt(slit_y, 2)}V13"), p("M10 21v-3a2 2 0 0 1 4 0v3")]


def compass():
    needle = [shapes.polar(12, 12, 5.5, -45), shapes.polar(12, 12, 2.2, 45),
              shapes.polar(12, 12, 5.5, 135), shapes.polar(12, 12, 2.2, -135)]
    return [circle(12, 12, 10), p(shapes.polygon(needle).d(2))]


def flask():
    top, neck, foot = 3, (10, 9), (4.5, 18.6)
    at_y, floor = 15, 21
    run = (foot[0] - neck[0]) / (foot[1] - neck[1])  # dx per unit of y along the side
    # control point = where the side would hit the floor, so the corner curve is exactly tangent
    cx = foot[0] + run * (floor - foot[1])
    outline = (Path().M(10, top).L(*neck).L(*foot).Q(cx, floor, 5.6, floor).L(24 - 5.6, floor)
               .Q(24 - cx, floor, 24 - foot[0], foot[1]).L(24 - neck[0], neck[1]).V(top))
    left = neck[0] + run * (at_y - neck[1])
    return [p("M8.5 3h7"), p(outline.d(3)), p(f"M{fmt(left)} {at_y}H{fmt(24 - left)}")]


def bell():
    # the shoulder leaves the arc vertically (same tangent), so there is no kink
    return [p("M6 9a6 6 0 0 1 12 0c0 6 2.5 8 2.5 8h-17S6 15 6 9"), p("M10 20.5a2.3 2.3 0 0 0 4 0"), p("M12 3V2")]


def leaf():
    return [p("M6 18C5 10 10 4 20 4c0 10-6 15-14 14z"), p("M3 21l11-11")]


def camera():
    return [p("M4 7h3l2-3h6l2 3h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z"),
            circle(12, 13.25, 3.5)]


def layers():
    return [p("M12 3l9 5-9 5-9-5z"), p("M3 12.5l9 5 9-5"), p("M3 17l9 5 9-5")]


def rocket():
    return [p("M12 2c3 2.2 4.5 5.5 4.5 9.5V17h-9v-5.5C7.5 7.5 9 4.2 12 2z"), circle(12, 9.5, 2),
            p("M7.5 12.5L5 15.5V20l2.5-3M16.5 12.5l2.5 3V20l-2.5-3"), p("M12 20v2")]


ICONS = {f.__name__: f for f in (observatory, compass, flask, bell, leaf, camera, layers, rocket)}


def single(name, parts):
    doc = Doc(24, 24, title=name, prefix=name)
    doc.add(El("g", *parts, **STYLE))
    return doc


def sheet():
    cell, cols = 240, 4
    doc = Doc(cell * cols, cell * 2 + 130, title="Icon family review sheet", prefix="icons")
    doc.add(El("rect", width=doc.w, height=doc.h, fill="#f7f6f2"))
    for i, (name, make) in enumerate(ICONS.items()):
        x, y = (i % cols) * cell, (i // cols) * cell
        sym = El("symbol", *make(), id=f"icons-{name}", viewBox="0 0 24 24", **STYLE)
        doc.defs.append(sym)
        k = 8  # keyline underlay, 8 px per unit
        g = El("g", transform=f"translate({x + 24} {y + 24})")
        g.add(El("rect", width=192, height=192, fill="#ffffff", stroke="#e4e1da"))
        g.add(El("path", d="".join(f"M{v * k} 0V192M0 {v * k}H192" for v in range(1, 24)),
                 stroke="#f0eee8", stroke_width=1, fill="none"))
        g.add(El("g", El("circle", cx=96, cy=96, r=80), El("rect", x=24, y=24, width=144, height=144, rx=8),
                 El("rect", x=32, y=16, width=128, height=160, rx=8),
                 El("rect", x=16, y=32, width=160, height=128, rx=8),
                 fill="none", stroke="#8fb4ff", stroke_width=1, stroke_opacity=0.55))
        g.add(El("use", href=f"#icons-{name}", width=192, height=192, color="#1b1d29"))
        doc.add(g)
        for j, size in enumerate((16, 24, 32)):  # real sizes are the actual test
            row = El("use", href=f"#icons-{name}", width=size, height=size, color="#1b1d29",
                     x=(i % len(ICONS)) * 116 + 30 + [0, 24, 56][j], y=cell * 2 + 60 - size / 2)
            doc.add(row)
    return doc


if __name__ == "__main__":
    here = os.path.dirname(os.path.abspath(__file__))
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, "icons")
    os.makedirs(out, exist_ok=True)
    for name, make in ICONS.items():
        single(name, make()).save(os.path.join(out, name + ".svg"))
    sheet().save(os.path.join(out, "_sheet.svg"))
    print(out)
