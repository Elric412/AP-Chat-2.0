/**
 * Agent tool catalog — wraps the sandbox tool definitions as AgentTools whose
 * executors route through the app's existing tool-executor, and decides
 * whether the current provider/model supports NATIVE function calling.
 *
 * Native calling is the fix for the `<tool_call>` text-dump: when the model
 * receives REAL schemas it emits structured calls, so it never has to (and
 * never should) invent a protocol. Only providers with no function-calling
 * API fall back to the strict tagged-text protocol.
 */

import type { ToolCall, ToolResult } from '../types/messages';
import type { AgentTool, AgentContext } from './types';
import { SANDBOX_TOOL_DEFINITIONS } from '../sandbox/tools';
import { executeTool } from '../engine/tool-executor';
export {
  supportsNativeTools,
  supportsNativeToolsFor,
  toolProtocolFor,
  type ToolProtocol,
  type ToolProtocolSubject,
} from './tool-protocol';

/**
 * Build the AgentTools the chat agent loop may use. Currently the sandbox
 * toolset (gated by the user's sandboxEnabled preference at the call site).
 * Executors delegate to `executeTool` so behavior, artifact promotion, and
 * Canvas wiring stay identical to the rest of the app.
 */
export function buildChatAgentTools(conversationId: string): AgentTool[] {
  return SANDBOX_TOOL_DEFINITIONS.map((def) => ({
    definition: def,
    execute: async (call: ToolCall, ctx: AgentContext): Promise<ToolResult> => {
      const convId = ctx.conversationId ?? conversationId;
      return executeTool(call, convId);
    },
  }));
}
