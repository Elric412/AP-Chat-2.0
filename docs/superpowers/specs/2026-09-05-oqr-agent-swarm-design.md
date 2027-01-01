# OQR Agent Swarm MVP Design

## Goal

Add an opt-in Oracle-Query Runtime (OQR) execution mode to the existing swarm without replacing the legacy orchestrator. OQR must pay exploration cost once, fork only across explicit contractable boundaries, share repeated understanding work, expose residual risk, and preserve the existing TaskGraph, SubAgent, verification, synthesis, telemetry, budgets, and abort semantics.

## Scope

This first vertical slice implements the control-plane semantics that can be made reliable inside the current TypeScript runtime:

- `executionMode: 'legacy' | 'oqr'`, defaulting to `legacy`.
- Oracle compilation into structured acceptance criteria.
- A width-1 explorer that proposes regions and boundary contracts before implementation fan-out.
- A deterministic partition optimizer that rejects weak/tiny/non-contractable cuts.
- An in-memory content-addressed cognitive query cache with single-flight deduplication and dependency invalidation.
- An inspectable belief state over oracles and residual-risk calculation.
- A deterministic VOI action scorer for task/oracle/review actions.
- A conflict radar with sticky leases over generic resources (file/symbol/contract keys).
- OQR RunEvents so the existing UI/event stream can observe compilation, exploration, partitioning, cache behavior, risk, and conflicts.
- An OQR planning runtime that produces the same authoritative `TaskGraph` consumed by the existing execution loop.

## Explicitly deferred

SCIP/tree-sitter indexing, coverage test-to-code maps, mutation testing, Pact/OpenAPI generation, Firecracker/overlayfs/worktrees, distributed workers, hidden-oracle model-family enforcement, symbol-level OCC, learned belief calibration, portfolio best-of-N, and cross-run CAS persistence.

## Architecture

`Orchestrator.executeRun` remains the lifecycle owner. In legacy mode it keeps the current route/decompose path unchanged. In OQR mode it delegates only planning to `OQRRuntime.plan`, receiving an ordinary `TaskGraph` plus OQR state. The existing frontier scheduler, `executeNode`, verifier, artifacts, synthesizer, memory, telemetry, and abort handling remain shared.

OQR planning order is fixed:

1. Compile oracles.
2. Initialize belief state.
3. Explore once with a strong model.
4. Evaluate proposed regions with deterministic partition rules.
5. Build either a single implementation node or a forked TaskGraph whose branch contracts are embedded in each branch instruction/contract.
6. Emit inspectable OQR events.

The OQR planner never fans out before step 4.

## Oracle model

Oracles are data, never arbitrary executable model code. Phase 1 supports criterion, invariant, static-check, evidence-rubric, and tool-check descriptors. Oracle compilation uses schema-validated JSON. Compilation failure falls back to one required criterion based on the user's original task so OQR cannot fail closed solely because a planner emitted malformed JSON.

Beliefs use explicit table priors. Required deterministic failures are represented as blocking evidence; Phase 1 does not invent a fake repository test harness when the task has none.

## World/query model

Phase 1 introduces a cache primitive rather than pretending to have a full symbol graph. Query keys include normalized query identity plus caller-supplied dependency content hashes. Concurrent identical misses join one in-flight computation. Reverse dependency indexes provide precise invalidation for known dependencies. Unknown dependency closures must be marked coarse by callers and keyed conservatively.

## Partitioning

An LLM explorer may propose regions, but it cannot authorize parallelism. `PartitionOptimizer` deterministically requires:

- at least two regions,
- every region above `minWorkScorePerBranch`,
- every cross-region boundary marked contractable,
- branch count within configured concurrency/branch caps.

If any condition fails, width 1 wins. This is intentionally conservative.

## Conflict radar

Phase 1 tracks generic `ConflictResource` keys. The first active branch becomes lease holder unless a later call explicitly provides a higher sunk-work score before the lease is established. Leases remain sticky until release. Overlap emits structured conflict information; orchestration-level pausing is deferred until tool write events expose stable resource identities.

## Stop/risk semantics

`BeliefState` computes residual risk as the weighted sum of `(1 - p)` plus contradiction and unverified-judged penalties. `VOIScheduler` ranks admissible actions by expected risk reduction divided by expected cost. Mandatory checks are never suppressible by low VOI.

Phase 1 exposes the risk machinery and stop decision events but does not claim calibrated probabilities. Full oracle execution against repository code is Phase 2.

## Compatibility invariants

1. Legacy remains the default and its route/decompose path is unchanged.
2. OQR uses the existing authoritative TaskGraph, not a second workflow graph.
3. OQR explores before any fork.
4. Exploration happens once per OQR planning pass.
5. Forking requires all proposed cross-region boundaries to be contractable.
6. Query cache single-flight ensures identical concurrent queries compute once.
7. Required checks cannot be skipped by the VOI scorer.
8. OQR state and stop reasoning remain inspectable through typed events.
9. Abort/budget/concurrency behavior continues to be enforced by the existing orchestrator and AgentPool.
10. Uncertainty biases toward width 1.

## Testing

Vitest coverage will target public seams: cache hit/miss/single-flight/invalidation, partition acceptance/rejection, belief updates and residual risk, VOI mandatory-action handling, radar sticky leases, oracle compiler fallback/schema behavior, explorer fallback/schema behavior, and OQR planning ordering. Existing swarm tests must remain source-compatible because all config additions are optional.
