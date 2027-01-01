#!/usr/bin/env python3
"""Render SVG to PNG with whatever engine exists, so you can LOOK at your work.

  render.py art.svg                      -> art.png (auto engine, 1024px wide)
  render.py art.svg --sheet              -> art.sheet.png: review sheet (actual sizes,
                                            light/dark, grayscale, squint, mirrored)
  render.py icon.svg --sheet --sizes 29,48,96   -> choose the reduction sizes
  render.py art.svg --crop 40,60,80,80   -> zoom into a viewBox region
  render.py art.svg --compare            -> every available engine side by side + diff
  render.py --engines                    -> list available engines
"""
import argparse
import base64
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET


def view_box(svg):
    root = ET.fromstring(svg.encode() if isinstance(svg, str) else svg)
    vb = root.get("viewBox")
    if vb:
        return [float(v) for v in re.split(r"[ ,]+", vb.strip())]

    def num(a, default):
        m = re.match(r"\s*([\d.]+)\s*(px)?\s*$", root.get(a, ""))
        return float(m.group(1)) if m else default

    return [0, 0, num("width", 300), num("height", 150)]


def resized(svg, width, height, vb=None):
    """Rewrite the root tag's width/height (and viewBox) without touching the rest."""
    m = re.search(r"<svg\b[^>]*?>", svg, re.S)
    if not m:
        raise ValueError("no <svg> root element")
    tag = m.group(0)
    tag = re.sub(r"""\s(width|height)\s*=\s*("[^"]*"|'[^']*')""", "", tag)
    box = vb or view_box(svg)
    tag = re.sub(r"""\sviewBox\s*=\s*("[^"]*"|'[^']*')""", "", tag)
    extra = ' width="%d" height="%d" viewBox="%g %g %g %g"' % (width, height, *box)
    end = "/>" if tag.endswith("/>") else ">"
    tag = tag[: -len(end)] + extra + end
    return svg[: m.start()] + tag + svg[m.end():]


class Chromium:
    name = "chromium"

    def __init__(self):
        from playwright.sync_api import sync_playwright
        self._pw = sync_playwright().start()
        try:
            self._browser = self._pw.chromium.launch()
        except Exception:
            self._pw.stop()
            raise
        self.page = self._browser.new_page()

    def png(self, svg, w, h):
        # <img> = secure static mode, the strictest context the file will meet
        uri = "data:image/svg+xml;base64," + base64.b64encode(svg.encode()).decode()
        self.page.set_viewport_size({"width": w, "height": h})
        self.page.set_content(
            "<html><body style='margin:0;background:transparent'>"
            f"<img id=i width={w} height={h} style='display:block' src='{uri}'></body></html>")
        ok = self.page.evaluate("() => { const i = document.getElementById('i');"
                                "return i.decode().then(() => true, () => false) }")
        if not ok:
            raise ValueError("chromium could not parse the SVG")
        return self.page.screenshot(omit_background=True)

    def close(self):
        self._browser.close()
        self._pw.stop()


class Resvg:
    name = "resvg"

    def __init__(self):
        if shutil.which("resvg"):
            self.py = None
        else:
            import resvg_py
            self.py = resvg_py

    def png(self, svg, w, h):
        if self.py:
            return bytes(self.py.svg_to_bytes(svg_string=svg, width=w, height=h))
        return _cli(["resvg", "-w", str(w), "-h", str(h)], svg)

    def close(self):
        pass


class CairoSVG:
    name = "cairosvg"

    def __init__(self):
        import cairosvg
        self.lib = cairosvg

    def png(self, svg, w, h):
        return self.lib.svg2png(bytestring=svg.encode(), output_width=w, output_height=h)

    def close(self):
        pass


class CommandLine:
    def __init__(self, name, exe, args):
        if not shutil.which(exe):
            raise RuntimeError(exe + " not found")
        self.name, self.exe, self.args = name, exe, args

    def png(self, svg, w, h):
        return _cli([self.exe] + self.args(w, h), svg)

    def close(self):
        pass


