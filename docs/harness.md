# Continual harness, PTC, agent messaging and long-run control

Four capabilities ported from `prime-agent` into this app's existing runtime. They are
native modules under `src/intelligence/`, wired through `IntelligenceRuntime` (browser and
server) and the tool registry — no second agent loop, no second model protocol.

```
prepare() ──► learned harness + goal/heartbeat blocks + tools ──► runAgent loop ──► finish()
                                                                  │
                        ptc_run ──► isolated worker ──► tools.call ┘
                        agent_* ──► agent bus (family only)
```

## 1. Continual harness — `src/intelligence/harness/`

A durable, per-scope set of learned entries the model sees on later runs:

| Kind | What it stores | When it is proposed |
| --- | --- | --- |
| `prompt` | behaviour guidance | the same tool fails the same way twice; repeated identical calls; repeated unverified completions |
| `memory` | durable facts about this workspace | repeated context-heavy failures without exploration; repeated user corrections |
| `skill` | a verified tool sequence | the same sequence verified in ≥2 runs |
| `subagent` | a delegation role + capabilities | recurring failures suggest independent verification |

**Evidence gate.** `HarnessRegistry.apply()` creates a candidate; it becomes `active` (and
therefore injected) only with ≥2 independent observations. A single bad run is visible but
never becomes an instruction. `recordOutcome()` retires an entry after three unhelped runs.

**Bounded.** 80 entries per scope, 900-character bodies, 2,600-character rendered block,
10 entries rendered, per-kind caps so one kind cannot crowd out the others. An empty
trigger applies everywhere; otherwise entries match on category, tool name or keyword.

**Versioned and reversible.** Every write appends a `harness_versions` record with
`before`/`after`. `rollback(entryId, version)` restores a past body as a new version.

**Deterministic refinement.** `HarnessRefiner` reads structured evidence (`RunExperience`:
outcomes, failed tools, error classes, sequences, feedback, constraints) and proposes at
most six changes. There is no model call in the refiner, so it cannot invent an instruction
or rewrite unrelated entries. Run refinement is what `/refine` does in prime-agent, minus
the unverifiable part.

## 2. Programmatic tool calling — `src/intelligence/ptc/`

`ptc_run` executes one JavaScript program in a dedicated worker:

```js
const hits = await tools.call('web_search', { query: 'x' });
const rows = hits.filter((h) => h.relevance > 0.5);
state.seen = (state.seen ?? 0) + rows.length;
console.log(rows.length);
return rows.slice(0, 3);
```

- `tools.call(name, args)` reaches **only the tools this run was offered**, never an
  approval-gated tool (a program cannot answer an approval prompt).
- `state` persists across `ptc_run` calls in one run; a failed cell kills the worker so a
  half-mutated namespace is never reused.
- Budgets: cells, tool calls, per-cell wall clock, total wall clock and output size. A
  refusal happens *before* the cell runs. `ptc_status` reports the remaining budget.
- The program is model-written code, so a turn carries it only when the resolved turn
  policy grants it (Agent mode, the user's PTC switch, a browser target and at least one
  non-approval tool). PTC is opt-out in Settings → Intelligence.

### Execution boundary — what is actually guaranteed

**Browser (`WorkerPtcRuntime`).** The program runs in a dedicated Web Worker. `fetch`,
`XMLHttpRequest`, `WebSocket`, `EventSource`, `importScripts`, `indexedDB`, `caches`,
`localStorage` and `sessionStorage` are removed before any cell runs, the only host
capability is the `tools.call` bridge, and every host→worker message is schema-checked
(id, code string and length, tool name, argument shape, batch size). This is a *capability*
boundary: generated code cannot reach application storage or credentials, and it can reach
only tools the run was already offered. It is **not** a general hostile-code sandbox. The
worker is still same-origin, and JavaScript-level guards are defence in depth; a
`script-src` CSP on the app is what prevents a dynamic `import()` from fetching a remote
module. Do not describe browser PTC as sandboxing an attacker.

Patch B deployment: the document CSP is served by Express (`applySecurityHeaders`) and
Vercel (`vercel.json`) without application-wide `unsafe-eval`. The PTC worker is served
as `/ptc-worker.js` and carries its own CSP that permits only the evaluation mechanism
PTC requires; its `connect-src` is `none`. Browser PTC remains a capability boundary.

#### Enforced directives

Document CSP (`DOCUMENT_CSP`, Express and Vercel):
- `default-src 'self'`
- `script-src 'self'`
- `worker-src 'self' blob:`
- `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`
- `img-src 'self' data: blob: https:`
- `font-src 'self' https://fonts.gstatic.com data:`
- `connect-src 'self' https:`
- `object-src 'none'`
- `base-uri 'self'`
- `frame-ancestors 'none'`
- `form-action 'self'`

Worker CSP (`WORKER_CSP`, `/ptc-worker.js` only):
- `default-src 'none'`
- `script-src 'self' 'unsafe-eval'`
- `worker-src 'none'`
- `connect-src 'none'`
- `style-src 'none'`
- `img-src 'none'`
- `font-src 'none'`
- `object-src 'none'`
- `base-uri 'none'`
- `frame-ancestors 'none'`
- `form-action 'none'`

API CSP (`API_CSP`): `default-src 'none'; frame-ancestors 'none'`.

#### Memory policy

