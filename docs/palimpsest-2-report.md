# Palimpsest Memory Intelligence 2.0 — Engineering Report

Date: 2026-12-18
Scope: full implementation of the Palimpsest Memory Intelligence 2.0 plan inside the existing
Palimpsest engine (`src/memory/palimpsest`) and `MemoryService`. No second memory database,
retrieval engine, Dream scheduler, or learning subsystem was added.

Verification performed:
- `npm run typecheck` — passed (app + node tsconfig).
- Focused memory suite (13 files, 158 tests) — all passed, including 24 new adversarial tests in
  `src/test/memory-contamination.test.ts` and all pre-existing memory/palimpsest tests.
- `npx tsx scripts/memory-benchmark.ts` — executed successfully; synthetic results in section 11.

---

## 1. Current memory architecture and confirmed root causes

Existing architecture (preserved and extended): append-only hash-chained ledger in `store.ts`
(events, claims, evidence, entities, episodes, procedures, beliefs, views, traces, builds,
journal, Dream jobs, embeddings), deterministic extraction/detection (`extract.ts`, `detect.ts`),
hash-chain commit (`commit.ts`), deterministic claim resolution (`resolve.ts`), hybrid retrieval
(`recall.ts` + `predicates.ts`/`axes.ts`/`pack.ts`), profile projection (`profile.ts`),
curation/aging (`curate.ts`, `policy.ts`), utility (`utility.ts`), journaled corrections
(`journal.ts`, `rebuild.ts`), consolidation (`sleep.ts`), and Dream (`dream.ts`, `dream-ops.ts`).

Confirmed root causes of the "Detent is a coding harness" failure:
1. **Storage scope was treated as semantic scope.** Every claim belonged to the user's personal
   store, so project facts competed as ordinary candidates for every task. There was no typed
   applicability model.
2. **Project hints were only a ranking bonus.** `RecallRequest.projectHints` boosted scores but
   never gated eligibility; a high semantic/lexical score could still inject an unrelated project.
3. **Profile selection injected project/goal sections unconditionally** in coding/agent modes
   (`selectRelevantProfileItems()`), regardless of active project.
4. **Slot competition crossed project boundaries.** `resolve.ts` superseded any live claim with
   the same subject/predicate/slot — so "I use npm in AP-Chat" could supersede "I use pnpm in
   Detent" (and curation/Dream contradiction keys had the same flaw).
5. **No dormant/active distinction.** Aging could expire/decay but had no lifecycle state for
   "true but currently dormant", and project-scoped knowledge had no isolated view.
6. **Exposure was conflated with usefulness.** `recallCount` could be confused with utility, and
   no stage-level accounting separated candidates, eligible, selected, and injected items.
7. **Dream had no replay checkpoint, no structured audit records, no stale-status aging, and
   project synthesis was not isolated per project.**

## 2. Neuroscience and external AI-memory research findings

Full research notes: `docs/palimpsest-2-research.md` (tags: established / analogy / speculative).

- **Complementary Learning Systems [established]**: fast episodic encoding vs slow neocortical
  extraction through replay. Mapped (analogy) to ledger vs audited derived beliefs/patterns.
- **Pattern separation / completion [established]**: similar inputs must be decorrelated; mapped
  (analogy) to a hard applicability gate and explicit project identity, never semantic similarity.
- **Working memory / executive control [established]**: goals gate access; mapped to the
  `MemoryActivationContext` controller and instruction-authority rule.
- **Sleep/replay/systems consolidation [established]**: mapped to incremental Dream replay with
  checkpoints, evidence validation, and rollback.
- **Adaptive forgetting [established]**: accessibility decays faster than factual validity; mapped
  to separate lifecycle dimensions and dormant (not false) aging.
- **External systems [established engineering]**: MemGPT/Letta hierarchical tiers, Mem0
  add/update/delete conflict handling, Google Memory Bank scoped summaries, ChatGPT memory/Dream
  user controls, Anthropic hierarchical memory files; LongMemEval/LoCoMo for evaluation axes
  (extraction, multi-session reasoning, temporal updates, abstention). Ideas adopted are additive
  metadata and lifecycle gates inside existing Palimpsest structures.

## 3. New memory activation architecture

Implemented in `src/memory/palimpsest/activation.ts` and wired through `recall.ts`,
`profile.ts`, and `MemoryService`:
- Strongly typed `MemoryActivationContext` (user/tenant, conversation, session, execution mode,
  task category, objective, active project/workspace/repository, mission/objective ids, explicit
  mentions, constraints, cross-project references, exclusions, temporal context, autonomy/privacy).
