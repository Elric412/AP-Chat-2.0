# References Index

Load these files **on demand** when the task touches the corresponding domain. They are deeper and longer than `rules/` and are not always-applicable. Read the relevant file in full before writing in that domain.

For a context-budget-aware loading strategy (which files to pull for which task shapes), see `loading-strategy.md`.

## Vibe-coder & non-technical user layer

| File | When to read |
|---|---|
| `discovery-conversation.md` | At the start of any non-trivial task, especially with a non-technical user. The four-question core that compiles vision into a Rust project plan. |
| `error-translation.md` | Whenever something fails internally. How to translate stack traces into user-facing problems. |
| `safety-blanket.md` | Before any change that touches multiple files or rewrites a public API. Checkpoints, undo, and recovery patterns. |
| `intent-translation.md` | The vibe-language → spec dictionary. The dictionary half of `discovery-conversation.md`. |

## Core craft

| File | When to read |
|---|---|
| `idioms.md` | Whenever you write more than a few lines. The 50+ idioms that separate amateur from professional Rust. |
| `wow-moves.md` | Before declaring a task done — the proactive polish moves to add unprompted. |
| `type-system-mastery.md` | Designing types: newtype, typestate, phantom, GATs, sealed traits, variance. |
| `error-design.md` | Designing the error layer of a library or service. |
| `async-patterns.md` | Anything async. Cancellation safety, backpressure, structured concurrency. |
| `unsafe-checklist.md` | Any time `unsafe` is involved, including reading existing unsafe code. |
| `performance-cookbook.md` | Performance work, post-profiling. Concrete recipes. |
| `anti-patterns.md` | Code review of existing Rust. Catalogue of "looks fine, isn't fine." |
| `verification-loop.md` | Stuck in a recovery loop, or designing the test/iterate harness. Includes the error-code → likely-fix table. |
| `project-scaffolding.md` | Bootstrapping a new project. Workspace layout, `Cargo.toml`, CI. |

## Operational and meta

| File | When to read |
|---|---|
| `chaos-recovery.md` | When the input is messy: broken paste, dependency hell, version mismatches, contradictory specs. |
| `loading-strategy.md` | When deciding what to load for the current task. The pyramid of relevance and per-task-shape load lists. |
| `sub-agent-protocol.md` | When this skill is invoked from a larger orchestrator agent. The hand-off contract. |

## Domain recipes

| File | When to read |
|---|---|
| `domain-web-services.md` | Building a web service: axum/actix, tower, sqlx, observability. |
| `domain-cli-tools.md` | Building a CLI: clap, anyhow, exit codes, terminal niceties. |
| `domain-libraries.md` | Publishing to crates.io: SemVer, doc.rs, public API hygiene. |
| `domain-systems-low-level.md` | FFI, no_std, embedded, kernel/driver work. |
| `domain-data-pipelines.md` | ETL, streaming, serde, parquet, columnar. |

## The pattern

`SKILL.md` tells you *that* something matters; the rule file tells you *what* to do; the reference file tells you *why* and gives recipes; the templates and scripts give you executable starting points.

When in doubt, read `loading-strategy.md` to decide what to pull, then read the matching file before writing code.
