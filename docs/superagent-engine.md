# Super Agent Engine

This is the engine-level upgrade, not the ledger-first commitment app in
`docs/superagent.md`. It changes the path that normal chat and the swarm
already use: `src/agent/runner.ts`.

## What was limiting the old agent

The shared loop already had native tool calling, schema validation, approval
gates, retries, resume dedupe and a verification gate. The remaining limits
were architectural:

1. **A fixed tool catalog.** The model could only choose from registered tools.
2. **A static plan.** Agent Mode planned once, then could not revise it.
3. **No experience.** A failed tool pattern from one run had no effect on the
   next run.
4. **Sequential dispatch.** Independent read-only calls paid their latencies
   one after another.
5. **No measured adoption.** There was no mechanism to learn a strategy and
   prove it was better before using it.

## The new mechanisms

### 1. Durable experience and a learned policy

`src/agent/learning/` records a compact experience after each run:

- task signature (normalized, not the raw prompt)
- ordered tool sequence
- per-tool status, failure category, duration and attempts
- verification result, iterations and dispatch count
- a failure signature such as `run_shell:timeout`

The policy layer turns those records into evidence-backed priors:

- prefer tools above a measured success threshold;
- avoid tools below a measured failure threshold;
- learn frequent successful transitions;
- report verification rates.

The raw experience is persisted on the server at
`data/agent-experience.json`, scoped to `user:<id>`. The browser path uses
`localStorage` and a `local` scope. Neither store writes API keys, tool
arguments or model text; the summary is bounded to 240 characters.

### 2. Validation before adoption

A policy is not injected just because it has enough samples. The learning
engine reserves the newest slice of experience and runs `benchmarkPolicy`.
Injection only happens when the preferred tools maintain a measurable lift on
that held-out slice. The result is exposed on the run as
`result.learning.advice.validation`, including baseline rate, candidate rate,
lift and sample count.

The policy is derived data. It never edits source, permissions or tool
definitions, and clearing the experience store returns the agent to baseline.
That makes adoption reversible without a migration.

### 3. Plan context and recovery replanning

Agent Mode passes its durable task plan into `runAgent` as `taskPlan`. The plan
is appended to the system context, so the model sees the same contract after
compaction.

When at least two tool calls fail in one turn, the loop emits one bounded
`[replan]` instruction: inspect the failure categories, change the tool or
reduce the scope, or report the blocker. This is not an automatic retry of a
side effect; it is a request for a different strategy.

### 4. Composite tools created by the agent

`create_tool` is a server-side tool that lets the model turn a repeated,
reliable sequence into a reusable recipe:

```json
{
  "name": "read_note_upper",
  "description": "Read a note and uppercase it.",
  "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] },
  "steps": [
    { "tool": "read_note", "arguments": { "path": "{{input.path}}" } },
    { "tool": "upper", "arguments": { "text": "{{steps.0.output}}" } }
  ],
  "output": "RESULT={{steps.1.output}}"
}
```

Recipes are validated before they are stored and compiled before they are
offered:

- 1–8 steps;
- only directly available base tools;
- no approval-gated tools;
- no nested recipes and no `create_tool`;
- the same `create_tool` name cannot be created twice for one user.

Recipes are persisted at `data/agent-recipes.json`, scoped by user, and loaded
on the next Agent Mode run. The composite tool itself is not approval-gated
because every wrapped step has already passed that boundary.

### 5. Safe parallel dispatch

The runner prepares every call sequentially, so loop guards, resume dedupe and
the global tool budget still follow the model's order. Execution then fans out
only when **every** call in the batch is explicitly `parallelSafe` and none
requires approval. Results and transcript observations are consumed in call
order, so the model and the trajectory stay deterministic.

## Verification

The new behavior is covered by `src/test/agent-super.test.ts`:

- policy promotion and the held-out veto;
- learned context injection and experience recording;
- parallel-safe overlap with deterministic result order;
- side-effecting calls staying sequential;
- task plan injection;
- recipe validation, compilation, execution and rejection of unsafe recipes;
- `create_tool` being server-only.

Existing runner, gym and task-runtime behavior remains covered by
`src/test/agent-runtime.test.ts` and `src/test/agent-gym.test.ts`.

## Honest limits

- The policy learns **tool-level** strategy, not model weights. It improves
  selection and avoidance; it cannot rewrite its own reasoning.
- Experience is per user. There is no cross-user learning, which is deliberate
  for privacy.
- Recipe creation is server-only today. The browser agent gets the learning
  loop but not `create_tool`.
- `benchmarkPolicy` measures tool outcomes, not full task quality. Task quality
  remains guarded by the existing verification gate and the gym trajectory.
- Plans are still deterministic in `AgentTaskRuntime`; the model receives the
  plan and can adapt its execution, but it cannot dynamically add durable task
  steps from the runner yet.
