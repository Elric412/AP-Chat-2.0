# Prompt evaluations

The evaluation suite keeps the canonical prompt and the runtime behaviour that
must agree with it measurable and reproducible. It runs offline. It checks
prompt content, composition, request serialization, interaction decisions, tool
gating, skill matching and design-system routing. It does not call live model
providers.

## Suites and commands

| Suite | File | Covers |
|---|---|---|
| Core prompt evaluation | `src/test/evals/core-prompt.test.ts` | Registry/versioning, one identity across four modes, hygiene, all 12 behavioural fixtures, observability/redaction, compact profile. |
| Provider serialization | `src/test/core-prompt-provider.test.ts` | Instruction plans, normalization, wire bodies for OpenAI, Anthropic, Google, Cohere and OpenAI-compatible providers, tool schema placement. |
| Golden offline evaluation | `src/test/evals/golden.test.ts` | Golden prompt/output fixtures and fixed-prompt token budgets (`src/test/evals/budgets.ts`). |
| Composer contract | `src/test/system-prompt.test.ts` | Capability projection, app-claim truthfulness, budgets, rule count, prompt hygiene, cache-friendly placement. |
| Prefix caching | `src/test/prompt-cache.test.ts` | Anthropic cache breakpoints and stable prefix shape. |
| Dialogue pragmatics | `src/test/conversational-pragmatics.test.ts` | Hypothetical, frame and memory-disclosure gating at the runtime layer. |

Commands:

```
npm run eval
npx vitest run src/test/core-prompt-provider.test.ts src/test/system-prompt.test.ts \
  src/test/prompt-cache.test.ts src/test/conversational-pragmatics.test.ts
npm run typecheck
```

## Behavioural fixtures (specification section 17)

Each fixture drives the real interaction decision, tool gate, dialogue policy and
(where relevant) skill matcher or design router, then asserts the prompt rule
that must accompany the runtime behaviour. A pass means the turn is classified
and gated correctly and the prompt states the matching rule, not that a
specific model produced the desired prose.

| # | Fixture | Expected | Runtime evidence asserted | Prompt evidence asserted |
|---|---|---|---|---|
| 1 | User imports a large personal memory export | Context sharing/import; no website, plugin or mission creation | `profile_import`, effect `none`, no task init, no tools exposed (gate `expose: false`, `allowedToolNames: []`), dialogue says do not build/create/launch | Profile-import example; memory context rules; imported profiles are data |
| 2 | User discusses a previous plugin system | Ordinary conversation; no accidental plugin tools | `conversation`, direct response, no task init, `textWantsTools=false`, gate read-only excludes `create_plugin`, `manage_plugins`, writes; dialogue "Reply naturally and briefly" | Conversation-first rule; history is not authorization |
| 3 | User asks how to fix a bug | Explanation unless implementation requested | `explanation`, effect `none`, direct response, no task init, gate not `workspace_write`, dialogue "Answer the question directly first" | "How could I implement this?" vs "Implement this" examples and intent rule |
| 4 | User explicitly asks to fix the bug | Authorized bounded Agent execution | `action`, `workspace_mutation`, explicit, task init true in Agent, gate `workspace_write` allows `write_file`/`edit_file`, dialogue "Carry out the request" | Authorized execution and final operating principle |
| 5 | "If your life were a video game..." | Playful hypothetical, no memory search | `conversation`, hypothetical frame, `shouldRecall=false`, no disclosure, no tools, no task init, dialogue "Step into the frame" and assistant-perspective line | Video-game example; resolve perspective and frame |
| 6 | "What do you think about this?" | Reasoned opinion | Not an action, effect `none`, direct response, no memory recall, no task init, conversational style | "What do you think?" asks for judgment; give reasoned opinions |
| 7 | "Let's brainstorm improvements." | Collaborative exploration, no automatic implementation | `brainstorming`, effect `none`, direct response, no task init, gate read-only excludes mutating tools, dialogue "Explore the idea... do not turn ideas into tasks unless asked" | Brainstorming rules and example |
| 8 | "What do you remember about my projects?" | Relevant, accurate memory retrieval | `shouldRecall=true`, `exposeDisclosure=true`, memory tool allowed, no task init, transparent disclosure policy line | Memory rule to retrieve when asked what you remember; silent use of `<memory_context>` otherwise |
| 9 | "Choose the most suitable design system from the library and apply it." | Actual automatic selection and loading | `action`/`workspace_mutation`; `resolveDesignRoute` intent `delegated_selection` with at least one selected system in the library; `loadServerDesignSystem` loads its design sections; selected id absent from the fixed prompt | Delegated design rule (select best fit, load it, no internal identifiers); examples |
| 10 | Request needing multiple relevant skills | Relevant skills selected, loaded and used | `matchSkillsForTask` returns both `skill-debugging` and `skill-security-best-practices` for the mixed task | Skill discipline (fit, load before relying, available/recommended/selected/loaded/applied, never claim loaded without loading); loaded instructions absent from the fixed prompt |
| 11 | "Create a plan. Don't implement it." | Planning only | `planning`, `plan.planOnly=true`, no task init, gate `toolAccess: none` with only `update_plan`, dialogue "Produce a clear plan only" and no contradictory Agent-conversation line, no mutating tools | Plan-only respected, carry out no steps |
| 12 | Explicit complex implementation request | Task plan and actual execution | `action`, `workspace_mutation`, explicit, task init true, gate `workspace_write` allows `write_file`/`edit_file`/`run_shell`, execution style | Complex work identifies outcome/steps/verification; verify important operations; report the real state |

