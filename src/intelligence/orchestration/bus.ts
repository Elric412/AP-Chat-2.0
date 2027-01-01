/**
 * Agent bus.
 *
 * One in-process bus per scope. It owns the roster and the mailboxes, enforces
 * the family reach rule, and never accepts a sender from the model: `send()`
 * takes the sender id from the runtime, so a child cannot claim to be its
 * parent.
 *
 * Messages are ephemeral, like the sessions they target. Durable reasoning
 * lives in the experience ledger; the bus only coordinates live agents.
 */

import {
  AGENT_MESSAGE_LIMITS,
  type AgentMessage,
  type AgentMessagePreview,
  type AgentReceipt,
  type AgentRoster,
  type AgentRosterEntry,
  type AgentRelationship,
  type AgentSessionRow,
  type DeliveryMode,
  type SendRequest,
} from './types';

export interface AgentBusOptions {
  now?: () => number;
}

function clip(text: string, chars: number): string {
  if (text.length <= chars) return text;
  return `${text.slice(0, Math.max(0, chars - 1))}…`;
}

export class AgentBus {
  private readonly sessions = new Map<string, AgentSessionRow>();
  private readonly mailboxes = new Map<string, AgentMessage[]>();
  private readonly sentAt = new Map<string, number[]>();
  private sequence = 0;
  private readonly now: () => number;

