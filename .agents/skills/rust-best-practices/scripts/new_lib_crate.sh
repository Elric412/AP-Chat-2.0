#!/usr/bin/env bash
# new_lib_crate.sh — scaffold a new library crate with publish-ready defaults.
#
# Usage: bash new_lib_crate.sh <crate-name> [path]
#   path defaults to `./<crate-name>`

set -euo pipefail

if [ "$#" -lt 1 ]; then
    echo "usage: bash new_lib_crate.sh <crate-name> [path]" >&2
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

mkdir -p "$DEST/src" "$DEST/tests" "$DEST/examples" "$DEST/.github/workflows"
cd "$DEST"

# Cargo.toml
sed "s/__CRATE_NAME__/$CRATE_NAME/g; s|__ONE_LINE_DESCRIPTION__|TODO: one-line description|; s|__REPO_URL__|https://github.com/REPLACE/$CRATE_NAME|" \
    "$TEMPLATES/Cargo.toml.lib.template" > Cargo.toml

# Source files
sed "s/__CRATE_NAME__/$CRATE_NAME/g" "$TEMPLATES/lib.rs.template" > src/lib.rs
cp "$TEMPLATES/error.rs.template" src/error.rs

# Tooling
cp "$TEMPLATES/rustfmt.toml.template" rustfmt.toml
cp "$TEMPLATES/clippy.toml.template" clippy.toml
cp "$TEMPLATES/deny.toml.template" deny.toml
cp "$TEMPLATES/rust-toolchain.toml.template" rust-toolchain.toml
cp "$TEMPLATES/ci.yml.template" .github/workflows/ci.yml
cp "$TEMPLATES/gitignore.template" .gitignore

# Licenses
cat > LICENSE-MIT <<'EOF'
MIT License

Copyright (c) ...

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, ...
EOF

cat > LICENSE-APACHE <<'EOF'
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/
...
EOF

# README
cat > README.md <<EOF
# $CRATE_NAME

TODO: one-paragraph description.

## Install

\`\`\`sh
cargo add $CRATE_NAME
\`\`\`

## Quick example

\`\`\`rust
use $CRATE_NAME::*;
\`\`\`

## License

Dual-licensed under MIT or Apache-2.0.
EOF

cat > CHANGELOG.md <<EOF
# Changelog

All notable changes to this project are documented here, following Keep a Changelog.

## [Unreleased]

### Added
- Initial release.
EOF

# Empty integration test
cat > tests/integration.rs <<'EOF'
//! Integration tests use only the public API — same as downstream users.
EOF

# Empty example
cat > examples/basic.rs <<'EOF'
//! Minimum runnable example.

fn main() {
    println!("hello from the example");
}
EOF

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git init -q
    git add .
    git commit -q -m "scaffold $CRATE_NAME from rust-best-practices skill" || true
fi

echo "✓ scaffolded $CRATE_NAME at $DEST"
echo
echo "next steps:"
echo "  cd $DEST"
echo "  cargo build"
echo "  cargo doc --open"
echo "  bash $SCRIPT_DIR/verify.sh"
echo
echo "before publishing:"
echo "  fill in description, repository, keywords, categories in Cargo.toml"
echo "  flesh out lib.rs and error.rs"
echo "  bump version in Cargo.toml and CHANGELOG.md"
echo "  cargo publish --dry-run"
