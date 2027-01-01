# AP-Chat: Swarm Result Integrity & Provider Resilience 2.0 — Engineering Report

## 1. Original run reconstruction

The repository contains the exact Redis prompt as an example card, the model registry entry for
`liquid/lfm-3-1.7b:free`, and the Swarm/OQR/verifier code, but **no persisted run record,
provider-call trace, event log, or sub-agent artifact** for the reported execution. I searched
the repo for run diagnostics/checkpoints/artifacts and found none. The reconstruction below is
therefore derived from the actual code paths and reproduced deterministically with mock-provider
scenarios in `src/test/swarm-reliability-v2.test.ts`; it does not invent HTTP statuses or
provider logs that were unavailable.

Lifecycle mapping from code inspection:

```
User request
  → Orchestrator.run
  → OQR runtime (decomposeModel, e.g. OpenRouter free model)
  → planningError "provider_error" → forceSwarm single partition → fallbackRosterGraph
  → worker dispatch via SubAgent.runAgentLLM (same configured provider/model)
  → verifier constructed with verifierModel = decomposeModel
  → review node depended on worker verification acceptance
  → TaskGraph/requireVerifiedDependencies skipped review when deps unverified
  → synthesize still ran on partial outputs, appending only a caveat
```

Confirmed defects (present in code before this change):
- OQR/decomposer/sub-agent/verifier/synthesizer had independent retry loops with no shared
  provider scheduler, no priority reservation, and no provider-failure classification beyond a
  generic `rate_limit`/`provider_error`.
- `runAgentLLM` did single-target calls; it could not fall back to another user-configured,
  compatible model. The verifier defaulted to `decomposeModel`, so the same free model handled
  planning and every verification request.
- Verification treated `LLMVerifierEngine` fallback results inconsistently across strictness
  levels (permissive could accept an outage); deterministic verification did not parse/validate
  generated code or validate user-constraint/performance claims.
- The finalizer/reviewer node used ordinary dependency gating. When worker verification was
  rejected/unverified, the graph skipped “Review & finalize”; synthesis then proceeded and only
  appended a generic caveat.
- The deterministic fallback roster had only generic 2-worker + reviewer tasks with no
  acceptance criteria or claim-integrity rules, and did not surface degraded planning status.
- The synthesizer prompt was not evidence-aware: it did not separate verified vs provisional
  findings, missing deliverables, conflicts, or failed/skipped tasks.
- Finalization state was implicit (done/failed only); skipped review was indistinguishable from
  a successful review.

Contributing conditions:
- Provider-side capacity exhaustion/rate limiting on the free model is external, but the system
  amplified it by concentrating planning + verification + workers on one credential/model without
  shared cooldown, and by retrying without fallback.
- Verification status was stored on nodes, but subtask result aggregation/finalization did not
  enforce explicit execution-vs-verification states.

External provider failures:
- The reported OpenRouter upstream rate limit for `liquid/lfm-3-1.7b:free` is an external
  condition. Its exact HTTP status/body could not be verified from persisted data; the new
  classifier handles the documented variants (`free_tier_rate_limit`, `upstream_capacity`,
  `account_rate_limit`, etc.) and honors `Retry-After`/reset hints.

## 2. Root cause of OQR planning failure

No persisted OQR error was available. The code path shows OQR planning uses the configured
`decomposeModel` through `runAgentLLM`; any provider error was surfaced as `provider_error`
without a failure kind, fallback target, or shared cooldown. In `src/test/swarm-reliability-v2.test.ts`
scenario B reproduces a transient OpenRouter free-tier error: previously it yielded a warning
and an improvised roster; now it exposes `planning_decision` with `source=deterministic_fallback`,
`degraded=true`, and diagnostic `OQR planning: DEGRADED`.

## 3. Root cause of verifier provider failure

`Orchestrator` built `Verifier` with `verifierModel = { provider: decomposeModel.provider,
model: decomposeModel.model }`, so every verification request went to the same model used for
planning (the free OpenRouter model in the reported run). `LLMVerifierEngine` retried without
coordinated provider capacity or compatible fallbacks; selectable configured providers were
never considered, and permissive verification could accept a provider-outage fallback. Now:
- all provider calls pass through a shared per-credential scheduler with priority (`planning`,
  `verification`, `finalization`, `recovery`, `worker`) and reserved capacity;
