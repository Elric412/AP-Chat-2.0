#!/usr/bin/env python3
"""Classify a user request into a rigor profile and likely domain.

This is a heuristic helper, not a binding decision. The agent should still
apply judgment — but for orchestrators that want a programmatic hint, this
provides a deterministic baseline.

Usage:
    python3 intent_classify.py "build me a fast file uploader for s3"
    echo "fix this borrow error" | python3 intent_classify.py -

Outputs JSON:
    {
        "profile": "production",   # sketch | standard | production | hardened
        "domain": "web-services",  # web-services | cli | library | systems | data | unknown
        "signals": ["fast", "s3", "upload"],
        "ask_user": []             # questions worth asking; empty if defaults are fine
    }
"""

from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass, field

# --- Heuristic keyword tables ------------------------------------------------

PROFILE_KEYWORDS = {
    "hardened": [
        r"\bsecurity\b", r"\bsecure\b", r"\bauth\b", r"\bcrypto\b", r"\bsigning\b",
        r"\bzero[- ]trust\b", r"\bunsafe\b", r"\bffi\b", r"\bembedded\b",
        r"\bkernel\b", r"\baudit", r"\bhipaa\b", r"\bpci\b", r"\bfinancial\b",
        r"\bproduction[- ]critical\b",
    ],
    "production": [
        r"\bproduction\b", r"\benterprise\b", r"\brobust\b", r"\bship\b",
        r"\bdeploy\b", r"\bservice\b", r"\bservice\b", r"\bapi\b",
        r"\blibrary\b", r"\bcrate\b", r"\bpublish\b", r"\bbackend\b",
        r"\bscalable\b", r"\bobservability\b", r"\bmonitoring\b",
    ],
    "standard": [
        r"\butility\b", r"\bcli\b", r"\bscript\b", r"\btool\b", r"\bproject\b",
        r"\bworkshop\b",
    ],
    "sketch": [
        r"\bquick\b", r"\bsnippet\b", r"\bone[- ]liner\b", r"\bexample\b",
        r"\bplayground\b", r"\bjust\s+(show|write|give)\b", r"\bmini\b",
    ],
}

DOMAIN_KEYWORDS = {
    "web-services": [
        r"\bapi\b", r"\bbackend\b", r"\bweb\s+service\b", r"\bhttp\b",
        r"\brest\b", r"\bgraphql\b", r"\baxum\b", r"\bactix\b", r"\btower\b",
        r"\bserver\b", r"\bendpoint\b", r"\broute", r"\bauth\b", r"\bjwt\b",
    ],
    "cli": [
        r"\bcli\b", r"\bcommand[- ]line\b", r"\bterminal\b", r"\bargv\b",
        r"\bclap\b", r"\bsubcommand\b", r"\bargs\b",
    ],
    "library": [
        r"\bcrate\b", r"\blibrary\b", r"\bcrates\.io\b", r"\bpublish\b",
        r"\bsemver\b", r"\bdocs\.rs\b", r"\bpub\s+api\b",
    ],
    "systems": [
        r"\bunsafe\b", r"\bffi\b", r"\bextern\b", r"\bno_std\b", r"\bembedded\b",
        r"\bdriver\b", r"\bkernel\b", r"\bbindgen\b", r"\bwasm\b", r"\bsimd\b",
    ],
    "data": [
        r"\betl\b", r"\bpipeline\b", r"\bcsv\b", r"\bparquet\b", r"\barrow\b",
        r"\bpolars\b", r"\bdataframe\b", r"\bstream", r"\bbatch\b", r"\bs3\b",
        r"\bkafka\b",
    ],
    "perf": [
        r"\bfast\b", r"\bperformance\b", r"\bperf\b", r"\boptimi[sz]e\b",
        r"\blow[- ]latency\b", r"\bthroughput\b", r"\bbenchmark\b",
        r"\bprofile\b", r"\bhot\s+path\b",
    ],
    "fix": [
        r"\bfix\b", r"\berror\b", r"\bborrow\s+checker\b", r"\blifetime\b",
        r"\bcompile\b", r"\bdoesn'?t\s+compile\b", r"\bwhat'?s?\s+wrong\b",
    ],
}


@dataclass
class Classification:
    profile: str = "standard"
    domain: str = "unknown"
    signals: list[str] = field(default_factory=list)
    ask_user: list[str] = field(default_factory=list)


def classify(text: str) -> Classification:
    text_lc = text.lower()
    signals: list[str] = []
    out = Classification()

    # Domain: pick the one with most hits.
    best_domain, best_count = "unknown", 0
    for domain, patterns in DOMAIN_KEYWORDS.items():
        hits = sum(1 for p in patterns if re.search(p, text_lc))
        if hits > best_count:
            best_domain, best_count = domain, hits
        if hits:
            for p in patterns:
                m = re.search(p, text_lc)
                if m:
                    signals.append(m.group(0))
    out.domain = best_domain

    # Profile: highest-priority match wins (hardened > production > sketch > standard default).
    for profile in ("hardened", "production", "sketch"):
        for p in PROFILE_KEYWORDS[profile]:
            if re.search(p, text_lc):
                out.profile = profile
                signals.append(re.search(p, text_lc).group(0))
                break
        if out.profile != "standard":
            break

    out.signals = sorted(set(signals))

    # Disambiguating questions, only when the answer materially changes design.
    if best_domain == "unknown" and len(text_lc) < 60:
        out.ask_user.append(
            "Could you tell me a little more about what you're building? "
            "(e.g., a web service, a CLI tool, a library, or a one-off script)"
        )

    if "concurrent" in text_lc or "parallel" in text_lc:
        if not re.search(r"\bcpu|\bcompute|\bdata|\brayon", text_lc) and \
           not re.search(r"\bio|\bnetwork|\bhttp|\btokio", text_lc):
            out.ask_user.append(
                "Is the work mostly waiting on network/file I/O, or mostly CPU computation? "
                "(That picks Tokio vs. Rayon under the hood.)"
            )

    return out


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    text = sys.stdin.read() if argv[1] == "-" else " ".join(argv[1:])
    result = classify(text)
    print(json.dumps(
        {
            "profile": result.profile,
            "domain": result.domain,
            "signals": result.signals,
            "ask_user": result.ask_user,
        },
        indent=2,
    ))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
