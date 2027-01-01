# Adaptive Intelligence: RLM, Continual Learning and RSI

`src/intelligence/` is one runtime, not three features. It is constructed at the two
execution seams (`src/hooks/local-chat-runner.ts` for the browser,
`src/server/executors/chat-executor.ts` for the server) and driven by the *existing*
`runAgent` loop in `src/agent/runner.ts`. Both seams construct it only when the resolved
turn policy (`resolveTurnPolicy`, `src/lib/mode-runtime.ts`) grants Agent intelligence:
a Chat turn that happens to use a tool gets none of it, and Research/Swarm own their
own engines.

```
prepare()  ──► prompt block + RLM tool surface ──► runAgent loop ──► finish()
```

`prepare()` decides whether recursive context exploration is warranted, recalls learned
lessons/procedures/facts, and writes the working state. `finish()` records one structured
`RunExperience`, extracts lessons, writes facts, consolidates memory, and runs an RSI
cycle. Neither surface has its own agent loop: chat, Agent Mode, tool use, skills,
research tools and provider routing all keep flowing through `runAgent`.

New in this layer: the **continual harness** (durable learned entries with an evidence gate
and versioned rollback), **programmatic tool calling**, **agent-to-agent messaging** and
**goal/heartbeat long-run control** — see [harness.md](./harness.md).

## Layers

| Module | Responsibility |
| --- | --- |
| `rlm/environment.ts` | Externalized context: sections, BM25 search, `open`, declarative `program` ops, bounded intermediate storage, untrusted `<data>` envelope |
| `rlm/orchestrator.ts` | Real child model invocations (`delegate`, `autoExplore`, `synthesize`), dedupe cache, citation validation |
| `rlm/budget.ts` | Depth, model calls, tokens, wall clock, concurrency, storage and cost budgets with adaptive stopping |
| `rlm/tools.ts` | The model-facing tool surface (`rlm_outline`, `rlm_search`, `rlm_open`, `rlm_program`, `rlm_delegate`, `rlm_explore`, `rlm_status`) |
| `outcome.ts` | The one definition of what a run's outcome means (verified / unverified / failed / aborted) and the evidence weight each carries |
| `learning/collector.ts` | `RunExperience` records (no transcripts, schema v2 with policy context and decision signals) + scoped `ExperienceLedger` |
| `learning/lessons.ts` | Deterministic detectors; `pending` → `adopted` gated on repeated evidence; procedures need verified evidence, carry preconditions/verification/failure modes and are retired on failure or negative transfer |
| `learning/memory.ts` | Semantic facts with create/confirm/supersede/dispute, relevance retrieval, consolidation, decay, pruning |
| `learning/working-memory.ts` | Short-term task state; never re-injects the whole history |
| `rsi/catalog.ts` | Closed knob catalog — candidates are `{knob, value}`, nothing else |
| `rsi/analyzer.ts` | Statistical diagnosis over recent experiences |
| `rsi/evaluator.ts` | Matched treated/control evaluation per task category with a 95% interval on the lift, plus offline replay of recorded decision inputs for threshold changes; a change that cannot be measured, or whose interval straddles the threshold, is `inconclusive` |
| `rsi/statistics.ts` | Wilson and Newcombe intervals — the decision rule needs an interval, not a point estimate |
| `rsi/experiment.ts` | Durable experiment records (arms, matched categories, interval, dataset fingerprint) and `verdictFromExperiment()` to re-derive a verdict from them |
| `rsi/engine.ts` | diagnose → propose → canary → matched evaluation → promote/approve → monitor → rollback, with monotonic policy versions and one persisted record per experiment window |
| `benchmarks.ts` | Deterministic, repeatable measurements with asserted thresholds |

## What RLM actually does

Large context (conversation history, tool output, documents, research evidence) is
registered as addressable *sources*, split into sections, and indexed. The root model is
given tools to search, open, filter and delegate over those sections. A subcall is a
genuine adapter call with its own messages, a fragment of the environment as its input,
and a budget charge; results are validated for citations before they are merged.

Recursion is bounded on six axes and stops on sufficiency, not just depth. A child that
reports gaps may ask up to two narrower subquestions; the runtime resolves them at depth +
1 under the same ledger and then asks the same child once more with those findings. That is
bounded recursion driven by the child's evidence need, not a single completion dressed up
as recursion. Sources can be registered and replaced mid-run, so tool output becomes
inspectable without rebuilding the corpus.

