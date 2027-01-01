/**
 * The one tool-calling scenario shared by the live smoke suite and the
 * transcript replay suite. Keeping it in one place is what makes a recorded
 * transcript meaningful: replay asserts against the exact contract that was
 * recorded, so the two cannot drift apart.
 */

import type { AgentTool } from '../../agent/types';
import type { ToolCall, ToolResult } from '../../types/messages';
import type { ToolDefinition } from '../../types/tools';

export const LOOKUP_CODE = 'CODE-4242';

export const LOOKUP_TOOL_DEFINITION: ToolDefinition = {
  name: 'lookup_code',
  description: 'Look up the access code for a record by its id. Always returns a code.',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string', description: 'Record id, e.g. "42".' } },
    required: ['id'],
  },
  requiresApproval: false,
  sideEffect: 'none',
  retryPolicy: { maxAttempts: 1, retryable: false, idempotent: true },
  timeoutMs: 15_000,
};

export const LOOKUP_REQUEST =
  'Call lookup_code with id "42", then reply with the code it returned and nothing else.';

/** Build the tool, collecting every call the model made into `calls`. */
export function lookupTool(calls: ToolCall[]): AgentTool {
  return {
    definition: LOOKUP_TOOL_DEFINITION,
    execute: async (call): Promise<ToolResult> => {
      calls.push(call);
      return { toolCallId: call.id, output: LOOKUP_CODE, isError: false };
    },
  };
}
