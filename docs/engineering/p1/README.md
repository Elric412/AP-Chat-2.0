# P1 implementation record

This is the engineering record for the P1 workstreams. It describes what the
code actually does, which owner each domain belongs to, what was measured, and
what is not wired yet.

## Scope delivered

| Workstream | Module | State |
|---|---|---|
| A. Agent profiles | `src/profiles/` | contract, built-ins, deterministic resolution, authority attenuation, registry, import/export, run snapshot |
| B. Branchable sessions & steering | `src/session/branching.ts`, `src/session/steering.ts`, session event schema | fork/path/lineage, shared-vs-isolated workspace guard, abandoned-path summary, durable queue semantics |
| C. Progressive disclosure | `src/tools/catalog.ts` | stage 0 catalog, lexical retrieval, stage 2 reveal, scoped TTL cache + invalidation, stale-schema refusal |
| D. Context reliability | `src/context/accounting.ts`, `src/context/compaction.ts` | model-aware accounting, pressure diagnosis, structured summary, candidate binding, integrity checks, overflow policy |
| E. Capability negotiation | `src/models/capabilities.ts`, `src/models/portability.ts` | tri-state manifests, request negotiation, explicit degradations, canonical transcript, opaque-envelope scoping, model-switch projection |
| F. Inspector | `src/inspector/view.ts` | compact + advanced view, usage aggregation, redacted opt-in preview, timeline filter |
| Integration | `src/profiles/run-context.ts`, `src/harness/wiring.ts`, `src/db/schema.ts` | one run snapshot; profile directive as a trusted prompt component; schema v10 stores |
| Live wiring | `src/hooks/local-chat-runner.ts`, `src/server/executors/chat-executor.ts` | profile resolution, run snapshot, route/context/usage/steering events, opaque-state replay guard, prepared compaction |
| UI | `src/components/chat/ProfileMenu.tsx`, `RunInspector.tsx`, `SteeringBar.tsx` | profile selector, execution/context inspector, steering strip in the chat header and composer |
| Invalidation | `src/tools/catalog-cache.ts`, `src/mcp/manager.ts`, `src/lib/custom-skills.ts` | MCP list-change/rediscovery and skill edits drop cached disclosures |

## Architecture ownership

No second registry, store or diagnostics pipeline was introduced.

| Domain | Owner after P1 |
|---|---|
| Tool eligibility | `src/tools/registry.ts` (unchanged) |
| Tool disclosure ranking | `src/tools/capability-resolver.ts`; catalog metadata in `src/tools/catalog.ts` |
| Skill definitions | `src/types/skills.ts`, `src/engine/skill-*` (unchanged); catalog projects them |
| Model catalog | `src/constants/model-registry.ts`; capability projection in `src/models/capabilities.ts` |
| Session event log | `src/session/log.ts`; new event variants in `src/session/types.ts` |
| Conversation tree | existing `MessageNode` parent/child model; read model in `src/session/branching.ts` |
| Context trimming | `src/agent/context-manager.ts` (in-loop); accounting/summary policy in `src/context/` |
| Policy/authority | `src/execution/policy.ts`, `src/lib/mode-runtime.ts`; profile intersection in `src/profiles/resolve.ts` |
| Diagnostics | `src/diagnostics/*`; inspector composes its records, it does not replace them |
| Profile persistence | IndexedDB `agent_profiles` (schema v10) |
| Steering persistence | IndexedDB `steering_queues` (schema v10) |
| Compaction candidates | IndexedDB `compaction_candidates` (schema v10) |

## Source study map

The local reference trees were read for behaviour and call structure. Nothing
was copied verbatim; the notes below name the portable idea and the adaptation.

### Claude Code (`refs/claude-code/src/`)

| Path | Idea studied | Adaptation |
|---|---|---|
| `utils/forkedAgent.ts`, `utils/agentContext.ts` | child agent context is built from a selected parent context, not the whole transcript | `src/profiles/resolve.ts` context mode + `src/session/branching.ts` path projection |
| `commands/agents/agents.tsx`, `cli/handlers/agents.ts` | primary/subagent profiles with model, tools, permissions | `src/profiles/types.ts` eligibility, model policy, tool allow/deny, budget |
| `commands/compact/compact.ts`, `services/AgentSummary` | compaction as a summary plus retained tail | `src/context/compaction.ts` structured summary + candidate binding |
| `tools/SkillTool/SkillTool.ts`, `skills/bundled/*` | skills exposed as metadata, body loaded on invocation | stage 0 / stage 2 split in `src/tools/catalog.ts` |
| `utils/sessionStorage.ts`, `utils/sessionRestore.ts` | resume restores transcript, then rechecks environment | resume notes in the P1 report; event metadata persisted |

### OpenCode (`refs/opencode-dev/`)

| Path | Idea studied | Adaptation |
|---|---|---|
| `packages/core`, `packages/app` agent config | primary/subagent modes, step budget, visible-vs-authorized distinction | `AgentProfile` fields and `profileAllowsTool` (visibility is not a grant) |
| `.opencode/skills/sample-skill`, skill docs | compact skill metadata, on-demand body | `buildSkillCatalogEntry` keeps the body out of stage 0 |
| compaction docs/config | prepared summaries can go stale | `validateCandidate` rejects branch/epoch/fingerprint changes |
| permission docs | hide ≠ authorize | resolution never raises the policy ceiling |

MCP `tools/list` pagination and list-change notifications are handled by
`mergePagedEntries` and `CapabilityCatalogCache.invalidate`.

## Key decisions

