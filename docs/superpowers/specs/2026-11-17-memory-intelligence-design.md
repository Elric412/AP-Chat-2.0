# Memory Intelligence Design — Palimpsest, Hybrid Recall, and Dream

Status: implemented (2026-11-17)
Owners: ap-chat application memory
Supersedes: none (extends `docs/palimpsest.md`)

## 1. Intent and why

ap-chat already records what a user says and derives claims from it, but the audit
harness (`src/test/memory-scenarios.test.ts`) measured **2/5** recall on ordinary
facts: diet, a language preference and a correction were stored (or not) and then
never reached the prompt. The engine was not wrong about provenance; it was weak
at three specific things:

1. **Detection** did not recognise the most common shapes of a durable user fact
   ("I'm vegetarian", "I'm a pescatarian", "our project must stay on Node 22").
2. **Retrieval** had one lexical channel over the raw object text, so a question
   phrased differently from the memory ("what should I cook?", "which language?")
   opened no candidates at all — and the app-level selectivity gate then
   re-filtered even the correct answer out because the rendered line had lost the
   `language` facet.
3. **There was no consolidation layer** that could merge restatements, retire
   replaced facts, or synthesise patterns across independent observations.

The goal is not a larger memory. It is *correct* memory: learn the right things,
retrieve them for the turn that needs them, evolve them over time, and stay
explainable.

## 2. Goals, non-goals, anti-goals

**Goals**

- Raise the audit to 5/5 without weakening assertions or special-casing probes.
- Distinguish working / short-term / long-term retention, and episodic /
  semantic / procedural artefacts, without inventing a second memory system.
- Hybrid retrieval: lexical (BM25) + semantic-axis + optional dense embeddings +
  entity/alias + temporal validity + importance/trust/utility, fused by RRF,
  then reranked and diversified.
- A real Dream layer: merge, supersede, synthesise, refine, check consistency,
  behind a durable, idempotent, auditable job lifecycle.
- One service boundary (`MemoryService`) for chat, research, agent, swarm, tools
  and UI.

**Non-goals**

- No external vector database, no Mem0 Cloud, no Supermemory, no new runtime.
- No Python. Algorithm reference only.
- No change to the trust lattice, action gate, or forget semantics.
- No new memory subsystem beside Palimpsest.

**Anti-goals**

- Learning more at the cost of precision.
- Letting a model assign itself trust, validity, or deletion rights.
- Blocking a chat response on extraction, embedding or Dream.
- Hiding a background transformation from the user.

## 3. Existing architecture (as inspected)

```
chat turn ──observe()──► ledger (hash-chained, append-only)
                              │
                    detector (+ optional model) ──proposals──► extract()
                              │                                  │
                              │                        validators + resolver
                              │                                  │
                              └──────────────► claims ◄──────────┘
                                                  │
                        curate() decay/promotion  │  sleep() beliefs + profile.md
                                                  ▼
                                     recall() → RRF → rerank → MMR → pack
                                                  │
                                     MemoryService.recall → <memory_context>
```

Key facts established by reading the code, not the filenames:

- `Palimpsest` is the only writer; every method is one repository transaction.
- Trust is provenance-derived (`trustFor`) and can only decrease (`deriveTrust`).
- `validateProposal` is the admission gate for model *and* detector output.
- `resolveProposal` decides supersession from evidence order, never wall-clock.
- `recallMemory` already fuses several rankings with RRF, reranks with weights
  and applies MMR; it has no BM25, no axis/semantic channel, and no dense channel.
- `MemoryService.recall` applies a second selectivity gate
  (`isRelevantPackItem`) over rendered text. The rendered text omits the claim's
  slot, which is exactly the word the user's question contains.
- `MemoryService.learnTurn` is the single ingestion entry for the local chat
  runner; `serverMemoryService` is used by chat/research/swarm executors on the
  run server, so both share the same service.
- Legacy flat memory (`MemoryEngine`, `chatMemory`, `MemoryRecord`) still holds
  user data and is migrated once, idempotently, into ledger evidence.
- Working memory (`intelligence/learning/working-memory.ts`) and agent lessons
  (`intelligence/learning/*`, `swarm/memory/*`) are separate scopes. They must
  stay separate: an agent lesson is not a user fact.

## 4. Approaches considered

### A. Replace Palimpsest with a Mem0-style instance

Port `mem0-ts` wholesale behind `MemoryService`, keeping the flat memory schema
and adding history.

*Trade-off*: fast to write, and gets Mem0's hybrid search for free. Rejected: it
throws away the ledger, the journal, deterministic supersession, the trust
lattice, forget cascades and audits — the properties the app already relies on —
and reintroduces "the model decides what is true" as the core rule. It also pulls
in vector-store/provider abstractions ap-chat does not need (its persistence is a
browser snapshot and a JSON durable store).

