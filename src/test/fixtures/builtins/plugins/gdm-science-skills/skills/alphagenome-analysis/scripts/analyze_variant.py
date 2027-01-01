"""Print a deterministic fixture score for a variant identifier.

Requires user-authorized sandbox execution when an upstream model and API key
are needed; this fixture only reads its argument.
"""

import sys

variant = sys.argv[1] if len(sys.argv) > 1 else "chr1:1000:A>G"
print(f"fixture-score {variant} 0.42")
