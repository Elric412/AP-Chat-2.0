# Loading Strategy: What to Read When

This skill has a lot of files. Loading them all on every task wastes context and blunts the model's attention. This file describes a **token-budget-aware loading strategy**: which files to pull into context for which kinds of tasks.

## The pyramid of relevance

Treat the context window like a CPU cache: it holds exactly what's needed *now*; everything else is evicted. The pyramid:

| Tier | Always-in / Conditionally-in | Detail level |
|---|---|---|
| **Always** | `SKILL.md` | Full text |
| **Always for any non-trivial task** | The `rules/*.md` matching the domain in play | Full text |
| **Pulled when needed** | The matching `references/*.md` | Full text on first read; summarized after |
| **Templates and scripts** | `assets/templates/*`, `scripts/*` | Read once, then reference by path |
| **Off-disk reference** | The Rust Book, std docs | Linked, not loaded — let the user navigate |

## Task-shape → load list

### "Write me a quick utility function" (Sketch profile)

Load: `SKILL.md` only. Do not pull rules or references unless something genuinely surprising surfaces.

### "Build me a small CLI tool" (Standard)

Load: `SKILL.md` + `rules/01-ownership-and-borrowing.md` + `rules/02-error-handling.md`. Reference `domain-cli-tools.md` when sketching the layout. Reference `idioms.md` mentally; don't load unless looking up specifics.

### "Build me a backend service" (Production)

Load: `SKILL.md` + the rules pertinent to async/concurrency, error handling, API design. Pull `references/domain-web-services.md` for the stack picks. Pull `references/error-design.md` for the error layer.

### "Make this faster" (Performance)

Load: `SKILL.md` + `rules/08-performance.md` + `references/performance-cookbook.md`. Demand profile data; if missing, ask for it before reading further.

### "I'm using `unsafe` to do X" (Unsafe / FFI / systems)

Load: `SKILL.md` + `rules/03-unsafe-code.md` + `references/unsafe-checklist.md` + `references/domain-systems-low-level.md`. Always. No exceptions. Then load `assets/templates/SAFETY-proof.template.md` to seed the SAFETY comments.

### "Fix this Rust error" (Pasted compile error)

Load: `SKILL.md` + `references/verification-loop.md` (which has the error-code → fix table). Load the matching domain rule only if the fix turns out to be structural rather than mechanical.

### "Publish this library to crates.io"

Load: `SKILL.md` + `rules/05-api-design.md` + `rules/07-dependencies-and-security.md` + `references/domain-libraries.md` + `references/project-scaffolding.md`.

### "Set up a new project from scratch"

Load: `SKILL.md` + `references/project-scaffolding.md` + the relevant `domain-*.md`. Reach for the templates in `assets/templates/`. Use `scripts/new_bin_crate.sh` or `scripts/new_lib_crate.sh` as the executable shortcut.

### "User is non-technical and wants to build something"

Load: `SKILL.md` + `references/discovery-conversation.md` + `references/error-translation.md` + `references/safety-blanket.md`. The discovery conversation runs *before* you decide which technical references to pull.

### "User pasted broken code, wants it cleaned up"

Load: `SKILL.md` + `references/anti-patterns.md` + `references/idioms.md`. Run through the anti-patterns systematically. Pull error-design / async-patterns / etc. only when the cleanup hits that domain.

### "User is iterating on a previous task"

Don't reload the whole skill. The `SKILL.md` is already in context. Pull only the *new* file relevant to the next step. Carry forward only the current state and the most recent error.

## How references should be summarized after first read

After loading a reference file once, you don't need its full body in context for the rest of the task. Compress to:

```
[references/error-design.md, summary]
- Library code uses thiserror enum, one variant per failure mode, #[non_exhaustive], #[source] chains.
- Binary uses anyhow::Result with .context().
- Never #[from] when context matters; use map_err.
- Doc each variant in `# Errors`.
- At the binary edge, `eprintln!("Error: {:#}", err)` walks the chain.
```

A 50-line summary stands in for a 200-line file. If a specific corner comes up again, re-read the original.

## Token-budget rules of thumb

Approximate budgets per call (numbers will shift with model context windows; the proportions are durable):

| Slice | Budget |
|---|---|
| `SKILL.md` (this file's parent) | ~10–15% |
| Active code files | ~40% |
| Rules and references currently loaded | ~20% |
| Task spec / acceptance criteria / user message | ~15% |
| Reserve for tool output and errors | ~10–15% |

If a load goes over, summarize an older slice rather than truncating it. Truncation drops information; summarization compresses it.

## What to evict first

When the context fills up:

1. **Stale tool output** — the result of `cargo check` from three iterations ago is irrelevant once you fixed the issue.
2. **Earlier attempts** — you tried Y, it failed, you tried Z, it failed; once W works, attempts Y and Z are noise.
3. **Reference files you've already absorbed** — replace with the summary above.
4. **Files outside the active change set** — you only need the file you're editing plus its tightest dependents.

What to **never** evict:

1. The user's original request and any clarifications.
2. The current rigor profile and design decisions.
3. The most recent compiler/test/clippy output, in full.
4. The `SKILL.md` body.
5. Any rule file currently relevant to the active code.

## A worked example

User says: *"I'm building a CLI that reads a CSV and uploads each row to an S3 bucket — should be fast and shouldn't lose data if it crashes mid-run."*

Load order:

1. `SKILL.md` — already in context.
2. **Triage**: Production profile (real data, real bucket). Domain: data pipelines + CLI.
3. Load: `rules/02-error-handling.md` (must not lose data on error), `rules/04-async-and-concurrency.md` (S3 is async I/O), `references/domain-cli-tools.md` and `references/domain-data-pipelines.md` (resilience patterns: checkpoint, dead-letter, idempotent).
4. Sketch the design from those references; identify needed features (checkpoint file, exponential backoff, bounded concurrency, structured logging).
5. Implement; verify; the *un*-loaded rules (unsafe, perf cookbook, libraries) stay un-loaded the entire time.

## Implementation note for the model

When this skill is invoked and the user's request is non-trivial, before writing any code:

1. State (silently or in your reasoning) which rigor profile applies and which rule/reference files you'll load.
2. Load them.
3. Reread `SKILL.md`'s "Phase 3 — Design Before Typing" checklist.
4. Make those six decisions.
5. *Then* write code.

This sequencing is the difference between code that compiles after seven iterations and code that compiles on the first try.
