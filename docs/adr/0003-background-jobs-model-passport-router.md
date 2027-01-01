# ADR 0003 — Background Agent Jobs, Model Passport, Adaptive Router

Status: accepted · 2026-12-06

## Context

ap-chat had two persistence surfaces for work: the legacy JSON snapshot store
(`src/server/storage/durable-store.ts`, driven by `TaskScheduler` + `RunManager`)
and the SQLite/WAL `ExecutionStore` (`<dataDir>/kernel.db`) owned by the
`ExecutionKernel`. `docs/architecture-ownership.md` already assigns durable-run
ownership to the SQLite store and calls the JSON path legacy.

Agent Mode's loop lives in `src/agent/runner.ts` (`runAgent`) with plan state in
`AgentTaskRuntime`. It is non-deterministic: it calls models, gets external tool
results, and revises its plan. Nothing recorded its externally meaningful
operations, so a restart repeated paid model calls and could repeat tool effects.

Model metadata existed only as declarations (`MODEL_REGISTRY`), and `auto`
resolved to a fixed model id (`resolveModelId('auto')`) rather than being a
routing decision.

## Decisions

### 1. One database, one writer, adjacent tables

Jobs, attempts, steps, events, waits, model observations, capability evidence and
route decisions live in **new tables in the same `kernel.db`, on the same
connection**, reached through `ExecutionStore.durableHandle(): SqliteAccess`
(`{ db, tx }`). `tx` is the kernel's own `BEGIN IMMEDIATE` transaction helper.

Rejected: a second SQLite file (two WAL writers, no shared transaction), a JSON
store (no atomic claim, no fencing), Redis/BullMQ/Temporal/DBOS (a new
infrastructure dependency for a single-Node-host product).

The process-wide invariant is **single writer**, enforced rather than assumed:
`JobWorker` refuses to claim unless `ownsHostLease()` is true, which means the
kernel's host lease row names this process and has not expired. Every attempt row
carries the host `fence` from the lease, and step/attempt writes are fenced. A
stale worker's `UPDATE` matches zero rows and is rejected.

### 2. Jobs wrap the agent loop; they do not become it

A job is **not** a new runtime. `JobTurnDriver`
(`src/server/jobs/turn-driver.ts`) receives a `DurableStepRecorder` and calls the
existing `runAgent` with the existing tool executor, governor and credential
resolver. Durability is added at the **provider edge**
(`createDurableAdapter`) and around each tool invocation.

`AgentTaskRuntime` still owns the plan; its serialized state is stored as a
projection on the attempt (`saveAttemptTaskState`). `ExecutionKernel` keeps its
structured-execution semantics — the LLM loop is deliberately *not* pushed through
kernel node semantics just to reuse its tables.

### 3. Replay is job-scoped, not attempt-scoped

`findCompletedStep(jobId, stableKey)` looks across attempts. A retry opens a new
attempt (preserving the old one) and reuses every committed step, so a completed
model call is never generated again.

For non-idempotent work the inverse guard matters as much:
`findUnfinishedStep(jobId, stableKey)` finds a step that started and never
committed. A tool whose `retryPolicy` is `never` throws `JobOutcomeUnknownError`
instead of running again, and the step is marked `unknown_outcome`.

Tool retryability comes from the existing registry contract
(`definition.retryPolicy.retryable && idempotent`), not a new policy table.

### 4. Approvals and waits are rows, not promises

The existing approval path is an in-memory promise in `runAgent`. Background jobs
persist a `bg_waits` row, abort the child `AbortController`, and throw
`JobWaitSignal` after `runAgent` returns — because `approvalDecision()` in
`src/agent/runner.ts` intentionally swallows throws from `requestApproval`.

The result is that a job in `waiting_approval` / `waiting_credentials` /
`waiting_input` holds **no worker slot**, and its approval survives a refresh, a
restart, and an `SSE` reconnect. Resolving it moves the job back to `retrying`,
which opens a new attempt that replays to the same step.

### 5. Credentials are never stored with the job

`JobExecutionConfig` has no credential field, and a create request that carries
one is refused rather than silently dropped. The driver resolves the key at run
time through `resolveApiKey(providerId, userId)`. If it cannot, the job parks in
`waiting_credentials` with `providerId` recorded. It never borrows another
account's key and never switches provider unless the job's routing policy allows
it.

### 6. Passport extends `ModelProfile`; it does not re-declare models

`MODEL_REGISTRY` stays canonical for declared facts. `buildModelPassport`
derives declared capabilities from it, then merges two separate stores:
capability verifications and invocation observations. A capability's status is one
of `declared | verified | observed | unsupported | unknown | stale`; `unknown` is
never coerced to `true`.

Statistics are deliberately conservative: success rate is the **Wilson lower
bound**, confidence is `n / (n + 10)`, evidence tiers are
`none | insufficient | thin | moderate | strong`, and observations older than 14
days are marked stale.

Identity is the **route** (provider × wire model × scope), because the same
weights behind two gateways have different pricing, limits and latency.

Privacy: `ModelObservation` has no prompt, message or credential field by
construction; storage is user-scoped and an invocation id can be recorded only
once; telemetry can be turned off, which deletes what was already recorded.

### 7. Deterministic routing, manual always exact

`resolveRoute` returns `{ decision: null }` for `manual` — a pinned model is not a
route, so no decision is recorded and nothing can be substituted.

Policies are `manual | auto | quality_first | balanced | cost_first |
latency_first`. The pipeline is fixed: extract requirements deterministically (no
LLM call), filter hard constraints (credentials, keyless-confirmed, capability,
context, budget, provider policy, circuit state), then score with
policy × task-category weights, then record the decision.

Availability stays tri-state. `keyedProviders: null` means "unknown" and does not
exclude anything; an empty set means "known: nothing is keyed". A keyless provider
(Ollama) needs a confirmed endpoint — "needs no key" is not "is running".

### 8. Legacy Auto migration is explicit

`migrateRoutingPreference` maps a stored preference as follows:

| stored | becomes |
| --- | --- |
| literal `auto` | `mode: 'auto'` policy (asked, disclosed in the UI) |
| `fast` / `heavy` / `max` / `image` | remains **pinned** to the exact model `resolveModelId` already returned |
| a concrete model id | `mode: 'manual'` with that model pinned, unchanged |
| nothing stored | `manual` with no pinned model — the user is asked once |

Nothing is silently reinterpreted, and conversation history that stored applied
model ids stays readable.

## Consequences

- Background execution is only advertised where it is real. `serverCapabilities.durableRuns`
  is set by the long-lived server; `POST /api/jobs` answers `409 BACKGROUND_JOBS_UNAVAILABLE`
  everywhere else instead of queueing work no process will run.
- Jobs share the kernel's durability settings (`WAL`, `synchronous=FULL`). A
  committed step survives power loss, not just process death.
- The router cannot degrade manual use: a Passport or router failure leaves explicit
  selection untouched, and `resolveRoute` never returns a model for `manual`.
- Because the host lease is single-writer, running two servers against one
  `kernel.db` on different hosts is not supported. Multi-instance execution would
  need per-attempt atomic claims across processes and was deliberately not added.

## Deferred

- Chat-side `auto` still resolves through `resolveModelId('auto')`. The policy
  model, migration and preview exist; wiring chat turns to it is a separate,
  reviewable change because it alters a live user-visible path.
- Shadow routing (compare proposed vs actual without spending tokens) and adaptive
  scoring are not enabled. Only the deterministic evidence-weighted router ships.
- Research/Swarm provider calls are not yet routed through the shared observation
  sink; the two instrumented paths are the job driver and the durable adapter.
