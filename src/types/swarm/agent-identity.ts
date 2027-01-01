import type { AgentId, TaskId } from './ids';

/** Where an agent display name came from. */
export type AgentNamingSource =
  | 'planner'
  | 'delegation'
  | 'orchestrator'
  | 'checkpoint'
  | 'legacy';

/** How the proposed name was handled by the orchestrator allocator. */
export type AgentNamingOutcome = 'accepted' | 'normalized' | 'fallback';

/** Durable name assignment stored on a task node and in events. */
export interface AgentNameAssignment {
  displayName: string;
  source: AgentNamingSource;
  outcome: AgentNamingOutcome;
  /** The raw name proposed by a planner or parent agent, when present. */
  proposedName?: string;
  /** Why a proposal was not accepted as-is. */
  fallbackReason?: string;
  assignedAt: number;
}

/** Canonical identity for one spawned sub-agent. */
export interface AgentIdentity {
  readonly id: AgentId;
  readonly displayName: string;
  readonly role: string;
  readonly taskTitle: string;
  readonly taskDescription: string;
  readonly parentAgentId: AgentId | null;
  readonly parentTaskId: TaskId | null;
  readonly depth: number;
  readonly namingSource: AgentNamingSource;
  readonly namingOutcome: AgentNamingOutcome;
  readonly proposedName?: string;
  readonly fallbackReason?: string;
  readonly assignedAt: number;
}