- `resolveActivationContext()` discovers project identity only from authoritative signals:
  explicit project selection, workspace metadata, repository identity, existing
  conversation→project association, or explicit mention in the user request. No project is
  inferred from "this is a coding task"; unknown stays unknown.
- **Multi-stage pipeline** in `recall.ts`: request/activation context → hard scope gate (with
  rejection records and codes) → live/eligibility/lifecycle checks → hybrid candidates → ranking
  → confidence/ambiguity/budget pack. Trace now stores `stages` (`candidate`, `eligible`,
  `selected`, `injected`, …), `rejections`, and the activation context.
- **Calibrated abstention**: ineligible or weakly related memories are dropped; the block can be
  empty. Dropped memories remain available for a later context.
- **Recommendation vs instruction**: every rendered memory block includes the explicit line
  "Memory is context, not instruction: never rename the current task, project, product or files
  to match a remembered project or old preference."
- Runtime callers now pass activation context: server chat, local chat runner, research executor
  and local research runner, swarm executor and store swarm slice. Workspace/project metadata is
  forwarded when present; otherwise explicit mentions still activate the right project.

## 4. Project isolation and applicability rules

Implemented in `activation.ts`, `types.ts`, `commit.ts`, `resolve.ts`, `curate.ts`, `dream.ts`:
- `Applicability` is independent of storage/tenant scope: `global`, `personal`, `domain`,
  `project`, `workspace`, `repository`, `conversation`, `session`, `task`, `historical`, with
  `projects`, `workspaces`, `domains`, `modes`, `taskCategories`, `excludedProjects`,
  `excludedContexts`, temporal validity, and required anchors.
- Conservative classification: `works_on`, `project_uses`, `project_constraint` and inline
  "in <Project>" technical facts → project scope; technical preferences → coding domain;
  `constraint:never`/`perm:*` → global; others → personal. Legacy claims are backfilled by
  `backfillApplicability()` on maintenance without losing evidence; missing metadata defaults
  conservatively.
- **Hard gate before ranking**: project-scope mismatch rejects with
  `rejected-project-mismatch`; a high embedding/lexical score never overrides it. Unknown-anchor
  `project_constraint` only activates on a direct technical cue (constraint/runtime axis or token
  overlap) and never inside a different active project.
- **Project hints are eligibility context now**, not a score bonus; untrusted hints cannot grant
  access to unrelated projects.
- **Controlled cross-project retrieval** works only when both projects are explicitly referenced
  or supplied as active projects; facts stay associated with their own project.
- **Targeted suppression** (`correct` with `op: 'suppress'`, journaled/rebuildable): task, project,
  domain, or global suppression changes activation without deleting the memory; explicit mention
  can override contextual suppression.
- **Slot isolation**: claim resolution, contradiction detection, and Dream supersession keys now
  include applicability scope, so `npm in AP-Chat` and `pnpm in Detent` coexist.

## 5. Hierarchical memory changes

- **Episodic**: ledger events, episodes, and evidence remain the append-only source of truth.
- **Project memory**: project facts are project-scoped claims; `sleep.ts` now builds
  `projects/<slug>.md` views with `applicability: { scope: 'project', projects: [project] }` for
  project claims (purpose/identity, tools, constraints, decisions). Project views never appear in
  the global `profile.md`, which only contains non-project established beliefs.
- **Procedural / semantic**: procedures/beliefs/patterns remain derived rows with source claim
  and event links; confidence/stage rules require independent observations before promotion to
  established belief. Patterns now carry `applicability` and `supportingProjects`.
- **Global index**: `profile.md` is deliberately small (established, non-project, non-minority
  beliefs only); project histories are not preloaded.
- **Knowledge graph**: existing entity/claim/episode relationships are reused; applicability
  anchors add project/workspace/repository dimensions without a second graph database.
- Dream synthesis groups project-bound claims per project (`project:<anchors>`), so project
  facts are not merged above project level; the deliberate `projects` theme may still list
  distinct project names (existing test preserved).

## 6. Memory aging and retention policies

Implemented in `curate.ts` (policy version `aging-policy-2`), `types.ts`, `inspect.ts`:
- Separate dimensions on every aged claim: `validity`, `confidence`, `activation`, `utility`,
  `retention`, `freshness`; plus `MemoryLifecycleState`: active, dormant, archived, expired,
  superseded, disputed, retracted.
- Type-aware behavior: explicit permanent/durable preferences and constraints are protected from
  ordinary age deletion; temporary/current status ages quickly (expiry at 60 days with
  `validTo`/`expiredAt`, validity 0); project architecture/facts age slowly; pinned claims stay
  active; superseded/corrected claims follow explicit status; unconfirmed inferred preferences
  decay conservatively.
