# APX 2.0 — capability fabric

APX is the extension fabric for ap-chat. It lets built-in modules, declarative
workflows, external protocol integrations and agent-composed capabilities
cooperate without creating a second execution engine, scheduler or event
journal.

The rule that shapes every module:

> Almost every product capability should be replaceable. The authority that
> governs what can execute, how it executes, and what becomes durable remains
> with the host kernel.

APX is not a marketplace and not a sandbox. Native code loaded into the process
is trusted code; the fabric bounds its **authority**, not its memory safety.

## Repository map

APX composes with these existing systems instead of replacing them:

| Concern | Existing owner | How APX uses it |
| --- | --- | --- |
| Execution authority | `src/execution/kernel.ts` | every invocation is a kernel tool dispatch |
| Durable facts | `src/execution/store.ts` (SQLite journal) | APX never writes a second journal; snapshots are journal entries |
| Plan/compile contract | `src/execution/compiler.ts`, `graph.ts` | declarative workflows compile to the same `CompileResult` |
| Verification | `src/execution/verification.ts` | workflow criteria use `execution.result_ok` |
| Dynamic capability factory | `src/execution/capabilities.ts` | saved compositions are validated by `validateCapability` + contract tests |
| Replay/observability | `src/execution/replay.ts` | APX runs reconstruct and simulate without executing |
| Sub-agent/scheduling | `src/swarm`, `src/execution` delegation | APX contributes tools, not another scheduler |
| Approval/policy | kernel policy + APX grants | destructive/non-idempotent actions require exact-action approval |
| Model tools | `src/tools/registry.ts` | untouched; APX has no model-facing registry of its own |
| Plugin runtime primitives | `src/plugin/context.ts` | reversible effects, services, hooks, disposal |

APX state lives in `data/apx/state.json` (inventory, grants, generations,
diagnostics). Execution facts remain in the kernel SQLite journal.

## Five separate concepts

| Concept | Meaning | Persistence |
| --- | --- | --- |
| **Artifact** | immutable plugin package: id, version, digest, manifest, runtime | `state.json`, one record per id@version |
| **Instance** | activated artifact in a scope with config and lifecycle | `state.json` |
| **Capability** | typed ability, e.g. `apx.echo.transform` | declared in manifest, indexed by generation |
| **Provider** | one implementation of a capability contract | one kernel tool per provider version |
| **Invocation** | one governed attempt to use a provider | kernel attempt + journal + APX snapshot |

A capability is not a provider. One capability may have several providers; the
resolver selects one per invocation and records the choice.

## Modules

| File | Responsibility |
| --- | --- |
| `src/apx/types.ts` | contracts, manifest, scopes, snapshots, invocation types |
| `src/apx/manifest.ts` | validation, sealing, digests, config schema checks |
| `src/apx/contracts.ts` | JSON-schema validation, effect semantics, risk, approval |
| `src/apx/scopes.ts` | scope hierarchy, profiles, profile ceilings |
| `src/apx/lifecycle.ts` | separate artifact/instance/invocation state machines |
| `src/apx/digest.ts` | canonical hashing |
| `src/apx/store.ts` | atomic file/memory inventory store |
| `src/apx/grants.ts` | explicit, scoped, revocable permission grants |
| `src/apx/scope-check.ts` | grant evaluation with inheritance and narrowing |
| `src/apx/registry.ts` | immutable generations, deterministic provider resolution |
| `src/apx/supervisor.ts` | install/update/enable/disable, dependency ordering, disposal |
| `src/apx/execution.ts` | kernel tool bridge, snapshots, invocation gateway |
| `src/apx/host.ts` | workflow/run creation, approval, resume, progress |
| `src/apx/workflow.ts` | declarative workflow compiler |
| `src/apx/composition.ts` | Level 1/2/3 capability-factory integration |
| `src/apx/external.ts` | external protocol adapter seam and response validation |
| `src/apx/ui.ts` | permission-filtered, host-mediated UI contributions |
| `src/apx/intelligence.ts` | deterministic ranking of already-eligible providers |
| `src/apx/runtime.ts` | composition root (one supervisor + host per kernel) |
| `src/server/apx/*` | read API + operator-gated lifecycle API |

