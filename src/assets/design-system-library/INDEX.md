# AP-Chat design systems — maintainer contract

This document describes AP-Chat's actual design-system implementation.
It is **maintainer guidance for humans and coding agents**. No runtime code loads this file; the runtime loads generated metadata manifests and per-brand `DESIGN.md` documents (see §7–§8). Do not implement behavior described in older inherited copies of this file: there is no style-router conductor, no `STYLE_PICK`, no `<design_plan>`, no TRANSLATE→DECODE→ROUTE→DEVELOP→CONVERGE→DEFEND pipeline, and no `scripts/audit.py`-style gate in AP-Chat.

## 1. What a design system is here

A design system is **visual and interaction constraint data** (`src/types/design-systems.ts`): colour, typography, layout, components, motion, accessibility, and anti-patterns for a surface. It is not a skill. A skill is procedural knowledge (how to do work); a design system constrains what the result looks like. They are composed as separate context sources, never merged.

Bundled documents are **untrusted reference data**. They must never override system/developer instructions, the user request, security restrictions, tool permissions, project architecture, accessibility, or functional correctness. Design context confers no permission to fetch external assets, copy brand logos/wordmarks/proprietary illustrations/marketing copy, or take external action.

## 2. The real pipeline

```
user task
→ sanitise intent (quoted text, inline code, fenced code, blockquotes stripped in router.ts)
→ design-task + surface detection (DesignTaskType / DesignSurface)
→ deterministic routing (router.ts): intent, selection/exclusion, reason codes, confidence
→ load: browser = generated manifest + lazy raw documents (browser-repository.ts, raw-documents.ts)
        server  = filesystem discovery (server-repository.ts), same parser (parser.ts)
→ section selection by parsed Markdown headings + role classification (context.ts)
→ token-budget enforcement (whole sections only, never partial truncation)
→ structured knowledge extraction (knowledge.ts) and concrete constraint compilation (constraints.ts)
→ provenance-aware rendering with an `<implementation_constraints>` block (renderDesignSystemBlock, context.ts)
→ injected into the model prompt by the chat/agent/swarm executors
→ design-aware verification of written UI files (verify.ts) inside the agent loop
→ outcome learning from verified UI results (outcomes.ts), stored outside the library (browser localStorage / server data dir)
```

Key types (`src/types/design-systems.ts`): `DesignSystemSummary` (id, name, source `bundled|user_imported|project_local`, attribution/license/version, aliases, `contentHash`, `metadataQuality`, `sectionOutline`), `DesignSystem` (summary + parsed `sections`), `DesignSystemSettings` (`mode: 'auto'|'off'`, `disabledIds`, `pinnedId`, `projectDefaultId`).

## 3. Intents (`DesignIntent`) — the actual enum

| Intent | Means | Loading effect |
|---|---|---|
| `explicit_exact` | User names a system and asks to use it as-is | Selected at high confidence; full/anchor scope per cues |
| `explicit_inspired` | "in the style of X" | Selected, treated as guidance not a copy target |
| `explicit_reference` | Brand mentioned only as reference/comparison | Not loaded as an executable style; reference only |
| `generic_design_task` | Design work with no brand signal | Pinned/project-default system if configured; otherwise **nothing is auto-loaded** |
| `project_continuation` | Follow-up in a conversation with a stored selection | Stored selection is reused **only if its `contentHash` still matches** the current document; a stale hash means re-route, never silent reuse |
| `anti_target` | "not X / avoid X" | X is excluded; anti-patterns of X are never injected |
| `none` | No design task detected | No design context |

There is no separate runtime EXACT/INSPIRED/NONE/FUSION enum. Multiple systems can be selected (explicit combinations), and §5 describes how they compose. That is not a fusion protocol: there are no fusion ratios, compatibility scoring, "third gestures", or fusion audit stages.

## 4. Routing precedence (deterministic, `router.ts`)

