#!/usr/bin/env python3
"""Diff-scoped mutation check: do your tests fail when the code you changed is wrong?

Mutates only lines added or changed since a git base (default HEAD, plus untracked files),
one small fault at a time (flip a comparison, swap and/or, nudge a constant, negate a
condition), runs your test command, and lists the mutants your tests did not catch.
A surviving mutant is either a missing test or an equivalent mutant (no behaviour change);
look at each one and decide which.

    python mutation_check.py --test "python -m pytest -q tests/test_money.py"
    python mutation_check.py --test "npm test -- money" --base main --max 60
    python mutation_check.py --test "go test ./pricing/..." --files pricing/discount.go

Works on a temporary copy of the repository (tracked + untracked, non-ignored files) so your
working tree is never touched. If the test command needs ignored paths (a local venv,
node_modules), pass --in-place; files are restored after every mutant and on exit.
Standard library only.
"""

from __future__ import annotations

import argparse
import atexit
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# (pattern, replacement) pairs; each match on a changed line yields one mutant.
COMMON: list[tuple[str, str]] = [
    (r"==", "!="), (r"!=", "=="),
    (r"(?<![<>=!-])<=", "<"), (r"(?<![<>=!-])>=", ">"),
    (r"(?<![<>=!\-])<(?![<>=])", "<="), (r"(?<![<>=!\-])>(?![<>=])", ">="),
    (r"(?<=[\w)\]]) \+ (?=[\w(\[])", " - "), (r"(?<=[\w)\]]) - (?=[\w(\[])", " + "),
    (r"(?<![\w.])(\d+)(?![\w.])", "INC"),
    (r"\bmin\(", "max("), (r"\bmax\(", "min("),
    (r"\bbreak\b", "continue"), (r"\bcontinue\b", "break"),
]
PYTHON_ONLY: list[tuple[str, str]] = [
    (r"\band\b", "or"), (r"\bor\b", "and"), (r"\bTrue\b", "False"), (r"\bFalse\b", "True"),
    (r"\bif not\b", "if"), (r"\bif (?!not\b)", "if not "),
]
C_LIKE_ONLY: list[tuple[str, str]] = [
    (r"&&", "||"), (r"\|\|", "&&"), (r"\btrue\b", "false"), (r"\bfalse\b", "true"),
]


def operators_for(path: str) -> list[tuple[str, str]]:
    return COMMON + (PYTHON_ONLY if path.endswith((".py", ".pyi")) else C_LIKE_ONLY)


TEST_FILE = re.compile(r"(^|/)(tests?|spec|__tests__)/|(^|/)test_[^/]*$|_test\.\w+$|\.test\.\w+$|\.spec\.\w+$|_spec\.\w+$")
SKIP_LINE = re.compile(r"^\s*(#|//|/\*|\*|import\b|from\b.+\bimport\b|package\b|using\b|@)")


def git(*args: str, cwd: Path) -> str:
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, check=True).stdout


def changed_lines(repo: Path, base: str, only: list[str] | None) -> dict[str, set[int]]:
    result: dict[str, set[int]] = {}
    current = None
    for line in git("diff", "-U0", "--no-color", base, "--", *(only or []), cwd=repo).splitlines():
        if line.startswith("+++ "):
            current = None if line.endswith("/dev/null") else line[6:]
        elif line.startswith("@@") and current:
            start, _, count = re.search(r"\+(\d+)(?:,(\d+))?", line).group(1, 0, 2)
            n = int(count) if count is not None else 1
            result.setdefault(current, set()).update(range(int(start), int(start) + n))
    for path in git("ls-files", "--others", "--exclude-standard", *(only or []), cwd=repo).splitlines():
        if (repo / path).is_file():
            result[path] = set(range(1, len((repo / path).read_text(errors="replace").splitlines()) + 1))
    return {p: lines for p, lines in result.items() if not TEST_FILE.search(p) and (repo / p).is_file()}


