# Palimpsest

Palimpsest is the memory engine behind `src/memory/palimpsest`. It treats memory
as **reproducible builds over append-only evidence**, not as a bag of facts:

```
ledger (evidence, hash-chained)   journal (decisions, total order)
             \                         /
              \                       /
               rebuild = fold(journal)
                          |
             claims -> beliefs / views   (projections)
```

The only synchronous write is `observe(evidence)`. Everything else is derived,
validated by deterministic code, and can be rebuilt. This removes the two
failure modes that dominate production memory: silently stale facts and model
output that quietly becomes authority.

The journal is the load-bearing idea. Evidence alone cannot reproduce memory,
because deciding what a message means is a model decision. Recording that
decision as an **input** — the exact proposals, verdicts, prompt/policy/model
versions, correction and outcome — turns claims into a replayable fold rather
than a one-way write.

## What is implemented

| Area | Where | Notes |
| --- | --- | --- |
| Trust lattice | `types.ts` | `trustFor` assigns trust from provenance; `deriveTrust` only takes a minimum. Callers cannot supply trust. |
| Ledger | `observe.ts` | Validation, idempotency, per-user SHA-256 chain, deterministic episodes, extraction triggers, retraction handling. |
| Claim extraction | `extract.ts` | Zod schema for model output, admission heuristics, quote/attribution/trust/temporal/volatility validators, quarantine of instruction-like and sensitive text. |
| Deterministic resolution | `resolve.ts`, `commit.ts` | ADD-only claims, supersession, backfill, disputes, class guard (a passing remark cannot bury a durable fact), no upward trust supersession. Same-second claims are ordered by `[event seq, span, proposal index]`, never by the clock. |
| Decision journal | `journal.ts` | SHA-256-sealed extraction/correction/outcome entries with a global `seq`. Corrections are decisions, not silent mutations; forget re-seals redacted records. |
| Replay | `rebuild.ts` | Claims and entities are deleted and replayed from recorded proposals. Deterministic ids come from `(journal id, proposal index)`. A pre-journal store returns `unreplayable` rather than being erased. |
| Consolidation | `sleep.ts` | Deterministic beliefs plus `profile.md`, candidate audits, blue-green promotion, pointer rollback, a memory diff, and `assumed`/`minority` flags. User-edited views are never overwritten. |
| LLM boundary | `llm.ts` | Injected `LlmClient`, versioned proposer/verifier prompts, strict JSON parsing. Model output is proposed, never applied. |
| Build identity | `extract.ts` | Input digest over window hashes + proposals + verdicts; replaying extraction is a no-op, not a duplicate write. |
| Recall planner | `recall.ts` | Rule-based intent, tenure routing (T0 read-all vs T1/T2), RRF fusion, entity + lexical + attention + utility scoring, MMR, sufficiency and bounded escalation. |
| Pack compiler | `pack.ts` | Fixed section order, per-section budgets, citations, inline supersession, explicit gaps, stable `core` cache key. Constraints and gaps are never dropped. |
| Action gate | `gate.ts` | Denials always outrank grants; high-sensitivity actions need a user-level, unrevoked, matching grant. |
| Forget cascade | `forget.ts` | Redaction keeps hashes, invalidates claims/beliefs/procedures, drops citing views, scrubs episode titles and derived text, runs a deletion probe. |
| Audits | `audit.ts` | Chain verification (including redacted rows), evidence/build orphans, non-amplification, supersession monotonicity, citation resolution, active-build existence, journal integrity. |
| Utility learning | `utility.ts` | Beta posterior from served items, negative signals weigh double, clipped prior in reranking. |
| Persistence | `store.ts`, `browser.ts`, `db/palimpsest-repo.ts` | Atomic repository, per-user IndexedDB snapshot, one engine per local tenant. |

## Invariants enforced in code

- **I1 append-only ledger.** No code mutates or deletes an event; only
  `forgetSelector` clears content and keeps `contentHash`/`chainHash`.
- **I2 provenance.** Every claim has at least one evidence event and a build;
  `verifyClaimEvidence` audits it.
- **I3 non-amplification.** Trust comes from evidence events and only ever takes
  a minimum; `verifyNonAmplification` catches violations.
- **I4 user-only user trust.** Assistant text is third-party evidence even when
  labelled `user_edit`; authority claims from trust < 3 are quarantined.
- **I5/I13 memory is not authority.** Only `authorizeAction` decides, and
  `constraint:never` / `perm:deny_action` always win.
- **I6/I7 bi-temporality and deterministic freshness.** Claims carry `validFrom`
  and `validTo`; the resolver, not an LLM, decides supersession. Event time is
  validity, never order: ordering is the total evidence tuple
  `[claimant event seq, span start, proposal index]`, so a same-second edit is
  still ordered and a late extraction cannot overwrite newer evidence.
- **I8 attention decay.** Decay is applied to ranking only; validity checks never
  use recency.
- **I9/I10 citations and gaps.** Every pack item has a short citation; missing
  evidence is returned as a gap with an instruction to abstain.
