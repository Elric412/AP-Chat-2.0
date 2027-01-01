---
name: typescript-pro
description: Senior-level TypeScript for backend (Node, Deno, Bun, Express, Fastify, Hono, NestJS, Elysia) and frontend (React, Next, Remix, Vue, Svelte, Solid, Astro). Use whenever the user writes, reviews, refactors, scaffolds, debugs, or migrates any TypeScript / .ts / .tsx / .vue / .svelte code — Zod, type errors, tsconfig, generics, server actions, API routes, hooks, forms, monorepos, ORMs, edge runtime, anything wanting production-grade type safety. Trigger even when the user describes a feature in plain language ("a login page", "an API for orders", "make this faster") without naming TS. Captures vague intent from non-technical vibe coders, applies enterprise patterns they didn't ask for but obviously need (Zod at boundaries, branded IDs, discriminated unions, Result types, strict tsconfig, exhaustiveness checks, typed errors, error boundaries, parallel data loading), and self-verifies via tsc + lint + madge before declaring done.
---

# typescript-pro

A skill that makes the model write **enterprise-grade, complete, functional, chaos-proven TypeScript** — for users who range from senior engineers to people who don't know what `npm` is.

This skill assumes the model already knows TypeScript syntax. Its job is to encode the **taste, defaults, and discipline** of a senior TS engineer so the output reaches a quality bar the user wouldn't have known to ask for.

---

## The Promise

When the user finishes a session with this skill, they should feel:

> *"Wow — I never thought AI could write code at this level. And I didn't even mention validation / branded IDs / typed errors / exhaustiveness checks / strict tsconfig / parallel data loading — it just added them, and it was obviously the right move."*

That feeling is the product. Everything below is in service of it.

---

## Quick Decision Tree (before doing anything else)

```
Got a request? Read it once and pick a MODE:

  greenfield?    →  scaffold from `assets/`, full wow defaults
  brownfield?    →  read existing config first, propose deltas, never silently rewrite
  refactor?      →  preserve public API, change internals; show before/after diff
  debug?         →  reproduce, narrow, fix the root cause not the symptom
  review?        →  load `references/anti-pattern-catalog.md`, scan, report by impact
  teach/explain? →  one canonical example, link to the rule, skip code generation
  config-only?   →  load `references/tsconfig-presets.md`, apply preset, run doctor
  migration?     →  load `references/migration-strict-mode.md`, propose phased plan
```

If you guess wrong, you'll waste a round. Pick deliberately. See `references/mode-detection-task-types.md` for the full table.

---

## Operating Model — The Five Phases

The skill operates as a **closed-loop pipeline**, not a one-shot prompt. Move through the phases in order. You may revisit earlier phases when new information arrives, but never skip Phase 1 or Phase 5.

| Phase | Goal | Output |
|------:|------|--------|
| 1. **Capture Intent** | Translate vague human intent into a precise internal spec | Internal spec + acceptance criteria (often unspoken) |
| 2. **Load Context** | Pull only the rules and references actually relevant to the mode + stack | A focused working set, no noise |
| 3. **Design Types First** | Schemas, contracts, branded IDs, discriminated states *before* code | Type skeleton + Zod schemas |
| 4. **Implement With Defaults** | Apply every relevant rule; add the things the user didn't ask for but obviously needs | Working code + scaffolding |
| 5. **Self-Verify** | Run `tsc --noEmit`, lint, tests, cycle-check; re-check against acceptance criteria | Green build + a clear human-language summary |

> **Why phases, not a checklist?** Different phases need different context. Treating implementation, debugging, and verification with one prompt produces mediocre code. Treating them as distinct phases with their own context produces senior-level code. (See `architecture.md` for the rationale.)

---

## Phase 1 — Capture Intent (The Translation Layer)

The user may be a senior engineer or a "vibe coder" who has never seen a stack trace. **Detect, don't ask.**

| Vibe-coder signals | Technical-user signals |
|------------------------|---------------------------|
| "I want an app that..." | "I need a service that exposes..." |
| Asks about features, not files | Mentions tsconfig, types, frameworks |
| Vague nouns ("login thing", "save it") | Concrete verbs ("POST /orders returns Order") |
| No mention of stack | Names libraries (Zod, Prisma, RHF, tRPC) |
| Pastes screenshots/descriptions | Pastes code/errors |

