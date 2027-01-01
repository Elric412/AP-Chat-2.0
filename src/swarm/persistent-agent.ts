/**
 * Persistent sub-agents.
 *
 * A sub-agent keeps its own identity, depth, parent link, status and an inbox
 * across multiple messages, so a parent can delegate and later send follow-ups
 * instead of starting a fresh one-shot. Depth is capped to prevent runaway
 * recursion.
 */

export type AgentStatus = "idle" | "running" | "waiting" | "completed" | "failed" | "cancelled";

export const VALID_PERSISTENT_AGENT_TRANSITIONS: Readonly<Record<AgentStatus, readonly AgentStatus[]>> = {
  idle: ["running", "waiting", "completed", "failed", "cancelled"],
  running: ["waiting", "completed", "failed", "cancelled"],
  waiting: ["running", "completed", "failed", "cancelled"],
  completed: ["running"],
  failed: ["running"],
  cancelled: [],
};

export function canTransitionPersistentAgent(from: AgentStatus, to: AgentStatus): boolean {
  if (from === to) return true;
  return VALID_PERSISTENT_AGENT_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface AgentMessage {
  from: string;
  to: string;
  content: string;
  timestamp: string;
}

export interface PersistentAgentOptions {
  id: string;
  parentId?: string;
  depth?: number;
  maxDepth?: number;
}

export class PersistentAgent {
  readonly id: string;
  readonly parentId: string | undefined;
  readonly depth: number;
  readonly maxDepth: number;
  status: AgentStatus = "idle";
  private inbox: AgentMessage[] = [];
  private children: PersistentAgent[] = [];

  constructor(options: PersistentAgentOptions) {
    this.id = options.id;
    this.parentId = options.parentId;
    this.depth = options.depth ?? 0;
    this.maxDepth = options.maxDepth ?? 4;
    if (this.depth > this.maxDepth) {
      throw new Error(`agent depth ${this.depth} exceeds max ${this.maxDepth}`);
    }
  }

  canSpawn(): boolean {
    return this.depth < this.maxDepth;
  }

  spawn(childId: string): PersistentAgent {
    if (!this.canSpawn()) throw new Error(`agent ${this.id} cannot spawn: depth cap`);
    const child = new PersistentAgent({
      id: childId,
      parentId: this.id,
      depth: this.depth + 1,
      maxDepth: this.maxDepth,
    });
    this.children.push(child);
    return child;
  }

  childrenOf(): readonly PersistentAgent[] {
    return this.children;
  }

  send(message: Omit<AgentMessage, "timestamp">): void {
    this.inbox.push({ ...message, timestamp: new Date().toISOString() });
  }

  drainInbox(): AgentMessage[] {
    const out = [...this.inbox];
    this.inbox = [];
    return out;
  }

  inboxSize(): number {
    return this.inbox.length;
  }

  mark(status: AgentStatus): boolean {
    if (!canTransitionPersistentAgent(this.status, status)) return false;
    this.status = status;
    return true;
  }
}