Kernel changes are intentionally small: `ToolRegistry.unregister`, an
`apx_snapshot` journal kind, and an `apxSnapshot` option on `createRun` that
writes the snapshot inside the run-creation transaction.

## Kernel invariants

A plugin cannot:

- call a provider implementation directly; only the kernel tool bridge runs it;
- write a run, node, attempt, journal entry or verdict;
- grant itself a permission; grants are issued by the host with an explicit
  principal and scope;
- report success for a failed or unvalidated execution;
- suppress approval or verification;
- swap the provider of an in-flight attempt;
- read another plugin's service unless it declared the dependency;
- reach the kernel, execution store, grant service or raw secrets through the
  plugin API.

The plugin API exposes config, declared services, capability registration,
effects, UI contributions, commands and a logger. It exposes no store handle.

## Scopes and profiles

```
application → workspace → conversation → agent → run → invocation
```

A child scope inherits grants from ancestors. It cannot widen them: grant
evaluation requires every permission in the child chain and intersects profile
allow-lists. Plugin instances are bound to one scope path at install time.

Profiles are declarative composition settings, not separate plugin systems:

| Profile | APX | Allowed side effect | Runtime types |
| --- | --- | --- | --- |
| chat | inactive | read-only | none |
| research | active | read-only | native, declarative, external |
| agent | active | destructive (approval enforced) | native, declarative, external |
| swarm | active | destructive | native, declarative, external |
| developer | active | destructive | native, developer, declarative, external |

Chat never constructs the fabric for model traffic; installing or invoking APX
in chat is rejected. Developer is the only profile that admits `developer`
runtime artifacts.

## Capability contracts

Every provider declares:

- stable capability id and contract version;
- validated input and output JSON schemas (`additionalProperties` is required);
- required permissions and allowed profiles;
- side effect: `pure`, `read_only`, `idempotent_write`,
  `non_idempotent_write`, `destructive`;
- timeout, concurrency, idempotency, optional reconciliation;
- health counters maintained by the gateway.

The host validates input before dispatch and output before committing a result.
Model arguments, remote protocol responses and plugin metadata are untrusted.

Effect semantics are derived, never self-declared at dispatch:

| Side effect | Kernel effect | Retry/approval |
| --- | --- | --- |
| pure | pure | safe |
| read_only | read_only | retryable |
| idempotent_write | idempotent_write | retry with idempotency key |
| non_idempotent_write | non_idempotent_write | approval + reconcile before retry |
| destructive | non_idempotent_write | exact-action approval |

## Resolution

Deterministic order, implemented in `ApxRegistry.resolve`:

1. establish scope and profile;
2. find providers for the capability/version in the active generation;
3. validate contract compatibility and declared profiles;
4. evaluate grants for the exact instance, scope and capability;
5. drop unhealthy, unavailable, disabled or draining instances;
6. apply priority/profile preference and optional explicit provider preference;
7. rank only already-eligible candidates (intelligence cannot authorize);
8. record the decision and pin the provider in the snapshot.

Hiding a capability from the model is not authorization: the gateway re-checks
snapshot pin, instance status, health, contract input schema, concurrency and
live grants at execution time.

## Lifecycles

Separate machines, so an artifact cannot “be ACTIVE” and an instance cannot
“be VERIFIED”:

```
artifact:  discovered → staged → verified → installed → disabled → removal_pending → removed
                        ↘ failed / quarantined
instance:  waiting → starting → active → draining → disposed
                        ↘ failed / quarantined        (disposed → starting on re-enable)
invocation: queued → admitted → authorized → awaiting_approval → running → completed
                        ↘ failed / cancelled / outcome_unknown
update:    stage → validate → prepare → commit generation → drain → dispose
```

