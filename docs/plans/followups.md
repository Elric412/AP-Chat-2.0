# Follow-ups (not fixed in this pass)

These are real defects observed while implementing PLAN.md but outside the
change being made. They are recorded, not silently dropped.

## Reliability

- **Soft failures are now visible (2026-11-28).** Memory, compaction, skills and
  storage failures route through `src/lib/degradation.ts`: one durable error-log
  entry plus one UI notice per feature per session. The remaining `console.warn`
  sites are diagnostics, not user-visible degradation.
- **Architecture map.** `docs/architecture-ownership.md` records which layer owns
  what and which path is authoritative per concern;
  `src/test/architecture-boundaries.test.ts` enforces the dependency direction.

- **RUN-7 — checkpoints: fixed (2026-12-02).** The server executor persists a
  `RunCheckpoint` after every model turn (`onCheckpoint`), resumes the durable
  task with `AgentTaskRuntime.resume`, merges the task's completed calls with
  the checkpoint's (deduped by signature) and passes `initialTurn`. The
  checkpoint's turn is now `initialTurn + iter`: it used to restart at 0 on a
  resume, so each recovery understated the turns already spent. Covered by
  `chat-executor-plan.test.ts` (resume restores the plan, writes a monotonic
  checkpoint) and `agent-resume.test.ts` (side-effect dedupe).
- **Startup recovery against a stale lease: fixed (2026-12-02).** `claimHost`
  already treats an expired lease as claimable, but recovery ran once at boot.
  `server/execution/startup-recovery.ts` now retries a lease conflict on a
  bounded interval (`AP_RECOVERY_RETRY_MS`, default 30s, `0` disables) without
  blocking boot, stops on any other failure, and stops with the process.
  Covered by `startup-recovery.test.ts`.
- **RUN-8 — event log: fixed (2026-12-02).** Durable-store events are now an
  append-only journal (`<data>/events/<runId>.ndjson`, atomic rewrite for
  migration) and the snapshot no longer serialises them. Streaming deltas are
  buffered in memory and appended once per save flush (open → write → fsync),
  so a token stream no longer opens the file per delta; the journal and the
  snapshot therefore share one durability point (up to one debounce interval,
  250 ms, is lost on a hard crash). A
  legacy snapshot's events are merged and migrated once on load; a run whose
  journal cannot be written keeps its events in the snapshot, so nothing is
  dropped. A torn journal tail is skipped. Covered by `server-durability.test.ts`
  (snapshot size, legacy migration, torn tail, write-failure fallback).
- **RUN-9 — Cloud Run cold-start cost.** `cloudbuild.yaml` now deploys with
  `--timeout 3600s --no-cpu-throttling` and `TRUST_PROXY_HOPS=1`, which is what
  long runs and SSE streams need. It also keeps CPU allocated while idle, so a
  constantly-warm instance costs more than a request-driven one. That cost is a
  deliberate trade for not killing jobs at 300s; revisit if the bill matters.

_Fixed in this pass: RUN-9 (Cloud Run timeout/CPU) and RUN-10 (SSE resume)._

## Research

- The research **gather** loop is still the deterministic engine: the new layer
  writes the article from verified notes, but planner/worker decomposition with
  parallel sub-agents (RES-C in the plan) is not implemented. The engine's
  saturation and frontier logic remain the only coverage loop.
- Provider governor is wired into the agent runner (chat, agent, swarm
  sub-agents) **and the research model adapter** (2026-12-02): the advisor
  acquires the same per-credential slot, reports success/rate-limit, and always
  releases it. Covered by `research-model-adapter.test.ts`.
- `TIER_CAPS[4].wallMs` (30 min) now matches `DEFAULT_RUN_BUDGETS['research-deep'].softMs`,
  but the engine does not itself stop gathering at the phase clock; the
  executor relies on the soft wrap-up. See `src/research/llm/phase-clock.ts`.

## Tools and swarm

- **TOOL-3 drift.** The default branch now logs loudly, but there is still no
  test asserting that every registered tool has an executor case. A parity test
  needs the executor to publish the names it handles; every way of publishing
  them (a handler map or a name set) is a second list that can drift from the
  `if`/`switch` it is meant to describe, so the test would move the risk rather
  than remove it. A real fix is a single registry-driven dispatch table, which
  is a refactor of both executors, not a test.

_Fixed in this pass: **SWM-6** — the swarm tool runner now takes both timeout and
retry policy from the tool registry (`getToolSpec`), so `read_file` retries per
its `READ_ONLY_RETRY` policy and a tool with no registry entry fails loudly

- **JOB-SE** — durable job side-effect classification now consults the canonical
  tool contract (`getToolContract`) in addition to the registry retryPolicy, so a
  tool is only retried when both agree (`safeToRetry`). Prevents jobs from
  repeating a write the kernel would refuse to retry.
instead of being given a flat 30 s._
- Swarm experience recording uses `iterations: 1` and empty invocations; the
  RSI signal for swarms remains coarse.

## Security

- **SEC-13.** `LEGACY_FALLBACK_SECRET` is still present to decrypt old records.
  Remove it after a migration window.
- **SEC-14.** The client still auto-creates a passwordless vault on first run.
  The documentation half is **fixed** (2026-11-28): the README now names browser
  mode and run-server mode explicitly and says what the vault does and does not
  protect. Vault onboarding — whether to offer a passphrase — remains a product
  decision and is unchanged.

_Fixed in this pass: **SEC-11** (the Gemini proxy sends the key only in the
`x-goog-api-key` header), **DATA-1** (the experiment record persists the
measured `tokenRatio`), **DATA-2** (a message may only be written into the
conversation named in the route) and **DATA-3** (cancel/pause/resume report the
run's actual status, with 409 when the transition is not possible).

_Later fix: **SEC-9** — `/api` parses at most 10 MB in both entry points and on
the archive upload route.__
