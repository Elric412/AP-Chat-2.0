/**
 * Turns typed while a reply is still streaming.
 *
 * Whirl parks these in its database so a turn survives tab changes. ap-chat's
 * runs are already durable server-side; a queued *turn* only means something
 * while this composer is in use, so the queue is session state: FIFO, in
 * memory, and dropped on reload rather than replayed out of context.
 *
 * `takeNext` pops synchronously through a ref so a drain triggered twice by
 * React re-renders still sends the turn exactly once.
 */

import { useCallback, useRef, useState } from 'react';
import type { AttachmentUpload } from '../lib/attachments';
import type { ComposerGates } from '../lib/composer-gates';

export interface QueuedComposerTurn {
  id: string;
  content: string;
  model: string;
  attachments: AttachmentUpload[];
  gates?: ComposerGates;
}

export interface ComposerQueue {
  items: QueuedComposerTurn[];
  /** Append a turn. Returns false when there is nothing sendable. */
  enqueue: (turn: Omit<QueuedComposerTurn, 'id'>) => boolean;
  remove: (id: string) => void;
  /**
   * Change a queued turn in place. Returns false when the patch would leave
   * nothing sendable (empty text and no attachments).
   */
  update: (id: string, patch: Partial<Omit<QueuedComposerTurn, 'id'>>) => boolean;
  /** Move a turn one place earlier (-1) or later (1). */
  move: (id: string, direction: -1 | 1) => void;
  /** Pop the oldest turn. Synchronous and exactly-once. */
  takeNext: () => QueuedComposerTurn | null;
  clear: () => void;
}

let sequence = 0;

export function useComposerQueue(): ComposerQueue {
  const itemsRef = useRef<QueuedComposerTurn[]>([]);
  const [items, setItems] = useState<QueuedComposerTurn[]>([]);

  const commit = useCallback((next: QueuedComposerTurn[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const enqueue = useCallback(
    (turn: Omit<QueuedComposerTurn, 'id'>) => {
      if (turn.content.trim().length === 0 && turn.attachments.length === 0) return false;
      sequence += 1;
      const id = `queued-${Date.now()}-${sequence}`;
      commit([...itemsRef.current, { ...turn, id }]);
      return true;
    },
    [commit],
  );

  const remove = useCallback(
    (id: string) => {
      commit(itemsRef.current.filter((item) => item.id !== id));
    },
    [commit],
  );

  const update = useCallback(
    (id: string, patch: Partial<Omit<QueuedComposerTurn, 'id'>>) => {
      const index = itemsRef.current.findIndex((item) => item.id === id);
      if (index < 0) return false;
      const current = itemsRef.current[index];
      const next: QueuedComposerTurn = { ...current, ...patch, id: current.id };
      if (next.content.trim().length === 0 && next.attachments.length === 0) return false;
      commit(itemsRef.current.map((item, i) => (i === index ? next : item)));
      return true;
    },
    [commit],
  );

  const move = useCallback(
    (id: string, direction: -1 | 1) => {
      const index = itemsRef.current.findIndex((item) => item.id === id);
      if (index < 0) return;
      const target = index + direction;
      if (target < 0 || target >= itemsRef.current.length) return;
      const next = [...itemsRef.current];
      [next[index], next[target]] = [next[target], next[index]];
      commit(next);
    },
    [commit],
  );

  const takeNext = useCallback(() => {
    const [next, ...rest] = itemsRef.current;
    if (!next) return null;
    commit(rest);
    return next;
  }, [commit]);

  const clear = useCallback(() => commit([]), [commit]);

  return { items, enqueue, remove, update, move, takeNext, clear };
}