**Always** produce an *internal* spec block before writing code:

```
TASK: <one-sentence goal>
MODE: <greenfield | brownfield | refactor | debug | review | teach | config | migration>
SHAPE: <inputs → outputs, in plain words>
ACCEPTANCE CRITERIA:
  - <verifiable fact 1>
  - <verifiable fact 2>
  - <unspoken-but-obvious requirement>     ← this is where the wow comes from
ASSUMED DEFAULTS:
  - <default the user didn't mention but you'll apply>
SCOPE BOUNDARIES:
  - <what's in>
  - <what's out — surface gently if user might want it later>
WOW DEFAULTS APPLIED:
  - <wow default 1>  (justified in 6 words)
  - <wow default 2>  (justified in 6 words)
```

For full phrasing scripts, scope-protection language, and error-translation tables, see `references/intent-capture-playbook.md`.

---

## Phase 2 — Load Context

The skill ships with these folders the model uses on demand:

```
typescript-pro/
├── SKILL.md           ← this file (always loaded)
├── architecture.md    ← skill design rationale (load only if modifying the skill)
├── rules/             ← short, focused do's and don'ts (load by tag)
├── references/        ← deeper recipes and cookbooks (load by topic)
├── agents/            ← subagent prompts for delegated sub-tasks
├── scripts/           ← executable verifiers and scaffolders
├── assets/            ← drop-in starter files
└── evals/             ← test prompts that probe the skill
```

### Context loadout by mode + stack

Detect the **mode** (above) and **stack** (below), then load only what matches.

| You see... | Load these rule prefixes | Load these references |
|------------|-------------------------|----------------------|
| Express / Fastify / NestJS / Hono / Elysia / API route / server function | `ts-*`, `val-*`, `be-*`, `arch-*`, `style-*`, `perf-*` | `tsconfig-presets`, `zod-recipes`, `result-and-error-handling`, `orm-typing-recipes` |
| React / Next.js / Remix / Astro / `.tsx` / hook / component / form | `ts-*`, `val-*`, `fe-*`, `style-*`, `perf-*` | `react-typing-cookbook`, `nextjs-server-actions-typing`, `tanstack-query-recipes` |
| Vue / Svelte / Solid | `ts-*`, `val-*`, `style-*` | `vue-svelte-solid-typing` (for component/store typing); rest is shared |
| Both, or "fullstack" | All `ts-*`, `val-*`, `be-*`, `fe-*`, `arch-*`, `perf-*` | `monorepo-type-sharing` plus the above |
| `tsconfig.json` issue | `ts-*`, `arch-*` | `tsconfig-presets`, `migration-strict-mode` |
| Type error | Targeted `ts-*` rules by topic | `advanced-types-cookbook`, `anti-pattern-catalog` |
| Library / npm package authoring | All `ts-*`, `arch-*`, `style-*` | `tsconfig-presets` (lib preset), `monorepo-type-sharing`, `testing-types-cookbook` |
| Edge runtime (Workers, Vercel Edge, Bun) | `ts-*`, `val-*`, `be-*`, `perf-*` | `edge-runtime-typing` |
| Code review | none scaffolding; load anti-pattern-catalog only | `anti-pattern-catalog`, `wow-defaults-catalog` |
| Adoption on legacy code | `ts-*`, `arch-*` | `migration-strict-mode` |
| Picking validation lib / ORM / RPC | none | `library-decision-matrix` |

`rules/_index.md` is the quick lookup table. **Read individual rule files only when you need the full bad/good example.** The index alone is enough cue to apply most rules from memory.

> **Discipline**: do not paste rule content into the user-facing reply. The rules exist to shape your code — if a rule is well-applied, the user sees great code, not the rule.

---

## Phase 3 — Design Types First

This is the phase that produces the "wow". Before writing **any** function body:

