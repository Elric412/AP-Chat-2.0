---
name: AlphaGenome Variant Analysis
description: Interpret non-coding genomic variants with AlphaGenome-style scores, reference notes and an explicit execution workflow.
license: Apache-2.0
version: 1.2.0
category: analysis
tags: [genomics, variants, science]
---

# AlphaGenome Variant Analysis

Use this skill when the user asks to score or interpret a non-coding variant.

1. Read [the method notes](references/methods.md) before interpreting any score.
2. Confirm the required inputs and prerequisites with the user.
3. Run `scripts/analyze_variant.py` only after sandbox execution is authorized.
4. Report scores with their reference build and cite the method section used.

Companion assets: `assets/model_card.txt`.
