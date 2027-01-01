# Agent execution spine — design

Status: **proposed** (awaiting approval)
Date: 2026-11-30
Scope: Agent Kernel / Agent Engine / Agent Mode semi-harness

## 1. Intent and why

ap-chat already has a strong tool layer: one `runAgent` loop with validation, approvals,
timeouts, bounded retries, resume dedupe, parallel-safe fan-out, stall detection, provider
failover, output spilling and a gym reward gate. Measured on this checkout
(`npm run bench:agent`): 20/20 Agent Mode tasks finished, 20/20 plans consistent, median 9
turns, 3 tool errors all recovered, 0 unactionable errors across 155 fault-matrix cases.
Typecheck is clean.

The remaining weakness is not tool execution. It is that **execution state has two owners
and neither trusts the other**:

- `AgentTaskRuntime` (`src/agent/task-runtime.ts`) deterministically invents a plan from
  regexes over the goal and owns the completion gate.
- The model authors a different plan via `update_plan`, which is what the user watches and
  what the run history records.

Both executors already work around this with a `modelPlanSeen` flag: once the model plans,
the durable steps stop being emitted. The consequence is that the visible plan is never
verified and the verified plan is never visible. Replanning is cosmetic, a completed task
can be "verified" against steps that were never shown, and resume rehydrates a plan the
user never saw.

The goal of this work is a single durable execution spine: one plan, one owner, one
verification gate, one resume path — for chat, Agent Mode and (read-only) swarm.

### What the user gets

- The checklist they watch is the checklist that gates completion.
- When the agent changes its plan, the change is real, recorded and re-verifiable.
- A long run resumes where it stopped instead of repeating work it already did.
- Completion claims correspond to verified steps, not to the model falling silent.

## 2. Evidence gathered before designing

| Finding | Evidence |
| --- | --- |
| `npm ci` cannot install from a clean clone | `package.json` requires `@google/genai@^3.6.1`; committed `package-lock.json` pins `^2.18.0` plus 5 missing deps. `docs/plans/baseline.md` still claims it passes. |
| Two plan objects, two owners | `task-runtime.ts` `planTaskSteps()` vs `update_plan`; `local-chat-runner.ts:504` and `chat-executor.ts:515` both gate durable emission on `modelPlanSeen`. |
| `onCheckpoint` is dead for the agent path | `runner.ts:1587` calls it; no chat/Agent Mode executor supplies it. Only `swarm` checkpoints, through its own type. |
| Browser task state is not durable | `local-chat-runner.ts:528` uses `InMemoryTaskStateStore`. Server uses `DurableStore.putAgentTaskState`. |
| Verification never sees model steps | `AgentTaskRuntime.verify()` reads `this.state.steps` only. |

## 3. Goals, non-goals, anti-goals

**Goals**

1. One `AgentTaskState` is the plan the UI renders, the gate verifies and resume rehydrates.
2. Model-authored plans are adopted durably, with a revision history and stable step identity.
3. Deleting or re-wording a step cannot launder an unfinished requirement.
4. A run resumes from a persisted checkpoint without replaying completed model turns.
5. Everything above is measurable offline, without provider keys.
6. Zero regression in the existing 20-task baseline, fault matrix, and agent suites.

**Non-goals**

- Merging `src/execution` (SQLite kernel), `src/superagent` (ledger), `src/apx` or `src/swarm`
  into one runtime. That is a multi-quarter program and the architecture map deliberately
  keeps those boundaries.
- Rewriting the browser and server chat loops into one loop with two transports.
- Model-weight changes, new providers, new UI surfaces.
- Making claims about model-quality improvement. Evaluation is harness-level only (the
  operator has no provider keys), and every result will be labelled as such.

**Anti-goals** (would count as failure even if the code runs)

