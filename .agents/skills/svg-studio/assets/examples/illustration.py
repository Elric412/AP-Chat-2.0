#!/usr/bin/env python3
"""Complex 2D illustration: "Blue hour at the observatory".

Art direction decided BEFORE any shape:
  focal point   lit dome slit, on the right third
  light         low sun behind the left horizon (warm rim on left faces), cool sky fill
  depth         5 value planes: far = light and low-contrast, near = dark and crisp
  palette       indigo -> mauve -> apricot; ONE accent (amber) reserved for man-made light
  leading line  lantern path climbs from the lower left to the door
"""
import math
import os
import random
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
from svgkit import Doc, El, Path, color, fx, shapes  # noqa: E402

W, H = 1600, 1000
rng = random.Random(11)
doc = Doc(W, H, title="Blue hour at the observatory", prefix="obs")

# ---------------------------------------------------------------- sky
sky = fx.linear(doc, (0, 0), (0, 700), [(0, "#121638"), (0.38, "#2b2b63"), (0.64, "#6d4a7e"),
                                        (0.84, "#d07a78"), (1, "#f6b98a")])
g = doc.layer("sky")
g.add(El("rect", width=W, height=H, fill=sky))
g.add(El("rect", width=W, height=H, fill=fx.radial(
    doc, (330, 690), 760, [(0, "#ffd9a0", 0.8), (0.35, "#ff9f7a", 0.28), (1, "#ff9f7a", 0)], squash=0.55)))

stars = doc.layer("stars")
for _ in range(230):
    x, y = rng.uniform(0, W), rng.triangular(0, 520, 0)
    fade = max(0.0, 1 - y / 520)
    r = rng.choice([0.7] * 8 + [1.1] * 3 + [1.7])
    stars.add(El("circle", cx=x, cy=y, r=r, fill="#fdf6ec", fill_opacity=round(0.15 + 0.8 * fade * rng.random(), 2)))


def sparkle(x, y, r):
    k = r * 0.12
    return (Path().M(x, y - r).Q(x + k, y - k, x + r, y).Q(x + k, y + k, x, y + r)
            .Q(x - k, y + k, x - r, y).Q(x - k, y - k, x, y - r).Z())


for x, y, r in [(212, 130, 13), (706, 86, 9), (1452, 196, 11), (968, 244, 6)]:
    stars.add(El("circle", cx=x, cy=y, r=r * 1.6, fill=fx.radial(
        doc, (x, y), r * 1.6, [(0, "#fff4dc", 0.45), (1, "#fff4dc", 0)])))
    stars.add(El("path", d=sparkle(x, y, r), fill="#fff8ea"))

# crescent: an exact boolean built from two arcs (no background-coloured "bite" circle)
mx, my, R = 455, 205, 62


def circle_hits(c1, r1, c2, r2):
    dx, dy = c2[0] - c1[0], c2[1] - c1[1]
    d = math.hypot(dx, dy)
    a = (r1 * r1 - r2 * r2 + d * d) / (2 * d)
    h = math.sqrt(r1 * r1 - a * a)
    px, py = c1[0] + a * dx / d, c1[1] + a * dy / d
    return (px + h * dy / d, py - h * dx / d), (px - h * dy / d, py + h * dx / d)


bite, br = (mx + 34, my - 22), 56
p1, p2 = circle_hits((mx, my), R, bite, br)
moon = doc.layer("moon")
moon.add(El("circle", cx=mx, cy=my, r=190, fill=fx.radial(
    doc, (mx, my), 190, [(0.0, "#ffe9c8", 0.30), (0.32, "#ffe9c8", 0.10), (1, "#ffe9c8", 0)])))
moon.add(El("circle", cx=mx, cy=my, r=R, fill="#ffffff", fill_opacity=0.055))  # earthshine
top, bottom = sorted([p1, p2], key=lambda p: p[1])
crescent = Path().M(*top).A(R, R, 0, 1, 0, *bottom).A(br, br, 0, 0, 1, *top).Z()
moon.add(El("path", d=crescent, fill=fx.linear(doc, (mx - R, my + R), (mx + 20, my - 20),
                                              [(0, "#fffaf0"), (1, "#ffdcae")])))


