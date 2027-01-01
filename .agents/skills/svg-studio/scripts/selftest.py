#!/usr/bin/env python3
"""Verify the toolkit on this machine:  python3 scripts/selftest.py
Renderer and font tests are skipped (not failed) where those are unavailable."""
import math
import os
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import lint  # noqa: E402
import probe  # noqa: E402
import render  # noqa: E402
from svgkit import Doc, El, Path, color, fmt, fx, shapes, space, text  # noqa: E402

HEAD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title>'


def doc(body):
    return HEAD + body + "</svg>"


def codes(svg, profile="art", levels="EW"):
    return {f["code"] for f in lint.lint(svg, profile) if f["severity"] in levels}


GRAD = '<defs><linearGradient id="g1x"><stop offset="0"/><stop offset="1"/></linearGradient></defs>'
BLUR = '<defs><filter id="fb"><feGaussianBlur stdDeviation="9"/></filter></defs>'

# (expected code, profile, document) - one planted defect each
DEFECTS = [
    ("xml", "art", HEAD + '<rect width="4" height="4">'),
    ("xml", "art", doc('<text>A & B</text>')),
    ("xmlns", "art", '<svg viewBox="0 0 10 10"><rect width="4" height="4"/></svg>'),
    ("no-viewbox", "art", '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>'),
    ("duplicate-id", "art", doc('<rect id="a1" width="4" height="4"/><rect id="a1" width="4" height="4"/>')),
    ("broken-ref", "art", doc('<rect width="4" height="4" fill="url(#nope)"/>')),
    ("broken-ref", "art", doc('<use href="#nope"/>')),
    ("wrong-ref", "art", doc(GRAD + '<rect width="4" height="4" filter="url(#g1x)"/>')),
    ("bad-value", "art", doc('<circle cx="NaN" cy="4" r="4"/>')),
    ("negative-size", "art", doc('<rect width="-4" height="4"/>')),
    ("path-data", "art", doc('<path d="M0 0 L 10"/>')),
    ("path-data", "art", doc('<path d="M0 0 A5 5 0 2 0 10 10"/>')),
    ("invisible-paint", "art", doc(GRAD + '<path d="M10 50H90" stroke="url(#g1x)" stroke-width="3"/>')),
    ("invisible-filter", "art", doc(BLUR + '<path d="M10 50H90" stroke="#000" filter="url(#fb)"/>')),
    ("invisible-filter", "art", doc('<defs><filter id="f9" filterUnits="userSpaceOnUse" x="0" y="0" width="20" height="20">'
                                    '<feGaussianBlur stdDeviation="1"/></filter></defs>'
                                    '<rect x="60" y="60" width="20" height="20" filter="url(#f9)"/>')),
    ("filter-clipped", "art", doc(BLUR + '<rect x="40" y="40" width="20" height="20" filter="url(#fb)"/>')),
    ("unsafe-overlay", "art", doc('<defs><filter id="n"><feTurbulence baseFrequency=".8"/></filter></defs>'
                                  '<rect width="100" height="100" filter="url(#n)"/>')),
    ("kink", "art", doc('<path d="M10 50C20 20 40 20 50 40C60 70 75 70 90 50" fill="none" stroke="#000"/>')),
    ("almost-axis", "art", doc('<path d="M10 50L90 50.6" stroke="#000"/>')),
    ("near-miss", "art", doc('<path d="M10 10L50 50" stroke="#000" stroke-width="4" fill="none"/>'
                             '<path d="M50.8 50L90 10" stroke="#000" stroke-width="4" fill="none"/>')),
    ("off-canvas", "art", doc('<circle cx="300" cy="300" r="9"/>')),
    ("script", "art", doc('<rect width="4" height="4" onclick="x()"/>')),
    ("external-ref", "art", doc('<image href="https://example.com/a.png" width="9" height="9"/>')),
    ("modern-css", "art", doc('<rect width="9" height="9" fill="oklch(0.7 0.1 200)"/>')),
    ("modern-css", "art", doc('<style>svg{--a:red}rect{fill:var(--a)}</style><rect width="9" height="9"/>')),
    ("xml-entity", "art", '<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg"/>'),
    ("safe-area", "icon", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0L24 24" '
                          'stroke="#000" stroke-width="2"/></svg>'),
    ("icon-stroke", "icon", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g fill="none" stroke="#000">'
                            '<path d="M4 4h16" stroke-width="2"/><path d="M4 12h16" stroke-width="1"/></g></svg>'),
    ("logo-filter", "logo", doc(BLUR.replace("9", "1") + '<rect x="30" y="30" width="40" height="40" filter="url(#fb)"/>')),
    ("live-text", "logo", doc('<text x="10" y="50">Acme</text>')),
    ("text-overflow", "art", doc('<rect x="30" y="40" width="30" height="20" fill="none" stroke="#000"/>'
                                 '<text x="45" y="54" font-size="10" text-anchor="middle">Authentication service</text>')),
]