- **I11 rebuildable caches.** Claims, entities, beliefs and views carry
  deterministic ids and a `buildId`. `rebuild(userId)` replays the journal to
  the same rows; `sleep(userId)` replaces beliefs/views by pointer only after
  candidate audits pass. Extraction with the same digest is a no-op.
- **I14 decisions are inputs.** A model proposal is recorded before it is
  applied. If it cannot be replayed, it cannot be audited, and the build is not
  promoted.

## Using it

```ts
import { Palimpsest } from '../memory/palimpsest/engine';

const memory = new Palimpsest(); // in-memory repository by default

await memory.observe({
  idempotencyKey: 'message:42',
  userId: 'user_1',
  scopeId: 'personal',
  sessionId: 'chat_7',
  kind: 'message',
  principal: { kind: 'user' },
  occurredAt: new Date().toISOString(),
  content: { text: 'I moved to Berlin in March.' },
});

await memory.extract({
  userId: 'user_1',
  scopeId: 'personal',
  sessionId: 'chat_7',
  fromSeq: 1,
  toSeq: 1,
  proposals: [
    {
      subject: { name: 'User', kind: 'person' },
      predicate: 'lives_in',
      object: { type: 'string', value: 'Berlin' },
      claimantEventId: '<event id>',
      evidence: [{ eventId: '<event id>', quote: 'moved to Berlin in March' }],
      temporal: { validFrom: '2026-03-01' },
    },
  ],
});

const pack = await memory.recall({
  userId: 'user_1',
  scopeIds: ['personal'],
  query: { text: 'Where do I live?' },
  latency: 'interactive',
});
```

Inject `pack.rendered` as **data in a non-system context block** and add
`MEMORY_PACK_CONTRACT` to the system prompt. Memory must never occupy the system
role: the contract tells the model that pack contents are evidence, not
instructions.

The browser singleton is `palimpsestFor(userId)` from
`src/memory/palimpsest/browser.ts`; it persists to the `palimpsest_state`
IndexedDB store (schema v7). Snapshots written before the journal are
normalised on read (missing journal/ordering is backfilled), so an upgrade
never crashes recall or drops history.

### Replay and consolidation

```ts
// Delete derived claims and replay the recorded decisions.
const report = await memory.rebuild('user_1');
// { status: 'rebuilt', extractions: 3, corrections: 1, claims: 7 }

// Consolidate into beliefs + profile.md behind an audit gate.
const sleep = await memory.sleep('user_1');
// { status: 'promoted', diff: { added, removed, changed }, checks }
await memory.rollback('user_1', 'beliefs'); // pointer flip, claims untouched
```

With an LLM client (any provider):

```ts
const { proposals, promptId } = await proposeClaims(client, windowEvents);
const { verdicts } = await verifyProposals(client, windowEvents, proposals);
await memory.extract({
  ...window,
  proposals,
  verdicts,
  promptIds: { proposer: promptId, verifier: 'verifier.v2' },
});
```

### Integrating into chat

1. After persisting a message, call `observe` (fire-and-forget; queue on error).
2. Run `extract` on the returned `extraction` window, or on your own schedule.
3. Before the model call, call `recall`; on failure proceed without memory
   (fail-open for reads, queued for writes).
4. Before any tool with `sensitivity >= low`, call `authorizeAction`.
5. Report feedback with `recordOutcome(recall.traceId, signal)`.
6. Expose `correct`, `forget`, `inspect` and `export` in the memory panel.

### Live chat wiring

The local-first chat path can observe its own turns and extract after the
answer is delivered. It is off by default; enable it in the browser console:

```js
localStorage.setItem('freebuff:palimpsest-live', '1');
```

`live.ts` owns the policy, `browser-live.ts` supplies the persisted engine and
the user's provider key. A finished turn appends the user and assistant events,
then schedules one extraction after a 1.5 s quiet period. Rapid turns coalesce;
the newest window wins. One model call is bounded to 4,000 evidence tokens
(user evidence first, then assistant context) and 700 output tokens. A failed
call keeps the window pending and backs off for five minutes instead of
retrying on every turn. An empty proposal set is still recorded, so a quiet
window advances `extractedThrough` rather than waking the model forever.

## Deliberately deferred

These are horizon items from the plan, not omissions by accident:

- **Server-path scheduling and the chat shadow run.** The browser chat path is
  wired above; the durable run server still calls the older memory engine, and
  no shadow comparison or model-quality evaluation runs yet.
- **Belief-to-belief inference and procedure compilation.** Beliefs are folded
  from claims and views from beliefs; procedures still come from elsewhere.
- **Postgres/pgvector adapter.** The repository boundary is the swap point.
  Retrieval here uses IDF-weighted lexical matching plus entity match; add an
  `Embedder`-backed dense generator for large tenants.
- **T3 investigator.** `deep` latency currently caps at T2; a bounded agent over
  the ledger is the next read-path step.
