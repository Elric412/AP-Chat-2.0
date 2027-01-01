"""Dimensional SVG: one camera, one light, one environment; every color derives
from surface normals, so faces cannot disagree about where the light is.

World axes: x right, y UP, z toward the viewer. Light direction and normals used
for shading are in VIEW space (x right, y up, z out of the screen).
Supported: convex extrusions (boxes, rounded boxes, prisms), surfaces of revolution,
spheres. Not supported: concave solids (compose them from convex ones), shadows
cast onto other objects, intersecting solids.
"""
import math

from . import color as col
from . import fx
from .core import El, fmt
from .path import Path, convex_hull, ellipse, polygon

V = (0.0, 0.0, 1.0)  # toward the viewer (orthographic)


def norm(v):
    L = math.sqrt(sum(a * a for a in v)) or 1.0
    return tuple(a / L for a in v)


def dot(a, b):
    return sum(x * y for x, y in zip(a, b))


class Camera:
    """Orthographic camera: yaw about the world up axis, then pitch downward."""

    def __init__(self, yaw=45.0, pitch=35.264, scale=1.0, origin=(0.0, 0.0)):
        self.yaw, self.pitch = math.radians(yaw), math.radians(pitch)
        self.scale, self.origin = scale, origin

    @classmethod
    def isometric(cls, origin, scale=1.0):
        return cls(45, 35.264, scale, origin)

    @classmethod
    def dimetric(cls, origin, scale=1.0):
        """The 2:1 'pixel isometric' used by games and many product illustrations."""
        return cls(45, 30, scale, origin)

    @classmethod
    def studio(cls, origin, scale=1.0, pitch=18):
        """Near-front product shot."""
        return cls(0, pitch, scale, origin)

    def pitched(self, v):
        x, y, z = v
        c, s = math.cos(self.pitch), math.sin(self.pitch)
        return (x, y * c - z * s, y * s + z * c)

    def unpitched(self, v):
        x, y, z = v
        c, s = math.cos(self.pitch), math.sin(self.pitch)
        return (x, y * c + z * s, -y * s + z * c)

    def rotate(self, v):
        x, y, z = v
        c, s = math.cos(self.yaw), math.sin(self.yaw)
        return self.pitched((x * c - z * s, y, x * s + z * c))

    def unrotate(self, v):
        x, y, z = self.unpitched(v)
        c, s = math.cos(self.yaw), math.sin(self.yaw)
        return (x * c + z * s, y, -x * s + z * c)

    def project(self, p):
        x, y, _ = self.rotate(p)
        return (self.origin[0] + x * self.scale, self.origin[1] - y * self.scale)

    def depth(self, p):
        return self.rotate(p)[2]

    def face_matrix(self, origin, u, v):
        """SVG transform that draws flat 2D art (in world units) onto a 3D plane."""
        o = self.project(origin)
        pu = self.project(tuple(a + b for a, b in zip(origin, u)))
        pv = self.project(tuple(a + b for a, b in zip(origin, v)))
        vals = (pu[0] - o[0], pu[1] - o[1], pv[0] - o[0], pv[1] - o[1], o[0], o[1])
        return "matrix(%s)" % " ".join(fmt(n, 5) for n in vals)


class Environment:
    """What glossy surfaces reflect. Directions are in a level frame (y up, z toward
    the viewer). Cards are (azimuth, half_width, elev_min, elev_max, color, strength):
    white cards give highlights, black cards give the dark bands chrome needs."""

    DEFAULT_CARDS = (
        (-66, 15, -60, 75, "#ffffff", 0.97),
        (-128, 22, -90, 60, "#0b0e16", 0.92),
        (22, 12, -90, 40, "#1a2030", 0.75),
        (104, 9, -60, 70, "#eef4ff", 0.85),
        (150, 20, -90, 60, "#0b0e16", 0.85),
        (180, 55, 46, 90, "#f4f7ff", 0.72),
    )

    def __init__(self, zenith="#7a7c84", sky="#eeede9", horizon="#19181c",
                 floor="#b4aca4", cards=DEFAULT_CARDS):
        self.zenith, self.sky, self.horizon, self.floor = zenith, sky, horizon, floor
        self.cards = cards
        self._lin = {c: col.to_linear(col.hex_to_rgb(c))
                     for c in [zenith, sky, horizon, floor] + [k[4] for k in cards]}

    def sample(self, d):
        x, y, z = d
        el = math.degrees(math.asin(max(-1, min(1, y))))
        az = math.degrees(math.atan2(x, z))

        def lerp(a, b, t):
            t = max(0, min(1, t))
            return tuple(a[i] + (b[i] - a[i]) * t for i in range(3))

        L = self._lin
        up = lerp(L[self.sky], L[self.zenith], (max(el, 0) / 80) ** 0.7)
        down = lerp(L[self.horizon], L[self.floor], (max(-el, 0) / 34) ** 0.9)
        c = lerp(down, up, (el + 2.5) / 5)
        for caz, half, e0, e1, hexc, strength in self.cards:
            delta = abs((az - caz + 180) % 360 - 180)
            a = max(0, min(1, (half - delta) / 3.0 + 0.5))
            e = max(0, min(1, (el - e0) / 4 + 0.5)) * max(0, min(1, (e1 - el) / 4 + 0.5))
            if a * e:
                c = lerp(c, L[hexc], a * e * strength)
        return c


