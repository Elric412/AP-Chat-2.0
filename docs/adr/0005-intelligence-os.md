# ADR 0005 — Intelligence OS: one composition layer over the existing runtimes

Status: accepted, partially integrated.

## Context

AP-Chat already has an execution kernel, durable runs, an agent runner, a
swarm, research, Project Brain, Palimpsest, APX, background jobs and a harness.
Nine new requested capabilities (missions, environment twin, proof-carrying
execution, rehearsal, cognitive compilation, capability forge, causal memory,
stewards, evolution lab) overlap heavily with those systems. Building nine
independent frameworks would duplicate authorization, storage and lifecycles.

## Decision

1. Add one dependency-free domain package, `src/intelligence-os/`, that owns the
   missing policy and state: outcome contracts, objective graphs, environment
   provenance, action/evidence records, rehearsal selection, topology choice,
   capability lifecycle, procedures, steward findings and experiment scoring.
2. Reuse the kernel's vocabulary (`EffectKind`, `RiskClass`) by type-only import.
   Do not create a second effect taxonomy.
3. Persist through a typed `IntelligenceStore` port. Ship an in-memory store and
   a localStorage store; a server store can implement the same port later.
4. Inject authority and execution: `Authorizer`, `SandboxRunner`,
   `ExperimentRunner`. The package never runs tools, generated code or
   experiments itself.
5. Integrate into the product as one workspace at `/intelligence` instead of
   nine dashboards.

## Consequences

- The engine is testable without a browser, a server or a provider.
- Dispatch goes through the server. `src/server/intelligence-os/dispatch.ts`
  starts a run in the execution kernel after a readiness check, then links it.
  The domain package still records a caller-supplied link, so it does not depend
  on the kernel.
- The server store is durable (`DurableIntelligenceStore`). The localStorage
  snapshot stays single-user; the server API takes the tenant from the
  authenticated request and never from the payload.
- Capability validation and experiments have no live environment in the page;
  they are implemented and tested against injected runners and refuse when the
  runner reports no isolation. The server runner reports the host probe verdict
  and requires `AP_INTELLIGENCE_SANDBOX=os` before it claims isolation.

## Addendum: server integration

Later work added `src/server/intelligence-os/` without changing the package
boundary. The store port is implemented over `DurableStore`; dispatch starts a
real kernel run; recovery moves a mission with a lost run to
`requires_reconciliation`. Protected experiment evaluation is still unwired and
refuses instead of producing a score.

## Rejected alternatives

- New agent framework per pillar: duplicates lifecycles and authorization.
- Treating a git worktree as a sandbox: false security claim.
- Storing model confidence as evidence: unverifiable and ungameable only by
  convention.
- One scalar benchmark score for self-evolution: easy to game; we use protected
  cases plus explicit gaming signals.