- Verification passing because a check was weakened, skipped or made optional.
- A second plan store, a second gate, or a new parallel execution path.
- Adding abstraction without a measurement that justifies it.
- The visible plan becoming a decorative projection of a hidden real plan (today's inverse).

## 4. Approaches considered

**A. Unify on the task runtime (chosen).** Keep `AgentTaskRuntime` as the single owner;
teach it to adopt model plans through a validated revision operation. The deterministic
plan becomes a bootstrap used until the model plans.

- Pro: reuses the existing gate, store, progress events and both executors' wiring; smallest
  diff per unit of correctness gained; resume and durability improve as a side effect.
- Con: the runtime grows from ~520 to ~700 lines and must model revisions carefully.

**B. Make the store plan authoritative and delete the task runtime.** Render `PlanStep[]`
in the UI and verify against it directly.

- Pro: fewest concepts; the panel already consumes `PlanStep`.
- Con: `PlanStep` has no evidence, capability, timing or checkpoint fields. Verification
  would have to re-derive them, and the durable server store's task payload would need a
  migration. Higher risk for a worse gate.

**C. Introduce a new unified `ExecutionPlan` type and migrate both systems onto it.**

- Pro: cleanest long-term vocabulary.
- Con: a third representation during migration, touching every consumer (store, session
  projections, both executors, swarm, apx). Violates "maximum capability per unit of
  complexity" for a rename-shaped gain.

A was chosen because it changes the smallest number of owners while removing the split, and
because it makes the existing gate — already correct about evidence — the thing users see.

## 5. Design

### 5.1 One plan, with revisions

`AgentTaskState` gains:

```ts
planRevision: number;              // 0 = bootstrap plan, +1 per accepted model plan
planSource: 'bootstrap' | 'model';
retiredSteps: RetiredStep[];       // bounded; {title, requires, status, reason, at}
```

`AgentTaskStep` gains optional `acceptance?: string` (what evidence closes it) and keeps
`requires`. `PlanStep` (the UI type) is unchanged; `planStepsFromTask()` stays the single
projection.

A new operation on the runtime:

```ts
adoptPlan(steps: PlanStep[], opts: { source: 'model'; notes: string[] }): Promise<AdoptResult>
```

Rules, enforced in one place:

1. **Validate first.** Steps go through the existing `parsePlanSteps()` (max 12, single
   active, derived ids). An invalid plan returns `{ ok: false }` and the run keeps its
   current plan; the caller reports the reason to the model as a tool error.
2. **Stable identity.** A step whose id already exists keeps its status, timings and result.
   A step whose id is new starts `pending`. Ids come from `parsePlanSteps`' title-derived
   ids, so a re-word keeps the row; a genuinely new step is new.
3. **No laundering.** Any step that disappears from the plan while `completed` is appended
   to `retiredSteps` with its evidence. Any step that disappears while `pending`/`running`/
   `failed` and carried `requires` or `acceptance` is appended as `retired-unmet` and the
   gate treats it as an issue. A model cannot escape a requirement by rewriting the plan.
4. **The gate owns the last step.** The runtime appends its own
   `Verify against the request` step when `agentMode` is on, regardless of the model's plan.
   The model cannot mark it done; only `verify()` closes it, as today.
5. **Revision is recorded.** `planRevision` increments, one `plan_updated` event is emitted
   with `{ source, revision, steps }`, and the server appends a `run_progress` record. No
   second event type is introduced.

`update_plan` continues to be validated by the executor (unchanged). The executors call
`adoptPlan` instead of setting `modelPlanSeen`, and `emitDurablePlan()` becomes a projection
of the current state rather than a competing source.

### 5.2 One gate

`verify(finalText)` reads the *current* plan plus `retiredSteps`:

- required step = `requires?.length > 0` **or** `acceptance` set **or** the runtime's own
  verify step;
- `retired-unmet` entries are issues;
- failed/pending/running required steps are issues (unchanged);
- empty deliverable is an issue (unchanged);
- any failed tool call remains a *warning* when the last call succeeded (unchanged).

**Model steps carry no `requires`, so adoption must not make the gate looser.** Without an
extra rule, a five-step model plan would be non-required and only the runtime's verify step
would be checked — strictly weaker than today's bootstrap plan. The rule that prevents this:
for any step with `planSource === 'model'`,

- a step the model marks `done` requires **evidence**: at least one successful tool call
  recorded while that step was `running`, or a non-empty `result`. A `done` step with no
  evidence is a verification issue (`claimed done with no evidence`), so a plan cannot talk
  itself into completion;
- a step left `pending` or `active` at the end is an issue;
- a step marked `blocked` is an issue (the run is not complete while it says it is blocked);
- `skipped` is allowed only with a `reason`, and is reported as a warning, not silently
  dropped.

Together with `retired-unmet`, every direction in which a model plan can move is at least as
strict as the bootstrap plan. The existing gate tests must pass unchanged, and a new test
asserts the evidence rule directly; that pair is the guard against weakening it.

The gate does not become stricter about things the plan never claimed, and it does not
become looser anywhere.

### 5.3 One resume path

`AgentRunRequest.onCheckpoint` is persisted per run:

```ts
interface RunCheckpoint {
  runId: string;
  turn: number;
  invocations: PriorToolInvocation[];   // bounded, signature-keyed
  planRevision: number;
  updatedAt: number;
}
```

- Server: `durableStore.putRunCheckpoint(checkpoint)` beside `putAgentTaskState`, holding
  **only the latest checkpoint per run**. This matters because `durable-store.ts` still
  serialises the whole snapshot on each debounced save (RUN-8, out of scope): one bounded
  entry per run keeps the added write small, and the existing debounce coalesces turns.
- Browser: a `localStorage`-backed `TaskStateStore` replaces `InMemoryTaskStateStore`, with
  the same bounded shape (key `ap:task:<taskId>`, at most 20 tasks). If storage fails the run
  degrades to today's behaviour through `src/lib/degradation.ts`.
- Resume rebuilds the message list from the **session log** (`src/session/projections.ts`),
  which already contains the assistant turns, tool calls and tool results. The model
  therefore sees what it already did instead of re-planning from the first prompt. The
  checkpoint supplies `priorInvocations` for side-effect dedupe; it stores no model text.
- The iteration budget is seeded from `checkpoint.turn` via a new optional
  `initialTurn` on `AgentRunRequest` (default 0), used only for the progress/budget math at
  `runner.ts:1659`. No other loop behaviour changes.
- A resumed run whose plan revision differs from the checkpoint's is not silently continued:
  the plan is re-read and, if a required step was retired in between, the run fails with an
  explicit reason.

Honest limits, to be recorded in `docs/agent-runtime.md`:

- **Model turns before the checkpoint are not skipped.** The loop is not a resumable state
  machine and this design does not make it one. What resume guarantees is: no re-execution of
  completed effects (`mayReuseOnResume`, unchanged), and no re-planning from zero because the
  model receives its own prior transcript. The measured quantity is turn count on resume, not
  a claim of zero replay.
- A call that was *in flight* when the process died may still run again. Dedupe covers
  completed calls only, as today.

### 5.4 Stuck detection

The runtime records `lastProgressAt` on every step transition and checkpoint. A run whose
`status === 'running'` and whose `lastProgressAt` is older than the configured ceiling
(default 10 minutes, `AP_RUN_STUCK_MS`) emits one `run_progress` event with
`status: 'stalled'` and sets `needs_attention` instead of pretending to work. This is a
reporting change only; the kernel's cancellation semantics are unchanged.

### 5.5 Tool and context intelligence (milestone B, after A and C)

Deferred detail, but the shape is fixed now so A and C do not preclude it:

- **Progressive disclosure.** `selectTools` gains a `profile: 'full' | 'core'` mode; core is
  the 8 tools that cover 95% of baseline calls plus the existing `find_tools` discovery
  (`capability-resolver.ts` already does ranking). Selected by measurement against the
  existing eval budget, not by taste.
- **Schema diet.** The agent fixed-prompt budget is 6,000 tokens (measured ~2,158 for
  chat-search). Any reduction must show the same 20/20 baseline before the budget is lowered.
- **Selection eval.** New scripted cases where the first call is the wrong tool; measure
  turns-to-recovery. This is a runtime measurement, not a model-quality claim.

## 6. Milestones and order

Chosen by the operator: all three, sequenced.

| # | Milestone | Exit condition |
| --- | --- | --- |
| 0 | Lockfile repair | `npm ci` succeeds from a clean clone; `docs/plans/baseline.md` corrected |
| A | One plan, one gate | New tests: adoption/revision/no-laundering/gate agreement; 20-task baseline unchanged; `agent-runtime`, `agent-plan`, `agent-super` suites green |
| C | Durable checkpoints, resume, stuck detection | New test: crash after turn N resumes with prior transcript and **zero duplicate side effects**, and completes in fewer turns than a cold restart; checkpoint persists on both surfaces; stuck event fires |
| B | Tool/context intelligence | Measured reduction in fixed-prompt tokens with baseline unchanged, and a selection-recovery case that improves |

## 7. Verification strategy (harness-level only)

- Extend `src/bench/agent-baseline` with a `spine` group: plan/gate agreement, revision
  behaviour, retired-step handling, resume turn count. Deterministic, scripted model.
- New `npm run bench:spine` printing before/after numbers; the benchmark exits non-zero on
  any plan/gate disagreement.
- Existing suites that must not change: `agent-runtime`, `agent-plan`, `agent-gym`,
  `agent-super`, `agent-recovery-loop`, `agent-resume`, `agent-baseline`, `explicit-state-machines`.
- No live provider calls. Every reported number is labelled `harness-level`.

## 8. Risks

| Risk | Mitigation |
| --- | --- |
| Gate accidentally loosened | Existing gate tests unchanged and must pass; anti-goal stated; retired-unmet makes it stricter, never looser |
| Adoption breaks the plan panel mid-run | Stable ids from `parsePlanSteps`; one `plan_updated` event; panel tests (`agent-plan-panel`) must pass |
| Resume replays side effects | Reuses existing `mayReuseOnResume`; in-flight calls remain explicitly non-deduped and documented |
| Browser persistence failure breaks a run | Fail-soft store with degradation notice, same as other storage paths |
| Scope creep into `src/execution` | Non-goal; the kernel is not modified |

## 9. Builder check — questions asked and settled

The builder pass was run by the author (no general-purpose subagent exists in this
environment), so it is weaker than a fresh reviewer. Questions it raised, and the calls made:

| Question | Call |
| --- | --- |
| How do old persisted `AgentTaskState` rows without the new fields load? | Normalise in `resume()` exactly as `completedCalls ??= []` already does; no migration, no schema version. `planSource` defaults to `'bootstrap'`, `retiredSteps` to `[]`. |
| Does adoption need `requires` to keep the gate at least as strict? | **Yes — this was a real hole.** Settlement is the evidence rule in §5.2. It is the single most important rule in this design. |
| Will adding fields to `plan_updated` break projections? | `src/server/types.ts:199` types it as `{ runId, steps }` and `use-stream.ts` reads `steps` only. New fields are additive and optional; no consumer breaks. |
| Does checkpointing per turn cost a full snapshot write every turn? | Yes, because of RUN-8. Mitigated by one bounded checkpoint per run plus the existing debounce; RUN-8 stays open and is not made worse. |
| Is `initialTurn` needed, or can the budget be reduced instead? | `initialTurn` is needed for honest progress math (`runner.ts:1659`); reducing the budget would silently shorten a resumed run. |
| Should `AdoptResult.notes` reach the model verbatim? | Summarised to one line, matching how `parsePlanSteps` notes are already reported to the model; verbatim notes invite the model to argue with them. |
| Where does adoption run? | Both executors, in the existing `plan_updated` branch, immediately before the event is forwarded. Adoption is idempotent for identical steps, so event ordering cannot double-apply. |
| Bounded sizes | `retiredSteps`: 20. Checkpoint invocations: 50. Browser tasks: 20. |
| Stuck ceiling configurable per run? | Env var only (`AP_RUN_STUCK_MS`, default 10 min). A per-run knob is untested surface with no caller. |
| Milestone B core-tool set | Decided by measurement at that milestone; not fixed here, and A/C do not constrain it. |

No question remained that only the operator could answer and that would change what gets
built: the approach, the ordering and the evaluation mode were already chosen.

## 10. Rulings made while implementing (deviations from this document)

These are changes to the document, made for the reasons given. They are listed rather than
silently absorbed, because each narrows or corrects a claim above.

1. **Per-step `origin`, not only a plan-level `planSource`.** Adoption replaces the step
   list, but individual steps come from different authors (bootstrap, model, the runtime's
   verify step). The gate needs that per step, so `AgentTaskStep.origin` was added and the
   evidence rule keys off `origin === 'model'`.

2. **Step identity is the model's supplied id, not a re-worded title.** §5.1 said a re-word
   keeps the row. `parsePlanSteps` derives ids from titles when none is supplied, so a
   re-word without an id *is* a new step. Corrected behaviour: identity follows the supplied
   id; a re-word without one retires its predecessor. Measured in the spine benchmark.

3. **The bootstrap plan is exempt from the retirement penalty on first adoption.** §5.1
   said any removed unfinished required step fails the run. Applied literally, every Agent
   Mode run would fail the moment the model published its first plan, because the
   regex-derived bootstrap step would always be "removed while unfinished". Ruling: the
   penalty applies to *model* steps that are running, failed, or claimed done without
   evidence. This is the real laundering vector — removing a claim after the fact — while
   dropping a pending step is legitimate replanning the user watches happen.

4. **A failed verification marks the runtime step `failed`, not `skipped`.** The original
   code used `skipped`, and `planStepsFromTask` filters skipped rows, so a failed run's panel
   omitted the row explaining the failure. Found by the spine benchmark's plan-id assertion.

5. **The panel receives the adopted projection, not the raw model steps.** Emitting the raw
   steps would leave the runtime's verify row out of the only surface the user sees, which is
   the same split this design removes, just smaller.

6. **Stuck detection reports; it does not add a status.** §5.4 proposed a `needs_attention`
   task status. Adding a state to a machine both executors and the plan projection read is a
   wider change than the reporting value justifies, so the runtime sets a one-shot
   `stalledAt` and emits one `task_progress` with `status: 'stalled'`. Nothing is cancelled.

7. **Browser task-state persistence is deferred.** §5.3 promised a `localStorage`
   `TaskStateStore`. The browser runner creates a fresh task id per turn, so there is nothing
   to resume *from*; persisting without a stable id would be storage that is never read. It is
   recorded as a limitation instead of implemented as decoration.

8. **Milestone B's progressive disclosure was measured, deferred, then
implemented (2026-12-01).** The first pass measured 27 tools at **6,090 tokens**
of schema against a 9-tool core at **2,114**, and deferred because there was no
model-facing way to recover a hidden tool. The implementation adds exactly that:
`src/tools/disclosure.ts` defines the profile, the `find_tools` discovery tool
and a deterministic ranking over the already-authorized set, and `runAgent`
enforces it (wire schemas filtered by the revealed set; a withheld call refused
with the discovery instruction). Measured now by `npm run bench:agent`, with 29
Agent tools: **7,982 → 2,556** schema tokens (5,426 saved), **20/20 finished and
20/20 consistent plans in both profiles**, 0 unactionable errors, 13 discovery
turns across the suite (median 9 → 10). The bench fails if any of those parity
conditions or the token drop stops holding.

   What this measurement still cannot say is how reliably a *real* model asks
for a withheld tool. The scripted model performs the discovery a competent model
would; that is a runtime guarantee, not a model-quality claim. The profile is
therefore **opt-in and off by default on both surfaces**
(`AP_CHAT_TOOL_PROFILE=disclosed` on the server, `toolProfile: 'disclosed'` on a
browser request), and the limitation is stated in `docs/agent-runtime.md`. The
benchmark drives both profiles explicitly, so the gate stays meaningful while
the default stays measured-safe.

9. **Milestone C's exit condition is narrower than "runs turn N+1 only".** The measured claim
   is: no duplicate side effects, merged prior observations, and honest budget/progress after
   a resume (`src/test/agent-spine.test.ts`). Model turns spent before the crash are still
   replayed, and that is stated in `docs/agent-runtime.md` rather than glossed over.
