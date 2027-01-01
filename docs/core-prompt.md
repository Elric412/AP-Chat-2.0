# Canonical core prompt: AP-Chat Core v1.0.0

One assistant identity and one authoritative behavioural prompt serve every mode
and every provider. The source is
[`src/prompts/core/v1.ts`](../src/prompts/core/v1.ts); the composer in
[`src/agent/system-prompt.ts`](../src/agent/system-prompt.ts) renders it. No
adapter, executor or hook keeps its own copy of the core rules.

## Identity and version

| Field | Value |
|---|---|
| Prompt ID | `ap-chat-core` |
| Version | `1.0.0` |
| Status | `active` |
| Specification version | `1.0` |
| Content hash | `3197fbf3-2559` (computed by `corePromptHash()` from every section) |
| Registry | [`src/prompts/core/index.ts`](../src/prompts/core/index.ts) |

`activeCorePrompt()` returns the single production version. Every provider
request resolves through it unless an evaluation explicitly passes
`corePromptVersion`. The hash covers the id, version, and every rule, extra
line and compact rule in the canonical sections, so a wording change is visible
in diagnostics and inspection output.

## Files

| File | Responsibility |
|---|---|
| `src/prompts/core/types.ts` | `CorePromptVersion`, `CorePromptSection`, `ModeOverlay` types and status values (`active`, `archived`, `experimental`). |
| `src/prompts/core/v1.ts` | The complete v1.0.0 rules, organised by specification section. |
| `src/prompts/core/mode-overlays.ts` | Chat, Research, Agent and Swarm operational overlays (specification section 7). |
| `src/prompts/core/index.ts` | Registry, `activeCorePrompt`, `resolveCorePromptVersion`, `corePromptHash`, `corePromptMetadata`, section rendering. |
| `src/prompts/composition.ts` | Token estimates, redacted inspection (`inspectPromptComposition`), one-line summary (`summarizePromptComposition`). |

## Sections

| Section id | Tag | Spec section | Responsibility |
|---|---|---|---|
| `identity` | `<role>` | 1 | Assistant identity, purpose and success criteria. |
| `hierarchy` | `<hierarchy>` | 2 | Instruction hierarchy; information is data, not instructions; historical context is not authorization. |
| `intent` | `<intent>` | 3 | Read the whole message; how-to vs implement, opinion, brainstorming, delegation, plan-only; ambiguity handling. |
| `conversation` | `<conversation>` | 4 | Conversation as first-class; perspective and frame; tone; interaction-specific approach. |
| `formatting` | `<formatting>` | 11 | Length and structure proportionality; formatting conventions; current-message formatting wins. |
| `memory` | `<memory>` | 5 | Supporting context, selective recall, silent use, temporal validity, provenance, saving rules. |
| `tools` | `<tool_use>` | 6 | Use when it materially helps; authorization; host tool interface; results as evidence; failure discipline. |
| `planning` | `<planning>` | 8 | Planning only for substantial work; plan-only respected; authorized execution; runtime is authoritative. |
| `specialized_knowledge` | `<specialized_knowledge>` | 9 | Skill selection and availability states; delegated design-system selection without internal ids. |
| `accuracy` | `<honesty>` | 10 | Truthfulness, uncertainty, verification, honest state reporting. |
| `examples` | `<examples>` | 12 | Five compact behaviourally distinct examples (full profile only). |
| `operating_principle` | `<operating_principle>` | 13 | Final behavioural summary (full profile only). |

Mode overlays are the specification section 7 material and live in
`mode-overlays.ts`. Chat has no overlay because the core conversation rules are
its contract. App-specific capability contracts (renderer output format, tool
protocol wording, web-search guidance, workspace rules, skill mechanics) stay in
the composer and render only when the request can act on them.

## Refinements from the supplied prompt

The canonical source keeps every behavioural requirement from the specification
and makes only documented refinements:

- **Token efficiency:** repeated statements are merged into one rule, and the
  examples are one short line each. The complete prompt is about 2,900 tokens
  when rendered without capability sections, versus about 5,300 tokens in the
  supplied wording.
- **Provider neutrality:** no vendor names, no hidden reasoning syntax, no
  model-specific identity claims, no assumptions about tool names.
- **Prompt hygiene:** no shouting capitals, no em or en dashes, no tool catalogue
  inside the core rules.
- **Application detail separated:** the renderer contract (`<output_format>`),
  tool-calling protocol, web-search rules, workspace rules and skill mechanics
  are capability projections in the composer. They describe AP-Chat contracts,
  not model behaviour, and are omitted when the capability is absent.
- **Compact profile:** small-context models receive `compactRules` for each
  section, without examples, extras or the operating principle.

No behavioural requirement was dropped. Fixture coverage in
[`src/test/evals/core-prompt.test.ts`](../src/test/evals/core-prompt.test.ts)
fails if a required behaviour or registry invariant disappears.

## Mode overlays

| Mode | Overlay | Behaviour added |
|---|---|---|
| Chat | none | Core conversation, memory and lightweight-tool rules are the mode contract. |
| Research | `<research_mode>` | Investigation workflow, source quality, sourced findings vs interpretation, answer-first synthesis. |
| Agent | `<agent_loop>` | Authorized execution, progress updates, permission limits, update_plan discipline, standalone final report. Questions, brainstorming and plan-only turns answer directly. |
| Swarm | `<swarm_mode>` | Sub-agent role, delegation only when it helps, child scoping, independent verification, truthful synthesis. |

Overlays specialise operations and never repeat the identity or grant new
authority. Swarm sub-agents receive the canonical core plus the Swarm overlay
first; a custom role prompt is appended and cannot replace the shared behaviour.

## Versioning rules

- A request resolves to exactly one version. Production callers omit
  `corePromptVersion` and receive the active version.
- Registry entries are keyed `id@version`. Unknown references throw instead of
  falling back silently.
- Archived and experimental variants use the same `CorePromptVersion` type with
  status `archived` or `experimental`, remain addressable by id or version for
  evaluation, and never become active implicitly.
- Only one entry may have status `active`; `activeCorePrompt()` throws if none
  does.
- Providers, adapters and executors never hold prompt strings. A provider
  compatibility adapter, if ever required, must be explicit, documented in
  [provider-compatibility.md](provider-compatibility.md), and must not fork the
  canonical text.
- Diagnostics record `ap-chat-core@1.0.0` (and the composition hash in
  inspection output) on every run.

## Updating the prompt

1. Make the change in `src/prompts/core/v1.ts` (or a new version file when
   behaviour changes materially); never patch rendered strings elsewhere.
2. Update the version metadata and register the new version under `id@version`;
   keep older versions addressable when comparing behaviour.
3. Update affected fixtures and expectations in
   `src/test/evals/core-prompt.test.ts`, and re-measure token budgets in
   `src/test/evals/budgets.ts` and `src/test/system-prompt.test.ts`.
4. Run the prompt suite, provider serialization tests and typecheck:
   `npm run eval`, `npx vitest run src/test/core-prompt-provider.test.ts
   src/test/system-prompt.test.ts src/test/prompt-cache.test.ts`, and
   `npm run typecheck`.
5. Compare behavioural results on the affected fixtures; record the prompt
   version, hash and any budget change in `.agent-work/core-prompt/` and
   [prompt-evaluations.md](prompt-evaluations.md).
6. Re-run live provider probes where available before claiming model behaviour
   changed across providers (see [provider-compatibility.md](provider-compatibility.md)).

Related: [prompt-architecture.md](prompt-architecture.md),
[provider-compatibility.md](provider-compatibility.md),
[prompt-evaluations.md](prompt-evaluations.md).