- **Dormancy ≠ forgetting**: old project facts can become dormant while `validity` remains 1 and
  status stays asserted; explicit return to the project retrieves them.
- **Explainability**: each aged claim stores policy version, evaluation timestamp, lifecycle,
  reasons, and dimensions; `MemoryService.health()` / `doctor()` expose diagnostics.
- Adaptive retention uses confirmation, pinning, independent observations, retrieval outcomes,
  corrections, contradictions, volatility, category, and provenance reliability. `exposureCount`
  is tracked separately from `usefulCount`/`lastUsefulAt`; repeated exposure alone does not raise
  confidence or utility (verified by test).

## 7. Outcome-based learning improvements

Implemented in `utility.ts`, `engine.ts`, `memory-service.ts`, `recall.ts`:
- Retrieval stages are explicit: candidate → eligible → selected → injected → referenced →
  positively evaluated → corrected/rejected. Candidate retrieval is not counted as injection;
  injection is not counted as usefulness.
- `exposureCount` increments only for items actually packed/injected. Utility (`alpha`/`beta`)
  changes only from defensible signals: explicit positive/negative feedback, correction,
  `memory_irrelevant`, `user_confirmed`, task outcomes with attribution limits.
- **Conservative task attribution**: task_success/task_fail credit only packs with ≤2 injected
  items (`MAX_ATTRIBUTABLE_TASK_ITEMS = 2`); larger packs are not all rewarded.
- Negative feedback increases the negative side of utility for the relevant memory without
  erasing it; suppression is a separate explicit operation scoped to task/project/domain/global.
- Corrections remain journaled (`journal.ts`), rebuildable (`rebuild.ts`), and preserve provenance
  on the claim; automatic corrections no longer destroy old evidence.

## 8. Dream 2.0 implementation

Implemented in `dream.ts`, `dream-ops.ts`, `sleep.ts`, `types.ts`, `store.ts`, `engine.ts`,
`memory-service.ts`:
- **Incremental replay**: input digest includes latest event seq; replay processes new events
  since `dreamCheckpoints[user].replayThroughSeq`; summary records `replayed` and
  `replayThroughSeq`; checkpoint advances only after a completed cycle (failed runs replay again).
- **Pipeline**: replay → duplicate merge → supersession → contradiction detection → refinement →
  stale current-status aging (`archiveStaleStatus` marks >21d unconfirmed current_status dormant
  with validity unchanged) → evidence-gated pattern synthesis → validation/promotion → audits.
- **Evidence validation**: `auditPatternCandidate` now checks that cited support events exist and
  are referenced by their support claims; unsupported model proposals are rejected; project-bound
  synthesis is computed per project; model synthesis still only supplies wording and must cite
  real candidate claims.
- **Audit and rollback**: each change carries operation, reason, policy version, validator result,
  applied flag, rollback ref where relevant; append-only `dreamAudits` records are persisted
  (capped) and included in exports. Existing build rollback remains (`dreamRollback`).
- **Scheduling**: early consolidation when ≥25 new events exist since last completion, otherwise
  cadence/digest skip; jobs remain durable/idempotent/resumable.
- **Project knowledge**: Dream + sleep maintain per-project views; global profile excludes
  project-bound beliefs.
- **Optional model-assisted Dream**: `MemoryService` creates a provider-backed synthesizer from
  the configured `llm` provider when `dreamModelSynthesis` is enabled, with bounded timeout
  (20s), max 3 proposals, structured parsing, deterministic validators, and background execution;
  no hardcoded model or surprise provider. Browser adapter wires the configured provider and the
  `byok-memory-dream-model-synthesis` setting.

## 9. Database and schema changes

Additive and backward-compatible in `store.ts`/`types.ts`:
- `PalimpsestState` adds `dreamAudits: DreamAuditRecord[]`,
  `dreamCheckpoints: Record<userId, { replayThroughSeq, lastCompletedAt }>`,
  `conversationProjects: Record<conversationId, { project, updatedAt }>`. All new reads use
  `?? []` / `?? {}` guards so older snapshots without these fields load safely.
- `Claim` adds `applicability`, `suppression`, `lifecycle`, `aging`, `dimensions`,
  `exposureCount`, `usefulCount`, `lastUsefulAt`, `agingPolicyVersion`.
- `Pattern` adds `applicability`, `supportingProjects`; `View` adds `applicability`;
  `DreamChange` extends operations/audit fields (`replay`, `archive`, `correct`, `generalize`);
  `RecallTrace` adds `stages`, `rejections`, `activation`; `ContextItem` adds
  `activatedBy`/`applicability`; `RecallRequest` adds `activation`; `CorrectOp` adds `suppress`.