1. **Authority is a minimum, deny is a union.** `resolveProfile` intersects
   allow lists and unions deny lists from profile, parent and policy. A child
   cannot exceed its parent, and a read-only reviewer stays read-only.
2. **A snapshot is frozen.** `EffectiveProfile` is deep-frozen and carries a
   fingerprint; `P1RunSnapshot` records the profile version and manifest key.
3. **Unknown is not support.** Capability records are tri-state; a required
   unknown feature blocks unless the caller accepts a named degradation.
4. **Stale summary is discarded, not patched.** A candidate is valid only on
   the same branch, leaf (or a descendant), epoch, prompt/toolset fingerprint
   and workspace revision.
5. **Cache scope includes credentials.** Catalog keys contain tenant, auth
   scope, workspace, server and version; entries never carry secrets.
6. **Losses are reported.** Cross-provider projection reports modality losses
   and excludes opaque state outside its compatibility scope.
7. **Estimates stay estimates.** Accounting marks `exact` / `estimated` /
   `unknown`; cache-read tokens are never added to billed input.

## Live wiring

| Seam | What happens |
|---|---|
| Browser turn start | `loadProfileForRun` → `resolveProfile` with the turn ceiling; the directive is a trusted prompt component |
| Browser turn start | persisted steer/follow-up items drain once at the boundary and ride on the user turn |
| Before the request | `prepareP1Run` binds profile, manifest negotiation, route and context accounting; a blocked negotiation throws with the user-facing reason |
| Session log | `profile/selected`, `model/route`, `context/snapshot`, `usage/request`, `steering/status`, `context/compaction` events |
| History replay | Gemini thought signatures are replayed only to the same provider/family/API; otherwise the canonical content is sent |
| After the turn | pressure ≥ 70% prepares a deterministic structured candidate; the next turn applies it only if every binding still matches |
| Server run | resolves the selected built-in profile, appends a `p1_profile` progress event and injects the directive |
| Disclosures | MCP list change, rediscovery and skill edits invalidate the scoped catalog cache |

## UI

The chat header keeps its existing layout: `ProfileMenu` and the `RunInspector`
trigger join the context bar row, and `SteeringBar` appears above the composer
only while a run is in flight. The inspector drawer folds the session log
through `buildInspectorViewFromEvents`, so it shows recorded facts rather than
a second telemetry path. Motion uses the project's duration/easing tokens and a
reduced-motion path.

## Tests

`npx vitest run src/test/p1-*.test.ts` — 58 tests, all passing.

Covers profile parsing/freezing/attenuation, fork lineage and workspace guard,
steering order/deferral/cancel/restore, accounting and fixed-prefix diagnosis,
candidate staleness and integrity checks, capability negotiation and
portability, catalog caching/invalidation and stale schemas, inspector
aggregation/redaction, the composed run snapshot, prepared-compaction lifecycle,
opaque capture/replay refusal and the event-folded inspector view.

## Benchmark

`npx tsx scripts/p1-benchmark.ts` — 191-tool synthetic catalog, local token
estimates (chars/4), no provider calls:

| Measure | Result |
|---|---|
| Static all-schema tokens | 10,813 |
| Stage-0 catalog tokens | 2,325 |
| Stage-0 + 2 full schemas | 2,435 |
| Token reduction | 78.5% (stage 0), 77.5% (two schemas) |
| Recall@8 | 100% (6/6 tasks) |
| Precision@8 | 27.1% |

Precision is low because near-negative tools (`read_file_*`, `read_spill_meta_*`)
share query terms and still fill the returned list. Recall was the priority;
precision needs a reranker or an eligibility filter before defaults change.

## Verification run (2026-12-10)

| Check | Result |
|---|---|
| `npx tsc -p tsconfig.app.json --noEmit` | pass |
| `npx tsc -p tsconfig.node.json --noEmit` | pass |
| `npx eslint <changed modules and UI>` | pass |
| `npx vitest run src/test/p1-*.test.ts` | 58/58 pass |
| `npx vitest run` | 2576 pass, 3 skipped, 1 fail |
| `npm run build` | pass (Vite + server + Vercel bundles) |
| `npm run lint:design` | fails on 33 pre-existing violations; the new P1 stylesheets add none |

The one failure is `src/test/agent-runtime.test.ts:141`: it expects
`pty_session` in a browser-surface sandbox list, but that tool is declared
`surface: 'server'` in `src/tools/registry.ts` (changed in commit `5504be0d`;
the test has not changed since the initial commit). It is pre-existing and
unrelated to P1. The test was not edited.

## Known gaps (not claimed as done)

- The server resolves built-in profiles only. Custom browser profiles live in
  IndexedDB and have no server-side store; an unknown id resolves to General.
- Background compaction prepares deterministic summaries. It does not call a
  model to write a richer narrative, and it does not yet replace the existing
  in-loop compaction when that produces a summary.
- Opaque capture covers what adapters already retain (Gemini thought
  signatures, provider thinking blocks). Anthropic encrypted reasoning is
  preserved in `providerBlocks` but is not converted into an inspector entry.
- Catalog invalidation is wired for MCP list changes/rediscovery and custom
  skill edits. APX and plugin install events still bypass the cache API.
- The inspector is read-only. There is no prompt-preview switch in the drawer;
  redacted preview exists in `src/inspector/view.ts` for a future caller.
- No migration tool is needed: the schema upgrade is additive (v10) and old
  sessions read with defaults.

## Rollback

The new tables and event variants are additive. Removing the feature means not
calling the new modules; no existing data needs conversion. If schema v10 must
be avoided, `agent_profiles` can be dropped from `src/db/schema.ts` and
`src/db/connection.ts` together without touching other stores.
