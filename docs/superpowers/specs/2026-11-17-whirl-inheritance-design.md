# Whirl inheritance: capability audit and design

Date: 2026-11-17
Scope: BYOK Chat (`src/`) inheriting selected capabilities from Whirl (`refs/whirl-main`, MIT, Copyright (c) 2026 Anterra).

## 1. Method

Both applications were read at the source level, not from their READMEs:

- **ap-chat**: `src/adapters`, `src/agent`, `src/engine`, `src/hooks/use-stream.ts`,
  `src/server/runtime`, `src/server/skills`, `src/plugin`, `src/store`, `src/vault`,
  `src/execution`, `src/components/whirl`, `src/constants/model-registry.ts`.
- **Whirl**: `apps/v2/lib/*` (all 90+ modules), `apps/v2/components/model-*`,
  `packages/backend/convex/inference/{toolPolicy,skills,mcpOAuth}.ts`,
  `packages/backend/convex/{messageQueue,streamFlush,streamWatchdog,compaction}.ts`.

A prior pass had already copied a large number of Whirl components into
`src/components/whirl/**` and added thin local shims in `src/lib/**` to satisfy
their imports. That changed the shape of the audit: the useful question is no
longer "what should be ported" but "which ports are real, which are stubs, and
which Whirl assumptions do not survive in a BYOK app".

### What ap-chat already does better than Whirl

| Area | Evidence | Verdict |
|---|---|---|
| Skills execution | `src/server/skills/loader.ts` (746 lines): frontmatter validation, companion-file discovery, path-escape refusal, resource byte budgets, hashed cache, progressive disclosure via `load_skill`, untrusted-data framing | **Keep** — richer than Whirl's `inference/skills.ts` |
| Execution kernel | `src/execution/kernel.ts`: attempts, envelopes, approval binding (`principal/toolId/operation/target/paramsHash/scope/policyVersion`), journal, reconciliation of unknown outcomes | **Keep** — Whirl has no equivalent |
| Streaming route selection | `src/engine/execution-route.ts` + `src/hooks/use-stream.ts`: server-durable run with browser fallback, SSE micro-batching per animation frame, watchdog handoff events | **Keep** — stronger than Whirl's single Convex path |
| Tool loop control | `src/agent/runner.ts`: identical-call refusal, resume dedupe, per-tool timeouts, replan after repeated execution failure | **Keep** — Whirl's `decideToolStep` solves the same problem with a backend-only signal |
| Resilience primitives | `src/engine/resilience.ts`: circuit breaker with half-open probe, retry with jitter, timeout guard, bulkhead | **Keep** |

### What Whirl does better

| # | Capability | Whirl implementation | ap-chat at audit time | Class |
|---|---|---|---|---|
| 1 | Model search | `lib/model-search.ts` — folds punctuation/diacritics, squashed-name tiers, word-prefix, weighted fields (name/fullName/company/alias), legacy penalty, stable index tie-break, unit-tested | `src/lib/model-search.ts` — 26 lines: lowercase `includes`, no folding, no company, no weighting, no stable ties | **Adopt + Adapt** |
| 2 | Model filtering UX | `components/model-filter-menu.tsx` — provider radio group derived from the lineup + stacking capability checkboxes + clear; `providerOf()` maps a model to its maker | `src/components/whirl/model-filter-menu.tsx` — renders an icon button; every prop discarded (`_models`, `_provider`) | **Adopt + Adapt** |
| 3 | Model availability | `lib/model-access.ts` — entitlement-driven availability (paid tiers, locked models) | Nothing: the picker and default selection are provider-blind; `DEFAULT_MODEL_ID` is a Google model for every user | **Improve** (BYOK equivalent: key presence, not entitlement) |
| 4 | Message identity | `lib/message-identity.ts` — reconcile previous snapshot so unchanged rows keep referential identity across a fresh server payload | ap-chat's store mutates immer nodes and `ChatView` already derives a deterministic `activeBranchKey`; referential stability is not the problem here | **Reject** (problem does not exist in a local-first store) |
| 5 | Thread message cache / warm | `lib/message-cache.ts`, `thread-warm.ts` — localStorage tail cache so a thread paints before the query answers | ap-chat persists messages in IndexedDB (`src/db/messages-repo.ts`) and loads per conversation | **Reject** (duplicate persistence layer) |
| 6 | Composer queue | `message-queue.ts` + `convex/messageQueue.ts` + `components/composer-queue.tsx` — a turn typed while a reply streams waits and is sent when the reply settles; rows render under the streaming reply | `Composer` accepts `onQueue`/`queued`/`onDequeue` and `ChatPage`/`ChatView` pass none, so `canQueue` is always false: the queue UI is unreachable | **Adapt** (client-owned queue; no Convex durability requirement) |
| 7 | Server stream flush/watchdog | `convex/streamFlush.ts`, `streamWatchdog.ts` — batched persistence, stall detection | ap-chat's `RunManager`/worker already emit watchdog handoffs and the client micro-batches | **Reject** (already covered) |
| 8 | Provider-key health | Whirl has no BYOK vault; entitlement status only | `src/vault` has health status per key and `verifyKey` | **Keep** |
| 9 | Tool policy | `inference/toolPolicy.ts` — repetition-based loop decision from server step history | `src/agent/runner.ts` refuses the third identical call and forces a final answer when the iteration budget ends | **Keep** (equal capability, different mechanism) |
| 10 | MCP / integrations | Convex-backed server registry, OAuth flow, tool store | `src/plugin` (declarative, validated, gated) + `src/apx/external.ts` adapter seam | **Keep** — Whirl's registry cannot be transplanted without Convex and a server-side OAuth callback that a local-first BYOK app does not have |

