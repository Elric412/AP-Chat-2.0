#!/usr/bin/env python3
"""Honest timing for performance claims. Standard library only.

compare: run commands interleaved (A B A B ...) after warm-up, report median and spread,
         and the ratio of medians against the first command.
    python measure.py compare --runs 10 "python old_bench.py" "python new_bench.py"

scale:   time one command at growing input sizes ({n} is substituted) and estimate the
         empirical complexity exponent from the log-log slope (1 ~ linear, 2 ~ quadratic).
    python measure.py scale --sizes 1000 2000 4000 8000 "python -c 'import m; m.run({n})'"

Timings include process start-up; keep each run well above ~50 ms (or loop inside the
command) so start-up noise does not dominate.
"""

from __future__ import annotations

import argparse
import math
import statistics
import subprocess
import sys
import time


def time_once(command: str) -> float:
    started = time.perf_counter()
    proc = subprocess.run(command, shell=True, capture_output=True)
    elapsed = time.perf_counter() - started
    if proc.returncode != 0:
        sys.exit(f"command failed ({proc.returncode}): {command}\n{proc.stderr.decode(errors='replace')[-2000:]}")
    return elapsed


def summarize(samples: list[float]) -> str:
    ordered = sorted(samples)
    p90 = ordered[min(len(ordered) - 1, math.ceil(0.9 * len(ordered)) - 1)]
    return f"median {statistics.median(ordered) * 1000:9.1f} ms   min {ordered[0] * 1000:9.1f}   p90 {p90 * 1000:9.1f}"


def compare(commands: list[str], runs: int, warmup: int) -> None:
    for command in commands:
        for _ in range(warmup):
            time_once(command)
    samples: dict[str, list[float]] = {c: [] for c in commands}
    for _ in range(runs):
        for command in commands:
            samples[command].append(time_once(command))
    baseline = statistics.median(samples[commands[0]])
    for label, command in zip("ABCDEFGH", commands):
        s = samples[command]
        print(f"{label}: {summarize(s)}   x{baseline / statistics.median(s):5.2f} vs A   {command}")
    if len(commands) == 2:
        a, b = (sorted(samples[c]) for c in commands)
        overlap = not (a[-1] < b[0] or b[-1] < a[0])
        print("Ranges overlap: the difference may be noise; add runs or enlarge the workload." if overlap
              else "Ranges do not overlap.")


def scale(command: str, sizes: list[int], runs: int) -> None:
    medians = []
    for n in sizes:
        cmd = command.replace("{n}", str(n))
        time_once(cmd)  # warm-up
        median = statistics.median(time_once(cmd) for _ in range(runs))
        medians.append(median)
        ratio = "" if len(medians) == 1 else f"   x{median / medians[-2]:.2f} vs previous"
        print(f"n={n:>12}: {median * 1000:10.1f} ms{ratio}")
    xs, ys = [math.log(n) for n in sizes], [math.log(t) for t in medians]
    mx, my = statistics.fmean(xs), statistics.fmean(ys)
    slope = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sum((x - mx) ** 2 for x in xs)
    tail = math.log(medians[-1] / medians[-2]) / math.log(sizes[-1] / sizes[-2])
    print(f"Empirical exponent ~ {slope:.2f} over all sizes, {tail:.2f} between the two largest "
          "(1 ~ linear or n log n, 2 ~ quadratic, 3 ~ cubic; trust the largest sizes most)")
    if min(medians) < 0.05:
        print("Warning: some runs are under 50 ms; start-up overhead flattens the slope. Use larger sizes.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="mode", required=True)
    c = sub.add_parser("compare")
    c.add_argument("commands", nargs="+")
    c.add_argument("--runs", type=int, default=10)
    c.add_argument("--warmup", type=int, default=1)
    s = sub.add_parser("scale")
    s.add_argument("command")
    s.add_argument("--sizes", nargs="+", type=int, required=True)
    s.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()
    if args.mode == "compare":
        compare(args.commands, args.runs, args.warmup)
    else:
        scale(args.command, args.sizes, args.runs)


if __name__ == "__main__":
    main()
