# Tool intelligence: contracts, resolution, proposals

Status: **contracts, resolver, proposal compiler, the fallback wiring and bounded
recovery are implemented and tested. Three phase modules were removed because nothing
outside their own tests called them. The chat→kernel handoff seam is built but
`chat-executor.ts` does not call it yet. Phase 8 is closed by design.**

This document is two things: an audit of what this repository actually
implements against the "tool intelligence operating layer" brief, and the design
of the part that was added (`ToolContract` → capability resolver → proposal
compiler). It is deliberately honest about what is *not* integrated, because a
compiler that is never called proves nothing about a real turn.

## 1. Audit — what already exists

The brief assumed the tool layer was thin. It is not. These are implemented,
integrated and covered by tests (190 suites, 1472 tests):

| Concern | Owner | Evidence |
| --- | --- | --- |
| Durable execution authority | `src/execution/kernel.ts`, `store.ts` | attempt lifecycle, fencing, outbox, reconciliation, crash-boundary tests in `execution-recovery.test.ts` |
| Capability/provider fabric | `src/apx/*` | manifests, grants, scoped resolution, generation pinning, `apx-*.test.ts` |
| Effect/retry/approval policy | `execution/policy.ts`, `apx/contracts.ts` | effect ranks, attenuation, approval binding |
| Verification | `execution/verification.ts` | verifier qualification, `VERIFIED`/`PARTIALLY_VERIFIED`/`BLOCKED` verdicts |
| Declarative capability factory | `execution/capabilities.ts` | immutable hashed versions, lifecycle, quarantine/rollback |
| Recovery + replay | `execution/replay.ts`, `kernel.recover()` | reconstruction, simulation, fork |
| Experience → learning | `intelligence/learning/*`, `harness/*`, `rsi/*` | evidence gates, canary, interval-based promotion |
| Tool protocol breadth | `agent/native.ts`, `fallback.ts`, `streaming-tool-parser.ts` | native + sentinel + `<tool_call>` + XML shapes |
| Argument repair | `agent/validate.ts`, `agent/json-repair.ts` | wrappers, aliases, coercions, missing-argument errors |
| Progressive disclosure (skills) | `server/skills/loader.ts`, `skill_load` | catalog block + load tool |

So the brief's premise ("build this from scratch") is false for ~80% of it. A
second kernel, scheduler, journal or memory system would be the actual mistake.

## 2. Audit — which suspected weaknesses are true

Each was checked against code, not taken on faith.

| # | Suspected issue | Verdict | Evidence |
| --- | --- | --- | --- |
| 1 | Multiple tool representations | **True, and the important gap** | `ToolDefinition` (`types/tools.ts`), execution `ToolDescriptor`, APX `CapabilityContract`. APX bridges its own to `ToolDescriptor`; the model-facing registry never sees APX, and neither exposes a contract hash/version to the model layer. |
| 2 | Chat does not pass through the kernel | **True, by design** | `src/server/executors/chat-executor.ts` imports the registry and filters tools, never `execution/kernel`. `docs/execution-kernel.md` states the kernel is authority for *compiled* runs; `RunManager` owns chat. Consequence: a consequential chat tool has in-memory approvals and no durable attempt identity. |
| 3 | Model capability declarations overstate function calling | **Fixed** | `toolProtocolFor()` (`agent/catalog.ts`) resolves `native`/`text`/`none` from the model's own capabilities, and the agent loop, server executor, swarm sub-agents and role pickers all use it. A text-protocol turn now also gets the call syntax in its prompt (`renderFallbackToolInstructions`) and a prompt line that does not deny text calls exist. |
| 4 | Discovery is lexical/absent | **True** | `selectTools()` is gate/allow/surface filtering only. There is no ranking, no candidate set, no typed retrieval; every available tool is offered. |
| 5 | Recovery relies on re-planning | **Partly** | The kernel has failure classes, retry decisions and reconciliation. The chat loop has bounded retries plus an identical-call guard, but no root-cause strategy search. |
| 6 | Capability contract tests validate structure only | **True** | `runCapabilityContractTests()` builds a graph and calls `validateGraph`; its own comment says it proves composability "without performing any external action". No behavioural fixtures. |
| 7 | Generated execution is not a security boundary | **Fixed for the unsafe host; boundary now explicit** | Browser PTC runs in a capability-starved Web Worker and is described as a capability boundary, not a hostile-code sandbox. Server PTC is disabled: `createNodePtcRuntime` refuses, and the resolved turn policy cannot grant PTC to a server target — a `worker_threads` worker shares the process's env, filesystem and network. See `docs/harness.md` §2. |
| 8 | Experience/consent inconsistent across paths | **Partly** | Server learning inherits the user's memory switch and `AP_INTELLIGENCE=off` (`docs/intelligence.md`), and execution experiences are written to the same scoped ledger. Browser `localStorage` is documented as lossy. |
| 9 | In-flight tool calls not uniformly resumable | **True** | `docs/agent-runtime.md`: resume dedupe covers *completed* calls; a call in flight at crash time may run again. `mayReuseOnResume()` deliberately excludes sandbox writes. |
| 10 | Overlapping evidence stores | **True** | `intelligence/learning/collector.ts`, `intelligence/harness/registry.ts` and `execution/experience.ts` each record outcome evidence with their own gates. |

