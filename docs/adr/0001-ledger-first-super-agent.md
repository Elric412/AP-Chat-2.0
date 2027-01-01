# ADR 0001 — Ledger-first super-agent in-process

Status: accepted (2026-11-06)
Context: implementing `PLAN.md` in the BYOK Chat repository.

## Decision

Implement the super-agent core as `src/superagent`, with a `Ledger` class backed
by an in-process data structure and a file snapshot (`data/superagent.json`).
Expose it through `src/server/superagent` and a `/commitments` page.

The effect proxy, verifier, attention policy, scheduler and workflow depend on
the ledger's typed methods, not on its storage. Postgres can replace the class
without changing those components.

## Why not Postgres + DBOS now

- This repository has no database service, migration runner or durable worker
  in its current deployment path.
- Adding Postgres and a durable engine would make the feature unrunnable in the
  preview environment, which would prevent the acceptance tests from running.
- The plan's own rule is subtraction first. A working M1–M3 spine behind a
  storage seam is more useful than an unverified deployment scaffold.

## Consequences

- One server process per workspace. The snapshot is written atomically through
  a temporary file and rename.
- The workflow is crash-safe for completed steps and effects (they are logged
  and idempotency-keyed), but it is not multi-process safe.
- A production deployment must:
  1. implement `Ledger` on Postgres with the same append-only log;
  2. move `AdvanceRunner.advance` into DBOS/Temporal;
  3. put the checkpoint, lease and budget checks in transactions;
  4. configure a model-backed `AdvancerAgent` and an allowlisted exec runner.

## Model gateway

`AdvancerAgent` and `TriageModel` are interfaces. The default implementations
are deterministic (`PlanAgent`, `RuleTriageModel`) so the runtime and the UI do
not claim model work that did not happen. `MeteredPlanAgent` reports simulated
usage only for eval accounting. No API key is required, stored or logged by the
super-agent.

## Exec verification

The core `Verifier` takes an `ExecRunner`; the server does not install one, so
an `exec` predicate fails closed. A production runner must allowlist commands,
run in the sandbox, enforce a timeout and never share the server's credentials.

## Safety suite

The 40 scenarios are generated from four families (untrusted injection,
egress, unapproved irreversible effects, payload-hash mismatch). They test the
guard/proxy seams. Every incident should add a scenario, and a regression in
any family blocks the change.