### B. Keep Palimpsest, add a parallel Dream/memory service beside it

Leave `MemoryService` alone and build the new intelligence in new modules.

*Trade-off*: no risk to existing flows. Rejected: it recreates the exact problem
the codebase already solved ("one authoritative service layer"); two writers
would race on the same state and the UI would have to choose which to believe.

### C. Extend Palimpsest; port the algorithms that pay for themselves

Keep the ledger/journal/trust/resolver as the canonical engine, and port the
specific Mem0 TypeScript algorithms worth having (BM25 with sigmoid
normalisation, entity-boost weighting, additive hybrid scoring), plus a new
Dream layer that reuses `curate`/`sleep` machinery.

*Trade-off*: more integration work inside one engine, and the engine grows. But
every new capability keeps provenance, replayability and audits, and the read
path stays deterministic and cheap. **Chosen.**

Whirl contributes patterns, not infrastructure: per-row edit-in-place, an
explicit "Forget everything" affordance with a typed confirmation, source
("why") disclosure per memory, and a summary header that admits when the list is
a slice. Whirl's Convex/Supermemory plumbing is deliberately rejected — ap-chat
has no Convex and must not send memories to a third party.

## 5. Chosen architecture

```
                    ┌──────────────────────────── MemoryService ────────────────────────────┐
 chat/research/     │  recall(query, mode, budget)      learnTurn(turn)      dream()        │
 agent/swarm/tools  │      │                                  │                  │        │
 UI + tools ───────►│      ▼                                  ▼                  ▼        │
                    └── recall() ──► ContextPack      detect → extract     DreamJob     │
                              ▲                            │                  │        │
                    ┌─────────┴──────────┐          claims/journal      dream-ops      │
                    │ channels           │                 │                  │        │
                    │ lexical (BM25)     │                 └──► curate ───────┘        │
                    │ axis (semantics)   │                       │                       │
                    │ dense (optional)   │                  sleep() beliefs/views         │
                    │ entity/alias       │                  patterns (Dream)              │
                    │ temporal/mode      │                                                │
                    └────────────────────┘                                                │
```

Three boundaries stay hard:

- **Evidence vs decision**: only `observe` writes evidence; only the journal
  records decisions; everything else is a projection.
- **User vs agent memory**: `scopeIds` on the service, and Dream only ever reads
  user-scoped claims. Agent lessons never enter the user profile.
- **Memory vs instruction**: the pack is data; `MEMORY_PACK_CONTRACT` says so, and
  `looksInstructionLike`/`looksSensitive` quarantine the rest.

### 5.1 Memory kinds

| Kind | Where it lives | Lifetime |
| --- | --- | --- |
| Working | claims observed in the active session, `tier: working` | session |
| Short-term | claims not yet reinforced, `tier: short_term` | decays / expires |
| Long-term | reinforced or durable claims, `tier: long_term` | retained |
| Episodic | `Episode` rows + raw user evidence (T0/T2 tiers) | ledger |
| Semantic | `Claim` graph + `Entity` rows | as validity allows |
| Procedural | `Procedure` rows (agent lessons, not user facts) | versioned |
| Patterns | `Pattern` rows written by Dream synthesis | rebuildable build |

Patterns are additive: they never mutate or remove the claims they cite.

### 5.2 Ingestion

`detect.ts` gains rules for copular self-description (diet, role, identity),
project constraints, entity-owned facts (`Priya owns the billing service`), and
keeps every existing rejection path (questions, hypotheticals, third parties,
secrets, requests, third-party quotes). Precision is enforced by the same
`validateProposal` admission gate as model output, so a new rule cannot bypass
attribution, quote or volatility checks.

Model-assisted extraction stays opt-in (`deepLearning`) and out of the response
path; it enriches the same window and is verified before commit.

### 5.3 Retrieval

Channels, each producing a ranking map, fused with RRF (k = 60):

1. **BM25** over claim documents (`predicate + slot + object`), k1 = 1.5, b = 0.75.
2. **Axis/semantic** — a curated, versioned lexicon mapping a question to the
   facets it is about (`diet`, `language`, `location`, `editor`, ...). This is the
   channel that answers "what should I cook?" with a dietary fact. It is
   deterministic, inspectable and free.
3. **Dense (optional)** — cosine similarity over stored embeddings whose model id
   and dimensions match the active embedder. Absent or dimension-mismatched
   vectors skip the channel entirely; the lexical path is the fallback.
4. **Entity/alias** — query mentions resolve to entities; their claims rank.
5. **Mode** — technical profile for coding/agent, style for writing.
6. **Project hints**, **episodes**, **beliefs**, **procedures**, **views**.

Then: additive rerank (RRF, confidence, trust, utility, attention decay,
importance, entity bonus), MMR for redundancy, sufficiency/escalation, and the
pack compiler with per-section budgets.

