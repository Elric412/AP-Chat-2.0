"""Path construction with exact tangency. Angles are degrees, screen coords (y down),
0 deg = +x, positive = clockwise on screen."""
import math
import random

from .core import fmt

KAPPA = 0.5522847498307936  # cubic control distance for a quarter circle


def polar(cx, cy, r, deg):
    a = math.radians(deg)
    return (cx + r * math.cos(a), cy + r * math.sin(a))


class Path:
    def __init__(self):
        self.cmds = []

    def _add(self, c, *nums):
        self.cmds.append((c, nums))
        return self

    def M(self, x, y): return self._add("M", x, y)
    def L(self, x, y): return self._add("L", x, y)
    def H(self, x): return self._add("H", x)
    def V(self, y): return self._add("V", y)
    def C(self, x1, y1, x2, y2, x, y): return self._add("C", x1, y1, x2, y2, x, y)
    def S(self, x2, y2, x, y): return self._add("S", x2, y2, x, y)
    def Q(self, x1, y1, x, y): return self._add("Q", x1, y1, x, y)
    def T(self, x, y): return self._add("T", x, y)
    def A(self, rx, ry, rot, large, sweep, x, y):
        return self._add("A", rx, ry, rot, int(large), int(sweep), x, y)
    def Z(self): return self._add("Z")

    def extend(self, other):
        self.cmds.extend(other.cmds)
        return self

    def d(self, p=2):
        out = []
        for c, nums in self.cmds:
            out.append(c + " ".join(fmt(n, p) for n in nums))
        return "".join(out)

    __str__ = d


def polygon(points, close=True):
    path = Path().M(*points[0])
    for pt in points[1:]:
        path.L(*pt)
    return path.Z() if close else path


def rounded_polygon(points, radius):
    """Polygon with true circular-arc fillets (tangent to both edges).
    radius: one number or one per vertex. Radii shrink if an edge is too short."""
    radii = list(radius) if isinstance(radius, (list, tuple)) else [radius] * len(points)
    keep = [i for i in range(len(points)) if math.dist(points[i], points[i - 1]) > 1e-9]
    points, radii = [points[i] for i in keep], [radii[i] for i in keep]
    n = len(points)
    if n < 3:
        raise ValueError("rounded_polygon needs at least 3 distinct points")
    corners = []
    for i in range(n):
        p0, p1, p2 = points[i - 1], points[i], points[(i + 1) % n]
        ax, ay = p0[0] - p1[0], p0[1] - p1[1]
        bx, by = p2[0] - p1[0], p2[1] - p1[1]
        la, lb = math.hypot(ax, ay), math.hypot(bx, by)
        ax, ay, bx, by = ax / la, ay / la, bx / lb, by / lb
        theta = math.acos(max(-1, min(1, ax * bx + ay * by)))
        r = radii[i]
        if r <= 0 or theta < 1e-3 or math.pi - theta < 1e-3:
            corners.append((p1, p1, 0, 0))
            continue
        t = r / math.tan(theta / 2)
        limit = min(la, lb) / 2
        if t > limit:
            t, r = limit, limit * math.tan(theta / 2)
        start = (p1[0] + ax * t, p1[1] + ay * t)
        end = (p1[0] + bx * t, p1[1] + by * t)
        sweep = 1 if (-ax) * by - (-ay) * bx > 0 else 0
        corners.append((start, end, r, sweep))
    path = Path().M(*corners[0][1])
    for i in list(range(1, n)) + [0]:
        start, end, r, sweep = corners[i]
        path.L(*start)
        if r:
            path.A(r, r, 0, 0, sweep, *end)
    return path.Z()


def rect(x, y, w, h, r=0):
    pts = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
    return rounded_polygon(pts, r) if r else polygon(pts)


def circle(cx, cy, r):
    return ellipse(cx, cy, r, r)


def ellipse(cx, cy, rx, ry):
    return (Path().M(cx - rx, cy).A(rx, ry, 0, 0, 1, cx + rx, cy)
            .A(rx, ry, 0, 0, 1, cx - rx, cy).Z())


def arc(cx, cy, r, a0, a1):
    """Open arc from angle a0 to a1 (clockwise if a1 > a0)."""
    if abs(a1 - a0) >= 360:
        return circle(cx, cy, r)
    s, e = polar(cx, cy, r, a0), polar(cx, cy, r, a1)
    return Path().M(*s).A(r, r, 0, abs(a1 - a0) > 180, a1 > a0, *e)


def ring_sector(cx, cy, r_in, r_out, a0, a1):
    s0, s1 = polar(cx, cy, r_out, a0), polar(cx, cy, r_out, a1)
    e0, e1 = polar(cx, cy, r_in, a1), polar(cx, cy, r_in, a0)
    large = abs(a1 - a0) > 180
    return (Path().M(*s0).A(r_out, r_out, 0, large, 1, *s1).L(*e0)
            .A(r_in, r_in, 0, large, 0, *e1).Z())


def regular_polygon(cx, cy, r, n, rot=-90):
    return [polar(cx, cy, r, rot + i * 360 / n) for i in range(n)]


def star_points(cx, cy, r_out, r_in, n, rot=-90):
    return [polar(cx, cy, r_out if i % 2 == 0 else r_in, rot + i * 180 / n)
            for i in range(2 * n)]