`src/memory/policy.ts` resolves `memoryEnabled` with exact `false` as disabled and all
other values (including missing) as enabled. Automatic recall, injection, writes,
learned memory, experience collection, lesson extraction, personalized RSI, and
compaction writes are gated in Chat, Research, Swarm, delegated/job paths, browser
local runs, and trend personalization. Credential migration is dry-run by default and
reports only non-secret aggregates.

#### Remaining risks
- Browser PTC is a capability boundary, not a hostile-code sandbox; same-origin worker
  and JavaScript guards are defence in depth.
- Vercel header matching must keep `/ptc-worker.js` ahead of the catch-all rule; a
  duplicate CSP header would be intersected by the browser.
- Legacy credentials encrypted with the committed fallback remain readable only by the
  migration path; unmigratable records are preserved and require re-entry or rotation.
- Trending-news personalization depends on an explicitly propagated `memoryEnabled`
  flag; callers that omit it default to enabled.
- Automatic memory consumers added later must call `resolveMemoryEnabled` or
  `memoryPolicyFor`; capability compilation alone is not sufficient.

**Server (run executor).** Programmatic tool calling is **disabled**. A Node
`worker_threads` worker is a crash boundary, not a privilege boundary: the program shares
the process's environment, filesystem and network, and `process` / dynamic `import()` are
reachable from the evaluated `AsyncFunction` no matter which `self` globals the worker
deletes. `src/intelligence/ptc/node-worker.ts` therefore throws
`PtcIsolationUnavailableError` instead of constructing a runtime, and
`resolveTurnPolicy({ target: 'server' })` can never set `intelligence.ptc`, even with the
settings switch on. Genuine server execution needs an OS-enforced boundary (a separate
non-root process or container with no network namespace, a scrubbed environment, a
read-only or absent filesystem and CPU/memory/PID/time limits); Node's permission model
does not restrict network access, so it is not a substitute. Until such a boundary is part
of the deployment, no server PTC capability is granted.

## 3. Orchestration and multi-agent communication — `src/intelligence/orchestration/`

`AgentBus` keeps a live roster per scope and enforces prime-agent's nuclear-family reach:
parent, siblings (sharing a parent) and direct children. Roots are their own family.

Tools: `agent_list` (roster), `agent_message` (send), `agent_inbox` (take queued
messages), `agent_observe` (read-only row + bounded recent previews).

- The sender is bound when the tools are created; the model cannot spoof it.
- `steer` reaches a busy agent during its run; `follow_up` waits for the turn to end.
  Receipts say `delivered` (idle target) or `queued` (busy target) — neither waits for a
  reply.
- Limits: 8,000 characters per message, 20 messages/minute/sender, 20 pending per inbox,
  bounded roster and previews.

Wiring: the conversation's main session registers as `main:<conversationId>`; every running
swarm node registers as `agent:<agentId>` with its parent agent (or the main session for
root nodes) and is closed when the node finishes. The swarm's own `MessageBus` is unchanged
— it carries the orchestration protocol, while this bus is the model-facing family.

## 4. Long context and long-running tasks — `src/intelligence/longrun/`

- **`goal`** — one persistent objective per scope with an optional token budget. It is
  re-surfaced every turn in a `<thread_goal>` block. Crossing the budget sets
  `budget_limited` instead of pretending completion; only `action: "complete"` closes it.
- **`heartbeat`** — agent-owned recurring checks (`30s`, `5m`, `2h`, `1d`), surfaced when
  due and advanced on finish so missed intervals do not stack up. Pause/resume/delete.
- **`context_status`** — estimated tokens, window, percent and whether a compaction is
  pending. `action: "compact"` records a request; the existing per-turn
  `compactHistory()` performs the summary (this module does not add a second compactor).

## Settings

Settings → Intelligence exposes toggles for all four: **Continual harness**, **Programmatic
tool calling**, **Agent communication**, **Long-running tasks**, plus PTC budget clamps
(`ptcMaxCells`, `ptcMaxToolCalls`). Defaults are on; a plain single-request chat turn still
runs none of it (the existing mode contract in `src/lib/mode-runtime.ts`).

## What is deliberately not ported

- A Python REPL. The browser has one in the sandbox, but it is not where tool dispatch
  lives; this PTC kernel is JavaScript and speaks to tools directly.
- Cordis-style plugin reload, factory state machines and `/refine` model rewrites. The
  durable spec hooks exist (`subagent` entries) but no workflow engine was added.
- Cross-process messaging. The bus is in-process, like the sessions it targets; a reload
  ends the conversation it was coordinating.

## Tests

```bash
npx vitest run src/test/continual-harness.test.ts src/test/ptc-orchestration-longrun.test.ts
```

The shipped worker source is exercised end-to-end (executed in a `vm` context with a host
bridge, `src/test/support/ptc-vm-runtime.ts`): program execution, tool bridging, state
persistence across cells, a throwing program, an unknown-tool call, malformed host
messages, oversized code, invalid tool names/arguments and the batch ceiling.
`src/test/ptc-isolation.test.ts` asserts that the server runtime refuses construction and
that a Chat turn with web search gets no Agent intelligence or PTC capability.

Covers: the evidence gate, trigger matching, bounded rendering, rollback, retirement,
scope isolation, every refiner detector, PTC allowlist/cell/tool budgets, family reach,
sender binding, delivery modes, goal budgets, heartbeat scheduling and long-run rendering.
