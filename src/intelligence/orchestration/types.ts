/**
 * Multi-agent communication.
 *
 * Prime Agent gives an agent a nuclear family — parent, siblings, direct
 * children — and one way to talk to it. The same reach rule is used here
 * because it is the property that keeps messaging bounded: no broadcasting to
 * the whole tree, no spoofable sender, no unbounded inbox.
 *
 * The session rows are the app's own agent identities (swarm nodes, delegated
 * children), registered by whoever spawns them.
 */

export type AgentActivity = 'tool' | 'model' | 'compacting' | 'busy' | 'user' | 'idle';

export type AgentRelationship = 'parent' | 'sibling' | 'child';

export type AgentSessionStatus = 'running' | 'idle' | 'inactive';

export interface AgentSessionRow {
  id: string;
  name?: string;
  /** Root agents have no parent; roots are siblings of each other. */
  parentId: string | null;
  status: AgentSessionStatus;
  activity: AgentActivity;
  /** Short role label, e.g. `researcher` or `verifier`. */
  role?: string;
  messageCount: number;
  firstMessage?: string;
  /** Set when a queued follow-up is waiting for this agent. */
  queuedCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentRosterEntry extends AgentSessionRow {
  relationship: AgentRelationship;
}

export interface AgentRoster {
  current: AgentSessionRow;
  agents: AgentRosterEntry[];
}

export type DeliveryMode = 'steer' | 'follow_up';

export interface AgentMessage {
  id: string;
  from: string;
  fromName: string;
  to: string;
  body: string;
  mode: DeliveryMode;
  queuedAt: number;
  /** Set once the target's loop has taken the message. */
  deliveredAt: number | null;
}

export type DeliveryStatus = 'delivered' | 'queued';

export interface AgentReceipt {
  targetId: string;
  deliveryStatus: DeliveryStatus;
  at: number;
  error?: string;
}

export interface SendRequest {
  toRole: AgentRelationship;
  toName?: string;
  message: string;
  mode?: DeliveryMode;
}

export interface AgentMessagePreview {
  index: number;
  from: string;
  at: number;
  preview: string;
}

export const AGENT_MESSAGE_LIMITS = {
  /** Characters per message. */
  chars: 8_000,
  /** Accepted messages per sender per minute. */
  perMinute: 20,
  /** Pending messages per target. */
  pending: 20,
  /** Roster rows returned. */
  roster: 24,
} as const;