The new work targets #1, #3 (partially) and #4, which are the prerequisites for
any weak-model improvement. #2, #6 and #9 are larger, riskier changes that
deserve their own decision.

## 3. What was added

```
src/tools/tool-contract.ts          canonical projection: ToolSpec -> ToolContract
src/tools/capability-resolver.ts    eligibility -> deterministic ranking -> candidate table
src/agent/proposal.ts               model output -> ANSWER | CLARIFY | INVOKE | ABSTAIN
src/agent/recovery.ts               failure taxonomy -> bounded, fingerprinted strategy search
src/execution/chat-handoff.ts       stable handoff key -> kernel, or blocked
src/execution/codegen-policy.ts     closed generated-code gate
src/test/tool-contract.test.ts            8 tests
src/test/capability-resolver.test.ts     12 tests
src/test/proposal-compiler.test.ts       14 tests
src/test/recovery-controller.test.ts     10 tests
src/test/agent-recovery-loop.test.ts      1 test   (recovery through the real loop)
src/test/chat-handoff.test.ts             7 tests
src/test/codegen-policy.test.ts           4 tests
```

### 3.1 One contract, derived — not a fourth registry

`toolContractFor(spec)` derives a contract from the existing `ToolSpec` and
reuses the kernel's `EffectKind`/`RiskClass` vocabulary plus `hashContent`. It
never restates a schema: the input schema *is* the registry's schema.

```ts
interface ToolContract {
  id: string;            // tool:<name>
  version: string;       // tool-contract/1 (projection shape)
  contractHash: string;  // content hash: drift is detectable
  inputSchema: Record<string, unknown>;
  output: { status: 'declared' | 'unvalidated'; schema: ... | null };
  effects: { kind: EffectKind; safeToRetry; retryable; idempotent; ... };
  security: { gate; capability; requiresApproval; riskLevel; sensitiveArguments };
  execution: { surfaces; timeoutMs; parallelSafe; maxOutputChars };
  errors: ToolErrorCategory[];
  verification: { required; verifierIds };
}
```

Two consequences worth stating plainly:

- **Effect classification is derived from the existing `sideEffect` +
  `retryPolicy`**, so `write_file` is `non_idempotent_write` (side effect
  `filesystem`, `NO_RETRY`) and `view_file` is `read_only`.
- **No tool declares an output schema today**, so every contract says `output:
  unvalidated` and side-effecting tools carry the warning `has a side effect but
  no output contract`. That is the real gap the brief calls "strict output
  contracts" — inventing schemas for 29 tools would be guesswork, and a fake
  contract is worse than an honest absence.

`sensitiveArguments` names the arguments that decide *what* an action hits
(`path`, `target`, `amount`, `recipient`, `url`, `id`, …). It is derived from
the tool's own schema, so it cannot drift from it.

### 3.2 Resolver: authorization is hard, ranking is soft

`resolveCapabilities()` calls `selectTools()` for eligibility, then scores only
what passed. Order is fixed: allowlist/surface/gates → score → truncate.

- Deterministic scoring: exact name mention > description-token overlap >
  capability-intent hints → small approval/write penalties → reliability prior.
- **Cold start is neutral**: fewer than 3 observations contributes nothing, so
  an untested tool is never suppressed by one with history.
- Tie-break is by name, not registry order, so the same request yields the same
  ids.
- Candidates carry `candidateId` (`c1`…), `contractHash`, a score with reasons,
  and a rendered card. `resolveCandidate()` rejects an unknown id and rejects a
  table whose hash does not match.
- `expandCandidates()` serves the next slice for "more capabilities required".
- `renderToolCard(contract, 'L0'|'L1'|'L2')` gives progressive disclosure from
  the same source: one line, compact interface, or full schema.

### 3.3 Proposal compiler: the model cannot name what it was not offered

`compileProposal()` produces exactly one of `ANSWER | CLARIFY | INVOKE |
ABSTAIN` and never dispatches.