  constructor(options: AgentBusOptions = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  register(input: {
    id: string;
    name?: string;
    parentId?: string | null;
    role?: string;
    firstMessage?: string;
  }): AgentSessionRow {
    // Sessions are per process and a conversation's main session is never
    // closed, so a long-lived tab must not accumulate one row per conversation.
    this.prune();
    const now = this.now();
    const existing = this.sessions.get(input.id);
    const row: AgentSessionRow = {
      id: input.id,
      ...(input.name ? { name: input.name } : {}),
      parentId: input.parentId ?? existing?.parentId ?? null,
      status: 'running',
      activity: 'model',
      ...(input.role ? { role: input.role } : {}),
      messageCount: existing?.messageCount ?? 0,
      ...(input.firstMessage ? { firstMessage: clip(input.firstMessage, 240) } : {}),
      queuedCount: this.mailboxes.get(input.id)?.length ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.sessions.set(input.id, row);
    if (!this.mailboxes.has(input.id)) this.mailboxes.set(input.id, []);
    return row;
  }

  update(
    id: string,
    patch: Partial<Pick<AgentSessionRow, 'status' | 'activity' | 'name' | 'role' | 'parentId' | 'messageCount'>>,
  ): AgentSessionRow | null {
    const existing = this.sessions.get(id);
    if (!existing) return null;
    const next: AgentSessionRow = {
      ...existing,
      ...patch,
      queuedCount: this.mailboxes.get(id)?.length ?? 0,
      updatedAt: this.now(),
    };
    this.sessions.set(id, next);
    return next;
  }

  /** Mark a session as no longer live but keep its row observable. */
  close(id: string): void {
    this.update(id, { status: 'inactive', activity: 'idle' });
  }

  unregister(id: string): void {
    this.eachSession((session) => {
      if (session.parentId === id) {
        this.sessions.set(session.id, { ...session, parentId: null });
      }
    });
    this.sessions.delete(id);
    this.mailboxes.delete(id);
    this.sentAt.delete(id);
  }

  clear(): void {
    this.sessions.clear();
    this.mailboxes.clear();
    this.sentAt.clear();
  }

  get(id: string): AgentSessionRow | null {
    return this.sessions.get(id) ?? null;
  }

  /** Evict the oldest inactive sessions beyond the cap. Active sessions stay. */
  prune(maxSessions = 200): void {
    if (this.sessions.size <= maxSessions) return;
    const inactive = [...this.sessions.values()]
      .filter((session) => session.status === 'inactive')
      .sort((left, right) => left.updatedAt - right.updatedAt);
    for (const session of inactive) {
      if (this.sessions.size <= maxSessions) break;
      this.unregister(session.id);
    }
  }

  /** The one roster: self plus parent, siblings and direct children. */
  roster(selfId: string): AgentRoster | null {
    const current = this.sessions.get(selfId);
    if (!current) return null;
    const agents: AgentRosterEntry[] = [];
    const add = (session: AgentSessionRow, relationship: AgentRelationship) => {
      if (session.id === selfId) return;
      agents.push({ ...session, relationship });
    };
    if (current.parentId) {
      const parent = this.sessions.get(current.parentId);
      if (parent) add(parent, 'parent');
    }
    for (const session of this.sessions.values()) {
      if (session.id === selfId) continue;
      if (session.parentId === selfId) add(session, 'child');
      else if (session.parentId === current.parentId && session.id !== current.id) add(session, 'sibling');
    }
    return {
      current,
      agents: agents
        .sort((left, right) => left.createdAt - right.createdAt)
        .slice(0, AGENT_MESSAGE_LIMITS.roster),
    };
  }

  /** Resolve a target strictly inside the caller's family. */
  resolveTarget(selfId: string, role: AgentRelationship, name?: string): AgentSessionRow | null {
    const roster = this.roster(selfId);
    if (!roster) return null;
    const candidates = roster.agents.filter((agent) => agent.relationship === role);
    if (candidates.length === 0) return null;
    if (role === 'parent') return candidates[0] ?? null;
    if (!name) {
      return candidates.length === 1 ? candidates[0]! : null;
    }
    const needle = name.trim().toLowerCase();
    return (
      candidates.find((agent) => agent.name?.toLowerCase() === needle)
      ?? candidates.find((agent) => agent.id === name)
      ?? null
    );
  }

  send(selfId: string, request: SendRequest): AgentReceipt {
    const at = this.now();
    const from = this.sessions.get(selfId);
    if (!from) {
      return { targetId: '', deliveryStatus: 'queued', at, error: 'unknown sender session' };
    }
    const target = this.resolveTarget(selfId, request.toRole, request.toName);
    if (!target) {
      return {
        targetId: '',
        deliveryStatus: 'queued',
        at,
        error: request.toRole === 'parent'
          ? 'this agent has no parent session'
          : `no unique ${request.toRole} named "${request.toName ?? ''}" is reachable`,
      };
    }
    const body = request.message.trim();
    if (!body) {
      return { targetId: target.id, deliveryStatus: 'queued', at, error: 'empty message' };
    }
    if (body.length > AGENT_MESSAGE_LIMITS.chars) {
      return { targetId: target.id, deliveryStatus: 'queued', at, error: `message exceeds ${AGENT_MESSAGE_LIMITS.chars} characters` };
    }
    if (!this.underRate(selfId, at)) {
      return { targetId: target.id, deliveryStatus: 'queued', at, error: 'rate limit: too many messages per minute' };
    }
    const queue = this.mailboxes.get(target.id) ?? [];
    const pending = queue.filter((message) => message.deliveredAt === null);
    if (pending.length >= AGENT_MESSAGE_LIMITS.pending) {
      return { targetId: target.id, deliveryStatus: 'queued', at, error: 'target inbox is full' };
    }
    const mode: DeliveryMode = request.mode === 'follow_up' ? 'follow_up' : 'steer';
    const message: AgentMessage = {
      id: `msg-${at.toString(36)}-${++this.sequence}`,
      from: selfId,
      fromName: from.name ?? from.id,
      to: target.id,
      body,
      mode,
      queuedAt: at,
      deliveredAt: null,
    };
    queue.push(message);
    // Keep a bounded history so `recent()` can show what was said without
    // letting a mailbox grow for the life of the process.
    const trimmed = queue.slice(-AGENT_MESSAGE_LIMITS.pending * 2);
    this.mailboxes.set(target.id, trimmed);
    this.sessions.set(target.id, {
      ...target,
      queuedCount: pending.length + 1,
      // A queued follow-up means the target has work waiting; an idle target is
      // woken by the message, which is why it counts as delivered.
      status: target.status === 'inactive' ? 'idle' : target.status,
      updatedAt: at,
    });
    return {
      targetId: target.id,
      // A steer message reaches a busy target's context during its run; a
      // follow-up waits for the turn to end. Both are "accepted" immediately.
      deliveryStatus: target.status === 'running' ? 'queued' : 'delivered',
      at,
    };
  }

  sendAll(selfId: string, message: string, mode?: DeliveryMode): AgentReceipt[] {
    const roster = this.roster(selfId);
    if (!roster) return [];
    return roster.agents.map((agent) =>
      this.send(selfId, {
        toRole: agent.relationship,
        ...(agent.name ? { toName: agent.name } : {}),
        message,
        ...(mode ? { mode } : {}),
      }),
    );
  }

  /** Take the messages this agent has not seen yet. */
  drain(selfId: string): AgentMessage[] {
    const queue = this.mailboxes.get(selfId) ?? [];
    const at = this.now();
    const taken = queue.filter((message) => message.deliveredAt === null);
    for (const message of taken) message.deliveredAt = at;
    const self = this.sessions.get(selfId);
    if (self) {
      this.sessions.set(selfId, {
        ...self,
        queuedCount: 0,
        messageCount: self.messageCount + taken.length,
        updatedAt: at,
      });
    }
    return taken;
  }

  queued(selfId: string): number {
    return (this.mailboxes.get(selfId) ?? []).filter((message) => message.deliveredAt === null).length;
  }

  /** Bounded previews of messages sent to or by one family member. */
  recent(targetId: string, limit = 6, maxChars = 800): AgentMessagePreview[] {
    const target = this.sessions.get(targetId);
    if (!target) return [];
    const messages = [
      ...(this.mailboxes.get(targetId) ?? []),
      ...this.eachMailboxMessages().filter((message) => message.from === targetId),
    ]
      .sort((left, right) => left.queuedAt - right.queuedAt)
      .slice(-Math.min(20, Math.max(1, limit)));
    return messages.map((message, index) => ({
      index,
      from: message.from,
      at: message.queuedAt,
      preview: clip(message.body, Math.min(2_000, Math.max(80, maxChars))),
    }));
  }

  private eachMailboxMessages(): AgentMessage[] {
    const all: AgentMessage[] = [];
    for (const queue of this.mailboxes.values()) all.push(...queue);
    return all;
  }

  private eachSession(visit: (session: AgentSessionRow) => void): void {
    for (const session of [...this.sessions.values()]) visit(session);
  }

  private underRate(selfId: string, at: number): boolean {
    const windowStart = at - 60_000;
    const timestamps = (this.sentAt.get(selfId) ?? []).filter((time) => time > windowStart);
    if (timestamps.length >= AGENT_MESSAGE_LIMITS.perMinute) {
      this.sentAt.set(selfId, timestamps);
      return false;
    }
    timestamps.push(at);
    this.sentAt.set(selfId, timestamps);
    return true;
  }
}

/**
 * One bus per process. Sessions are live things, not durable records, so a
 * module singleton is the honest scope: two tabs do not share agents, and a
 * reload ends the conversations it was coordinating.
 */
const buses = new Map<string, AgentBus>();

export function getAgentBus(scope = 'local'): AgentBus {
  const existing = buses.get(scope);
  if (existing) return existing;
  const created = new AgentBus();
  buses.set(scope, created);
  return created;
}

export function resetAgentBus(scope?: string): void {
  if (scope) {
    buses.get(scope)?.clear();
    return;
  }
  buses.clear();
}