- failures are classified with Retry-After/reset/body/header parsing;
- verifier and other stages receive compatible fallback candidates restricted to user-configured
  credentials;
- provider outage remains `unverified` (`needs_followup`), never accepted and never treated as
  proof the output is wrong (unless deterministic checks fail).

## 4. Why finalization was skipped

`TaskGraph.getReadyNodes({ requireVerifiedDependencies: true })` required every dependency to be
`done`/`succeeded` and verification-accepted. `skipUnreachableNodes` skipped the review node when
its worker dependencies were unverified/rejected. The reviewer was then marked `skipped`;
synthesis only checked for zero completed nodes and generated a caveat, so the skipped reviewer
did not prevent a “done” run.

Fixed:
- `TaskGraph`/`skipUnreachableNodes` now dispatch a genuine finalizer once its dependencies are
  terminal, as long as at least one dependency produced usable output. Regular dependents still
  require accepted verification.
- Plain dependent `Reviewer` tasks are not mistaken for the finalization gate unless their
  title/provenance indicates review/finalize.
- `evaluateFinalization` produces explicit states (`completed`, `completed_with_warnings`,
  `failed`, `unavailable`, ...). Deterministic synthesis fallback is labelled `unavailable` /
  partial; a required finalizer that did not run prevents a fully finalized status.

## 5. Why invalid technical code reached the final answer

Verification had no mechanical code/API/algorithm validator and the synthesizer did not validate
code or claims. Deterministic checks only checked non-empty output, code-presence regex, and
bracket matching. Unverified worker output could therefore be integrated as normal findings.
Now `validateTechnicalOutput` / `validateClaims` run deterministically in the verifier and on
the final answer, checking syntax/bracket balance, Lua 5.1 compatibility, undefined Lua calls,
Redis HMGET/TIME scalar misuse, token-bucket refill clamping/elapsed derivation, EXPIRE/PEXPIRE
unit mixups, Python missing imports/incomplete `redis.eval`, JS syntax via `new Function`,
placeholders, invented user constraints, unsupported performance numbers, and false verification
claims.

## 6. Provider scheduling and fallback changes

New modules:
- `src/swarm/providers/provider-failure.ts`: `classifyProviderFailure`, `parseRetryAfterMs`,
  `isFallbackEligibleFailure`; distinguishes account/free-tier/upstream/model/credits/auth/
  context/transient/safety/bad-request failures and captures provider codes/deadlines.
- `src/swarm/providers/model-request-scheduler.ts`: `ModelRequestScheduler` per credential scope;
  priority queue, reserved critical capacity with explicit total/worker accounting, bounded queue
  (backpressure error), model/domain cooldown, AIMD concurrency, lease queue-wait timing, provider
  call trace log with fallback-decision annotation.
- `src/swarm/providers/model-candidates.ts`: stage-aware (`planning`, `worker`, `verification`,
  `finalization`) fallback selection from configured provider keys/explicit fallbacks, capability
  suitability, blocked-model exclusion; never invents a provider/model or paid default.
- `src/swarm/agent-llm.ts`: shared scheduler acquire/release, bounded multi-target fallback with
  per-target attempt bound, provider trace recording, circuit breaker preserved.
- Adapters (`openai-compat`, `anthropic`, `google`, `cohere`) now classify errors via the shared
  classifier and preserve response headers/model metadata.

Successful worker results remain in node state/artifacts/checkpoints; retries are per-node and
rotate compatible fallback order only for that node. The checkpoint scenario J proves completed
work is not re-run after resume.

## 7. New subtask result contract

`src/types/swarm/reliability.ts` + `src/swarm/contracts/subtask-result.ts`:
- `SubtaskResult` has taskId, title, objective, executionStatus (`completed`,
  `partially_completed`, `failed`, `blocked`, `skipped`, `cancelled`), verificationStatus
  (`verified`, `unverified`, `not_run`, rejected/needs_followup/etc), findings, deliverables,
  evidenceRefs, sources, assumptions, uncertainties, error (with retryability/failureKind/http
  status), artifacts, completionReason, model used, `consumedByFinalizer`, and overallState.