METALS = {  # linear-light reflectance at normal incidence
    "chrome": (0.92, 0.93, 0.95), "silver": (0.96, 0.94, 0.90), "gold": (1.0, 0.766, 0.336),
    "copper": (0.95, 0.54, 0.40), "brass": (0.89, 0.71, 0.36), "steel": (0.50, 0.53, 0.58),
}


class Material:
    """kind: matte | clay | plastic | metal.
    base: hex color (matte/clay/plastic) or a METALS name / hex tint (metal)."""

    def __init__(self, base, kind="matte", gloss=None, shininess=None, **shade_kw):
        self.kind = kind
        self.base = base
        self.gloss = {"matte": 0.0, "clay": 0.10, "plastic": 0.55, "metal": 0.5}[kind] if gloss is None else gloss
        self.shininess = {"matte": 1, "clay": 8, "plastic": 48, "metal": 90}[kind] if shininess is None else shininess
        self.shade_kw = shade_kw
        if kind == "metal":
            self.f0 = METALS.get(base) or col.to_linear(col.hex_to_rgb(base))
        if kind == "clay":
            self.shade_kw = {"shadow": 0.70, "light": 1.10, "hue_shift": 18, **shade_kw}

    def diffuse_t(self, n, light):
        wrap = 0.55 if self.kind == "clay" else light.wrap
        return max(0.0, (dot(n, light.direction) + wrap) / (1 + wrap))

    def color(self, n, light, camera=None, env=None, specular=True):
        if self.kind == "metal":
            R = (2 * n[2] * n[0], 2 * n[2] * n[1], 2 * n[2] * n[2] - 1)
            c = env.sample(camera.unpitched(R))
            fres = (1 - max(0, n[2])) ** 5
            f = [self.f0[i] + (1 - self.f0[i]) * fres for i in range(3)]
            return col.rgb_to_hex(col.from_linear([c[i] * f[i] for i in range(3)]))
        out = col.shade(self.base, self.diffuse_t(n, light), **self.shade_kw)
        if specular and self.gloss:
            h = norm(tuple(a + b for a, b in zip(light.direction, V)))
            s = max(0, dot(n, h)) ** self.shininess * self.gloss
            if s > 0.004:
                out = col.mix(out, "#ffffff", min(s, 0.92))
        return out


class Light:
    def __init__(self, direction=(-0.50, 0.75, 0.45), wrap=0.12):
        self.direction = norm(direction)
        self.wrap = wrap


def rounded_outline(x, z, w, d, r, steps=10):
    """Footprint of a (rounded) box as (x, z) points, counter-clockwise seen from above."""
    r = max(0.0, min(r, w / 2 - 1e-6, d / 2 - 1e-6))
    if r <= 0:
        return [(x, z + d), (x + w, z + d), (x + w, z), (x, z)]
    pts = []
    for cx, cz, a0 in ((x + w - r, z + d - r, 90), (x + w - r, z + r, 0),
                       (x + r, z + r, -90), (x + r, z + d - r, -180)):
        for i in range(steps + 1):
            a = math.radians(a0 - 90 * i / steps)
            pts.append((cx + r * math.cos(a), cz + r * math.sin(a)))
    return pts


def _edge_normals(outline):
    n = len(outline)
    area = sum(outline[i][0] * outline[(i + 1) % n][1] - outline[(i + 1) % n][0] * outline[i][1]
               for i in range(n))
    sign = 1 if area > 0 else -1
    out = []
    for i in range(n):
        ax, az = outline[i]
        bx, bz = outline[(i + 1) % n]
        out.append(norm(((bz - az) * sign, 0, -(bx - ax) * sign)))
    return out


def inset_outline(outline, b):
    """Offset a convex outline inward by b."""
    ns = _edge_normals(outline)
    n = len(outline)
    out = []
    for i in range(n):
        n0, n1 = ns[i - 1], ns[i]
        k = 1 + n0[0] * n1[0] + n0[2] * n1[2]
        out.append((outline[i][0] - b * (n0[0] + n1[0]) / k, outline[i][1] - b * (n0[2] + n1[2]) / k))
    return out


class Solid:
    def __init__(self, scene, aabb, ground_points, name):
        self.scene, self.aabb, self.points, self.name = scene, aabb, ground_points, name
        self.parts = []
        self.decals = []

    def on(self, face, *elements):
        """Draw flat art on a box face. face: top | left (+z) | right (+x).
        Coordinates are world units from the face's top-left corner as seen."""
        x0, y0, z0, x1, y1, z1 = self.aabb
        origin, u, v = {
            "top": ((x0, y1, z0), (1, 0, 0), (0, 0, 1)),
            "left": ((x0, y1, z1), (1, 0, 0), (0, -1, 0)),
            "right": ((x1, y1, z1), (0, 0, -1), (0, -1, 0)),
        }[face]
        self.decals.append(El("g", *elements, transform=self.scene.camera.face_matrix(origin, u, v)))
        return self

    def screen_bbox(self):
        pts = [self.scene.camera.project(p) for p in self.points]
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        return min(xs), min(ys), max(xs), max(ys)

    def group(self):
        g = El("g", *self.parts, *self.decals)
        if self.name:
            g.set(id=f"{self.scene.doc.prefix}-{self.name}")
        return g


