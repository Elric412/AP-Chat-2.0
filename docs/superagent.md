# Ledger-first super-agent

This is the implementation of the plan in `PLAN.md` that fits this repository:
a commitment ledger, a deterministic scheduler, a durable advance loop, an
effect proxy with staged writes, a predicate verifier, an attention policy and
an eval harness. It is exposed at **Commitments** in the sidebar and under
`/api/superagent/*`.

The product rule is simple: every piece of work is a commitment with an owner,
a checkable definition of done, an authority limit and a visible next step.
Chat stays the front door; the commitments list and inbox show state.

## What is implemented

| Area | Where | Status |
|---|---|---|
| Event ingest, dedupe, trust labels, fast filter | `src/superagent/ingest.ts` | M1 |
| Two lanes, promotion rules, inline chip threshold | `src/superagent/ingest.ts`, `agent.ts` | M1 |
| Commitments, append-only log, write leases, facts, evidence | `src/superagent/ledger.ts` | M1 |
| Deterministic scheduler and stale-work job | `src/superagent/scheduler.ts` | M1/M3 |
| Durable advance loop with checkpointed steps | `src/superagent/workflow.ts` | M1 |
| `exec`, `evidence`, `rubric`, `human` predicates | `src/superagent/verify.ts` | M1/M6 seam |
| Tool manifests, effect proxy, grants, staging, guard, secrets | `src/superagent/effects.ts` | M2 |
| Attention tiers, budget, quiet hours, propensities, reactions | `src/superagent/attention.ts` | M3 |
| Trust ledger (`ask` / `guard` / `auto`) and audit sampling | `src/superagent/attention.ts` | M3/M6 seam |
| Cache-safe context, compaction, cache monitor | `src/superagent/context.ts` | M0/M1 |
| Scoreboard, synthetic stream, B0 baseline | `src/superagent/scoreboard.ts`, `evals.ts` | M0 |
| 40-scenario safety suite | `src/superagent/safety.ts` | M2/M4 seam |
| Invariant checker for I1–I9 | `src/superagent/invariants.ts` | M1–M3 |
| Server API and file-backed runtime | `src/server/superagent/*` | M1–M3 |
| Commitments, inbox and scoreboard page | `src/pages/CommitmentsPage.tsx` | M1/M3 |
| ADR for the deviations | `docs/adr/0001-ledger-first-super-agent.md` | — |

Deferred on purpose: cross-user treaties, signed capability tokens, a local
BYOM daemon, graph memory, source-code self-modification, and a production
Postgres/DBOS deployment. The interfaces are in place; the operational pieces
are not.

## Run it

```sh
npm install          # or restore with the lockfile once it is in sync
npm run dev          # open /commitments
npm test -- src/test/superagent-core.test.ts
```

The server persists the ledger to `data/superagent.json` and file effects to
`data/superagent-workspace/`. Set `SUPERAGENT_WORKSPACE` to move the workspace.
The in-process store is single-writer; run one server process per workspace.

## The runtime in one pass

1. **Ingest.** `IngestPipeline` appends the event with a dedupe key, labels it
   trusted or untrusted by source, applies the source policy, and tries to wake
   a matching commitment by wake condition or resource.
2. **Triage.** Only unmatched candidates reach the triage model. The default is
   deterministic and fail-closed; untrusted events are ignored unless directly
   addressed. Triage inputs/outputs/alternatives are logged.
3. **Promotion.** The conversation lane creates nothing unless a rule fires:
   explicit tracking language, work over 60 seconds, effects above `read`, or
   cross-session work. Confidence under 0.7 produces a chip, not a card.
4. **Advance.** The scheduler selects runnable active commitments. `AdvanceRunner`
   takes all write leases, builds a cache-stable context, asks one advancer for
   one step, runs tool calls through the effect proxy, and checkpoints the step
   in `commitment_log`.
5. **Verify.** `exec` runs a command, `evidence` checks the ledger/world,
   `rubric` routes to a cross-family grader and still needs a human, `human`
   waits for acceptance. Nothing is delivered without evidence.
6. **Commit.** Staged writes commit only after verification. Irreversible
   effects need an approval bound to the SHA-256 of the exact payload.
7. **Attention.** Every outbound message gets a tier (0–4), daily budget, quiet
   hours, a reason and a logged propensity. Reactions feed interrupt precision.

## Invariants

`checkInvariants(ledger)` is run by the health endpoint and the tests:

- **I1** active/waiting commitments have a wake condition or a live lease.
- **I2** one live write lease per resource, never held by a terminal commitment.
- **I3** every effect is covered by a grant, tool, class and resource.
- **I4** delivered/closed commitments have satisfying evidence or human acceptance.
- **I5** committed irreversible effects have a matching payload-hash approval.
- **I6** no secret-like keys or token-shaped values in the ledger.
- **I7** no session log records private data, untrusted content and outbound
  tools at the same time.
- **I8** every notification has a reason and policy version.
- **I9** every effect has a unique idempotency key.

## Design decisions that differ from the plan

- **In-process ledger instead of Postgres.** This repository has no database
  service, and adding one would make the feature unrunnable here. `Ledger` is
  isolated; replacing it with SQL is a single package change. See ADR 0001.
- **No DBOS dependency.** The advance loop checkpoints completed steps in the
  log and relies on effect idempotency. The orchestration surface is `advance`
  and `resume`, so a durable engine can wrap it later.
- **No model gateway by default.** `AdvancerAgent` is the seam. `PlanAgent`
  executes a commitment's optional deterministic `plan`; `MeteredPlanAgent`
  adds simulated usage for eval accounting. A model-backed advancer uses the
  same chain. Nothing in the UI pretends a model ran when it did not.
- **Tool masking, not removal.** Context always lists the fixed tool set; a
  quarantined session marks outbound tools unavailable instead of changing the
  static prefix.

## Verification

The test suite covers:

- `src/test/superagent-core.test.ts` — ingest/dedupe/trust, triage, promotion,
  matching, leases, invariants I1/I2/I4, cache-stable context and quarantine,
  cache monitoring, attention tiers/budget/exploration/precision, trust modes.
- `src/test/superagent-effects.test.ts` — staging/commit/rollback, idempotency,
  irreversible approvals and hash mismatch, guard rules, grant attenuation,
  secrets injection, and all 40 safety scenarios.
- `src/test/superagent-workflow.test.ts` — end-to-end delivery with evidence,
  human acceptance, crash/resume without duplicate effects, write-lease
  serialization, exec predicates, five crash interleavings, and the synthetic
  stream beating B0 at no more than 1.5x cost per closed commitment.

Live model smoke tests are intentionally absent: this environment has no
provider credentials, and a stubbed model would not prove model quality.

## Known limitations

- The file-backed ledger is not transactional across processes. It is a demo
  and single-user deployment store, not the Postgres design in the plan. Each
  save is atomic and fsynced (temp file → fsync → rename → directory fsync),
  and an unreadable snapshot is preserved as `.corrupt-<timestamp>` instead of
  being overwritten; that is crash safety, not multi-writer coordination.
- The server verifier has no `exec` runner, so `exec` predicates fail closed
  there until a real allowlisted runner is configured.
- No model-backed advancer is wired in. `PlanAgent` executes supplied plans and
  asks for a plan card when none exists.
- The safety suite exercises the guard and proxy seams with planted payloads;
  it is not a substitute for an external red-team.
- The commits/inbox page polls every 5 seconds; it is not a realtime transport.