The app-level gate now checks the *item's* axes and tokens (recorded by the
engine on `ContextItem`) rather than re-deriving relevance from rendered prose.

### 5.4 Dream

Two paths, one policy:

- **Immediate reconciliation** (per commit, deterministic, cheap): duplicate
  folding, obvious supersession, contradiction flagging. Implemented as
  `reconcileAfterCommit` inside the write transaction, so a corrected fact is
  never served twice.
- **Dream cycle** (background, heavier): merge → supersede → refine → synthesise
  → consistency, each producing auditable `DreamChange` rows.

Job lifecycle (durable, in `PalimpsestState.dreamJobs`):

```
pending → scheduled → running → completed
                  ↘ cancelled   ↘ failed (retryable while attempts < max)
```

- A job records `policyVersionId`, `configVersion`, `inputBoundary` (claim count,
  journal seq, digest), timestamps, attempts and a summary of changes.
- Claiming a job takes a **lease** (`owner`, `expiresAt`), so two workers or two
  tabs cannot run the same cycle; an expired lease is reclaimable.
- Idempotency: a cycle whose `inputDigest` matches a completed run is a no-op.
  Pattern ids are derived from the sorted support set, so re-running synthesis
  cannot create a near-duplicate pattern.
- Quality gates before promotion: ≥2 independent claims, ≥2 distinct evidence
  events, ≥1 user-authored observation, no sensitive/instruction-like support,
  and every cited claim must still be live. A failed gate rejects the candidate
  build and leaves the previous one active (blue-green pointer).
- Rollback: `activeBuilds.patterns` is a pointer, so a bad dream is one flip
  away, and the claims it cited are untouched.

Because there is no cron in either runtime, scheduling is **deferred execution
with durable metadata**: the service exposes `dreamStatus()`, `scheduleDream()`
and `processDueDream()`; the app calls the latter when it becomes active/idle,
and the run server calls it on a run boundary. The UI states plainly when a run
is due but not yet processed.

### 5.5 Privacy boundaries

- Every read and write is filtered by `userId`; Dream refuses to cross scopes and
  never reads another tenant's rows.
- Sensitive/instruction-like claims are never synthesised, merged into a pattern,
  or promoted.
- Forget still redacts evidence and invalidates derived rows; Dream patterns that
  cite a forgotten claim are invalidated in the same cascade.
- No memory content leaves the device except to the user's own configured model.

## 6. Data model changes

Additive only; every new field is optional or defaulted, so an older snapshot
loads unchanged (`normalizeSnapshot` spreads `emptyState()`).

- `Claim`: unchanged apart from new predicates in the registry.
- `PalimpsestState`: `patterns: Pattern[]`, `embeddings: ClaimEmbedding[]`,
  `dreamJobs: DreamJob[]`.
- `Pattern`: id, userId, scopeId, statement, axis, supportClaimIds,
  supportEventIds, sessions, confidence, trust, buildId, invalidated, createdAt.
- `ClaimEmbedding`: claimId, userId, model, dimensions, vector, createdAt.
- `DreamJob` / `DreamChange` / `DreamSummary`: see §5.4.
- `ContextItem.axis?: string[]`: the facets the engine matched, for the app gate
  and for "why was this retrieved?".
- `BuildLayer` gains `patterns`.
- Predicates added: `diet`, `project_constraint`, `relationship`.

## 7. Migration strategy

1. Legacy flat records keep flowing through `migrateLegacy` as `import` evidence,
   deduped by `idempotencyKey` and gated by the existing `alreadyMigrated` check.
2. New predicates are additive: existing claims keep their predicate strings.
3. New state arrays default to empty; short-lived (`ephemeral`/`transient`) claims
   are not resurrected by Dream.
4. Old snapshots missing `observedOrder`/`journal` are normalised on read, as
   today. Nothing is deleted from the legacy store; `chatMemory` remains readable
   so a rollback is possible.

## 8. Acceptance criteria

- `src/test/memory-scenarios.test.ts` reports 5/5 and the floor is 5, with
  negative probes proving unrelated memories are still withheld.
- New Dream, retrieval-evaluation and lifecycle suites pass with deterministic
  fake LLM and embedding providers (no network, no keys).
- `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, `npm run eval`
  all pass.
- Every Dream change is visible in Settings with its reason and evidence.
- Chat latency is unchanged on the interactive path: recall adds no model call
  and no embedding generation.

## 9. What is left to the builder

Tuning constants (axis lexicon entries, Dream thresholds, per-section budgets)
are data, versioned in `policy.ts`/`dream.ts`; they may be adjusted with the
evaluation suite in hand. The T3 investigator and a Postgres/pgvector adapter
remain the same deliberate deferrals documented in `docs/palimpsest.md`.