CLEAN = [
    doc('<circle cx="50" cy="50" r="30"/>'),
    doc('<path d="M20 50a30 30 0 0 1 60 0a30 30 0 0 1-60 0z"/>'),
    doc('<path d="M10 50C20 30 40 30 50 50S80 70 90 50" fill="none" stroke="#000"/>'),
    doc('<path d="M20 20h60v60h-60z M35 35h30v30h-30z" fill-rule="evenodd"/>'),
    doc('<g transform="translate(50 50) rotate(45)"><rect x="-20" y="-20" width="40" height="40"/></g>'),
    doc(GRAD.replace('id="g1x"', 'id="g1x" gradientUnits="userSpaceOnUse" x1="10" x2="90"')
        + '<path d="M10 50H90" stroke="url(#g1x)" stroke-width="3"/>'),
    doc('<defs><filter id="fb" filterUnits="userSpaceOnUse" x="0" y="0" width="100" height="100"><feGaussianBlur '
        'stdDeviation="5"/></filter></defs><rect x="40" y="40" width="20" height="20" filter="url(#fb)"/>'),
]


class LintTests(unittest.TestCase):
    def test_every_planted_defect_is_found(self):
        for code, profile, svg in DEFECTS:
            with self.subTest(code=code, svg=svg[-90:]):
                self.assertIn(code, codes(svg, profile))

    def test_clean_documents_are_quiet(self):
        for svg in CLEAN:
            with self.subTest(svg=svg[-90:]):
                self.assertEqual(codes(svg), set())

    def test_hostile_input_is_reported_never_raised(self):
        deep = HEAD + "<g>" * 3000 + "</g>" * 3000 + "</svg>"
        inf = doc('<path d="M0 0 A5 5 1e999 0 1 10 10"/>')
        junk = doc('<defs><filter id="q" x="abc"><feGaussianBlur stdDeviation="3"/></filter></defs>'
                   '<rect width="9" height="9" filter="url(#q)"/>')
        for svg in (deep, inf, junk, "", "<svg", HEAD + "</svg>"):
            with self.subTest(svg=svg[-60:]):
                self.assertIsInstance(lint.lint(svg), list)

    def test_path_syntax_variants(self):
        subs = lint.parse_path("m10 10 10 0 0 10zM40 40c0-10 10-10 10 0s10 10 10 0q5-9 10 0t10 0a5 5 0 0110 0")
        self.assertEqual(len(subs), 2)
        self.assertTrue(subs[0][1])
        self.assertEqual(subs[1][0][-1][-1], (90.0, 40.0))

    def test_rotated_shape_is_measured_by_points_not_box(self):
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>t</title>'
               '<g transform="translate(50 50) rotate(45)"><circle r="48"/></g></svg>')
        self.assertNotIn("safe-area", codes(svg, "logo"))


