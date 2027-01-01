#!/usr/bin/env python3
"""Find the SVG defects that eyes miss and renderers silently swallow.

  lint.py art.svg [more.svg ...] [--profile art|icon|logo] [--json]

E = broken or invisible output, fix before anything else.
W = very likely a visible or portability defect; fix, or be able to say why not.
I = judgement call.
Exit status 1 if any E. Stdlib only. A clean run does NOT mean the art looks good.
"""
import argparse
import json
import math
import re
import sys
import xml.etree.ElementTree as ET

SVG_NS = "http://www.w3.org/2000/svg"
XLINK = "{http://www.w3.org/1999/xlink}href"
NUM = re.compile(r"[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?")
NON_RENDERED = {"defs", "clipPath", "mask", "pattern", "marker", "symbol", "linearGradient",
                "radialGradient", "filter", "metadata", "title", "desc", "style"}
SHAPES = {"path", "rect", "circle", "ellipse", "line", "polyline", "polygon"}
INHERITED = ("fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
             "visibility", "font-family")


def local(tag):
    return tag.rsplit("}", 1)[-1]


# ---------------------------------------------------------------- path parsing
def parse_path(d):
    """-> list of (segments, closed). Raises ValueError with the offending offset."""
    pos, n = 0, len(d)

    def skip():
        nonlocal pos
        while pos < n and d[pos] in " \t\r\n,":
            pos += 1

    def number():
        nonlocal pos
        skip()
        m = NUM.match(d, pos)
        if not m:
            raise ValueError(f"expected a number at offset {pos}: ...{d[max(0, pos - 12):pos + 12]}...")
        pos = m.end()
        value = float(m.group())
        if not math.isfinite(value):
            raise ValueError(f"non-finite number '{m.group()}'")
        return value

    def flag():
        nonlocal pos
        skip()
        if pos >= n or d[pos] not in "01":
            raise ValueError(f"arc flag must be 0 or 1 at offset {pos}")
        pos += 1
        return int(d[pos - 1])

    subpaths, segs = [], []
    cur = start = (0.0, 0.0)
    cmd, last_c, last_q = None, None, None
    skip()
    while pos < n:
        if d[pos].isalpha():
            cmd = d[pos]
            pos += 1
        elif cmd is None or cmd in "Zz":
            raise ValueError(f"data without a command at offset {pos}")
        if cmd.upper() not in "MLHVCSQTAZ":
            raise ValueError(f"unknown path command '{cmd}'")
        if not subpaths and not segs and cmd.upper() != "M" and cur == (0.0, 0.0) and pos == 1:
            raise ValueError("path must start with M")
        rel = cmd.islower()
        ox, oy = cur if rel else (0.0, 0.0)
        C = cmd.upper()
        new_c = new_q = None
        if C == "Z":
            if segs:
                if math.dist(cur, start) > 1e-9:
                    segs.append(("L", cur, start))
                subpaths.append((segs, True))
                segs = []
            cur = start
        elif C == "M":
            x, y = number() + ox, number() + oy
            if segs:
                subpaths.append((segs, False))
                segs = []
            cur = start = (x, y)
            cmd = "l" if rel else "L"
        else:
            if C in "LHV":
                if C == "L":
                    p = (number() + ox, number() + oy)
                elif C == "H":
                    p = (number() + ox, cur[1])
                else:
                    p = (cur[0], number() + oy)
                if math.dist(cur, p) > 1e-9:
                    segs.append(("L", cur, p))
            elif C in "CS":
                if C == "C":
                    c1 = (number() + ox, number() + oy)
                else:
                    c1 = (2 * cur[0] - last_c[0], 2 * cur[1] - last_c[1]) if last_c else cur
                c2 = (number() + ox, number() + oy)
                p = (number() + ox, number() + oy)
                segs.append(("C", cur, c1, c2, p))
                new_c = c2
            elif C in "QT":
                if C == "Q":
                    c = (number() + ox, number() + oy)
                else:
                    c = (2 * cur[0] - last_q[0], 2 * cur[1] - last_q[1]) if last_q else cur
                p = (number() + ox, number() + oy)
                segs.append(("Q", cur, c, p))
                new_q = c
            else:
                rx, ry, rot = abs(number()), abs(number()), number()
                large, sweep = flag(), flag()
                p = (number() + ox, number() + oy)
                if rx < 1e-9 or ry < 1e-9:
                    segs.append(("L", cur, p))
                elif math.dist(cur, p) > 1e-9:
                    segs.append(("A", cur, rx, ry, rot, large, sweep, p))
            cur = p
        last_c, last_q = new_c, new_q
        skip()
    if segs:
        subpaths.append((segs, False))
    return subpaths


