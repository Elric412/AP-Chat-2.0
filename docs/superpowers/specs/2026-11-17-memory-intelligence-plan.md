# Implementation Plan — Memory Intelligence

Companion to `2026-11-17-memory-intelligence-design.md`. Ordered so each step is
verifiable on its own; later steps depend only on earlier ones.

## Step 1 — Detection (verify: scenario probes 1, 2, 4, 5 produce claims)

1. Add `diet`, `project_constraint`, `relationship` to `predicates.ts`.
2. Add coalesced copular rules ("I'm vegetarian", "I'm a backend engineer"),
   constraint rules ("must stay on", "locked to"), and entity-owned facts
   ("Priya owns the billing service") to `detect.ts`.
3. Keep every existing rejection path; extend the labelled precision corpus in
   `memory-intelligence.test.ts` only with new positives/negatives.
4. Verify: `npx tsx` script shows non-empty detections for the five seeded turns.

## Step 2 — Hybrid retrieval (verify: 5/5 audit, selectivity negatives intact)

1. `bm25.ts`: BM25 with k1/b + query-length sigmoid normalisation (Mem0 port).
2. `axes.ts`: query→facet lexicon, claim→facet derivation, prefix token match.
3. `embed.ts`: `Embedder` contract, cosine, dimension guard, hashing embedder.
4. `recall.ts`: add BM25 + axis + dense channels to RRF; attach `axis` to
   candidates; render slot-bearing claims with their facet; add pattern rows.
5. `memory-service.ts`: replace prose re-filter with axis/token gate driven by
   `ContextItem.axis`.
6. Verify: scenario test 5/5; `memory-intelligence` selectivity tests unchanged.

## Step 3 — Lifecycle (verify: new lifecycle suite)

1. `curate.ts`: per-volatility decay already exists; ensure new predicates get
   sensible volatility and that `diet`/`project_constraint` promote correctly.
2. `engine.ts`: `listClaims`, `history(claimId)`, `search(query)` structured,
   `forgetCategory`, `previewRecall` passthrough.

## Step 4 — Dream (verify: dream suite)

1. Types: `DreamJob`, `DreamChange`, `DreamSummary`, `Pattern`, `ClaimEmbedding`.
2. `dream-ops.ts` (pure): merge, supersede, refine, synthesise, consistency; each
   returns `DreamChange[]` and never touches trust.
3. `dream.ts`: policy thresholds, candidate gate, build promotion/rollback,
   job lifecycle (`schedule`, `claim`, `complete`, `fail`, `cancel`).
4. `engine.ts` façade: `runDream`, `dreamStatus`, `scheduleDream`,
   `claimDueDream`, `processDueDream`, `dreamRollback`, `patterns`.
5. `memory-service.ts`: settings (`dreamEnabled`, `dreamSynthesis`), `dream()`,
   `dreamStatus()`, `processDueDream()`.
6. Verify: idempotent re-run produces zero new changes; retry after failure;
   rejected candidate keeps the previous build; pattern evidence resolves.

## Step 5 — Integration (verify: existing chat/research/agent/swarm tests)

1. Background embedding enqueue after `learnTurn` (fire-and-forget, bounded).
2. Deferred Dream scheduling after learning when enabled.
3. Mode budgets unchanged; agent/swarm paths keep using `serverMemoryService`.
4. Tools: `memory_list`, `memory_confirm`, `memory_forget` in `tools-v2`,
   executor switch, registry, prompt groups.

## Step 6 — UI (verify: typecheck + lint; visual review by the user)

1. Settings plumbing: `memoryDreamEnabled`, `memoryDreamSynthesis`.
2. `MemoryTab`: Dream card (toggle, synthesis, run now, status, last/next run,
   recent changes with reason and evidence count), tier filter, disputed filter,
   "forget category", superseded history.
3. `MemoryQuickDrawer`: Dream status + run button, confirm/pin row actions.

## Step 7 — Tests, evaluation, docs

1. Raise `memory-scenarios` floor to 5 and add negative probes.
2. `memory-retrieval-eval.test.ts`: precision@k, recall@k, MRR, NDCG, duplicate
   and irrelevant injection rate, token overhead, latency.
3. `palimpsest-dream.test.ts`, `memory-lifecycle.test.ts`.
4. Update `docs/palimpsest.md`; add `THIRD_PARTY_NOTICES.md`.
5. Run typecheck, lint, test, build, eval; fix regressions.