# ---------------------------------------------------------------- mountains
def ridge(points, jitter, step, seed):
    """Designed peaks first, small fractal roughness second."""
    r = random.Random(seed)

    def split(a, b, amp):
        if b[0] - a[0] <= step:
            return [a]
        m = ((a[0] + b[0]) / 2 + r.uniform(-0.1, 0.1) * (b[0] - a[0]), (a[1] + b[1]) / 2 + r.uniform(-amp, amp))
        return split(a, m, amp * 0.55) + split(m, b, amp * 0.55)

    out = []
    for a, b in zip(points, points[1:]):
        out += split(a, b, jitter)
    return out + [points[-1]]


def mountains(layer, key_points, lit, shade, haze, seed, jitter):
    pts = ridge(key_points, jitter, 26, seed)
    base = 780
    body = shapes.polygon([(-10, base)] + pts + [(W + 10, base)])
    top_y = min(p[1] for p in pts)
    g = doc.layer(layer)
    g.add(El("path", d=body, fill=fx.linear(doc, (0, top_y), (0, base - 80), [(0, shade), (1, haze)])))
    faces = El("g", clip_path=fx.clip(doc, body))
    # every summit gets a lit left flank: one consistent sun direction
    for i, p in enumerate(key_points[1:-1], 1):
        prev, nxt = key_points[i - 1], key_points[i + 1]
        if p[1] < prev[1] and p[1] < nxt[1]:
            crest = [q for q in pts if prev[0] <= q[0] <= p[0]]
            spur = ridge([p, (p[0] - (p[0] - prev[0]) * 0.18, p[1] + (base - p[1]) * 0.45),
                          (p[0] - (p[0] - prev[0]) * 0.05, base)], 10, 22, seed + i)
            faces.add(El("path", d=shapes.polygon(crest + spur[1:] + [(prev[0] - 60, base)]),
                         fill=fx.linear(doc, (0, p[1]), (0, base - 90), [(0, lit, 0.85), (1, lit, 0)])))
    g.add(faces)


mountains("range-far", [(-10, 640), (180, 520), (300, 590), (520, 448), (690, 570), (840, 505),
                        (1010, 610), (1240, 470), (1400, 560), (1610, 500)],
          "#d9959a", "#8a6190", "#d68f8a", 3, 18)
mountains("range-mid", [(-10, 600), (110, 640), (330, 545), (520, 668), (760, 590), (930, 688),
                        (1130, 600), (1330, 690), (1480, 610), (1610, 650)],
          "#9a5f86", "#544278", "#a36582", 8, 14)

mist = doc.layer("mist")
mist.add(El("rect", y=600, width=W, height=190, fill=fx.linear(
    doc, (0, 600), (0, 790), [(0, "#f2b199", 0), (0.62, "#e39c97", 0.42), (1, "#e39c97", 0)])))


# ---------------------------------------------------------------- pines
def pine(x, base, h, lean=0.0):
    tiers = max(4, int(h / 17))
    half = h * 0.2
    right = []
    for i in range(1, tiers + 1):
        t = i / tiers
        y = base - h + h * 0.94 * t
        w = half * (0.18 + 0.82 * t) * rng.uniform(0.86, 1.1)
        right += [(x + w, y + h * 0.012), (x + w * 0.38, y - h * 0.018)]
    right = right[:-1]
    left = [(2 * x - px, py) for px, py in reversed(right)]
    trunk = h * 0.025
    return shapes.polygon([(x + lean, base - h)] + right + [(x + trunk, base - h * 0.06), (x + trunk, base),
                          (x - trunk, base), (x - trunk, base - h * 0.06)] + left)


def forest(group, curve, fill, count, hmin, hmax, seed, x0=0, x1=W, gap=()):
    r = random.Random(seed)
    for i in range(count):
        x = x0 + (x1 - x0) * (i + r.uniform(0.1, 0.9)) / count
        if any(a <= x <= b for a, b in gap):
            continue
        h = r.uniform(hmin, hmax) if r.random() > 0.15 else hmax * r.uniform(1.0, 1.25)
        group.add(El("path", d=pine(x, curve(x) + 6, h, r.uniform(-1.5, 1.5)), fill=fill))