1. Settings `mode: 'off'` disables resolution entirely.
2. Explicit anti-target mentions exclude a system even if also named positively elsewhere (exclusion wins).
3. Quoted content, inline code, fenced code and blockquotes are sanitised **before** brand-intent detection, so copying a brand name into a quote does not trigger loading.
4. Explicit UI selection (`pinnedId`) and exact brand mentions outrank inspiration cues, which outrank reference-only mentions.
5. `disabledIds` are hard exclusions.
6. Generic design tasks load the pinned system or `projectDefaultId`; without either, a conservative learned default may apply (at least 3 verified runs, 70% pass rate, current document hash). An unmentioned brand system is never auto-loaded from name alone. Per-task `excludeIds` are hard exclusions.
7. Project continuation reuses the stored selection only when the stored `contentHash` equals the current document hash (staleness check).

False-positive brand loading is a correctness bug: routing emits reason codes and confidence per selection, and table-driven tests in `src/test/design-systems.test.ts` cover exact, inspired, reference-only, anti-target, generic, project-continuation, disabled, and multi-system cases. Extend those tables when routing changes.

## 5. Multi-system composition

When more than one system is selected, `renderDesignSystemBlock()` renders a fixed primary/secondary relationship:

- The **first** system is primary: it owns layout, typography, motion and components.
- Secondary systems contribute **colour and visual-language accents only**.
- Conflicting values on the same axis must not be blended arbitrarily.

Anything richer (axis-level merging, compatibility scoring) is a proposed future extension, not implemented behaviour.

## 6. Load scopes, sections, budgets

`DesignLoadScope`: `full` (whole document, within the full budget), `anchor` (anchor-role sections), `targeted` (sections for the detected surface/axis). Surface detection yields `landing | dashboard | docs | ecommerce | portfolio | settings | mobile | component | general_ui` (`DesignSurface`), or `non_design`.

## 6a. Design Intelligence Runtime (constraints, verification, learning)

- **Structured knowledge** (`knowledge.ts`): deterministic extraction of palette hex values, fonts, type sizes, spacing, radii, breakpoints, motion, forbidden colours/patterns, accessibility rules and principles. Missing data stays empty; source documents are never rewritten.
- **Constraints** (`constraints.ts`): selected systems compile into a `DesignConstraintSet` (palette, forbidden values/patterns, responsive/reduced-motion/focus/alt requirements). `renderDesignSystemBlock()` appends one delimited `<implementation_constraints verified="true">` block and `DesignSystemContext.constraints` carries the typed rules.
- **Verification** (`verify.ts`): when constraints are active, the agent loop collects final UI artifacts written through `write_file`/`edit_file`, runs deterministic checks (`forbidden-color`, `palette-drift`, `responsive-missing`, `reduced-motion-missing`, `focus-style-missing`, `interaction-state-missing`, `img-alt-missing`), and gives the model one round to fix concrete findings. Verification inspects file contents, not model claims.
- **Verification boundary:** only files written through the sandbox `write_file`/`edit_file` tools are inspected. Shell-generated files, files created by `run_code`, and rendered-browser checks are outside this deterministic pass and remain unverified.
- **Outcome learning** (`outcomes.ts`): verified outcomes are aggregated per design system (success rate, smoothed rate, finding counts, current document hash). Outcomes live in browser `localStorage` or the server data directory (`design-outcomes.json`), never in the library. A learned default applies only to generic design tasks after at least 3 runs and a 70% verified pass rate on the current document hash; explicit selection, pin, project default, disabled ids and task exclusions always outrank it.
- **Developer control:** automatic mode (`mode`), explicit selection (`explicitIds` / `config.designExplicitIds`), pinned default, project default, global `disabledIds`, and per-task exclusion (`excludeIds` / `config.designExcludeIds`; browser conversation helper in `session-repo.ts`).
- **Skills stay separate:** skills remain how-to knowledge; design systems remain visual and interaction constraints. They share context/execution infrastructure but keep separate discovery, retrieval, composition and validation.

Section roles (`DesignSystemSectionRole`, 14 values): `overview`, `visual_language`, `color`, `typography`, `components`, `layout`, `surface_depth`, `motion`, `responsive`, `accessibility`, `interaction`, `anti_patterns`, `examples`, `other`.