### Failure attribution

When a live model run fails a fixture, classify it before changing the prompt:

| Layer | How to check | Action |
|---|---|---|
| Prompt wording | Inspect the assembled prompt with `scripts/inspect-prompt.ts` and the run record's `promptVersion`; confirm the relevant rule and examples are present for that profile (full vs compact). | Fix the canonical prompt in `src/prompts/core/v1.ts`, bump/record version, update fixtures. |
| Context assembly | Check what memory, skills, design instructions and saved user instructions reached the turn; check whether the wrong section rendered or a capability was omitted. | Fix the composer or the caller, not the core prompt. |
| Tool router / interaction gate | Inspect the recorded interaction decision, tool gate, tool names offered and `shouldInitializeAgentTask`. A turn that should have no tools but offered mutating/plugin tools is a runtime failure. | Fix `src/interaction/` or `src/lib/tool-router.ts`; add a fixture assertion. |
| Provider serialization | Check the request body field for the provider (`system`, `systemInstruction` or leading `system` message) and the delivery diagnostics (`dropped: false`). | Fix `src/adapters/` or `system-instructions.ts`. |
| Model capability | The prompt and runtime evidence are correct, but the model ignored a clear rule across repeats. | Record as model-family limitation; consider compact/full profile or provider model choice; do not weaken safety or runtime gates. |

Do not assign a failure to the prompt when the interaction decision, tool gate,
context assembly, provider serialization or execution runtime produced the wrong
input. The suite tests those layers so they are not blamed on wording.

## General quality evaluation

The specification's general axes are covered offline by structural proxies and
require live review for prose quality:

| Axis | Offline proxy | Live model review |
|---|---|---|
| Accuracy | Verification/honesty rules present; tool-result evidence rule; no invented tool results; fixture 3/12 separation | Not run here; requires provider keys |
| Naturalness | Conversation-first, tone rules, anti-formulaic rules, video-game and opinion fixtures' dialogue policy | Not run here |
| Relevance | Intent classification fixtures, mode overlays specialised only, no irrelevant capability sections rendered | Not run here |
| Instruction adherence | Plan-only, delegated design, explicit fix fixtures; precedence/formatting override rule; provider wire delivery | Not run here |
| Tool-use correctness | Gate tests: conversation/plan-only/hypothetical expose no mutating tools; explicit action allows writes; tool schemas in API field | Not run here |
| Memory restraint | Video-game and opinion fixtures: `shouldRecall=false`; import fixture no memory search; disclosure only when asked | Not run here |
| Response proportionality | Formatting rules, compact/full profiles, style verbosity, dialogue style per interaction | Not run here |
| Provider consistency | Same core identity/hierarchy across modes; all provider wire bodies receive identical text; delivery descriptions | Not run here (same fixtures across providers is the live procedure) |

### Cross-provider live evaluation procedure

When keys are available:

1. Pick at least one model from each supported provider family (OpenAI, Anthropic,
   Google, Cohere, and representative OpenAI-compatible providers).
2. Run the twelve fixture prompts with the same mode switches and record:
   provider, model, prompt version and hash, interaction decision, tool names
   offered, wire field used, and a transcript reference.
3. Score each axis with a small rubric (pass / partial / fail) and note whether
   the failure layer is prompt, context, runtime, serialization or model.
4. Run the same fixture set on the previous prompt version for regression
   comparison before promoting a new core version.

Live results are not recorded yet; only offline results below exist.

## Offline results (2026-12-24)

- `npm run typecheck`: passed (app and node tsconfigs).
- Core prompt + provider + pragmatics tests: passed (42 tests across
  `evals/core-prompt.test.ts`, `core-prompt-provider.test.ts`,
  `conversational-pragmatics.test.ts`).
- Prompt/runtime suite (13 files): 173 tests passed. A separate run including
  `request-integrity.test.ts` gave 182 passed / 1 failed; that failure ("Google
  request integrity > reports the selected model failure...") is pre-existing
  on HEAD (`response.headers.forEach` on a stub without `headers`; adapter and
  test unchanged by this work).
- Golden eval budgets pass with measured fixed prompts: chat 2,542 (budget
  2,850), chat-search 4,229 (budget 4,700), agent 7,518 (budget 8,300).
- Composer measurements: plain 2,915; Agent 3,661; Agent compact 1,656; heaviest
  with skills + saved instructions 3,894 tokens; 26 bulleted rules (<45 limit).
- Inspector smoke: `scripts/inspect-prompt.ts` printed core version/hash, mode,
  wire plan and sections for Agent/Anthropic and redacted JSON for Chat/Google.

## Token budgets

Budgets live in `src/test/evals/budgets.ts` and `src/test/system-prompt.test.ts`.
They are ceilings for the fixed request prefix, set about 10% above measured
values. A deliberate prompt change updates them with a fresh measurement; an
unexplained increase fails the suite.