def hill(points):
    """Smooth hill + a function returning its height at x (for planting things on it)."""
    def at(x):
        for (ax, ay), (bx, by) in zip(points, points[1:]):
            if ax <= x <= bx:
                t = (x - ax) / (bx - ax)
                t = t * t * (3 - 2 * t)
                return ay + (by - ay) * t
        return points[-1][1]
    contour = [(x, at(x)) for x in range(int(points[0][0]), int(points[-1][0]) + 1, 20)]
    path = Path().M(contour[0][0], H + 10)
    path.L(*contour[0])
    for p in contour[1:]:
        path.L(*p)
    return path.L(contour[-1][0], H + 10).Z(), at


far_hill, far_at = hill([(-20, 720), (280, 690), (640, 760), (980, 700), (1300, 752), (1620, 705)])
g = doc.layer("hill-far")
g.add(El("path", d=far_hill, fill="#3d2f5e"))
forest(g, far_at, "#3d2f5e", 120, 18, 36, 21)

# ---------------------------------------------------------------- summit + observatory
peak, peak_at = hill([(-20, 905), (220, 880), (520, 900), (820, 770), (980, 668), (1190, 662),
                      (1330, 735), (1620, 800)])
g = doc.layer("summit")
g.add(El("path", d=peak, fill=fx.linear(doc, (700, 660), (1000, 1000), [(0, "#2b214b"), (1, "#161233")])))
forest(g, peak_at, "#1d1840", 16, 34, 70, 4, 1255, 1600)

ox, oy = 1085, peak_at(1085) + 8           # observatory ground centre
bw, bh, dr = 196, 82, 92                   # drum width, drum height, dome radius
drum_top = oy - bh
obs = doc.layer("observatory")
# drum: cylinder seen slightly from below the horizon - warm left, cool right
drum_fill = fx.linear(doc, (ox - bw / 2, 0), (ox + bw / 2, 0), [
    (0, "#e8a49a"), (0.07, "#c7a1b8"), (0.42, "#8b7fae"), (0.8, "#4f4580"), (1, "#3b3268")])
obs.add(El("path", d=Path().M(ox - bw / 2, drum_top).L(ox + bw / 2, drum_top).L(ox + bw / 2, oy)
           .Q(ox, oy + 14, ox - bw / 2, oy).Z(), fill=drum_fill))
for k in (-2, -1, 1, 2):  # panel seams follow the cylinder: spacing compresses toward the edges
    x = ox + bw / 2 * math.sin(k * math.radians(27))
    obs.add(El("path", d=f"M{x:.1f} {drum_top + 6}V{oy - 2}", stroke="#2b2457", stroke_opacity=0.35, stroke_width=1.5,
               fill="none"))
# dome: hemisphere with light computed from the upper-left
dome = Path().M(ox - dr, drum_top).A(dr, dr, 0, 0, 1, ox + dr, drum_top).Z()
obs.add(El("path", d=dome, fill=fx.radial(doc, (ox - dr * 0.62, drum_top - dr * 0.5), dr * 1.75, [
    (0, "#ffe3cf"), (0.18, "#dfb8c0"), (0.45, "#9d8fbb"), (0.75, "#584d88"), (0.9, "#3d346c"), (1, "#5b4a7d")])))


def on_dome(lon, lat):
    a, b = math.radians(lon), math.radians(lat)
    return (ox + dr * math.cos(b) * math.sin(a), drum_top - dr * math.sin(b))


def meridian(lon, lats):
    return [on_dome(lon, lat) for lat in lats]


left = meridian(4, range(0, 91, 6))
right = meridian(30, range(90, -1, -6))
slit = shapes.polygon(left + [on_dome(30, 90)] + right)
obs.add(El("path", d=slit, fill=fx.linear(doc, (0, drum_top), (0, drum_top - dr),
                                          [(0, "#ffd27a"), (0.45, "#e98a4e"), (1, "#3a2147")])))
