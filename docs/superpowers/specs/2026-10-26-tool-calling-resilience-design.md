# Tool-calling resilience and smart usage

## Intent
Reduce tool-call failures and make tool execution safer and more predictable across the swarm and server executors.

## Goals
- Centralize validation, timeout, retry, and error normalization in the existing tool runner.
- Prevent malformed or unavailable tool calls from crashing a run.
- Give the model clearer tool metadata and actionable failure results so it can recover or choose another tool.
- Preserve existing tool implementations and behavior where calls are valid.

## Non-goals
- Replacing the current registry or changing provider/model selection.
- Adding new product tools unrelated to resilience.
- Hiding failures; errors should remain observable and structured.

## Recommended approach
Strengthen the existing `tool-runner.ts` as the single execution boundary, with the registry supplying normalized metadata and the server executor delegating to it. Add:

1. Preflight checks for tool existence, enabled status, argument shape, and cancellation.
2. Bounded retries only for explicitly retryable failures, with timeout and attempt metadata.
3. A stable structured result for success, validation failure, timeout, and execution failure.
4. Defensive sanitization of tool output and error messages before returning them to the model/UI.
5. Lightweight diagnostics around tool name, duration, attempt, and failure category, without logging secrets or full arguments.
6. Focused tests for unknown tools, invalid arguments, retryable/non-retryable failures, timeout, cancellation, and successful calls.

## Alternative approaches considered
- **Patch each tool individually:** smaller local changes, but inconsistent behavior and repeated bugs across tools.
- **Rewrite the server executor:** broad change with higher regression risk and duplicates runner responsibilities.
- **Recommended: harden the shared runner:** one execution policy for all tools, minimal API disruption, and the best path to consistent recovery.

## Constraints and calls
- Use the project’s existing TypeScript/Vitest setup and current tool contracts.
- Do not add a new dependency unless the existing code cannot support the required behavior.
- Keep retries conservative and opt-in/allowlisted to avoid duplicate side effects.
- Validate using the focused resilience test suite, typecheck, and a browser smoke check of the app startup/tool surface.

## Open implementation details
The builder should confirm the exact current tool result/error types and adapt the shared runner without changing public callers unnecessarily.