def superellipse(cx, cy, w, h, n=4.0, segments=8):
    """Squircle |x/a|^n + |y/b|^n = 1 as cubics with analytic tangents.
    n=2 ellipse, n=4 squircle, n=5 app-icon-like. Curvature is continuous."""
    a, b = w / 2, h / 2
    e = 2 / n

    def point(t):
        c, s = math.cos(t), math.sin(t)
        return (a * math.copysign(abs(c) ** e, c), b * math.copysign(abs(s) ** e, s))

    # sample one quadrant densely near the corner, then mirror
    quad = []
    for i in range(segments + 1):
        phi = (i / segments) * math.pi / 2
        # equal polar angle spacing on the curve gives well-behaved segments
        c, s = math.cos(phi), math.sin(phi)
        k = (abs(c / a) ** n + abs(s / b) ** n) ** (-1 / n)
        quad.append((k * c, k * s))
    pts = (quad[:-1]
           + [(-x, y) for x, y in reversed(quad)][:-1]
           + [(-x, -y) for x, y in quad][:-1]
           + [(x, -y) for x, y in reversed(quad)][:-1])
    m = len(pts)

    def tangent(p):
        x, y = p
        gx = math.copysign(abs(x / a) ** (n - 1) / a, x)
        gy = math.copysign(abs(y / b) ** (n - 1) / b, y)
        L = math.hypot(gx, gy) or 1
        return (-gy / L, gx / L)

    path = Path().M(cx + pts[0][0], cy + pts[0][1])
    for i in range(m):
        p0, p1 = pts[i], pts[(i + 1) % m]
        t0, t1 = tangent(p0), tangent(p1)
        # handle length that makes the cubic pass through the true curve midpoint
        dot = max(-1, min(1, t0[0] * t1[0] + t0[1] * t1[1]))
        ang = math.acos(dot)
        chord = math.dist(p0, p1)
        h_len = chord / 3 if ang < 1e-4 else (4 / 3) * math.tan(ang / 4) * chord / (2 * math.sin(ang / 2))
        path.C(cx + p0[0] + t0[0] * h_len, cy + p0[1] + t0[1] * h_len,
               cx + p1[0] - t1[0] * h_len, cy + p1[1] - t1[1] * h_len,
               cx + p1[0], cy + p1[1])
    return path.Z()


def smooth(points, closed=False, alpha=0.5):
    """Centripetal Catmull-Rom through the points, emitted as cubics. G1 continuous,
    no cusps or self-loops. Use for organic contours: place few, meaningful points."""
    n = len(points)
    if n < 3:
        return polygon(points, close=False)

    def pt(i):
        if closed:
            return points[i % n]
        if i < 0:
            return (2 * points[0][0] - points[1][0], 2 * points[0][1] - points[1][1])
        if i >= n:
            return (2 * points[-1][0] - points[-2][0], 2 * points[-1][1] - points[-2][1])
        return points[i]

    path = Path().M(*points[0])
    for i in range(n if closed else n - 1):
        p0, p1, p2, p3 = pt(i - 1), pt(i), pt(i + 1), pt(i + 2)
        d1 = math.dist(p0, p1) ** alpha or 1e-6
        d2 = math.dist(p1, p2) ** alpha or 1e-6
        d3 = math.dist(p2, p3) ** alpha or 1e-6
        c1 = [(d1 * d1 * p2[k] - d2 * d2 * p0[k] + (2 * d1 * d1 + 3 * d1 * d2 + d2 * d2) * p1[k])
              / (3 * d1 * (d1 + d2)) for k in (0, 1)]
        c2 = [(d3 * d3 * p1[k] - d2 * d2 * p3[k] + (2 * d3 * d3 + 3 * d3 * d2 + d2 * d2) * p2[k])
              / (3 * d3 * (d3 + d2)) for k in (0, 1)]
        path.C(c1[0], c1[1], c2[0], c2[1], *p2)
    return path.Z() if closed else path


def blob_points(cx, cy, r, count=8, wobble=0.14, seed=1):
    """Organic but controlled outline; feed to smooth(closed=True)."""
    rng = random.Random(seed)
    return [polar(cx, cy, r * (1 + rng.uniform(-wobble, wobble)), i * 360 / count)
            for i in range(count)]


def two_link(root, target, upper, lower, bend=1):
    """Middle joint of a two-segment limb or linkage (knee, elbow, crank rod) so the
    end lands exactly on target. bend=+1 or -1 picks which way the joint points.
    Out-of-reach targets give a straight limb."""
    d = max(abs(upper - lower) + 1e-6, min(math.dist(root, target), upper + lower - 1e-6))
    base = math.atan2(target[1] - root[1], target[0] - root[0])
    off = math.acos(max(-1.0, min(1.0, (upper * upper + d * d - lower * lower) / (2 * upper * d))))
    t = base - bend * off
    return (root[0] + upper * math.cos(t), root[1] + upper * math.sin(t))


def belt_points(c1, r1, c2, r2):
    """Where a belt/chain/rope leaves two pulleys (outer tangents). Returns
    ((a1, a2), (b1, b2)): two straight runs, a on circle 1, the second on circle 2."""
    d = math.dist(c1, c2)
    if d <= abs(r1 - r2):
        raise ValueError("belt_points: one pulley lies inside the other, no outer tangent exists")
    base = math.atan2(c2[1] - c1[1], c2[0] - c1[0])
    off = math.acos(max(-1.0, min(1.0, (r1 - r2) / d)))
    return tuple(tuple((c[0] + r * math.cos(base + side * off), c[1] + r * math.sin(base + side * off))
                       for c, r in ((c1, r1), (c2, r2))) for side in (1, -1))


def convex_hull(points):
    pts = sorted(set((round(x, 4), round(y, 4)) for x, y in points))
    if len(pts) < 3:
        return pts

    def half(seq):
        out = []
        for p in seq:
            while len(out) > 1 and ((out[-1][0] - out[-2][0]) * (p[1] - out[-2][1])
                                    - (out[-1][1] - out[-2][1]) * (p[0] - out[-2][0])) <= 0:
                out.pop()
            out.append(p)
        return out[:-1]

    return half(pts) + half(reversed(pts))
