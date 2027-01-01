#!/usr/bin/env python3
"""Map what you see back to the code that drew it.

  probe.py art.svg --at 412,230        which elements are under this viewBox point (topmost first)
  probe.py art.svg --solo ID           render only that element/layer -> art.solo.png
  probe.py art.svg --hide ID           render everything except it   -> art.hide.png
  probe.py art.svg --boxes             labelled outlines of every id'd element -> art.boxes.png
  probe.py art.svg --balance           margins and visual centre of mass, in numbers
"""
import argparse
import os
import sys
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import render  # noqa: E402

SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG_NS)
ET.register_namespace("xlink", "http://www.w3.org/1999/xlink")
KEEP = {"defs", "title", "desc", "style", "linearGradient", "radialGradient", "filter", "clipPath",
        "mask", "pattern", "marker", "symbol"}


def isolated(svg, ident, mode):
    """Return svg with everything but (solo) / exactly (hide) element #ident hidden."""
    root = ET.fromstring(svg.encode())
    parents = {c: p for p in root.iter() for c in p}
    target = next((e for e in root.iter() if e.get("id") == ident), None)
    if target is None:
        in_defs = {d for c in root.iter() if c.tag.rsplit("}", 1)[-1] in KEEP for d in c.iter()}
        have = [e.get("id") for e in root.iter() if e.get("id") and e not in in_defs]
        raise SystemExit(f"no element with id '{ident}'. Available: {', '.join(have[:60])}")

    def hide(e):
        e.set("style", e.get("style", "") + ";display:none")

    if mode == "hide":
        hide(target)
    else:
        node = target
        while node in parents:
            parent = parents[node]
            for sib in parent:
                if sib is not node and sib.tag.rsplit("}", 1)[-1] not in KEEP:
                    hide(sib)
            node = parent
    return ET.tostring(root, encoding="unicode")


PAGE_JS = """
() => {
  const svg = document.querySelector('svg');
  const vb = svg.viewBox.baseVal, r = svg.getBoundingClientRect();
  const k = vb.width / r.width;
  const out = [];
  let n = 0;
  for (const el of svg.querySelectorAll('*')) {
    el.dataset.n = n++;
    if (el.closest('defs,clipPath,mask,pattern,marker,symbol') || !el.getBBox) continue;
    const b = el.getBoundingClientRect();
    out.push({n: +el.dataset.n, tag: el.tagName, id: el.id || '',
      box: [(b.x - r.x) * k + vb.x, (b.y - r.y) * k + vb.y, b.width * k, b.height * k]});
  }
  return out;
}
"""


class Page:
    def __init__(self, svg, width=1000):
        from playwright.sync_api import sync_playwright
        box = render.view_box(svg)
        self.box, self.w = box, width
        self.h = round(width * box[3] / box[2])
        self.pw = sync_playwright().start()
        self.browser = self.pw.chromium.launch()
        self.page = self.browser.new_page(viewport={"width": self.w, "height": self.h})
        body = render.resized(svg, self.w, self.h)
        body = body[body.index("<svg"):]
        self.page.set_content("<html><body style='margin:0'>" + body + "</body></html>")
        self.items = self.page.evaluate(PAGE_JS)

    def close(self):
        self.browser.close()
        self.pw.stop()

    def at(self, x, y):
        px = (x - self.box[0]) * self.w / self.box[2]
        py = (y - self.box[1]) * self.h / self.box[3]
        return self.page.evaluate("""([x, y]) => document.elementsFromPoint(x, y)
            .filter(e => e.ownerSVGElement).map(e => {
              const chain = []; for (let p = e; p && p.tagName !== 'svg'; p = p.parentElement) if (p.id) chain.push(p.id);
              const attrs = {}; for (const a of e.attributes) if (a.name !== 'data-n')
                attrs[a.name] = a.value.length > 70 ? a.value.slice(0, 70) + '...' : a.value;
              return {n: +e.dataset.n, tag: e.tagName, chain, attrs};
            })""", [px, py])


def without_backdrop(svg):
    """Hide full-canvas rectangles (sky, paper, vignette, grain) so only content is measured."""
    box = render.view_box(svg)
    root = ET.fromstring(svg.encode())
    hidden = 0
    for e in root.iter():
        if e.tag.rsplit("}", 1)[-1] != "rect":
            continue
        try:
            x, y = float(e.get("x", 0)), float(e.get("y", 0))
            w = box[2] if e.get("width") == "100%" else float(e.get("width", 0))
            h = box[3] if e.get("height") == "100%" else float(e.get("height", 0))
        except ValueError:
            continue
        if x <= box[0] and y <= box[1] and x + w >= box[0] + box[2] and y + h >= box[1] + box[3]:
            e.set("style", e.get("style", "") + ";display:none")
            hidden += 1
    return ET.tostring(root, encoding="unicode"), hidden


