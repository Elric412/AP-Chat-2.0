---
name: anti-slop-for-coding
description: >
  Installs and configures the bundled anti-slop Oxlint plugin — a set of hard
  lint rules that reject the low-evidence, low-signal TypeScript/JavaScript
  patterns coding agents emit under uncertainty (widening a known value to
  `unknown`/`any`, chained/`as`-laundered type assertions, runtime `typeof`
  shape-checking instead of parsing, module-mock tests, unsafe dictionary types,
  Reflect-based escapes, object-bag parameters). Use whenever the user asks to
  add anti-slop lint rules, "make the AI-generated code less sloppy / more
  rigorous", enforce type-honesty at the lint boundary, copy or migrate the
  anti-slop plugin, wire opinionated Oxlint rules, or add the opt-in Effect
  ruleset. TypeScript/JavaScript repositories only. Trigger words: anti-slop,
  oxlint, no-unknown, type honesty, slop lint, ban `as any`, lint the AI output,
  @oxlint/plugins, anti-slop-effect.
license: MIT
metadata:
  author: Detent Team
  version: "2.0.0"
---

# anti-slop-for-coding — lint away AI slop

Coding agents fail in a boringly consistent way when they are unsure: they reach
for the type that hides the uncertainty instead of the one that resolves it.
They widen a value they *know* the shape of to `unknown`, then launder it back
with `as`. They branch on `typeof x === "object"` instead of parsing at the
boundary. They test a unit by mocking the module under test. Every one of these
compiles, passes review-by-glance, and rots the codebase. They are **slop** —
plausible-looking code that carries no evidence it is correct.

This pack ships an **Oxlint plugin that fails the build on those exact
patterns**, so the rule enforces what a reviewer would otherwise have to catch
by eye every time. It is the lint-boundary companion to the harness's third law
(*reach for the shipped substrate, and prove correctness with a gate, not a
claim*): the plugin is the gate; this skill wires it in.

> **Owner:** `quality/reviewer` (general lane), co-firing with `lint` (mechanical
> auto-fix) and `best-practices` (judgment). This pack is the **type-honesty
> floor** — `lint` runs the toolchain, this pack adds the rules the toolchain
> does not ship. Cite via a `decision_log[]` quote from this file. It runs on the
> **general lane only** — a TypeScript/JavaScript codebase where the deliverable
> is code, not a rendered design surface.

## Necessity gate — fire only with evidence

Do **not** install a lint plugin speculatively. Fire only when at least one holds:

1. The user explicitly asks for anti-slop rules, type-honesty lint, "make the
   AI/generated code less sloppy", or names `@oxlint/plugins` / `oxlint` / the
   `anti-slop` or `anti-slop-effect` plugin.
2. `PROJECT_CONTEXT` shows a TypeScript/JavaScript repo **and** the user asks to
   harden the lint setup, ban `as any`, or stop the codebase drifting to `unknown`.
3. The user asks to copy, migrate, or upgrade an existing local anti-slop setup.

**Do not fire** on a design/frontend-motion brief, a non-JS/TS stack, or a
generic "clean up this file" with no lint-hardening intent (that is `lint` /
`code-simplification`). Record the evidence line before touching the repo.

## What the plugin actually enforces

Each rule maps to a specific slop tell. Read the rule source under
`assets/anti-slop/rules/` when a finding needs justifying to the user.

| Rule | Slop it rejects |
|---|---|
| `no-unknown-returns` · `no-unknown-parameters` · `no-unknown-type-aliases` | A contract typed `unknown` where the shape is knowable — parse to a domain type instead |
| `no-known-value-widening` · `no-widen-then-assert` | Widening a value whose type is known, often to re-narrow it with `as` |
| `no-chained-type-assertions` · `require-safety-comment-for-type-assertion` | `x as A as B` laundering and unexplained casts — a cast needs a documented reason |
| `no-runtime-typeof` | Branching on `typeof`/shape at runtime instead of parsing at the boundary |
| `no-unsafe-dictionary-type` | `{ [k: string]: T }` bags where a named contract belongs |
| `no-object-parameters` | Positional-bag object params that hide the real signature |
| `no-reflect-apply` · `no-reflect-get` | `Reflect.*` escapes used to dodge the type system |
| `no-conditional-empty-object-spread` | `...(cond ? x : {})` shape-widening tricks |
| `no-module-mocking` · `no-shape-in-symbol-names` | Mock-the-unit-under-test tests; encoding a type's shape into its name |
| `anti-slop-effect/no-service-constructor-imports` *(opt-in)* | Effect: importing a service's constructor across the boundary |

## Install procedure

Run from the **target repository root** (not from inside this skill).

1. **Inspect before changing.** Read the repo's agent instructions, check
   `git status` and preserve unrelated changes, identify the package manager
   (`packageManager` field + lockfile), locate any Oxlint config
   (`oxlint.config.*`, `.oxlintrc*`, or a Vite+ config), and check whether an
   anti-slop copy or rules already exist — never overwrite without reviewing the
   diff.