Every plugin registration is an owned effect with an idempotent, awaitable
disposer. Cleanup failures are contained and logged; they do not resurrect a
retired generation. Runtime disposal is not compensation for an external
action; compensation is used only where a provider genuinely supports it.

## Registry generations and updates

`commitGeneration` publishes an immutable generation and records the parent,
reason, providers, services and config hashes. New invocations resolve against
the new generation. Old tool versions stay registered while a live run pins
them; `releaseUnusedRetained` unregisters them afterwards.

Updates stage the candidate in isolation, validate manifest/dependencies/
permissions, prepare providers and services locally, then atomically commit.
Services are staged, not published, until commit. If any preparation step
fails, the previous generation stays authoritative. A failed candidate never
replaces a live provider, and an invocation is never redirected mid-flight.

## Durable execution

Runs are created with an `apx_snapshot` journal entry written inside the
`createRun` transaction. It captures:

- run id, registry generation, APX runtime and policy versions;
- profile and full scope path;
- workflow id/version/artifact digest and owning instance when applicable;
- every plugin instance that owns a selected provider or workflow, with
  version, artifact digest, config hash and runtime type;
- capability ids, contract versions and contract hashes;
- provider ids, versions, kernel tool ids, instance ids and digests;
- the grants that authorized the run;
- tool schema fingerprints.

**Pinning is implementation pinning.** A resumed run uses the pinned tool id and
version. Live revocations are re-evaluated on every dispatch, so an old run
still loses a revoked permission. If a pinned tool is missing at resume, the run
stays `SUSPENDED`, reports the missing dependency and never silently substitutes
a provider.

Invocation intent is committed before dispatch by the kernel (attempt prepared
and dispatched); the result is committed after return. APX does not claim
exactly-once external effects: it provides at-most-once for non-idempotent
actions unless the provider offers an idempotency key or reconciliation.

For reconcilable non-idempotent operations, the gateway calls the provider's
`reconcile()`, validates the reconciled output against the contract and records
it. A crash after the external effect but before result persistence therefore
becomes `OUTCOME_UNKNOWN` → reconcile, not a blind retry. Host policy denials
are classified `policy_denied` and are never reported as unknown outcomes.

Recovery rules:

- reading a conversation, run, snapshot or journal never executes anything;
- duplicate resume is idempotent (terminal runs are not re-advanced);
- restart restores committed kernel progress and APX activation state;
- viewing a suspended run leaves it suspended;
- no uncommitted state is presented as completed.

## Facts, projections, notifications

- **Authoritative facts**: the kernel journal (run/attempt/approval/verdict and
  `apx_snapshot`). Execution recovery replays these.
- **Projections**: APX inventory, active generation, instance status, workflow
  list, health and diagnostics. Rebuildable from `state.json` plus the journal.
- **Ephemeral**: UI progress and diagnostics notifications. They may be lost and
  are never required for recovery.

There is no second event journal.

## Permissions and trust

Grants are explicit records: instance, permission, capability (optional), scope,
principal, issue/expiry, revocation. Profiles have an allow-list and a side
effect ceiling; grant evaluation intersects both and walks the scope chain.

Trust levels reflect what the host can actually enforce:

- `builtin` — application-owned code, reviewed with the release;
- `authored` — declarative or operator-authored, validated but interpreted;
- `developer` — explicitly trusted local native code, not sandboxed;
- `remote` — external protocol server; every response is untrusted input.

There is no artifact download or package-script execution path in APX. External
protocol adapters receive validated requests and their responses are validated
and marked untrusted. UI contributions are filtered by permission and mediated
by the host; a native UI contribution is trusted code, not a sandbox.

## Composition levels

- **Level 1** — run-scoped composition: preview resolves providers, execution is
  a normal kernel run with an ephemeral snapshot, disposal makes it unavailable.
  It cannot add permissions.
- **Level 2** — saved declarative extension: operator approval is mandatory, the
  existing capability factory validates schemas and contract tests, then the
  workflow is installed as a declarative artifact in a durable scope whose
  active plugins satisfy its dependencies.
