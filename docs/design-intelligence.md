# Design Intelligence Runtime

Milestone for AP-Chat: design documents are active runtime constraints, not passive documentation.

## Success criterion

An interface that AP-Chat builds with an active design system satisfies the selected system's concrete rules: palette, anti-patterns, responsive behaviour, reduced motion, focus states and accessible images. The runtime inspects the written UI files and reports violations instead of relying on the model's claim.

## Pipeline

1. **Discovery and activation** — `router.ts` detects UI tasks and surfaces; backend work resolves to nothing. Quoted and code-block mentions are ignored. Bare brand words (`cursor`, `linear`, `Apple products`) are recorded as incidental mentions and do not block generic routing or a configured default; integration references stay excluded while a configured default still applies. Cue matching uses word boundaries, so `rapid` is not read as `API`.
2. **Understanding** — `parser.ts` splits documents into role-classified sections; `knowledge.ts` derives palette, typography, layout, motion, breakpoints, anti-patterns and accessibility rules.
3. **Retrieval and composition** — `router.ts` + `context.ts` select only relevant sections within a token budget. Axis requests stay narrow and axes the user asks to keep are left out. Two systems compose as primary (layout, typography, motion, components) plus accent only on an explicit multi-system request; explicit axis assignments order the structural system first. An ambiguous two-brand exact request loads the top match and sets `needsClarification`. Official priority remains: user request > project conventions > selected system > automatic guidance > skills.
4. **Enforcement** — `constraints.ts` compiles a `DesignConstraintSet` and renders an `<implementation_constraints>` block with concrete palette values, forbidden values and required behaviours.
5. **Verification** — `verify.ts` inspects final UI artifacts written through `write_file` / `edit_file` with deterministic checks. `render.ts` adds a rendered visual pass for HTML artifacts: the page is laid out in an off-screen, script-disabled iframe at 390px and 1280px, then computed contrast, horizontal overflow, touch-target size and blank renders are measured. The agent loop gives the model one fix round for concrete findings from either pass.
6. **Developer control** — automatic/off mode, explicit selection, pinned and project defaults, global disable, per-task exclusion, and natural-language anti-targets.
7. **Continuous improvement** — `outcomes.ts` records verified outcomes per system and offers a conservative learned default for generic design tasks. Chat (browser and server) and swarm runs (browser and server) record one outcome per run from the merged UI artifacts written by their agents. Outcomes are stored separately; no `DESIGN.md` is rewritten.

## Extension Intelligence: independent Design System Resolver

`src/extensions/design-registry.ts` and `src/extensions/design-resolver.ts`
form Router B, independent from skills. The registry indexes every `design.md`
summary without rewriting documents: canonical id, display name, aliases,
filenames (`<dir>/design.md`), provenance/hash, intended products, frameworks,
and capability classification (visual language, tokens, typography/color,
layout, component specifications, code components, motion, assets, accessibility,
implementation examples). A visual-only system is never presented as an
installed component library.

- **Explicit references first.** Canonical ids, names, aliases, filenames,
  case variants and `design.md named X` resolve before semantic ranking.
  `explicit_not_found` reports a missing name clearly and substitutes nothing.
  Mention order picks the primary; a second explicit system becomes
  supplementary only with a combination cue, otherwise the request asks for a
  primary selection (`requires_primary_selection`).
- **Project-aware.** `project-context-server.ts` / `design-project-context.ts`
  inspect bounded project files (`package.json`, `design.md`, Tailwind config,
  global CSS, `index.html`) for framework, libraries, CSS variables, Tailwind
  and an existing project design. A continuation such as “add a new settings
  page to this project” preserves the project design; an explicit request for
  another system overrides it, records `projectOverride`, excludes the old
  system with `overridden_by_explicit_request`, and uses `adapt` mode with a
  non-revert directive.
- **Application modes.** `strict` (for example “Use Huly design”), `adapt`
  (project override or stack mismatch), `inspired` (“Inspired by Huly”) and
  `hybrid` (explicit combination with primary/supplementary roles).
- **Hierarchical loading.** `loadDesignSystemLevels` in `context.ts` loads
  Level 1 (overview, visual language, non-negotiables), Level 2 (task-specific
  surface sections within budget), a Level 3 on-demand manifest for omitted
  sections (`<design_resources>`) and Level 4 validation rules. Partial-axis
  requests stay narrow. Selected design blocks are mandatory prompt candidates
  on server and browser paths, so context trimming cannot drop them.
- **Conformance.** `src/extensions/design-conformance.ts` combines
  deterministic source checks with the existing rendered pass and reports
  required/applied rules, violations, adaptations, missing resources and
  unverified visual requirements. Loading a design system never yields
  `verified` on its own; without a browser render it is at most `partial`.
- **Unified plan and trace.** `src/extensions/coordinator.ts` records both
  resolvers separately in an `ExtensionPlan` / `ExtensionRoutingTrace`
  (`extensions_planned` run event); provider changes affect serialization only.
- **Frozen benchmark.** `src/test/evals/fixtures/extension-routing-benchmark.json`
  with `extension-routing-benchmark.test.ts` covers explicit Huly loading,
  aliases/case/filenames (`huly`, `HULY`, `huly/design.md`, `design.md named
  Huly`, `linear-app`), non-design mentions, project continuation, explicit
  override, abstention, backend-only and multi-system primary/supplementary
  handling, plus measured metrics and cross-provider consistency.

## Boundaries

- Verification sees files written by sandbox file tools only. Shell/`run_code` output is not covered.
- The rendered pass covers static HTML and inlined local stylesheets only. Scripts are not executed, and `.tsx`/`.jsx`/`.vue` artifacts are checked from source only. On a server without a browser the report marks the rendered pass `unavailable` and keeps the file findings; browser runs use the real layout engine.
- Outcome learning never overrides explicit selection, pins, project defaults, disabled ids or task exclusions, and ignores stale document hashes.
- Design systems constrain visual output; skills teach procedure. They are never merged.
