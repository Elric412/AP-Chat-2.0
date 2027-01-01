# Autonomous Execution Kernel

Status: **implemented and integrated** (Phase 1–7 + replay API). This is an
architecture decision record and operator guide for the durable execution
runtime under `src/execution/` and `src/server/execution/`.

The kernel is the authority for **compiled autonomous runs**. It does not replace
`RunManager` (`src/superagent`), which continues to own ordinary chat, research
and swarm conversations with its own ledger. No state is written by both. A chat
may *compile* a task into a kernel run through the execution API; from that point
the kernel's SQLite state, not the chat transcript, is authoritative.

## Why a new kernel instead of extending the ledger

The existing super-agent ledger is an in-memory, debounced projection used for
live UI. It has no durable attempt identity, fencing tokens, transactional
outbox, approval consumption, or reconciliation. Adding those to it would have
changed the semantics of every existing chat. The kernel therefore starts as a
smaller, separately-owned state machine with a documented boundary, and reuses:

- the existing auth middleware and tenant resolution (`req.user`),
- the existing tool-surface conventions and workspace paths,
- the existing deterministic `outcome.ts` idea (execution result ≠ goal result),
- the existing test and lint conventions.

## Modules

| File | Responsibility |
| --- | --- |
| `src/execution/types.ts` | Versioned contracts: intent, spec, graph, plan revision, attempt, evidence, approval, spans, lifecycle unions |
| `src/execution/compiler.ts` | Deterministic compilation pipeline, acceptance criteria, ambiguity, incremental recompile |
| `src/execution/intent-analysis.ts` | Contradiction and unbounded-destructive-scope analysis over extracted requirements |
| `src/execution/verification-plan.ts` | Verification plan derived from the contract; generated-test suite review |
| `src/execution/failure-prediction.ts` | Trajectory signals, risk band and recommended intervention |
| `src/execution/synthesis.ts` | Opt-in model synthesis seam: bounded proposal validation and deterministic recompilation |
| `src/execution/migrations.ts` | Explicit versioned replay migration registry (pure graph transforms) |
| `src/execution/graph.ts` | Fingerprints, static validation, status derivation, graph diff |
| `src/execution/policy.ts` | Runtime authorization, effect ranks, attenuation, retry decisions, budgets, approval binding |
| `src/execution/store.ts` | SQLite schema/migrations, transactions, outbox, leases, fencing, evidence, artifacts, spans |
| `src/execution/kernel.ts` | Run lifecycle, scheduling, prepare/dispatch/commit/verify, approvals, recovery, reconciliation |
| `src/execution/tools.ts` | Built-in tools with declared effect contracts, atomic content-addressed artifacts, simulated external ticket service |
| `src/execution/verification.ts` | Deterministic verifiers, verifier qualification, completion verdicts |
| `src/execution/replay.ts` | Historical reconstruction, deterministic simulation, forked runs |
| `src/execution/capabilities.ts` | Declarative capability factory, contract tests, lifecycle, discovery |
| `src/execution/health.ts` | Layer-attributed health checks |
| `src/server/execution/runtime.ts` | Process-owned host: recovery, singleton, child compiler |
| `src/server/execution/routes.ts` | Tenant-scoped `/api/execution/*` API |
| `src/server/execution/synthesis.ts` | Model synthesiser using the caller's stored credentials and the adapter registry |

## Durable storage

SQLite (`node:sqlite`) with:

- `journal_mode=WAL`
- `synchronous=FULL` for authoritative writes
- foreign keys on, busy timeout, single process writer
- schema version table + forward migrations
- integrity check on recovery

Artifacts are written with temp file → `fsync` → atomic rename → digest →
transactional metadata commit. Reads re-hash the object, so a truncated or
tampered artifact is reported unreadable instead of being passed off as valid.

**Measured** (`npm run bench:execution`, Node v26.13.0): durable commit p50
**0.94 ms**, p95 **1.04 ms**, max 1.23 ms over 200 commits, with
`synchronous=2` (FULL) and WAL confirmed at runtime.

## Authority and policy

Flow for every consequential activity:

```
prepare (tx: attempt + input hash + idempotency key + journal + outbox)
  → authorize at dispatch (tools, effect rank, resources, approvals)
  → mark DISPATCHED (fenced)
  → execute tool with AbortSignal timeout
  → persist RESULT_PERSISTED (fenced, output hash)
  → evidence → verification → node/run verdict
```

Guarantees enforced in code:

- The model never sets run status or verdict. Only `maybeFinalizeRun` does, from
  evidence.
- The planner never grants permissions. `authorizeAction` runs immediately
  before dispatch against the persisted spec envelope.
- Untrusted content cannot drive an effect: if the action is marked untrusted,
  authorization denies it.
- Child envelopes are intersections of parent and requested permissions;
  children get `allowDelegation: false`, `maxChildAgents: 0`.
- Approvals bind principal + tool + operation + target + params hash + scope +
  policy version + expiry, are consumed atomically and cannot be reused.
- Non-idempotent effects with unknown outcomes are never retried blindly.