- Aggregation produces verified/provisional findings, missing deliverables, conflicts,
  failed/skipped lists, `hasUnverified`, and `allRequiredVerified`.
- Emitted as `subtask_result` events and persisted on `SwarmRun.subtaskResults`.

## 8. New finalization and verification gates

- `src/swarm/finalization.ts`: `isFinalizerNode`, `findFinalizerNode`, `isFinalizationRequired`,
  `evaluateFinalization`, `computeOverallRunStatus`, `enforceCompletionHonesty`,
  `buildFinalizationFooter`.
- `TaskGraph.getReadyNodes` and `skipUnreachableNodes` finalizer-specific readiness.
- Verifier: deterministic functional checks separated from semantic review (`functionalChecksPassed`,
  `semanticStatus`), provider outage always unverified, deterministic critical failures reject
  even if semantic review accepts, technical/claim checks integrated, deterministic gaps exposed
  in feedback/reason.
- Synthesizer: evidence-aware prompt (verified vs provisional blocks, original task as sole
  constraint source, evidence status, missing deliverables/conflicts/unresolved tasks), fallback
  models/priority, honesty rewrite of unsupported completion claims, technical correction notice,
  citation guard, finalization footer. Synthesis failure falls back to labelled deterministic
  partial assembly.

## 9. Technical artifact validation changes

`src/swarm/technical/artifact-validator.ts`: shared deterministic validator described in §5,
with severity levels and confidence score; integrated into `Verifier.verifyTask` as
`technical_artifact_quality` and `claim_integrity` checks, and into orchestrator final fallback
and synthesizer final answer.

## 10. Diagnostic and tracing improvements

- Run events added: `planning_decision`, `finalization_status`, `subtask_result`,
  `swarm_diagnostics`; wired through server executor events, server event types, client slice,
  client event union, and durable run output persistence (`swarmDiagnostics`, `finalization`,
  `subtaskResults`).
- `SwarmRunDiagnostics`: actual planning status/degraded reason, fallback roster status,
  subtasks completed/total, verification verified/unverified/rejected, final review status,
  finalization state/reason, overall status, provider call traces, technical validation counts.
- `ProviderCallTrace`: run/task/agent IDs, phase, provider, model, request ID, attempt,
  start/end, queue wait, duration, token usage, error category, HTTP status, provider code,
  failure kind, retryability, retry deadline, fallback decision, verification status.
- Records redact secrets (no API keys included in traces/events).

## 11. Important modified files

New:
- `src/types/swarm/reliability.ts`
- `src/swarm/providers/provider-failure.ts`
- `src/swarm/providers/model-request-scheduler.ts`
- `src/swarm/providers/model-candidates.ts`
- `src/swarm/contracts/subtask-result.ts`
- `src/swarm/technical/artifact-validator.ts`
- `src/swarm/finalization.ts`
- `src/test/swarm-reliability-v2.test.ts`
- `src/test/swarm-agent-llm-fallback.test.ts`

Modified:
- `src/swarm/agent-llm.ts`, `src/swarm/orchestrator.ts`, `src/swarm/synthesizer.ts`,
  `src/swarm/sub-agent.ts`, `src/swarm/decomposer.ts`, `src/swarm/task-graph.ts`
- `src/swarm/oqr/oqr-runtime.ts`, `src/swarm/oqr/oracle-compiler.ts`, `src/swarm/oqr/explorer.ts`
- `src/swarm/verification/verifier.ts`, `src/swarm/verification/llm-verifier.ts`
- `src/adapters/openai-compat/create-adapter.ts`, `src/adapters/anthropic/adapter.ts`,
  `src/adapters/google/adapter.ts`, `src/adapters/cohere/adapter.ts`
- `src/types/adapters.ts`, `src/types/swarm/run.ts`, `src/types/swarm/verification.ts`,
  `src/types/swarm/agent-runs.ts`
- `src/server/types.ts`, `src/server/executors/swarm-executor.ts`, `src/store/swarm-slice.ts`

## 12. Tests and actual results

Environment: Node v24.22.1. `npm ci` fails due pre-existing lockfile drift; dependencies installed
with `npm install --no-package-lock --no-audit --no-fund`. No lockfile/package changes.

