"""svgkit: compile SVG from a scene program instead of hand-typing coordinates.

Stdlib only (text outlining additionally needs fontTools).

    import sys; sys.path.insert(0, "<skill>/scripts")
    from svgkit import Doc, Path, shapes, color, fx, space, text
"""
from .core import Doc, El, fmt
from .path import Path
from . import path as shapes
from . import color, fx, space, text

__all__ = ["Doc", "El", "fmt", "Path", "shapes", "color", "fx", "space", "text"]
