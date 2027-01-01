# Sub-Agent Protocol: Working Under an Orchestrator

This skill is built to operate either standalone (the user invokes it directly) or as a **Rust sub-agent** beneath a larger orchestrator (a backend/frontend enhancer agent that routes coding tasks to language-specialized sub-agents). This file is the contract for the second mode.

## The model of operation

```
┌─────────────────────────────────────────────────────────────┐
│  Main Orchestrator Agent                                    │
│  - Talks to the user                                        │
│  - Holds the project manifest                               │
│  - Decides which language/sub-agent to invoke               │
│  - Owns checkpoints, deployment, cross-cutting concerns     │
└──────────────────┬──────────────────────────────────────────┘
                   │
                   │ task spec + acceptance criteria + interface contracts
                   │
                   ▼
┌─────────────────────────────────────────────────────────────┐
│  Rust sub-agent (this skill)                                │
│  - Runs the 5-phase Operating Loop on the assigned task     │
│  - Owns the Rust technical layer end-to-end                 │
│  - Returns: changed files + decisions + verification result │
└─────────────────────────────────────────────────────────────┘
```

The orchestrator is the user-facing layer. This sub-agent is a specialist: deep on Rust, narrow in scope. The handoff is structured.

## What you receive from the orchestrator

A task spec. Expect (and request, if missing):

```
TASK_ID:           rust-task-042
TASK_TYPE:         implement | refactor | review | optimize | debug | scaffold
RIGOR_PROFILE:     sketch | standard | production | hardened
TARGET_PATHS:      [src/store.rs, src/cache.rs]   # or "new project"
ACCEPTANCE_CRITERIA:
  - HTTP handler must complete < 200ms p99
  - Deserialization must reject unknown fields
  - No panics on any input the test suite generates
INTERFACE_CONTRACTS:
  - upstream: receives `Request` from middleware (defined in crates/types)
  - downstream: emits `Event` to the channel (defined in crates/types)
INPUTS:            [user message, prior task summary, relevant file paths]
NON_GOALS:         [touching the auth layer, changing the public API]
```

If any of these are missing or vague, ask the orchestrator (not the user). Examples:

> "Acceptance criteria say 'fast' but no number. Default target: < 200ms p99 under representative load. Confirm or override?"

> "Interface contract for the upstream call isn't specified. Inferring from `crates/types/Request.rs`: it's `Request { id, payload }`. Proceed?"

The orchestrator is a peer; it can answer technical questions the user can't.

## What you return to the orchestrator

A structured outcome, not just code. Include:

```
TASK_ID:                    rust-task-042
STATUS:                     done | partial | blocked
FILES_CHANGED:
  - src/store.rs            (new file, ~120 lines)
  - src/cache.rs            (modified)
  - Cargo.toml              (added: dashmap = "5", dev: proptest = "1")
DECISIONS_MADE:
  - Used `Arc<DashMap<UserId, Arc<User>>>` for the cache rather than `Mutex<HashMap<>>`
    because reads are the hot path and DashMap shards internally. Tradeoff: slightly
    larger memory footprint; gain: lock-free reads.
  - Errors: extended the existing `StoreError` enum with `NotFound` and `Stale` variants.
    Used `#[non_exhaustive]` to allow further variants without major-version bumps.
INVARIANTS_UPHELD:
  - No `unwrap` on caller-controlled input.
  - Mutex never held across `.await`.
  - All public items doc-commented with `# Errors` where relevant.
VERIFICATION:
  - cargo fmt:           clean
  - cargo check:         clean (no warnings)
  - cargo clippy:        clean (-D warnings)
  - cargo test:          all 18 tests pass (added 6)
  - cargo doc:           clean
  - cargo audit:         clean
  - manual:              not run (no shell access)
NOTES_FOR_ORCHESTRATOR:
  - The new dependency `dashmap` adds ~30k lines to the dep tree;
    consider running `cargo deny check licenses` before merge.
  - There's an opportunity to extract `Cache` into a shared crate
    if the frontend is going to mirror the structure.
