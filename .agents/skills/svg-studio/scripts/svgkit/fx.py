"""Paint servers, filters, clips. All use userSpaceOnUse so nothing depends on a
shape's bounding box (bbox units silently fail on straight lines and clip glows)."""
from .color import hex_to_rgb
from .core import El


def _stops(stops):
    out = []
    for s in stops:
        off, col = s[0], s[1]
        op = s[2] if len(s) > 2 else None
        out.append(El("stop", offset=float(off), stop_color=col, stop_opacity=op))
    return out


def linear(doc, p1, p2, stops):
    g = El("linearGradient", *_stops(stops), gradientUnits="userSpaceOnUse",
           x1=p1[0], y1=p1[1], x2=p2[0], y2=p2[1])
    return doc.define(g, "lg")


def radial(doc, center, r, stops, focal=None, squash=None):
    """squash < 1 flattens the circle vertically about the center (elliptical pool of light)."""
    g = El("radialGradient", *_stops(stops), gradientUnits="userSpaceOnUse",
           cx=center[0], cy=center[1], r=r)
    if focal:
        g.set(fx=focal[0], fy=focal[1])
    if squash:
        cx, cy = center
        g.set(gradientTransform=f"translate({cx:g} {cy:g}) scale(1 {squash:g}) translate({-cx:g} {-cy:g})")
    return doc.define(g, "rg")


def simplify_stops(stops, tol=0.012):
    """Drop stops that a straight interpolation already reproduces (RDP on color)."""
    if len(stops) <= 2:
        return stops
    rgb = [hex_to_rgb(c) for _, c in stops]
    keep = {0, len(stops) - 1}

    def rec(i, j):
        a, b = stops[i][0], stops[j][0]
        worst, at = 0, None
        for k in range(i + 1, j):
            u = 0 if b == a else (stops[k][0] - a) / (b - a)
            err = max(abs(rgb[i][c] + (rgb[j][c] - rgb[i][c]) * u - rgb[k][c]) for c in range(3))
            if err > worst:
                worst, at = err, k
        if at is not None and worst > tol:
            keep.add(at)
            rec(i, at)
            rec(at, j)

    rec(0, len(stops) - 1)
    return [stops[i] for i in sorted(keep)]


def _region(bbox, pad):
    x, y, w, h = bbox
    return dict(filterUnits="userSpaceOnUse", x=x - pad, y=y - pad,
                width=w + 2 * pad, height=h + 2 * pad,
                color_interpolation_filters="sRGB")


def blur(doc, std, bbox):
    """Gaussian blur whose region is computed from the geometry, so it never clips.
    bbox = (x, y, w, h) of what is being blurred."""
    f = El("filter", El("feGaussianBlur", stdDeviation=std), **_region(bbox, std * 3 + 1))
    return doc.define(f, "blur")


def drop_shadow(doc, bbox, dx=0, dy=8, std=10, color="#0b1020", opacity=0.3):
    f = El("filter",
           El("feDropShadow", dx=dx, dy=dy, stdDeviation=std, flood_color=color, flood_opacity=opacity),
           **_region(bbox, std * 3 + max(abs(dx), abs(dy)) + 1))
    return doc.define(f, "ds")


def grain(doc, bbox, freq=0.8, amount=0.12, seed=7):
    """Monochrome film grain over bbox, without mix-blend-mode.
    Apply to <rect fill="none"> (add clip-path to confine it to a shape). The fill
    must be none: a renderer without feTurbulence then draws nothing, instead of
    painting the helper shape solid over your artwork."""
    f = El("filter",
           El("feTurbulence", type="fractalNoise", baseFrequency=freq, numOctaves=2,
              seed=seed, stitchTiles="stitch", result="n"),
           El("feColorMatrix", in_="n", type="matrix",
              values=f"0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  {amount*4:g} 0 0 0 {-amount*2:g}"),
           **_region(bbox, 0))
    return doc.define(f, "grain")


def clip(doc, *paths):
    c = El("clipPath", *[El("path", d=p) for p in paths], clipPathUnits="userSpaceOnUse")
    return doc.define(c, "clip")


def mask(doc, bbox, *elements):
    x, y, w, h = bbox
    m = El("mask", *elements, maskUnits="userSpaceOnUse", x=x, y=y, width=w, height=h)
    return doc.define(m, "mask")