def arc_params(seg):
    _, (x1, y1), rx, ry, rot, large, sweep, (x2, y2) = seg
    phi = math.radians(rot)
    c, s = math.cos(phi), math.sin(phi)
    dx, dy = (x1 - x2) / 2, (y1 - y2) / 2
    xp, yp = c * dx + s * dy, -s * dx + c * dy
    lam = xp * xp / rx ** 2 + yp * yp / ry ** 2
    if lam > 1:
        rx, ry = rx * math.sqrt(lam), ry * math.sqrt(lam)
    den = rx ** 2 * yp ** 2 + ry ** 2 * xp ** 2
    k = math.sqrt(max(0, (rx ** 2 * ry ** 2 - den) / den)) if den else 0
    if large == sweep:
        k = -k
    cxp, cyp = k * rx * yp / ry, -k * ry * xp / rx
    cx = c * cxp - s * cyp + (x1 + x2) / 2
    cy = s * cxp + c * cyp + (y1 + y2) / 2
    a0 = math.atan2((yp - cyp) / ry, (xp - cxp) / rx)
    a1 = math.atan2((-yp - cyp) / ry, (-xp - cxp) / rx)
    da = a1 - a0
    if sweep and da < 0:
        da += 2 * math.pi
    if not sweep and da > 0:
        da -= 2 * math.pi
    return cx, cy, rx, ry, c, s, a0, da


def sample(seg, k=16):
    kind = seg[0]
    if kind == "L":
        return [seg[1], seg[2]]
    if kind == "A":
        cx, cy, rx, ry, c, s, a0, da = arc_params(seg)
        out = []
        for i in range(k + 1):
            t = a0 + da * i / k
            x, y = rx * math.cos(t), ry * math.sin(t)
            out.append((cx + c * x - s * y, cy + s * x + c * y))
        return out
    pts = seg[1:]
    out = []
    for i in range(k + 1):
        t = i / k
        level = list(pts)
        while len(level) > 1:
            level = [((1 - t) * a[0] + t * b[0], (1 - t) * a[1] + t * b[1])
                     for a, b in zip(level, level[1:])]
        out.append(level[0])
    return out


def tangent(seg, at_end):
    if seg[0] == "A":
        cx, cy, rx, ry, c, s, a0, da = arc_params(seg)
        t = a0 + (da if at_end else 0)
        sign = 1 if da >= 0 else -1
        x, y = -rx * math.sin(t) * sign, ry * math.cos(t) * sign
        return (c * x - s * y, s * x + c * y)
    pts = list(seg[1:])
    if at_end:
        pts = pts[::-1]
    for q in pts[1:]:
        if math.dist(pts[0], q) > 1e-6:
            v = (q[0] - pts[0][0], q[1] - pts[0][1])
            return (-v[0], -v[1]) if at_end else v
    return (0.0, 0.0)


# ---------------------------------------------------------------- transforms
def mul(a, b):
    return (a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
            a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
            a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5])


def parse_transform(text):
    m = (1, 0, 0, 1, 0, 0)
    for name, args in re.findall(r"(\w+)\s*\(([^)]*)\)", text or ""):
        v = [float(x) for x in NUM.findall(args)]
        if name == "matrix" and len(v) == 6:
            t = tuple(v)
        elif name == "translate":
            t = (1, 0, 0, 1, v[0], v[1] if len(v) > 1 else 0)
        elif name == "scale":
            t = (v[0], 0, 0, v[1] if len(v) > 1 else v[0], 0, 0)
        elif name == "rotate":
            c, s = math.cos(math.radians(v[0])), math.sin(math.radians(v[0]))
            t = (c, s, -s, c, 0, 0)
            if len(v) == 3:
                t = mul(mul((1, 0, 0, 1, v[1], v[2]), t), (1, 0, 0, 1, -v[1], -v[2]))
        elif name == "skewX":
            t = (1, 0, math.tan(math.radians(v[0])), 1, 0, 0)
        elif name == "skewY":
            t = (1, math.tan(math.radians(v[0])), 0, 1, 0, 0)
        else:
            raise ValueError(f"bad transform '{name}({args})'")
        m = mul(m, t)
    return m