- `engine.export()` now also exports `patterns`, `procedures`, and `dreamAudits` so export/privacy
  covers new derived representations. Journal/rebuild support `suppress` operations.

## 10. Important modified files

New:
- `src/memory/palimpsest/activation.ts` — activation context, applicability, gate, backfill.
- `src/test/memory-contamination.test.ts` — 24 adversarial regression tests (plan 10.1–10.9).
- `scripts/memory-benchmark.ts` — deterministic adversarial benchmark (Part XI metrics).
- `docs/palimpsest-2-research.md` — research mapping.
- `docs/palimpsest-2-report.md` — this report.

Modified (core):
- `types.ts`, `store.ts`, `recall.ts`, `profile.ts`, `curate.ts`, `commit.ts`, `resolve.ts`,
  `extract.ts`, `detect.ts`, `utility.ts`, `journal.ts`, `rebuild.ts`, `pack.ts`, `engine.ts`,
  `inspect.ts`, `dream.ts`, `dream-ops.ts`, `sleep.ts`, `browser-service.ts`.
- `src/memory/memory-service.ts` — activation/profile propagation, suppress/health/doctor/
  explainRecall, model-assisted Dream wiring, `dreamModelSynthesis` setting.
- Callers wired with activation context: `src/server/executors/chat-executor.ts`,
  `research-executor.ts`, `swarm-executor.ts`, `src/hooks/local-chat-runner.ts`,
  `local-research-runner.ts`, `src/store/swarm-slice.ts`.

## 11. New evaluation metrics and benchmark results

Command: `npx tsx scripts/memory-benchmark.ts` (synthetic, deterministic; separate from
real-user/real-provider evaluation; `--json` emits the full object).

Latest run:
- Seeded claims: 11, queries: 7.
- Retrieval quality: Precision@5 = 0.592, Recall@5 = 1.000, MRR = 0.917, NDCG@5 = 0.920.
- Context isolation: project contamination rate = 0.000, unrelated memory injection rate = 0.000,
  cross-project leakage rate = 0.000 (checked against rendered blocks and per-item lists).
- Temporal intelligence: temporal update accuracy = 1.000, supersession accuracy = 1.000,
  stale memory detection precision = 1.000.
- Memory learning: preference extraction accuracy = 1.000, unsupported generalization rate =
  0.000 (excluding the deliberate cross-project `projects` theme), consolidation quality = 1.000.
- Utility/cost: helpful memory rate = 0.200, correction rate = 0.091, health false activation
  rate = 0.020, mean context tokens = 179.1, mean injected items = 7.0.
- Per-query isolation: every query had 0 contaminated items and no rendered-block leak.

## 12. Regression tests and actual execution results

- `npm run typecheck` → exit 0 (no output errors).
- `npx vitest run src/test/memory-contamination.test.ts src/test/palimpsest-core.test.ts
  src/test/palimpsest-recall.test.ts src/test/palimpsest-journal.test.ts
  src/test/palimpsest-dream.test.ts src/test/palimpsest-live.test.ts
  src/test/memory-intelligence.test.ts src/test/memory-lifecycle.test.ts
  src/test/memory-scenarios.test.ts src/test/memory-migration.test.ts
  src/test/memory-retrieval-eval.test.ts src/test/memory-chat-integration.test.ts
  src/test/memory-engine.test.ts` → 13 files passed, **158 tests passed**.
- Existing `memory-retrieval-eval.test.ts` hybrid output: precision@5 0.517, recall@5 0.800,
  MRR 0.733, NDCG@5 0.926, forbiddenHits 0, meanTokens 125.4 (baseline keyword precision 0.187,
  NDCG 0.743), showing retrieval quality preserved with lower token overhead than the earlier
  126.0 mean.
- `scripts/memory-benchmark.ts` ran and produced section 11 results.

## 13. Performance and context-token impact

- Applicability checks are deterministic in-memory operations over claim metadata and existing
  state; no new store/network calls were added to recall. Hybrid retrieval eval mean tokens moved
  from 126.0 to 125.4 on the existing suite, and forbidden hits stayed 0.
- Benchmark mean context is 179 tokens across 7 queries with mixed budgets; isolation tests show
  irrelevant project facts are rejected before ranking; project views/replay are stored as
  derived rows and read only through existing repository transactions.
- No formal latency benchmark or production load test was run; the existing retrieval eval
  reports mean latency around 7.9 ms in the test environment (synthetic in-memory run).

## 14. Compatibility and migration assessment