### Effect contracts

Every tool declares `read_only`, `idempotent_write`, `deduplicated_write`,
`non_idempotent_write`, or `compensatable_action`, plus native idempotency keys,
status queryability, partial success, compensation, safe retry, and timeout
meaning. `retryDecision` combines this with failure class:
`retry_same_key`, `reconcile_then_retry`, or `do_not_retry`.

## Lifecycle dimensions

Deliberately independent:

- **Run**: CREATED/READY/RUNNING/WAITING/SUSPENDED/SUCCEEDED/FAILED/CANCELLED/NEEDS_ATTENTION
- **Node**: BLOCKED/READY/RUNNING/SUCCEEDED/FAILED/SKIPPED/CANCELLED
- **Attempt**: PREPARED/DISPATCHED/OUTCOME_UNKNOWN/RESULT_PERSISTED/RECONCILING/CLOSED/ABORTED
- **Verification**: NOT_CHECKED/PASSED/FAILED/PARTIAL/INCONCLUSIVE/UNVERIFIED

`run.verdict` is nullable and entirely separate from `run.status`; an
operationally completed run can be `NEEDS_ATTENTION` because its verdict is
`UNVERIFIED`.

## Crash recovery

`ExecutionKernel.recover()`:

1. acquire host lease with a fencing token (a second host fails closed),
2. run `PRAGMA integrity_check`,
3. find non-terminal runs,
4. expire unanswered approvals (fail closed),
5. mark `DISPATCHED` attempts `OUTCOME_UNKNOWN`,
6. finalize `RESULT_PERSISTED` attempts that crashed before finalization,
7. re-enqueue approved `PREPARED` attempts,
8. reconcile every `OUTCOME_UNKNOWN` attempt with the tool's status probe,
9. count `unresolved` when the tool cannot answer; leave it explicitly unresolved,
10. re-validate tool registration,
11. unblock runs with no unknowns; finalize runs whose work is already terminal.

Recovery never interprets a missing result as proof that nothing happened.

Tested crash boundaries (`src/test/execution-recovery.test.ts`):

- crash **after** the external effect and before result commit → `OUTCOME_UNKNOWN`,
  reconciled on restart, exactly **one** external side effect;
- same with no status probe → stays unresolved, no retry, one side effect;
- crash after run creation and before dispatch → recovered and executed once;
- crash after a successful run → nothing re-executed, same attempt IDs/artifacts;
- stale worker fence rejected; duplicate dispatch delivery is a no-op.

## Verification

Evidence is a first-class row: source (`artifact_check`, `execution_result`,
`external_receipt`, `model_judgment`, `user_confirmation`), observed vs expected,
method, verifier id/version, trust provenance, timestamp.

Verdicts:

- `VERIFIED` — every mandatory criterion has strong (non-model) evidence and
  execution is complete.
- `PARTIALLY_VERIFIED` — mandatory criteria only weakly evidenced (e.g. repeated
  model judgments).
- `FAILED` — a mandatory criterion has failing evidence.
- `UNVERIFIED` — no evidence for a mandatory criterion.
- `INCONCLUSIVE` — verifier not qualified, or execution incomplete without a block.
- `BLOCKED` — an unresolved external outcome or policy block.

Verifiers are themselves tested against positive, negative, alternative and
boundary fixtures (`qualifyVerifiers`); false acceptance and false rejection are
reported. A verifier that accepts everything is disqualified, and criteria whose
verifier is unqualified cannot contribute to `VERIFIED`.

## Compiler and plan revisions

`compileTask` is a deterministic pipeline: normalise → extract requirements and
provenance → detect ambiguity → define deliverables/criteria → discover
capabilities → risk → synthesise graph → validate → version revision.

Structured deliverables produce real nodes. If a request names an artifact but
supplies no content, compilation returns `needs_clarification` (HTTP 409) rather
than inventing work.

Model assistance is opt-in (`POST /runs` with `synthesize: true`). The server
uses the caller's stored provider credential (or `EXECUTION_SYNTHESIS_MODEL` to
pick a model) and asks only for content at paths the request already names. The
proposal is bounded by path/count/byte limits, model-defined acceptance criteria
are dropped, and the merged request is compiled again through `compileTask` and
the normal graph validation. The `synthesis` provenance is recorded in the
run-creation journal. A failed or unusable proposal leaves the clarification
intact; it can never create a run or a verdict on its own.

`recompileTask` changes only the affected region, preserves nodes whose input and
dependency fingerprints are unchanged, invalidates dependents, records the
revision diff, and rejects revisions that remove mandatory criteria.

Before a plan is built, `analyzeIntent` compares the extracted requirements. A
sentence that requires what another forbids, or a destructive verb with no
bounded target, becomes an unresolved ambiguity. If its impact is
`authorization` or `both`, compilation returns `needs_clarification` even when
all deliverables are present: the question is what the user allows, and no plan
can answer it. The compile result also carries a `verificationPlan` derived from
the contract, listing the checks that would establish it and the blind spots it
cannot see. A plan revision cannot drop those checks, because they are computed
from the contract rather than stored on the graph.