- Identity is resolved against the offered table; an id or name outside it is
  `ABSTAIN` with `WRONG_TOOL`. Resolution accepts what the pre-compiler validator
  accepted — exact name, casing and `snake_case` (`Web_Search`), the known alias
  table (`bash` → `run_shell`, `cat` → `read_file`), and a one- or two-character
  near miss — because weak models emit those constantly and an exact-match-only
  identity rejected them as `WRONG_TOOL` with no way to recover. The alias ladder
  is restricted to capabilities **this turn offered**, so it can rename a
  proposal but never widen it. Every name repair is recorded like an argument
  repair (`resolved_tool_alias`, `resolved_tool_name_casing`, …).
- Arguments go through the existing `normalizeAndValidateToolCall`, so the
  repair ladder is not duplicated. Every repair is recorded with original value,
  normalized value, repair type, the rule, and `proposal-compiler/1`.
- A missing required field becomes `CLARIFY` (with the field names) rather than
  a generic rejection — that is what a small model can act on.
- **No lossy retyping of a sensitive write argument**: if `path: 42` would be
  coerced to a string for a write, the proposal is refused and the field is
  surfaced for confirmation.
- Multiple calls in one proposal are refused explicitly. `COMPOSE` is not
  implemented here on purpose: the kernel owns workflow compilation, and a
  second composition channel would be a competing execution path.
- `renderSelectProtocol()` + `parseSelectResponse()` implement the weak-model
  select/slot protocol: `CHOOSE c1 {"query":"…"}`, `CHOOSE none`,
  `CHOOSE ask <question>`.

## 4. Phase 2–8: what landed, and what each one actually guarantees

| Phase | Module | Guarantee |
| --- | --- | --- |
| 2 | `src/execution/chat-handoff.ts` | A consequential chat operation is either linked to a durable kernel execution with a stable handoff key, or blocked. It is never re-run through the legacy inline executor after a failed handoff. Read-only work keeps the inline fast path. |
| 3 | `src/tools/capability-resolver.ts` | Eligibility before ranking; candidate ids bound to contract hashes; deterministic, cold-start-neutral ranking; L0/L1/L2 disclosure; explicit expansion. |
| 4 | `src/agent/recovery.ts` | Deterministic failure taxonomy; ordered strategies per class; mechanism fingerprints so a reworded prompt is not a new attempt; shared hierarchical budget with a child remainder; reconcile-before-retry for unknown writes. |
| 8 | `src/execution/codegen-policy.ts` | The gate is implemented and closed. Generated code is not executed, no environment variable opens it, and the required isolation controls are enumerated as data. |

Phases 5–7 have no entry in this table: they were built, tested in isolation, and
removed. See §4.3.

### 4.1 The fallback path now runs the compiler

`src/agent/runner.ts` builds a candidate table from **exactly the definitions
this turn was authorized to use** (`candidateTableFromDefinitions`) and routes
every text-protocol call through `compileProposal` → `proposalToValidationResult`.
Native calls keep their existing path: the provider already produced a
structured call, and re-compiling it would add a second interpretation of the
same bytes.

Consequences of the wiring, all covered by the new tests:

- a fallback call naming a tool that was not offered is refused as `WRONG_TOOL`;
- a fallback call using an alias or casing the old validator accepted still
  resolves, but only onto an offered capability;
- a missing required argument becomes a `CLARIFY` naming the field, not a
generic validation dump;
- a lossy retype of a sensitive write argument is refused;
- multiple calls in one text turn are refused rather than truncated.

`src/agent/recovery.ts` is wired at the same place a run used to receive a
generic "two calls failed, try something else" nudge. The loop now records the
last failure's evidence, classifies it, and asks the controller for a strategy:
the nudge names the mechanism (`[recovery:slot_fill]`, `[recovery:reconcile]`, …),
a repeated mechanism is refused by fingerprint, and a `stop` decision is reported
as a stop instead of another reworded retry. The nudge is charged against the
recovery budget, so recovery cannot become an unbounded source of extra turns.
`src/test/agent-recovery-loop.test.ts` runs this through the real loop.

### 4.2 What is still not done

1. **No measured reliability profile.** The protocol is now per model, but
   `supportsNativeToolCalling` remains the provider-level fallback for models
   the registry does not describe, and no caller yet supplies measured
   per-model tool-call success to the resolver's `experience` priors.
2. **Output contracts are unvalidated** for every built-in tool.
3. **Chat does not yet call the handoff.** The seam and its invariants exist and
   are tested; `chat-executor.ts` still dispatches directly. Wiring it needs the
   tenant/turn identity that the executor does not currently pass down.
