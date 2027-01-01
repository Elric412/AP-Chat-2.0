/**
 * Working Set persistence.
 *
 * The Working Set is durable state, separate from prompt formatting. A host
 * supplies a small key/value port: the browser uses localStorage, the run
 * server keeps a process store, and a mission or job can persist the serialised
 * value in its own durable record.
 *
 * A malformed stored value is discarded, never guessed.
 */

import { parseWorkingSet, serializeWorkingSet, type WorkingSet } from './working-set';

export interface WorkingSetStore {
  load(scopeId: string): Promise<WorkingSet | null>;
  save(scopeId: string, state: WorkingSet): Promise<void>;
  remove(scopeId: string): Promise<void>;
}

/** Process store for the server; bounded so one long-lived process cannot grow forever. */
export class MemoryWorkingSetStore implements WorkingSetStore {
  private readonly states = new Map<string, string>();
  constructor(private readonly limit = 500) {}

  async load(scopeId: string): Promise<WorkingSet | null> {
    const raw = this.states.get(scopeId);
    if (raw === undefined) return null;
    try {
      return parseWorkingSet(raw);
    } catch {
      this.states.delete(scopeId);
      return null;
    }
  }

  async save(scopeId: string, state: WorkingSet): Promise<void> {
    this.states.set(scopeId, serializeWorkingSet(state));
    if (this.states.size > this.limit) {
      const oldest = this.states.keys().next().value;
      if (oldest !== undefined) this.states.delete(oldest);
    }
  }

  async remove(scopeId: string): Promise<void> {
    this.states.delete(scopeId);
  }
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** localStorage-backed store; unavailable storage degrades to memory. */
export class BrowserWorkingSetStore implements WorkingSetStore {
  private readonly fallback = new MemoryWorkingSetStore();

  constructor(
    private readonly storage: StorageLike | null = (() => {
      try {
        return typeof localStorage === 'undefined' ? null : localStorage;
      } catch {
        return null;
      }
    })(),
    private readonly prefix = 'ap-context-working-set:',
  ) {}

  async load(scopeId: string): Promise<WorkingSet | null> {
    if (!this.storage) return this.fallback.load(scopeId);
    const raw = this.storage.getItem(`${this.prefix}${scopeId}`);
    if (raw === null) return null;
    try {
      return parseWorkingSet(raw);
    } catch {
      this.storage.removeItem(`${this.prefix}${scopeId}`);
      return null;
    }
  }

  async save(scopeId: string, state: WorkingSet): Promise<void> {
    if (!this.storage) return this.fallback.save(scopeId, state);
    try {
      this.storage.setItem(`${this.prefix}${scopeId}`, serializeWorkingSet(state));
    } catch {
      await this.fallback.save(scopeId, state);
    }
  }

  async remove(scopeId: string): Promise<void> {
    if (!this.storage) return this.fallback.remove(scopeId);
    this.storage.removeItem(`${this.prefix}${scopeId}`);
  }
}

/** Durable-backed store for the server; falls back to memory on errors. */
export class DurableWorkingSetStore implements WorkingSetStore {
  private readonly fallback = new MemoryWorkingSetStore();

  private async store() {
    if (typeof window !== 'undefined') return null;
    try {
      const mod = await import('../server/storage/durable-store');
      return mod.durableStore;
    } catch {
      return null;
    }
  }

  async load(scopeId: string): Promise<WorkingSet | null> {
    try {
      const ds = await this.store();
      if (!ds) return this.fallback.load(scopeId);
      const raw = ds.getWorkingSet(scopeId);
      if (raw === null) return null;
      return parseWorkingSet(raw);
    } catch {
      return this.fallback.load(scopeId);
    }
  }

  async save(scopeId: string, state: WorkingSet): Promise<void> {
    try {
      const ds = await this.store();
      if (!ds) return this.fallback.save(scopeId, state);
      ds.putWorkingSet(scopeId, serializeWorkingSet(state));
    } catch {
      await this.fallback.save(scopeId, state);
    }
  }

  async remove(scopeId: string): Promise<void> {
    try {
      const ds = await this.store();
      if (!ds) return this.fallback.remove(scopeId);
      ds.removeWorkingSet(scopeId);
    } catch {
      await this.fallback.remove(scopeId);
    }
  }
}

export const serverWorkingSets = new DurableWorkingSetStore();
