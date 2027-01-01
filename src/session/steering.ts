/**
 * Steering and follow-up queues (P1 Workstream B).
 *
 * The three user intents are not the same message:
 * - steer   — change direction at the next safe turn boundary;
 * - follow-up — run after the current objective settles;
 * - aside   — a read-only status question that never changes the objective.
 *
 * Delivery is deterministic, idempotent and persisted. An item never moves from
 * `queued` twice; a restored queue never re-delivers what was delivered.
 */

export type QueueKind = 'steer' | 'follow-up' | 'aside';
export type QueueStatus = 'queued' | 'delivered' | 'deferred' | 'cancelled';

export const VALID_QUEUE_STATUS_TRANSITIONS: Readonly<Record<QueueStatus, readonly QueueStatus[]>> = {
  queued: ['deferred', 'delivered', 'cancelled'],
  deferred: ['queued', 'delivered', 'cancelled'],
  delivered: [],
  cancelled: [],
};

export function canTransitionQueueStatus(from: QueueStatus, to: QueueStatus): boolean {
  if (from === to) return true;
  return VALID_QUEUE_STATUS_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface QueueItem {
  readonly id: string;
  readonly kind: QueueKind;
  readonly text: string;
  readonly seq: number;
  readonly status: QueueStatus;
  readonly createdAt: number;
  readonly deliveredAt?: number;
  readonly note?: string;
}

export interface TurnBoundary {
  /** The model/tool batch has stopped; a new instruction is safe to add. */
  readonly atSafeBoundary: boolean;
  /** A non-cancellable or irreversible side effect is in flight. */
  readonly sideEffectInFlight: boolean;
  /** The run has settled its current objective. */
  readonly settled: boolean;
  readonly canAnswerAside: boolean;
}

export interface Delivery {
  readonly item: QueueItem;
  readonly mode: 'interrupt-next-turn' | 'queue-after-settle' | 'read-only-answer';
}

export class SteeringQueue {
  private items: QueueItem[] = [];
  private nextSeq = 1;

  enqueue(input: { id: string; kind: QueueKind; text: string; now?: number }): QueueItem {
    const text = input.text.trim();
    if (!text) throw new Error('A queued message cannot be empty.');
    if (this.items.some((item) => item.id === input.id)) {
      throw new Error(`Queue item ${input.id} already exists.`);
    }
    const item: QueueItem = {
      id: input.id,
      kind: input.kind,
      text,
      seq: this.nextSeq++,
      status: 'queued',
      createdAt: input.now ?? Date.now(),
    };
    this.items.push(item);
    return item;
  }

  cancel(id: string, now = Date.now()): QueueItem | null {
    const item = this.items.find((entry) => entry.id === id);
    if (!item || !canTransitionQueueStatus(item.status, 'cancelled')) return null;
    if (item.status === 'cancelled') return null;
    const cancelled: QueueItem = { ...item, status: 'cancelled', note: 'cancelled by the user', deliveredAt: now };
    this.replace(cancelled);
    return cancelled;
  }

  /** Update text or intent on a pending item without changing its queue position. */
  update(id: string, patch: { text?: string; kind?: QueueKind }): QueueItem | null {
    const item = this.items.find((entry) => entry.id === id);
    if (!item || (item.status !== 'queued' && item.status !== 'deferred')) return null;
    const nextText = patch.text !== undefined ? patch.text.trim() : item.text;
    if (!nextText) return null;
    const nextKind = patch.kind ?? item.kind;
    // A deferred steer switched to another intent is no longer waiting on a side effect.
    const clearDeferred = item.status === 'deferred' && nextKind !== 'steer';
    const updated: QueueItem = {
      ...item,
      text: nextText,
      kind: nextKind,
      status: clearDeferred ? 'queued' : item.status,
      ...(clearDeferred ? { note: undefined } : {}),
    };
    this.replace(updated);
    return updated;
  }

  /** Swap a pending item with its immediate neighbor in pending order. */
  move(id: string, direction: -1 | 1): boolean {
    const pending = this.pending();
    const index = pending.findIndex((item) => item.id === id);
    if (index < 0) return false;
    const target = index + direction;
    if (target < 0 || target >= pending.length) return false;
    const current = pending[index]!;
    const neighbor = pending[target]!;
    this.replace({ ...current, seq: neighbor.seq });
    this.replace({ ...neighbor, seq: current.seq });
    return true;
  }

  /** Reconcile an item's status from an authoritative remote runner without re-delivering. */
  markStatus(id: string, status: QueueStatus, note?: string, now = Date.now()): QueueItem | null {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return null;
    if (!canTransitionQueueStatus(item.status, status)) return item;
    const next: QueueItem = {
      ...item,
      status,
      ...(status === 'delivered' || status === 'cancelled' ? { deliveredAt: item.deliveredAt ?? now } : {}),
      ...(note !== undefined ? { note } : status === 'delivered' ? { note: undefined } : {}),
    };
    this.replace(next);
    return next;
  }

  /** Cancel all pending items, optionally restricted to one kind. */
  clearPending(kind?: QueueKind, now = Date.now()): QueueItem[] {
    const cancelled: QueueItem[] = [];
    for (const item of this.pending(kind)) {
      const next = this.cancel(item.id, now);
      if (next) cancelled.push(next);
    }
    return cancelled;
  }

  /** Undelivered items, in enqueue order. Cancelled items are not returned. */
  pending(kind?: QueueKind): readonly QueueItem[] {
    return this.items
      .filter((item) => item.status === 'queued' || item.status === 'deferred')
      .filter((item) => (kind ? item.kind === kind : true))
      .sort((a, b) => a.seq - b.seq);
  }

  all(): readonly QueueItem[] {
    return [...this.items].sort((a, b) => a.seq - b.seq);
  }

  /**
   * What may be delivered now. Steer waits for a safe boundary with no
   * in-flight side effect; follow-up waits for the objective to settle; aside
   * may be answered read-only at any point the host supports it.
   */
  drain(boundary: TurnBoundary, now = Date.now()): Delivery[] {
    const deliveries: Delivery[] = [];
    for (const item of this.pending()) {
      if (item.kind === 'aside') {
        if (boundary.canAnswerAside) {
          deliveries.push({ item: this.deliver(item, now, 'read-only-answer'), mode: 'read-only-answer' });
        }
        continue;
      }
      if (item.kind === 'steer') {
        if (boundary.atSafeBoundary && !boundary.sideEffectInFlight) {
          deliveries.push({ item: this.deliver(item, now), mode: 'interrupt-next-turn' });
        } else if (boundary.sideEffectInFlight) {
          this.replace({ ...item, status: 'deferred', note: 'waiting for a non-cancellable action to finish' });
        }
        continue;
      }
      if (boundary.settled && boundary.atSafeBoundary) {
        deliveries.push({ item: this.deliver(item, now), mode: 'queue-after-settle' });
      }
    }
    return deliveries;
  }

  snapshot(): readonly QueueItem[] {
    return this.all();
  }

  /** Restore persisted items exactly; already-delivered items stay delivered. */
  restore(items: readonly QueueItem[]): void {
    const byId = new Map<string, QueueItem>();
    for (const item of items) {
      if (!byId.has(item.id)) byId.set(item.id, { ...item });
    }
    this.items = [...byId.values()];
    this.nextSeq = this.items.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
  }

  private deliver(item: QueueItem, now: number, note?: string): QueueItem {
    const delivered: QueueItem = {
      ...item,
      status: 'delivered',
      deliveredAt: now,
      ...(note ? { note } : { note: undefined }),
    };
    this.replace(delivered);
    return delivered;
  }

  private replace(next: QueueItem): void {
    this.items = this.items.map((item) => (item.id === next.id ? next : item));
  }
}

/** Format delivered steering items into a model-visible instruction block. */
export function formatSteeringContext(
  deliveries: ReadonlyArray<Pick<Delivery, 'item' | 'mode'> | { item: { kind: QueueKind; text: string }; mode?: string }>,
  options: { midRun?: boolean } = {},
): string {
  const usable = deliveries.filter((entry) => entry.item.kind !== 'aside' && entry.item.text.trim().length > 0);
  if (usable.length === 0) return '';
  const tags = usable
    .map((entry) => `<steering kind="${entry.item.kind}">${entry.item.text}</steering>`)
    .join('\n');
  if (options.midRun) {
    return [
      '[User steering mid-run — incorporate these instructions for your next step without discarding verified work already completed unless told otherwise:]',
      tags,
    ].join('\n');
  }
  return tags;
}

/** A persistence port; the browser host backs it with the existing session store. */
export interface QueuePersistence {
  save(sessionId: string, items: readonly QueueItem[]): Promise<void>;
  load(sessionId: string): Promise<readonly QueueItem[]>;
}

export async function persistQueue(
  persistence: QueuePersistence,
  sessionId: string,
  queue: SteeringQueue,
): Promise<void> {
  await persistence.save(sessionId, queue.snapshot());
}

/** Restore and return the queue; a missing record is an empty queue. */
export async function restoreQueue(
  persistence: QueuePersistence,
  sessionId: string,
): Promise<SteeringQueue> {
  const queue = new SteeringQueue();
  const stored = await persistence.load(sessionId);
  queue.restore(stored);
  return queue;
}
