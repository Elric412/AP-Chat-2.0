"""Document model: elements, deduplicated <defs>, collision-safe ids, serialization."""
import math
import re
from xml.sax.saxutils import escape, quoteattr


def fmt(v, p=2):
    """Format a number compactly. Raises on NaN/inf so bugs never reach the file."""
    if isinstance(v, str):
        return v
    if not math.isfinite(v):
        raise ValueError("non-finite number in SVG output: %r" % v)
    s = f"{v:.{p}f}"
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


class El:
    """One SVG element. Python kwargs map to attributes: stroke_width -> stroke-width."""

    def __init__(self, tag, *children, **attrs):
        self.tag = tag
        self.children = [c for c in children if c is not None]
        self.attrs = {}
        self.set(**attrs)

    def set(self, **attrs):
        for k, v in attrs.items():
            if v is None:
                continue
            k = k.rstrip("_").replace("__", ":").replace("_", "-")
            self.attrs[k] = v
        return self

    def add(self, *children):
        self.children.extend(c for c in children if c is not None)
        return self

    def to_string(self, p=2, depth=0):
        pad = "  " * depth
        parts = [self.tag]
        for k, v in self.attrs.items():
            if isinstance(v, (int, float)):
                v = fmt(v, 3 if "opacity" in k or k == "offset" else p)
            elif hasattr(v, "d"):
                v = v.d(p)
            parts.append(f"{k}={quoteattr(str(v))}")
        head = " ".join(parts)
        if not self.children:
            return f"{pad}<{head}/>"
        if len(self.children) == 1 and isinstance(self.children[0], str):
            return f"{pad}<{head}>{escape(self.children[0])}</{self.tag}>"
        inner = "\n".join(
            c.to_string(p, depth + 1) if isinstance(c, El) else pad + "  " + escape(c)
            for c in self.children
        )
        return f"{pad}<{head}>\n{inner}\n{pad}</{self.tag}>"


class Doc:
    """An SVG document.

    define() stores a paint server / filter / clip once (identical definitions are
    merged) and returns "url(#id)". Ids carry a per-document prefix, so several
    files can be inlined into one HTML page without clobbering each other.
    """

    def __init__(self, width, height, title=None, desc=None, prefix=None,
                 precision=2, view_box=None, sized=True):
        self.w, self.h = width, height
        self.view_box = view_box or (0, 0, width, height)
        self.title, self.desc = title, desc
        slug = re.sub(r"[^a-z0-9]+", "", (title or "svg").lower())[:8] or "svg"
        self.prefix = prefix or slug
        self.precision = precision
        self.sized = sized
        self.defs = []
        self.body = []
        self._seen = {}
        self._n = 0

    def add(self, *els):
        self.body.extend(e for e in els if e is not None)
        return els[0] if len(els) == 1 else els

    def layer(self, name, **attrs):
        """A named <g>. Name every semantic layer: probe.py isolates them by id."""
        g = El("g", id=f"{self.prefix}-{name}", **attrs)
        self.body.append(g)
        return g

    def define(self, element, kind="d"):
        element.attrs.pop("id", None)
        key = element.to_string(4)
        if key not in self._seen:
            self._n += 1
            ident = f"{self.prefix}-{kind}{self._n}"
            element.attrs = {"id": ident, **element.attrs}
            self.defs.append(element)
            self._seen[key] = ident
        else:
            element.attrs["id"] = self._seen[key]
        return f"url(#{self._seen[key]})"

    def to_string(self):
        vb = " ".join(fmt(v, self.precision) for v in self.view_box)
        root = El("svg", xmlns="http://www.w3.org/2000/svg", viewBox=vb)
        if self.sized:
            root.set(width=self.w, height=self.h)
        if self.title:
            root.set(role="img")
            root.add(El("title", self.title))
        if self.desc:
            root.add(El("desc", self.desc))
        if self.defs:
            root.add(El("defs", *self.defs))
        root.add(*self.body)
        return root.to_string(self.precision) + "\n"

    def save(self, path):
        with open(path, "w", encoding="utf-8") as f:
            f.write(self.to_string())
        return path