def inside_string(line: str, index: int) -> bool:
    before = line[:index]
    return before.count('"') % 2 == 1 or before.count("'") % 2 == 1


def mutants_for(path: str, text: str, lines: set[int]) -> list[tuple[str, int, str, str]]:
    out = []
    source = text.splitlines(keepends=True)
    for number in sorted(lines):
        if number > len(source):
            continue
        line = source[number - 1]
        if not line.strip() or SKIP_LINE.match(line):
            continue
        for pattern, replacement in operators_for(path):
            for match in re.finditer(pattern, line):
                if inside_string(line, match.start()):
                    continue
                new = str(int(match.group(1)) + 1) if replacement == "INC" else replacement
                mutated = line[:match.start()] + new + line[match.end():]
                if mutated != line:
                    out.append((path, number, line.rstrip("\n"), mutated))
    return out


def run_tests(command: str, cwd: Path, timeout: int) -> bool:
    try:
        return subprocess.run(command, shell=True, cwd=cwd, capture_output=True, timeout=timeout).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--test", required=True, help="command that runs the relevant tests (exit 0 = pass)")
    parser.add_argument("--base", default="HEAD", help="git revision to diff against (default HEAD)")
    parser.add_argument("--files", nargs="*", help="limit to these source files")
    parser.add_argument("--max", type=int, default=40, help="maximum mutants to run (spread across lines)")
    parser.add_argument("--timeout", type=int, default=300, help="seconds per test run")
    parser.add_argument("--in-place", action="store_true", help="mutate the working tree (restored afterwards)")
    args = parser.parse_args()

    repo = Path(git("rev-parse", "--show-toplevel", cwd=Path.cwd()).strip())
    targets = changed_lines(repo, args.base, args.files)
    if not targets:
        print("No changed non-test source lines found. Pass --base or --files.")
        return 2

    if args.in_place:
        work = repo
    else:
        work = Path(tempfile.mkdtemp(prefix="mutation-"))
        atexit.register(shutil.rmtree, work, True)
        for rel in git("ls-files", "-co", "--exclude-standard", cwd=repo).splitlines():
            src = repo / rel
            if src.is_file():
                (work / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, work / rel)

    if not run_tests(args.test, work, args.timeout):
        hint = "" if args.in_place else " (if it depends on ignored files such as a local venv, retry with --in-place)"
        print(f"Tests fail before any mutation; fix them first{hint}.")
        return 2

    all_mutants = []
    for path, lines in targets.items():
        all_mutants += mutants_for(path, (work / path).read_text(errors="replace"), lines)
    if len(all_mutants) > args.max:  # sample evenly so every changed region gets coverage
        step = len(all_mutants) / args.max
        all_mutants = [all_mutants[int(i * step)] for i in range(args.max)]

    originals = {path: (work / path).read_text(errors="replace") for path in {m[0] for m in all_mutants}}

    def restore() -> None:
        for path, text in originals.items():
            (work / path).write_text(text)

    atexit.register(restore)
    survived = []
    started = time.time()
    for index, (path, number, before, after) in enumerate(all_mutants, 1):
        source = originals[path].splitlines(keepends=True)
        source[number - 1] = after
        (work / path).write_text("".join(source))
        if run_tests(args.test, work, args.timeout):
            survived.append((path, number, before.strip(), after.strip()))
        restore()
        print(f"\r{index}/{len(all_mutants)} mutants, {len(survived)} survived", end="", file=sys.stderr, flush=True)
    print(file=sys.stderr)

    killed = len(all_mutants) - len(survived)
    print(f"Mutation score: {killed}/{len(all_mutants)} killed ({killed / len(all_mutants):.0%}) in {time.time() - started:.0f}s")
    for path, number, before, after in survived:
        print(f"  SURVIVED {path}:{number}\n    - {before}\n    + {after}")
    if survived:
        print("Each survivor is a missing assertion or an equivalent mutant. Add a test that kills it, or note why it is equivalent.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
