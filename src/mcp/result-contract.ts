/**
 * One result contract for remote (MCP) tool calls.
 *
 * Three outcomes were previously flattened into "throw an Error": a tool that
 * ran and said no, a protocol failure that prevented it from running, and a
 * timeout after the request left the host. They are not the same thing:
 *
 *   - a tool error is a successful round trip with a failing result; retrying
 *     the identical call buys nothing,
 *   - a protocol failure never reached the tool, so it is safe to retry when no
 *     capability was invoked,
 *   - a timeout is unknown. The tool may have run, so a non-idempotent call is
 *     not retried and is not reported as a plain failure.
 *
 * Remote content is data, never instructions; every text returned here is
 * bounded and the caller marks it untrusted.
 */

import type { McpToolCallResult } from './client';

export type McpOutcomeKind = 'ok' | 'tool_error' | 'protocol_error' | 'timeout_unknown';

export interface McpToolOutcome {
  kind: McpOutcomeKind;
  isError: boolean;
  /** Bounded, model-visible text of the result (or of the failure). */
  text: string;
  /** True when repeating the identical call cannot duplicate a side effect. */
  retrySafe: boolean;
  /** True when the tool may have run even though no result arrived. */
  uncertain: boolean;
}

const MAX_TEXT_CHARS = 8_000;

function bound(text: string): string {
  return text.length <= MAX_TEXT_CHARS ? text : `${text.slice(0, MAX_TEXT_CHARS)}\n… [truncated at ${MAX_TEXT_CHARS} characters]`;
}

/** Text parts of an MCP content array, in order, with non-text parts named. */
export function mcpContentText(content: McpToolCallResult['content'] | undefined): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((entry) => {
      if (typeof entry.text === 'string') return entry.text;
      if (entry.type === 'image') return '[image]';
      if (entry.type === 'audio') return '[audio]';
      if (entry.type === 'resource') return '[resource]';
      return `[${typeof entry.type === 'string' ? entry.type : 'content'}]`;
    })
    .filter(Boolean)
    .join('\n');
}

function structuredText(structured: Record<string, unknown> | null): string {
  if (!structured) return '';
  try {
    return JSON.stringify(structured, null, 2);
  } catch {
    return '';
  }
}

/**
 * Normalize a received MCP result. `idempotent` decides whether a repeat is
 * safe; it comes from the tool's own annotations, not from the caller.
 */
export function normalizeMcpToolResult(
  result: McpToolCallResult,
  options: { idempotent?: boolean } = {},
): McpToolOutcome {
  const idempotent = options.idempotent === true;
  const text = mcpContentText(result.content) || structuredText(result.structuredContent);
  if (result.isError) {
    return {
      kind: 'tool_error',
      isError: true,
      text: bound(text || 'The tool reported an error with no detail.'),
      // The tool ran and said no: repeating it identical is not a retry plan.
      retrySafe: false,
      uncertain: false,
    };
  }
  return {
    kind: 'ok',
    isError: false,
    text: bound(text || '(the tool returned no content)'),
    retrySafe: idempotent,
    uncertain: false,
  };
}

function isTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /timed?\s*out|timeout/i.test(message);
}

/**
 * Classify a thrown failure. A timeout after dispatch is `uncertain` unless the
 * tool declares itself idempotent; a protocol failure is retryable only when
 * nothing was invoked, which the caller knows and passes as `dispatched`.
 */
export function classifyMcpFailure(
  error: unknown,
  options: { idempotent?: boolean; dispatched?: boolean } = {},
): McpToolOutcome {
  const idempotent = options.idempotent === true;
  const message = error instanceof Error ? error.message : String(error);
  if (isTimeout(error)) {
    return {
      kind: 'timeout_unknown',
      isError: true,
      text: bound(
        `The tool call did not return in time${idempotent ? '' : ' and may still be running'}. ${
          idempotent
            ? 'It is idempotent, so the same call can be repeated once.'
            : 'Do not repeat it automatically; check the remote state first.'
        }`,
      ),
      retrySafe: idempotent,
      uncertain: !idempotent,
    };
  }
  return {
    kind: 'protocol_error',
    isError: true,
    text: bound(`The MCP server did not complete the call: ${message || 'unknown protocol error'}`),
    retrySafe: options.dispatched !== true,
    uncertain: false,
  };
}
