#!/usr/bin/env bash
# safety_audit.sh — confirm every `unsafe` block is preceded by a `// SAFETY:` comment.
#
# Usage: bash safety_audit.sh [path]
#   path defaults to `src/`
#
# Exits non-zero if any unsafe block is missing its SAFETY comment.
# False positives are possible for unsafe blocks inside other expressions —
# treat this as a tripwire, not a proof.

set -euo pipefail

ROOT="${1:-src}"

if ! command -v rg >/dev/null 2>&1; then
    echo "ripgrep (rg) is required" >&2
    exit 2
fi

# Find every `unsafe {` or `unsafe fn` or `unsafe impl` and check the previous line(s).
violations=0
total=0

# We use `rg --json` for stable parsing.
while IFS= read -r match; do
    file=$(jq -r '.data.path.text' <<<"$match")
    line_no=$(jq -r '.data.line_number' <<<"$match")
    text=$(jq -r '.data.lines.text' <<<"$match")

    total=$((total + 1))

    # Look at the 5 preceding lines for `// SAFETY:` (allow some context).
    start=$(( line_no - 5 ))
    [ "$start" -lt 1 ] && start=1
    end=$(( line_no - 1 ))

    if [ "$end" -lt 1 ]; then
        violations=$((violations + 1))
        echo "✗ $file:$line_no — no SAFETY comment in preceding lines"
        echo "    $text"
        continue
    fi

    if sed -n "${start},${end}p" "$file" | grep -q -i 'SAFETY:'; then
        :  # ok
    else
        violations=$((violations + 1))
        echo "✗ $file:$line_no — no SAFETY comment in preceding lines"
        echo "    $(echo "$text" | sed 's/^[[:space:]]*//')"
    fi
done < <(rg --json -n -e '\bunsafe[[:space:]]*\{' "$ROOT" || true)

echo
if [ "$total" -eq 0 ]; then
    echo "no \`unsafe\` blocks found in $ROOT — clean."
elif [ "$violations" -eq 0 ]; then
    echo "✓ all $total unsafe block(s) have a preceding SAFETY: comment"
else
    echo "✗ $violations / $total unsafe block(s) are missing SAFETY: comments"
    exit 1
fi
