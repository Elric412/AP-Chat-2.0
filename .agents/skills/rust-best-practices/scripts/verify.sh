#!/usr/bin/env bash
# verify.sh — the full verification ladder.
# Run from the project root. Stops at the first failure.
#
# Usage:
#   bash verify.sh                  # standard ladder
#   bash verify.sh --with-miri      # also run miri (for unsafe-containing crates)
#   bash verify.sh --with-bench     # also run benchmarks
#   bash verify.sh --quick          # skip audit/deny (faster inner loop)

set -euo pipefail

WITH_MIRI=0
WITH_BENCH=0
QUICK=0

for arg in "$@"; do
    case "$arg" in
        --with-miri)  WITH_MIRI=1 ;;
        --with-bench) WITH_BENCH=1 ;;
        --quick)      QUICK=1 ;;
        -h|--help)
            sed -n '2,11p' "$0"
            exit 0
            ;;
        *)
            echo "unknown option: $arg" >&2
            exit 2
            ;;
    esac
done

# Pretty step header.
step() {
    printf '\n\033[1;36m== %s ==\033[0m\n' "$1"
}

ok() {
    printf '\033[1;32m✓ %s\033[0m\n' "$1"
}

step "cargo fmt --check"
cargo fmt --all --check
ok "formatting"

step "cargo check (all targets, all features)"
cargo check --all-targets --all-features --locked
ok "check"

step "cargo clippy -D warnings"
cargo clippy --all-targets --all-features --locked -- -D warnings
ok "clippy"

step "cargo test (all features)"
cargo test --all-features --locked --no-fail-fast
ok "tests"

step "cargo test (no default features)"
cargo test --no-default-features --locked --no-fail-fast || true   # informational
ok "no-default-features (informational)"

step "cargo doc --no-deps"
RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --all-features --locked
ok "docs"

if [ "$QUICK" -eq 0 ]; then
    if command -v cargo-audit >/dev/null 2>&1; then
        step "cargo audit"
        cargo audit
        ok "audit"
    else
        echo "skipping cargo audit (not installed; \`cargo install cargo-audit --locked\`)"
    fi

    if command -v cargo-deny >/dev/null 2>&1; then
        step "cargo deny check"
        cargo deny check
        ok "deny"
    else
        echo "skipping cargo deny (not installed; \`cargo install cargo-deny --locked\`)"
    fi
fi

if [ "$WITH_MIRI" -eq 1 ]; then
    step "cargo +nightly miri test"
    cargo +nightly miri test
    ok "miri"
fi

if [ "$WITH_BENCH" -eq 1 ]; then
    step "cargo bench"
    cargo bench
    ok "bench"
fi

printf '\n\033[1;32mAll verification steps passed.\033[0m\n'