def _cli(cmd, svg):
    with tempfile.TemporaryDirectory() as d:
        src, dst = os.path.join(d, "a.svg"), os.path.join(d, "a.png")
        with open(src, "w", encoding="utf-8") as f:
            f.write(svg)
        if "inkscape" in cmd[0]:
            cmd = cmd + [src, "--export-filename=" + dst]
        else:
            cmd = cmd + [src, "-o", dst] if "rsvg" in cmd[0] else cmd + [src, dst]
        subprocess.run(cmd, check=True, capture_output=True, timeout=120)
        with open(dst, "rb") as f:
            return f.read()


FACTORIES = {
    "chromium": Chromium,
    "resvg": Resvg,
    "rsvg": lambda: CommandLine("rsvg", "rsvg-convert", lambda w, h: ["-w", str(w), "-h", str(h)]),
    "inkscape": lambda: CommandLine("inkscape", "inkscape", lambda w, h: ["-w", str(w), "-h", str(h)]),
    "cairosvg": CairoSVG,
}


def get_engine(name="auto"):
    errors = []
    for key in FACTORIES if name == "auto" else [name]:
        try:
            return FACTORIES[key]()
        except Exception as e:
            errors.append(f"{key}: {str(e).splitlines()[0] if str(e) else type(e).__name__}")
    raise RuntimeError("no SVG renderer available. Tried: " + "; ".join(errors) +
                       "\nInstall one: pip install resvg-py  (or playwright + chromium)")


def raster(engine, svg, width, crop=None):
    from PIL import Image
    box = crop or view_box(svg)
    height = max(1, round(width * box[3] / box[2]))
    data = engine.png(resized(svg, width, height, box), width, height)
    return Image.open(io.BytesIO(data)).convert("RGBA")


