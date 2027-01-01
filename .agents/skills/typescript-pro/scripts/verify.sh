#!/usr/bin/env bash
# verify.sh — the closed-loop verification runner for typescript-pro.
#
# Runs typecheck, lint, cycle-check, and tests in sequence. Stops at the first
# failure so the failure signal is unambiguous. Returns 0 on full success.
#
# Usage:
#   bash scripts/verify.sh                  # all stages
#   bash scripts/verify.sh --skip-tests     # skip tests (e.g. greenfield repo)
#   bash scripts/verify.sh --typecheck-only # only tsc --noEmit
#   bash scripts/verify.sh --skip-cycle     # skip madge cycle check

set -u

SKIP_TESTS=0
TYPECHECK_ONLY=0
SKIP_CYCLE=0

for arg in "$@"; do
  case "$arg" in
    --skip-tests)     SKIP_TESTS=1 ;;
    --typecheck-only) TYPECHECK_ONLY=1 ;;
    --skip-cycle)     SKIP_CYCLE=1 ;;
    *) echo "Unknown flag: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1;36m▶ %s\033[0m\n' "$1"; }
ok()   { printf '\033[1;32m✓ %s\033[0m\n' "$1"; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$1"; exit 1; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$1"; }

PKG_MGR=""
if   [ -f pnpm-lock.yaml ]; then PKG_MGR="pnpm"
elif [ -f yarn.lock ];      then PKG_MGR="yarn"
elif [ -f bun.lockb ];      then PKG_MGR="bun"
else                             PKG_MGR="npx"
fi

run() {
  case "$PKG_MGR" in
    pnpm) pnpm exec "$@" ;;
    yarn) yarn         "$@" ;;
    bun)  bunx --bun   "$@" ;;
    npx)  npx          "$@" ;;
  esac
}

step "Type-check (tsc --noEmit)"
if run tsc --noEmit; then
  ok "TypeScript: zero errors"
else
  fail "TypeScript reported errors. Fix them before continuing."
fi

[ "$TYPECHECK_ONLY" = 1 ] && { ok "Done (typecheck-only)"; exit 0; }

step "Lint (eslint . --max-warnings=0)"
if run eslint . --max-warnings=0; then
  ok "ESLint: zero warnings"
else
  fail "ESLint reported issues. Fix them before continuing."
fi

if [ "$SKIP_CYCLE" = 1 ]; then
  warn "Skipping cycle check (per --skip-cycle)"
else
  step "Cycle check (madge --circular src/)"
  if [ -d src ]; then
    if run madge --circular src/; then
      ok "No circular dependencies"
    else
      fail "Circular dependencies detected. Break cycles per arch-acyclic-modules.md."
    fi
  else
    warn "No src/ directory — skipping cycle check"
  fi
fi

if [ "$SKIP_TESTS" = 1 ]; then
  ok "Skipping tests (per --skip-tests)"
else
  TEST_RUNNER=""
  if   [ -f vitest.config.ts ] || [ -f vitest.config.js ]; then TEST_RUNNER="vitest run"
  elif [ -f jest.config.ts ]   || [ -f jest.config.js ];   then TEST_RUNNER="jest --ci"
  fi

  if [ -n "$TEST_RUNNER" ]; then
    step "Run tests ($TEST_RUNNER)"
    # shellcheck disable=SC2086
    if run $TEST_RUNNER; then
      ok "Tests: all passed"
    else
      fail "Tests failed."
    fi
  else
    warn "No test runner detected (vitest/jest). Skipping."
  fi
fi

printf '\n\033[1;32m✓ Verification passed.\033[0m\n'