# telescope tube emerging from the slit toward the moon
base_pt, ang, L = on_dome(15, 31), math.radians(214), 100
dx, dy = math.cos(ang), math.sin(ang)
nx, ny = -dy, dx


def tube(a, b, half):
    pa = (base_pt[0] + dx * a, base_pt[1] + dy * a)
    pb = (base_pt[0] + dx * b, base_pt[1] + dy * b)
    return shapes.polygon([(pa[0] + nx * half, pa[1] + ny * half), (pb[0] + nx * half, pb[1] + ny * half),
                           (pb[0] - nx * half, pb[1] - ny * half), (pa[0] - nx * half, pa[1] - ny * half)])


tube_fill = fx.linear(doc, (base_pt[0] - nx * 14, base_pt[1] - ny * 14), (base_pt[0] + nx * 14, base_pt[1] + ny * 14),
                      [(0, "#f3d3c8"), (0.3, "#b9a6c6"), (1, "#3b3268")])
# visible = anything beyond the mount, plus whatever is still inside the open slit
beyond = shapes.polygon([(base_pt[0] + nx * 40, base_pt[1] + ny * 40), (base_pt[0] - nx * 40, base_pt[1] - ny * 40),
                         (base_pt[0] - nx * 40 + dx * 200, base_pt[1] - ny * 40 + dy * 200),
                         (base_pt[0] + nx * 40 + dx * 200, base_pt[1] + ny * 40 + dy * 200)])
obs.add(El("g", El("path", d=tube(-34, L, 11), fill=tube_fill), El("path", d=tube(L - 4, L + 12, 14), fill=tube_fill),
           El("path", d=tube(36, 43, 13), fill="#2b2457"), clip_path=fx.clip(doc, beyond, slit)))
for lon, op in ((-52, 0.28), (-20, 0.2), (56, 0.3)):
    pts = meridian(lon, range(0, 81, 8))
    obs.add(El("path", d=shapes.smooth(pts), fill="none", stroke="#2b2457", stroke_opacity=op, stroke_width=1.4))
# rim light on the dome's sun side: a thin crescent, not a uniform outline
obs.add(El("path", d=Path().M(ox - dr, drum_top).A(dr, dr, 0, 0, 1, *on_dome(-22, 67))
           .A(dr * 1.16, dr * 1.16, 0, 0, 0, ox - dr, drum_top).Z(), fill="#ffd2ae", fill_opacity=0.55))
# cornice ties dome and drum together
obs.add(El("rect", x=ox - bw / 2 - 5, y=drum_top - 5, width=bw + 10, height=11, rx=5.5, fill=fx.linear(
    doc, (ox - bw / 2, 0), (ox + bw / 2, 0), [(0, "#f2b9a6"), (0.45, "#776aa0"), (1, "#2f2759")])))
# door + windows: the accent colour lives here and nowhere else.
# The door stands on the drum's curved foot (y = oy + 7 at centre), not at an eyeballed height.
foot = oy + 7
for x, w, h, sill in ((ox - 15, 30, 48, foot), (ox - 60, 13, 22, oy - 20), (ox + 47, 11, 22, oy - 20)):
    arch = Path().M(x, sill).V(sill - h + w / 2).A(w / 2, w / 2, 0, 0, 1, x + w, sill - h + w / 2).V(sill).Z()
    obs.add(El("path", d=arch, fill=fx.linear(doc, (0, sill - h), (0, sill), [(0, "#ffe3a3"), (1, "#f2914a")])))
    cx, cy = x + w / 2, sill - h / 2
    obs.add(El("circle", cx=cx, cy=cy, r=h * 1.15, fill=fx.radial(
        doc, (cx, cy), h * 1.15, [(0, "#ffb866", 0.42), (1, "#ffb866", 0)])))
forest(g := doc.layer("summit-trees"), peak_at, "#161233", 11, 38, 66, 9, 770, 965)
forest(g, peak_at, "#161233", 6, 40, 84, 13, 1215, 1340)