4. **Recovery outcomes are not persisted.** The controller classifies and
   escalates within a run; the result is not yet projected into the resolver's
   `experience` prior or `ExperienceLedger`, so a failure learned here does not
   change the next run's ranking.
5. **Phase 8 remains closed by design**, not by omission.

### 4.3 Removed rather than shipped dead

Three modules from the previous revision had no caller outside their own tests.
Each was checked for an existing seam, and the seam each one would need does not
exist today:

| Removed | Why there is no honest call site |
| --- | --- |
| `execution/typed-planner.ts` + test | Nothing in the repository carries typed capability signatures. `compileTask` builds graphs from requests, `CapabilityDefinition` declares input/output *keys*, and the kernel compiles what it is handed. Making it live would have meant inventing a signature source and a second planning entry point next to the compiler. |
| `execution/capability-fixtures.ts` + test | Behavioural fixtures need caller-supplied fake tools as their oracle. `validateWithCapabilityFactory` has tool *descriptors*, not executable fakes, and generating fakes from descriptors would check fabricated outputs against fabricated expectations — a test that cannot fail for the right reason. |
| `intelligence/learning/tool-experience.ts` + test | It promised to persist through `ExperienceLedger`, which stores `RunExperience`, not `ToolLesson`. Making it live needed a new table and a new reader — a second memory system, which is exactly what the brief forbids. Its lesson vocabulary duplicates `intelligence/learning/lessons.ts`. |

Keeping them would have made the phase table look complete while shipping code
no turn can reach. They are recoverable from the branch history if a real caller
appears.

### 4.4 The resolution benchmark

`scripts/tool-resolution-benchmark.ts` (`npm run bench:tools`) runs a fixed
corpus of weak-model emissions — casing, aliases, near-misses, wrapped
arguments, trailing-comma JSON, `PYTHON` enums, plus two names that must be
refused — through both the legacy validator and the compiled path, and fails if
the compiled path is worse. It calls no provider: it is a gauge on name and
argument normalisation, not a model score. Current result: **13/13 correct on
both paths**, with the alias and casing repairs visible per row.

## 5. Baseline (measured in this workspace)

```
npm ci                      ok
npm run typecheck           clean (app + node)
npm run lint                clean on every changed file
npx vitest run              193 files: 189 passed, 3 failed, 1 skipped
                            1528 tests: 1521 passed, 4 failed, 3 skipped
npm run bench:tools         13/13 correct, legacy 13/13, compiled 13/13
```

The four failures are pre-existing and unrelated to this change — they
reproduce in isolation with no new module imported:

- `gemini-native-and-skills.test.ts` — Gemini XHIGH caps (`wireValue: 'HIGH'` mismatch), and a parallel-call `thoughtSignature` case expecting 2 calls, got 0.
- `system-prompt.test.ts` — rule count 46 vs the asserted bound of 45.
- `whirl-composer.test.tsx` — collapsed-control spacing assertion.

Suites covering the added modules:

```
npx vitest run src/test/tool-contract.test.ts src/test/capability-resolver.test.ts \
  src/test/proposal-compiler.test.ts src/test/chat-handoff.test.ts \
  src/test/recovery-controller.test.ts src/test/agent-recovery-loop.test.ts \
  src/test/codegen-policy.test.ts
→ 7 files, 56 tests, all passing
```

The count went from 9 files / 74 tests to 7 / 56 because the three suites for the
removed modules (§4.3) are gone and the proposal-compiler suite grew the name
normalisation cases.

`npm run typecheck` is clean after the change, and `npm run lint` has no findings
on the new files.

## 6. Next steps, in dependency order

1. **Model profile** (§5.2 of the brief): replace `supportsNativeToolCalling(provider)`
   with `{provider, model, endpoint, protocol} → measured success/repair rates`,
   defaulting to the provider declaration until observations exist. This needs
   per-endpoint observations, so it follows the benchmark harness rather than
   preceding it.
2. **Output contracts**: a schema per side-effecting tool can only be added by
   the tool's owner — inventing 29 of them would be guesswork — after which the
   compiler can enforce it before a dependent step consumes the value.
3. **Chat → kernel handoff** for consequential tools: one handoff key per
   (tenant, conversation, turn, slot). The seam is built and tested; the blocker
   is that `chat-executor.ts` does not thread tenant/turn identity into the run,
   so wiring it blind would be unverifiable.
4. **Persist recovery outcomes** into the resolver prior and `ExperienceLedger`,
   so a mechanism that worked survives the run that discovered it.
