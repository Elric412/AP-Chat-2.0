# Implementation plan — agent execution spine

Implements: `docs/superpowers/specs/2026-11-30-agent-execution-spine-design.md`
Mode: inline execution (no implementer subagents available)
Evaluation: harness-level only (no provider keys). Every reported number is labelled as such.

## Global constraints

- Do not weaken `AgentTaskRuntime.verify()` or any existing gate assertion. Existing gate
  tests must pass **unchanged**; a failure there is a design error, not a test to update.
- No new orchestration layer. `src/execution` (SQLite kernel), `src/superagent` and `src/apx`
  are not modified.
- No new dependencies.
- Every task ends with `npm run typecheck` and its named suite green.
- Commit per task, message describing *why*.

## Milestone 0 — make the loop runnable

### T0.1 Lockfile repair

Files: `package-lock.json`, `docs/plans/baseline.md`

1. `npm install --package-lock-only` so the lockfile matches `package.json`
   (`@google/genai@^3.6.1`, `d3`, `jszip`, `motion`, `node-unrar-js`, `@types/*`).
2. From a clean clone: `npm ci` must exit 0.
3. Correct `docs/plans/baseline.md`: the "npm ci passes" row is stale at HEAD; record the
   exact divergence that broke it.

Verify: `rm -rf node_modules && npm ci` → exit 0; `npm run typecheck` → 0 errors.

## Milestone A — one plan, one gate

### A1 Plan revision types and legacy normalisation

Files: `src/agent/task-runtime.ts`, `src/test/agent-plan.test.ts`

- Add `planRevision: number`, `planSource: 'bootstrap' | 'model'`,
  `retiredSteps: RetiredStep[]` to `AgentTaskState`; `acceptance?: string` to
  `AgentTaskStep`. `RetiredStep = { id, title, requires?, acceptance?, status, reason, at }`.
- `create()` sets `planRevision: 0`, `planSource: 'bootstrap'`, `retiredSteps: []`.
- `resume()` normalises like the existing `completedCalls ??= []` lines — no schema version.

Tests (write first, watch fail): a legacy state object without the new fields resumes with
defaults; a `retiredSteps` array over 20 entries is trimmed oldest-first.

Verify: `npx vitest run src/test/agent-plan.test.ts`.

### A2 `adoptPlan()`

Files: `src/agent/task-runtime.ts`, `src/test/agent-plan.test.ts`

Behaviour, in this order:
1. Validate through `parsePlanSteps(steps, { singleActive: true })`; on `!ok` return
   `{ ok: false, error }` and leave state untouched.
2. Merge by id: existing id keeps `status`, `startedAt`, `finishedAt`, `result`;
   new id starts `pending`.
3. Steps removed while `completed` → `retiredSteps` with `reason: 'removed-completed'`.
   Removed while `pending`/`running`/`failed` and carrying `requires` or `acceptance`
   → `reason: 'retired-unmet'` (the gate treats this as an issue).
4. Append the runtime's `Verify against the request` step if `agentMode` and absent.
5. `planRevision += 1`, `planSource = 'model'`, persist, emit one `task_progress` for the
   plan change (no new event type).

Tests: valid adoption replaces the plan and bumps the revision; invalid adoption leaves the
previous plan and revision intact; a re-worded title keeps the same row and its completion; a
removed required step becomes `retired-unmet`; adopting the same plan twice is a no-op on
step identity (idempotent).

Verify: same file.

### A3 Gate evidence rule

Files: `src/agent/task-runtime.ts`, `src/test/agent-plan.test.ts`

Add step evidence tracking: `beginStep`/`setStep` record `evidenceCount` (successful tool
calls recorded while that step was `running`, incremented by `recordToolInvocations`), and
`completeStep(id, result)` records a non-empty `result`.

`verify()` adds, for `planSource === 'model'`:
- `done` with `evidenceCount === 0` and empty `result` → issue `claimed done with no evidence`;
- `pending`/`running` → issue; `blocked` → issue;
- `skipped` → warning;
- plus the existing `retired-unmet` issues.

Tests: each of the five cases, plus "the existing gate assertions still pass" (no edits to
`agent-runtime.test.ts`).

Verify: `npx vitest run src/test/agent-plan.test.ts src/test/agent-runtime.test.ts`.

### A4 Executor wiring (both surfaces)

Files: `src/hooks/local-chat-runner.ts`, `src/server/executors/chat-executor.ts`

- Replace the `modelPlanSeen` boolean with `adoptPlan()` on the `plan_updated` branch, before
  forwarding the event. Keep one `plan_updated` per accepted plan.
- `emitDurablePlan()` projects current state only; delete the "stop emitting once the model
  planned" workaround and its comments.
- On adoption failure, forward the error to the model as the tool result (the executor already
  has the call id) and do not emit a plan event.

Tests: browser path adopts and the panel receives exactly one event with the model's steps;
an invalid plan produces a tool error and leaves the panel's previous plan.

Verify: `npx vitest run src/test/agent-plan-panel.test.tsx src/test/chat-executor-plan.test.ts`.

