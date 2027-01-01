# Baseline and verification record

Environment used: Node **24.22.1**, npm 11.19.1, Linux x64 (2 vCPU).

## Measured on `main` before this pass (2026-11-28)

| Check | Before |
|---|---|
| `npm ci` from a clean clone | **failed** — `EUSAGE: package.json and package-lock.json are not in sync` (`@google/genai@2.18.0` vs `^3.6.1`, and `d3` / `jszip` / `motion` / `node-unrar-js` + types missing) |
| CI (`.github/workflows/oqr-ci.yml`) | **red at step 1** — it runs `npm ci` on Node **20**, while `engines` requires ≥22.13 and the server loads `node:sqlite` |
| `npm run typecheck` | 0 errors |
| `npm run lint` | 0 problems |
| `npm run lint:design` | **278 problems** across 20 stylesheets |
| `npm test` | 1616 passed, 3 skipped, **456 s** |
| `npm run build` | passed, entry chunk **1,170 kB** (347 kB gzip), >500 kB warning |
| dev server `GET /api/health` | 200, `durableRuns: true` |

Notes recorded while measuring: `docs/plans/baseline.md` and `PLAN.md` both still
described older runs (1423 passed / 4 failed, and 21 jsdom failures). Those
numbers no longer reproduce; the suite was already green before this pass.

## After this pass (2026-11-28)

| Check | After |
|---|---|
| `npm ci` from a clean clone | **passes** (lockfile regenerated against `package.json`; 812 packages) |
| CI | Node **22.13.0**, `npm ci`, typecheck, lint, design, coverage and build |
| `npm run typecheck` | 0 errors |
| `npm run lint` | 0 problems |
| `npm run lint:design` | **0 problems** (80 stylesheets, 333 tokens) |
| `npm test` | **1619 passed, 3 skipped, 212 s** (53% faster) |
| Coverage (core set) | 72.9% statements/lines, 75.4% branches, 73.6% functions |
| `npm run build` | passed, entry chunk **634 kB** (185 kB gzip) |

### What changed, and why it was measurable

- **Install/CI.** The lockfile was regenerated; CI now uses the engine version
  the project declares. `npm ci` is the reproducibility check, so it being green
  is what makes every later claim on this page repeatable.
- **Design system.** The guard had two false-positive classes: it treated
  token-derived colours (`hsl(var(--foreground) / 0.06)`) as literals, and it
  required a global definition for properties set from TSX at runtime (`--m`,
  `--p`, Radix's `--radix-*`). Both are fixed in `scripts/check-design-system.mjs`.
  The remaining 272 real violations were moved onto the existing type, radius,
  layer and colour scales; one token (`--shadow-drawer`) was added because three
  drawers shared a shadow with no token.
- **Test loop.** The suite is split into Vitest projects: `unit` (node) for logic
  and `dom` (jsdom) for anything that renders or touches storage, with a
  `// @vitest-environment jsdom` docblock on the `*.test.ts` suites that need it.
  Environment setup fell from 213 s to 54 s.
- **Coverage.** The include list now covers the execution kernel, adapters,
  session log, plugin host, tools registry, engine and the Palimpsest core —
  instead of `src/lib` alone (6.5k of 204k LOC). The floor is the measured value.
- **Fail-soft paths.** Memory, compaction and storage failures now go through
  `src/lib/degradation.ts`: recorded in the bounded error log and announced once
  per feature per session instead of being a `console.warn` nobody reads. Two
  test mocks were missing `getPalimpsestState` / `putPalimpsestState`, which is
  why the recall path threw inside a swallowed catch and still passed.
- **First paint.** `SettingsPage` and the four chat drawers/modals are loaded on
  first use; the entry chunk halved.

## Pre-existing failures

There are none in this run. The four failures recorded in the earlier version of
this file (`gemini-native-and-skills`, `system-prompt`, `whirl-composer`) pass
now; run `npm test` to reproduce.