2. **Copy the bundled plugin.** From the target repo:

   ```bash
   node <skill-directory>/scripts/install.mjs
   ```

   This creates `tools/oxlint/anti-slop/`. Pass another relative destination as
   the first argument when the repo has an established tooling layout. The script
   refuses to overwrite an existing destination; only use `--force` after backing
   up and reviewing.

3. **Install current, matched dependencies** — never trust remembered versions:

   ```bash
   npm view oxlint version && npm view @oxlint/plugins version
   ```

   Install the same current version of **both** as dev dependencies with the
   repo's package manager. Do not swap the package manager or rewrite unrelated
   dependency ranges.

4. **Register the plugin, set ignores, enable every generic rule.** Merge into
   `oxlint.config.ts` / `.oxlintrc.json` (or `lint.*` for Vite+):

   ```ts
   ignorePatterns: [
     ".agent/**", ".agents/**", ".claude/**", ".codex/**", ".continue/**",
     ".cursor/**", ".gemini/**", ".opencode/**", ".pi/**", ".roo/**",
     ".windsurf/**", "tools/oxlint/anti-slop/**",
   ],
   jsPlugins: [
     { name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
   ],
   ```

   Keep every existing ignore and adjust the last pattern if you copied the
   plugin elsewhere. Add any other project-local agent tooling directories rather
   than linting installed skills/hooks as application source — but do **not**
   blanket-ignore all dot-directories (some repos keep owned source there). For
   Vite+, mirror the patterns into `fmt.ignorePatterns` too.

   Enable all fifteen generic rules at `"error"`:

   ```json
   {
     "anti-slop/no-chained-type-assertions": "error",
     "anti-slop/no-conditional-empty-object-spread": "error",
     "anti-slop/no-known-value-widening": "error",
     "anti-slop/no-module-mocking": "error",
     "anti-slop/no-object-parameters": "error",
     "anti-slop/no-reflect-apply": "error",
     "anti-slop/no-reflect-get": "error",
     "anti-slop/no-runtime-typeof": "error",
     "anti-slop/no-shape-in-symbol-names": "error",
     "anti-slop/no-unknown-parameters": "error",
     "anti-slop/no-unknown-returns": "error",
     "anti-slop/no-unknown-type-aliases": "error",
     "anti-slop/no-unsafe-dictionary-type": "error",
     "anti-slop/no-widen-then-assert": "error",
     "anti-slop/require-safety-comment-for-type-assertion": "error"
   }
   ```

   **Effect (opt-in only).** If the repo declares `effect` as a **direct**
   package-manifest dependency, or the user explicitly asks for Effect rules,
   also register the second plugin. Do **not** enable it merely because Effect
   appears transitively in a lockfile.

   ```ts
   jsPlugins: [
     { name: "anti-slop-effect",
       specifier: "./tools/oxlint/anti-slop/effect/index.ts" },
   ],
   rules: { "anti-slop-effect/no-service-constructor-imports": "error" },
   ```

   The Effect rule covers relative project imports; report package-alias imports
   as a current limitation rather than claiming they are enforced.

5. **Run lint + typecheck.** For Vite+, run the full `vp check` after adding both
   lint and format ignores. If findings appear in owned source, report them and
   fix them only when the user asked for migration/cleanup. **Never** suppress
   rules, weaken severity, add unsafe casts, or launder types to make lint pass —
   that reintroduces the exact slop the plugin exists to catch.

6. **Review the diff and report:** copied path · dependency versions installed ·
   config changed · checks run and any remaining findings.

## Resolving findings the right way

The plugin is worth nothing if findings get papered over. When a rule fires,
resolve it by making the code *more honest*, not by silencing the rule:

- Prefer **inference**, `as const`, and `satisfies` over annotations that widen.
- Parse untrusted input at the **boundary** into a named contract; carry the
  narrow type inward.
- Replace `unknown`/dictionary bags with a **named owner contract**.
- When a cast is genuinely unavoidable, add the required safety comment
  explaining *why it is sound* — that is the rule working as designed, not a
  loophole.

## Migration guidance

When replacing an older local copy, diff its rules and diagnostics before
overwriting. Keep project-specific rules in their **own** plugin — the default
anti-slop plugin is intentionally generic, and framework policy (like Effect)
belongs in an explicit opt-in group.

## Before you finish — checklist

1. Necessity gate passed and the evidence line is recorded; this is a JS/TS repo.
2. Plugin copied to a reviewed path; `install.mjs` did not overwrite silently.
3. `oxlint` + `@oxlint/plugins` installed at the **same current** version, as dev deps.
4. All fifteen generic rules enabled at `"error"`; ignores preserved and extended, not blanket dot-globbed.
5. Effect plugin registered **only** on a direct `effect` dependency or explicit request.
6. Lint + typecheck run; findings reported, none suppressed or laundered.
7. Diff reviewed and the six-point report delivered to the user.

## Contents of this pack

- `scripts/install.mjs` — copies the plugin into the target repo (refuses to overwrite without `--force`).
- `assets/anti-slop/` — the generic plugin: `index.ts`, fifteen `rules/*.ts`, and `shared/*` helpers.
- `assets/anti-slop/effect/` — the opt-in Effect plugin (`index.ts` + `rules/no-service-constructor-imports.ts`).
