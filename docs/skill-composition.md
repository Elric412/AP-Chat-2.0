# Skill composition

How ap-chat turns the skill library into composable capabilities: zero, one or
several skills selected for one task, ordered, conflict-checked and loaded under
a context budget.

## Where skills live

`.agents/skills/<name>/SKILL.md` is the single source of truth.

- `src/server/skills/loader.ts` discovers every directory, parses the
  frontmatter, validates that every referenced companion file exists, and loads
  text resources. A skill with a missing required resource is reported and never
  selected.
- `src/constants/imported-skills.ts` imports the same `SKILL.md` bodies at build
  time (`?raw`) so the browser catalog cannot drift from the disk library.
  Companion files stay on disk and are read through `read_skill_file` or
  `/api/skills/:id/file`.
- `src/constants/skill-composition.ts` is an overlay, not a second registry: it
  attaches optional composition metadata to a skill by stable id. A skill
  without an entry composes from its name, description and tags exactly as
  before.

## Metadata (all fields optional)

`src/types/skills.ts` defines `SkillCompositionMeta`:

| Field | Meaning |
| --- | --- |
| `taskCategories` | task categories the skill is written for |
| `activation` | phrases that signal real applicability |
| `phase` | `analysis`, `implementation` or `verification` |
| `follows` / `precedes` | declared dependencies, used for ordering |
| `relatedSkills` | complementary skills (reported as overlaps) |
| `conflictsWith` | skills that cannot be applied in the same task |
| `overlaps` | skills that share some rules but stay compatible |
| `resolutions` | topic-level precedence notes for overlapping skills |
| `requiresCapabilities` | e.g. `sandbox`, `web_search`; gated by the run |
| `autoSelect` | `always`, `agent` (planning work only) or `explicit` |
| `contextCostTokens` | optional declared instruction cost |
| `compositionHints` | facts worth carrying when composed with others |

Metadata is only written where it was read from the skill's actual contents —
the five imported skills, not every skill.

## Selection

`composeSkills()` in `src/engine/skill-composer.ts` is the only selection path.
It runs over the existing library; it does not discover, store or load skills.

1. Eligibility: enabled, resources resolve, required capabilities available,
   `autoSelect` permits the mode, not excluded by the user.
2. Relevance: the lexical score from `scoreSkillsForTask()` plus a signal weight
   (activation phrase +4, distinctive name token +3, phrase tag +2).
   Description-only overlap never activates a skill. Generic action words in a
   skill name (`code`, `review`, `design`) are not signals, curated activation
   cues are authoritative over coarse tags, and singular/plural or inflected
   cues match (`vulnerability` matches `vulnerabilities`). A skill that needs
   a missing resource is omitted before candidates are ranked.
3. Explicit requests: an `@mention`, a UI pin or a router suggestion always
   qualifies. Chat passes `@mentioned` ids into the same composer, so they keep
   their ordering, conflict and token-budget rules; Swarm route candidates
   never include disabled, excluded or broken skills.
4. Conflicts: a hard `conflictsWith` keeps the higher-relevance skill and
   records the decision; a soft `resolutions` note keeps both and states which
   rule wins for that topic.
5. Cap and budget: at most `maxSkills` (default 3), then instruction bodies are
   counted against `tokenBudget` (default 32k). An explicit skill is never
   dropped for budget; the plan reports `budgetOverflow` instead.
6. Ordering: a topological sort over `follows`/`precedes`, with
   analysis → implementation → verification as the tiebreak. A dependency cycle
   is reported (`dependencyCycle`) and falls back to phase order.

The result is a `SkillCompositionPlan`: ordered selections with reasons, the
score table, conflicts, overlaps, omissions with reasons, shared resources, the
token estimate, and a one-line `reasoning`.

## Injection

`renderSkillCompositionDirectives(plan)` produces a short prompt section that
names the skills in order, states the precedence model, lists any conflict
resolutions and shared resources, and tells the model not to reload a skill that
is already in context. Each skill's instructions stay in their own
`<skill name="…">` block, so attribution survives composition.

`renderSkillBlock()` appends those directives in both modes:

- **progressive** (default): the catalog is published, bodies are fetched with
  `load_skill`, several in one turn when needed.
- **inline**: the selected bodies are inlined, then the directives.

`load_skill` returns instructions and the file manifest always; companion
resources are budgeted (`selectSkillResourcesForLoad`, 24 KB) with the rest
listed in `<resources_not_inlined>` for `read_skill_file`.

## Precedence

Fixed, and stated to the model:

```
system and developer instructions
> the user request and its explicit constraints
> app security, execution and permission policy
> project and repository conventions
> selected skill instructions (reconciled by applicability and dependencies)
> general model preference
```

A skill cannot grant permissions, change safety rules or authorize a tool. One
conflicting rule never discards a whole skill; the plan keeps the
non-conflicting guidance and records the precedence.

