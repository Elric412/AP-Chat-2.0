#!/usr/bin/env python3
"""One command for the whole verification pass:  check.py art.svg [--profile icon|logo]

Lints, renders, builds the review sheet and compares engines, then lists what YOU
still have to look at. Passing this is the floor, not the finish.
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lint  # noqa: E402
import render  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("svg")
    ap.add_argument("--profile", default="art", choices=["art", "icon", "logo"])
    ap.add_argument("--sizes", help="pixel widths for the reduction strip")
    a = ap.parse_args(argv)
    lint_status = lint.main([a.svg, "--profile", a.profile])
    with open(a.svg, encoding="utf-8-sig") as f:
        svg = f.read()
    stem = os.path.splitext(a.svg)[0]
    try:
        eng = render.get_engine()
    except RuntimeError as e:
        print(f"\nNOT VISUALLY VERIFIED: {e}\nTell the user the artwork has not been rendered.")
        return lint_status or 2
    views = []
    try:
        try:
            render.raster(eng, svg, 1200).save(stem + ".png")
            views.append(stem + ".png")
            sizes = [int(v) for v in a.sizes.split(",")] if a.sizes else None
            render.sheet(eng, svg, sizes=sizes).save(stem + ".sheet.png")
            views.append(stem + ".sheet.png")
        finally:
            eng.close()
    except ImportError as e:
        print(f"\nNOT VISUALLY VERIFIED: {e} (pip install pillow)")
        return lint_status or 2
    except Exception as e:
        print(f"\nRENDER FAILED: {str(e).splitlines()[0]}")
        return 1
    try:
        _, stats = render.compare(svg)
        worst = max((pct for _, pct in stats.values()), default=0)
        if worst > 1.0:
            print(f"\nENGINES DISAGREE ({worst:.1f}% of pixels): run render.py {a.svg} --compare and view it")
        elif stats:
            print(f"\nengines agree ({', '.join(stats)} vs reference)")
    except (ImportError, RuntimeError):
        pass
    print("\nNow LOOK, in this order:")
    for v in views:
        print("  view", v)
    print(f"  then zoom every join and the focal point: render.py {a.svg} --crop x,y,w,h")
    print("Name the three worst defects before deciding it is done.")
    return lint_status


if __name__ == "__main__":
    sys.exit(main())
