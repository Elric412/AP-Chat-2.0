/**
 * Local file backend.
 *
 * Crash-safe for a single process on a single machine: every mutation is
 * serialized through one queue and committed by writing a temporary file,
 * fsyncing it, then atomically renaming it over the snapshot. It does NOT
 * provide cross-instance concurrency, and its capabilities say so.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  PersistenceConflictError,
  type AppendEventInput,
  type ClaimJobInput,
  type JobCompletionInput,
  type PersistedJob,
  type PersistedRunEvent,
  type PersistenceCapabilities,
  type PersistenceStore,
  type RecordWriteOptions,
  type RunWriteOptions,
  type StoredRecord,
  type StoredRun,
} from './types';

const SCHEMA_VERSION = 1;

interface LocalState {
  schemaVersion: number;
  records: Record<string, StoredRecord>;
  runs: Record<string, StoredRun>;
  events: Record<string, PersistedRunEvent[]>;
  jobs: Record<string, PersistedJob>;
}

function emptyState(): LocalState {
  return { schemaVersion: SCHEMA_VERSION, records: {}, runs: {}, events: {}, jobs: {} };
}

function recordKey(collection: string, tenantId: string, id: string): string {
  return `${collection}\u0000${tenantId}\u0000${id}`;
}

function runKey(tenantId: string, id: string): string {
  return `${tenantId}\u0000${id}`;
}

export class LocalFilePersistenceStore implements PersistenceStore {
  readonly kind = 'local_file' as const;
  private state: LocalState = emptyState();
  private loaded = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly filePath: string;

  constructor(private readonly directory: string, private readonly durableWrites = true) {
    this.filePath = path.join(directory, 'authoritative-state.json');
  }

  capabilities(): PersistenceCapabilities {
    return {
      backend: 'local_file',
      durable: this.durableWrites,
      // Another process does not observe this file's writes in memory; it can
      // only read a snapshot after a commit. No shared concurrency control.
      crossInstance: false,
      transactional: false,
      optimisticConcurrency: true,
      atomicJobClaim: true,
      monotonicEventSequence: true,
      notes: this.durableWrites
        ? 'Single-instance file-backed store with atomic snapshot replacement and fsync. Suitable for local and single-instance deployments only.'
        : 'Ephemeral file-backed store in a temporary directory. State is lost when the instance is recycled; never use for authoritative production data.',
    };
  }

  async init(): Promise<void> {
    if (this.loaded) return;
    await fs.mkdir(this.directory, { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LocalState>;
      if (parsed.schemaVersion !== SCHEMA_VERSION) {
        throw new Error(`Unsupported local persistence schema version: ${String(parsed.schemaVersion)}`);
      }
      this.state = {
        schemaVersion: SCHEMA_VERSION,
        records: parsed.records ?? {},
        runs: parsed.runs ?? {},
        events: parsed.events ?? {},
        jobs: parsed.jobs ?? {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = emptyState();
      await this.commit();
    }
    this.loaded = true;
  }

  async close(): Promise<void> {
    await this.queue;
  }

  private async commit(): Promise<void> {
    const serialized = JSON.stringify(this.state);
    const temp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const handle = await fs.open(temp, 'w');
    try {
      await handle.writeFile(serialized, 'utf8');
      // fsync before rename so a crash cannot leave a renamed empty file.
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, this.filePath);
  }

  private exclusive<T>(task: () => Promise<T> | T): Promise<T> {
    const result = this.queue.then(async () => {
      if (!this.loaded) await this.init();
      return task();
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async mutate<T>(task: () => T): Promise<T> {
    return this.exclusive(async () => {
      const result = task();
      await this.commit();
      return result;
    });
  }

  get(collection: string, id: string, tenantId: string): Promise<StoredRecord | null> {
    return this.exclusive(() => this.state.records[recordKey(collection, tenantId, id)] ?? null);
  }

  list(collection: string, tenantId: string): Promise<StoredRecord[]> {
    return this.exclusive(() => Object.values(this.state.records)
      .filter((record) => record.collection === collection && record.tenantId === tenantId)
      .sort((left, right) => left.id.localeCompare(right.id)));
  }

  put(
    collection: string,
    id: string,
    value: Record<string, unknown>,
    tenantId: string,
    options: RecordWriteOptions = {},
  ): Promise<StoredRecord> {
    return this.mutate(() => {
      const key = recordKey(collection, tenantId, id);
      const current = this.state.records[key];
      if (options.expectedVersion !== undefined && (current?.version ?? 0) !== options.expectedVersion) {
        throw new PersistenceConflictError(
          `Version conflict writing ${collection}/${id}: expected ${options.expectedVersion}, found ${current?.version ?? 0}.`,
        );
      }
      const next: StoredRecord = {
        collection,
        id,
        tenantId,
        value,
        version: (current?.version ?? 0) + 1,
        updatedAt: options.now ?? Date.now(),
      };
      this.state.records[key] = next;
      return next;
    });
  }

  delete(collection: string, id: string, tenantId: string, expectedVersion?: number): Promise<boolean> {
    return this.mutate(() => {
      const key = recordKey(collection, tenantId, id);
      const current = this.state.records[key];
      if (!current) return false;
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new PersistenceConflictError(`Version conflict deleting ${collection}/${id}.`);
      }
      delete this.state.records[key];
      return true;
    });
  }

  putRun(id: string, value: Record<string, unknown>, tenantId: string, options: RunWriteOptions = {}): Promise<StoredRun> {
    return this.mutate(() => {
      const key = runKey(tenantId, id);
      const current = this.state.runs[key];
      if (options.expectedVersion !== undefined && (current?.version ?? 0) !== options.expectedVersion) {
        throw new PersistenceConflictError(`Version conflict writing run ${id}.`);
      }
      const next: StoredRun = {
        id,
        tenantId,
        value,
        version: (current?.version ?? 0) + 1,
        updatedAt: options.now ?? Date.now(),
      };
      this.state.runs[key] = next;
      return next;
    });
  }

  getRun(id: string, tenantId: string): Promise<StoredRun | null> {
    return this.exclusive(() => this.state.runs[runKey(tenantId, id)] ?? null);
  }

  updateRun(
    id: string,
    tenantId: string,
    patch: Record<string, unknown>,
    expectedVersion: number,
    now = Date.now(),
  ): Promise<StoredRun> {
    return this.mutate(() => {
      const key = runKey(tenantId, id);
      const current = this.state.runs[key];
      if (!current) throw new PersistenceConflictError(`Run ${id} does not exist in this tenant.`);
      if (current.version !== expectedVersion) {
        throw new PersistenceConflictError(`Version conflict updating run ${id}: expected ${expectedVersion}, found ${current.version}.`);
      }
      const next: StoredRun = {
        ...current,
        value: { ...current.value, ...patch },
        version: current.version + 1,
        updatedAt: now,
      };
      this.state.runs[key] = next;
      return next;
    });
  }

  listRuns(tenantId: string): Promise<StoredRun[]> {
    return this.exclusive(() => Object.values(this.state.runs).filter((run) => run.tenantId === tenantId));
  }

  appendRunEvent(input: AppendEventInput): Promise<PersistedRunEvent> {
    return this.mutate(() => {
      const run = this.state.runs[runKey(input.tenantId, input.runId)];
      // Ownership is checked against the run record, not trusted from input.
      if (!run) throw new PersistenceConflictError(`Run ${input.runId} does not exist in this tenant.`);
      const events = this.state.events[input.runId] ?? [];
      // Idempotent append: the same event id returns the original record.
      const existing = events.find((event) => event.eventId === input.eventId);
      if (existing) return existing;
      const next: PersistedRunEvent = {
        runId: input.runId,
        tenantId: input.tenantId,
        eventId: input.eventId,
        sequence: events.length === 0 ? 1 : Math.max(...events.map((event) => event.sequence)) + 1,
        value: input.value,
        createdAt: input.now ?? Date.now(),
      };
      events.push(next);
      events.sort((left, right) => left.sequence - right.sequence);
      this.state.events[input.runId] = events;
      return next;
    });
  }

  listRunEvents(runId: string, tenantId: string, afterSequence = 0): Promise<PersistedRunEvent[]> {
    return this.exclusive(() => {
      const run = this.state.runs[runKey(tenantId, runId)];
      if (!run) return [];
      return (this.state.events[runId] ?? []).filter((event) => event.sequence > afterSequence);
    });
  }

  putJob(job: PersistedJob): Promise<void> {
    return this.mutate(() => {
      this.state.jobs[job.id] = job;
    });
  }

  claimJob(input: ClaimJobInput): Promise<PersistedJob | null> {
    return this.mutate(() => {
      const candidates = Object.values(this.state.jobs)
        .filter((job) => job.tenantId === input.tenantId)
        .filter((job) => !input.jobId || job.id === input.jobId)
        .filter((job) => {
          if (job.status === 'queued') return true;
          // An expired running lease is reclaimable only while attempts remain.
          return job.status === 'running'
            && (job.leaseExpiresAt === null || job.leaseExpiresAt < input.now)
            && job.attempts < job.maxAttempts;
        })
        .sort((left, right) => left.updatedAt - right.updatedAt);
      const job = candidates[0];
      if (!job) return null;
      const claimed: PersistedJob = {
        ...job,
        status: 'running',
        workerId: input.workerId,
        leaseExpiresAt: input.now + input.leaseMs,
        attempts: job.attempts + 1,
        version: job.version + 1,
        updatedAt: input.now,
      };
      this.state.jobs[job.id] = claimed;
      return claimed;
    });
  }

  renewLease(jobId: string, workerId: string, leaseMs: number, now: number): Promise<boolean> {
    return this.mutate(() => {
      const job = this.state.jobs[jobId];
      if (!job || job.status !== 'running' || job.workerId !== workerId) return false;
      if (job.leaseExpiresAt !== null && job.leaseExpiresAt <= now) return false;
      this.state.jobs[jobId] = {
        ...job,
        leaseExpiresAt: now + leaseMs,
        version: job.version + 1,
        updatedAt: now,
      };
      return true;
    });
  }

  finishJob(input: JobCompletionInput): Promise<PersistedJob | null> {
    return this.mutate(() => {
      const job = this.state.jobs[input.jobId];
      if (!job || job.status !== 'running' || job.workerId !== input.workerId) return null;
      const status = input.status === 'retry' ? 'queued' : input.status;
      const next: PersistedJob = {
        ...job,
        status,
        workerId: status === 'queued' ? null : input.workerId,
        leaseExpiresAt: null,
        value: input.error ? { ...job.value, lastError: input.error } : job.value,
        version: job.version + 1,
        updatedAt: input.now,
      };
      this.state.jobs[input.jobId] = next;
      return next;
    });
  }

  listJobs(tenantId: string): Promise<PersistedJob[]> {
    return this.exclusive(() => Object.values(this.state.jobs).filter((job) => job.tenantId === tenantId));
  }
}
