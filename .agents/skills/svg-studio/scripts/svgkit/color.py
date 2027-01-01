"""Color in the spaces designers need: OKLCH for ramps, linear RGB for light."""
import math


def hex_to_rgb(h):
    text, h = h, h.lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    if len(h) not in (6, 8) or any(c not in "0123456789abcdefABCDEF" for c in h):
        raise ValueError(f"expected a hex color like #3a7bd5, got {text!r}")
    return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))


def rgb_to_hex(rgb):
    return "#%02x%02x%02x" % tuple(round(max(0, min(1, c)) * 255) for c in rgb)


def to_linear(rgb):
    return tuple(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb)


def from_linear(lin):
    return tuple(12.92 * c if c <= 0.0031308 else 1.055 * max(c, 0) ** (1 / 2.4) - 0.055 for c in lin)


def _oklab(lin):
    r, g, b = lin
    l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b) ** (1 / 3)
    m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b) ** (1 / 3)
    s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b) ** (1 / 3)
    return (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)


def _lin_from_oklab(lab):
    L, a, b = lab
    l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
    return (4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)


def to_oklch(hex_color):
    L, a, b = _oklab(to_linear(hex_to_rgb(hex_color)))
    return L, math.hypot(a, b), math.degrees(math.atan2(b, a)) % 360


def oklch(L, C, h):
    """OKLCH to hex. Out-of-gamut colors lose chroma, never hue or lightness."""
    L = max(0, min(1, L))
    lo, hi = 0.0, max(C, 0.0)

    def lin(c):
        return _lin_from_oklab((L, c * math.cos(math.radians(h)), c * math.sin(math.radians(h))))

    def ok(c):
        return all(-1e-4 <= v <= 1 + 1e-4 for v in lin(c))

    if not ok(hi):
        for _ in range(20):
            mid = (lo + hi) / 2
            lo, hi = (mid, hi) if ok(mid) else (lo, mid)
        hi = lo
    return rgb_to_hex(from_linear(lin(hi)))


def mix(a, b, t):
    """Perceptual (OKLab) mix; avoids the grey dead zone of sRGB interpolation."""
    la, lb = _oklab(to_linear(hex_to_rgb(a))), _oklab(to_linear(hex_to_rgb(b)))
    lab = [la[i] + (lb[i] - la[i]) * t for i in range(3)]
    return rgb_to_hex(from_linear(_lin_from_oklab(lab)))


def _toward_hue(h, target, amount):
    delta = (target - h + 180) % 360 - 180
    return (h + max(-amount, min(amount, delta))) % 360


def shade(base, t, shadow=0.56, light=1.14, shadow_hue=275, light_hue=85, hue_shift=14):
    """Art-directed shading. t: 0 = full shadow, 1 = full light. Shadows drift cool,
    highlights drift warm; multiplying by black instead makes muddy color."""
    L, C, h = to_oklch(base)
    t = max(0.0, min(1.0, t))
    newL = L * (shadow + (light - shadow) * t)
    newL = min(newL, 0.985)
    if C > 0.01:
        k = (0.5 - t) * 2
        h = _toward_hue(h, shadow_hue if k > 0 else light_hue, hue_shift * abs(k))
    C = C * (1.0 + 0.10 * max(0, 0.5 - t) - 0.22 * max(0, t - 0.7))
    return oklch(newL, C, h)


def ramp(base, steps=5, **kw):
    """Dark-to-light ramp of one material."""
    return [shade(base, i / (steps - 1), **kw) for i in range(steps)]


def contrast(a, b):
    """WCAG contrast ratio."""
    def lum(c):
        r, g, bl = to_linear(hex_to_rgb(c))
        return 0.2126 * r + 0.7152 * g + 0.0722 * bl
    la, lb = sorted((lum(a), lum(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)
