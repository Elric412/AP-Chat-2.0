# Modes Roadmap — Chat, Agent, Research, Swarm

Status: plan, not implementation. Baseline and findings verified against `HEAD` (`978f805`) on 2026-11-13.

Author's note on scope: this plan deliberately does **not** add provider SDKs, a server-side crawler fleet, a vector database, or any change that moves a user key out of the vault. Where the evidence contradicts the brief, the plan says so.

---

## 1. Summary

The four modes share a wire layer but were built at different times, and two of their core promises are false today. **Research has no real search backend**: with no hosted function configured, `web_search` returns Wikipedia pages and reports success (S3 confirmed). A research run with zero reachable sources still returns `isError: false` (S5 confirmed). **Swarm gets neither conversation context nor tools**, forces temperature 0.4 on models that declare 1, and runs a second text-based tool protocol instead of the native runner (M1–M3 confirmed). Anthropic thinking blocks are dropped between tool calls, which the API requires (W4 confirmed).

Seven listed findings no longer reproduce at HEAD: the chat parameter leak, the 4096 output cap, both silent model substitutions, the search gate, the page-lifetime budget, and the Gemini thought-signature loss. Recent commits fixed them. The plan starts from what is actually broken, not from the briefing.

Target: one `TurnCapabilities` compiled per turn, one `ModelProfile` per model, one provider-opaque assistant turn, one search/fetch port. Swarm becomes a scheduler over the native runner rather than a second runtime.

Order: evidence → foundations → mode upgrades → hardening and memory.

---

## 2. Verification log

Baseline commands (`npm install --no-package-lock`, then the three scripts), run 2026-11-13:

| Check | Result | Note |
|---|---|---|
| `npm run typecheck` | **pass** (exit 0) | The briefing said two errors in `AgentActivityDashboard.tsx`. Refuted: clean on both tsconfig projects. |
| `npm run lint` | **pass** (exit 0) | — |
| `npm test` | **1 fail / 814 pass / 3 skipped** | `src/test/server-hardening.test.ts > H-07 pause and cancel close the run`. `PLAN.md` records 21 failures; that is stale. |

`npm ci` fails (`package.json` / lockfile out of sync), matching `PLAN.md`; `npm install --no-package-lock` leaves both lockfiles untouched. Dependency install is not part of this plan.

Repro scripts lived in `repros/` (wire.ts, web.ts, swarm.ts), ran under `tsx` with a mocked `fetch`, and are deleted before hand-off. They are not committed and not under `src/`.

### 2.1 Wire layer