def on_background(img, bg):
    from PIL import Image, ImageDraw
    if bg == "checker":
        base = Image.new("RGBA", img.size, "#ffffff")
        d = ImageDraw.Draw(base)
        for y in range(0, img.height, 16):
            for x in range((y // 16 % 2) * 16, img.width, 32):
                d.rectangle([x, y, x + 15, y + 15], fill="#d9dbe0")
    else:
        base = Image.new("RGBA", img.size, {"light": "#ffffff", "dark": "#111318"}.get(bg, bg))
    base.alpha_composite(img)
    return base


def label_grid(tiles, cols, pad=24):
    from PIL import Image, ImageDraw, ImageFont
    try:
        font = ImageFont.load_default(size=16)
    except TypeError:
        font = ImageFont.load_default()
    cw = max(t.width for _, t in tiles)
    rows = [tiles[i:i + cols] for i in range(0, len(tiles), cols)]
    total_h = sum(max(t.height for _, t in r) + 26 + pad for r in rows) + pad
    sheet = Image.new("RGB", (cols * (cw + pad) + pad, total_h), "#7d8089")
    d = ImageDraw.Draw(sheet)
    y = pad
    for row in rows:
        for i, (label, tile) in enumerate(row):
            x = pad + i * (cw + pad)
            d.text((x, y), label, fill="#ffffff", font=font)
            sheet.paste(tile.convert("RGB"), (x, y + 24))
        y += max(t.height for _, t in row) + 26 + pad
    return sheet


def sheet(engine, svg, width=640, sizes=None):
    """One image that exposes the usual defects."""
    from PIL import Image, ImageFilter, ImageOps
    box = view_box(svg)
    main = raster(engine, svg, width)
    tiles = [("light", on_background(main, "light")), ("dark", on_background(main, "dark")),
             ("grayscale: is the value structure clear?", ImageOps.grayscale(on_background(main, "light").convert("RGB"))),
             ("squint: does one focal point survive?", on_background(main, "light").convert("RGB").filter(
                 ImageFilter.GaussianBlur(width / 90))),
             ("mirrored: what now looks unbalanced?", ImageOps.mirror(on_background(main, "light").convert("RGB")))]
    small = sizes or ([16, 24, 32, 48, 96] if box[2] <= 128 else [64, 160, 320])
    strip_w = sum(small) + 24 * (len(small) + 1)
    strip_h = round(max(small) * box[3] / box[2]) + 48
    strip = Image.new("RGB", (strip_w, strip_h * 2), "#ffffff")
    strip.paste("#111318", (0, strip_h, strip_w, strip_h * 2))
    for row, bg in enumerate(("light", "dark")):
        x = 24
        for s in small:
            img = on_background(raster(engine, svg, s), bg)
            strip.paste(img.convert("RGB"), (x, row * strip_h + 24))
            x += s + 24
    if box[2] <= 128:
        nearest = on_background(raster(engine, svg, int(min(24, box[2]))), "light")
        tiles.append(("real pixels, enlarged", nearest.resize(main.size, Image.NEAREST)))
    grid = label_grid(tiles, 3)
    out = Image.new("RGB", (max(grid.width, strip.width + 48), grid.height + strip.height + 48), "#7d8089")
    out.paste(grid, (0, 0))
    out.paste(strip, (24, grid.height + 24))
    return out


def compare(svg, width=520):
    """Side-by-side engines. Returns (image, {engine: mean absolute difference %})."""
    import numpy as np
    from PIL import Image, ImageChops
    results = []
    for name in FACTORIES:
        try:
            eng = get_engine(name)
        except RuntimeError:
            continue
        try:
            results.append((name, on_background(raster(eng, svg, width), "light").convert("RGB")))
        except Exception as e:
            print(f"  {name}: FAILED {str(e).splitlines()[0][:120]}", file=sys.stderr)
        finally:
            eng.close()
    if not results:
        raise RuntimeError("no engine rendered the file")
    ref_name, ref = results[0]
    tiles, stats = [(ref_name + " (reference)", ref)], {}
    for name, img in results[1:]:
        diff = ImageChops.difference(ref, img.resize(ref.size))
        arr = np.asarray(diff).max(axis=2)
        stats[name] = (float(arr.mean()) / 2.55, float((arr > 48).mean()) * 100)
        tiles.append((name, img))
        tiles.append((f"{name} diff x4: {stats[name][1]:.2f}% px differ",
                      Image.eval(diff, lambda v: 255 - min(255, v * 4))))
    return label_grid(tiles, 3), stats


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("svg", nargs="?")
    ap.add_argument("-o", "--out")
    ap.add_argument("--width", type=int, default=1024)
    ap.add_argument("--bg", default="none", help="none|light|dark|checker|#hex")
    ap.add_argument("--crop", help="x,y,w,h in viewBox units")
    ap.add_argument("--engine", default="auto", choices=["auto", *FACTORIES])
    ap.add_argument("--sheet", action="store_true")
    ap.add_argument("--sizes", help="pixel widths for the sheet's reduction strip, e.g. 29,40,60,180")
    ap.add_argument("--compare", action="store_true")
    ap.add_argument("--engines", action="store_true")
    a = ap.parse_args(argv)
    if a.engines:
        for name in FACTORIES:
            try:
                get_engine(name).close()
                print(name, "available")
            except RuntimeError as e:
                print(name, "unavailable")
        return 0
    if not a.svg:
        ap.error("an SVG file is required")
    with open(a.svg, encoding="utf-8") as f:
        svg = f.read()
    stem = os.path.splitext(a.svg)[0]
    try:
        if a.compare:
            img, stats = compare(svg)
            out = a.out or stem + ".compare.png"
            img.save(out)
            for name, (mean, pct) in stats.items():
                print(f"{name}: mean diff {mean:.2f}%, pixels differing strongly {pct:.2f}%")
            print(out)
            return 0
        eng = get_engine(a.engine)
        try:
            if a.sheet:
                img = sheet(eng, svg, sizes=[int(v) for v in a.sizes.split(",")] if a.sizes else None)
                out = a.out or stem + ".sheet.png"
            else:
                crop = [float(v) for v in a.crop.split(",")] if a.crop else None
                img = raster(eng, svg, a.width, crop)
                if a.bg != "none":
                    img = on_background(img, a.bg)
                out = a.out or stem + (".crop.png" if crop else ".png")
            img.save(out)
            print(f"{out}  ({img.width}x{img.height}, engine={eng.name})")
            if eng.name == "cairosvg":
                print("WARNING: cairosvg ignores most filters, masks and blend modes; "
                      "do not judge those from this image", file=sys.stderr)
        finally:
            eng.close()
    except (ValueError, RuntimeError, ET.ParseError, subprocess.CalledProcessError) as e:
        print(f"render failed: {e}\nRun: lint.py {a.svg}  (checks xmlns, XML syntax, path data)",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
