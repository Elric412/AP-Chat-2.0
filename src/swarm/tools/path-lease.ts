/**
 * Path and resource lease registry for concurrent swarm agents.
 * Supports shared read locks, exclusive write locks, directory overlap checks,
 * deadlock-free sorted multi-resource acquisition, and AbortSignal-aware async waits.
 */
import type { AgentId } from '../../types/swarm/ids';

export type LeaseMode = 'read' | 'write';

export interface LeaseAcquired {
  ok: true;
}
export interface LeaseConflict {
  ok: false;
  path: string;
  heldBy: string;
}
export type LeaseResult = LeaseAcquired | LeaseConflict;

interface LockEntry {
  key: string;
  mode: LeaseMode;
  holder: AgentId;
  count: number;
}

interface Waiter {
  keys: Array<{ key: string; mode: LeaseMode }>;
  holder: AgentId;
  resolve: (result: LeaseResult) => void;
  cleanup?: () => void;
}

/** Canonical resource key: no leading slash/sandbox prefix, no traversal. */
export function normalizeResourcePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/');
  const withoutRoot = trimmed.replace(/^\/?sandbox\/?/i, '').replace(/^\/+/, '');
  const parts: string[] = [];
  for (const part of withoutRoot.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join('/');
}

/** True when two normalized paths identify the same node or an ancestor/descendant pair. */
export function pathsOverlap(a: string, b: string): boolean {
  if (a === '*' || b === '*') return true;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export class PathLeaseRegistry {
  private readonly entries = new Map<string, LockEntry[]>();
  private readonly waiters: Waiter[] = [];

  private findConflict(key: string, mode: LeaseMode, agentId: AgentId): AgentId | null {
    for (const [heldKey, list] of this.entries) {
      if (!pathsOverlap(key, heldKey)) continue;
      for (const entry of list) {
        if (entry.holder === agentId) continue;
        if (mode === 'write' || entry.mode === 'write') {
          return entry.holder;
        }
      }
    }
    return null;
  }

  private grant(key: string, mode: LeaseMode, agentId: AgentId): void {
    let list = this.entries.get(key);
    if (!list) {
      list = [];
      this.entries.set(key, list);
    }
    const existing = list.find((e) => e.holder === agentId && e.mode === mode);
    if (existing) {
      existing.count += 1;
      return;
    }
    list.push({ key, mode, holder: agentId, count: 1 });
  }

  private tryAcquireNormalized(
    requests: Array<{ key: string; mode: LeaseMode }>,
    agentId: AgentId,
  ): LeaseResult {
    // Check all locks before granting any so partial acquisition cannot occur.
    for (const req of requests) {
      const conflict = this.findConflict(req.key, req.mode, agentId);
      if (conflict) return { ok: false, path: req.key, heldBy: conflict };
    }
    for (const req of requests) {
      this.grant(req.key, req.mode, agentId);
    }
    return { ok: true };
  }

  tryAcquire(path: string, agentId: AgentId, mode: LeaseMode = 'write'): LeaseResult {
    const key = normalizeResourcePath(path);
    if (!key) return { ok: false, path, heldBy: 'invalid-path' };
    return this.tryAcquireNormalized([{ key, mode }], agentId);
  }

  async acquire(
    path: string,
    agentId: AgentId,
    mode: LeaseMode = 'write',
    signal?: AbortSignal,
  ): Promise<LeaseResult> {
    return this.acquireMany([{ path, mode }], agentId, signal);
  }

  /** Acquire multiple paths atomically in canonical sorted order to prevent deadlocks. */
  async acquireMany(
    locks: Array<{ path: string; mode: LeaseMode }>,
    agentId: AgentId,
    signal?: AbortSignal,
  ): Promise<LeaseResult> {
    if (signal?.aborted) {
      return { ok: false, path: locks[0]?.path ?? '', heldBy: 'aborted' };
    }
    const dedup = new Map<string, LeaseMode>();
    for (const lock of locks) {
      const key = lock.path === '*' ? '*' : normalizeResourcePath(lock.path);
      if (!key) return { ok: false, path: lock.path, heldBy: 'invalid-path' };
      const prev = dedup.get(key);
      if (!prev || (prev === 'read' && lock.mode === 'write')) {
        dedup.set(key, lock.mode);
      }
    }
    const sorted = Array.from(dedup.entries())
      .map(([key, mode]) => ({ key, mode }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    if (sorted.length === 0) return { ok: true };
    const immediate = this.tryAcquireNormalized(sorted, agentId);
    if (immediate.ok) return immediate;

    return new Promise<LeaseResult>((resolve) => {
      const waiter: Waiter = { keys: sorted, holder: agentId, resolve };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve({ ok: false, path: sorted[0]!.key, heldBy: 'aborted' });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      this.waiters.push(waiter);
    });
  }

  private wakeWaiters(): void {
    let i = 0;
    while (i < this.waiters.length) {
      const waiter = this.waiters[i]!;
      const res = this.tryAcquireNormalized(waiter.keys, waiter.holder);
      if (res.ok) {
        this.waiters.splice(i, 1);
        waiter.cleanup?.();
        waiter.resolve(res);
      } else {
        i += 1;
      }
    }
  }

  release(path: string, agentId: AgentId, mode?: LeaseMode): void {
    const key = path === '*' ? '*' : normalizeResourcePath(path);
    const list = this.entries.get(key);
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i]!;
      if (entry.holder === agentId && (!mode || entry.mode === mode)) {
        entry.count -= 1;
        if (entry.count <= 0) list.splice(i, 1);
        break;
      }
    }
    if (list.length === 0) this.entries.delete(key);
    this.wakeWaiters();
  }

  releaseMany(locks: Array<{ path: string; mode?: LeaseMode }>, agentId: AgentId): void {
    for (const lock of locks) {
      const key = lock.path === '*' ? '*' : normalizeResourcePath(lock.path);
      const list = this.entries.get(key);
      if (!list) continue;
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i]!;
        if (entry.holder === agentId && (!lock.mode || entry.mode === lock.mode)) {
          entry.count -= 1;
          if (entry.count <= 0) list.splice(i, 1);
          break;
        }
      }
      if (list.length === 0) this.entries.delete(key);
    }
    this.wakeWaiters();
  }

  releaseAll(agentId: AgentId): void {
    for (const [key, list] of [...this.entries.entries()]) {
      const kept = list.filter((e) => e.holder !== agentId);
      if (kept.length === 0) this.entries.delete(key);
      else this.entries.set(key, kept);
    }
    this.wakeWaiters();
  }

  holder(path: string): AgentId | undefined {
    const key = path === '*' ? '*' : normalizeResourcePath(path);
    const list = this.entries.get(key);
    return list && list.length > 0 ? list[0]!.holder : undefined;
  }

  get activeLeaseCount(): number {
    let count = 0;
    for (const list of this.entries.values()) count += list.length;
    return count;
  }
}