## 2. Design decisions

### 2.1 Model search (Adopt + Adapt)

Port the matcher, not the file. ap-chat's `ComposerModel` has `provider` (provider id)
where Whirl's has `company` (display name); add `company?: string` and populate it from
`PROVIDER_META`, keeping `provider` untouched so existing filters keep working.
Exports (`scoreText`, `searchModels`) keep their signatures; `searchModels` keeps
catalog order on ties instead of the current unstable score-only sort.

Why it matters: model names are punctuation soup (`gemini-3.1-flash-lite`,
`gpt-6.1-sol`, `claude-sonnet-4.5`). A user typing `gemini 3.1 flash` or `gpt6.1`
currently gets nothing.

### 2.2 Model availability (Improve)

Whirl gates by subscription. ap-chat is BYOK, so the honest signal is *which providers
have a key in the vault*. `keyRecords` in the vault slice already carries provider ids
and is populated before any decryption, so availability needs no new storage and no
new network call.

Three states, because "no keys yet" must not gray out the whole catalog on first paint:

- **unknown** (`vaultLoading`, or records never loaded) → nothing is marked, nothing is changed.
- **known** → a model is available when its provider has a key record that the vault
  has not verified as `invalid` (a rejected key is present but useless, so the row says
  "Needs key" rather than pretending); keyless local providers (Ollama) stay available
  for display but are never auto-selected.
- default selection: keep the stored model if its provider is keyed; otherwise pick the
  first non-legacy registry model whose provider is keyed; otherwise leave the user's
  choice alone (the send path already reports a missing key honestly).

This is deliberately not a provider-migration feature: a user who selected a Google
model and added only an OpenAI key gets a working default, and the picker tells them why
the Gemini rows are dimmed.

### 2.3 Model filter menu (Adopt + Adapt)

Replace the stub with a real menu: a provider radio group derived from the lineup it is
given, the four capability filters (`vision`, `files`, `thinking`, `image`), stacking with
AND, and a clear action. Whirl's `WHIRL_PROVIDER`/white-label branch is dropped (no
white-label tiers in a BYOK app); `providerOf` returns the model's company.

### 2.4 Composer queue (Adapt)

The queue belongs to the client session, not to a database: ap-chat's runs are already
durable server-side, and a queued *turn* is only meaningful while this tab is composing.
Implement `useComposerQueue` (FIFO, in-memory) and drain it when the active stream
settles. Rules:

- queue only while generating; otherwise Enter sends immediately (unchanged behaviour);
- a drained turn reuses the same conversion path as a direct submit (attachments,
  thinking gate, mode routing) so queueing cannot produce a different request shape;
- removing a queued row never sends it;
- no persistence: a reload drops queued turns rather than resurrecting them out of
  context, and the composer keeps its draft as it does today.

### 2.5 Pre-existing type errors (Fix)

`npm run typecheck` failed before any change, with 9 errors. They are drift between
`src/execution/browser-runtime.ts` and the canonical records in `src/execution/types.ts`
(`ArtifactRecord.metadata`, `EvidenceRecord` provenance fields, `ApprovalRecord` binding
fields, the missing `WAITING_APPROVAL` node status) plus stale test call sites. They are
fixed by conforming to the canonical records — the kernel's own shapes are the reference —
not by casts.

## 3. Risks

- **Availability false negatives.** A key record exists but is invalid; the model looks
  available and fails on send. Mitigated: availability only drives ordering, tagging and
  the *default* choice; it never disables a row.
- **Queue double-send.** A drain that fires twice would send one turn twice. Mitigated:
  the drain is a single pop guarded by the streaming flag, and tested for exactly-once.
- **Search ordering churn.** Ranking changes what sits at the top of an empty query list.
  Mitigated: an empty query returns the input array untouched, and only available models
  are reordered ahead of unavailable ones (both keep catalog order within their group).

## 4. Licensing

The two adapted modules (`model-search.ts` scoring model, `model-filter-menu.tsx`
structure) derive from Whirl, MIT, Copyright (c) 2026 Anterra. Both carry a notice in the
file header and the repo `NOTICE` records the derivation. No Convex, Clerk, Supabase,
billing or server-side code was copied.