class GeometryTests(unittest.TestCase):
    def assertSmooth(self, path):
        svg = doc(f'<path d="{path.d(3)}"/>')
        self.assertNotIn("kink", codes(svg), path.d(2)[:120])

    def test_builders_are_tangent_continuous(self):
        self.assertSmooth(shapes.rounded_polygon([(10, 10), (90, 20), (70, 90), (20, 70)], 12))
        for n in (2, 3, 4, 5):
            self.assertSmooth(shapes.superellipse(50, 50, 80, 60, n))
        self.assertSmooth(shapes.smooth(shapes.blob_points(50, 50, 35, seed=3), closed=True))

    def test_superellipse_stays_on_curve(self):
        for seg in lint.parse_path(shapes.superellipse(0, 0, 100, 100, 4).d(4))[0][0]:
            for x, y in lint.sample(seg):
                self.assertAlmostEqual((abs(x / 50) ** 4 + abs(y / 50) ** 4) ** 0.25, 1, delta=0.012)

    def test_fillet_radius_is_clamped_on_short_edges(self):
        d = shapes.rounded_polygon([(0, 0), (10, 0), (10, 10), (0, 10)], 50).d()
        self.assertIn("A5 5", d)

    def test_degenerate_inputs(self):
        shapes.rounded_polygon([(0, 0), (0, 0), (10, 0), (10, 10)], 3)
        for bad in (lambda: shapes.belt_points((0, 0), 10, (0, 0), 5), lambda: color.hex_to_rgb("red"),
                    lambda: shapes.rounded_polygon([(0, 0), (1, 1)], 1)):
            with self.assertRaises(ValueError):
                bad()
        d = Doc(100, 100, title="t")
        sc = space.Scene(d, space.Camera.isometric((50, 50)))
        sc.box(0, 0, 0, 10, 10, 10, space.Material("#888"), radius=999, bevel=999)
        sc.render()
        self.assertEqual([f for f in lint.lint(d.to_string()) if f["severity"] == "E"], [])

    def test_number_format(self):
        self.assertEqual([fmt(1.0), fmt(-0.0001), fmt(2.5)], ["1", "0", "2.5"])
        with self.assertRaises(ValueError):
            fmt(float("nan"))


class ColorTests(unittest.TestCase):
    def test_roundtrip(self):
        for c in ("#000000", "#ffffff", "#e4572e", "#3a7bd5", "#2bb673"):
            L, C, h = color.to_oklch(c)
            a, b = color.hex_to_rgb(c), color.hex_to_rgb(color.oklch(L, C, h))
            self.assertLess(max(abs(x - y) for x, y in zip(a, b)), 2 / 255, c)

    def test_shade_is_monotonic_and_contrast_is_wcag(self):
        light = [color.to_oklch(color.shade("#3a7bd5", t / 4))[0] for t in range(5)]
        self.assertEqual(light, sorted(light))
        self.assertAlmostEqual(color.contrast("#000000", "#ffffff"), 21, delta=0.01)