| ID | Status | Evidence |
|---|---|---|
| **W1 Parameters** | **Changed** — fixed in Chat/Agent/Research; **confirmed in Swarm** | `src/engine/parameter-resolver.ts` now spreads `{...DEFAULT_PARAMETERS, ...model.defaultSafeParams}` and treats user params as a sparse override. Repro: across all 89 registry models, **0** declared-temperature mismatches with sparse params. But `src/store/ui-slice.ts:151` has `inferenceParams: {}` and `Partial<InferenceParameters>`. However the swarm path never calls `resolveParameters`: `runAgentLLM` spreads `DEFAULT_PARAMETERS` (`src/swarm/agent-llm.ts:108`), and every swarm role passes an explicit temperature (`orchestrator.ts:582` = 0.4). Repro: `claude-opus-4-6` declares 1, chat path resolves 1, swarm request body sends **0.4**. `thinkingEnabled` is false for all 89 models and `maxOutputTokens` is null for all 89 — that part of W1 stands, and the adapters substitute a registry ceiling. |
| **W2 Output cap** | **Refuted (cap), changed (visibility)** | Anthropic sends `max_tokens = parameters.maxOutputTokens ?? model.maxOutputTokens ?? 8192`; repro body for `claude-opus-4-6` shows **32768**, not 4096. `finishReason` is parsed (`stop_reason: max_tokens → 'length'`) and `use-stream.ts:912` / `:1129` raise a warning toast. The "invisible truncation" claim is false on the Chat path. Not verified for Agent/Swarm. `pause_turn` is still unhandled (code-read) — see N4. |
| **W3 Silent substitution** | **Refuted** | Google now sends the selected model verbatim; the 12-second header race and the `gemini-flash-lite-latest` fallback are gone. Anthropic sends `claude-opus-4-6` (the `claude-3-opus` remap is gone). Repro confirms both endpoint and body model. The remaining `gemini-3.8-flash` references are preset alias resolution for `auto`/`fast`, which is declared UX, not substitution (code-read). |
| **W4 Lost reasoning** | **Gemini refuted, Anthropic confirmed** | Runner stores `thoughtSignature` on the assistant turn (`src/agent/runner.ts:656`) and the Google adapter replays it; repro shows `thoughtSignature: "SIG-1"` in the replayed `model` part with a matching `functionResponse`. Anthropic thinking blocks are **not** replayed: repro with an assistant turn carrying a thinking block shows the request body without it. `src/adapters/anthropic/adapter.ts` `buildMessages` only emits `{type:'text'}` and `tool_use`. OpenAI-compatible `reasoning_content` is still dropped (code-read). |
| **W5 Tool wire defects** | **Mostly refuted** | Duplicate `web_search` is guarded (`alreadyHasSearch` check before adding Anthropic's server tool). Duplicate `load_skill` is fixed by construction: `buildTools` returns only registry definitions, with a comment naming the old double registration. Remaining: `list_files` and `reset_sandbox` still declare `{type:'object', properties:{}}` (`registry.ts:222`, `:238`), which Gemini rejects; forced-final-turn tool blocks and the server executor replay are code-read only. |
| **S6 encrypted_content** | **Refuted** | Anthropic citation snippets now use `page_content` or `Published <age>`, with an explicit comment that `encrypted_content` is an opaque blob. |

### 2.2 Web search and Research

| ID | Status | Evidence |
|---|---|---|
| **S1 Gate** | **Refuted** | `supportsSearchCapability` returns true when `supportsWebSearch || supportsToolUse`. Web tools are available on every tool-capable model when the toggle is on. |
| **S2 Budget scope** | **Refuted** | `WebEngine.beginTurn()` allocates a fresh `BudgetLedger` and resets the render counter; `runLocalChat` calls `beginWebTurn` at the top of every turn and `chat-executor` does the same. Repro: after a completed search, the next turn reports `23 tool calls · 11 searches · 10 opens · ~120s` — a fresh budget, not an exhausted one. |
| **S3 No real backend** | **Confirmed** | Mocked network (DDG Instant Answer empty, Wikipedia answering, everything else throwing `TypeError`): `web_search("latest Node.js LTS version")` returned **only** `en.wikipedia.org/wiki/Node.js` and `/wiki/LTS`, `isError: false`, provider label `app-search:`. `performWebSearch` still falls back to DDG IA + Wikipedia whenever Supabase is unconfigured or the hosted function fails, and `defaultBackends()` is exactly `[appSearchBackend(), wikipediaBackend()]`. |
| **S4 Page fetch** | **Confirmed (structure), partially reproduced** | `fetchPage` is a direct browser `fetch` with no proxy path; a CORS failure returns code `network`. Jina Reader is consulted only when `looksLikeJavaScriptShell` is true. My first repro hit the provenance guard before the network, which is correct behaviour; opening a search-result handle that throws produces `network` with no fallback attempt. The claim that there is no transport fallback is confirmed by reading every branch of `fetchPage`. |
| **S5 Empty success** | **Changed** | Zero-source `web_research` still returns `isError: false`, but the dossier is now honest: "0 cited findings from 0 sources across 0 independent origins… 6 questions remain unresolved", `complete: false`, and gaps naming coverage, missing sources and missing claims. So the text is fixed and the **status channel is not**: a tool result with `isError: false` is treated as success by the runner and the model. Repro: 26 network requests, 0 sources, `isError: false`. |

### 2.3 Agent

| ID | Status | Evidence |
|---|---|---|
| **A1** | **Changed** | Selecting Agent now implies `sandboxEnabled` (`use-stream.ts`: `activeMode === 'agent' || store.sandboxEnabled`), so the loop is not downgraded by the separate switch. The gym verification gate still requires `agentMode && sandboxEnabled`, which Agent now satisfies. |
| **A2** | **Confirmed** | No plan/todo tool exists in the registry. `ToDosFloatingBar` still derives tasks by matching tool names containing `todo` or `task` and reading `arguments.tasks` — a UI waiting for a contract nothing produces. |
| **A3** | **Changed (partially)** | Self-correction is no longer only argument repair: a gym `when-mutated` reward gate nudges once for a passing check after the last mutation (`local-chat-runner.ts:414`), and `[replan]` exists after two failures in a turn. Still missing: a model-visible plan it can revise, and an explicit verify step for the final answer's claims. Detection is heuristic. |
| **A4** | **Confirmed** | 8,000-character spill with a head/tail preview and `read_spill` paging. Also mirrored to `/tmp/output_<id>.log` on the browser surface. |
| **A5** | **Confirmed (code-read)** | `finalText = turn.text` is overwritten each iteration; the UI concatenates narration. Chat 4 iterations / 8 tool calls, Agent 12 / 24 (`local-chat-runner.ts:425`). |
| **A6** | **Confirmed** | Measured description lengths: `write_file` 11 words, `list_files` 10, `reset_sandbox` 16. No "when not to use", no failure behaviour. |

### 2.4 Swarm

| ID | Status | Evidence |
|---|---|---|
| **M1** | **Confirmed** | `swarm-slice` builds capabilities from `root.webSearchEnabled` / `root.sandboxEnabled` toggles, not from the mode. `resolveModePolicy('swarm')` returns `webSearchEnabled: false`, but the swarm path bypasses the policy entirely. Repro of the wire call: `swarmHasTools: 0`. |
| **M2** | **Confirmed** | `orchestrator.run(task, signal)` receives the task string only. No history, no attachments. Memory reaches sub-agents through a separate `memoryProvider` block capped at 1,800 chars — partial mitigation, not conversation context. |
| **M3** | **Confirmed** | `runAgentLLM` never passes `tools`, ignores `tool_call` events, and uses its own text protocol via `runSwarmTool`. 120 s per-call timeout, 45 s stall watchdog, no `resolveParameters`. |
| **M4** | **Code-read, not re-reproduced** | The role inventory (oracle, explorer, 3 orchestrator, scout, builder, reviewer, 3 verifier, synthesizer) is visible in `orchestrator.ts` and `oqr/*`. I did not rebuild the mocked-model harness to count calls; the finding is plausible and consistent with the code, but this plan does not treat the exact count of 12 as verified. |
| **M5** | **Not re-run** | Orchestration control flow was not re-exercised. Existing `oqr-orchestrator.test.ts` covers the happy path with verification off. |
| **M6** | **Changed** | The orchestrator's own hard timeout defaults to **5 minutes** (`orchestrator.ts:234`), not 10. Server-side cap not located in `swarm-executor.ts` (code-read). Resume after restart is unimplemented for swarm: `getRun` state is in memory, and a browser-local run dies with the tab. |

### 2.5 Prompt assembly

**P1 confirmed.** `buildPromptParts` runs per turn and the system prompt includes memory recall, the compaction summary, the scout report and mentioned skills. Two consequences follow directly: the provider cache prefix changes every turn, and any preserved reasoning block is invalidated because the surrounding turn changed. The memory block also still frames recalled facts as things to "apply".

### 2.6 New findings

- **N1 Swarm bypasses the parameter contract.** `runAgentLLM` never calls `resolveParameters`; roles hard-code temperatures. Consequence beyond temperature: model-declared `maxOutputTokens` is ignored in favour of the adapter's registry lookup, and a model that declares `thinkingEnabled` never gets it in swarm.
- **N2 Provider label is empty.** `web_search` output reads `Results from app-search:` — `formatSearchOutput` joins `value.providers`, and hits carry the backend name in `provider`, not in `providers`. Cosmetic, but it makes provenance claims untestable in the UI.
- **N3 Research conflates "finished" with "succeeded".** `web_research` returns `isError: false` alongside `complete: false` and gaps. The model reads success.
- **N4 Anthropic `pause_turn` is unhandled.** `toFinishReason` has no case for it, so a paused server-tool turn becomes `unknown` and the loop treats it as an ordinary end.
- **N5 Possible operator-key spend in the hosted path.** The Supabase `web-search` function sits in front of a Firecrawl key. If that key is the operator's, a user query spends it. This is unverified (I did not inspect deployment secrets) but must be resolved before search is "fixed", because the fix must not depend on it.
- **N6 Baseline drift.** The briefing's typecheck and test-failure counts do not match HEAD. Plans that assume a broken baseline will mis-sequence work.

**Not verified live.** No provider credentials exist in this environment, so nothing here is live-confirmed. Every provider claim is a mocked-wire claim. The one "confirm live" item (S3) is confirmed against a mock only; a live check needs a configured search key.

---

## 3. Mode contracts

Each mode has one job. Anything outside it is a defect, not a feature.

### Chat — fast answers

**Job:** one model call, streamed, with the smallest fixed overhead that still produces a correct answer. A tool loop only when the turn needs one.

**Must never:** substitute a model silently, truncate without saying so, inject a tool catalog the turn cannot use, or spend a tool call to discover it has no tools.

| Target (proposal) | Measure |
|---|---|
| Local overhead before the first request: p50 ≤ 150 ms, p95 ≤ 400 ms | Instrument `runLocalChat` from entry to the adapter's `fetch` call, over 200 turns, mock provider |
| Fixed prompt ≤ 1,200 tokens without tools, ≤ 2,000 with search | Token count of the exact request body in golden tests, per provider tokenizer |
| Tool schema tokens ≤ 900 in Chat when the turn's capabilities exclude tools | Sum of `providerToolSchemas` length / 4 for the emitted body |
| Zero silent substitutions | Adapter conformance test asserts body model == selected model for every registry entry |
| Truncation surfaced on 100% of `finishReason === 'length'` turns | Unit test on the notice channel; telemetry counter == turn count |

### Agent — plan, act, verify

**Job:** finish a multi-step task with real tools, recover from tool errors, and prove it before claiming success.

**Must never:** claim an action succeeded without a confirming tool result, lose a native tool call because a provider omits an id, or end with a final message that only makes sense next to the narration.

| Target | Measure |
|---|---|
| Task success ≥ 70% on a 20-task suite | Fixed suite, 3 providers, deterministic tool fixtures, pass/fail rubric |
| Unverified success claims = 0 | Grader checks every asserted side effect against a tool result in the transcript |
| Plan emitted before the first mutating call in ≥ 95% of runs | Event assertion on the plan tool |
| Median model calls ≤ 8 on 5 reference tasks | Telemetry from `llmCallsCount` |
| Final message stands alone | Blind read: hide narration, judge whether the answer is comprehensible |

### Research — cited, multi-source, honest

**Job:** answer from the live web with citations that resolve to passages actually read, and say plainly when evidence is thin.

**Must never:** report a run with no sources as success, cite a URL it never opened, or treat a search snippet as evidence.

| Target | Measure |
|---|---|
| ≥ 5 cited findings and ≥ 3 independent origins for 10 benchmark questions | Dossier metrics, compared against a hand-checked answer key |
| Fabricated citations = 0 | Every citation resolves to an opened doc id and chunk; assert set inclusion |
| 100% of runs with < 2 sources return a failure/partial status | Fake-network harness |
| p50 wall ≤ 90 s normal, ≤ 8 min deep | Timed harness with mocked transport |
| Every claim shows its source domain and trust tier | Dossier structure test |

### Swarm — parallel work, only when it pays

**Job:** cut wall-clock time on tasks that decompose into independent parts, with sub-agents that know the conversation and hold the right tools.

**Must never:** run for a task Agent can do alone, give sub-agents no context, or lose a completed sub-task on restart.

| Target | Measure |
|---|---|
| ≥ 2.0× wall-clock speedup vs Agent on 5 parallelizable tasks | Same model, mocked sub-agent LLM with fixed latencies |
| Cost ≤ 4× Agent tokens | Token accounting per run (Anthropic reports ~15× chat for multi-agent; 4× agent is the budget) |
| Context completeness: 100% of sub-agents receive the conversation digest | Prompt assertion at the sub-agent seam |
| Resume after kill ≤ 60 s, zero duplicated side effects | Kill-and-restart test with the task ledger |
| Misroute ≤ 5% on 20 labelled tasks (swarm vs agent) | Routing classifier scored against labels |

All numbers are proposals. A target that cannot be measured by the method named is not a target.

---

## 4. Target architecture

The target is not a framework. It is four types and one rule. The rule: **providers differ only at the adapter boundary; everything above it reads one contract.**

```
                     ┌──────────────────────────────┐
   user turn ───────▶│ TurnCapabilities (compiled)  │
                     │ mode, model Profile, budgets, │
                     │ tools, notices, runType       │
                     └───────────┬──────────────────┘
                                 │
              ┌──────────────────┼───────────────────┐
              ▼                  ▼                   ▼
       prompt composer     runner (one loop)    UI notices
              │                  │
              │                  ├── ToolRegistry (gated by capabilities)
              │                  ├── AssistantTurn {text, providerBlocks, toolCalls}
              │                  └── verifier / plan state
              ▼
        adapter.stream(request)  ← only place wire shapes exist
              │
        ModelProfile (params, wire id, caps, ceilings, pricing)
```

### 4.1 Adopt, merge or reject the candidates

| Candidate | Decision | Why |
|---|---|---|
| Per-turn capabilities object | **Accept** | Two real consumers already disagree today: `resolveModePolicy` and the swarm toggle path. One object removes the disagreement. |
| Model profile as single source of truth | **Accept** | At least six call sites re-derive model facts: `resolveParameters`, Anthropic `max_tokens`, Google `thinkingConfig` (including an `isArgon` string check), cost estimation, watchdog alternates, compaction windows. |
| Search provider interface + CORS-safe fetch transport | **Accept** | Two call sites already need the same thing and diverge: `WebEngine` via `SearchRouter`, and `performWebSearch` via Supabase/public APIs. |
| Per-turn budget scoping | **Merge** into `TurnCapabilities` | It already exists (`beginTurn`); the abstraction is real, it just needs one owner so research and swarm inherit it. Do not add a second budget mechanism. |
| Provider-opaque assistant turn history | **Accept** | Required by Anthropic ("must pass thinking blocks back"), OpenAI (pass reasoning items back), Gemini (thought signatures). Three providers, one shape. |
| Swarm sub-agents on the native runner | **Accept, staged** | Removes a duplicate tool protocol and a duplicate LLM call path. Staged because it changes swarm's observable behaviour; behind a flag. |
| No-silent-substitution invariant in the adapter contract | **Accept** | Cheap, testable, and it is the rule that failed twice before. |

### 4.2 The abstractions and their call sites

**`ModelProfile`** — one record per model, in `src/constants/model-registry.ts` (extend `ModelEntry`, do not add a parallel table).

Fields: `wireId` per provider, `defaultSafeParams`, `capabilities`, `maxOutputTokens`, `contextWindow`, `thinking` (parameter name, declared value, scale), `supportsPromptCache`, `pricing`.

Call sites (all must read it, none may re-derive): `resolveParameters`; Anthropic `maxTokens`; Google `thinkingConfig` and `isArgon`; `runAgentLLM`'s `safeParameters`; `chat-executor`/`research-executor` parameter resolution; cost estimation in `use-stream`; `compactHistory` window; watchdog alternate selection.

Test: a golden-request suite asserts the profile is the only input that changes a request body when the model changes.

**`TurnCapabilities`** — compiled once, in `src/lib/interaction-modes.ts` (extend `resolveModePolicy`, keep the name).

```
{ mode, runType, model: ModelProfile, tools: ToolName[], search: SearchPolicy,
  sandbox: boolean, budgets: BudgetCaps, notices: Notice[], memory: boolean }
```

Call sites: `use-stream` (compile), `runLocalChat` (consume), `chat-executor` (consume), `research-executor`, `swarm-slice` (replaces its toggle reads), `buildTools`, `buildPromptParts`, `ToDosFloatingBar` (empty state driven by whether a plan tool exists).

Invariant: a tool that is not in `tools` cannot be selected, prompted, or executed. Today three layers each decide independently.

**`SearchPort` + `FetchTransport`** — `src/web/search-port.ts` and an extension of `src/web/fetcher.ts`.

```
SearchPort { id, label, requiresKey, search(query, opts, signal): Promise<SearchHit[]> }
FetchTransport { id, fetch(url, opts): Promise<FetchOutcome> }  // direct | reader | relay
```

Call sites: `SearchRouter` backends, `performWebSearch` (becomes a thin façade), `research-port` (no change to the research engine), `server research executor`, `fetchPage` callers in `WebEngine`.

Rules: transports are tried in order and the outcome names the transport that failed; `checkUrlSafety` is re-run by every transport including any relay; a key comes from the vault or the provider's own session, never from an operator env var.

**`AssistantTurn`** — `src/agent/types.ts`, consumed by `runner.ts` transcript and every adapter.

```
{ text, providerBlocks?: ProviderBlock[], toolCalls: ToolCall[] }
ProviderBlock = { provider, kind: 'thinking' | 'signature' | 'reasoning', payload, opaque }
```

Call sites: runner transcript push; Anthropic `buildMessages` (replay thinking); Google (already replays signature — move the field into `providerBlocks`); OpenAI-compatible; session projection (persist, do not render); compaction (drop opaque blocks only when the turn is compacted away, never mid-turn).

**`Notice`** — `src/types/notices.ts`, emitted by adapters and the runner, rendered by the composer.

Kinds: `model-substituted`, `output-truncated`, `capability-unavailable`, `budget-exhausted`, `evidence-insufficient`, `degraded-mode`. Call sites: adapter (substitution/truncation), `TurnCapabilities` compilation (capability loss), research tool (evidence), runner (budget).

### 4.3 What the target deletes

- The swarm text tool protocol (`runSwarmTool`'s model-facing half). Native tool calling covers every provider that matters; the fallback parser stays for genuinely tool-less models.
- `performWebSearch`'s private provider logic. It becomes the `app-search` port.
- Adapter-level model string branching (`isArgon`, registry lookups inside adapters).
- The second parameter path in swarm.

Each deletion is a work item, not a precondition.

---

## 5. Work items

Sizes: S ≤ half a day, M ≤ 2 days, L ≥ 3 days. Every item ships alone. Feature flags are named; "none" means the change is safe to land directly.

### Phase 0 — Evidence and the swarm floor

Phase 0 is smaller than the brief assumed because W1–W3, S1, S2 and S6 already landed. What remains is the part that makes Research and Swarm worth using.

---

#### E1 — Real search provider behind a port

**Problem:** S3, N2.

**Change:**
- Add `src/web/search-port.ts` with the `SearchPort` interface and three implementations: `tavily` (BYOK, CORS-enabled per vendor docs), `brave` (BYOK, needs the relay transport), `serper` (BYOK, CORS-enabled).
- Replace `defaultBackends()` with `[configuredPort ?? noneBackend(), wikipediaBackend()]`, where `noneBackend` returns `[]` and a `reason`.
- `appSearchBackend` calls the configured port; the Supabase function becomes one port implementation, not the default.
- Key resolution: `getDecryptedKey('tavily' | 'brave' | 'serper')` from the vault. No `process.env` fallback in the browser path. On the server, the run config's user credential is the only source.
- Surface `requiresKey` in the empty state so the user is told what to add instead of getting Wikipedia.
- Fix N2: populate `providers` from hits' `provider`.

**First failing test:** `src/test/search-port.test.ts` — "with no port configured, `performWebSearch` returns `{ok:false, reason:'no_provider'}` and `executeWebTool('web_search')` returns `isError:true`". Today it returns Wikipedia hits with `isError:false`.

**Acceptance:** with a mocked Tavily response, 10 queries from a fixed set return ≥ 5 hits each, every hit carrying a domain and a published date when the provider supplies one; zero requests to `en.wikipedia.org` when a port is configured; with no port, the tool output names the missing configuration.

**Size:** M. **Depends:** none. **Flag:** `search.provider` (defaults to `auto`: first configured port, else none). **Rollback:** revert the `defaultBackends` line; ports are additive.

**Risk:** a BYOK search key is a second key the user must obtain. Mitigation: provider-native search (Anthropic/OpenAI/Gemini) remains available and is preferred when the model supports it; the notice says which path is in use. **Do not** ship a default that spends an operator key (N5) — if the hosted function's Firecrawl key is the operator's, it must be disabled or switched to the user's key in the same release.

---

#### E2 — Fetch transport ladder with a CORS-honest failure

**Problem:** S4.

**Change:**
- Add `FetchTransport` and an ordered ladder in `src/web/fetcher.ts`: `direct` → `reader` (Jina `r.jina.ai`, already implemented in `render.ts`, promoted from "JS shell only" to "any failed direct fetch that passed URL policy").
- Add error codes `cors_blocked` and `transport_unavailable` to `WebErrorCode`.
- `fetchPage` returns `{code:'cors_blocked'}` when the direct attempt throws `TypeError` and the reader also fails; the tool output names both transports.
- Re-run `checkUrlSafety` before the reader call. The reader sees the URL, so a page that fails policy must never reach it.
- Keep the 1.5 MB cap, 12 s timeout, credential stripping and redirect re-check unchanged.

**First failing test:** `src/web/fetcher.test.ts` — "a direct `fetch` throwing `TypeError` produces exactly one reader attempt and, when that also fails, `code:'cors_blocked'`". Today the code is `network` and there is no second attempt.

**Acceptance:** with a mocked direct failure and a mocked reader success, `web_open` returns extracted markdown labelled `via reader`; with both failing, the observation says which transport failed and why; `checkUrlSafety` refusing a host produces zero reader calls (spy assertion).

**Size:** M. **Depends:** none. **Flag:** `web.transport.reader` (default on for failed direct fetches; the old JS-shell-only behaviour is the fallback). **Rollback:** flag off restores the JS-shell-only path.

**Risk:** sending a URL to a third party is a privacy change. Mitigation: reader off by default for private-suffix hosts (already refused), labelled in output, and counted against the run's render budget.

---

#### E3 — Research cannot succeed without evidence

**Problem:** S5, N3.

**Change:**
- In `src/web/tools.ts`, the `web_research` branch returns `isError: true` when `run.dossier.metrics.sourcesOpened < 2` or `run.completion.complete === false` with zero claims.
- Add a `status` field to `WebToolOutcome` (`ok | partial | failed`) and have the runner record `partial` on the message instead of success.
- Keep the dossier text: it is already honest and useful.
- Distinguish "no provider configured" (E1) from "provider returned nothing" in the message.

**First failing test:** `src/test/research-honesty.test.ts` — "a run with zero opened pages returns `isError:true` and `status:'failed'`". Today `isError:false`.

**Acceptance:** the fake-network harness's three scenarios (no provider, provider empty, provider answers) produce `failed`, `failed`, `ok` respectively; a partial run (1 source, 2 claims) produces `partial` with the gaps listed; no scenario produces `ok` with zero citations.

**Size:** S. **Depends:** E1 for the "no provider" branch. **Flag:** none — returning an error for a failed run is not a behaviour users rely on. **Rollback:** revert one conditional.

**Risk:** a model may retry in a loop after an error. Mitigation: the error text tells it to report the limitation, and the existing tool-call budget bounds retries.

---

#### E4 — Swarm receives conversation context and the turn's tools

**Problem:** M1, M2.

**Change:**
- `swarm-slice` builds `TurnCapabilities` (after F2; until then, a small `swarmCapabilities(mode, toggles)` helper) and passes `tools: capabilities.tools` to the `Orchestrator`.
- Add `context: { digest, recentTurns }` to `OrchestratorInit`; sub-agent prompts prepend the digest (≤ 600 tokens) and the last N turns verbatim.
- Server path: `swarm-executor` reads the same fields from the run config.
- Sub-agent tool set = `toolsForCapabilities(capabilities.tools)`; the search capability no longer depends on a toggle that swarm's own policy turns off.

**First failing test:** `src/test/swarm-context.test.ts` — "a sub-agent prompt contains the conversation digest and the allowed tool list; a swarm started in Agent-mode capabilities offers `web_search`". Today the prompt has neither and the tool list is empty.

**Acceptance:** a mocked-model run of a 2-task graph records, for every sub-agent, a prompt containing the digest and a tool list equal to the capability set; a run with search disabled offers no web tool; the transcript records the tool list per sub-agent.

**Size:** M. **Depends:** none (F2 refines it). **Flag:** `swarm.context` (default on). **Rollback:** flag off restores task-only prompts.

**Risk:** digest token cost per sub-agent multiplies. Mitigation: 600-token cap, and the digest is built once per run.

---

#### E5 — Swarm uses the parameter and model contract

**Problem:** W1 (swarm), N1.

**Change:**
- `runAgentLLM` calls `resolveParameters(req.parameters, model)` instead of spreading `DEFAULT_PARAMETERS`.
- Every swarm role passes only its intent (`{ temperature: 0.1 }`), never a full snapshot.
- `maxOutputTokens` follows the model profile.
- `verification/llm-verifier.ts`, `decomposer.ts`, `synthesizer.ts`, `oqr/*` stop importing `DEFAULT_PARAMETERS`.

**First failing test:** `src/test/swarm-parameters.test.ts` — "a role that requests temperature 0.1 on a model declaring 1 sends 0.1; a role with no temperature sends the model's declared value". Repro today: sends 0.4 for a model declaring 1.

**Acceptance:** for 10 registry models, the swarm body's temperature equals the role override when present and the model's declared value otherwise; no swarm module imports `DEFAULT_PARAMETERS`; `max_tokens` equals the profile ceiling.

**Size:** S. **Depends:** F1 for the profile; until then, `resolveParameters` alone is enough. **Flag:** none. **Rollback:** revert the call site.

**Risk:** lower temperatures were tuned per role; a model declaring 1 may be more variable. Mitigation: roles keep explicit overrides where they need determinism; only the implicit default changes.

---

#### E6 — Preserve Anthropic thinking blocks through tool loops

**Problem:** W4 (Anthropic), N4.

**Change:**
- Introduce `AssistantTurn.providerBlocks` (F3) and have the Anthropic adapter emit a `thinking` block on `content_block_start` / `thinking_delta`, accumulating the signature.
- `buildMessages` replays `thinking` blocks on the last assistant turn that made tool calls, unmodified, before `tool_use`.
- Map `pause_turn` to `finishReason: 'pause'` and resume once with the same transcript instead of treating it as a normal end.

**First failing test:** `src/test/anthropic-thinking.test.ts` — "an assistant turn with a thinking block is replayed verbatim before its `tool_use` blocks". Repro today: the block is absent.

**Acceptance:** a two-step tool loop sends the thinking block in step 2; a `pause_turn` response triggers exactly one continuation and never a duplicate tool call; a thinking-disabled request sends no `thinking` field.

**Size:** M. **Depends:** F3. **Flag:** `wire.opaque-turns` (default on once F3 lands). **Rollback:** flag off drops blocks, which is today's behaviour.

**Risk:** replaying a malformed signature yields a 400. Mitigation: blocks are opaque and never edited; a 400 classified as `unknown` surfaces to the user with the provider message, and the run is not retried blindly.

---

### Phase 1 — Foundations

---

#### F1 — `ModelProfile` is the only source of model truth

**Problem:** W1/W3/W5 class defects all come from re-deriving model facts. Enables E5, C1, A3, M2.

**Change:**
- Extend `ModelEntry` with `wireId: Partial<Record<ProviderId, string>>`, `thinking: { parameter, declared, scale }`, `supportsPromptCache`.
- Delete `isArgon` / `gemini-4` string checks in the Google adapter; read `profile.thinking.parameter`.
- Move Anthropic's `FALLBACK_MAX_OUTPUT_TOKENS` into the profile; the adapter reads the profile only.
- `resolveParameters`, cost estimation, compaction window and watchdog alternates read the profile.
- Keep `MODEL_REGISTRY` as the storage; do not add a second table.

**First failing test:** `src/test/model-profile.test.ts` — "changing only the profile changes the request body; no adapter contains a model-name literal". Assertion: grep-style test over `src/adapters/**` for `gemini-`, `claude-`, `gpt-` returns only preset alias tables.

**Acceptance:** every registry entry resolves a `wireId` for each provider it claims; a snapshot test over 89 models × 3 adapters produces byte-stable bodies; no adapter imports the registry directly except through the profile.

**Size:** M. **Depends:** none. **Flag:** none. **Rollback:** mechanical revert; adapters keep their old branches until the item lands.

**Risk:** the registry is large and partly wrong (declared thinking, ceilings). Mitigation: the snapshot test makes every change visible, and unknown fields fail the test rather than defaulting silently.

---

#### F2 — `TurnCapabilities` compiled once

**Problem:** S1 (fixed in one place, five places still decide), M1. Enables C1, C2, E4, A1.

**Change:**
- Extend `resolveModePolicy` into `compileTurnCapabilities(input): TurnCapabilities` in `src/lib/interaction-modes.ts`.
- `use-stream`, `local-chat-runner`, `chat-executor`, `research-executor`, `swarm-slice` consume it.
- `buildTools` and `buildPromptParts` take capabilities, not individual booleans.
- Notices for capability loss are produced here (`no-tool-use`, `no-web-search`, `sandbox-off`).

**First failing test:** `src/test/turn-capabilities.test.ts` — "a Chat turn with search on and a tool-capable model offers web tools and no sandbox tools; the same turn on a tool-less model offers none and carries a `capability-unavailable` notice". Today Chat mode with the legacy agent toggle off offers no tools at all.

**Acceptance:** for the 4 modes × 3 model shapes (tool-capable, tool-less, image), the compiled capabilities, the emitted tool list and the notices match a golden table; no consumer of the old booleans remains (`grep` assertion).

**Size:** M. **Depends:** none. **Flag:** `modes.capabilities` (default on; the old path is deleted in the same PR to avoid two sources). **Rollback:** revert the PR.

**Risk:** Chat behaviour change — search becomes usable in Chat on tool-capable models. That is the point, but it changes token cost. Mitigation: Chat offers search tools only when the turn's text looks like it needs them (C1's router), otherwise search stays a capability without schemas.

---

#### F3 — Provider-opaque assistant turns

**Problem:** W4, N4. Enables E6, M2.

**Change:**
- Add `ProviderBlock` to the assistant turn in `src/agent/types.ts` and `src/adapters/types.ts`.
- Runner pushes `providerBlocks` from the adapter's normalized events; adapters read them back.
- Session projection persists blocks; the UI never renders them.
- Compaction drops blocks only for turns it removes.

**First failing test:** `src/test/opaque-turns.test.ts` — "a three-provider transcript round-trips its opaque blocks unchanged; compaction removes them only with the turn".

**Acceptance:** Anthropic thinking, Gemini signature and OpenAI reasoning items survive a 3-turn tool loop in recorded fixtures; a compacted turn's blocks are gone and surviving turns' blocks are byte-identical.

**Size:** L. **Depends:** none. **Flag:** `wire.opaque-turns`. **Rollback:** flag off restores text-only history.

**Risk:** IndexedDB schema growth (blocks are large). Mitigation: blocks are bounded by the provider's own limits; compaction removes them with the turn; the store is already versioned (`session_events` v3).

---

#### F4 — Adapter conformance suite

**Problem:** W5 class defects. Enforces F1 and F3.

**Change:**
- `src/test/adapter-conformance.test.ts`: for every provider adapter, assert (a) selected model == body model, (b) tool names unique, (c) every tool schema has `properties` or `additionalProperties`, (d) `max_tokens` equals the profile ceiling, (e) empty `maxOutputTokens` does not become 0, (f) a tool call with an empty id gets one, (g) two parallel calls without `index` stay two calls.

**First failing test:** the (c) case fails today for `list_files` and `reset_sandbox` on the Google path.

**Acceptance:** all providers green; the suite runs in `npm test` without network.

**Size:** M. **Depends:** F1 (for (d)). **Flag:** none. **Rollback:** n/a — test-only.

**Risk:** fixes required by the suite (e.g. add `additionalProperties:false`) may change model behaviour slightly. Mitigation: the schema change is additive.

---

#### F5 — No-silent-substitution invariant

**Problem:** W3 regressed twice.

**Change:**
- `StreamRequest` carries `model` and the adapter must send it; a substitution requires a `Notice` and a `SubstitutionEvent`.
- Add a shared `assertWireModel(selected, sent)` used by every adapter in dev builds and tests.
- UI renders `model-substituted` notices in the message metadata.

**First failing test:** `src/test/no-substitution.test.ts` — "an adapter that sends a different model yields a `model-substituted` notice; no adapter does so for any registry entry".

**Acceptance:** with 89 models × 8 adapters, zero substitutions; a planted substitution produces a notice and a message badge.

**Size:** S. **Depends:** F1. **Flag:** none. **Rollback:** mechanical.

**Risk:** low.

---

### Phase 2 — Mode upgrades

---

#### C1 — Chat latency: measure, then bound

**Problem:** P1, and the brief's own admission that latency is unmeasured.

**Change:**
- Instrument `runLocalChat` with marks: entry, key resolution, memory recall, compaction, tool build, prompt build, first adapter byte, first delta.
- Add `src/lib/latency-budget.ts` with the p50/p95 budgets from §3 and a dev-only console warning.
- Lazy tool exposure: Chat compiles capabilities without tool schemas unless the turn's router says a tool is likely (question shape, explicit URL, code fence).
- Emit a `latency` telemetry record per turn (local only, no content).

**First failing test:** `src/test/chat-latency.test.ts` — "compiling capabilities without tool schemas produces a request body with no `tools` key and ≤ 1,200 fixed tokens for a 10-token user message".

**Acceptance:** measured p50/p95 reported in CI for the fixture provider; fixed prompt within budget for 3 representative prompts; tool schemas present only when the router selects them.

**Size:** M. **Depends:** F2. **Flag:** `chat.lazy-tools` (default on). **Rollback:** flag off restores eager schemas.

**Risk:** routing misses a needed tool, costing a round trip. Mitigation: the router is conservative (any URL, code fence, or imperative verb enables tools); measured against a 50-prompt set.

---

#### C2 — Stable prompt prefix and caching

**Problem:** P1.

**Change:**
- Reorder the prompt: stable persona and renderer contract first, tool list next (stable within a capability set), then per-turn facts on the **user** turn (date, memory, summary, scout report).
- Add `cache_control` breakpoints for Anthropic and `prompt_cache_key` for OpenAI where supported.
- Assert prefix stability across turns of one conversation.

**First failing test:** `src/test/prompt-prefix.test.ts` — "two consecutive turns in one conversation share an identical system prefix; per-turn facts appear only on the user turn".

**Acceptance:** prefix hash identical for turns 2..N; cache-read tokens > 0 on the second turn against a mocked provider that reports them; memory block never appears in the system role.

**Size:** M. **Depends:** F2. **Flag:** `prompt.stable-prefix`. **Rollback:** flag off restores today's composition.

**Risk:** moving memory off the system role could reduce adherence. Mitigation: the memory contract text moves with it and is covered by the golden conversation evals.

---

#### A1 — Plan tool and live todo state

**Problem:** A2.

**Change:**
- Add `update_plan` to the registry (gate: none; side effect: none; `parallelSafe: false`), schema `{ steps: [{id, title, status}] }`, max 12 steps.
- `TaskRuntime` (or a thin session-scoped store) owns the plan; the tool mutates it.
- `ToDosFloatingBar` reads the plan from state instead of scraping tool names.
- Agent prompt requires a plan before the first mutating call and an update after each step.

**First failing test:** `src/test/plan-tool.test.ts` — "an Agent turn emits a plan before the first `write_file`, and the todo bar state equals the plan's steps". Today no such tool exists and the bar is empty.

**Acceptance:** ≥ 95% of Agent runs produce a plan before the first mutating call in the fixture suite; the plan survives compaction; a step marked done without a confirming tool result is flagged.

**Size:** M. **Depends:** none (F2 improves it). **Flag:** `agent.plan-tool`. **Rollback:** flag off removes the tool and restores the old bar.

**Risk:** plan theatre — the model writes a plan and ignores it. Mitigation: the verifier checks step completion against observations and marks mismatches.

---

#### A2 — Verify before claiming

**Problem:** A3, A5.

**Change:**
- Extend the existing gym gate from "a passing check after the last mutation" to "every asserted side effect has a confirming observation".
- Add a final-turn contract: the last assistant message must be self-contained; the runner keeps narration separate from the final answer and emits both.
- On an unconfirmed claim, ask once with the specific missing observation; if still unconfirmed, mark the message `partial` and list the gaps.

**First failing test:** `src/test/verify-before-claim.test.ts` — "an Agent turn that says 'created the file' without a `write_file` result is marked partial and asks once". Today the claim is accepted.

**Acceptance:** 0 unverified success claims on the 20-task suite; the final message is comprehensible with narration hidden (blind read); `partial` appears whenever a required check is missing.

**Size:** M. **Depends:** A1 for step-level checks. **Flag:** `agent.verify-claims`. **Rollback:** flag off restores the gym-only gate.

**Risk:** false positives annoy users. Mitigation: the check only covers claims that name a tool action, and the message explains what is missing.

---

#### A3 — Tool descriptions that carry their contract

**Problem:** A6.

**Change:** rewrite the six thin descriptions (`write_file`, `list_files`, `reset_sandbox`, `read_file`, `research_control`, `memory_search`) to a fixed shape: what it does, when to use it, when **not** to, what failure looks like, what the output contains. No new tools.

**First failing test:** `src/test/tool-contracts.test.ts` — "every registry tool description ≥ 40 words and contains a 'not' clause and a failure clause".

**Acceptance:** all tools pass the shape check; token cost of the full catalog increases by ≤ 15% and is reported in the test output.

**Size:** S. **Depends:** none. **Flag:** none. **Rollback:** revert text.

**Risk:** longer descriptions cost tokens on every turn; mitigated by C1's lazy exposure.

---

#### R1 — Research evidence quality

**Problem:** S3/S5 follow-on. Research is honest after E1–E3 but shallow.

**Change:**
- Require domain independence for corroboration (already counted) and add a recency requirement for time-sensitive questions.
- Prefer primary/official sources via `trustTierFor` in claim selection, not just scoring.
- Add a contradiction pass: two claims that disagree are reported as a contradiction, not both as findings.
- Report metrics (sources opened, independent origins, searches) in every dossier.

**First failing test:** `src/test/research-quality.test.ts` — "a run with two claims from the same domain reports one origin and no corroboration; a run with conflicting claims reports a contradiction".

**Acceptance:** on the 10-question benchmark, ≥ 5 findings and ≥ 3 origins per question; fabricated citations 0; contradictions surfaced for the 2 seeded conflicts.

**Size:** M. **Depends:** E1, E3. **Flag:** `research.quality`. **Rollback:** flag off restores current ranking.

**Risk:** stricter evidence reduces answer volume. Mitigation: "unresolved" is a valid, visible outcome.

---

#### M1 — Swarm routing: run a swarm only when it pays

**Problem:** M4 (cost), product vision.

**Change:**
- Add `shouldSwarm(task, capabilities): { swarm: boolean, reason, estimatedParallelism }` — deterministic first (explicit enumeration, conjunction of independent comparison targets, "for each", multiple files), with an optional cheap model tie-break.
- When false, Swarm mode falls back to Agent with a notice, not an error.
- Expose the decision in the UI before the run starts.

**First failing test:** `src/test/swarm-routing.test.ts` — "a single-question task routes to Agent; a three-target comparison routes to Swarm".

**Acceptance:** ≤ 5% misroute on 20 labelled tasks; a routed-to-Agent turn produces a normal Agent answer with a `degraded-mode` notice; no swarm run starts for a non-parallelizable task.

**Size:** M. **Depends:** F2. **Flag:** `swarm.routing`. **Rollback:** flag off always swarms (today's behaviour).

**Risk:** the classifier is wrong on unusual tasks. Mitigation: the user can force Swarm; the notice says why it fell back.

---

#### M2 — Sub-agents on the native runner

**Problem:** M3.

**Change:**
- Replace the swarm text protocol with `runAgent` per sub-agent: native tools, the same validation/approval/retry/spill path, the same `AssistantTurn` history.
- Keep the task graph, leases and verification; only the per-agent loop changes.
- Delete the model-facing half of `runSwarmTool`; keep its executor as the tool backend.

**First failing test:** `src/test/swarm-native.test.ts` — "a sub-agent makes a native tool call and its result appears in the sub-agent transcript; no `<<CALL_TOOL>>` text is parsed".

**Acceptance:** a 3-task graph completes with native calls on Anthropic, OpenAI and Google fixtures; tool results flow through the shared spill/validation path; model calls per task do not increase.

**Size:** L. **Depends:** F3, E4, E5. **Flag:** `swarm.native-runner`. **Rollback:** flag off restores the text protocol (kept for one release).

**Risk:** the shared runner's approval semantics do not fit background agents. Mitigation: sub-agents run with a read-mostly capability set and no approval-gated tools.

---

#### M3 — Durable swarm runs

**Problem:** M6.

**Change:**
- Persist the task graph and per-task results to the durable store after every task (the server already has `DurableStore`).
- Resume on restart: completed tasks are reused, in-flight tasks re-run, side effects guarded by the existing ledger.
- Report the run budget (wall clock, tokens) and stop cleanly at the cap with a partial answer listing completed work.

**First failing test:** `src/test/swarm-resume.test.ts` — "a run killed after task 2 resumes at task 3 and does not repeat task 2's writes".

**Acceptance:** kill/restart completes the run within 60 s; zero duplicated effects; a capped run returns `partial` with completed tasks named.

**Size:** L. **Depends:** M2. **Flag:** `swarm.durable`. **Rollback:** flag off keeps in-memory runs.

**Risk:** partial state after a schema change. Mitigation: version the persisted graph; an unknown version starts fresh with a notice.

---

### Phase 3 — Hardening

---

#### H1 — Eval harness with CI budgets

**Change:** `src/test/evals/` with golden conversations per mode (3 providers each), token and latency budgets that fail CI, and a `npm run eval` script that runs offline against fixtures.

**First failing test:** the harness itself — a fixture conversation that exceeds its token budget fails.

**Acceptance:** CI fails on a 10% token regression or a p95 latency regression in the fixture provider; three providers covered per mode.

**Size:** M. **Depends:** C1, F4. **Flag:** CI-only.

---

#### H2 — Cost guardrails and observability

**Change:** per-run token/cost ceilings in `TurnCapabilities`, a hard stop with a partial answer, and a per-mode dashboard of calls, tokens, cached tokens, truncations and notices.

**First failing test:** `src/test/run-budget.test.ts` — "a turn configured with a 5,000-token ceiling stops after the call that crosses it, returns a partial answer naming the ceiling, and makes no further model call".

**Acceptance:** a run that exceeds its ceiling stops within one model call and reports the ceiling; the dashboard counters reconcile with transcript events; cached tokens and truncations are counted per mode.

**Size:** M. **Depends:** F2. **Flag:** `runs.budget` (default on with a generous ceiling). **Rollback:** flag off removes the ceiling; the counters stay.

**Risk:** a ceiling that is too low truncates legitimate long runs. Mitigation: the ceiling is per mode and the stop is reported, not silent.

---

#### H3 — Memory: audit, then fix

**Problem:** memory does not learn preferences well and does not use them when relevant. Not diagnosed. This item starts with an audit, not a redesign.

**Change (audit first):**
- Scenario set: 20 seeded facts across 3 chats (diet, language preference, a teammate's role, a project constraint, a correction), then 10 probe questions where each fact matters.
- Measure: extraction recall (was it stored?), dedupe (one or many?), recall precision@5, injection size, and whether the model uses a recalled fact in its answer.
- Instrument the existing `MemoryService.recall` path and the `memory_write`/`memory_search` tools; do not add a second engine.

**First failing test:** `src/test/memory-scenarios.test.ts` — "after three chats state a diet, a language and a teammate's role, a probe question recalls all three; a corrected fact supersedes the old one".

**Acceptance:** extraction recall ≥ 80% on the 20 facts; false memories ≤ 5%; precision@5 ≥ 0.7; memory block ≤ 400 tokens; a correction supersedes within one turn.

**Size:** L (audit S, fixes M–L). **Depends:** none. **Flag:** `memory.scenarios` for the harness.

**Risk:** most "memory does not work" reports are extraction-prompt problems, not architecture. The audit decides; a rewrite is explicitly out of scope until it reports.

---

## 6. Test and eval strategy

Four layers, each with a job. No layer pretends to prove what a higher layer proves.

**1. Adapter golden requests (no network).** For each provider × each registry model, assert the exact body: model id, parameter set, tool schema shapes, `max_tokens`, thinking config, history blocks. These catch W1–W5 permanently. They are byte-stable and cheap. Owned by F1/F4.

**2. Fake-network harness for web and research.** A `MockNetwork` that answers by URL pattern with recorded fixtures and can inject: empty search, CORS failure, JS shell, paywall, PDF, reader success. Scenarios: no provider, provider empty, provider answers, one source, contradictions, budget exhaustion. These catch S3–S5 and every transport regression. Owned by E1–E3.

**3. Golden conversations per mode, ≥ 3 providers.** Recorded transcripts (the repo already has `src/agent/transcript.ts` record/replay) replayed through the real runner. Each mode has 5 conversations. Assertions: tool sequences, final-message self-containment (structural, not judged), notices emitted, token totals, no silent substitution. These are the regression net for F2/F3/C1/C2/A1/A2/M1/M2. Recordings need credentials; until they exist, the scripted-provider variants run in CI and the fixtures activate when recorded — the same pattern the repo already uses.

**4. Model-in-the-loop evals (opt-in, scheduled).** The 20-task Agent suite, the 10-question Research benchmark and the 5-task Swarm speedup suite. These are the only layer that measures *quality*. They cost tokens, so they run on a schedule and before a release, not on every PR. LLM-as-judge for prose, deterministic rubric for facts and citations.

**Budgets that fail CI.** Fixed prompt tokens, total request tokens per mode, tool schema tokens, and the fixture-provider p95 latency. Thresholds live in `src/test/evals/budgets.ts` and are printed by the failing test. A regression beyond 10% fails; a deliberate change updates the budget in the same PR with a one-line justification.

**What the suite will not do.** It will not prove a provider still behaves as recorded (replay proves the runtime handles a shape). It will not score prose without a model. It will not replace a live smoke test, which stays opt-in and credential-gated.

---

## 7. Rollout

**Flags.** `search.provider`, `web.transport.reader`, `swarm.context`, `wire.opaque-turns`, `modes.capabilities`, `chat.lazy-tools`, `prompt.stable-prefix`, `agent.plan-tool`, `agent.verify-claims`, `research.quality`, `swarm.routing`, `swarm.native-runner`, `swarm.durable`, `memory.scenarios`. Default-on flags ship after their acceptance test is green and the fixture suite passes; default-off flags (`swarm.native-runner`, `swarm.durable`) ship dark and turn on per environment.

**Persisted data.** IndexedDB stores involved: `session_events` (v3), `memory_records`, `palimpsest_state` (v7), `tool_spills` (v4). F3 adds opaque blocks to session events — additive, no migration; readers ignore unknown fields. F3's compaction change is the only destructive path and is bounded to removed turns. M3 adds a persisted swarm graph, versioned from day one; an unknown version starts fresh with a notice rather than failing. No existing store is rewritten in place.

**Backward compatibility.** Old conversations have no opaque blocks — they replay as text, which is today's behaviour, so nothing breaks. Old swarm runs cannot resume; they report "not resumable" instead of pretending. A user without a search key keeps Wikipedia only if they explicitly enable the legacy fallback; otherwise they get the honest empty state.

**Revert.** Every item is one PR behind one flag or a mechanical revert. The two large ones (F3, M2) keep their old path for one release. There is no data migration to unwind except M3's graph, which is disposable.

**Release gate.** Phase 0 ships when the fake-network harness shows zero `isError:false` runs with no sources and a configured provider returns real results. Phase 1 ships when adapter conformance and opaque-turn round-trip are green on three providers. Phase 2 ships per mode. Phase 3 is continuous.

---

## 8. Risks and open questions

Each with a default, and what would change it.

1. **A BYOK search key is friction.** Default: ship Tavily as the recommended port (CORS-enabled, 1,000 free credits/month) and prefer provider-native search when the model supports it. Change if live testing shows provider-native grounding covers ≥ 90% of the target models.
2. **The hosted `web-search` function may spend an operator key (N5).** Default: treat it as an operator-key path and disable it for user queries unless it is switched to the user's own key. Change if deployment secrets show a per-user key model. This is a hard rule: no operator key on a user's behalf.
3. **Reader transport sends URLs to a third party.** Default: on, but only after URL policy passes, labelled in output, and counted against a per-run cap. Change to off-by-default if the product position becomes "no third-party URL egress".
4. **Swarm on the native runner changes observable behaviour.** Default: ship dark, keep the text protocol for one release, compare call counts and success on the fixture suite before enabling. Change if the native path increases model calls per task by > 20%.
5. **Plan tool invites plan theatre.** Default: verify step completion against observations and mark mismatches `partial`. Change if the false-positive rate on the fixture suite exceeds 10%.
6. **Swarm routing will misclassify.** Default: deterministic rules plus an explicit user override; fall back to Agent with a notice. Change if misroute exceeds 5%.
7. **Prompt-prefix reordering may reduce instruction adherence.** Default: golden conversations must pass before the flag flips. Change if adherence drops on the eval set.
8. **The memory audit may conclude "rewrite".** Default: fix extraction and recall first; a new engine is out of scope for this roadmap. Change only if the audit shows the storage model, not the prompts, causes the failures.
9. **Baseline is not fully green** (1 pre-existing test failure). Default: fix `H-07` as part of Phase 0 housekeeping, separately, so a real regression is visible. Change if the failure turns out to be environmental.
10. **Model registry accuracy.** Default: the profile is authoritative and wrong values are bugs, surfaced by golden tests. Change if provider docs and registry disagree — docs win, registry updates in the same PR.

---

## 9. Standards and sources

Research read on 2026-11-13. For each area: what standard practice is, and what this plan does.

### Search backends for BYOK apps

| Source | What it establishes |
|---|---|
| Tavily pricing — https://www.tavily.com/pricing (accessed 2026-11-13) | 1,000 free credits/month, no card; PAYG $0.008/credit. |
| Brave Search API pricing — https://api-dashboard.search.brave.com/documentation/pricing (accessed 2026-11-13) | $5 per 10,000 requests, $5 free credit monthly; LLM Context endpoint exists. |
| Firecrawl billing — https://docs.firecrawl.dev/billing and pricing (accessed 2026-11-13) | Search 2 credits / 10 results; free plan 500 searches; keyless tier capped per IP. |
| Jina Reader — https://jina.ai/reader (accessed 2026-11-13) | `s.jina.ai` search and `r.jina.ai` reader; token-billed from 10k tokens/request; free key 10M tokens. |
| cors.dev CORS survey — https://cors.dev/guides/free-web-search-api (2026-10-28) and https://cors.dev/guides/tavily-api-cors (2026-10-28) | Tavily, Serper and DuckDuckGo send CORS headers; Brave and Exa need a proxy; a bad Tavily key looks like a CORS error. |
| Openbenchmarks Brave vs Tavily — https://openbenchmarks.com/web-search/brave-vs-tavily (2026) | $/1k-correct framing; Brave $5/1k list, Tavily $8–16/1k. Vendor-independent but a single methodology. |

**Adopted:** a provider-agnostic `SearchPort`, BYOK only, with Tavily first (CORS, free tier) and Brave/Serper as alternates; Jina Reader as a fetch transport, not a search default. **Rejected:** SearXNG as a default (requires hosting, CORS off by default); a keyless public-API chain as the primary path (it is what produced S3). **Adapted:** provider-native search stays preferred when available, but is no longer the gate for the harness's own tools.

### Browser fetch, CORS, SSRF

`checkUrlSafety` (`src/web/url-policy.ts`) already refuses non-http(s), credentials, private hosts, private IPv4/IPv6 and reserved suffixes, and re-checks after redirects. That is the SSRF control and it must not be weakened.

**Adopted:** a transport ladder (`direct` → `reader`) where each transport re-validates the URL, failures name the transport, and no transport is a silent fallback. **Rejected:** a general-purpose public CORS proxy as a default (it sees every URL and is an SSRF amplifier); an operator-run crawler fleet.

### Agent loops

| Source | What it establishes |
|---|---|
| Anthropic, *Effective context engineering for AI agents* — https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents (2025-09-29) | Compaction, structured note-taking, sub-agent isolation; quality degrades as context grows. |
| Anthropic, *Building agents with the Claude Agent SDK* — https://www.anthropic.com/engineering/building-agents-with-the-claude-agent-sdk (2025-09-29) | Subagents with isolated context return only relevant excerpts; compaction is a first-class feature. |
| Anthropic compaction docs — https://platform.claude.com/docs/en/build-with-claude/compaction (2026-09-04) | Server-side summarisation keeps long tasks inside the window. |
| Claude Code subagents — https://code.claude.com/docs/en/sub-agents (accessed 2026-11-13) | Per-subagent context window, tool allowlist, own permissions, automatic compaction. |
| Anthropic, *Advanced tool use* — https://www.anthropic.com/engineering/advanced-tool-use (2025-11-24) | Deferred tool loading; 37% token reduction (43,588 → 27,297) on complex research tasks. |
| OpenAI, *Orchestration and handoffs* — https://developers.openai.com/api/docs/guides/agents/orchestration (accessed 2026-11-13) | Split only when the branch needs different instructions, tools or policy. |
| LangChain multi-agent docs — https://docs.langchain.com/oss/python/langchain/multi-agent (accessed 2026-11-13) | Supervisor pattern; model calls and tokens as the cost metrics; a common failure is sub-agents omitting tool results. |

**Adopted:** explicit plan state (A1), verification against observations (A2), compaction that is already present, deferred/lazy tool schemas (C1), sub-agents on the native loop (M2). **Rejected:** adding a second agent framework; a learned planner before the deterministic router is measured.

### Deep research systems

**Adopted:** extractive claims with citations that resolve to a stored chunk (already the engine's design — keep it), independence counting by domain, explicit gaps, a failure status when evidence is thin. **Rejected:** letting the model generate citations in prose without a stored passage; treating a search snippet as a source.

### Multi-agent orchestration

| Source | What it establishes |
|---|---|
| Anthropic, *How we built our multi-agent research system* — https://www.anthropic.com/engineering/multi-agent-research-system (2025-06-13) | Orchestrator-worker; agents ~4× chat tokens, multi-agent ~15×; scale effort to query complexity; value must justify cost. |
| OpenAI Agents SDK orchestration (above) | Handoffs for delegated ownership, agents-as-tools when the manager owns the answer. |
| LangChain multi-agent (above) | When multiple agents help: too many tools, specialised context, sequential constraints. |

**Adopted:** swarm only when parallelizable (M1), an orchestrator that owns the final answer (already true), effort scaled by the router, and a cost ceiling (H2). **Rejected:** swarm as the default for hard tasks — the 15× token figure makes that a product decision, not a default.

### Chat latency

| Source | What it establishes |
|---|---|
| OpenAI, *Latency optimization* — https://developers.openai.com/api/docs/guides/latency-optimization (accessed 2026-11-13) | Streaming is the single most effective lever; maximise the shared prompt prefix; put dynamic content later; cutting 50% of prompt may buy only 1–5%. |
| OpenAI, *Prompt caching* — https://developers.openai.com/api/docs/guides/prompt-caching (accessed 2026-11-13) | Keep tools and ordering stable; `tool_choice: none` instead of removing definitions; `prompt_cache_key`. |
| Anthropic, *Prompt caching* — https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching (2026-09-15) | Cache breakpoints, 5-minute and 1-hour TTLs, cache pre-warming to lower TTFT. |
| QUARTZ — https://aclanthology.org/2026.findings-acl.1888.pdf (2026-06-09) | TTFT = queue + prefill + first token; tail TTFT is sensitive to prefix locality. |

**Adopted:** stable prefix (C2), lazy tools (C1), streaming (already), measuring local overhead separately from provider TTFT. **Rejected:** model routing to a smaller model for Chat by default — it is a substitution the user did not ask for; if added later it must be a visible, opt-in setting.

### Provider behaviour

| Source | What it establishes |
|---|---|
| Anthropic thinking docs — https://platform.claude.com/docs/en/build-with-claude/thinking (accessed 2026-11-13) | Within a tool-use turn you **must** pass thinking blocks back, complete and unmodified; across turns it is recommended; tool_choice is limited to auto/none with thinking. |
| OpenAI reasoning guide — https://developers.openai.com/api/docs/guides/reasoning (accessed 2026-11-13) | Pass reasoning items back with function calls; `reasoning.encrypted_content` enables stateless replay; dropping items breaks the chain. |
| OpenAI conversation state — https://developers.openai.com/api/docs/guides/conversation-state (accessed 2026-11-13) | Replay the complete output array; preserving the prefix matters. |

**Adopted:** `ProviderBlock` (F3) and Anthropic replay (E6). **Rejected:** server-side conversation state (`previous_response_id` / Conversations) as the primary store — this app is browser-first and keeps conversations in IndexedDB; storing state provider-side would move user data out of the vault model. **Note:** Gemini thought signatures are already replayed at HEAD; the remaining work is structural, not behavioural.

### Memory systems

| Source | What it establishes |
|---|---|
| Mem0 — https://arxiv.org/abs/2504.19413 (2025-04-28) | Extract → consolidate → retrieve; LOCOMO evaluation; reports 91% lower p95 latency and >90% token savings vs full context. |
| Zep/Graphiti — https://arxiv.org/abs/2501.13956 (2025-01-20) | Temporal knowledge graph; DMR 94.8% vs MemGPT 93.4%; LongMemEval gains claimed. |
| MemGPT — https://arxiv.org/html/2310.08560 (2023-10) | Paged memory: in-context main memory plus archival/recall stores, agent-managed. |
| Letta memory management — https://docs.letta.com/advanced/memory-management (accessed 2026-11-13) | Editable in-context memory sections plus external archival and recall tables. |
| LangMem — https://github.com/langchain-ai/langmem (accessed 2026-11-13) | Extraction/consolidation manager with pluggable storage; memory tools. |
| agent-memory-bench — https://github.com/hamza-dev-tech/agent-memory-bench (2026-09-23) | Retrieval-graded comparison across Mem0/Letta/LangMem/Zep; notes extraction-model dependence. Self-published, small sample — directional only. |

**Adopted:** audit-then-fix (H3); measure extraction recall, dedupe, precision@5 and injection size before changing architecture. The repo already has a ledger-plus-journal design (`docs/palimpsest.md`) that is closer to Zep's evidence model than to a fact bag; the audit should test whether the *extraction and recall policy* is the weak link, not the storage. **Rejected:** replacing Palimpsest with an embedded Mem0/Letta dependency — it would move user memory into a second store and a second tenancy model without evidence that the current one is the bottleneck.

**On the candidate abstractions, one line each:** capabilities (accept — two paths disagree today), model profile (accept — six call sites re-derive), search port + transport (accept — two search clients, two fetch behaviours), per-turn budget (merge — already correct, needs one owner), opaque turns (accept — three providers require it), swarm on the native runner (accept, staged), no-silent-substitution invariant (accept — it regressed twice).

---

## 10. Closing answers

**What higher-level abstraction would make this entire problem disappear?**

A single compiled **turn contract**: one object per turn carrying the mode, the model profile, the tool set, the budget and the notices, consumed by the prompt composer, the one runner, and the UI. If that had existed from day one, the four modes would be four configurations of one pipeline instead of four partially duplicated runtimes. Concretely, these defects would not exist: S1 (one gate instead of five), S2 (one budget owner), M1 (tools come from capabilities, not ambient toggles), M3 (one loop, so sub-agents inherit native tools), W1–W3 (adapters read the profile, so no path can invent a temperature or a substitute model), and P1 (the composer is a function of the contract, so the stable prefix is a property, not an accident). The remaining work would be *policy* — how much evidence, how many agents — which is exactly where product decisions belong.

**What would a principal architect immediately rewrite before starting?**

Two things, in this order. First, the **model registry plus adapter boundary**. Today model truth is spread across `MODEL_REGISTRY`, `defaultSafeParams`, capability flags, provider meta, and adapter string checks (`isArgon`), so every mode re-derives it and each re-derivation is a bug waiting to happen; a single `ModelProfile` with golden request tests turns W1–W5 from recurring defects into a test failure. Second, **transcript ownership**. There are three representations of a turn — the UI message tree, the session event projection, and the provider wire messages — and reasoning state dies in the gap between the second and third. One `AssistantTurn` with opaque provider blocks, owned by the runner and persisted by the projection, is a rewrite of maybe 300 lines that makes multi-turn tool calling correct on three providers at once. Nothing else is worth rewriting first: search is a port, swarm is a scheduler, and research is a policy.

---

### What this plan will not do

- Spend an operator's key on a user's behalf, or add a key path that falls back to `process.env` in the browser.
- Move keys out of the vault, or log them.
- Weaken `checkUrlSafety`, skip it for a relay, or add a blanket CORS proxy.
- Add a general web crawler, a headless browser fleet, or a vector database.
- Replace Palimpsest with a third-party memory service before an audit shows the storage model is at fault.
- Silently route Chat to a cheaper model, or substitute any model without a notice.
- Rewrite the research engine, which is the best-built subsystem in the app.

---

## 11. Implementation status (2026-11-13)

Updated in the same change as the code.

### Landed

| Item | State | Notes |
|---|---|---|
| **F1 ModelProfile** | Partial | One registry read for wire id, ceiling, defaults, capabilities, thinking and pricing; Anthropic and Google adapters use it. Cost estimation, compaction window and watchdog alternates still re-derive some facts. |
| **F2 TurnCapabilities** | Done | `compileTurnCapabilities` compiles grants, budgets and notices once per turn; `use-stream` and the swarm slice consume it, and `MODE_BUDGETS` owns the iteration, tool-call and token ceilings. |
| **F3 Provider-opaque turns** | Partial | `ProviderBlock` flows adapter → runner → assistant transcript and is replayed before `tool_use`. Within a tool loop the block survives; it is **not** persisted on the message node yet, so a later user turn replays text only (which the API permits, since that turn ended). Session projection is the remaining work. |
| **F4 Adapter conformance** | Done | Tool-name uniqueness, Gemini schema sanitisation, concrete Anthropic/OpenAI schemas. |
| **F5 No silent substitution** | Done | `assertWireModel` in every adapter that derives a wire name; drift test blocks new model-name branches. |
| **E1 Search port** | Done | Tavily/Serper/Brave behind one façade; vault credential union; no silent Wikipedia fallback. |
| **E2 Fetch transport** | Done | `cors_blocked` classification + one reader transport behind URL policy and the render budget. |
| **E3 Research honesty** | Done | Zero sources or claims is a tool error with `<failure>` and `status: failed`. |
| **E4 Swarm context and tools** | Done | 2,400-char branch digest in every sub-agent prompt; sub-agent capabilities come from the compiled turn. |
| **E5 Swarm parameters** | Done | `runAgentLLM` uses `resolveParameters`. |
| **E6 Anthropic thinking + pause_turn** | Done | Thinking and its signature are replayed verbatim before `tool_use`; `pause_turn` maps to a resumable finish reason and the run continues exactly once. |
| **C1 Chat latency and lazy tools** | Done | `LatencyTrace` marks memory, tool build, prompt build and first delta, warning past the p95 local budget in development only. Chat turns without a tool signal carry no schemas, and non-Agent turns no longer carry the five research-engine tools (~1,000 tokens saved). |
| **C2 Stable prompt prefix** | Done | Verified, not rewritten: date, memory, summary, scout report and mentioned skills already ride on the user turn; `prompt-prefix.test.ts` locks it. |
| **A1 Plan tool** | Done | `update_plan` is registry-defined, Agent-gated, validated, stored, and read by the task bar; the Agent directive requires a plan before the first mutation. |
| **A2 Verify before claiming** | Done | A claim naming a file or command with no successful tool result gets exactly one follow-up naming the missing observation; an unrepentant claim is marked `[Partial answer…]` and reported as `unverifiedClaims`. |
| **A3 Tool descriptions** | Done | Six rewritten with when-not/failure/output clauses; shape test enforces it. |
| **R1 Research evidence quality** | Done | Contradiction detection, recency for time-sensitive questions, independent-origin counting and dossier metrics already existed and are covered by `research-engine`/`research-benchmark` tests. Added `trustTierFor` so primary/official sources rank above aggregators when confidence is computed. |
| **H1 Eval harness** | Done | `npm run eval` runs `src/test/evals`: fixed-prompt budgets per mode (chat 725/1,200; chat+search 2,158/2,200; agent 3,761/6,000) plus a scripted end-to-end turn. **Deviation:** the plan proposed 2,000 for chat+search; measured 2,158 after removing research tools, so the budget is set just above reality rather than pretending the target was met. |
| **H2 Cost guardrails** | Done | Per-turn token ceiling in `MODE_BUDGETS`; the run stops after the call that crosses it and names the ceiling and spend in the answer; `budgetStop` is reported. Dashboard counters are not built. |
| **H3 Memory audit** | Partial | Harness landed (`memory-scenarios.test.ts`) with five seeded facts across three sessions and five probes. **Measured baseline: 2/5** — teammate and project constraint are recalled; diet, language preference and the correction are not extracted without a model. The 80% target is not met; the extraction fix is the open half of this item. |

| **M2 Sub-agents on the native runner** | Done | A sub-agent now runs through `runAgent`: registry tools become `AgentTool`s routed through the orchestrator's existing `toolHook` (leases, capability gate, observations), and delegation is a native `spawn_subagents` tool instead of a sentinel block. No `<<CALL_TOOL>>` text is parsed on that path. `swarm-native.test.ts` covers a native call plus a prose tool block that must not be parsed. **Deviations:** the text protocol is kept and still the default for providers without function calling (the orchestrator opts in with `nativeRunner: true`, wired for the local swarm path only); the server swarm path still uses the text loop; the provider fixtures in the acceptance criterion were not run because there are no provider keys here, so the evidence is a scripted adapter, not OpenAI/Anthropic/Google wires; `runSwarmTool`'s text parser is retained for the fallback, so it was not deleted. |
| **M3 Durable swarm runs** | Done (Phase 0 hardening) | Checkpoints are run-scoped, versioned (v2), and carry the saved graph, artifacts, verdicts, blackboard and usage; a checkpoint is valid only for its exact execution context (objective, model, owner, capabilities, skills, verifier policy, workspace revision) and is invalidated otherwise. Only a strict `status==='accepted' && decision==='accept'` verdict restores as trusted; everything else restores as unverified and re-runs or blocks. Persistence is awaited at the commit boundary with bounded retry and surfaced failure. The server path uses a distinct `swarmCheckpoints` namespace in `DurableStore` (not Agent Mode's `RunCheckpoint`), retains checkpoints on abort/failure, and clears only on genuine terminal completion. `swarm-phase0.test.ts` and `swarm-resume.test.ts` cover resume correctness, verification gating, persistence failure, and validation. **Deviation:** the Phase 0 plan's remaining items (exact-once semantics, provider-wire fixtures) stay out of scope as written there. The capped-run `partial` naming is implemented: an incomplete run's answer now lists completed work beside the unverified/incomplete caveats. |

### Remaining gaps across done items

F1's other `ModelProfile` call sites, F3's persistence of opaque blocks onto the message node, M1's Agent fallback, and H3's extraction fix are unchanged from their rows above. M2 and M3 are the two large items completed in this pass; their deviations are listed in their rows.

### Verification

`npm run typecheck` exit 0, `npm run lint` exit 0, `npm test` 916 passing / 3 skipped / 1 failing — the failure is the pre-existing `server-hardening` H-07 (`durableStore.getPalimpsestState is not a function`), identical at the base commit. `npm run eval` passes with the budgets printed above. No live provider or search-backend calls were made: every provider claim is a mocked-wire claim. The settings UI, the routing notice and the plan bar were typechecked and unit-tested, not viewed in a browser.
