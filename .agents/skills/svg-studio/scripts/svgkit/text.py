"""Outline text into path data so logos and artwork render identically everywhere.
Needs fontTools. Handles kerning (GPOS pair adjustment, legacy kern) and variable
font weights. Latin-style left-to-right only: for Arabic, Indic, etc. use a real
shaper (HarfBuzz) - this module raises rather than emit wrong letterforms."""
import os
import shutil
import subprocess
import unicodedata

from .core import fmt


def find_font(family, weight=400, italic=False):
    """Resolve a family to a file via fontconfig. Raises instead of silently
    substituting another family (the classic cause of 'it looked right for me')."""
    if os.path.exists(family):
        return family
    if not shutil.which("fc-match"):
        raise RuntimeError("fc-match not available: pass a font file path")
    fc_weight = {100: 0, 200: 40, 300: 50, 400: 80, 500: 100, 600: 180, 700: 200, 800: 205, 900: 210}
    q = f"{family}:weight={fc_weight.get(weight, 80)}" + (":slant=italic" if italic else "")
    out = subprocess.run(["fc-match", q, "-f", "%{family}\n%{file}"],
                         capture_output=True, text=True, check=True).stdout.split("\n")
    names = [n.strip().lower() for n in out[0].split(",")]
    if family.lower() not in names:
        raise LookupError(f"font '{family}' not installed (would fall back to '{out[0]}'). "
                          f"List with: fc-list : family")
    return out[1]


def _pair_kerns(font):
    """Return f(left_glyph, right_glyph) -> x-advance adjustment in font units."""
    lookups = []
    if "GPOS" in font:
        t = font["GPOS"].table
        wanted = set()
        for fr in (t.FeatureList.FeatureRecord if t.FeatureList else []):
            if fr.FeatureTag == "kern":
                wanted.update(fr.Feature.LookupListIndex)
        for i in sorted(wanted):
            lk = t.LookupList.Lookup[i]
            subs = []
            for st in lk.SubTable:
                if lk.LookupType == 9:
                    st = st.ExtSubTable
                if getattr(st, "LookupType", lk.LookupType) == 2 or hasattr(st, "PairSet") or hasattr(st, "Class1Record"):
                    subs.append(st)
            if subs:
                lookups.append(subs)

    def value(v):
        return (getattr(v, "XAdvance", 0) or 0) if v is not None else 0

    def from_subtable(st, a, b):
        cov = st.Coverage.glyphs
        if a not in cov:
            return None
        if st.Format == 1:
            for rec in st.PairSet[cov.index(a)].PairValueRecord:
                if rec.SecondGlyph == b:
                    return value(rec.Value1)
            return None
        c1 = st.ClassDef1.classDefs.get(a, 0)
        c2 = st.ClassDef2.classDefs.get(b, 0)
        return value(st.Class1Record[c1].Class2Record[c2].Value1)

    legacy = {}
    if not lookups and "kern" in font:
        for table in font["kern"].kernTables:
            legacy.update(getattr(table, "kernTable", {}))

    def kern(a, b):
        total = legacy.get((a, b), 0)
        for subs in lookups:
            for st in subs:
                v = from_subtable(st, a, b)
                if v is not None:
                    total += v
                    break
        return total

    return kern


class Outline:
    def __init__(self, d, width, cap_height, x_height, ascender, descender):
        self.d, self.width = d, width
        self.cap_height, self.x_height = cap_height, x_height
        self.ascender, self.descender = ascender, descender


def outline(text, family, size, x=0, y=0, weight=400, italic=False, anchor="start",
            tracking=0.0, kerning=True):
    """Convert text to a path. y is the baseline. tracking is in em (-0.02 tightens).
    Returns Outline(d, width, cap_height, x_height, ...) in user units."""
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen
    from fontTools.ttLib import TTFont

    for ch in text:
        if unicodedata.bidirectional(ch) in ("R", "AL") or unicodedata.category(ch) in ("Mn", "Mc") \
                or 0x0900 <= ord(ch) <= 0x109F:
            raise ValueError("complex script needs HarfBuzz shaping, not this outliner: %r" % ch)
    path = find_font(family, weight, italic)
    font = TTFont(path, fontNumber=0)
    location = {"wght": weight} if "fvar" in font else None
    glyphs = font.getGlyphSet(location=location) if location else font.getGlyphSet()
    cmap = font.getBestCmap()
    missing = [c for c in text if ord(c) not in cmap]
    if missing:
        raise LookupError(f"{family} has no glyph for {missing}")
    names = [cmap[ord(c)] for c in text]
    upem = font["head"].unitsPerEm
    scale = size / upem
    kern = _pair_kerns(font) if kerning else (lambda a, b: 0)
    pens, cursor = [], 0.0
    for i, g in enumerate(names):
        pens.append((g, cursor))
        cursor += glyphs[g].width
        if i + 1 < len(names):
            cursor += kern(g, names[i + 1]) + tracking * upem
    width = cursor * scale
    x0 = x - {"start": 0, "middle": width / 2, "end": width}[anchor]
    out = []
    for g, gx in pens:
        pen = SVGPathPen(glyphs, ntos=lambda v: fmt(v, 2))
        glyphs[g].draw(TransformPen(pen, (scale, 0, 0, -scale, x0 + gx * scale, y)))
        out.append(pen.getCommands())
    os2 = font["OS/2"]
    hhea = font["hhea"]
    return Outline("".join(out), width,
                   (getattr(os2, "sCapHeight", 0) or upem * 0.7) * scale,
                   (getattr(os2, "sxHeight", 0) or upem * 0.5) * scale,
                   hhea.ascent * scale, hhea.descent * scale)