- **Level 3** — trusted native extension: only an explicit host action installs
  `developer` runtime code. No agent-facing API accepts executable source.

## Intelligence

`ApxIntelligence` may reorder already-eligible providers using deterministic
signals (priority, health, success rate, latency). It cannot add candidates,
grant permissions, or change a provider during an invocation. Every material
ranking decision is recorded in resolution reasons and the snapshot.

## Tests and measurements

```bash
npx vitest run src/test/apx-core.test.ts src/test/apx-security.test.ts \
  src/test/apx-durable.test.ts src/test/apx-acceptance.test.ts \
  src/test/apx-integration.test.ts
npm run bench:apx
```

The suites use the real supervisor, registry, SQLite kernel and on-disk
inventory. They cover manifest/contract validation, scope narrowing, resolution,
lifecycle/rollback/concurrency/disposal, generation pinning, restart recovery,
paused resume, revocation during an older run, unknown-outcome reconciliation,
Chat inertness, the capability factory, verification/replay and the 19-step
acceptance gate.

`npm run bench:apx` on this workspace (100 plugins, 20k resolutions, 5k
snapshots, 20k manifests):

```
install 100 plugins             253.9 ms total
activate 100 plugins            2055.5 ms total
resolve capability         221.45 µs/op (20000 ops)
build execution snapshot   857.04 µs/op (5000 ops)
validate manifest          194.56 µs/op (20000 ops)
dispose 100 plugins             3617.6 ms total
heap used                  61.7 MiB
rss                        195.6 MiB
```

## Known limitations

- **No sandbox for native plugins.** A `native`/`developer` artifact runs in the
  server process with the server's privileges. APX bounds authority through the
  plugin API and grants; it does not isolate memory or network.
- **Single host process.** Inventory updates use an atomic file snapshot and an
  in-process lifecycle lock. Multi-process coordination requires a database
  lease before APX can be horizontally scaled.
- **No artifact acquisition.** There is no registry download, signature chain or
  package install. Artifacts are registered by host code; remote protocol
  adapters are injected. This is deliberate until a supply-chain design exists.
- **O(n) generation rebuild.** Activation and disposal rebuild the provider
  index; measured cost grows with inventory size (~20 ms/activation at 100
  plugins). Realistic inventories are far smaller; a persistent index would be
  the next optimization.
- **Resolution cost scales with provider count** (~221 µs at 100 providers).
  Acceptable for a handful of providers per capability, but a capability-indexed
  generation map is the next improvement.
- **External adapters are a seam, not a transport.** No built-in MCP client,
  server discovery or credential exchange is included; a host injects an
  adapter that performs the network call. The adapter contract, response
  validation and untrusted-data handling are implemented and tested.
- **External exactly-once is not claimed.** Reconciliation depends on the
  provider implementing `reconcile()` idempotently.
- **UI is a status surface.** The settings panel reads fabric state; lifecycle
  mutations are operator-gated by `APX_ALLOW_REMOTE_ADMIN=true`. There is no
  plugin browser or config editor yet.
- **Intelligence is deterministic, not semantic.** Ranking uses lexical
  relevance, health, reliability, latency and priority. There is no embedding
  index, model-based capability discovery or learned router, by design; the
  resolver must stay reproducible and cheap.
- **UI contributions are declarations plus a bridge.** The permission-filtered
  bridge is implemented and tested, but no app-shell renderer consumes the
  contributions yet. There is no iframe isolation because this application does
  not host untrusted remote UI.
- **No live learning loop.** Intelligence uses recorded health/history; it does
  not feed APX decisions into RSI/continual learning.
- **No browser automation was available**, so the APX settings panel was
  typechecked and built but not visually exercised.

## Next steps

1. Capability-indexed generation maps and an incremental registry rebuild.
2. Persisted health/history projections and a resolver benchmark in CI.
3. Multi-process lease + Postgres adapter for inventory and grants.
4. Signed artifact manifests and an allowlisted acquisition path.
5. An operator UI for install/approve/config (behind an explicit admin role).
