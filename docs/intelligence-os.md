# Intelligence OS

`src/intelligence-os/` is one domain package for nine responsibilities that used
to have no shared vocabulary: missions, the environment twin, proof-carrying
execution, rehearsal, cognitive planning, capability forging, procedural memory,
project stewards and the evolution lab. It is a policy and state layer, **not** a
second execution engine.

## What is authoritative here, and what stays where it was

| Concern | Authoritative | Notes |
|---|---|---|
| Mission state, outcome contract, objective graph | `intelligence-os/mission.ts` | Durable, versioned, validated. |
| Budget reservation | `intelligence-os/allocator.ts` | One tree per mission; siblings cannot over-commit. |
| Environment graph and change detection | `intelligence-os/environment.ts` | Content-hash based; Project Brain still owns parser-backed indexing and retrieval. |
| Action contracts and evidence | `intelligence-os/proof.ts` | Authorization is an injected port from the existing permission system. |
| Rehearsal selection | `intelligence-os/rehearsal.ts` | Requires an isolation verdict from the real sandbox. |
| Topology choice | `intelligence-os/cognition.ts` | Deterministic scoring over observed task signals; not keyword routing. |
| Capability lifecycle | `intelligence-os/capability.ts` | Validation calls an injected `SandboxRunner`; it never runs generated code itself. |
| Procedure/causal memory | `intelligence-os/memory.ts` | Refuses writes without memory consent; associations are not labelled causal. |
| Steward findings | `intelligence-os/steward.ts` | Deterministic checks first, dedupe and cooldown, read-only by default. |
| Experiment scoring | `intelligence-os/evolution.ts` | Protected cases are withheld from generation; promotion needs human approval. |
| Tool dispatch, run lifecycle, retries | `src/execution/*` | Unchanged. This package can only call it through a caller-supplied port. |
| Chat/Agent/Research/Swarm execution | existing runtimes | Objectives link to runs; the engine does not launch them. |

## Guarantees enforced in code

1. **Legal transitions only.** Mission, objective, capability and experiment
   states move through explicit tables; an illegal move returns a typed refusal.
2. **Evidence gates completion.** A mission completes only when every mandatory
   success condition has trusted evidence at or above its required strength and
   every objective is finished. A model claim cannot satisfy a deterministic
   condition.
3. **Fail-closed authorization.** An action runs only after the injected
   authorizer allows it and every precondition holds. Absence of a verdict is a
   denial.
4. **Unknown means unknown.** A write with no postconditions, or a write that
   threw after dispatch, is reported as `unknown_outcome` or
   `reconciliation_required` — never success.
5. **Hierarchical budget.** Reservations check every ancestor, so two children
   cannot both spend the last token. Unused reservation returns on consumption.
6. **Isolation is not assumed.** Rehearsal and capability validation refuse when
   the caller cannot show an OS-enforced isolation verdict. A worktree is not
   treated as a boundary.
7. **Consent is checked at the write boundary.** With memory recording off, no
   episode is stored. Retrieval also requires consent.
8. **Evaluation separation.** Protected cases live in their own collection; the
   candidate generator only sees `publicCases`. A candidate that touches
   evaluation code, or whose evaluator digest changed, is rejected.
9. **Browser workspace denies actions.** `createBrowserIntelligence` supplies a
   deny-by-default authorizer and an honest "no sandbox" verdict.

## Workspace

`/intelligence` (nav: Intelligence) shows missions, the environment twin,
stewards, the registry and the server runtime. The local tabs write to
`localStorage` under `ap-intelligence-os/v1`; a corrupt or older snapshot is
discarded rather than trusted. The local tabs can create and govern missions,
compile a plan, scan selected files and run steward checks. The Server tab reads
and writes the durable server store through `/api/intelligence-os` and can start
a real run for a ready objective.

## Server runtime

`src/server/intelligence-os/` makes missions durable on the server and lets a
ready objective start a real run.

- **Store.** `DurableIntelligenceStore` implements the same port over the
  server's `DurableStore`. Missions, evidence, plans, allocations and the event
  journal share its atomic snapshot and backup. No second database exists.
- **API.** `/api/intelligence-os` (`routes.ts`): overview, create mission, read
  mission, dispatch an objective, reconcile, and validate a capability. The
  tenant is always `req.user.id`; a mission from another tenant is a 404.
- **Dispatch.** `dispatch.ts` builds the request from the objective, checks
  readiness first, starts a run in the existing execution kernel, and links the
  run only after it exists. A failed compile changes nothing. An orphaned run is
  reported with its id. Optional deliverables are validated before compile.
- **Recovery.** `reconcileMissions` moves a mission whose running objective has
  no live run to `requires_reconciliation`. It never assumes failure.
- **Sandbox.** `ServerSandboxRunner` reports the host probe verdict
  (`probeSandbox`). Tests run only when the host enforces OS isolation *and* the
  deployment sets `AP_INTELLIGENCE_SANDBOX=os`; otherwise validation refuses.
  The VM path is not called an OS boundary.
- **Page.** The Server tab lists server missions and dispatches a ready
  objective. Refusals are shown as refusals.

## Deliberate limits

- A started run is not a completed objective. Completion still needs verified
  evidence; nothing marks success from a run's status alone.
- Protected experiment evaluation is not wired: the server experiment runner
  refuses instead of inventing a score.
- The browser scanner is regex-based and says so (`import_regex` provenance).
- Evaluation results in this repository are synthetic (deterministic test
  runners), not benchmark claims about task quality.

## Tests

`src/test/intelligence-os-core.test.ts`, `-pillars.test.ts`, `-flows.test.ts`:
66 tests covering transitions, cycles, evidence strength, tenant scope, budget
accounting, same-size edits, impact analysis, precondition/postcondition
verification, topology selection, rehearsal selection, capability lifecycle,
memory consent and transfer, steward dedupe, evaluator gaming and one
cross-pillar mission flow.

`src/test/intelligence-os-server.test.ts`: 7 tests over the real durable store
in a temp directory — restart persistence, journal sequence continuity,
snapshot round-trip, dispatch linking, refusal without a run, unchanged mission
after a failed start, tenant scope and reconciliation.