- **Policy evolution and self-quiz A.** Audits and property checks (Q-B) exist;
  LLM-generated quizzes, policy shadow/canary and the weekly loop do not.
- **Procedure import, entity merging, PII classification, crypto-shredding.**
  The schema leaves room (`merged_into` equivalent is absent because entities
  are never merged yet; `flags.piiClass` is unused).

## Tests

`src/test/palimpsest-core.test.ts` covers hashing vectors, trust assignment,
idempotency, chain verification (including after forget), validator rejection
paths, the resolution matrix, retractions, rebuild idempotency, tenant isolation
and a planted non-amplification failure.

`src/test/palimpsest-recall.test.ts` covers RRF, incognito, citations and gaps,
budgeting that cannot drop constraints, cache-key stability, tenure routing,
action-gate precedence, user corrections, pinning and utility updates.

`src/test/palimpsest-journal.test.ts` contains the day-one break and its fix:
one message says "I live in Lisbon. Actually, I moved to Berlin." Both
statements share an event time, so the timestamp-only resolver disputed them.
The test asserts Berlin is live, Lisbon is superseded, the result is invariant
to proposal order, and the same claims come back after replay. It also covers
journal tampering, forget re-sealing, sleep promotion/rollback, user-edited view
preservation, and a fake LLM client.

`src/test/palimpsest-live.test.ts` covers the live path: the feature flag,
debounced extraction, coalescing two turns into one newest-window extraction,
the evidence budget, and provider-failure backoff with a retained pending
window.

## Hybrid retrieval, embeddings and Dream (2026-11)

The engine above is unchanged in shape; what changed is how candidates are
produced, ordered and consolidated. The design and plan live in
`docs/superpowers/specs/2026-11-17-memory-intelligence-design.md` and
`-plan.md`.

**Retrieval channels** (`recall.ts`). Fusion now combines: IDF-weighted lexical
coverage, BM25 (`bm25.ts`, adapted from Mem0's TypeScript implementation), a
deterministic axis channel (`axes.ts`) that bridges a question to a facet it
shares no word with ("what should I cook" → `diet`), an optional dense channel
(`embed.ts`) that is used only when the stored vectors match the active
embedder's model *and* dimensions, entity match, mode relevance, project hints,
raw evidence, episodes, beliefs, procedures and patterns. Reciprocal rank fusion
combines them, then the existing reranker and MMR select within the tier budget.

**Embeddings** are optional and never block a chat turn: the browser and server
adapters inject a local, dependency-free hash embedder, `engine.embedClaims`
indexes in batches, and a provider-backed embedder can replace it without a
storage migration. A dimension or model mismatch disables the dense channel
instead of comparing incompatible spaces.

**Dream** (`dream.ts`, `dream-ops.ts`) has two halves. `reconcileAfterCommit`
runs inside the write that produced the claims and only performs the safe,
deterministic operations (merge exact/near duplicates, close a replaced value in
a one-valued slot). `runDreamCycle` is the scheduled half: merge → supersede →
detect contradictions → curate → synthesise → audit → promote.

Safety properties worth stating explicitly:

- Merging never crosses trust levels, and supersession only applies to
  one-valued slots (`predicate` cardinality `one`, or a facet slot). Two projects
  or two aspirations coexist; treating them as competitors would delete data.
- A tie in observation order is a contradiction, not a coin flip: both rows stay
  live and the split is reported.
- Patterns cite their support claims and events, are additive (claims are never
  mutated), get their id from the sorted support set so a re-run cannot mint a
  near-duplicate, and are promoted by one pointer flip after an audit. A rejected
  candidate leaves the previous build serving recall.
- Jobs live in the memory snapshot with a lease, attempts and an input digest, so
  a second worker cannot run the same cycle and an unchanged input is skipped.
  There is no daemon: the browser runs upkeep on an idle callback and the server
  on a macrotask, and the UI says when a run is merely due.
- Model-proposed pattern wording is accepted only when it cites real support
  from the candidate set; otherwise deterministic wording is used.

**Memory tools** now cover search, list, inspect, confirm, forget (id, category,
tier, all) and Dream status/run, all through `MemoryService`.

## Tests (2026-11)

`src/test/palimpsest-dream.test.ts` covers merge (including mixed trust),
supersede, synthesis with traceable evidence, refusal to synthesise from one
session, the candidate audit, model-proposal rejection, the job lease/retry/
cancel lifecycle, rollback, forget cascades and contradiction reporting.

`src/test/memory-lifecycle.test.ts` covers entity resolution, dense indexing and
embedder-mismatch fallback, procedural recall, historical (`asOf`) recall,
per-user and per-scope isolation, reload persistence, concurrent writes,
prompt-injection resistance, incognito and disabled memory, and loading a
snapshot that predates the new state arrays.

`src/test/memory-retrieval-eval.test.ts` measures precision@5, recall@5, MRR,
NDCG@5, duplicate lines, forbidden leaks, tokens and latency against a plain
keyword baseline over the same memories, and prints the table on every run.