## Health and failure prediction

`checkHealth` reads the journal of each live run through `stepsFromJournal` and
runs `predictFailure`. A moderate or high band adds an advisory
`failure-risk:<runId>` finding with the signals, the suggested intervention and
`haltRecommended`. The run status is not touched: the predictor is a diagnostic,
and policy and the state machine still own every decision.

## Multi-agent coordination

`delegate` nodes carry a worker contract: objective, structured request, bounded
`maxChildren`, depth 1. On first advance the kernel attenuates the parent's
envelope, asks the injected `childCompiler` to compile the child, and creates a
child run with `parentRunId`/`parentNodeId`. The parent waits, then merges an
evidence row derived from the **child's own verdict**; a child that cannot verify
fails the parent. The host compiles child deliverables from JSON and otherwise
falls back to the compiler's clarification path (fail closed).

Tested: one child created, attenuated envelope, verified merge; delegation
forbidden → parent fails with no child and no tool call; child unverified →
parent fails.

## Capability factory

Declarative compositions only; no generated code is executed in-process.

`PROPOSED → GENERATED → VALIDATED → CONTRACT_TESTED → STAGED → APPROVED → ACTIVE
→ MONITORED`, plus `REJECTED`, `DISABLED`, `DEPRECATED`, `QUARANTINED`,
`ROLLED_BACK`. Definitions are hashed and frozen; an activated version cannot be
re-registered or edited. Validation checks tools, effects, permissions,
dependencies, verifiers and step limits. Contract tests compile and validate the
composition. Discovery searches tools and active capabilities before creation.
Rollback restores a prior version and marks the newer one `ROLLED_BACK`;
quarantine removes it from active use.

The server runtime recovers and pumps on startup (`src/server/main.ts`), so
closing the UI does not cancel work while the host lives. A periodic host tick
(`AP_EXECUTION_TICK_MS`, default 4 s) advances queued work without an API call;
it is unref'd and can be disabled with `AP_EXECUTION_SCHEDULER=off`.

- **Reconstruction** (`GET /execution/runs/:id/trace`) — journal timeline with
  causation, plan revisions, spans, evidence, compatibility check. Never executes.
- **Simulation** (`POST .../simulate`) — replays orchestration and deterministic
  verifiers from recorded results; `executedToolCalls` is always 0. Missing
  history stops at `UNVERIFIED`; unknown outcomes are `BLOCKED`.
- **Fork** (`POST .../fork`) — new run with its own identity and workspaces; the
  original journal, attempts and version are unchanged.

History is checked against `EXECUTION_RUNTIME_VERSION` and known node kinds; an
incompatible history is reported, not silently reinterpreted. Runs created from
now on journal their runtime version. A recorded older version is replayable
only when `ReplayMigrationRegistry` has an explicit pure transform for it;
simulation and fork refuse an unregistered version. The trace reports every
applied migration.

## API surface

Tenant-scoped under `/api/execution`:

`POST /runs`, `GET /runs`, `GET /runs/:id`, `GET /runs/:id/events` (polling feed),
`GET /runs/:id/trace`, `POST /runs/:id/advance|pause|resume|cancel|reconcile|simulate|fork`,
`POST /runs/:id/approvals/:approvalId`, `GET /runs/:id/artifacts`,
`GET /verifiers|/health`, `GET|POST /capabilities`, capability
discover/validate/contract-test/transition/quarantine/rollback.

The server runtime recovers and pumps on startup (`src/server/main.ts`), so
closing the UI does not cancel work while the host lives.

## Verified experience → learning

A terminal run is converted once into the existing experience schema
(`src/execution/experience.ts`) and written through `ExperienceLedger` into the
user's server intelligence scope. Only `VERIFIED` maps to `verified`; partial,
unverified and inconclusive runs keep `verificationPassed: false`. Provider is
recorded as `harness` (no model was in the loop) and the record is keyed by run
id, so repeated finalization cannot duplicate it. `LessonEngine` then sees the
recent ledger window, which retains its repetition threshold.

## Measured reliability baseline

`npm run bench:execution` (8 trials each, 3 independent writes + verification):

| Scenario | Verified runs | Duplicate dispatches | False completion | p50 | p95 |
| --- | --- | --- | --- | --- | --- |
| maxConcurrent=1 | 8/8 | 0 | 0 | 69.4 ms | 82.2 ms |
| maxConcurrent=3 | 8/8 | 0 | 0 | 63.8 ms | 67.4 ms |

The workload is tiny and synchronous, so concurrency shows only a small gain;
this is a correctness baseline, not a claim that more agents are faster. The
benchmark exits non-zero if any trial is not `SUCCEEDED + VERIFIED` or if any
attempt is dispatched twice.

## Known gaps / next work

- **RSI/RLM**: verified experiences now enter the shared ledger and lesson engine;
  RLM context recursion is not used by the deterministic kernel, and no RSI
  candidate is applied to execution policy without its normal matched evaluation.
- **Multi-host**: intentionally unsupported (single-writer local-first host).
