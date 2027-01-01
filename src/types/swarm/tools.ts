/**
 * Swarm tool contract.
 *
 * The swarm cannot rely on native provider function-calling: adapters here do
 * not forward custom JSON-schema tool definitions, and several providers ignore
 * `response_format: json_object`. Following the tool-system blueprint
 * ("descriptions help the model choose; a text protocol works everywhere"),
 * sub-agents drive tools through a **text protocol** that every model can emit.
 *
 * A sub-agent calls a tool by emitting a fenced block on its own line:
 *
 *   ```tool
 *   {"tool":"run_code","args":{"language":"python","code":"print(2+2)"}}
 *   ```
 *
 * The orchestrator parses the block, authorizes it against the run's granted
 * capabilities, executes it (reusing the existing `executeTool` layer), and
 * feeds an outcome-rich observation back into the agent's context.
 */
import type { TaskId, AgentId, RunId } from './ids';

/** Capability an agent is granted for a run. Conservative by default. */
export type SwarmCapability =
  | 'web_search'   // shared web engine: provider search + safe page reads (read-only network)
  | 'code'         // run_code / run_shell / install_package (sandbox compute)
  | 'files';       // read_file / write_file / list_files (sandbox VFS)

/** Level-1 tool index entry — small, cheap to render into a system prompt. */
export interface SwarmToolInfo {
  name: string;
  /** One-line purpose the model reads when choosing. */
  purpose: string;
  /** When the model should reach for this tool. */
  whenToUse: string;
  /** Compact argument hint (not a full JSON schema — keeps the prompt tight). */
  argsHint: string;
  /** Capability this tool requires; gates availability. */
  capability: SwarmCapability;
  /** Declared side effects (audit + UI). */
  effects: ReadonlyArray<'read' | 'write' | 'network' | 'process'>;
}

/** A tool invocation parsed from a sub-agent's output. */
export interface SwarmToolCall {
  /** Stable id for correlating call → observation. */
  id: string;
  tool: string;
  args: Record<string, unknown>;
  /** The raw block, retained for audit / debugging. */
  raw: string;
}

/** Outcome-rich result fed back to the agent (never silently truncated). */
export interface SwarmToolObservation {
  callId: string;
  tool: string;
  ok: boolean;
  /** Human/LLM-readable summary of what actually happened. */
  summary: string;
  /** True when the summary was truncated; full output lives in the store. */
  truncated: boolean;
  durationMs: number;
  /** Optional structured payload (e.g. search citations) returned by the tool. */
  data?: unknown;
}

/** Context the orchestrator threads into tool execution. */
export interface SwarmToolContext {
  runId: RunId;
  taskId: TaskId;
  agentId: AgentId;
  /** Required for sandbox tools (1:1 with a sandbox session). */
  conversationId: string | null;
  /** Capabilities granted to this agent for this run. */
  capabilities: ReadonlyArray<SwarmCapability>;
  /** Provider API key for tools that need their own LLM call (web_search). */
  apiKey?: string;
  signal: AbortSignal;

}

/** Emitted so the UI/trace can show tool activity per agent. */
export interface SwarmToolEvent {
  agentId: AgentId;
  taskId: TaskId;
  call: SwarmToolCall;
  observation: SwarmToolObservation;
}