def apply(m, p):
    return (m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5])


def length(value, ref=0.0):
    if value is None:
        return 0.0
    value = value.strip()
    m = NUM.match(value)
    if not m:
        return 0.0
    v = float(m.group())
    return v / 100 * ref if value.endswith("%") else v


def geometry(tag, el, vb):
    """Element -> subpaths in its own user space."""
    W, H = vb[2], vb[3]
    g = lambda a, ref=W: length(el.get(a), ref)
    if tag == "path":
        return parse_path(el.get("d", ""))
    if tag == "line":
        return [([("L", (g("x1"), g("y1", H)), (g("x2"), g("y2", H)))], False)]
    if tag == "rect":
        x, y, w, h = g("x"), g("y", H), g("width"), g("height", H)
        pts = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
    elif tag in ("polyline", "polygon"):
        v = [float(x) for x in NUM.findall(el.get("points", ""))]
        pts = list(zip(v[::2], v[1::2]))
    else:
        cx, cy = g("cx"), g("cy", H)
        rx = g("r") if tag == "circle" else g("rx")
        ry = g("r") if tag == "circle" else g("ry", H)
        d = f"M{cx - rx} {cy}A{rx} {ry} 0 0 1 {cx + rx} {cy}A{rx} {ry} 0 0 1 {cx - rx} {cy}Z"
        return parse_path(d) if rx > 0 and ry > 0 else []
    if len(pts) < 2:
        return []
    closed = tag in ("rect", "polygon")
    ring = pts + [pts[0]] if closed else pts
    return [([("L", a, b) for a, b in zip(ring, ring[1:])], closed)]


def bbox_of(points):
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return (min(xs), min(ys), max(xs), max(ys))


def union(a, b):
    if a is None:
        return b
    if b is None:
        return a
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