Citations are grounded, not trusted: a quote must be verbatim in the section the child was
actually given, and a finding without a quote is dropped — a model's own sentence can
never become its own evidence. Cancellation propagates to child calls, and a cancelled
parent starts no further work. Simple turns never activate RLM: `decideRlm()` requires a
context that does not fit comfortably, or a task that is explicitly exploratory, and the
user's settings can force it off. The threshold also carries a bounded, per-category
learned offset derived from measured verified outcomes with and without exploration.

## What continual learning stores

Structured experiences: goal, category, outcome, verification, iteration and replan
counts, tool invocations with statuses and error categories, usage, RLM usage, feedback,
the harness policy that was in force (`policy.applied`) and the decision inputs behind the
run (`signals`). Never raw transcripts. Lessons are derived from repeated evidence — one
bad run creates a `pending` lesson (visible, never injected); the same mechanism twice
adopts it.

Outcome semantics are defined once, in `outcome.ts`. A run is a **verified success** only
when something checked that the goal was achieved; an **unverified completion** is exactly
that and carries half the evidence weight; failures and cancellations carry none. Lesson
credit, procedure adoption, RSI evaluation and monitoring all read that one definition,
which is what stops an unverified completion from being promoted into permanent guidance.
Procedures are stored only from repeated verified tool sequences (three verified runs, no
failures in that shape, and a Wilson lower bound of 0.4 on the verified share of the
sequence's runs — three checks among eleven runs describe the checked subset, not the
sequence) and are retired when failures or negative transfer accumulate.
Facts carry scope, confidence, importance, provenance and a status, so a correction
supersedes instead of overwriting.

Isolation is by scope: the browser keeps a `local` scope in `localStorage`; the server
derives the scope from the authenticated user (`memoryTagFor`) and stores in
`data/intelligence.json`. A recall from one scope can never see another scope's rows, and
the cross-user test in the benchmark suite asserts zero leaks.

Privacy: server-side learning inherits the user's memory switch, and `AP_INTELLIGENCE=off`
disables the runtime entirely.

## What RSI can and cannot change

Candidates are drawn from a closed catalog (`prompt.verification`, `prompt.tool_use`,
`prompt.context`, `tool.preference`, `retry.repeat_advice`, `rlm.threshold`). Every knob
is consumed at runtime: the prompt knobs render harness text, `tool.preference` names
tools, `retry.repeat_advice` sets the loop's identical-call advisory point and
`rlm.threshold` sets the context-pressure point at which exploration is recommended. A
candidate cannot rewrite the evaluator, the benchmark data, security limits or its own
success criteria — it carries a knob and a value, nothing else.

A new candidate has never run, so it cannot have passed: the honest verdict is
`inconclusive`. It then enters a **canary** — active on a small share of runs, assigned
per run (scope + candidate + goal + run nonce) so that repeating one task can still reach
both arms, with every affected run recording that it received the patch. Only a matched
comparison between treated and control runs *inside the same task categories* can promote
it, and the comparison also checks cost and per-category regression.

The comparison does not trust a point estimate. Each arm gets a Wilson interval and the
lift gets a Newcombe hybrid-score interval; promotion requires the whole interval to clear
the minimum lift, rollback requires the whole interval to sit below the regression
tolerance, and anything in between stays `inconclusive` — the canary keeps running until
its sample or time bound, then ends unresolved rather than lingering half-applied. A
per-category regression is judged the same way, so one bad run in a small category cannot
trigger a rollback and one good run cannot trigger a promotion.

Every evaluation with arms is persisted as an `experiments` record: arm counts, matched
categories, the interval, the evaluation-spec version, the dataset fingerprint and how
many times that window has been looked at. `verdictFromExperiment()` re-derives the
verdict from the record alone, so a promotion can be audited later and a future decision
rule can re-judge old evidence instead of inheriting its conclusion. Higher-impact
changes need approval before the canary.

Every policy write creates a new monotonic version (derived from the highest existing
version, so retention trimming cannot reuse an id). `monitor()` compares post-promotion
outcomes with pre-promotion outcomes per category, so a workload shift cannot trigger a
misleading rollback.

This is harness-level improvement. Weight training and unrestricted hot-patching of runtime code are out of scope by design: executable changes are produced as isolated, reviewable patches (class C) that need CI and human approval.

## RSI-X

Verification: run `npm run bench:rsi-x` for the deterministic, model-free RSI-X benchmark (target coverage, runtime consumption, protected evaluation, reflective evolution, ledger proof, autonomy/queue gates).: evidence-driven improvement lifecycle

RSI-X extends the existing engine (`src/intelligence/rsi/`) without creating a second
promotion engine, runner, queue or scheduler. The lifecycle is:

