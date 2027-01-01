# Provider compatibility: instruction serialization

AP-Chat is BYOK and provider-agnostic. Every adapter receives the same
`StreamMessage[]` where the canonical core prompt is a `role: 'system'` message.
[`src/adapters/system-instructions.ts`](../src/adapters/system-instructions.ts)
is the one place that decides how system instructions travel on the wire for
each provider family. Adapters never hold prompt text and never silently drop a
system message.

## Serialization matrix

| Provider family | Adapter | Wire field | Multiple system messages | Notes |
|---|---|---|---|---|
| OpenAI (`openai`) | `src/adapters/openai/adapter.ts` | Chat Completions `messages[0]` with `role: 'system'` | Merged into one leading system message | This adapter uses Chat Completions. The Responses API `instructions` field and `developer` role are not used. |
| OpenAI-compatible (`mistral`, `groq`, `together`, `ollama`, `kimi`, `openrouter`, `opencode`) | `src/adapters/openai-compat/create-adapter.ts` | `messages[0]` with `role: 'system'` | Merged into one leading system message | Compatible servers vary in system/developer handling, so the adapter sends one standard `system` message and never assumes `developer`. |
| Anthropic (`anthropic`) | `src/adapters/anthropic/adapter.ts` | Top-level `system` parameter; system messages removed from `messages` | All system blocks joined in order with blank lines | Explicit cache breakpoints are applied by `src/engine/prompt-cache.ts` (tools + system). |
| Google Gemini (`google`) | `src/adapters/google/adapter.ts` | `systemInstruction.parts[0].text`; only user/model turns in `contents` | All system blocks joined in order | Thinking signatures and function-response sequencing are unchanged. |
| Cohere (`cohere`) | `src/adapters/cohere/adapter.ts` | Chat v2 `messages[0]` with `role: 'system'` | Merged into one leading system message | Uses string content for the merged message. |

The exact per-provider plan (`field`, `role`, `supportsDeveloperRole`,
`multipleSystemMessages`, compatibility note) is returned by
`instructionPlanFor(providerId)`. `describeInstructionDelivery(providerId,
systemText)` reports field, role, characters, estimated tokens, whether the
provider transform applies (`transformed`), `dropped: false`, and the
compatibility note for diagnostics and tests.

Default for an unregistered provider id: OpenAI-compatible plan (one leading
`system` message), never a silent drop and never a `developer` role assumption.

## What is verified

Verified in this repository on 2026-12-24 with offline tests (no live provider
calls):

- `src/test/core-prompt-provider.test.ts`:
  - Plan selection and delivery description for OpenAI, Anthropic, Google,
    Cohere and OpenAI-compatible providers.
  - `normalizeSystemInstructions` joins all system blocks for Anthropic and
    Google and merges them into one message (kept where the first system message
    sat, leading for normal adapter input) for OpenAI, Cohere and OpenAI-compatible
    providers, without mutating the input array.
  - Wire request bodies captured with a stubbed `fetch` for `openai`, `anthropic`,
    `google`, `cohere`, `mistral` and `groq` show the composed core prompt and a
    second system block delivered in the expected field with no system entries
    left in Anthropic messages or Gemini contents.
  - Anthropic tool schemas remain in the API `tools` field and are not placed in
    the system prompt.
- `src/test/prompt-cache.test.ts`: Anthropic request body, cache breakpoint
  shape, and stable system prefix.
- `src/test/provider-streaming-conformance.test.ts`: all eleven adapters expose
  a stable `providerId` and streaming interface.
- `src/test/evals/golden.test.ts`, `system-prompt.test.ts`,
  `src/test/evals/core-prompt.test.ts`: prompt versions and fixtures pass.

## What is not verified

These are NOT claimed as live-verified:

- No live API request was sent to any provider during this integration (no
  provider credentials or external network calls in this environment). Delivery
  is verified at the wire-body level with stubbed transport and against the
  adapters' current request code, not against live provider responses.
- Universal provider compatibility is not claimed. Providers not listed above
  are not supported by the current adapter registry.
- OpenAI Responses API (`instructions`, `developer` role) is not used by the
  current OpenAI adapter; only Chat Completions is wired.
- Actual runtime drop/transform behavior of third-party OpenAI-compatible
  servers (for example Ollama, OpenRouter or Kimi routing layers) is not
  measured. The adapter uses the most widely accepted form (one leading `system`
  message) and reports `transformed: false` because no transformation is applied
  to the text.
- Long-context truncation, provider-side prompt caching behavior, structured
  output and multimodal handling were not exercised against live endpoints as
  part of this change.

## Live verification procedure

When provider keys are available, run the existing opt-in smoke probe:

```
npm run test:smoke   # RUN_PROVIDER_SMOKE=1 vitest run src/test/provider-smoke.test.ts
```

For each supported provider and at least one model from each family, confirm:

1. Core prompt delivery: the response reflects a core behavioural rule, and the
   request captured in trace/log shows the core prompt in the expected field.
2. System/developer role handling and multiple system blocks.
3. Mode overlays for Research, Agent and Swarm.
4. Native tool calling with schemas in the API tools field; streaming still
   yields normalized events.
5. Structured output / JSON mode, reasoning-effort settings and model-specific
   parameters.
6. Memory, skill and design-system context delivered on the turn layer.
7. Multimodal attachments and long-context requests within model limits.
8. Token limits and prompt-cache behavior (prefix reuse where supported).

Record provider, model, prompt version/hash, request field observed and result
in `.agent-work/core-prompt/VALIDATION.md`. Until a provider is probed live,
describe its compatibility as "wire-shape verified offline, live not verified".

## Preserving provider features

Prompt integration does not change:

- Tool calling: schemas remain in each provider's tools field, and
  `toolChoice: 'none'` / `'auto'` handling stays in the adapters.
- Streaming, message continuation, native function-call replay and thought
  signatures (Gemini/Anthropic replay paths untouched).
- Structured output / JSON mode and model-specific parameters.
- Multimodal attachments (content parts pass through normalization; only
  `role: 'system'` messages are joined or merged).
- Prompt caching: the composer's stable prefix and `prompt-cache.ts` breakpoints
  are preserved; volatile facts stay on the turn layer when `datePlacement:
  'turn'` is used.
- BYOK: adapters receive the same `apiKey` and request shape as before; no
  provider identity or key handling changed.