### A5 Spine benchmark

Files: `src/bench/agent-baseline/spine.ts`, `scripts/agent-spine-benchmark.ts`, `package.json`

Group of deterministic cases over the real runtime:
- plan/gate agreement: for each accepted model plan, every `done` step has evidence;
- revision: replan mid-run changes the revision and preserves completed rows;
- no-laundering: removing a required unfinished step fails the run;
- final numbers printed and compared with `--compare`; non-zero exit on disagreement.

Verify: `npm run bench:spine` → exit 0; then the full baseline:
`npm run bench:agent` → 20/20 finished, 20/20 consistent, 0 unactionable.

### A6 Docs

`docs/agent-runtime.md`: replace the Agent Mode section with the one-plan description, the
evidence rule, and the honest limits. `docs/architecture-ownership.md`: the plan concern now
has one owner.

## Milestone C — durable checkpoints, resume, stuck detection

### C1 Checkpoint storage

Files: `src/agent/task-runtime.ts` (type), `src/server/storage/durable-store.ts`,
`src/hooks/local-chat-runner.ts` (browser store)

- `RunCheckpoint` as specified; server keeps exactly one per run id; browser store
  `ap:task:<taskId>`, max 20 tasks, `localStorage`, fail-soft via `src/lib/degradation.ts`.

Tests: round-trip; only the latest checkpoint survives; corrupt JSON degrades instead of
throwing.

### C2 Runner `initialTurn` + checkpoint emission

Files: `src/agent/runner.ts`, `src/agent/types.ts`

- Optional `initialTurn?: number` (default 0), used only at the progress/budget computation;
  `iter` still starts at 0.
- Both executors pass `onCheckpoint` writing `{ turn, invocations, planRevision }`.

Test: a run with `initialTurn: 5` reports progress from 5 and does not shorten its budget.

### C3 Resume without duplicate effects

Files: `src/server/executors/chat-executor.ts`, `src/hooks/local-chat-runner.ts`,
`src/test/agent-resume.test.ts`

- Rebuild the message list from the session log projection on resume; seed `priorInvocations`
  from the checkpoint; seed `initialTurn`.
- Measure turns-to-completion: resumed vs cold, same scripted task.

Test: crash after turn 3 → resume → zero duplicate side effects (existing assertion) and
fewer turns than a cold restart. This is the measured claim; it does **not** assert that no
model turn is replayed.

### C4 Stuck detection

`lastProgressAt` on the task state, updated on every transition and checkpoint.
`AP_RUN_STUCK_MS` (default 600 000). A running task older than the ceiling emits one
`task_progress` with `status: 'stalled'` and moves to `needs_attention`; no cancellation.

Test: fake clock past the ceiling → exactly one stalled event, status changes once.

### C5 Docs + bench

Extend `bench:spine` with the resume measurement and the stuck case. Update
`docs/agent-runtime.md` known-limitations list.

## Milestone B — tool and context intelligence (measurement-first)

### B1 Measure before changing

Add a `bench:tools` mode that prints, for `profile: 'full'` vs a candidate `'core'` set:
fixed-prompt tokens, tool count, and the 20-task baseline result. No policy change yet.

### B2 Progressive disclosure

`selectTools({ profile })`; `'core'` = the tools covering the baseline calls plus the existing
discovery/ranking path in `capability-resolver.ts`. A tool outside the core set remains
reachable through discovery, so a missing tool is a discovery cost, not a dead end.

Gate: 20/20 baseline and 0 unactionable errors must hold, and tokens must drop. If tokens do
not drop, revert — do not keep the mode.

### B3 Schema diet

Only if B2 holds: shorten descriptions/schemas that no baseline call needs, then lower
`EVAL_BUDGETS.agent.fixedPromptTokens` to the measured value + 10%.

### B4 Tool-error guidance (not "selection quality")

Scripted case: unknown tool name → the error names the closest available tools from the
resolver and one next action. This is a runtime guarantee. It is **not** a claim that a model
selects better tools, which cannot be measured here.

### B5 Compaction that preserves execution facts

`src/agent/context-manager.ts`: the compaction summary always retains completed steps, changed
files, failed calls with categories, and whether verification is still pending. Test: after
compaction, those facts are present in the summary text and the plan is unchanged.

## Final verification

1. `npm run typecheck` → 0 errors.
2. `npm run lint` → 0 problems.
3. `npm run bench:agent` → 20/20, 20/20, 0 unactionable.
4. `npm run bench:spine` → exit 0.
5. `npm run eval` → green.
6. Targeted suites: `agent-runtime`, `agent-plan`, `agent-gym`, `agent-super`,
   `agent-recovery-loop`, `agent-resume`, `agent-baseline`, `agent-plan-panel`,
   `chat-executor-plan`, `explicit-state-machines`, `context-manager`, `compaction`.
7. `npm test` (full suite) — record the exact pass/fail counts and duration.

## Reporting

The final report separates **implemented and tested**, **implemented but only
partially verified**, and **not implemented**, and states plainly that no live-provider
evaluation was run, so nothing is claimed about model-quality improvement.