class Scene:
    def __init__(self, doc, camera, light=None, env=None):
        self.doc, self.camera = doc, camera
        self.light = light or Light()
        self.env = env or Environment()
        self.solids = []

    def _c(self, mat, n, **kw):
        return mat.color(n, self.light, self.camera, self.env, **kw)

    def _grad_x(self, x0, x1, stops):
        stops = fx.simplify_stops(stops)
        if len({c for _, c in stops}) == 1:
            return stops[0][1]
        return fx.linear(self.doc, (x0, 0), (x1, 0), stops)

    # ---- convex extrusion -------------------------------------------------
    def box(self, x, y, z, w, h, d, material, radius=0, bevel=0, name=None, edge=True):
        """Box with min corner (x, y, z). radius rounds the vertical edges,
        bevel rounds/chamfers the top edge (bevel <= radius when radius > 0)."""
        if min(w, h, d) <= 0:
            raise ValueError("box sizes must be positive")
        radius = max(0.0, min(radius, w / 2 - 1e-3, d / 2 - 1e-3))
        bevel = max(0.0, min(bevel, h, (radius or min(w, d) / 2) * 0.95))
        outline = rounded_outline(x, z, w, d, radius)
        rings = None
        if radius and bevel:
            def rings(inset):
                return rounded_outline(x + inset, z + inset, w - 2 * inset, d - 2 * inset, radius - inset)
        return self.extrude(outline, y, y + h, material, bevel=bevel, rings=rings, name=name, edge=edge)

    def extrude(self, outline, y0, y1, material, bevel=0, rings=None, name=None, edge=True):
        cam = self.camera
        n = len(outline)
        ns = _edge_normals(outline)
        # rings[k] = (footprint, height, upward tilt of the surface below that ring)
        steps = []
        if bevel and rings:  # rounded edge: quarter circle, sliced finely enough not to band
            count = int(min(12, max(3, round(bevel * self.camera.scale / 2))))  # ~2px per band
            for k in range(1, count + 1):
                phi, mid = math.radians(90 * k / count), math.radians(90 * (k - 0.5) / count)
                steps.append((rings(bevel * (1 - math.cos(phi))), y1 - bevel + bevel * math.sin(phi), math.tan(mid)))
        elif bevel:  # crisp chamfer
            steps.append((inset_outline(outline, bevel), y1, 1.0))
        inner = steps[-1][0] if steps else outline
        xs, zs = [p[0] for p in outline], [p[1] for p in outline]
        pts3 = [(px, yy, pz) for px, pz in outline for yy in (y0, y1)]
        solid = Solid(self, (min(xs), y0, min(zs), max(xs), y1, max(zs)), pts3, name)

        def vertex_normal(edge_i, vert_i):
            other = (vert_i - 1) % n if vert_i == edge_i else vert_i % n
            a, b = ns[edge_i], ns[other]
            if a[0] * b[0] + a[2] * b[2] > 0.82:
                return norm((a[0] + b[0], 0, a[2] + b[2]))
            return a

        def chain(front):
            """Contiguous run of facing (or averted) edges, ordered left to right.
            Follows outline adjacency: sorting by x scrambles edge-on faces (yaw 0)."""
            flags = [(cam.rotate(ns[i])[2] > 1e-6) == front for i in range(n)]
            start = next((i for i in range(n) if flags[i] and not flags[i - 1]), None)
            if start is None:
                return []
            run = []
            while flags[(start + len(run)) % n] and len(run) < n:
                i = (start + len(run)) % n
                run.append((i, i, (i + 1) % n))

            def sx(v):
                return cam.project((outline[v][0], y0, outline[v][1]))[0]

            if sx(run[-1][2]) < sx(run[0][1]):
                run = [(i, b, a) for i, a, b in reversed(run)]
            return [(sx(a), sx(b), i, a, b) for i, a, b in run]

        def band(edges, out_pts, out_y, in_pts, in_y, tilt):
            """One seamless path across a run of faces, shaded by a gradient along x."""
            upper = [cam.project((in_pts[edges[0][3]][0], in_y, in_pts[edges[0][3]][1]))]
            upper += [cam.project((in_pts[e[4]][0], in_y, in_pts[e[4]][1])) for e in edges]
            lower = [cam.project((out_pts[edges[0][3]][0], out_y, out_pts[edges[0][3]][1]))]
            lower += [cam.project((out_pts[e[4]][0], out_y, out_pts[e[4]][1])) for e in edges]
            gx0 = min(p[0] for p in lower)
            gx1 = max(p[0] for p in lower)
            stops = []
            for xa, xb, i, a, b in edges:
                for x, v in ((xa, a), (xb, b)):
                    nn = vertex_normal(i, v)
                    if tilt:
                        nn = norm((nn[0], tilt, nn[2]))
                    off = 0 if gx1 == gx0 else max(0, min(1, (x - gx0) / (gx1 - gx0)))
                    stop = (round(off, 4), self._c(material, cam.rotate(nn)))
                    if not stops or stops[-1] != stop:
                        stops.append(stop)
            paint = self._grad_x(gx0, gx1, stops)
            seam = dict(stroke=paint, stroke_width=0.6, stroke_linejoin="round") if tilt else {}
            return El("path", d=polygon(upper + lower[::-1]), fill=paint, **seam)

        front, back = chain(True), chain(False)
        solid.parts.append(band(front, outline, y0, outline, y1 - bevel, 0))
        if steps:
            hull = convex_hull([cam.project((p[0], y1 - bevel, p[1])) for p in outline]
                               + [cam.project((p[0], y1, p[1])) for p in inner])
            solid.parts.append(El("path", d=polygon(hull), fill=self._c(material, cam.rotate((0, 1, 0)))))
            prev, py = outline, y1 - bevel
            for ring, ry, tilt in steps:
                if back:
                    solid.parts.append(band(back, prev, py, ring, ry, tilt))
                solid.parts.append(band(front, prev, py, ring, ry, tilt))
                prev, py = ring, ry

        # top face: slight normal sweep so it never reads as a dead flat fill
        top = [cam.project((p[0], y1, p[1])) for p in inner]
        ys = [p[1] for p in top]
        cx = (min(p[0] for p in top) + max(p[0] for p in top)) / 2
        tilt = 0.14 if material.kind == "metal" else 0.07
        stops = []
        for k in range(9):
            s = -1 + k / 4
            vn = cam.pitched((s * tilt, 1, s * tilt))
            stops.append((k / 8, self._c(material, norm(vn), specular=False)))
        stops = fx.simplify_stops(stops, 0.006)
        fill = stops[0][1] if len({c for _, c in stops}) == 1 else fx.linear(
            self.doc, (cx, min(ys)), (cx, max(ys)), stops)
        solid.parts.append(El("path", d=polygon(top), fill=fill))

        if edge and front:
            line = [cam.project((inner[front[0][3]][0], y1, inner[front[0][3]][1]))]
            line += [cam.project((inner[e[4]][0], y1, inner[e[4]][1])) for e in front]
            base = self._c(material, cam.rotate((0, 1, 0)))
            solid.parts.append(El("path", d=polygon(line, close=False), fill="none",
                                  stroke=col.mix(base, "#ffffff", 0.55), stroke_width=1.1,
                                  stroke_linecap="round", stroke_linejoin="round",
                                  stroke_opacity=0.8))
        self.solids.append(solid)
        return solid

    # ---- convex polyhedron ------------------------------------------------
    def polyhedron(self, faces, material, name=None, clarity=0.0, edge=True):
        """Any convex solid from its faces: pitched roofs, wedges, pyramids, gems.
        faces: list of [(x, y, z), ...] loops, any winding; a face may also be
        ([points], Material) to override (a wall-coloured gable). clarity 0 = opaque,
        0.3-0.6 = crystal (back facets show through the front ones)."""
        cam = self.camera
        faces = [f if isinstance(f, tuple) and len(f) == 2 and isinstance(f[1], Material) else (f, material)
                 for f in faces]
        verts = list({tuple(p) for f, _ in faces for p in f})
        mid = tuple(sum(v[i] for v in verts) / len(verts) for i in range(3))
        lo = tuple(min(v[i] for v in verts) for i in range(3))
        hi = tuple(max(v[i] for v in verts) for i in range(3))
        solid = Solid(self, (*lo, *hi), verts, name)
        front, back = [], []
        for face, mat in faces:
            a, b, c = face[0], face[1], face[2]
            u, v = [b[i] - a[i] for i in range(3)], [c[i] - a[i] for i in range(3)]
            n = norm((u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]))
            out = [sum(p[i] for p in face) / len(face) - mid[i] for i in range(3)]
            if dot(n, out) < 0:
                n = tuple(-k for k in n)
            view = cam.rotate(n)
            (front if view[2] > 1e-6 else back).append((view, [cam.project(p) for p in face], mat))

        def facet(mat, pts, shade_view, opacity):
            fill = self._c(mat, shade_view)
            return El("path", d=polygon(pts), fill=fill, stroke=fill, stroke_width=0.6,
                      stroke_linejoin="round", opacity=opacity if opacity < 1 else None)

        if clarity:
            # light leaves a gem off its far facets: mirror them to face the viewer
            solid.parts += [facet(m, p, norm((-v[0], v[1], -v[2])), 1.0) for v, p, m in back]
        for view, pts, mat in front:
            solid.parts.append(facet(mat, pts, view, 1 - clarity))
        if edge:
            for view, pts, _ in front:
                lit = max(0.0, dot(view, self.light.direction))
                solid.parts.append(El("path", d=polygon(pts), fill="none", stroke="#ffffff",
                                      stroke_width=0.9, stroke_linejoin="round",
                                      stroke_opacity=round((0.75 if clarity else 0.3) * lit, 3)))
        self.solids.append(solid)
        return solid

    # ---- surfaces of revolution -------------------------------------------
    def lathe(self, cx, cz, profile, material, name=None, cap=True, samples=49):
        """profile: [(radius, y), ...] from bottom to top. Each step is one band."""
        cam = self.camera
        s, sp = cam.scale, math.sin(cam.pitch)
        rmax = max(r for r, _ in profile)
        y0, y1 = min(y for _, y in profile), max(y for _, y in profile)
        ring = [(math.cos(math.radians(a)), math.sin(math.radians(a))) for a in range(0, 360, 15)]
        pts3 = [(cx + r * c, y, cz + r * sn) for r, y in profile for c, sn in ring]
        solid = Solid(self, (cx - rmax, y0, cz - rmax, cx + rmax, y1, cz + rmax), pts3, name)

        def bands(nr, ny, R):
            stops = []
            for k in range(samples):
                th = -math.pi / 2 + math.pi * k / (samples - 1)
                if nr < 0.05:
                    n = cam.pitched(norm((0.16 * math.sin(th), 1 if ny > 0 else -1, 0)))
                else:
                    n = cam.pitched((nr * math.sin(th), ny, nr * math.cos(th)))
                stops.append((round((math.sin(th) + 1) / 2, 4), self._c(material, norm(n))))
            X = cam.project((cx, 0, cz))[0]
            return self._grad_x(X - R * s, X + R * s, stops)

        for (r0, ya), (r1, yb) in zip(profile, profile[1:]):
            dr, dy = r1 - r0, yb - ya
            L = math.hypot(dr, dy)
            if L < 1e-9 or (r0 <= 0 and r1 <= 0):
                continue
            X, Ya = cam.project((cx, ya, cz))
            Yb = cam.project((cx, yb, cz))[1]
            a, b = max(r0, 1e-3) * s, max(r1, 1e-3) * s
            path = (Path().M(X - b, Yb).A(b, b * sp, 0, 0, 1, X + b, Yb).L(X + a, Ya)
                    .A(a, a * sp, 0, 0, 1, X - a, Ya).Z())
            if a > b:  # tapering upward: the back of the lower ring is part of the silhouette
                path.extend(ellipse(X, Ya, a, a * sp))
            solid.parts.append(El("path", d=path, fill=bands(dy / L, -dr / L, max(r0, r1))))
        r, y = profile[-1]
        if cap and r > 0:
            X, Y = cam.project((cx, y, cz))
            tilt = 0.14 if material.kind == "metal" else 0.08
            stops = [(k / 8, self._c(material, norm(cam.pitched(((-1 + k / 4) * tilt, 1, (-1 + k / 4) * tilt))),
                                     specular=False)) for k in range(9)]
            stops = fx.simplify_stops(stops, 0.006)
            fill = stops[0][1] if len({c for _, c in stops}) == 1 else fx.linear(
                self.doc, (X - r * s, Y - r * s * sp), (X + r * s, Y + r * s * sp), stops)
            solid.parts.append(El("ellipse", cx=X, cy=Y, rx=r * s, ry=r * s * sp, fill=fill))
        self.solids.append(solid)
        return solid

    def cylinder(self, cx, y, cz, r, h, material, bevel=0, name=None):
        b = min(bevel, r * 0.9, h / 2)
        profile = [(r, y)]
        if b:
            profile += [(r - b + b * math.cos(math.radians(a)), y + h - b + b * math.sin(math.radians(a)))
                        for a in range(0, 91, 15)]
        else:
            profile.append((r, y + h))
        return self.lathe(cx, cz, profile, material, name=name)

    def _silhouette(self, cx, cz, profile):
        """Exact outline of a surface of revolution: the points whose normal is
        perpendicular to the view, cos(theta) = -ny * tan(pitch) / nr. Handles rounded
        bases and shoulders, where joining profile edges to the end ellipses notches."""
        cam = self.camera
        s, sp, tp = cam.scale, math.sin(cam.pitch), math.tan(cam.pitch)
        curve = []  # dense (r, y) along a Catmull-Rom through the profile
        pts = [profile[0], *profile, profile[-1]]
        for p0, p1, p2, p3 in zip(pts, pts[1:], pts[2:], pts[3:]):
            for i in range(8):
                t = i / 8
                curve.append(tuple(0.5 * (2 * p1[k] + (p2[k] - p0[k]) * t
                                          + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t * t
                                          + (3 * p1[k] - p0[k] - 3 * p2[k] + p3[k]) * t ** 3) for k in (0, 1)))
        curve.append(tuple(profile[-1]))
        X = cam.project((cx, 0, cz))[0]

        def point(r, y, theta):
            Y = cam.project((cx, y, cz))[1]
            return (X + r * s * math.sin(theta), Y + r * s * sp * math.cos(theta))

        contour = []  # (r, y, theta) for rings that have a turning point
        for i, (r, y) in enumerate(curve):
            (ra, ya), (rb, yb) = curve[max(i - 1, 0)], curve[min(i + 1, len(curve) - 1)]
            L = math.hypot(rb - ra, yb - ya) or 1
            nr, ny = (yb - ya) / L, -(rb - ra) / L
            c = -ny * tp / nr if abs(nr) > 1e-6 else 9.0
            if -1 <= c <= 1:
                contour.append((r, y, math.acos(c)))
        # Only the foot of the object may wrap toward the front (theta near 0). Higher up,
        # near-horizontal rings (lips, ledges) are overhangs inside the outline: clamp them.
        foot, rmax = True, max(r for r, _ in curve)
        for i, (r, y, th) in enumerate(contour):
            foot = foot and (th < math.radians(75) or i == 0) and r > 0.6 * rmax
            if not foot:
                contour[i] = (r, y, max(math.radians(75), min(th, math.radians(115))))
        if not contour:
            return ellipse(X, cam.project((cx, curve[0][1], cz))[1], profile[0][0] * s, profile[0][0] * s * sp)
        right = [point(*c) for c in contour]
        r, y, th = contour[-1]
        top = [point(r, y, th + (2 * math.pi - 2 * th) * i / 32) for i in range(1, 32)]
        left = [point(r_, y_, -th_) for r_, y_, th_ in reversed(contour)]
        r, y, th = contour[0]
        bottom = [point(r, y, -th + 2 * th * i / 24) for i in range(1, 24)]
        return polygon(right + top + left + bottom)

    # ---- glass --------------------------------------------------------------
    def vessel(self, cx, cz, profile, liquid=None, level=None, wall=None, tint="#cfe8ee", name=None):
        """Glass container of revolution, optionally holding liquid up to height `level`.
        profile: [(radius, y)] bottom to top, sampled finely enough to read as curved.
        Glass is mostly invisible: it reads through edges, highlights and what it distorts."""
        cam = self.camera
        s, sp = cam.scale, math.sin(cam.pitch)
        rmax = max(r for r, _ in profile)
        wall = wall if wall is not None else rmax * 0.06
        y0, y1 = profile[0][1], profile[-1][1]
        ring = [(math.cos(math.radians(a)), math.sin(math.radians(a))) for a in range(0, 360, 15)]
        pts3 = [(cx + r * c, y, cz + r * sn) for r, y in profile for c, sn in ring]
        solid = Solid(self, (cx - rmax, y0, cz - rmax, cx + rmax, y1, cz + rmax), pts3, name)
        X = cam.project((cx, 0, cz))[0]

        def outline_of(prof):
            return self._silhouette(cx, cz, prof)

        R = rmax * s
        outer = outline_of(profile)
        Yb, Yt = cam.project((cx, y0, cz))[1], cam.project((cx, y1, cz))[1]
        grad = lambda stops: fx.linear(self.doc, (X - R, 0), (X + R, 0), stops)
        solid.parts.append(El("path", d=outer, fill=tint, fill_opacity=0.12))

        if liquid and level is not None:
            inner = []

            def push(r, y):
                y = max(y, y0 + wall)
                if inner and y - inner[-1][1] < wall * 0.8:
                    inner[-1] = (max(r - wall, 1), inner[-1][1])  # merge: no micro-steps
                else:
                    inner.append((max(r - wall, 1), y))

            for (ra, ya), (rb, yb) in zip(profile, profile[1:]):
                if ya < level:
                    push(ra, ya)
                    if yb >= level:
                        push(ra + (rb - ra) * (level - ya) / (yb - ya), level)
            if len(inner) > 1:
                deep, mid, lit = col.shade(liquid, 0.12), col.shade(liquid, 0.55), col.shade(liquid, 0.98)
                # transmitted light gathers on the side opposite the light source
                body = grad([(0, deep), (0.16, mid), (0.42, col.shade(liquid, 0.4)),
                             (0.76, lit), (0.9, mid), (1, deep)])
                solid.parts.append(El("path", d=outline_of(inner), fill=body, fill_opacity=0.93))
                r_top, ytop = inner[-1][0] * s, cam.project((cx, level, cz))[1]
                solid.parts.append(El("ellipse", cx=X, cy=ytop, rx=r_top, ry=r_top * sp,
                                      fill=fx.linear(self.doc, (X - r_top, 0), (X + r_top, 0),
                                                     [(0, col.shade(liquid, 0.6)), (1, col.shade(liquid, 1.0))]),
                                      stroke=col.mix(liquid, "#ffffff", 0.55), stroke_width=1.2))

        # front surface: Fresnel makes edges reflective and the middle clear
        solid.parts.append(El("path", d=outer, fill=grad([
            (0, "#1c2b38", 0.62), (0.045, "#1c2b38", 0.16), (0.09, "#ffffff", 0.34), (0.16, "#ffffff", 0.04),
            (0.5, "#ffffff", 0.0), (0.84, "#ffffff", 0.03), (0.915, "#ffffff", 0.3), (0.955, "#1c2b38", 0.14),
            (1, "#1c2b38", 0.6)])))
        clip = fx.clip(self.doc, outer)
        strip = [(0.19, 0.075, 0.55), (0.30, 0.018, 0.4), (0.80, 0.03, 0.3)]
        glints = []
        for at, width, op in strip:
            gx = X - R + 2 * R * at
            top_y, h = Yt + (Yb - Yt) * 0.06, (Yb - Yt) * 0.86
            glints.append(El("rect", x=gx, y=top_y, width=2 * R * width, height=h, rx=R * width,
                             fill=fx.linear(self.doc, (0, top_y), (0, top_y + h),
                                            [(0, "#ffffff", 0), (0.18, "#ffffff", op),
                                             (0.75, "#ffffff", op * 0.55), (1, "#ffffff", 0)])))
        solid.parts.append(El("g", *glints, clip_path=clip))
        rt = profile[-1][0] * s
        solid.parts.append(El("ellipse", cx=X, cy=Yt, rx=rt, ry=rt * sp, fill="none",
                              stroke="#ffffff", stroke_width=max(1.6, wall * s * 0.55), stroke_opacity=0.85))
        solid.parts.append(El("ellipse", cx=X, cy=Yt, rx=rt - wall * s * 0.5, ry=max(0.5, (rt - wall * s * 0.5) * sp),
                              fill="none", stroke="#33505f", stroke_width=0.8, stroke_opacity=0.5))
        solid.parts.append(El("path", d=outer, fill="none", stroke="#2b4250", stroke_width=1, stroke_opacity=0.4))
        self.solids.append(solid)
        return solid

    # ---- sphere -------------------------------------------------------------
    def sphere(self, cx, cy, cz, r, material, name=None):
        cam, L = self.camera, self.light.direction
        X, Y = cam.project((cx, cy, cz))
        R = r * cam.scale
        pts3 = [(cx, cy - r, cz), (cx, cy + r, cz)]
        for lat in range(-60, 61, 30):
            c, h = math.cos(math.radians(lat)) * r, math.sin(math.radians(lat)) * r
            pts3 += [(cx + c * math.cos(math.radians(a)), cy + h, cz + c * math.sin(math.radians(a)))
                     for a in range(0, 360, 15)]
        solid = Solid(self, (cx - r, cy - r, cz - r, cx + r, cy + r, cz + r), pts3, name)
        circ = dict(cx=X, cy=Y, r=R)
        if material.kind == "metal":
            solid.parts += self._mirror_ball(X, Y, R, material)
        else:
            h = (X + R * L[0] * 0.62, Y - R * L[1] * 0.62)
            away = math.hypot(X - h[0], Y - h[1])
            u = ((X - h[0]) / away, (Y - h[1]) / away) if away else (0.0, 1.0)
            reach = R + away
            stops = []
            for k in range(17):
                o = k / 16
                dx, dy = (h[0] + u[0] * o * reach - X) / R, (h[1] + u[1] * o * reach - Y) / R
                m = math.hypot(dx, dy)
                if m > 0.999:
                    dx, dy, m = dx / m * 0.999, dy / m * 0.999, 0.999
                c = material.color((dx, -dy, math.sqrt(1 - m * m)), self.light, specular=False)
                if o > 0.84:  # reflected light lifts the far rim
                    c = col.mix(c, col.shade(material.base, 0.62), (o - 0.84) / 0.16 * 0.75)
                stops.append((o, c))
            solid.parts.append(El("circle", fill=fx.radial(self.doc, h, reach, fx.simplify_stops(stops, 0.006)), **circ))
            if material.gloss:
                H = norm(tuple(a + b for a, b in zip(L, V)))
                sx, sy = X + R * H[0] * 0.92, Y - R * H[1] * 0.92
                size = R * min(0.5, 2.2 / math.sqrt(material.shininess))
                g = fx.radial(self.doc, (sx, sy), size,
                              [(0, "#ffffff", min(1, material.gloss * 1.5)),
                               (0.45, "#ffffff", material.gloss * 0.6), (1, "#ffffff", 0)])
                solid.parts.append(El("circle", cx=sx, cy=sy, r=size, fill=g))
        self.solids.append(solid)
        return solid

    def _mirror_ball(self, X, Y, R, material):
        """Exact environment features: a direction d is seen where the normal is
        normalize(d + V), so reflection boundaries are just mapped polygons."""
        cam, env = self.camera, self.env
        f = material.f0

        def tint(hexc, k=1.0):
            lin = col.to_linear(col.hex_to_rgb(hexc))
            return col.rgb_to_hex(col.from_linear([min(1, lin[i] * f[i] * k) for i in range(3)]))

        def screen(az, el):
            a, e = math.radians(az), math.radians(el)
            d = cam.pitched((math.cos(e) * math.sin(a), math.sin(e), math.cos(e) * math.cos(a)))
            n = norm((d[0], d[1], d[2] + 1))
            return (X + R * n[0], Y - R * n[1])

        disc = dict(cx=X, cy=Y, r=R)
        clip = fx.clip(self.doc, Path().M(X - R, Y).A(R, R, 0, 0, 1, X + R, Y).A(R, R, 0, 0, 1, X - R, Y).Z())
        parts = [El("circle", fill=fx.linear(self.doc, (X, Y), (X, Y + R),
                    [(0, tint(env.horizon)), (0.35, tint(col.mix(env.horizon, env.floor, 0.6))),
                     (1, tint(env.floor))]), **disc)]
        horizon = [screen(az, 0) for az in range(-180, 180, 5)]
        top = min(p[1] for p in horizon)
        low = max(p[1] for p in horizon)
        parts.append(El("path", d=polygon(horizon), fill=fx.linear(
            self.doc, (X, top), (X, low),
            [(0, tint(env.zenith)), (0.55, tint(col.mix(env.zenith, env.sky, 0.55))), (1, tint(env.sky))])))
        inner = []
        inner.append(El("path", d=polygon(horizon), fill="none", stroke=tint(env.horizon),
                        stroke_width=R * 0.05, stroke_linejoin="round",
                        filter=fx.blur(self.doc, R * 0.012, (X - R, Y - R, 2 * R, 2 * R))))
        for caz, half, e0, e1, hexc, strength in env.cards:
            if abs(caz) > 135 and e0 < 0:
                continue  # behind the ball: only a sliver at the rim
            e0c, e1c = max(e0, -55), min(e1, 62 if abs(caz) <= 135 else 86)
            pts = [screen(caz - half + 2 * half * i / 8, e0c) for i in range(9)]
            pts += [screen(caz + half, e0c + (e1c - e0c) * i / 12) for i in range(13)]
            pts += [screen(caz + half - 2 * half * i / 8, e1c) for i in range(9)]
            pts += [screen(caz - half, e1c - (e1c - e0c) * i / 12) for i in range(13)]
            inner.append(El("path", d=polygon(pts), fill=tint(hexc), fill_opacity=strength * 0.92,
                            filter=fx.blur(self.doc, R * 0.014, (X - R, Y - R, 2 * R, 2 * R))))
        parts.append(El("g", *inner, clip_path=clip))
        parts.append(El("circle", fill=fx.radial(self.doc, (X, Y), R,
                     [(0.72, "#05070c", 0), (0.93, "#05070c", 0.28), (1, "#05070c", 0.55)]), **disc))
        H = norm(tuple(a + b for a, b in zip(self.light.direction, V)))
        sx, sy = X + R * H[0], Y - R * H[1]
        parts.append(El("circle", cx=sx, cy=sy, r=R * 0.16, fill=fx.radial(
            self.doc, (sx, sy), R * 0.16, [(0, "#ffffff", 1), (0.3, "#ffffff", 0.85), (1, "#ffffff", 0)])))
        return parts

    # ---- assembly -----------------------------------------------------------
    def _ordered(self):
        """Painter's algorithm: topological sort of boxes whose screen areas overlap."""
        S = self.solids
        boxes = [s.screen_bbox() for s in S]
        after = [set() for _ in S]  # after[i] = solids that must be drawn before i
        eps = 1e-6
        for i, a in enumerate(S):
            for j, b in enumerate(S):
                if i >= j:
                    continue
                p, q = boxes[i], boxes[j]
                if p[2] <= q[0] or q[2] <= p[0] or p[3] <= q[1] or q[3] <= p[1]:
                    continue
                A, B = a.aabb, b.aabb
                first = None
                yaw_x = math.sin(self.camera.yaw)
                if abs(yaw_x) < 1e-6:
                    axes = [(2, 1), (1, 1)]
                else:
                    axes = [(0, 1 if yaw_x > 0 else -1), (2, 1), (1, 1)]
                for ax, sign in axes:
                    if A[ax + 3] <= B[ax] + eps:
                        first = i if sign > 0 else j
                        break
                    if B[ax + 3] <= A[ax] + eps:
                        first = j if sign > 0 else i
                        break
                if first is None:
                    ca = [(A[k] + A[k + 3]) / 2 for k in range(3)]
                    cb = [(B[k] + B[k + 3]) / 2 for k in range(3)]
                    first = i if self.camera.depth(ca) <= self.camera.depth(cb) else j
                after[j if first == i else i].add(first)
        done, order = set(), []

        def visit(k, stack):
            if k in done or k in stack:
                return
            stack.add(k)
            for d in sorted(after[k]):
                visit(d, stack)
            stack.discard(k)
            done.add(k)
            order.append(S[k])

        for k in range(len(S)):
            visit(k, set())
        return order

    def shadows(self, ground=0.0, color="#1a1c33", opacity=0.30, softness=10, contact=0.38, only=None):
        """Cast shadows (projected along the light) plus contact shading on y=ground.
        Call before render(); returns a group added beneath the solids."""
        cam = self.camera
        lw = cam.unrotate(self.light.direction)
        cast, near, allpts = [], [], []
        for s in self.solids if only is None else only:
            if s.aabb[1] < ground - 1e-6 or lw[1] <= 0.05:
                continue
            proj = []
            for p in s.points:
                t = (p[1] - ground) / lw[1]
                proj.append(cam.project((p[0] - lw[0] * t, ground, p[2] - lw[2] * t)))
            hull = convex_hull(proj)
            allpts += hull
            cast.append(El("path", d=polygon(hull)))
            if s.aabb[1] <= ground + 1e-6:
                low = [p for p in s.points if p[1] <= ground + 1e-6]
                if len(low) > 2:
                    base = convex_hull([cam.project(p) for p in low])
                    near.append(El("path", d=polygon(base)))
                elif low:  # a sphere: tight pool under the touch point
                    X, Y = cam.project(low[0])
                    rr = (s.aabb[3] - s.aabb[0]) * 0.22 * cam.scale
                    near.append(El("ellipse", cx=X, cy=Y, rx=rr, ry=rr * math.sin(cam.pitch)))
        g = El("g", id=f"{self.doc.prefix}-shadows-{len(self.doc.body)}")
        if not allpts:
            return g
        xs, ys = [p[0] for p in allpts], [p[1] for p in allpts]
        bbox = (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))
        g.add(El("g", *cast, fill=color, opacity=opacity, filter=fx.blur(self.doc, softness, bbox)))
        if near and contact:
            g.add(El("g", *near, fill=color, opacity=contact,
                     filter=fx.blur(self.doc, max(1.5, softness * 0.3), bbox)))
        self.doc.add(g)
        return g

    def render(self, layer="solids"):
        g = self.doc.layer(layer)
        for s in self._ordered():
            g.add(s.group())
        self.solids = []
        return g
