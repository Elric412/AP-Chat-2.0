#!/usr/bin/env bash
# quick_audit.sh — fast sanity sweep of a Rust project.
#
# Runs the cheap-and-fast subset of the verification ladder:
# fmt --check, check, clippy. Skips test/doc/audit/deny because those are slower.
#
# Use this as the inner-loop check before commits. For the full ladder, run verify.sh.
#
# Usage:
#   bash quick_audit.sh           # current project
#   bash quick_audit.sh path/to   # specific project
#
# Exits non-zero on the first failure.

set -euo pipefail

PROJECT="${1:-.}"
cd "$PROJECT"

step() { printf '\n\033[1;36m== %s ==\033[0m\n' "$1"; }
ok()   { printf '\033[1;32m✓ %s\033[0m\n' "$1"; }

step "cargo fmt --check"
cargo fmt --all --check
ok "formatting"

step "cargo check (all targets, all features)"
cargo check --all-targets --all-features
ok "check"

step "cargo clippy -D warnings"
cargo clippy --all-targets --all-features -- -D warnings
ok "clippy"

# Heuristic: if there are unsafe blocks, run the safety_audit script.
# It's fast (just grep) and catches missing SAFETY comments.
if grep -rq --include="*.rs" "^[[:space:]]*unsafe[[:space:]]*{" src/ 2>/dev/null \
   || grep -rq --include="*.rs" "^[[:space:]]*unsafe[[:space:]]*fn" src/ 2>/dev/null; then
    step "safety_audit (unsafe blocks)"
    SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
    bash "$SCRIPT_DIR/safety_audit.sh" src
    ok "safety audit"
fi

printf '\n\033[1;32mQuick audit passed.\033[0m\n'
printf 'For the full ladder (test, doc, audit, deny), run: bash scripts/verify.sh\n'