`Observe → Diagnose → Prioritize → Hypothesize → Generate → Experiment → Evaluate → Select → Activate → Observe Effects → Learn`

### Improvement targets and risk classes

`targets.ts` is the typed registry of improvement targets. Every entry names its domain,
owner, allowed change types, required tests, activation method, runtime consumers,
rollback mechanism, risk class and approval requirement. Unsupported domains are listed
explicitly (`supported: false`), never silently treated as available.

* **Class A** (prompts, skills, recipes, non-authoritative guidance): may auto-activate
  only in `controlled_adaptive` after every required check passes.
* **Class B** (routing, RLM thresholds, repeat advice, verification recommendations,
  meta policy): needs staged-rollout validation evidence and human approval. Never
  auto-activated by any mode.
* **Class C** (tool implementations, runtime/runner/provider/execution-kernel source):
  staged as `review_required` patches with protected paths blocked. `activate()` refuses
  them; they go through CI and human review.
* **Class D** (auth, permissions, sandbox, credential storage, durable invariants,
  protected evaluator/gates, provider model weights): candidates may never stage or
  modify them.

### Artifacts, activation and rollback

`artifacts.ts` owns the versioned artifact registry in the existing IntelligenceStore
(`artifacts`, `activations`). Payloads are parsed with zod at the boundary. Staging checks
the target, payload type, unsafe-instruction patterns, duplicate checksum and protected
source paths. `validation.ts` runs deterministic contract/consumer checks for every
required test label and records the evidence on the artifact. Activation checks risk
class, approver/policy and required checks, supersedes the previous version, writes an
audit `ActivationRecord`, and records the active version. Rollback marks the active
artifact `rolled_back`, restores the previous version and records the rollback.

### Real runtime consumers

Artifacts change running code paths, not only database rows:

* `IntelligenceRuntime.prepare()` resolves active artifacts and applies behavior patches,
  prompt/verification guidance, context-recall policy and RLM policy bounds, then records
  the exact artifact refs in the run policy context.
* `chat-executor.ts` loads active `skill_definition` artifacts into the skill library
  (never overwriting an existing trusted skill) and consumes routing recommendations only
  when the request explicitly opts into `adaptiveRouting`; explicit model choices and
  BYOK stay authoritative.
* `research-executor.ts` appends the active research strategy directive to the research
  model personalization prompt and records the applied refs on the run event stream.
* `swarm-executor.ts` adds the active swarm recipe directive to sub-agent context and
  records the applied refs.
* Meta policy artifacts adjust bounded RSI settings (occurrence floor, canary share,
  evolution population/budget, backlog weights) and nothing in the evaluator, gates or
  permissions.

### Improvement Effect Ledger

`ledger.ts` keeps one record per improvement (existing `improvements` collection) through
these states: proposed, evaluated, accepted, approved, staged, activated, consumed,
observed, proven, inconclusive, rejected, rolled back. Activation never marks an
improvement proven. `observe()` compares attributed post-activation runs with the pre-
activation baseline, reports sample size, difference interval, effect estimate and
regression indicators, and sets `activated but not yet proven` until evidence clears the
bound. Records carry the candidate/hypothesis/artifact ids, versions, dataset, active
consumers, execution ids and rollback history. No transcript text is stored.

### Diagnosis, evolution and protected evaluation

`diagnosis.ts` maps weakness kinds to root-cause playbooks with competing hypotheses,
backlog scoring and test plans. `pareto.ts` keeps multi-dimensional objectives and
guardrails. `evolution.ts` implements native GEPA-style reflective evolution (population,
ancestry, targeted mutation, crossover with validation, Pareto parent selection, bounded
budget, cross-candidate lessons with provenance/helped/harmed/generalization).
`benchmark-suite.ts` provides 18 domains with dev, validation, protected and longitudinal
splits, hidden protected checks, paired baseline/candidate intervals and guardrails.
`meta.ts` computes RSI self-metrics, proposes bounded meta policies and validates them on
a sealed evaluator outside candidate control.

### Autonomy modes, triggers and durable queuing

`settings.ts` stores the user's mode and `triggers.ts` holds the backend permission table:

* **Observe**: diagnose and prioritize; no experiments or behavior changes.
* **Suggest**: run bounded offline experiments and queue review proposals; no canaries or
  activation.
* **Controlled Adaptive**: run experiments and canaries; auto-activate only class A
  artifacts that pass every required check.
* **Research**: run deeper bounded experiments and produce reviewable results/patches;
  no auto-activation. Higher-risk changes always need review.