- `npx tsc -p tsconfig.app.json --noEmit` → pass
- `npx tsc -p tsconfig.node.json --noEmit` → pass
- New suite: `npx vitest run src/test/swarm-reliability-v2.test.ts src/test/swarm-agent-llm-fallback.test.ts` → **31/31 pass**
- All Swarm tests excluding the pre-existing failing MCP hook-deny file: **25 files / 200 tests pass**
- Targeted compatibility suite (11 files incl. phase0, synthesizer, reliability, OQR, tools,
  runtime-e2e, all-models-planning, diagnostics regressions): **115/115 pass**
- Server-related tests (`swarm-agent-runs`, `server-durability`,
  `browser-server-differential-parity`): **40/41 pass**; the one UI live-reasoning test fails on
  unmodified HEAD too (verified in a clean worktree).
- `swarm-mcp-e2e.test.ts` hook-deny test: fails on unmodified HEAD too (verified in clean
  worktree); not introduced by this change.
- ESLint on changed source/test files: pass after fixing one regex escape and unused directive.

## 13. Before-and-after (Redis rate-limiter prompt)

| Aspect | Before | After (verified by deterministic regression suite) |
|---|---|---|
| OQR provider error | Generic warning; degraded planning not exposed | `planning_decision` + diagnostics show DEGRADED; validated Scout/Builder/Reviewer fallback with objectives, criteria, deps |
| Provider capacity | Independent retries; no reservation/cooldown | Shared scheduler per credential with priority/reserved slot, Retry-After cooldown, bounded queue |
| 429/error handling | Generic retryable flag; same model retried | Classified failure kinds, provider-aware fallback to configured compatible models, permanent errors not retried |
| Worker failure isolation | Whole run could stall/restart; siblings could be lost | Successful siblings preserved; selective node retry; checkpoint resume test J |
| Subtask results | Done/failed collapsed; unverified treated like completed | Explicit execution + verification states; provisional findings labelled; model/artifacts/error recorded |
| Review & finalize | Skipped when worker deps unverified | Runs after terminal deps; explicit finalization states; unavailable/failed never looks complete |
| Synthesis | Fluent answer hidden incomplete execution | Evidence-aware prompt/gate; unsupported completion/performance claims rewritten; missing work explicitly listed |
| Technical code | Invalid Lua/HMGET/arithmetic/Python passed through | Deterministic validator rejects invalid code/claims; scenario G/H prove rejection and qualification |
| Diagnostics | Limited visibility | Run diagnostics + per-provider call traces + per-subtask results persisted/emitted |

Note: no live provider calls or Redis execution runtime were available in this environment, so
the “after” column is proven by deterministic regression scenarios and fake-adapter transport
tests, not by a live OpenRouter/Redis benchmark.

## 14. Remaining limitations

- No persisted original run artifacts existed, so exact original HTTP status/provider body and
  model used for each call could not be confirmed beyond code-path evidence.
- No live provider credentials were available; real provider rate-limit behavior is validated via
  unit tests and fake adapters, not live traffic.
- Redis/Lua correctness is enforced by static deterministic checks and scenario assertions; no
  live Redis 5.1 Lua execution engine was available. Generated code should still be tested in a
  real Redis environment before production use.
- Two unrelated pre-existing test failures remain on baseline (`swarm-mcp-e2e.test.ts` hook-deny
  behavior and `swarm-agent-runs.test.tsx` live-reasoning UI test); left untouched to avoid scope
  creep and were confirmed against unmodified HEAD.
- `npm ci` remains affected by pre-existing lockfile drift; dependencies were installed without
  modifying package metadata/lockfile.

## Rulings made
- Fallback roster kept at 3 roles (Scout/Builder/Reviewer) with added criteria/rules to preserve
  existing public/test contracts; rejected a 4-role roster because existing tests require 3.
- Plain `Reviewer` role is not automatically a finalization gate; requires matching title/
  provenance so ordinary dependent reviewer work keeps strict verification gating.
- Provider outage maps to `unverified` rather than `rejected`; deterministic critical failures
  still reject. Cost if wrong: an unverified-but-plausible output stays provisional instead of
  being marked wrong, which is the honest direction.
- Deterministic synthesis fallback is always labelled `unavailable`/partial, never completed.
- No commit/push performed (not requested).
