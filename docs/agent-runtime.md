# Agent runtime

This document describes the tool/agent execution layer after the reliability work. It is
the reference for anyone changing tool contracts, approvals, skills, or Agent Mode.

## One tool registry

`src/tools/registry.ts` is the single authoritative definition of every tool:
name, description, JSON schema, side effects, gate, timeout, retry policy, and
approval requirement. Consumers:

| Consumer | Uses |
|---|---|
| `src/agent/runner.ts` | validation, approval, timeout, retry, observability |
| `src/engine/tool-executor.ts` | browser toolset selection |
| `src/server/tools/server-tool-executor.ts` | server toolset + dispatch |
| `src/swarm/orchestrator.ts` | sub-agent tool prompts (via `toolsForCapabilities`) |
| `src/agent/native.ts` callers | `providerToolSchemas()` for OpenAI/Anthropic/Google |

A tool is **available** only when its gate is open. `selectTools()` returns the
definitions *and* an availability report with the reason each excluded tool was
excluded, so the UI/runtime can explain "web search is off" instead of silently
omitting a tool.

### Gates

- `webSearchEnabled` — the web search switch.
- `sandboxEnabled` — code/file execution.

Browser chat preserves its existing default (search on unless explicitly
disabled; sandbox follows the user's stored preference). Server runs treat an
omitted gate as no consent, except that Agent Mode itself grants the workspace
capability unless the caller explicitly sets `sandboxEnabled: false`.

Workspace-dependent tools also hold a live readiness gate
(`selectTools({ workspace })`): tools are withheld with the real reason when
the filesystem is unusable, process execution is refused, dependency install
is unauthorized, or script tools are disabled. `workspace_info` and the
`<execution_environment>` brief report the same capability manifest the gate
used.

## Autonomous workspace provisioning

`src/server/workspace/workspace-orchestrator.ts` runs before contract
resolution and the first model call in the chat and swarm executors:

1. Classify the objective (`required`, `ambiguous`, `not_required`).
   Explanation tasks create no workspace; ambiguous tasks stay lazy until the
   first workspace tool call.
2. Reuse the conversation's bound workspace or the user's project workspace
   (`projectId`), otherwise create one through `WorkspaceService`.
3. Initialize the runtime, run the readiness probe (root exists, real
   write/read/remove, process execution and PTY availability, process manager,
   conversation binding, policy), and persist the lifecycle state
   (`provisioning → initializing → validating → ready | blocked | failed`).
4. Build the authoritative capability manifest (filesystem, terminal, process,
   dev, tooling, artifacts) and the model-facing environment brief with the real
   workspace id, runtime session id and state revision (`rev_…`, derived from the
   workspace tree, never a static `'0'` or the conversation id).
5. Emit lifecycle events for the workspace trace and pass the same revision into
   the execution contract and working set.

### Child-agent workspace forks

Swarm sub-agents do not write into the shared parent workspace directly. On
first file or code tool use, the run creates a temporary fork through
`WorkspaceService.forkForAgent`, binds it to a per-agent conversation alias
(the same sandbox and workspace tools apply), and records a baseline tree
snapshot. When the child finishes:

- **Success:** `mergeFork` applies its non-conflicting changes to the parent.
  If the parent also changed the same path differently, the parent file is not
  overwritten, the conflict is reported in the `workspace_merge` event, and
  the fork is kept for inspection.
- **Failure, cancellation or retry:** the fork is discarded.
- **Run end:** leftover forks from interrupted children are discarded.

Temporary forks carry `temporary: true`, `parentWorkspaceId` and `lastUsedAt`.
`pruneTemporaryWorkspaces` removes expired temporary workspaces (default TTL
6 hours, override with `AP_CHAT_WORKSPACE_FORK_TTL_MS`). Active forks and
forks with running processes are skipped. The orchestrator sweeps expired
forks at most every 30 minutes. Persistent workspaces are never pruned.

### Terminal surface

The workspace terminal is rendered with xterm.js (`XtermTerminalView`): real
ANSI colors, cursor movement, scrollback, copy/paste, find with match
highlighting and resize driven by `FitAddon`. Raw TTY mode sends native
terminal input directly through the PTY; Composer mode keeps the line editor
for predictable non-interactive commands.

Isolated execution stays the default and never falls back silently. A host
administrator can explicitly authorize controlled local-first execution and
package installation with `AP_CHAT_WORKSPACE_PROFILE=trusted-local`,
`AP_CHAT_WORKSPACE_ALLOW_INSTALL=1` and (optionally)
`AP_CHAT_WORKSPACE_ALLOW_GIT_COMMIT=1`. Without that authorization on a host
without bubblewrap, the workspace state is `blocked`, filesystem tools stay
usable, and execution is refused with the real reason.

## Progressive tool disclosure

`selectTools()` decides eligibility; `src/tools/disclosure.ts` decides exposure.
They are separate on purpose: a withheld tool stays **authorized and
executable**, and only its schema waits. Nothing becomes newly eligible by
discovery, so this can never widen a run's permissions.

- **Profiles.** `full` advertises every authorized tool. `disclosed` advertises
  the core set in `DISCLOSED_CORE_TOOL_NAMES` plus `find_tools`, and withholds
  the rest. The core set includes the workspace loop: file read/write/edit/list,
  `run_shell`, background shells, `pty_session`, `workspace_info`,
  `workspace_dev` and `workspace_tool`. Large catalogues (32+ authorized tools)
  disclose by default on both surfaces; `AP_CHAT_TOOL_PROFILE=full` or
  `disclosed` overrides that choice.
- **Discovery.** The model calls `find_tools { query }`; the runner scores the
  withheld set deterministically over name, description and capability, returns
  the registry's own contract cards, and reveals those names for the rest of the
  run. There is no model and no embedding in the ranking, so the same query
  returns the same cards.
- **Enforcement.** A call to a still-withheld tool is refused with
  `withheldToolMessage()` (it says the call did not run and names `find_tools`),
  which keeps the error recoverable instead of a dead end. The runner also
  filters wire schemas by the revealed set, so a schema is only ever sent after
  it is revealed.
- **Not withheld.** Tools a run adds itself (programmatic tool calling, recipe
  tools, sub-agent tools) stay advertised. They are not registry catalog tools.
- **Cost.** Measured by `npm run bench:agent`, which runs the 20 tasks through
  both profiles explicitly (it does not depend on the default): 7,982 schema
  tokens for the 29-tool Agent catalog vs 2,556 for the 10 offered (5,426 saved
  per Agent turn), with 20/20 tasks finished and 20/20 consistent plans in both
  profiles. The scripted model spends 13 extra discovery turns across the 20
  tasks (median 9 → 10 turns).

## Tool execution lifecycle

`runAgent()` and the server executor enforce, before dispatch:

1. **Validation/repair** — malformed JSON, wrappers, synonyms, coercions and
   missing required arguments are handled by `src/agent/validate.ts`. A rejected
   call is reported back to the model with its schema; it is never executed.
2. **Approval** — `requiresApproval` tools are only executed when a trusted host
   approves them. Browser-local runs without an approval channel refuse the
   call. Server runs emit `tool_approval_required`, wait for
   `POST /api/runs/:runId/approvals/:toolCallId`, and fail closed on denial,
   timeout (5 min), pause, or cancellation.
3. **Timeout** — per-tool from the registry; the timeout aborts the underlying
   worker/subprocess signal rather than abandoning a running promise.
4. **Bounded retry** — only when the registry marks a tool `retryable` **and**
   `idempotent`. Side-effecting calls are never replayed.
5. **Recording** — every dispatch produces a `ToolInvocationRecord` with tool
   name, ids, timings, status, error category, attempts and a redacted output
   summary. Raw arguments are deliberately not recorded.
6. **Loop control** — identical calls are refused after two dispatches, the
   iteration budget is finite, and a forced tools-off turn always produces a
   final answer. Fallback-protocol scaffolding is stripped from user-visible
   text.

## Agent Mode — one plan, one gate

`src/agent/task-runtime.ts` owns task state independently of the transcript.
A task has a goal, a plan, statuses, checkpoints, tool-call accounting and a
verification result. State is persisted through `TaskStateStore` (in-memory for
tests, `DurableStore.putAgentTaskState` on the server, keyed `task-<runId>`).

**The model's plan is the task's plan.** `update_plan` is validated by the
executor and then adopted through `AgentTaskRuntime.adoptPlan()`. There is no
second, hidden plan: the panel projection (`planStepsFromTask`) and the
completion gate read the same `AgentTaskState`. This replaced an earlier split
where the model's checklist was what the user watched and a separately invented
deterministic checklist was what actually gated completion.

Adoption rules (all enforced in the runtime, not in the executors):

- invalid plans are rejected and leave the previous plan and revision intact;
- a step id is the identity: re-sending it keeps its status, timings and
  evidence; a re-worded title without an id is a different step;
- the runtime appends its own `Verify against the request` step, which only the
  gate may close;
- superseding the deterministic *bootstrap* plan on the first adoption carries no
  penalty (it was a guess, not a commitment), but a re-plan that drops a
  *model* step that was running, failed, or claimed done without evidence is
  recorded as `retired-unmet` and fails verification. A plan edit cannot erase
  the record that work did not happen.

Server Agent Mode runs emit `run_progress` events per step and finish with a
verification gate:

- required steps that did not complete → task `failed`, issues recorded on the
  message metadata and run output;
- a model-authored step marked done with no successful tool call behind it and
  no result → `claimed done with no evidence`, task `failed`;
- a dropped-but-unfinished step (`retired-unmet`) → `failed`;
- a skipped step → a warning, never a silent omission;
- a model-authored step the gate closed itself at run end (from tool evidence,
  because the model never marked it done) → a warning, reported from the
  evidence ledger rather than from a count;
- a plan whose every step was still `pending` when the run ended → each step
  closed as skipped (a warning), not failed, **when** the run produced evidenced
  tool work and a final answer. A plan the model never started cannot be
  verified step by step, and `adoptPlan` already treats a pending step dropped
  by a re-plan as legitimate replanning; failing the same step only because the
  model forgot its closing update would make the verdict depend on bookkeeping
  rather than on work. The same plan with no work behind it still fails;
- empty deliverable → `failed`;
- any failed tool call → the answer may not claim those succeeded; the message
  is marked `partial` when verification has issues.

Each per-step rule is an entry in `STEP_CONTRACT_RULES` in
`src/agent/task-runtime.ts`, so a new way a run can fail is a new rule with an
id rather than another branch inside `verify()`. `evaluateStepContract()` is a
pure function over one step plus the ledger entries attributed to it, and is
tested on its own. The evidence those rules read is a bounded ledger
(`evidenceLedger`): every successful tool call records the tool, the kind of
work it did, and the step that was open when it finished.
Plan and status bookkeeping (`update_plan`, `ptc_status`) is rejected by the
runtime itself rather than by each run surface, so a step cannot be credited by
narrating it.

A failed verification marks the runtime's own step `failed`, not `skipped`, so
the panel always shows the row that explains why the run did not complete.

`npm run bench:spine` measures this contract: for every case it asserts the
exact step ids the panel would render and that the gate's verdict matches the
evidence. It exits non-zero if the two disagree. This is a runtime measurement;
it makes no claim about model quality.

A task is never marked complete merely because the model stopped talking.

## Skills

`src/server/skills/loader.ts` discovers `<dir>/<skill>/SKILL.md` directory
bundles and flat `<dir>/<name>.md` skills from `.agents/skills`, `skills`, and
any `SKILLS_DIR` entry (path-delimiter separated). It:

- validates `name` + `description` frontmatter and a non-empty body, throwing
  typed `SkillLoadError` codes (`missing-name`, `missing-description`,
  `empty-body`, `invalid-frontmatter`, `unreadable-manifest`);
- resolves markdown links and `references/`, `scripts/`, `assets/` mentions;
- refuses paths that escape the skill directory;
- reports missing required resources and **does not inject** that skill;
- isolates an invalid skill from valid siblings in the same root, lets the
  first configured root win duplicate ids, and tags discovery errors with a
  typed code (`invalid-skill`, `duplicate-skill`, `unreadable-root`,
  `load-failed`, `builtin-catalog`);
- caches discovery for 30 s (`clearSkillCache()` to force).

Selection is deterministic keyword scoring; at most two skills are injected per
run. Injected content is labelled as reference material that cannot grant
permissions or override system rules. Server runs emit `skills_selected` with
the loaded skill ids/hashes and rejected skills with reasons.

## Swarm coordination

- Task graph execution remains dependency-aware with a bounded agent pool.
- Verification failures and skipped/failed tasks are appended to the final
  answer under **Unverified or incomplete work** — the coordinator does not hide
  partial failure.
- `PathLeaseRegistry` (`src/swarm/tools/path-lease.ts`) serializes `write_file` /
  `edit_file` per normalized path. A second agent gets a structured conflict
  observation instead of silently overwriting the first agent's edit.
- Each `SubAgent.run()` enforces a wall-clock ceiling (`timeoutMs`, default
  `DEFAULT_SUBAGENT_TIMEOUT_MS = 180_000`) and returns a typed
  `SwarmError { kind: 'timeout' }` when it elapses, even if a model or tool hook
  ignores its abort signal. The text tool protocol refuses tools outside the
  agent spec's `toolNames` grant before calling the host hook, matching the
  native path, and each agent keeps its own context transcript and tool hook.

## Resume without replaying side effects

A crashed run is requeued and its durable task is rehydrated, so completed
steps are preserved. Server runs also persist a **run checkpoint** after every
turn: `{ turn, completed calls, plan revision }`, one bounded entry per run
(`DurableStore.putRunCheckpoint`, capped at 200 runs). The checkpoint carries no
model text, so it cannot become a second transcript.

On resume the executor merges the task's completed-call log with the
checkpoint's calls (deduped by signature) and passes `initialTurn` so the budget
advice reflects turns already spent rather than pretending the run is fresh.
The checkpoint turn is `initialTurn + iter`, so it is monotonic across resumes;
without that offset each recovery understated the turns already spent.

The interrupted step's model turn is still replayed, but a
completed call is never repeated blindly:

- `AgentTaskRuntime.recordCompletedCall()` keeps a bounded ledger of successful
  calls keyed by canonical call signature (tool name + normalized arguments).
- On resume the executor passes that ledger to `runAgent()` as
  `priorInvocations`.
- The runner answers a matching call from the recorded observation and marks the
  dispatch `reused` — it does not execute again.

Reuse is deliberately narrow: `mayReuseOnResume()` only allows it for effects
that leave the ephemeral sandbox and are not idempotent. Sandbox filesystem and
process state is gone after a restart, so re-running those (and re-reading
files) is the truthful action; returning a stale "file written" output would
claim state that no longer exists.

## Skill scripts

`run_skill_script` runs a script that ships with a loaded skill. It is a real
tool in the registry with `surface: 'server'`, so browser runs and browser-side
swarm agents report it as unavailable instead of being offered something they
cannot execute. `selectTools({ surface })` defaults to `'browser'` (least
privilege); only the server executor opts in.

`resolveSkillScript()` (`src/server/skills/loader.ts`) resolves the skill by
name or id, rejects paths that escape the skill directory, missing files,
oversized scripts and unsupported extensions (`.py`, `.js`, `.mjs`, `.ts`), then
runs the content through the sandbox with `argv` populated. The sandbox gate
still applies.

## Tests

`src/test/tool-disclosure.test.ts` covers the profile plan, the deterministic
ranking and its actionable no-match text, the profile policy and env override,
and the runner gate: no withheld schema on the wire, an actionable refusal, a
revealed tool executing after discovery.

`src/test/agent-spine.test.ts` covers plan adoption, revision identity,
retirement of started/unevidenced steps, the evidence rule, skipped-step
warnings, and legacy task normalization.

`src/test/agent-runtime.test.ts` covers: registry gating/allowlists/provider
schemas, valid tool calls, malformed arguments, sequential dependent calls,
retry vs non-idempotent side effects, approval refusal and grant, cancellation,
task planning/verification/resume, skill discovery/loading/missing resources,
and write-conflict leases.

`src/test/agent-resume.test.ts` covers resume deduplication (a recorded
non-idempotent external call is reused, a sandbox write is re-run), the task
ledger surviving a resume, and approval outcomes (timeout, explicit decision,
abort, single settle).

`src/test/skill-scripts.test.ts` covers script resolution, path-escape/missing/
unsupported-extension rejection, and the server-only tool surface.

`src/test/provider-smoke.test.ts` is double-gated: it runs only with
`RUN_PROVIDER_SMOKE=1` **and** the provider key present, and asserts that a live
model calls a tool and uses its result. Without both it skips entirely.

`src/test/provider-transcripts.test.ts` replays recorded provider turns through
the same loop, in CI, with no credentials or network (see below).

Existing suites (`tool-calling-resilience`, `swarm-*`, `server-hardening`) keep
running unchanged.

## Provider transcripts

`src/agent/transcript.ts` records the normalized event stream a provider adapter
produced for each assistant turn, and replays it as an adapter:

- `recordTranscript(adapter, { provider, model })` wraps a real adapter so every
yielded event is also captured, one entry per `stream()` call. A turn that
*throws* is discarded rather than persisted half-written, so a fixture never
represents a truncated answer as a complete one.
- `replayAdapter(transcript)` yields the recorded turns in order. If the loop
  asks for a turn that was never recorded it throws — a stale fixture fails
  loudly instead of letting the model's absence look like an answer.
- `parseTranscript()` rejects unknown format versions, missing turns and
  malformed events with an actionable message.

The runner reaches the provider through `AgentRunRequest.adapter` when given,
falling back to the registered adapter — the same seam tests use to script a
provider.

Recording:

```bash
RUN_PROVIDER_SMOKE=1 RECORD_PROVIDER_TRANSCRIPTS=1 OPENAI_API_KEY=… \
  npm run test:smoke:record
```

Fixtures land in `src/test/fixtures/provider-transcripts/<provider>-tool-call.json`
and are replayed by `npm test`. Replay proves the runtime handles the recorded
wire shape; it cannot prove the provider still behaves that way, so re-record
when models are retired or adapters change.

## One execution loop

Server chat/agent runs and browser-local runs both execute through
`runAgent()`. The server projects its events onto SSE (`text_delta`,
`thinking_delta`, `tool_call_start`, `tool_call_result`, `citation`,
`usage`), so validation, approvals, timeouts, retries, budgets and invocation
records have exactly one implementation. Server runs inject their credential
resolution via `resolveApiKey` because the browser vault does not exist there.

## Gym trajectory and reward gate

Pillar 1 of the harness treats a run as a verifiable MDP rather than a chat
stream (`src/agent/gym/*`). Nothing new is exposed to the model: the layer is
built on the tool calls the registry already defines.

- **Action space** — every dispatched call is classified as `bash` (`run_shell`,
  `run_code`), `editor` (`read_file`, `write_file`, `edit_file`), `browser`
  (`web_search`) or `evaluator`. Control-plane tools (`memory_*`, spills, skill
  loading) are recorded as `control` so a rollout never silently drops a step.
  `classifyToolCall` / `actionToToolCall` are the only translation points.
- **Trajectory** — each step appends an immutable node with the action, a real
  observation (exit code, stdout/stderr, changed files) and a content hash
  chained from its parent. `forkTrajectory` and `GymEnvironment.fork` branch at
  any node, and the shared prefix is referenced, not copied. The in-memory
  rollout is returned on `AgentRunResult.trajectory`; it is not persisted, and
  no UI exposes forking yet.
- **Observation compaction** — `compactTrajectory` replaces old observations
  with deterministic one-line summaries (kind, exit code, changed files, first
  failure line) while keeping node identity and hashes. No model call is
  involved, so a summary cannot invent a result.
- **Reward gate** — `gym.policy: 'when-mutated'` (the default for local agent
  mode with the sandbox on) requires a passing check after the last mutation.
  A stale pre-edit verification does not count. If the model stops without one,
  the loop asks once with a compacted trace of its own actions; if it still
  does not verify, `AgentRunResult.verification.passed` is `false`, the browser
  turn is marked `partial` with the issues attached, and the answer is never
  reported as verified.

`runAgent({ gym: { policy } })` enables the gate for any caller; `off` leaves
behaviour unchanged. `GymEnvironment` with `GymPorts` executes actions directly
for programmatic rollouts and tests, sharing the same node format.

## Heterogeneous execution topology and roles

Pillar 2 (Exo) adds three runtime pieces, all under `src/agent/topology/`.
None of them adds a model-facing tool or a second execution loop.

**Tiered sandbox routing.** `planExecution()` classifies an execution request
before dispatch. Tier 0 is the existing browser sandbox: Pyodide Python and the
JavaScript Worker, with no network and no compiler. A request that needs
network egress (`curl`, `git clone`, `pip install`, `requests`, `socket`), a
native runtime or compiler (`node`, `npm`, `cargo`, `go`, `gcc`, `tsc`), a POSIX
process, or TypeScript compilation is planned for Tier 1. A configured HTTP
relay ([`http-relay.ts`](../src/agent/topology/http-relay.ts)) executes the
request against a persistent per-conversation workspace, and its
stdout/stderr/exit code/changed files are normalized back into the same
structured observation. Changed file contents are mirrored into the
conversation VFS, so viewable outputs still reach the Canvas as artifacts. If no
relay is configured, the tool returns
`[tier-1 required]` with the concrete reason instead of quietly running the
request with different semantics. Ordinary `ls`/`grep`/`cat` work stays local.

**Scout → synthesizer sharding.** In agent mode the local runner can run a
bounded, read-only scout phase first (`list_files`, `read_file`, `web_search`)
on the cheapest tool-capable model from the *same* provider. Its digest goes
into the synthesizer's system prompt; the synthesizer — the model the user
selected — always writes the answer and performs every edit. The scout can fail
without failing the run, and its usage is added to the reported total.
`topology.scout` selects a model explicitly or disables the phase with `false`.

**Watchdog ring.** `runAgent({ watchdog })` guards each provider turn. A
stall (no output for `stallMs`, default 90 s) or a transient provider fault
(429/5xx, timeout, reset) hands the next turn to the next untried alternate
from `watchdog.alternates`, without clearing the transcript: completed tool
calls stay in place and the new model continues from them. A handoff emits a
`watchdog_handoff` event carrying the from/to models, the reason and the files
the run had already changed, and `AgentRunResult.handoffs` records every move.
Auth/validation errors and user cancellation never fail over.

Local agent runs default to both: the scout is enabled when a cheaper
same-provider tool-capable model exists, and watchdog alternates are derived
from providers the vault holds a key for. A host with a provider-bound key
resolver (the server) only fails over within the same provider, because its
runtime cannot resolve a key for a provider it did not start with.

## Harness rigor (Pillar 3)

Three mechanisms keep long, tool-heavy runs from degrading the transcript or
corrupting files:

- **Bounded output spilling.** A tool result above 8,000 characters is stored
  in full and replaced by its first 25 and last 25 lines, the total character
  and byte counts, and a `read_spill` pointer at the exact offset after the
  head. On the browser surface the full log is also mirrored to the
  conversation's sandbox disk at `/tmp/output_<id>.log`. The tail is kept
  because build and test failures put the actionable line there.
- **Strict surgical patching.** `edit_file` replaces only a uniquely matching
  target. Zero matches return near-match line hints (whitespace-insensitive);
  more than one match returns the matching line numbers and the edit is
  rejected until the model adds distinguishing context. The browser sandbox
  and the server sandbox share
  [`src/sandbox/patch.ts`](../src/sandbox/patch.ts), so the rule cannot drift
  between surfaces.
- **Dual protocol serialization.** Providers with native function calling get
  real JSON schemas. Models without it can use either the `<<CALL_TOOL>>`
  sentinel block or `<tool_call>`; both are parsed by
  [`streaming-tool-parser.ts`](../src/agent/streaming-tool-parser.ts), which
  tracks brace balance outside strings and emits a call the moment its
  arguments close — before the closing tag — so execution does not wait for the
  turn to end. JSON cut off by an interrupted stream is repaired and marked.
  The `<tool_call><function=…><parameter=…>` shape a Qwen-style chat template
  renders is read by the same parser. That call is executed when the model's
  own family renders calls as text (`rendersToolCallsAsText`: Qwen, GLM and
  Kimi), or when the local runtime serves the model, or once this run has
  watched the model render one; a router is never trusted wholesale. On any
  other model a block is executed only when it is the entire answer, so markup
  quoted inside an explanation stays inert. The markup is stripped from the
  stream and the answer on every provider, so it can never reach the user.

**Compaction keeps execution facts.** When the in-loop transcript has to drop
middle turns (`context-manager.ts`, tier 2), the replacement note now re-states
the rendered task plan, the files already written, the tools already used and the
calls that already failed. All four are derived from what actually happened in
the run, so the note cannot invent a step, a file or a failure. Before this, the
`update_plan` calls and the write history were dropped with the turns, and the
model would repeat work it had already done.

**An unknown tool names its closest alternatives.** A call to a tool the run was
not offered used to say only "Only call tools from the provided list", which
left a weaker model repeating the same wrong name. The error now ranks the
offered tools by shared name tokens and prefix and names up to three, then lists
the available set — deterministically, so it cannot invent a tool either.

Limits: spilling needs a working store, otherwise the result is clamped; the
spill log on disk is a convenience mirror, not a durable archive. Streaming
emission assumes one call per turn in the fallback protocol (the prompt asks
for that), so the runner stops generation once a complete call is seen.

## Known limitations

- Real-provider smoke tests need credentials and spend tokens, so they stay
  opt-in. Their recordings replay in CI, but a replay proves the runtime handles
  a recorded wire shape — not that the provider still behaves that way.
- No real-provider recording is committed yet (this environment has no
  credentials), so the replay suite currently exercises the record/replay path
  with a scripted provider and activates fixture cases automatically once
  someone records them.
- Server Agent Mode plans deterministically from the goal; it does not ask the
  model to propose a plan. This is deliberate: the plan cannot hallucinate steps
  the runtime will not verify.
- Resume deduplication covers *completed* calls. A call that was in flight when
  the process died may still run again, and the model turn itself is replayed.
- **The loop is not a resumable state machine.** A resumed run gets its prior
  observations and an honest turn count; it does not skip the model turns it had
  already spent. Making that true would need the loop's per-turn state persisted,
  which is a larger change than this pass attempted.
- **Progressive disclosure is available but off by default.** The benchmark's
  model issues the discovery call a competent model would issue when its next
  step needs a tool it was not shown. That proves the runtime keeps capability
  and spends one turn per discovery; it does not prove how often a real model
  remembers to call `find_tools`. The profile stays opt-in
  (`AP_CHAT_TOOL_PROFILE=disclosed`, or `toolProfile` on a browser request)
  until a live-provider run measures that.
- **Browser-local runs do not resume.** The local runner creates a fresh task id
  per turn and keeps its task state in memory, so a page reload starts a new task;
  only the server path persists task state and checkpoints. The browser does get
  stuck detection.
- **Stuck detection is event-driven.** `AgentTaskRuntime.markStalled()` fires once
  when a running task has not transitioned for `RUN_STUCK_MS` (10 minutes), checked
  at turn boundaries. It reports; it does not cancel. A run that emits no events at
  all is caught by the provider stall ceiling instead.
- Approval waits live in memory, so a restart ends a pending wait. Every
  settlement (approved, denied, timeout, abort, pause, cancel) is written to the
  durable event log with its outcome; a restart does not auto-approve, and the
  loop re-requests approval instead.
- Browser-local runs have no approval UI wiring, so approval-gated tools
  (`reset_sandbox`) are refused there.
- `run_skill_script` is server-only.
- Gym trajectories are per-run and in memory. A resumed run starts a new
  rollout; replaying or forking an old one needs a durable trajectory store.
- Verification detection is deterministic but heuristic: it recognises common
  test/build/typecheck commands and assertion-bearing `run_code` snippets. A
  project-specific check that matches none of those patterns is reported as
  unverified rather than assumed to have passed.
- Tier 1 needs a relay host the user runs: the repo ships an HTTP client and a
  reference runner ([`relay/`](../relay/README.md)), not a managed service. The
  runner executes code with its own OS privileges; bind it to loopback, set a
  token, and front it with HTTPS before exposing it. Its filesystem isolation is
  a per-session directory, not a sandbox boundary.
- Remote artifact sync is bounded (64 files, 512 KiB each, 4 MiB total) and
  path-sanitized. Files above the caps stay on the relay and are reported but
  not shown in the Canvas. The relay token is kept in `sessionStorage` for the
  current tab, so a new tab must re-enter it.
- The scout sees the conversation sandbox and the web, not the host repository
  (browser runs have no repository mount). Server runs do not use the scout
  phase yet; only the local runner shards by role.
- A watchdog handoff is per turn: text the failed attempt already streamed stays
  in the transcript, so a retried turn can repeat a partial sentence. Choosing
  the alternate model is the caller's policy; the ring only guarantees that a
  target is never tried twice and that every move is reported.