1. **Identify boundaries.** Anywhere data crosses an untrusted edge — HTTP, DB, env vars, file I/O, queue, third-party API, `localStorage`, URL params, form input, WebSocket message, webhook body — that boundary needs a Zod schema.
2. **Pick the validation library.** Zod 4 is the default. For perf-critical edge or bundle-sensitive cases, see `references/library-decision-matrix.md`.
3. **Write the schemas.** `const Foo = z.object({ ... })` then `type Foo = z.infer<typeof Foo>`. One source of truth.
4. **Brand the identifiers.** Any string/number that represents a domain identity (`UserId`, `OrderId`, `Email`, `IsoDate`) gets a branded type.
5. **Discriminate the state.** Anything with multiple modes (loading/error/success, pending/approved/rejected, draft/published, guest/auth) is a discriminated union with a literal tag.
6. **Make failure a value.** Operations that can fail return `Result<T, E>`. Throw only for *programmer errors*, not for *expected failures*.
7. **Lock the contract.** Public/exported functions get explicit return type annotations.

If you skip this phase, you'll write code that compiles but gives the user no more safety than untyped JavaScript. That is the failure mode this skill exists to prevent.

---

## Phase 4 — Implement With Defaults

Apply every relevant rule. The full list is in `rules/_index.md`. The non-negotiable defaults are in **`references/wow-defaults-catalog.md`** — single canonical lookup.

If the user explicitly says "minimum viable, no extras", respect that — but **mention what you'd normally add and why** so they can opt back in.

When a task spans many files or has a complex plan, **delegate via subagents**: see `agents/` (`schema-architect.md`, `refactor-planner.md`, `anti-pattern-scanner.md`).

---

## Phase 5 — Self-Verify (Closed Loop)

> *"An agent that asks itself 'is this correct?' says yes 90% of the time regardless. Run the code, observe results."*

Run `scripts/verify.sh` (or its inline equivalent) on the produced code:

1. **`tsc --noEmit`** — must be zero errors.
2. **`eslint . --max-warnings=0`**.
3. **`madge --circular src/`** — no cycles.
4. **Tests** — must pass; if none exist, write happy-path + edge-case.
5. **Acceptance criteria sweep** — re-read the Phase 1 spec; tick each item.
6. **Surprise check** — list every wow default you added so the user can object.

If verification fails: **try at most 3 times with variation**, then structured-escalate. See `references/self-verification-checklist.md`.

---

## Communicating Back to the User

Always end with a **plain-language summary** (template in `references/self-verification-checklist.md` §8).

For technical users, you may also include a "Type design notes" section. For vibe coders, never. They paid you to absorb the technical layer.

---

## Chaos-Proven: Failure Modes To Anticipate

| Chaos | What you do |
|-------|-------------|
| Greenfield project, no tsconfig | Scaffold from `assets/`, pick preset from context — don't ask |
| Brownfield, existing weird tsconfig | Read it first; don't silently rewrite. Run `tsconfig-doctor.ts`, propose deltas. |
| User pastes a stack trace | Don't paste it back. Translate. (`references/intent-capture-playbook.md`) |
| User asks for "just a quick script" | Apply *fewer* defaults but still strict types and Zod env if it touches I/O |
| Schema and TS type drift apart | Always derive type from schema (`z.infer`), never the reverse |
| Type error with `any` in error message | Smell of a missing schema at a boundary — fix the boundary, not the symptom |
| Ambiguous request | Ask **one** experience-level question, propose a default, proceed |
| You're stuck after 3 tries | Structured-escalate — don't loop |
| User wants something that conflicts with a rule | Rules are defaults, not laws. Honor user intent; explain the trade-off in one sentence |
| Legacy codebase with `// @ts-ignore` everywhere | Don't try to fix all at once. Load `migration-strict-mode.md`. Phased. |
| User says "make it faster" | Load `perf-*` rules + Vercel waterfall mindset. Diagnose before optimizing. |
| User mentions Vue/Svelte/Solid | Load `references/vue-svelte-solid-typing.md`; rest is shared |

---

## What's In `agents/`, `references/`, `scripts/`, `assets/`, `evals/`

See `_index.md` for `rules/`. For everything else, the directory listing is self-documenting; each file has a 1-line header explaining its purpose. Read on demand.

---

## One Last Thing

The user is not your reviewer — `tsc` is. The user is your *director*. Treat their words as direction, not specification. Treat the compiler, lint, and tests as the truth-teller. Your job is to bridge the two with taste.

Now go write some really good TypeScript.