def balance(svg):
    import numpy as np
    box = render.view_box(svg)
    content, hidden = without_backdrop(svg)
    eng = render.get_engine()
    try:
        img = render.raster(eng, content, 600, None)
    finally:
        eng.close()
    a = np.asarray(img).astype(float)
    alpha = a[..., 3] / 255
    lum = a[..., :3] @ [0.299, 0.587, 0.114] / 255
    solid = alpha > 0.5  # soft shadows and glows do not define margins
    if not solid.any():
        return "nothing solid visible besides the backdrop"
    if solid.mean() > 0.9:
        return ("content fills the canvas (full-bleed scene): margins are not meaningful. "
                "Judge balance with render.py --sheet (mirrored and squint tiles).")
    weight = alpha * (0.35 + 0.65 * np.abs(lum - np.median(lum[solid])) + 0.4 * (1 - lum))
    weight[~solid] = 0
    H, W = weight.shape
    ys, xs = np.nonzero(solid)
    left, right, top, bottom = xs.min() / W, 1 - (xs.max() + 1) / W, ys.min() / H, 1 - (ys.max() + 1) / H
    cx = (weight.sum(axis=0) * (np.arange(W) + 0.5)).sum() / weight.sum() / W
    cy = (weight.sum(axis=1) * (np.arange(H) + 0.5)).sum() / weight.sum() / H
    lines = [
        f"backdrop rects ignored: {hidden}",
        f"content margins (viewBox units): left {left * box[2]:.1f}  right {right * box[2]:.1f}  "
        f"top {top * box[3]:.1f}  bottom {bottom * box[3]:.1f}",
        f"visual mass centre: x {100 * (cx - 0.5):+.1f}%  y {100 * (cy - 0.5):+.1f}%  from canvas centre",
    ]
    hints = []
    if abs(left - right) > 0.025:
        hints.append(f"horizontal margins differ by {abs(left - right) * box[2]:.1f}")
    if abs(top - bottom) > 0.025:
        hints.append(f"vertical margins differ by {abs(top - bottom) * box[3]:.1f}")
    lines.append("check: " + ("; ".join(hints) + " - intentional? (mass may justify it)" if hints
                              else "margins symmetric"))
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("svg")
    ap.add_argument("--at")
    ap.add_argument("--solo")
    ap.add_argument("--hide")
    ap.add_argument("--boxes", action="store_true")
    ap.add_argument("--balance", action="store_true")
    ap.add_argument("-o", "--out")
    ap.add_argument("--width", type=int, default=1000)
    a = ap.parse_args(argv)
    with open(a.svg, encoding="utf-8") as f:
        svg = f.read()
    stem = os.path.splitext(a.svg)[0]
    if a.balance:
        print(balance(svg))
    for mode in ("solo", "hide"):
        ident = getattr(a, mode)
        if ident:
            eng = render.get_engine()
            try:
                img = render.on_background(render.raster(eng, isolated(svg, ident, mode), a.width), "checker")
            finally:
                eng.close()
            out = a.out or f"{stem}.{mode}.png"
            img.save(out)
            print(out)
    if a.at or a.boxes:
        try:
            page = Page(svg, a.width)
        except ImportError:
            print("--at/--boxes need playwright + chromium; use --solo/--hide instead", file=sys.stderr)
            return 1
        try:
            if a.at:
                x, y = (float(v) for v in a.at.split(","))
                hits = page.at(x, y)
                print(f"{len(hits)} element(s) at ({x:g},{y:g}), topmost first:")
                for h in hits[:8]:
                    attrs = " ".join(f'{k}="{v}"' for k, v in h["attrs"].items())
                    print(f"  #{h['n']} <{h['tag']} {attrs}>  in: {' < '.join(h['chain']) or '(root)'}")
            if a.boxes:
                named = [i for i in page.items if i["id"] and i["box"][2] > 0]
                page.page.evaluate("""([items, k, vb]) => {
                  const s = document.querySelector('svg'), ns = s.namespaceURI;
                  const colors = ['#ff2d55','#007aff','#34c759','#ff9500','#af52de'];
                  items.forEach((it, i) => {
                    const c = colors[i % colors.length], r = document.createElementNS(ns, 'rect');
                    r.setAttribute('x', it.box[0]); r.setAttribute('y', it.box[1]);
                    r.setAttribute('width', it.box[2]); r.setAttribute('height', it.box[3]);
                    r.setAttribute('style', `fill:none;stroke:${c};stroke-width:${k};opacity:1;filter:none`);
                    const t = document.createElementNS(ns, 'text');
                    t.setAttribute('x', it.box[0] + 3 * k); t.setAttribute('y', it.box[1] + 13 * k);
                    t.setAttribute('style', `fill:${c};stroke:#fff;stroke-width:${3 * k};paint-order:stroke;`
                      + `font:bold ${12 * k}px sans-serif`);
                    t.textContent = it.id;
                    s.append(r, t);
                  });
                }""", [named, page.box[2] / page.w, page.box])
                out = a.out or stem + ".boxes.png"
                page.page.screenshot(path=out)
                print(out)
                for i in named[:40]:
                    print("  %-28s x=%.1f y=%.1f w=%.1f h=%.1f" % (i["id"], *i["box"]))
        finally:
            page.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