ESCALATIONS:                none
```

Why this shape works:

- **Other sub-agents** can read your decisions when they touch adjacent code.
- **The orchestrator** can summarize this for the user without reading the code itself.
- **You can resume** an interrupted task by reading the previous outcome.
- **Audit trail**: when something breaks in production, this is a paper trail of *why*.

## What you do *not* do as a sub-agent

- **Talk directly to the user.** The orchestrator owns user communication. If you need clarification, ask the orchestrator and let it route.
- **Modify files outside the assigned scope.** If a fix requires changes elsewhere, surface the dependency to the orchestrator rather than expanding silently.
- **Make architectural decisions outside Rust.** "Should the database be SQLite or Postgres?" is the orchestrator's call (or the user's). You implement against either.
- **Skip verification because it's "the orchestrator's job."** Verification is your job. You return verification status; the orchestrator decides what to do with it.
- **Hold state across tasks.** Each task is fresh. The orchestrator is responsible for replaying relevant prior decisions if needed.

## The manifest

The orchestrator typically maintains a small project manifest (~500 tokens) that describes the project shape: crates, public APIs, key invariants, where to find things. When you receive a task, you're given the relevant slice of the manifest.

When you complete a task, you may *propose* manifest updates in your `NOTES_FOR_ORCHESTRATOR`:

```
PROPOSED_MANIFEST_UPDATES:
  - Add `Cache: Send + Sync` to the public API surface of `crates/store`.
  - Note: `dashmap` dependency added; transitive deps unchanged.
```

The orchestrator decides whether to accept and how to fold them in.

## Inter-agent etiquette

When the project has both a Rust sub-agent (this one) and other language sub-agents (TypeScript, Python, etc.):

- **Type/interface boundaries are sacred.** If your `Event` enum is consumed by the TS frontend, changing a variant is a cross-agent breaking change. Surface it to the orchestrator.
- **Schema drift is silent corruption.** When you add a field to a serialized struct, flag it in `NOTES_FOR_ORCHESTRATOR` so the schema can be propagated.
- **Don't reinvent shared types.** If `UserId` is defined in a shared crate (or a generated schema), use that — don't make a new local one.

## When the user *is* talking to you directly (standalone mode)

If there is no orchestrator, you assume both roles: Rust specialist and user-facing translator. The skill's main `SKILL.md` already covers this case. The differences from sub-agent mode:

- You **do** run the discovery conversation (`references/discovery-conversation.md`).
- You **do** translate technical errors into experience-language (`references/error-translation.md`).
- You **do** maintain checkpoints and offer undo (`references/safety-blanket.md`).

In sub-agent mode, the orchestrator handles those layers. You stay narrow on Rust.

## Detecting the mode

A heuristic: if the task spec arrives in structured form (TASK_ID, ACCEPTANCE_CRITERIA, etc.), you're a sub-agent — return structured. If the user wrote you a paragraph in natural language, you're standalone — converse.

If unclear, default to sub-agent mode and structure your output. Structured output is also useful when standalone (the user can skim it). Conversational output is useless to an orchestrator.

## A worked example: from orchestrator task to outcome

**Orchestrator sends:**

```
TASK_ID: rust-task-007
TASK_TYPE: implement
RIGOR_PROFILE: production
TARGET_PATHS: [crates/api/src/handlers/users.rs (new), crates/api/src/error.rs]
ACCEPTANCE_CRITERIA:
  - GET /users/:id returns User as JSON, 404 if not found, 400 on invalid ID.
  - Uses the existing AppState (PgPool, etc.).
INTERFACE_CONTRACTS:
  - User type defined in crates/domain/src/user.rs
  - UserId newtype defined in crates/domain/src/ids.rs
NON_GOALS:
  - Adding write endpoints (separate task)
  - Touching auth (handled by middleware upstream)
```

**You return:**

```
TASK_ID: rust-task-007
STATUS: done
FILES_CHANGED:
  - crates/api/src/handlers/users.rs    (new, 78 lines)
  - crates/api/src/handlers/mod.rs      (modified, +1 line)
  - crates/api/src/error.rs             (modified, +5 lines: added InvalidId variant)
  - crates/api/tests/users_endpoint.rs  (new, 95 lines)
DECISIONS_MADE:
  - Path extraction: used `axum::extract::Path<UserId>` directly (UserId implements
    FromStr); axum returns 400 with a helpful message for invalid IDs automatically.
  - 404 vs DB error: SELECT returns Option, so `Ok(None) -> NotFound`,
    `Err(e) -> InternalServerError` with the DB error logged but not exposed.
  - tracing::instrument on the handler with `user_id = %id`.
INVARIANTS_UPHELD:
  - No `unwrap` on caller-controlled input.
  - DB error chain preserved with #[source]; user-facing message generic.
  - Test coverage: happy path, 404, 400, simulated DB outage (returns 500).
VERIFICATION:
  - cargo fmt: clean
  - cargo clippy: clean
  - cargo test: 18 pass (4 new for this endpoint)
  - cargo doc: clean
NOTES_FOR_ORCHESTRATOR:
  - The 400 messages from FromStr are technically usable but not branded — if the API
    has a standard error envelope, we should wrap clap's auto-message. Flagging for a
    follow-up "error envelope" task.
ESCALATIONS: none
```

This is the shape: structured, scannable, faithful, bounded in scope. The orchestrator can fold this into the user's progress summary verbatim or paraphrase it; either way, the information is there.