class SpaceTests(unittest.TestCase):
    def test_isometric_axes_are_30_degrees(self):
        cam = space.Camera.isometric((0, 0))
        for axis in ((100, 0, 0), (0, 0, 100)):
            x, y = cam.project(axis)
            self.assertAlmostEqual(math.degrees(math.atan2(abs(y), abs(x))), 30, delta=0.05)
        x, y = cam.project((0, 100, 0))
        self.assertAlmostEqual(x, 0)
        self.assertLess(y, 0)

    def test_camera_inverse(self):
        cam = space.Camera(30, 20)
        v = (0.3, -0.5, 0.8)
        for a, b in zip(cam.unrotate(cam.rotate(v)), v):
            self.assertAlmostEqual(a, b)

    def test_value_order_top_left_right(self):
        cam, light, m = space.Camera.isometric((0, 0)), space.Light(), space.Material("#888888")
        top, left, right = (color.to_oklch(m.color(cam.rotate(n), light))[0]
                            for n in ((0, 1, 0), (0, 0, 1), (1, 0, 0)))
        self.assertGreater(top, left)
        self.assertGreater(left, right)

    def scene(self, camera):
        d = Doc(600, 500, title="t", prefix="t")
        sc = space.Scene(d, camera)
        sc.box(-120, 0, -40, 60, 60, 60, space.Material("#c33"), name="a")
        sc.box(-40, 0, -40, 60, 40, 60, space.Material("#36c", "plastic"), radius=14, bevel=8, name="b")
        sc.cylinder(70, 0, -20, 30, 60, space.Material("gold", "metal"), bevel=5)
        sc.sphere(0, 30, 80, 30, space.Material("chrome", "metal"))
        sc.sphere(90, 24, 70, 24, space.Material("#2a8", "clay"))
        sc.polyhedron([[(100, 0, -90), (140, 0, -90), (120, 50, -70)], [(140, 0, -90), (140, 0, -50), (120, 50, -70)],
                       [(140, 0, -50), (100, 0, -50), (120, 50, -70)], [(100, 0, -50), (100, 0, -90), (120, 50, -70)]],
                      space.Material("#7ad", "plastic"), clarity=0.4)
        sc.vessel(-110, 80, [(26, 0), (30, 40), (12, 70), (12, 90)], liquid="#a50", level=35)
        sc.shadows()
        sc.render()
        return d

    def test_all_solids_render_clean_under_several_cameras(self):
        for cam in (space.Camera.isometric((300, 300)), space.Camera.dimetric((300, 300)),
                    space.Camera.studio((300, 300)), space.Camera(-30, 25, origin=(300, 300))):
            svg = self.scene(cam).to_string()
            found = [f for f in lint.lint(svg) if f["severity"] == "E"]
            self.assertEqual(found, [])

    def test_front_view_box_outline_does_not_zigzag(self):
        d = Doc(400, 300, title="t", prefix="t")
        sc = space.Scene(d, space.Camera.studio((200, 200)))
        sc.box(-60, 0, -40, 120, 60, 80, space.Material("#36c"), radius=20, bevel=12)
        sc.render()
        for el in ET.fromstring(d.to_string().encode()).iter():
            if el.tag.endswith("path") and el.get("d", "").endswith("Z"):
                xs = [s[2][0] for s in lint.parse_path(el.get("d"))[0][0] if s[0] == "L"]
                turns = sum((b - a) * (c - b) < -0.01 for a, b, c in zip(xs, xs[1:], xs[2:]))
                self.assertLessEqual(turns, 2, el.get("d")[:100])

    def test_painter_order(self):
        d = Doc(600, 500, title="t", prefix="t")
        sc = space.Scene(d, space.Camera.isometric((300, 300)))
        sc.box(0, 0, 40, 40, 40, 40, space.Material("#111"), name="front")
        sc.box(-10, -20, -10, 100, 20, 100, space.Material("#222"), name="floor")
        sc.box(0, 0, 0, 40, 40, 30, space.Material("#333"), name="back")
        self.assertEqual([s.name for s in sc._ordered()], ["floor", "back", "front"])


class DocumentTests(unittest.TestCase):
    def test_defs_are_deduplicated_and_ids_prefixed(self):
        d = Doc(10, 10, prefix="zz")
        a = fx.linear(d, (0, 0), (1, 1), [(0, "#000"), (1, "#fff")])
        b = fx.linear(d, (0, 0), (1, 1), [(0, "#000"), (1, "#fff")])
        self.assertEqual(a, b)
        self.assertEqual(len(d.defs), 1)
        self.assertTrue(a.startswith("url(#zz-"))

    def test_grain_overlay_is_fail_safe(self):
        d = Doc(10, 10, title="t")
        d.add(El("rect", width=10, height=10, fill="none", filter=fx.grain(d, (0, 0, 10, 10))))
        self.assertEqual(codes(d.to_string()), set())

    def test_isolation_hides_siblings_only(self):
        out = probe.isolated(doc('<g id="a"><rect width="1" height="1"/></g><g id="b"/>'), "a", "solo")
        root = ET.fromstring(out)
        hidden = {e.get("id") for e in root.iter() if "display:none" in e.get("style", "")}
        self.assertEqual(hidden, {"b"})


