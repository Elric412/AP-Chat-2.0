# typescript-pro — Skill Architecture

This file is the **design rationale** for the skill itself. Read it only if you're about to *modify* the skill (add a rule, restructure a reference, change the operating model). It's not loaded during normal skill operation.

---

## Why this skill exists

Two failure modes are common in AI TypeScript output:

1. **It compiles but isn't safe.** `any` at boundaries, `as` casts on `JSON.parse`, optional fields where a discriminated union belongs, `process.env.X!` everywhere.
2. **It's safe but feels small.** It does exactly what the user asked, and nothing senior engineers would have added without prompting (env validation, error boundaries, structured logging, exhaustiveness checks).

This skill targets failure mode #2 *specifically*. It assumes the model already knows TS syntax. Its job is to encode **taste, defaults, and discipline**.

---

## Why a 5-phase pipeline (not a flat prompt)

Direct evidence from the "God-Tier Context Engineering" guidance: different phases need different context. A single prompt that says "implement, test, debug, and refactor" produces mediocre code at every phase. Splitting them produces senior-grade code at each.

The five phases are:

1. **Capture Intent** — translate vague vision into a precise internal spec.
2. **Load Context** — pull only the relevant rules/references for this mode + stack.
3. **Design Types First** — schemas, brands, discriminated unions, Result types *before* code.
4. **Implement With Defaults** — apply rules; add what the user didn't ask for but obviously needs.
5. **Self-Verify** — `tsc`, lint, tests, cycle check; sweep acceptance criteria.

The phases are sequential, but you may revisit (e.g., debugging discovers a new acceptance criterion → revisit Phase 1).

---

## Why mode detection (greenfield/brownfield/refactor/debug/review/teach/config/migration)

Same principle, applied at task level. A greenfield request and a refactor request need wildly different context loadouts. Detecting once at the start and shaping the rest of the session pays for itself within the first response.

See `references/mode-detection-task-types.md` for the full taxonomy.

---

## Why a tagged taxonomy (`ts-`/`val-`/`be-`/`fe-`/`arch-`/`style-`/`perf-`)

Three reasons:

1. **Filterable load**. The model can grep `^be-` for backend tasks and ignore everything else.
2. **Mental model match**. These prefixes are how senior engineers already think about codebase concerns.
3. **Maintainable**. New rules go where they belong without a debate.

The categories:

| Prefix | Meaning | When always relevant |
|--------|---------|----------------------|
| `ts-`  | Type-system discipline | Always |
| `val-` | Validation & error handling | Whenever there's any I/O |
| `be-`  | Backend patterns | Server-side code |
| `fe-`  | Frontend patterns | Client-side code |
| `arch-`| Architecture | Non-trivial apps |
| `style-`| Writing style | Always |
| `perf-`| Performance & bundle | Always relevant; CRITICAL on client/edge |

---

## Why "wow defaults"

The user wants this feeling:
> "When the final output comes, the user should feel like 'wow, I never thought AI can write this level of qualityful codes. And I didn't even mention this thing, and it added these unique, advance and creative things by itself.'"

That feeling **is the product**. The mechanism is: detect the obvious-in-hindsight defaults the user didn't know to ask for, ship them by default, mention them in the summary so the user can object if they want.

Catalogued in `references/wow-defaults-catalog.md` — the canonical list. Add new ones there, not in SKILL.md.

---

## Why the closed loop (verify → escalate)

Direct evidence from "Top 10 Tips for a World-Class Agent" (#5: "Verify through execution, not self-assessment") and "Top 10 Pitfalls to Avoid" (#3: "Trusting the model's self-assessment of completion").

The verification stage runs deterministic checks — `tsc`, lint, tests, cycle scan. Failure is structured-escalated after 3 tries with variation; never an infinite loop.

---

## Why subagents (`agents/`)

For multi-file refactors, the SKILL.md operating context can't simultaneously hold:
- the full rule set,
- the full target codebase,
- the planning state,
- the implementation state.

Subagents are smaller-scope prompts that take a clean slice of context and produce a focused output. The orchestrator (the model running SKILL.md) coordinates; subagents do the heavy lifting on bounded sub-tasks.

Three subagents shipped:
- `schema-architect.md` — given a feature description, designs Zod schemas + branded IDs + discriminated states. Output: a single file ready to drop in.
- `refactor-planner.md` — given a refactor request, produces a phased plan with risk notes. Output: a plan, not code.
- `anti-pattern-scanner.md` — given a codebase or file set, returns a prioritized list of issues. Output: a report.

---

## Decisions log

| Date | Decision | Reason |
|------|----------|--------|
| v1 | Picked Zod over io-ts as default | Mainstream, schema-first, composable |
| v2 | Added ArkType / Valibot / Effect Schema as decision matrix, not as defaults | Zod 4 closed most perf gaps; pluralism over orthodoxy |
| v2 | Added `perf-*` category | Senior teams care about bundle/tsc perf as much as correctness; Vercel React skill validates this priority |
| v2 | Added mode detection in SKILL.md | Different tasks need different context loadouts |
| v2 | Added `agents/` subagent prompts | Multi-file refactors exceed SKILL.md context budget |
| v2 | Added `evals/` test prompts | eval-driven iteration discipline; without evals, iteration is guesswork |
| v2 | Added drop-in `assets/{result,errors,assertNever}.ts` | Saves the model from re-deriving canonical files every time |

---

## What this skill is NOT

- **Not a TypeScript tutorial**. It assumes the model knows the language.
- **Not a framework choice oracle**. It picks defaults but yields to user intent.
- **Not Effect-TS by default**. Effect is a superpower with a steep onramp; the skill points to it (`references/effect-ts-when-and-how.md`) but doesn't enforce it.
- **Not a replacement for human review** of architecture decisions. It's a *senior engineer pair*, not a tech lead.

---

## How to add a new rule

1. Pick the prefix from the taxonomy above.
2. Copy `rules/_template.md` to `rules/<prefix>-<short-kebab-name>.md`.
3. Fill in YAML frontmatter (title, impact, impactDescription, domain, tags).
4. Write the why (1–3 sentences anchored in a real failure mode).
5. Write the bad example with the smell baked in.
6. Write the good example with the rule applied.
7. List edge cases where the rule does NOT apply.
8. Add a row to `rules/_index.md` in the right section, sorted by impact.
9. If the rule pairs with an ESLint rule, mention it in `assets/eslint.config.mjs`.
10. Add at least one eval to `evals/evals.json` that probes whether the rule fires.

---

## How to add a new reference

1. Decide if it's a "cookbook" (recipes for a specific area) or a "decision matrix" (when to use what).
2. Single-purpose. If a reference covers two things, split it.
3. ToC at the top if >300 lines.
4. Cross-link from SKILL.md's "Context loadout by mode + stack" table.

---

## Versioning policy

- **Major**: changes the operating model (new phase, new mode taxonomy, removed rule prefix).
- **Minor**: new rules, new references, new subagents.
- **Patch**: rule wording fixes, asset content updates, eval additions.

Update `CHANGELOG.md` with every change.

---

## Anti-goals

Things this skill deliberately does NOT do:

- **No "Always do X / Never do Y" without explanation**. Senior LLMs respond better to *why* than to caps-lock imperatives.
- **No locking the user into one stack**. The skill bows to the codebase it's working in.
- **No silent rewrites of existing config**. Brownfield mode reads first, proposes second, edits last.
- **No 500-line SKILL.md**. Reach for a reference file when SKILL.md grows.
