import type { TokenUsage } from '../adapters';
import type { ProviderId } from '../models';
import type { InferenceParameters } from '../parameters';
import type { ToolResult, WebSearchResult } from '../messages';
import type { StreamMessage } from '../../adapters/types';
import type { AgentId, TaskId, Result } from './ids';
import type { SwarmError } from './errors';
import type { AgentIdentity } from './agent-identity';

export type AgentStatus =
  | 'idle' | 'thinking' | 'calling_tool' | 'awaiting_child'
  | 'done' | 'failed' | 'cancelled';

export interface AgentSpec {
  readonly id: AgentId;
  /** Backward-compatible label; new callers use displayName or identity. */
  name: string;
  /** Distinct organizer-assigned display name. */
  displayName?: string;
  /** Canonical identity when spawned by the orchestrator. */
  identity?: AgentIdentity;
  role: string;
  systemPrompt: string;
  skillId: string | null;
  toolNames: string[];
  model: string;
  provider: ProviderId;
  parameters: InferenceParameters;
}

export interface AgentRuntime {
  readonly spec: AgentSpec;
  readonly taskId: TaskId;
  readonly parentAgentId: AgentId | null;
  readonly depth: number;
  status: AgentStatus;
  contextMessages: StreamMessage[];
  tokenUsage: TokenUsage;
  childAgentIds: AgentId[];
  startedAt: number | null;
  finishedAt: number | null;
}

export interface AgentOutput {
  readonly taskId: TaskId;
  readonly agentId: AgentId;
  text: string;
  tokenUsage: TokenUsage;
  toolResults: ToolResult[];
  citations: WebSearchResult[];
  /** UI files written by this agent, used for swarm-level design outcome verification. */
  designArtifacts?: import('../design-systems').DesignArtifact[];
}

export interface SpawnedChild {
  readonly agentId: AgentId;
  readonly taskId: TaskId;
  readonly output: string;
  /** Organizer-assigned display name for this child. */
  readonly displayName?: string;
}

export type ChildExecutionStatus =
  | 'registered'
  | 'queued'
  | 'initializing'
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface SpawnHandle {
  readonly childExecutionId: string;
  readonly childAgentId: AgentId | null;
  readonly taskId: TaskId;
  readonly parentAgentId: AgentId;
  readonly parentTaskId: TaskId;
  readonly runId: import('./ids').RunId;
  readonly role: string;
  readonly displayName?: string;
  readonly deduped: boolean;
  inspect(): {
    status: ChildExecutionStatus;
    childAgentId: AgentId | null;
    error?: SwarmError;
    output?: string;
    startedAt: number | null;
    finishedAt: number | null;
  };
  join(signal?: AbortSignal): Promise<Result<SpawnedChild, SwarmError>>;
  cancel(reason?: string): void;
}

export interface ISubAgent {
  readonly runtime: AgentRuntime;
  run(signal: AbortSignal): Promise<Result<AgentOutput, SwarmError>>;
  spawnChild(instruction: string, role?: string): Promise<Result<SpawnedChild, SwarmError>>;
  cancel(): void;
}

export const MAX_AGENT_DEPTH = 3 as const;

export const EMPTY_TOKEN_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  cachedTokens: 0,
  totalTokens: 0,
};
