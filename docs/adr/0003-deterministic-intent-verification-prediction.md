# ADR 0003 — Intent analysis, verification planning and failure prediction stay deterministic

Status: accepted (2026-12-10)
Context: the frontier-intelligence brief asks for an intent compiler that
surfaces contradiction and authority ambiguity, self-generated verification
environments, and predictive failure intelligence.

## Decision

Add three pure modules under `src/execution/` and wire two of them into existing
call paths:

- `intent-analysis.ts` — detects a requirement and its negation, and a
  destructive action with no bounded target. Called by `compileTask`.
- `verification-plan.ts` — derives the checks a contract needs from the contract.
  Returned on `CompileResult.verificationPlan`.
- `failure-prediction.ts` — reads a trajectory and returns a risk band, the
  signals behind it, and a recommended intervention. `checkHealth` calls it for
  live runs and emits an advisory finding.

No new persistence, no schema version bump, no new dependency, no second
planning entry point.

## Why not let a model resolve these

A contradiction about *what to deliver* and a question about *what is
authorized* are both answered by the user, not by the agent that wants to act.
A model that resolves "must not delete" into "delete" widens its own authority;
that is the confused-deputy failure the brief prohibits. Deterministic string
and policy rules are inspectable and testable, and a wrong answer can only ask
the user an unnecessary question, never grant a permission.

The same reasoning applies to verification: the plan is derived from the
contract, so a later plan revision cannot quietly drop the check that would have
caught it. Model-written tests are still useful, but they are reviewed by
`assessGeneratedTestSuite`, which can reject a suite but never accept one as
proof.

## Why the health wiring is advisory

`checkHealth` is diagnostic by contract ("nothing here changes policy, budgets or
permissions"). A prediction that stopped a run would make a heuristic an
authority. The predictor therefore returns `halt` as a recommendation, the health
report exposes it with `haltRecommended`, and the kernel does not read it.

## Consequences

- A request with a contradiction or an unbounded destructive scope now returns
  `needs_clarification` with no graph, where it previously compiled.
- `CompileResult` gained a required `verificationPlan` field. Four compile-result
  constructors outside `compileTask` (APX workflow, replay fork, two test
  fixtures) derive it explicitly.
- Prediction quality is unmeasured. The rules are the specification; a labelled
  corpus and a false-alarm measurement are the next step before anything acts on
  a prediction.