## Runtime surfaces

- **Chat**: `selectSkills()` in the server executor composes with the run's
  actual capabilities; small talk selects nothing.
- **Agent**: the same composer runs with `mode: 'agent'`, which also admits
  planning-only skills, and the selection is reused across the run.
- **Research**: composed through the same executor; skill text stays untrusted
  reference material and never overrides evidence requirements.
- **Swarm**: `SkillRouter` composes per node (heuristic or LLM, both capped at
  three). Different nodes get different combinations, and
  `buildSystemPrompt` renders each assigned skill in its own block.

Provider adapters are untouched: the composition layer works on skill content,
not on provider-specific prompt or tool-call formats.

## Skill Intelligence Router

`src/extensions/skill-intelligence.ts` is Router A of the Extension
Intelligence Coordinator. It wraps composition with deterministic routing and
returns both the `SkillCompositionPlan` and a structured `SkillRoutingDecision`:

1. **Explicit invocation is authoritative.** `/name`, `@name`, `$name`,
   `--skill "name"`, `/skill:name` and “use the X skill” resolve the exact
   skill (aliases and namespaces included). An unavailable explicit name is
   reported as `explicit-skill-not-found`; it is never replaced by a similar
   skill. `disable-model-invocation` and metadata `autoSelect: 'explicit'` make
   a skill manual-only: automatic routing skips it, explicit invocation works.
2. **`skills use ... --skill` is command execution.** Such a CLI request is
   detected before skill retrieval, selects nothing local, suppresses the
   catalogue in the prompt, records `commandExecution` in the trace and adds an
explicit instruction to execute the exact command and never invent an
external integration.
3. **Hybrid retrieval.** A routing index (`buildSkillRoutingIndex`) exposes
   BM25-style lexical scores, semantic concept expansion, structured metadata
   (categories, aliases, positive and negative criteria, capabilities, modes)
   and exact resolution. Retrieval signals only produce bounded boosts for
   candidates that already have real activation evidence.
4. **Reliable abstention.** Zero selected skills is a first-class result when
   no candidate clears its activation threshold, when the top candidates are
   too close, when a negative criterion matches, or when the task is not
   visual and the skill requires UI intent.
5. **Small-set reranking.** `resolveSkillIntelligenceAsync` accepts an
   optional reranker that sees at most eight candidates and must return
   structured selections with evidence; it never sees the full catalogue.

## Diagnostics

The `skills_selected` run event carries the composition trace — order, phases,
scores, reasons, conflicts, omissions, shared resources and token estimate. The
`extensions_planned` event adds the unified extension trace: explicit skill and
design references, candidates/rejections, loaded resource paths and hashes,
task intent, compatibility notes and execution requirements
(`src/extensions/trace.ts` renders the same information as text). The trace is
diagnostic output; it is not shown in the chat reply.

## Extension Intelligence Coordinator and frozen benchmark

`src/extensions/coordinator.ts` combines the independent skill decision with
the Design System Resolver into one `ExtensionPlan` — skill decisions, design
decisions and execution decisions stay separate. Provider choice only changes
serialization and budgets, never selection or authorization.

`src/test/evals/fixtures/extension-routing-benchmark.json` is the frozen,
version-controlled regression dataset (the three supplied failures plus simple
explanation, creative writing, aliases, non-design mentions, project
after a Huly mention, project continuation, explicit override, no-suitable
system, backend-only and multiple-system cases).
`src/test/evals/extension-routing-benchmark.test.ts` asserts every case,
computes precision/recall, explicit accuracy, false activation, unnecessary
skills, alias accuracy, UI-intent accuracy, project-default preservation,
framework compatibility, exact `design.md` loading, honest conformance and
cross-provider consistency, and prints the measured metrics.

## Adding a skill

1. Add `.agents/skills/<name>/SKILL.md` with `name` and `description`
   frontmatter, plus any references, scripts or examples.
2. Optionally add an entry to `src/constants/skill-composition.ts` with accurate
   activation phrases, phase, dependencies and conflicts.
3. Nothing else: discovery, the catalog, `load_skill`, selection, composition and
   the Skill Library UI pick it up. Add tests only for behaviour that is not
   already covered by the library and composition suites.

## Limits

- Selection is deterministic: exact resolution, BM25-style lexical scoring,
  semantic concept expansion and curated metadata. No embedding model or large
  dependency is required; an optional small-set reranker can be supplied by a
  caller without changing the default provider-neutral path.
- The composer orders skills, it does not merge their text. Contradictions are
  surfaced with a precedence note rather than rewritten.
- Companion files are never inlined by the selector; a skill whose instructions
  depend on a large reference file must say which file to read.
- Route scores in diagnostics are heuristic signals, not calibrated
  probabilities.