class TextTests(unittest.TestCase):
    def setUp(self):
        try:
            import fontTools  # noqa: F401
            text.find_font("DejaVu Sans")
        except Exception as e:  # pragma: no cover
            self.skipTest(f"no fontTools/fontconfig: {e}")

    def test_outline_and_kerning(self):
        a = text.outline("AVATAR", "DejaVu Sans", 100)
        b = text.outline("AVATAR", "DejaVu Sans", 100, kerning=False)
        self.assertTrue(a.d.startswith("M"))
        self.assertLess(a.width, b.width)

    def test_no_silent_font_substitution_or_unshaped_scripts(self):
        with self.assertRaises(LookupError):
            text.outline("x", "Definitely Not Installed", 10)
        with self.assertRaises(ValueError):
            text.outline("\u0645\u0631\u062d\u0628\u0627", "DejaVu Sans", 10)


class RenderTests(unittest.TestCase):
    def test_engines_render_and_crop(self):
        try:
            eng = render.get_engine()
        except RuntimeError as e:
            self.skipTest(str(e))
        try:
            svg = doc('<rect width="50" height="100" fill="#ff0000"/>')
            left = render.raster(eng, svg, 100, [0, 0, 50, 50])
            right = render.raster(eng, svg, 100, [50, 0, 50, 50])
        finally:
            eng.close()
        self.assertEqual(left.getpixel((50, 50))[:3], (255, 0, 0))
        self.assertEqual(right.getpixel((50, 50))[3], 0)


class DocTests(unittest.TestCase):
    """Snippets in the references are copied verbatim by readers, so they must work."""

    def test_filter_snippets_are_valid_and_cover_their_shape(self):
        with open(os.path.join(HERE, "..", "references", "techniques.md"), encoding="utf-8") as f:
            snippet = f.read().split("```xml\n")[1].split("```")[0]
        svg = doc(f'<defs>{snippet}</defs><rect x="100" y="100" width="200" height="120" filter="url(#shadow)"/>'
                  '<rect x="10" y="10" width="20" height="20" filter="url(#inner)"/>'
                  '<rect width="1200" height="800" fill="none" filter="url(#grain)"/>')
        svg = svg.replace('viewBox="0 0 100 100"', 'viewBox="0 0 1200 800"')
        self.assertEqual(codes(svg), set())

    def test_api_reference_matches_code(self):
        import gen_api
        with open(os.path.join(HERE, "..", "references", "api.md"), encoding="utf-8") as f:
            self.assertEqual(f.read(), gen_api.build(), "run: python3 scripts/gen_api.py")

    def test_every_referenced_file_exists(self):
        import re
        root = os.path.join(HERE, "..")
        docs = [os.path.join(root, "SKILL.md")] + [os.path.join(root, "references", n)
                                                  for n in os.listdir(os.path.join(root, "references"))]
        for path in docs:
            with open(path, encoding="utf-8") as f:
                for ref in re.findall(r"`((?:references|scripts|assets)/[\w./-]+)`", f.read()):
                    self.assertTrue(os.path.exists(os.path.join(root, ref)), f"{path}: {ref}")


class ExampleTests(unittest.TestCase):
    """The examples are executable documentation: they must keep building cleanly."""

    def test_examples_build_without_findings(self):
        folder = os.path.join(HERE, "..", "assets", "examples")
        with tempfile.TemporaryDirectory() as tmp:
            for name, profile in (("illustration", "art"), ("isometric", "art"), ("materials", "art"),
                                  ("brand", "art"), ("icons", "icon")):
                with self.subTest(example=name):
                    out = os.path.join(tmp, name if name == "icons" else name + ".svg")
                    run = subprocess.run([sys.executable, os.path.join(folder, name + ".py"), out],
                                         capture_output=True, text=True)
                    if "not installed" in run.stderr or "No module named 'fontTools'" in run.stderr:
                        continue
                    self.assertEqual(run.returncode, 0, run.stderr[-800:])
                    files = ([os.path.join(out, f) for f in os.listdir(out) if not f.startswith("_")]
                             if name == "icons" else [out])
                    for path in files:
                        with open(path, encoding="utf-8") as f:
                            self.assertEqual(codes(f.read(), profile), set(), path)


if __name__ == "__main__":
    unittest.main(verbosity=1)
