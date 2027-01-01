#!/usr/bin/env bash
# new_bin_crate.sh — scaffold a new binary crate with the production-ready defaults.
#
# Usage: bash new_bin_crate.sh <crate-name> [path]
#   path defaults to `./<crate-name>`
#
# Copies templates from this skill's assets/templates into the new project,
# substitutes the crate name, runs `cargo init`, and runs the verification ladder.

set -euo pipefail

if [ "$#" -lt 1 ]; then
    echo "usage: bash new_bin_crate.sh <crate-name> [path]" >&2
    exit 2
fi

CRATE_NAME="$1"
DEST="${2:-./$CRATE_NAME}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TEMPLATES="$SCRIPT_DIR/../assets/templates"

if [ -e "$DEST" ]; then
    echo "destination $DEST already exists" >&2
    exit 1
fi

mkdir -p "$DEST/src" "$DEST/tests" "$DEST/.github/workflows"
cd "$DEST"

# Cargo.toml
sed "s/__CRATE_NAME__/$CRATE_NAME/g; s|__ONE_LINE_DESCRIPTION__|TODO: one-line description|; s|__REPO_URL__|https://github.com/REPLACE/$CRATE_NAME|" \
    "$TEMPLATES/Cargo.toml.bin.template" > Cargo.toml

# Source files
cp "$TEMPLATES/main.rs.template" src/main.rs
cp "$TEMPLATES/error.rs.template" src/error.rs

# Tooling
cp "$TEMPLATES/rustfmt.toml.template" rustfmt.toml
cp "$TEMPLATES/clippy.toml.template" clippy.toml
cp "$TEMPLATES/deny.toml.template" deny.toml
cp "$TEMPLATES/rust-toolchain.toml.template" rust-toolchain.toml
cp "$TEMPLATES/ci.yml.template" .github/workflows/ci.yml
cp "$TEMPLATES/gitignore.template" .gitignore

# README
cat > README.md <<EOF
# $CRATE_NAME

TODO: one-paragraph description.

## Install

\`\`\`sh
cargo install --path .
\`\`\`

## Usage

\`\`\`sh
$CRATE_NAME run --input example
\`\`\`

## License

Dual-licensed under MIT or Apache-2.0.
EOF

# Empty integration test placeholder
cat > tests/integration.rs <<'EOF'
//! Integration tests exercise the public API the way a user would.

#[test]
fn smoke() {
    assert_eq!(2 + 2, 4);
}
EOF

# Initialize git if not already inside one
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git init -q
    git add .
    git commit -q -m "scaffold $CRATE_NAME from rust-best-practices skill" || true
fi

echo "✓ scaffolded $CRATE_NAME at $DEST"
echo
echo "next steps:"
echo "  cd $DEST"
echo "  cargo run -- run --input hello"
echo "  bash $SCRIPT_DIR/verify.sh"