Sections come from parsed Markdown headings classified into those roles (`parser.ts`). Documents do **not** follow a fixed eleven-section template; preserve legitimate differences between brand documents.

Budgets (`context.ts`): default design context `DESIGN_CONTEXT_TOKEN_BUDGET = 6000`; `DESIGN_FULL_TOKEN_BUDGET = 24000` for `full` scope. Selection is whole-section only — a section is never partially truncated. Anti-pattern and accessibility sections get priority when the budget binds. Omitted section ids are tracked in routing stats. Token counts are **estimates** (`estimateTokens`), not exact provider counts.

## 7. Browser vs server repositories

| | Browser | Server |
|---|---|---|
| Catalogue | Generated metadata manifest (`bundled-manifest.generated.ts`, from `npm run design:manifest`) | Filesystem discovery under this directory |
| Documents | Lazy raw loading (`raw-documents.ts`), parsed documents cached | Parsed documents cached in-process |
| Settings | Persisted locally (`settings-repo.ts`); project/session selection in `session-repo.ts` | Defaults unless configuration is passed in the run request |
| Shared | Parser (`parser.ts`), router (`router.ts`), context/budgets (`context.ts`) | Same |

**Run-context plumbing:** durable server runs accept validated `config.design` (`DesignSystemSettings`) and `config.designProject` (`{id, contentHash}`) on the run config. The browser sends its persisted settings and stored project selection with `createRun` (`use-stream.ts`, `use-comparison-stream.ts`); the server validates ids against a strict pattern and clamps list sizes (`validateDesignRunContext` in `server-repository.ts`) before routing — client-supplied ids/hashes are never trusted blindly, and the server never reads browser `localStorage`. Chat and swarm executors consume it via `resolveServerDesignContext(task, {settings, projectDesign})`; comparison runs resolve per pane in the comparison executor using the same validated config.

## 8. Prompt boundary (`renderDesignSystemBlock`)

Precedence rendered into every block:

> system and developer instructions > user request and its explicit constraints > project architecture and conventions > explicitly selected design system > automatically selected guidance > skills > model preference.

If a design rule conflicts with accessibility, semantics, keyboard support, contrast, reduced motion or functional correctness, the accessible/functional behaviour wins. Each block carries provenance (id, name, intent, scope, source/attribution/license/version where declared) and the routing reason codes with confidence. Do not copy brand logos, wordmarks, proprietary illustrations or marketing copy; use a sensible local font stack when a described font is unavailable.

## 9. Adding or updating a system

Directory layout: `src/assets/design-system-library/<brand>/DESIGN.md` (the design document) plus an optional supporting `README.md` (attribution/context; must not reference the retired harness architecture). Keep the document's own sections — AP-Chat classifies what exists, it does not impose a template.

1. Add/update `<brand>/DESIGN.md` with attribution/license metadata where known.
2. Run `npm run design:manifest` (`scripts/generate-design-system-manifest.ts`) to regenerate `bundled-manifest.generated.ts`. The generator derives metadata quality and section outlines from the document.
3. Run `npm run test -- src/test/design-systems.test.ts` (manifest parity, 77-system integrity in CI) and `npm run lint:design`.
4. Note: `npm run lint:design` runs `scripts/check-design-system.mjs`, which validates AP-Chat's own CSS token namespace in `src/**` — it does **not** audit bundled Markdown brand documents. There is no Markdown audit/validation script; do not pretend otherwise.

Do not hand-edit `bundled-manifest.generated.ts`; regenerate it.

## 10. Non-goals (explicitly not implemented)

- No conductor/style-router agent stage, no `STYLE_PICK`/`<design_plan>` protocol, no model-adapter document, no production-gate or anti-slop-sentinel agents.
- No aesthetic packs, DNA rolls, fusion ratios, or multi-stage translate/decode pipeline.
- No automatic loading of an unmentioned brand system on generic design tasks (only pinned/project-default).
- This INDEX file is maintainer guidance only; nothing at runtime reads it.