Triggers aggregate signals over a window (failures, tool errors, regressions, drift,
corrections, low verification, search irrelevance, retries, routing, skill failures,
memory degradation, swarm coordination, workflow underperformance) and enqueue deduped,
prioritized experiments with cooldowns. `ExperimentQueue` persists lease, checkpoint,
budget, attempts, cancellation and recovery in `experiment_queue`. The existing
`BackgroundJobRuntime` maintenance interval calls `runServerIntelligenceMaintenance`,
which reuses the existing store and runs at most one queued experiment per scope with the
scope's last recorded mode; no new scheduler or queue exists.

### Existing system bridges

`integrations.ts` maps APNI-X weaknesses into diagnosis inputs and returns evaluated
outcomes, records experiment signals through `LessonEngine.recordSignal` (pending →
adopted on repetition), stores bounded improvement records in Palimpsest with provenance,
submits typed hypotheses/candidates to EvolutionLab without a second promotion engine,
suggests context compilation policies through Context Intelligence, and uses RLM for
bounded history analysis only with a caller-supplied subcall model.

`GET/POST /api/intelligence/rsi/x/*` exposes targets, artifacts, ledger, full cycles,
maintenance and artifact activation/rollback. The Intelligence settings tab shows the
mode selector with backend-aligned descriptions plus artifacts and ledger summaries.

## Inspecting and controlling it

Settings → **Intelligence** shows RLM budget sliders, learned-state counts (lessons,
procedures, facts, experiences), the diagnosis, candidates with their measured lift,
promote/reject/rollback, and deletion controls for every learned item.

In a run, intelligence activity appears in the execution timeline as concise events:
recall counts, why RLM activated, subcall counts, budget exhaustion, lessons adopted,
candidates generated. Private reasoning is never surfaced.

## Benchmarks

```bash
npm run bench:intelligence
```

Deterministic and model-free, so results are comparable across runs:

* **rlm/context-selection** — 24 documents (~42k chars) with an 8k budget. Baseline
  injects the corpus prefix; recursive selection searches and opens matching sections.
  A case counts as answered only when the required fact is in the context actually sent.
  Current: baseline 0.167, recursive 1.000 (lift 0.833), citations 1.000, and only 16% of
  the corpus is read.
* **rlm/evidence** — source-filtered retrieval, refusal of catastrophic patterns,
  verbatim citation verification (a fabricated quote must be rejected), unique parallel
  child-call ids, and cancellation that spends nothing.
* **learning/memory** — preference retention, contradiction resolution, lesson adoption
  and recall, duplicate collapse, deletion effectiveness, cross-user leaks (expected 0).
* **learning/outcomes** — unverified completion is never classified or weighted as
  verified success, and a procedure built only from unverified runs is not adopted.
* **rsi/pipeline** — diagnosis recall against injected weaknesses, proposal mapping,
  canary start, promotions without canary evidence (expected 0), false positives on a
  noise-only history (expected 0), rollback on matched post-promotion degradation, the
  resulting policy version, and that every canary evaluation leaves an experiment record
  whose stored verdict re-derives from its own counts.

`src/test/intelligence-benchmark.test.ts` asserts the same thresholds in CI.

## Honest limits

* The context benchmark measures whether the right evidence reaches the reader under a
  budget. It does not score answer prose; that still depends on the model.
* RSI evaluation compares canary arms in the same deployment, or replays recorded
  decision inputs for threshold changes. Assignment is per run and unbiased by task
  wording, but this is still an observational comparison, not a randomised trial with
  sequential alpha control: treated and control runs may differ in unobserved ways. The
  intervals assume independent runs, which is optimistic for runs sharing a model and a
  workspace, so they guide judgement rather than prove an effect. The method, arm counts,
  interval and dataset fingerprint are recorded with every verdict, and a verdict can be
  `inconclusive`.
* Monitoring still uses clean completion (not verified success) as its operational signal,
  because many chat tasks have no verification step; it is matched per task category to
  keep workload composition out of the decision.
* Browser persistence is `localStorage`: a read-modify-write race between two tabs can lose
  a record. The server store is the durable path; the browser store degrades rather than
  failing a turn.
* Swarm sub-agents read learned layers (adopted lessons, procedures, facts) through the
  existing `memoryProvider` hook, and each swarm run records one experience. Swarm nodes
  do not get the RLM tool surface: their tool protocol is a separate text protocol, and
  grafting a second one in would be the duplicate runtime this design avoids.
* Deep Research keeps its own evidence engine; research *material* becomes RLM sources
  when it enters the shared loop as tool output/history, so the root model can explore it
  recursively, but the research engine itself is not re-plumbed.
