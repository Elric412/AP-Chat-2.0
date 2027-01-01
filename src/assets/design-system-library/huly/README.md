# Huly — Brand-Mirror Pack

> Canonical snapshot of the **Huly** marketing design system, captured for the harness's smart-gated brand-mirror substrate. Loaded **only** when a user explicitly names Huly with a hard commit verb (EXACT) or a softener verb (INSPIRED). See [`../INDEX.md §1`](../INDEX.md) for the three-tier mirror gate.

## Provenance

- **Upstream:** [`huly.io`](https://huly.io) — open-source "everything app" (project management, knowledge base, messaging, virtual office).
- **Source repo:** [`hcengineering/huly`](https://github.com/hcengineering/huly).
- **What this pack mirrors:** the public marketing surface — dark-first canvas, the warm amber voltage `#FF7A2F` deployed as a horizontal light-bloom around the primary CTA pill, the heavy modern-grotesque display type at 56–72 px, the cream off-white reset bands hosting rounded near-black feature cards, the scoped accent bands (electric-blue inside the *Sync with GitHub* section, sticky-note yellow inside the *Knowledge at Your Fingertips* section).
- **What this pack does NOT mirror:** the in-product UI of the Huly application itself, the Huly logomark/wordmark/monograms (those are trademark; signature glyphs route to `design/svg-forge` for a brief-specific equivalent), or any copy verbatim (voice yes, sentences no — see `../INDEX.md §6e`).

## License

- **Brand assets** (logos, wordmarks, monograms) belong to Hardcore Engineering Inc. — **not redistributed** in this snapshot. Brand-defining glyphs always route to `design/svg-forge`, never cloned (see `../INDEX.md §6e`).
- **Design grammar** captured here (color tokens in OKLCH, type scale, spacing, motion register, layout rhythm, anti-patterns) is documentation of publicly visible craft for educational and craft-mirroring purposes — not a redistribution of proprietary assets.
- **Huly's own source code** is licensed under the Eclipse Public License 2.0 (EPL-2.0).
- **This snapshot's prose** is MIT-licensed under the harness's top-level license.

## Last synced

- **Date:** 2026-05-10
- **Captured surfaces:** marketing landing (`huly.io`), feature bands, footer.
- **Token format:** OKLCH (translated at token emission per `../INDEX.md §6e`); raw hex preserved in front-matter for traceability.

## Files

- [`DESIGN.md`](./DESIGN.md) — full mirror pack (11 sections per `../INDEX.md §4`): voice, color, typography, spacing, surface/elevation, motion, iconography, layout grammar, signature moves, anti-patterns, the verbatim audit sentence.

## Loading rules (recap)

- **EXACT** (*"clone Huly"*, *"exactly like Huly"*, *"1:1 Huly"*): full file loads; DNA suppressed; aesthetic packs do not fire.
- **INSPIRED** (*"inspired by Huly"*, *"Huly-ish"*, *"with some Huly energy"*): anchor sections (§1, §2, §3, §6, §10, §11) load + quote verbatim; layout / iconography / story / signature-move are `invent_axes` — DNA-driven.
- **NONE** (no Huly mention, OR *"calmer than Huly"* as anchor-shadow): this file is **not loaded at all**.

The full router contract lives in [`../INDEX.md`](../INDEX.md) and [`../../orchestrator/ROUTER.md §5a–5c`](../../orchestrator/ROUTER.md).
