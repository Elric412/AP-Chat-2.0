# Task Control Plane

How Agent Mode decides what work exists, what may run, what counts as evidence,
and when the run may report success.

## Why this exists

The agent's checklist used to be the model's own word: a flat list of steps the
model published with `update_plan`, where the same model decided when a step was
done. The runtime verified some of it (`AgentTaskRuntime.verify`), but three
gaps remained:

1. **No dependencies.** Plan order was cosmetic: nothing stopped a step from
   being started, or reported done, before the work it depended on existed.
2. **No plan contract.** A proposal was never validated as a graph, so a plan
   with an unknown dependency or a cycle could only be discovered mid-run.
3. **No shared scheduling decision.** Every surface decided "what next" for
   itself, and a weak model had no help choosing it.

`src/agent/task-control/` is the deterministic engine that owns those decisions.
It is provider-neutral and does no I/O.

## Components

| Module | Responsibility |
| --- | --- |
| `complexity.ts` | Classifies a request as direct / sequential / graph / parallel from deterministic signals. Decides whether a structured plan is worth its overhead. |
| `compiler.ts` | Validates and normalises proposed `TaskContract`s: ids, unknown and self dependencies, cycles, success criteria, capabilities, bounded budgets. Produces a deterministic topological order. |
| `scheduler.ts` | Pure function over the compiled plan and current stages: what may start now, what is waiting on a dependency, what can never start because a dependency failed, and how many concurrency slots remain. |
| `controller.ts` | The authoritative owner of task state: validates every lifecycle transition, attributes evidence to the task that was running, judges completion, records plan revisions, bounds recovery, and runs the objective-level gate. |

## Integration with Agent Mode

`AgentTaskRuntime` remains the durable run record; the control plane supplies
the contract and the decisions:

- `PlanStep` gained an optional `dependsOn`. Parsing keeps it when it references
  a step in the submitted plan and drops it (with a note) otherwise, so an
  older or truncated plan still applies.
- `update_plan` documents `dependsOn`; the runtime carries it onto
  `AgentTaskStep`.
- `AgentTaskRuntime.start()` / `beginStep()` refuse to start a step whose
  dependency has not completed.
- The completion contract has a `model-dependency-unmet` rule: a step reported
  done while its dependency was still open fails verification. The comparison is
  by recorded timestamps, so a dependency the gate reconciles at run end is
  still identified as having finished *after* the dependent step.

The control plane does **not** replace the Agent Runner, the provider
abstraction, the Swarm graph, or the Execution Kernel. Swarm keeps its own
`TaskGraph`, verification and adaptive replanner for multi-agent work.

## Root causes found in the existing implementation

- Plan order was the only ordering signal; a dependent step could be started or
  claimed done first. Fixed by dependency contracts, readiness enforcement, and
  a gate rule.
- A plan could be adopted without graph validation; unknown dependencies and
  cycles were unrepresentable rather than rejected. Fixed in the compiler.
- Evidence was attributed to "the step that was running", which is correct only
  because a single step may run at a time. The controller keeps that rule but
  makes it explicit, and refuses bookkeeping tools (`update_plan`) as evidence.
- A rejected completion claim used to end the attempt; the controller now
  leaves the task running so the missing evidence can be produced.

## Invariants

- The model may propose a plan, a completion or a failure. Only the controller
  accepts a transition.
- A task never succeeds without a non-empty deliverable and, when its success
  criteria name produced work, at least one attributed tool call.
- A dependency that did not succeed blocks its dependents and nothing else.
- A plan revision preserves state for stable ids, never silently reopens
  completed work, records unfinished tasks it removes, and is bounded.
- Recovery is bounded by attempt and retry budgets; a repeated strategy is
  treated as a cycle, not retried forever.
- Verification is deterministic and offline unless a caller adds a semantic
  evaluator on top.

## Wiring into a live run

Three surfaces share the same compiler, so a plan the engine will execute is
validated the same way everywhere:

- **`update_plan`** (browser `src/engine/tool-executor.ts` and server
  `src/server/tools/server-tool-executor.ts`) runs `guardPlan()` before storing
  or accepting the plan. A cycle or unknown dependency is returned to the model
  as a rejection, not stored as a plan the runtime cannot execute.
- **`AgentTaskRuntime.adoptPlan()`** runs the same guard before adopting, so a
  direct caller cannot bypass it. A rejected revision leaves the previous plan
  and its revision untouched.
- **`TaskControlPlane`** (`runtime-bridge.ts`) projects the durable task into the
  engine at run end. Both the browser and server executors merge its
  `verify()` findings into the runtime's verification instead of keeping a
  second plan. The runtime remains the record; the engine is a second opinion
  over the same evidence.

The bridge also exposes `next()` (the dependency-aware next task and why) and
`dependencyReport()` (the rows the panel uses). It is pure reads over the
runtime snapshot, so there is no state to drift.

## Persistence

`persistence.ts` defines one serialisable snapshot (`plan`, controller snapshot,
task id, conversation id) and a `TaskControlStore` interface.

- Browser: IndexedDB stores `agent_task_states` (the runtime's own resume
  record) and `task_control_snapshots` (the engine projection), added in schema
  v9. `src/db/agent-task-store.ts` implements both interfaces.
- Server: the existing durable store already persists `AgentTaskState`; the
  control-plane snapshot is produced by the same `snapshotTaskControl()` shape.
- The local runner now uses the browser store and resumes by the assistant
  turn id, so a reload resumes that turn's plan instead of adopting a stale one.

## UI

`AgentPlanPanel` renders each task's declared dependencies with their current
state (`After Inspect the input (done)`) and reports evidence backing a completed
step to screen readers. The projection is built in `planFromSteps` /
`planStepsFromTask` / `planFromSwarmGraph`, so Agent and Swarm share one view.

## Swarm reuse

`swarm-bridge.ts` adapts a Swarm `TaskGraph` into the engine's contracts. The
Swarm decomposer's graph is compiled by the same validator before any specialist
runs; a graph the engine cannot execute falls back to the deterministic roster.
`verifySwarmGraph()` applies the objective gate to a terminal graph. Swarm keeps
its own scheduler and persistence — the adapter adds validation, not a second
graph.

## Measuring

```
npm run bench:task-control
```

The benchmark runs the same scripted scenarios through the legacy
model-owned-plan behaviour and through the control plane, and reports correctness,
false successes, invalid plans and dependency violations. It is deterministic and
makes no provider calls. Current result: legacy 43% correct with 4 false
successes and 1 dependency violation; control 100% correct with 0 and 0.

### Real-model evaluation

```
npm run eval:task-control -- --provider openai --model gpt-4o-mini
npm run eval:task-control -- --provider anthropic --model claude-3-5-haiku-latest
```

This path runs a real provider against three objective cases and compares the
two arms. Without `--provider`/`--model`, or without the provider's key, it
prints that nothing ran and exits 0. Those are skipped runs, not results: no
numbers are reported and none should be quoted. The deterministic suite above is
the before/after measurement that is committed and reproducible without
credentials.
