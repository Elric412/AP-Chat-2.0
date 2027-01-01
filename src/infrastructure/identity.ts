/**
 * Canonical identity vocabulary.
 *
 * One user request produces a turn; a turn can produce several runs, retries and
 * subagent runs; a background job outlives the session that started it. These are
 * separate identifiers with separate lifetimes, so they are named separately here
 * and never collapsed into one run id.
 *
 * They stay plain string aliases on purpose: existing stores and routes already
 * pass strings across module boundaries, and a nominal brand would force casts at
 * every edge instead of adding a real guarantee.
 */

export type TenantId = string;
export type AgentProfileId = string;
export type ConversationId = string;
export type SessionId = string;
export type TurnId = string;
export type RunId = string;
export type AttemptId = string;
export type JobId = string;
export type WorkspaceId = string;
export type EventId = string;
export type ArtifactId = string;
export type RevisionId = string;
export type AutomationId = string;
export type CheckpointId = string;

/** Identifiers that locate an execution inside its ownership chain. */
export interface ExecutionIdentity {
  readonly tenantId: TenantId;
  readonly agentProfileId?: AgentProfileId;
  readonly conversationId?: ConversationId;
  readonly sessionId?: SessionId;
  readonly turnId?: TurnId;
  readonly runId?: RunId;
  readonly attemptId?: AttemptId;
  readonly jobId?: JobId;
  readonly workspaceId?: WorkspaceId;
  readonly automationId?: AutomationId;
}

/**
 * Which identifiers must be present for a scope to be addressable.
 *
 * An event or record without its owner is not "unknown" — it cannot be routed,
 * ordered or authorized. Callers check this before persisting rather than
 * defaulting a missing id to a placeholder tenant.
 */
export const IDENTITY_REQUIREMENTS: Readonly<Record<string, readonly (keyof ExecutionIdentity)[]>> = {
  tenant: ['tenantId'],
  agent: ['tenantId', 'agentProfileId'],
  conversation: ['tenantId', 'conversationId'],
  turn: ['tenantId', 'conversationId', 'turnId'],
  run: ['tenantId', 'conversationId', 'turnId', 'runId'],
  attempt: ['tenantId', 'conversationId', 'turnId', 'runId', 'attemptId'],
  job: ['tenantId', 'jobId'],
  workspace: ['tenantId', 'workspaceId'],
  automation: ['tenantId', 'automationId'],
};

export type IdentityLevel = keyof typeof IDENTITY_REQUIREMENTS;

export function missingIdentityFields(level: IdentityLevel, identity: ExecutionIdentity): string[] {
  return IDENTITY_REQUIREMENTS[level].filter((field) => {
    const value = identity[field];
    return typeof value !== 'string' || value.trim().length === 0;
  });
}

export function hasRequiredIdentity(level: IdentityLevel, identity: ExecutionIdentity): boolean {
  return missingIdentityFields(level, identity).length === 0;
}

/**
 * The ordering stream an event belongs to: the conversation when there is one,
 * otherwise the agent, otherwise the tenant.
 */
export function streamIdForIdentity(identity: ExecutionIdentity): string {
  if (identity.conversationId) return `conversation:${identity.conversationId}`;
  if (identity.agentProfileId) return `agent:${identity.agentProfileId}`;
  return `tenant:${identity.tenantId}`;
}