# ---------------------------------------------------------------- lantern path + foreground
path_pts = [(330, 1015), (520, 948), (735, 925), (850, 850), (990, 812), (1046, 722), (ox + 13, foot - 16)]  # overshoot, then clip flat at the door


def catmull(points, n=24):
    out = []
    pts = [points[0]] + points + [points[-1]]
    for p0, p1, p2, p3 in zip(pts, pts[1:], pts[2:], pts[3:]):
        for i in range(n):
            t = i / n
            out.append(tuple(0.5 * (2 * p1[k] + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k])
                                    * t * t + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t ** 3) for k in (0, 1)))
    return out + [points[-1]]


centre = catmull(path_pts)
edges = ([], [])
for i, p in enumerate(centre):
    a, b = centre[max(i - 1, 0)], centre[min(i + 1, len(centre) - 1)]
    tx, ty = b[0] - a[0], b[1] - a[1]
    L = math.hypot(tx, ty) or 1
    half = 3 + 30 * (1 - i / (len(centre) - 1)) ** 1.6  # perspective taper
    half = max(half, 14 * max(0.0, 1 - math.dist(p, (ox, foot)) / 26))  # flare into the doorstep
    for side, sgn in zip(edges, (1, -1)):
        side.append((p[0] - ty / L * half * sgn, p[1] + tx / L * half * sgn))
trail = doc.layer("trail")
below_door = fx.clip(doc, shapes.rect(0, foot - 0.5, W, H))
trail.add(El("path", d=shapes.polygon(edges[0] + edges[1][::-1]), clip_path=below_door, fill=fx.linear(
    doc, (330, 1000), (1095, oy), [(0, "#3a2d5c"), (1, "#8a5a70")])))
for k, i in enumerate(range(8, len(centre) - 10, 17)):
    s = (1 - i / len(centre)) ** 1.1 * 1.25 + 0.3
    x, y = edges[k % 2][i]
    top_y = y - 26 * s
    trail.add(El("circle", cx=x, cy=top_y, r=30 * s, fill=fx.radial(
        doc, (x, top_y), 30 * s, [(0, "#ffc273", 0.55), (1, "#ffc273", 0)])))
    trail.add(El("path", d=f"M{x:.1f} {y:.1f}V{top_y:.1f}", stroke="#120e2b", stroke_width=round(3.2 * s, 2),
                 stroke_linecap="round", fill="none"))
    trail.add(El("circle", cx=x, cy=top_y, r=4.2 * s, fill="#ffe2ab"))

front, front_at = hill([(-20, 868), (190, 940), (430, 1010), (900, 1040), (1180, 985), (1420, 905), (1620, 850)])
g = doc.layer("foreground")
g.add(El("path", d=front, fill="#0d0b22"))
forest(g, front_at, "#0d0b22", 8, 90, 210, 31, -10, 330)
forest(g, front_at, "#0d0b22", 7, 90, 190, 33, 1330, 1610)

# shooting star: points the eye back toward the dome
g = doc.layer("meteor")
tail, head = (1335, 70), (1232, 168)
ux, uy = head[0] - tail[0], head[1] - tail[1]
L = math.hypot(ux, uy)
px, py = -uy / L * 2.2, ux / L * 2.2
g.add(El("path", d=shapes.polygon([tail, (head[0] + px, head[1] + py), (head[0] - px, head[1] - py)]),
         fill=fx.linear(doc, tail, head, [(0, "#fff4dc", 0), (1, "#fff4dc", 0.95)])))
g.add(El("circle", cx=head[0], cy=head[1], r=3, fill="#ffffff"))

# grade: gentle vignette and film grain unify the layers
grade = doc.layer("grade")
grade.add(El("rect", width=W, height=H, fill=fx.radial(
    doc, (W * 0.55, H * 0.52), 1050, [(0.55, "#05041a", 0), (1, "#05041a", 0.42)])))
grade.add(El("rect", width=W, height=H, fill="none", filter=fx.grain(doc, (0, 0, W, H), 0.85, 0.075)))

out = sys.argv[1] if len(sys.argv) > 1 else os.path.splitext(__file__)[0] + ".svg"
doc.save(out)
print(out)
