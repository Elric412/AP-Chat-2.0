# Architecture ownership

Eight orchestration stacks live under one shell. That is a deliberate choice —
each was built to answer a different question — but it only stays workable if
the shared vocabulary is written down. This file is the map: what each layer
owns, what it may import, and which path is authoritative for each concern.

`src/test/architecture-boundaries.test.ts` enforces the rule column; the rest is
review guidance.

## Layers and what they own

| Layer | Owns | Must not import |
|---|---|---|
| `src/components`, `src/pages` | rendering, local UI state, input handling | (top of the graph) |
| `src/store` | the one client state tree (Zustand slices) | `src/server` |
| `src/hooks` | bridges between store, engine and components | `src/server` |
| `src/engine` | chat-turn orchestration for the browser | `src/components`, `src/pages` |
| `src/adapters` | provider wire formats, one file per provider | `src/server`, `src/store`, render layer |
| `src/execution` | durable kernel: tools, policy, journal, replay, approvals | render layer |
| `src/agent`, `src/swarm` | single-agent loop and multi-agent graph respectively | render layer |
| `src/superagent` | ledger-first long-horizon commitments | render layer |
| `src/apx` | capability fabric (artifacts, grants, registry generations) over the kernel | render layer |
| `src/intelligence` | RSI, RLM, continual-learning loops | render layer |
| `src/intelligence-os` | mission/outcome state, environment graph, action evidence, rehearsal, cognitive plans, capability lifecycle, procedures, stewards, experiments | render layer (browser composition only), `src/server` |
| `src/infrastructure` | pure domain contracts: execution identity, canonical event envelope, credential/egress media policy, backend capability reporting, schedules, improvement/maintenance contracts | render layer, store, DOM, database drivers |
| `src/server/infrastructure` | durable implementations on the execution SQLite handle: events, artifact revisions, turn coordination, automations, improvement ledger, maintenance guardian ledger, usage attribution, HTTP routes | `src/store`, render layer |
| `src/apni` | adaptive intelligence: contextual preference beliefs, empirical competence, typed learning relationships, behaviour-policy snapshots, adaptation proposals, recipes, friction, proactive governance | `src/memory/palimpsest` (it is not a memory engine), `src/apx` (it does not create capabilities), provider adapters (it changes no weights) |
| `src/server/intelligence-os` | durable Intelligence OS records, objective dispatch into the execution kernel, run reconciliation, sandbox probe | `src/intelligence-os` (domain only), `src/execution` |
| `src/research` | deterministic gather → verified notes → article | render layer |
| `src/memory` | unified memory service + the Palimpsest engine | render layer |
| `src/session` | append-only event log and projections | render layer |
| `src/plugin` | plugin context/host, mount and unmount | render layer |
| `src/server` | the optional run server: HTTP API, executors, durable store | `src/store`, render layer |

## The authoritative path per concern

When two implementations disagree, this is the tiebreak. Divergence between them
is a bug, not a preference.