# ---------------------------------------------------------------- linter
class Linter:
    def __init__(self, text, profile="art"):
        self.text, self.profile, self.findings = text, profile, []
        self.counts = {}

    def report(self, sev, code, where, msg):
        k = (sev, code)
        self.counts[k] = self.counts.get(k, 0) + 1
        if self.counts[k] <= 5:
            self.findings.append({"severity": sev, "code": code, "where": where, "message": msg})

    def name(self, el):
        ident = el.get("id")
        if ident:
            return f"{local(el.tag)}#{ident}"
        return f"{local(el.tag)}[{self.order.get(el, '?')}]"

    def style(self, el):
        out = dict(el.attrib)
        for part in el.get("style", "").split(";"):
            if ":" in part:
                k, v = part.split(":", 1)
                out[k.strip()] = v.strip()
        return out

    def run(self):
        if re.search(r"<!ENTITY", self.text):
            self.report("E", "xml-entity", "document", "ENTITY declarations are unsafe and often stripped; remove them")
            return self.findings
        try:
            root = ET.fromstring(self.text.encode("utf-8"))
        except ET.ParseError as e:
            self.report("E", "xml", "document", f"not well-formed XML: {e}. Common causes: raw & or <, "
                        "duplicate attribute, unclosed tag, missing xmlns:xlink")
            return self.findings
        if local(root.tag) != "svg":
            self.report("E", "root", "document", "root element is not <svg>")
            return self.findings
        if not root.tag.startswith("{" + SVG_NS):
            self.report("E", "xmlns", "svg", f'add xmlns="{SVG_NS}" or the file will not render standalone')
        self.order = {el: i for i, el in enumerate(root.iter())}

        vb = root.get("viewBox")
        if vb:
            vals = [float(v) for v in NUM.findall(vb)]
            if len(vals) != 4 or vals[2] <= 0 or vals[3] <= 0:
                self.report("E", "viewbox", "svg", f"invalid viewBox '{vb}'")
                return self.findings
            self.vb = vals
        else:
            self.report("W", "no-viewbox", "svg", "no viewBox: the drawing cannot scale")
            self.vb = [0, 0, length(root.get("width")) or 300, length(root.get("height")) or 150]
        self.diag = math.hypot(self.vb[2], self.vb[3])

        self.ids = {}
        for el in root.iter():
            i = el.get("id")
            if i:
                if i in self.ids:
                    self.report("E", "duplicate-id", i, "duplicate id: references resolve to the first one only")
                self.ids[i] = el
        self.used = set()
        self.check_markup(root)
        self.endpoints, self.stroke_widths, self.colors = [], set(), set()
        self.texts, self.labels, self.boxes = [], [], []
        self.walk(root, (1, 0, 0, 1, 0, 0), {}, False)
        self.check_endpoints()
        self.check_labels(root)
        self.check_document(root)
        for (sev, code), c in self.counts.items():
            if c > 5:
                self.findings.append({"severity": sev, "code": code, "where": "document",
                                      "message": f"...and {c - 5} more of this kind"})
        return self.findings

    def ref(self, value, el, expect, attr):
        for ident in re.findall(r"url\(\s*['\"]?#([^)'\"\s]+)", value):
            self.used.add(ident)
            target = self.ids.get(ident)
            if target is None:
                self.report("E", "broken-ref", self.name(el), f"{attr} points to missing #{ident}")
            elif local(target.tag) not in expect:
                self.report("E", "wrong-ref", self.name(el),
                            f"{attr} points to a <{local(target.tag)}>, needs one of {sorted(expect)}")

    def check_markup(self, root):
        paint = {"linearGradient", "radialGradient", "pattern"}
        for el in root.iter():
            tag = local(el.tag)
            st = self.style(el)
            if tag == "script" or any(local(a).lower().startswith("on") for a in el.attrib):
                self.report("E", "script", self.name(el), "scripts and event handlers: unsafe, and dead inside <img>")
            if tag == "foreignObject":
                self.report("W", "foreign-object", self.name(el), "foreignObject fails in most non-browser tools")
            if tag == "image":
                self.report("W", "raster", self.name(el), "embedded raster does not scale; draw it or justify it")
            href = el.get("href") or el.get(XLINK)
            if href is not None:
                if href.startswith("#"):
                    self.used.add(href[1:])
                    if href[1:] not in self.ids:
                        self.report("E", "broken-ref", self.name(el), f"href points to missing {href}")
                elif re.match(r"\s*(https?:|//|file:)", href) and tag != "a":
                    self.report("E", "external-ref", self.name(el),
                                "external resources are blocked in <img> and most tools; inline it")
                elif href.strip().lower().startswith("javascript:"):
                    self.report("E", "script", self.name(el), "javascript: URL")
            for attr in ("fill", "stroke"):
                if attr in st:
                    self.ref(st[attr], el, paint, attr)
            for attr, expect in (("filter", {"filter"}), ("clip-path", {"clipPath"}), ("mask", {"mask"}),
                                 ("marker-start", {"marker"}), ("marker-mid", {"marker"}),
                                 ("marker-end", {"marker"})):
                if attr in st:
                    self.ref(st[attr], el, expect, attr)
            for a, v in el.attrib.items():
                if local(a) not in ("id", "class") and tag not in ("title", "desc") \
                        and re.search(r"\b(NaN|undefined|null|Infinity|None)\b", v):
                    self.report("E", "bad-value", self.name(el), f'{local(a)}="{v[:40]}" is a computation bug')
                if local(a) in ("r", "rx", "ry", "width", "height", "stroke-width") and v.strip().startswith("-"):
                    self.report("E", "negative-size", self.name(el), f"negative {local(a)} disables rendering")
            text = (el.text or "") if tag == "style" else ""
            if re.search(r"@import|url\(\s*['\"]?https?:", text + el.get("style", "")):
                self.report("E", "external-ref", self.name(el), "external CSS/font URL is blocked in <img>")
            blob = " ".join(el.attrib.values()) + (el.text or "" if tag == "style" else "")
            if re.search(r"var\(--|\b(?:oklch|oklab|lab|lch|color-mix)\(", blob):
                self.report("W", "modern-css", self.name(el), "var()/oklch()/color-mix() render black or wrong "
                            "outside browsers (resvg, cairo, design tools); write resolved hex values")
            if "non-scaling-stroke" in blob:
                self.report("I", "portability", self.name(el), "vector-effect is ignored by resvg and cairo")
            if "mix-blend-mode" in st or "backdrop-filter" in st or "mix-blend-mode" in text:
                self.report("I", "blend-mode", self.name(el),
                            "blend modes are dropped by several tools; check with render.py --compare")
            if tag in ("linearGradient", "radialGradient") and not href:
                offs = [length(s.get("offset"), 1) for s in el if local(s.tag) == "stop"]
                if len(offs) < 2:
                    self.report("W", "gradient-stops", self.name(el), "gradient with fewer than 2 stops")
                elif offs != sorted(offs):
                    self.report("W", "gradient-stops", self.name(el), "stop offsets must increase")

    def gradient_units(self, ident, seen=()):
        g = self.ids.get(ident)
        if g is None or ident in seen:
            return "objectBoundingBox"
        if g.get("gradientUnits"):
            return g.get("gradientUnits")
        href = g.get("href") or g.get(XLINK) or ""
        return self.gradient_units(href[1:], seen + (ident,)) if href.startswith("#") else "objectBoundingBox"

    def walk(self, el, matrix, inherited, hidden):
        tag = local(el.tag)
        if tag in NON_RENDERED:
            return None
        st = self.style(el)
        inh = dict(inherited)
        for k in INHERITED:
            if k in st and st[k] != "inherit":
                inh[k] = st[k]
        hidden = hidden or st.get("display") == "none" or st.get("opacity") == "0"
        try:
            m = mul(matrix, parse_transform(el.get("transform")))
        except (ValueError, IndexError) as e:
            self.report("E", "transform", self.name(el), str(e))
            return None
        local_box = None  # in this element's user space
        if tag in SHAPES:
            try:
                subs = geometry(tag, el, self.vb)
            except ValueError as e:
                self.report("E", "path-data", self.name(el), str(e) + " (everything after this point is dropped)")
                return None
            pts = [p for segs, _ in subs for s in segs for p in sample(s)]
            if pts:
                local_box = bbox_of(pts)
                self.check_shape(el, tag, subs, local_box, pts, m, inh, st, hidden)
            elif tag == "path":
                self.report("W", "empty", self.name(el), "path draws nothing")
        elif tag == "text":
            x, y = length(el.get("x")), length(el.get("y"))
            size = length(st.get("font-size")) or 16
            chars = len("".join(el.itertext()))
            local_box = (x, y - size, x + chars * size * 0.55, y)
            self.texts.append(el)
            label = "".join(el.itertext()).strip()
            if label and len(el) == 0 and not hidden:
                anchor = st.get("text-anchor", el.get("text-anchor", "start"))
                self.labels.append((apply(m, (x, y)), 0.52 * size * len(label), anchor, label, self.name(el)))
        for child in el:
            box = self.walk(child, m, inh, hidden)
            if box:
                corners = [(box[0], box[1]), (box[2], box[1]), (box[2], box[3]), (box[0], box[3])]
                child_m = parse_transform(child.get("transform"))
                local_box = union(local_box, bbox_of([apply(child_m, p) for p in corners]))
        if tag in SHAPES and "filter" in st and not hidden:
            self.check_overlay(el, st["filter"], inh)
        if local_box and "filter" in st and not hidden:
            self.check_filter(el, st["filter"], local_box)
        return local_box

    def check_shape(self, el, tag, subs, box, pts, m, inh, st, hidden):
        w, h = box[2] - box[0], box[3] - box[1]
        fill = inh.get("fill", "black")
        stroke = inh.get("stroke", "none")
        sw = length(inh.get("stroke-width", "1"), self.diag / math.sqrt(2)) if stroke != "none" else 0
        scale = math.sqrt(abs(m[0] * m[3] - m[1] * m[2]))
        where = self.name(el)
        for attr, val in (("fill", fill), ("stroke", stroke)):
            ref = re.match(r"url\(\s*['\"]?#([^)'\"\s]+)", val)
            if ref and (w < 1e-6 or h < 1e-6) and self.gradient_units(ref.group(1)) == "objectBoundingBox":
                self.report("E", "invisible-paint", where,
                            f"{attr} gradient uses bounding-box units on a zero-width/height shape, so it "
                            "paints nothing. Use gradientUnits=\"userSpaceOnUse\"")
            elif re.match(r"#[0-9a-fA-F]{3,8}$", val):
                self.colors.add(val.lower())
        if stroke != "none":
            self.stroke_widths.add(round(sw * scale, 3))
        if fill == "none" and stroke == "none" and not hidden and "filter" not in st:
            self.report("I", "no-paint", where, "neither fill nor stroke: invisible")

        wb = bbox_of([apply(m, p) for p in pts])  # points, not box corners: rotation-safe
        if tag == "rect" and not hidden:
            self.boxes.append(wb)
        pad = sw * scale / 2
        vx, vy, vw, vh = self.vb
        if not hidden:
            if wb[2] + pad < vx or wb[0] - pad > vx + vw or wb[3] + pad < vy or wb[1] - pad > vy + vh:
                self.report("W", "off-canvas", where, "completely outside the viewBox")
            elif self.profile in ("icon", "logo"):
                margin = vw / 24 if self.profile == "icon" else 0
                if (wb[0] - pad < vx + margin - 1e-3 or wb[1] - pad < vy + margin - 1e-3
                        or wb[2] + pad > vx + vw - margin + 1e-3 or wb[3] + pad > vy + vh - margin + 1e-3):
                    self.report("W", "safe-area", where,
                                "touches or crosses the edge padding; optical shapes may overshoot the "
                                "keyline, never the canvas")

        diag = self.diag / (scale or 1)
        for segs, closed in subs:
            for s in segs:
                if s[0] == "L":
                    dx, dy = s[2][0] - s[1][0], s[2][1] - s[1][1]
                    if math.hypot(dx, dy) > 0.08 * diag and m[1] == 0 and m[2] == 0:
                        off = math.degrees(math.atan2(min(abs(dx), abs(dy)), max(abs(dx), abs(dy))))
                        if 0.03 < off < 1.2 and min(abs(dx), abs(dy)) > 0.002 * diag:
                            self.report("W", "almost-axis", where,
                                        f"line is {off:.2f} deg off horizontal/vertical at "
                                        f"({s[1][0]:g},{s[1][1]:g}); snap it or tilt it on purpose")
            joints = list(zip(segs, segs[1:]))
            if closed and len(segs) > 1:
                joints.append((segs[-1], segs[0]))
            for a, b in joints:
                if a[0] == "L" and b[0] == "L":
                    continue
                if min(math.dist(a[1], a[-1]), math.dist(b[1], b[-1])) < 0.03 * diag:
                    continue
                u, v = tangent(a, True), tangent(b, False)
                lu, lv = math.hypot(*u), math.hypot(*v)
                if lu < 1e-9 or lv < 1e-9:
                    continue
                ang = math.degrees(math.acos(max(-1, min(1, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)))))
                if 3.0 < ang < 12:
                    p = b[1]
                    self.report("W", "kink", where,
                                f"{ang:.1f} deg tangent break at ({p[0]:g},{p[1]:g}): looks like a dent. "
                                "Align the two handles (or make it an obvious corner)")
            if not closed and stroke != "none" and not hidden:
                for p in (segs[0][1], segs[-1][-1]):
                    self.endpoints.append((apply(m, p), sw * scale, where))

    def check_labels(self, root):
        """Estimated text extent against the smallest box around its anchor and the canvas.
        Width is an estimate (no font metrics here), so only clear overflows are reported."""
        if self.texts:
            self.report("W" if self.profile == "logo" else "I", "live-text", "document",
                        f"{len(self.texts)} <text> element(s) depend on installed fonts; outline them "
                        "(svgkit.text) for logos and artwork, keep live only for editable diagrams")
        vx, vy, vw, vh = self.vb
        for (x, y), width, anchor, label, name in self.labels:
            left = x - {"middle": width / 2, "end": width}.get(anchor, 0)
            right = left + width
            around = [b for b in self.boxes if b[0] <= x <= b[2] and b[1] <= y <= b[3]
                      and (b[2] - b[0]) < vw * 0.9]
            lo, hi = vx, vx + vw
            if around:
                b = min(around, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
                lo, hi = b[0], b[2]
            over = max(lo - left, right - hi)
            if over > 0.06 * width:
                self.report("W", "text-overflow", name, f'"{label[:30]}" likely exceeds its '
                            f'{"box" if around else "canvas"} by ~{over:.0f}; widen, wrap or shorten')

    def check_endpoints(self):
        for i, (p, w, name) in enumerate(self.endpoints[:600]):
            for q, w2, other in self.endpoints[i + 1:600]:
                gap = math.dist(p, q)
                if self.diag * 0.0006 < gap < min(w, w2) * 0.3:
                    self.report("W", "near-miss", name,
                                f"stroke ends {gap:.2f} apart from {other} near ({p[0]:.1f},{p[1]:.1f}); "
                                "snap them to the same point")

    def check_overlay(self, el, value, inh):
        """A generator filter (noise, flood) on a painted helper shape hides the art
        wherever the filter is unsupported."""
        ref = re.match(r"url\(\s*['\"]?#([^)'\"\s]+)", value)
        f = self.ids.get(ref.group(1)) if ref else None
        if f is None or local(f.tag) != "filter" or inh.get("fill", "black") == "none":
            return
        prims = [p for p in f]
        uses_source = any("Source" in (p.get("in", "") + p.get("in2", "")) for p in f.iter())
        if prims and local(prims[0].tag) in ("feTurbulence", "feFlood") and not uses_source:
            self.report("W", "unsafe-overlay", self.name(el),
                        'noise/flood overlay on a painted shape shows as a solid block where filters are '
                        'unsupported; give the shape fill="none"')

    def check_filter(self, el, value, box):
        ref = re.match(r"url\(\s*['\"]?#([^)'\"\s]+)", value)
        f = self.ids.get(ref.group(1)) if ref else None
        if f is None or local(f.tag) != "filter":
            return
        where = self.name(el)
        if any(p.get("operator") == "out" and p.get("in") == "SourceAlpha" for p in f.iter()):
            return  # inner shadow/glow: the result stays inside the shape
        needx = needy = 0.0
        for prim in f.iter():
            t = local(prim.tag)
            std = [float(v) for v in NUM.findall(prim.get("stdDeviation", ""))] or [0]
            dx, dy = length(prim.get("dx")), length(prim.get("dy"))
            if t in ("feGaussianBlur", "feDropShadow"):
                if t == "feDropShadow" and not prim.get("stdDeviation"):
                    std, dx, dy = [2], length(prim.get("dx", "2")), length(prim.get("dy", "2"))
                needx += 2.5 * std[0] + abs(dx)
                needy += 2.5 * std[-1] + abs(dy)
            elif t == "feOffset":
                needx, needy = needx + abs(dx), needy + abs(dy)
        if (needx or needy) and f.get("color-interpolation-filters") is None and "color-interpolation-filters" \
                not in f.get("style", "") and any(local(p.tag) == "feColorMatrix" for p in f):
            self.report("I", "filter-color-space", where,
                        'filter math defaults to linearRGB; set color-interpolation-filters="sRGB" '
                        "if colors come out washed")
        if not (needx or needy):
            return
        w, h = box[2] - box[0], box[3] - box[1]
        if f.get("primitiveUnits") == "objectBoundingBox":
            return
        if f.get("filterUnits") == "userSpaceOnUse":
            x, y = length(f.get("x"), self.vb[2]), length(f.get("y"), self.vb[3])
            fw, fh = length(f.get("width"), self.vb[2]), length(f.get("height"), self.vb[3])
            room = (box[0] - x, box[1] - y, x + fw - box[2], y + fh - box[3])
            if box[2] < x or box[0] > x + fw or box[3] < y or box[1] > y + fh:
                self.report("E", "invisible-filter", where,
                            "the filter region does not overlap the shape, so it renders nothing")
                return
        else:
            if w < 1e-6 or h < 1e-6:
                self.report("E", "invisible-filter", where,
                            "bounding-box filter region on a zero-width/height shape hides it entirely; "
                            'use filterUnits="userSpaceOnUse"')
                return
            def frac(a, d):
                v = f.get(a, d).strip()
                m = NUM.match(v)
                if not m:
                    self.report("E", "bad-value", self.name(f), f'filter {a}="{v[:30]}" is not a number')
                    m = NUM.match(d)
                    v = d
                return float(m.group()) / (100 if v.endswith("%") else 1)
            x, y = frac("x", "-10%"), frac("y", "-10%")
            fw, fh = frac("width", "120%"), frac("height", "120%")
            room = (-x * w, -y * h, (x + fw - 1) * w, (y + fh - 1) * h)
        short = max(needx - room[0], needx - room[2], needy - room[1], needy - room[3])
        if short > 0.5:
            pad = math.ceil(max(needx, needy))
            self.report("W", "filter-clipped", where,
                        f"filter region is ~{short:.0f} units too small; glow/shadow gets a hard edge. Use "
                        f'filterUnits="userSpaceOnUse" x="{box[0] - pad:.0f}" y="{box[1] - pad:.0f}" '
                        f'width="{w + 2 * pad:.0f}" height="{h + 2 * pad:.0f}"')

    def check_document(self, root):
        for ident, el in self.ids.items():
            if local(el.tag) in ("linearGradient", "radialGradient", "filter", "clipPath", "mask", "pattern") \
                    and ident not in self.used:
                self.report("I", "unused-def", ident, "defined but never used")
        generic = [i for i in self.ids if re.fullmatch(r"(?:[a-z]|(?:linear|radial)?[Gg]rad(?:ient)?[-_]?\d*"
                                                       r"|paint\d.*|filter\d*|mask\d*|clip\d*)", i)]
        if generic:
            self.report("I", "generic-id", generic[0],
                        f"{len(generic)} generic ids will collide when several SVGs are inlined; prefix them")
        if root.get("aria-hidden") != "true" and not root.get("aria-label") \
                and not any(local(c.tag) == "title" for c in root):
            self.report("I", "no-title", "svg", "add <title> (meaningful) or aria-hidden=\"true\" (decorative)")
        nums = re.findall(r"\b(?:d|points)\s*=\s*\"([^\"]*)\"", self.text)
        all_nums = NUM.findall(" ".join(nums))
        long = sum(1 for v in all_nums if "." in v and len(v.split(".")[1]) > 3)
        if all_nums and long / len(all_nums) > 0.2:
            self.report("I", "precision", "document", "4+ decimal places add bytes, not quality; round to 2")
        if len(self.text) > 250_000:
            self.report("W", "heavy", "document", f"{len(self.text) // 1024} KB: simplify or reuse geometry")
        turbulence = sum(1 for e in root.iter() if local(e.tag) == "feTurbulence")
        if turbulence > 3:
            self.report("I", "filter-cost", "document", f"{turbulence} noise filters are slow to paint")
        tags = {local(e.tag) for e in root.iter()}
        if self.profile == "icon":
            if abs(self.vb[2] - self.vb[3]) > 1e-6:
                self.report("W", "icon-square", "svg", "icon viewBox should be square")
            if len(self.stroke_widths) > 1:
                self.report("W", "icon-stroke", "svg", f"mixed stroke widths {sorted(self.stroke_widths)}")
            extra = tags & {"filter", "linearGradient", "radialGradient", "text", "image"}
            if extra:
                self.report("W", "icon-complexity", "svg", f"UI icons should not use {sorted(extra)}")
        if self.profile == "logo":
            if "filter" in tags:
                self.report("W", "logo-filter", "svg", "a logo must survive print, embroidery and 1-color use: no filters")
            if len(self.colors) > 5:
                self.report("I", "logo-colors", "svg", f"{len(self.colors)} flat colors; most marks need 1-3")


def lint(text, profile="art"):
    """Never raises: a file that breaks the analysis is itself a finding."""
    linter = Linter(text, profile)
    try:
        return linter.run()
    except RecursionError:
        linter.report("E", "too-deep", "document", "elements are nested too deeply to analyse or render reliably")
    except (ValueError, OverflowError, ZeroDivisionError, ArithmeticError) as e:
        linter.report("E", "bad-value", "document", f"numeric value out of range: {e}")
    return linter.findings


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("files", nargs="+")
    ap.add_argument("--profile", default="art", choices=["art", "icon", "logo"])
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    failed, results = False, {}
    for path in a.files:
        try:
            with open(path, encoding="utf-8-sig") as f:
                findings = lint(f.read(), a.profile)
        except (OSError, UnicodeDecodeError) as e:
            findings = [{"severity": "E", "code": "read", "where": path, "message": str(e)}]
        results[path] = findings
        failed |= any(f["severity"] == "E" for f in findings)
        if not a.json:
            n = {s: sum(f["severity"] == s for f in findings) for s in "EWI"}
            print(f"{path}: {n['E']} errors, {n['W']} warnings, {n['I']} notes")
            for f in sorted(findings, key=lambda f: "EWI".index(f["severity"])):
                print(f"  {f['severity']} {f['code']:<18} {f['where']}: {f['message']}")
    if a.json:
        print(json.dumps(results, indent=1))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