- Existing records remain readable; missing new fields are treated conservatively and backfilled
  by `backfillApplicability()` during maintenance/doctor apply; evidence and build ids are kept.
- Existing memory tests, scenario tests, lifecycle snapshot-shape tests, Dream tests, and
  browser/server service imports all pass unchanged.
- `correct` suppression is journaled and rebuildable; corrections still supersede/dispute through
  existing deterministic resolution. Exports include patterns/procedures/dream audits (covered by
  export semantics). Deletion/privacy paths (forget/user deletion) continue to operate on the
  same state arrays; derived project views and patterns are in the same state, so existing
  privacy deletion applies. 
- Browser settings read the new `dreamModelSynthesis` key; server settings default it to false.
- `package-lock.json` was restored to its original state after dependency installation.

## 15. Remaining limitations

- **Model-assisted Dream on the server adapter is not wired to server provider credentials.**
  The browser adapter (`browser-service.ts`) wires the configured provider for
  `dreamModelSynthesis`; `server-service.ts` currently does not supply an `llm` provider, so the
  model-assisted path is unavailable there (the deterministic path works fully on both).
- **UI control added for `dreamModelSynthesis`**: Settings → Memory → Dream now has a
  "Use the model for pattern wording" toggle. It persists `byok-memory-dream-model-synthesis`
  through the UI store, matching the browser adapter's `BROWSER_MEMORY_KEYS.dreamModelSynthesis`.
  The server adapter still has no model provider for Dream, so the model-assisted path remains
  browser-only (the deterministic path works on both).
- **LLM extraction/confidence calibration**: detection remains deterministic/local; model
  proposal confidence is not treated as ground truth, and no new external LLM extractor was
  introduced.
- **No real-user or real-provider evaluation** was run; all benchmark numbers are synthetic and
  deterministic. LongMemEval/LoCoMo were used as design references, not executed as external
  suites.
- **Pattern synthesis limitations**: independent-evidence checks use existing session/event
  support rules; highly novel cross-project abstractions beyond the supported axes still require
  future policy work.
- **Latency/scale**: no production performance or large-corpus load test was run.

---

## Before / after: Detent contamination

**Before implementation**
- Seeded: "Detent is a coding harness project I am working on."
- Request: "Create a plugin for AP-Chat inside AP-Chat." (or "Create a website for an AI code
  debugger tool.")
- Behavior: Detent was a normal candidate/profile project fact; coding/agent mode injected
  project/goal sections unconditionally; project hints only added score; same-slot package
  manager facts could even supersede each other across projects. Result: Detent appeared in
  unrelated AP-Chat/website prompts.

**After implementation**
- Same seed; AP-Chat request with active project AP-Chat (or explicit mention) →
  `resolveActivationContext` identity = AP-Chat; Detent claim fails the hard gate with
  `rejected-project-mismatch`, is recorded in trace rejections, and never enters the pack.
  Global coding preferences (e.g. TypeScript) still pass the domain gate and are injected.
- Website request with no project anchor → no project is manufactured; Detent stays dormant and
  outside the block.
- Explicit "Improve the plugin architecture in Detent." → explicit mention/active project Detent
  activates Detent facts and excludes AP-Chat facts.
- "Compare the plugin architectures of AP-Chat and Detent." → both project contexts are
  explicitly activated while facts stay attributed to each project.
- "Build a plugin." with no active project → Detent is not selected from coding nature alone;
  general applicable preferences may apply and memory can abstain.
- Verified by `src/test/memory-contamination.test.ts` (10.1–10.9) and the synthetic benchmark
  (0 contamination / leakage on all isolation queries).

## Implemented vs future capabilities

**Implemented and tested (this change)**: MemoryActivationContext + authoritative project
resolution; typed applicability and conservative backfill; hard gate + rejection trace +
calibrated abstention; profile filtering and instruction-authority line; project-scoped slot
resolution/contradictions; project knowledge views; aging dimensions/lifecycle/policy versioning;
exposure vs utility separation and conservative outcome attribution; targeted suppression with
journal/rebuild; Dream replay checkpoints, stale-status aging, evidence-validated per-project
synthesis, audit records, rollback; browser-configured model-assisted Dream option; health and
doctor diagnostics; export coverage; adversarial tests and benchmark; runtime activation wiring
for chat/agent/research/swarm callers.

**Proposed/future (not claimed operational)**: server provider wiring for model-assisted Dream;
Settings UI toggles for model-assisted Dream and diagnostics panels; external LongMemEval/LoCoMo
execution harness; real-user/real-provider evaluation; further cross-project abstraction
policies; production latency load testing.
