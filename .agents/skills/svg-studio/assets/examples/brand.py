#!/usr/bin/env python3
"""Logo and typography: the "Meridian" identity board.

Idea before shape: a meridian is a line that tells you where you are. The mark is a
globe reduced to three meridian slices, tilted by Earth's 23.4 degrees; the gaps
are the lines. One idea, four shapes, no effects, works at 16 px and in one color.

Type system: one display voice (DM Sans 600, tight), one utility voice (Inter, small
caps tracked wide), ratio-based sizes. All lettering is outlined to paths.
"""
import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
from svgkit import Doc, El, Path, text  # noqa: E402

INK, PAPER, ACCENT, MUTED = "#14213d", "#f4efe6", "#f26a3d", "#6f7890"
R, TILT = 100.0, 23.4
SLICES = ((-90, -33), (-16, 16), (33, 90))  # longitude bands; 17 degree gaps
CUT = 0.92  # flat polar cuts keep the tips from clogging at small sizes


def slice_path(a, b):
    """Area between meridians a and b of an orthographic sphere, as exact elliptical arcs."""
    h = R * CUT
    k = math.sqrt(1 - CUT * CUT)

    def x(lon):
        return R * math.sin(math.radians(lon)) * k

    def arc(path, lon, y_to, going_down):
        rx = abs(R * math.sin(math.radians(lon)))
        bulge_right = lon > 0
        path.A(rx, R, 0, 0, 1 if bulge_right == going_down else 0, x(lon), y_to)

    path = Path().M(x(a), -h).L(x(b), -h)
    arc(path, b, h, True)
    path.L(x(a), h)
    arc(path, a, -h, False)
    return path.Z()


def mark(cx, cy, r, main=INK, accent=ACCENT):
    paths = [El("path", d=slice_path(a, b), fill=accent if i == 1 else main) for i, (a, b) in enumerate(SLICES)]
    return El("g", *paths, transform=f"translate({cx} {cy}) scale({r / R:.4f}) rotate({-TILT})")


def word(t, x, y, size, fill, family="DM Sans", weight=600, tracking=-0.025, anchor="start", **kw):
    o = text.outline(t, family, size, x, y, weight=weight, tracking=tracking, anchor=anchor)
    return El("path", d=o.d, fill=fill, **kw), o


def label(doc, t, x, y, fill=MUTED, size=13, anchor="start"):
    doc.add(word(t.upper(), x, y, size, fill, "Inter", 600, 0.16, anchor)[0])


def lockup(x, cy, r, ink, accent):
    """Mark + wordmark. The wordmark's x-height is centred on the mark: optical, not bbox."""
    size = r * 1.72
    probe = text.outline("meridian", "DM Sans", size, weight=600)
    baseline = cy + probe.x_height / 2
    path, o = word("meridian", x + r * 2 + r * 0.62, baseline, size, ink)
    return [mark(x + r, cy, r, ink, accent), path], r * 2.62 + o.width


def build():
    W, H = 1600, 1000
    doc = Doc(W, H, title="Meridian identity board", prefix="mer")
    doc.add(El("rect", width=W, height=H, fill=PAPER))

    # -- primary lockup -------------------------------------------------------
    doc.add(El("rect", width=1000, height=620, fill=INK))
    parts, width = lockup(0, 0, 74, PAPER, ACCENT)
    doc.add(El("g", *parts, transform=f"translate({(1000 - width) / 2:.1f} 290)"))
    tag, _ = word("FIND YOUR LINE", 500, 438, 19, "#9aa6c4", "Inter", 500, 0.42, "middle")
    doc.add(tag)
    label(doc, "Primary lockup", 48, 56, "#7f8bab")

    # -- construction -----------------------------------------------------------
    cx, cy, r = 1300, 318, 176
    guide = dict(fill="none", stroke="#c3b9a8", stroke_width=1)
    g = El("g", transform=f"translate({cx} {cy}) rotate({-TILT})")
    g.add(El("circle", r=r, **guide))
    for lon in (16, 33):
        g.add(El("ellipse", rx=r * math.sin(math.radians(lon)), ry=r, stroke_dasharray="4 5", **guide))
    g.add(El("path", d=f"M0 {-r - 34}V{r + 34}", stroke_dasharray="10 4 2 4", **guide))
    for y in (-r * CUT, r * CUT):
        half = r * math.sqrt(1 - CUT * CUT) + 40
        g.add(El("path", d=f"M{-half:.1f} {y:.1f}H{half:.1f}", **guide))
    doc.add(g)
    doc.add(mark(cx, cy, r, "#14213d", ACCENT).set(opacity=0.93))
    # tilt annotation: angle between true vertical and the axis
    a0, a1, rr = math.radians(-90), math.radians(-90 - TILT), r + 24
    doc.add(El("path", d=f"M{cx} {cy - r}V{cy - rr - 16}", **guide))
    doc.add(El("path", d=Path().M(cx + rr * math.cos(a1), cy + rr * math.sin(a1))
               .A(rr, rr, 0, 0, 1, cx + rr * math.cos(a0), cy + rr * math.sin(a0)), fill="none",
               stroke=ACCENT, stroke_width=1.5))
    label(doc, "23.4°", cx - 40, cy - rr - 18, ACCENT, 13, "middle")
    label(doc, "Construction", 1048, 56)
    label(doc, "Meridians at ±16° and ±33°", 1300, 578, anchor="middle")

    # -- color + small sizes ---------------------------------------------------
    label(doc, "Reduction test", 48, 676)
    x = 48
    for s in (64, 48, 32, 24, 16):
        doc.add(mark(x + s / 2, 740, s / 2))
        label(doc, f"{s}", x + s / 2, 806, size=11, anchor="middle")
        x += s + 40
    label(doc, "One color", 520, 676)
    doc.add(El("rect", x=520, y=696, width=124, height=110, rx=10, fill="#ffffff"))
    doc.add(mark(582, 751, 36, INK, INK))
    doc.add(El("rect", x=660, y=696, width=124, height=110, rx=10, fill=ACCENT))
    doc.add(mark(722, 751, 36, "#ffffff", "#ffffff"))
    label(doc, "Palette", 832, 676)
    for i, (hexc, name) in enumerate(((INK, "Ink"), (ACCENT, "Signal"), (PAPER, "Paper"), (MUTED, "Haze"))):
        x = 832 + i * 108
        doc.add(El("rect", x=x, y=696, width=92, height=92, rx=10, fill=hexc,
                   stroke="#d5ccbb" if hexc == PAPER else None))
        label(doc, name, x, 810, INK, 11)
        label(doc, hexc, x, 828, size=10)

    # -- typographic hierarchy ---------------------------------------------------
    doc.add(El("path", d="M48 862H1552", stroke="#d5ccbb", fill="none"))
    head, o = word("Know exactly where you are.", 46, 940, 58, INK, tracking=-0.035)
    doc.add(head)
    for i, line in enumerate(("Positioning for field teams: offline-first maps,",
                              "centimetre fixes, and a log you can trust.")):
        doc.add(word(line, 1048, 912 + i * 28, 18, "#4a536b", "Inter", 400, 0.0)[0])
    return doc


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.splitext(__file__)[0] + ".svg"
    build().save(out)
    # the production logo: nothing but the four shapes and the outlined word
    parts, width = lockup(8, 48, 36, INK, ACCENT)
    logo = Doc(math.ceil(width + 16), 96, title="Meridian", prefix="logo")
    logo.add(*parts)
    logo.save(os.path.join(os.path.dirname(os.path.abspath(out)), "meridian-logo.svg"))
    print(out)
