# Frontier intelligence — architecture and ownership

This document records the ownership boundary for the frontier-intelligence work
and what this increment actually added. It extends
`docs/architecture-ownership.md`; it does not replace it.

## Ownership stays where it already was

| Concern | Owner | This increment |
|---|---|---|
| Structured objective | `src/execution/compiler.ts` + `types.ts` (`IntentContract`) | added deterministic contradiction and scope analysis before a plan is built |
| Durable execution | `src/execution/kernel.ts`, `store.ts` | unchanged |
| Authorization | `src/execution/policy.ts` | unchanged; no new grant path |
| Verification | `src/execution/verification.ts` | added a derived verification plan and a generated-suite review |
| Tool authority | tool registry + `policy.ts` | unchanged |
| Capability composition | `src/apx/`, `execution/capabilities.ts` | unchanged |
| Memory | Palimpsest, `execution/experience.ts` | unchanged |
| Project understanding | `src/project-brain/` | unchanged |
| Failure awareness | `execution/health.ts`, `agent/anti-loop.ts` | added a trajectory predictor, surfaced as an advisory health finding |
| Multi-model review | `src/intelligence/consensus.ts` + `src/server/intelligence/` | claims, evidence checks, dissent and abstention; server route calls the provider adapters |
| Proactive project intelligence | `src/project-brain/proactive.ts` | read-only deterministic scans, deduplicating monitor, owner-scoped route |
| Computer use | — | removed: no browser driver exists in this repository |
| Visual-to-code | — | removed: no render-measurement source exists in this repository |

## The data flow this increment added

```text
request
  → compiler: requirements (provenance)
  → intent-analysis: contradictions? unbounded destructive scope?
      → yes: status needs_clarification, no graph, questions returned
  → criteria → verification-plan: which checks would establish the contract
  → graph → validation → kernel (unchanged)
kernel journal
  → failure-prediction: ordered step signals → risk band + intervention
  → health report (advisory finding, run status untouched)
```

## Invariants

1. A model may not resolve a contradiction or a scope ambiguity. Only a new user
   request can, and it produces a new contract.
2. An unresolved `authorization` or `both` ambiguity means no graph and no run.
   The compiler returns `needs_clarification` even when every deliverable is
   supplied.
3. The verification plan is a pure function of the contract. It is persisted only
   as part of the compile result; it does not change the graph.
4. Generated tests are hypotheses. `assessGeneratedTestSuite` can reject a suite
   that cannot fail; it never turns one into evidence.
5. The failure predictor is advisory. `halt` is a recommendation and no kernel
   path reads it.
6. No new persistence, no schema migration. `CompileResult.verificationPlan` is
   an additive in-memory field; stored runs keep `intent` and `spec` unchanged.
   Proactive monitor state is a versioned snapshot that a caller may store; no
   table was added.
7. A consensus result can conclude a claim only from a check that supports it.
   Model agreement alone stays `unresolved`, and a judge that changes its pick
   when the order changes is marked unreliable instead of averaged in.
8. A review request without a usable provider credential is refused. One model
   is never presented as a multi-model review.

## Honest limitations

- Contradiction detection compares normalized requirement sentences. It catches a
  direct "must X" / "must not X" pair; it does not catch semantic opposites
  ("use tabs" / "indent with spaces").
- Scope detection matches destructive verbs with unbounded quantifiers. A
  destructive request that names a target passes analysis and is still governed
  by policy and approval.
- The verification plan names the checks a task needs, and reports gaps. It does
  not execute them; execution remains the kernel's job.
- Failure prediction has no labelled corpus here, so no precision/recall number is
  claimed. Its rules are visible and each fires on a fixture the tests exercise.
- Computer use and visual-to-code were removed rather than kept without an
  adapter. A driver interface with no driver is scaffold: it cannot act on a
  page, and a test double proves only the double.
- Consensus is wired to `POST /api/intelligence/consensus`. No latency, cost or
  accuracy number exists yet, and no client calls the route.
- The proactive scanner is read-only. It is reachable through
  `GET /api/projects/:projectId/proactive`, reads at most 400 candidate files per
  request, and nothing schedules it yet.
- The visual comparator consumes measured boxes. It does not decode an image, so
  a claim about a screenshot needs a real render-measurement adapter first.