| Concern | Authoritative | Notes |
|---|---|---|
| Chat turn (browser) | `src/hooks/local-chat-runner.ts` | stream → session recorder → store |
| Chat turn (server) | `src/server/executors/chat-executor.ts` | must stay behaviourally equal to the browser path |
| Turn capability policy | `src/lib/mode-runtime.ts` → `resolveTurnPolicy()` | resolved once per turn from the mode profile, the host's capabilities and the user's switches; executors and gates consume it instead of re-reading `agentMode` |
| Tool inventory | `src/tools/registry.ts` (plugin-provided) | gates are the authorization boundary |
| Tool result overflow | `src/tools/spill.ts` | one marker format, one reader (`read_spill`) |
| Transcript replay | `src/session/projections.ts` | the message tree still drives the live UI (Phase 3b) |
| Memory | `src/memory/memory-service.ts` | browser and server differ only in backend |
| Agent Mode plan | `src/agent/task-runtime.ts` | the model's `update_plan` is adopted into the task, so the panel projection and the completion gate read one object |
| Durable runs | `src/execution/store.ts` (SQLite, WAL) | the JSON snapshot store is legacy |
| Chat run events | `src/server/storage/durable-store.ts` (`<data>/events/<runId>.ndjson`) | append-only journal, buffered and flushed with each save (open/write/fsync once per flush); the snapshot no longer carries the event log |
| Run checkpoints | `durable-store.putRunCheckpoint` + `agent/task-runtime` | one resume point per run; the task state is the durable plan |
| Swarm checkpoints | `src/swarm/checkpoint.ts` (v2 schema) + `durable-store.putSwarmCheckpoint` | distinct namespace from Agent Mode `RunCheckpoint`; run-scoped, context-fingerprinted, strict-accept restore only |
| Long-horizon commitments | `src/superagent/ledger.ts` | single process by design (ADR 0001) |
| Provider capabilities | `src/constants/model-registry.ts` | data, not branching |
| Mission state and evidence gates | `src/intelligence-os/mission.ts` | durable, validated; sees runs through caller-supplied links |
| Environment graph provenance | `src/intelligence-os/environment.ts` | Project Brain still owns parser-backed indexing |
| Consequential action proof | `src/intelligence-os/proof.ts` | authorization injected from the kernel's decision |
| Intelligence OS budget | `src/intelligence-os/allocator.ts` | per-mission tree; no independent copies |
| Adaptive behaviour policy | `src/apni/compile.ts` | one immutable snapshot per turn; wired into both chat executors through `src/apni/chat-bridge.ts` |
| Learned user preferences and competence | `src/apni/engine.ts` | evidence-linked; explicit instructions outrank inferred beliefs; no lever grants authority |
| Canonical conversation/execution events | `src/server/infrastructure/event-store.ts` (`conv_events` on the execution SQLite handle) | append-only, per-stream sequence, idempotency key per tenant stream, tenant-scoped reads; existing run/job/agent event stores remain their own subsystems |
| Immutable artifact revisions | `src/server/infrastructure/artifact-revisions.ts` over `ContentObjectStore` | content stays in the object store; CAS on the current-revision pointer; digest checked on read; per-tenant quota |
| Durable turns | `src/server/infrastructure/turn-coordinator.ts` (`infra_turns`) | FIFO per conversation, one running turn per conversation, lease + fence, idempotent submission, explicit cancellation wins |
| Recurring automations | `src/infrastructure/schedule.ts` + `src/server/infrastructure/automations.ts` (`infra_automations`, `infra_automation_runs`) | fixed grid, `(automation_id, scheduled_slot)` unique, missed policies skip/once/all with catch-up bound |
| Improvement experiments | `src/infrastructure/evolution.ts` + `src/server/infrastructure/evolution-ledger.ts` | hypotheses cite trace event ids; evaluation is deterministic; rejected experiments stay stored and repeat requires new evidence |
| Live maintenance activation | `src/infrastructure/maintenance.ts` + `src/server/infrastructure/maintenance-ledger.ts` | narrow allowlisted operations; verification, approval, health gate, rollback; autonomy uses the existing RSI modes (`controlled_adaptive` gates autonomous activation) |
| Backend network/credential policy | `src/infrastructure/capabilities.ts`, `credential-policy.ts`, `egress-policy.ts` | capability reports must be honest; restricted networking fails closed when a backend lacks per-host enforcement; these modules are policy cores, not a running proxy |
| Model usage and cost attribution | `src/server/infrastructure/usage-ledger.ts` (`infra_usage_records`) | lineage-keyed records; unknown usage/cost stays unknown; parent run rollup counts each record once |

## Security boundaries that are not what they look like

- **Server-side PTC does not exist.** `worker_threads` is a crash boundary, not a
  privilege boundary — the program shares the process's env, filesystem and
  network. `createNodePtcRuntime` refuses, and `resolveTurnPolicy` cannot grant
  `intelligence.ptc` to a `server` target. Do not re-enable it without an
  OS-enforced boundary; see `docs/harness.md` §2.
- **Browser PTC is a capability boundary, not a sandbox.** It runs in a Web
  Worker with ambient capabilities removed and message validation, but the
  worker is same-origin. A `script-src` CSP is what stops a dynamic `import()`
  from fetching a remote module.
- **An APX capability grant is authorization, not isolation.** Native
  in-process plugin code runs with the app's privileges.
- **The egress policy engine is not yet a traffic proxy.** `evaluateEgressRequest`,
  `evaluateRedirect` and `substituteCredentialPlaceholders` enforce destination,
  private-address and credential decisions when a caller routes through them.
  No workspace backend routes its traffic through this layer yet, and every
  backend reports `perHostNetworkPolicy: false` and `credentialSubstitution:
  false`; scoped credentials therefore fail closed instead of degrading to open
  networking.

## Known debt (deliberately not fixed yet)

These are real and recorded rather than hidden. Each needs a design pass, not a
drive-by edit.

- ~~RUN-7 — checkpoints.~~ **Resolved:** the server executor persists a run
  checkpoint after every turn and resumes the durable task on a reclaim; the
  checkpoint's turn is monotonic across resumes. See `docs/agent-runtime.md`.
- ~~RUN-8 — snapshot write cost.~~ **Resolved:** events are an append-only
  per-run journal, so a save no longer grows with the event history. A legacy
  snapshot is migrated once; a journal write failure falls back to keeping the
  run's events in the snapshot.
- **Startup after an unclean shutdown.** Recovery now retries while another
  host holds the execution lease, but the process still serves traffic before
  recovery has completed. It reports the durable pre-recovery state; a future
  readiness gate could hold execution routes until `start()` resolves.
- **God files.** `execution/kernel.ts` (1971 lines), `constants/model-registry.ts`
  (1885), `research/engine.ts` (1778), `apx/supervisor.ts` (1753). Splitting
  them is a refactor with no user-visible change; it should happen behind the
  suites that already cover them, one file at a time.
- **Two chat loops.** The browser and server executors are separate
  implementations of one contract. Every feature must be added twice; the
  eventual fix is one loop with two transports.
